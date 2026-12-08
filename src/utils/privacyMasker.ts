import { Session, SavedSession, AiSuggestion, ExecutionReview } from '../types';

/**
 * Privacy masking and restoration engine
 * Automatically sanitizes sensitive accounts, passwords, keys, and tokens before LLM dispatch
 * Seamlessly restores masked placeholders back to original values after LLM response
 */

export interface MaskResult {
  maskedText: string;
  hasMasked: boolean;
  maskCount: number;
}

export class PrivacyMasker {
  private secretToPlaceholder = new Map<string, string>();
  private placeholderToSecret = new Map<string, string>();
  private counter = 1;

  constructor(session?: Session | SavedSession | null, extraSecrets: string[] = []) {
    // 1. Register explicit session credentials (password, private key path, etc.)
    if (session) {
      if (session.password && session.password.trim().length > 0) {
        this.registerSecret(session.password.trim(), 'PWD');
      }
      if (session.jumpHostPassword && session.jumpHostPassword.trim().length > 0) {
        this.registerSecret(session.jumpHostPassword.trim(), 'JUMP_PWD');
      }
      if (session.proxyPassword && session.proxyPassword.trim().length > 0) {
        this.registerSecret(session.proxyPassword.trim(), 'PROXY_PWD');
      }
      if (session.keyPath && session.keyPath.trim().length > 0) {
        this.registerSecret(session.keyPath.trim(), 'KEY_PATH');
      }
    }

    // 2. Register additional custom sensitive information (e.g. API keys)
    for (const secret of extraSecrets) {
      if (secret && secret.trim().length > 0) {
        this.registerSecret(secret.trim(), 'SECRET');
      }
    }
  }

  /**
   * Registers a single sensitive value and its mask placeholder
   */
  private registerSecret(rawSecret: string, prefix = 'SECRET'): string {
    if (!rawSecret || rawSecret.length < 2) return rawSecret;
    if (this.secretToPlaceholder.has(rawSecret)) {
      return this.secretToPlaceholder.get(rawSecret)!;
    }
    const placeholder = `__REDACTED_${prefix}_${this.counter++}__`;
    this.secretToPlaceholder.set(rawSecret, placeholder);
    this.placeholderToSecret.set(placeholder, rawSecret);
    return placeholder;
  }

  /**
   * Scans and masks privacy tokens across plain text input
   */
  public mask(text: string): string {
    if (!text || typeof text !== 'string') return text;
    let masked = text;

    // A. Replace known session credentials and registered sensitive tokens first
    for (const [secret, placeholder] of this.secretToPlaceholder.entries()) {
      // Avoid masking empty or excessively short strings
      if (secret.length >= 2) {
        // Global exact token replacement
        masked = masked.split(secret).join(placeholder);
      }
    }

    // B. Regex scan: RSA / OpenSSH / EC / PGP private key blocks
    const privateKeyRegex = /-----BEGIN [A-Z0-9 -]+ PRIVATE KEY-----[a-zA-Z0-9+/=\r\n\s]+?-----END [A-Z0-9 -]+ PRIVATE KEY-----/g;
    masked = masked.replace(privateKeyRegex, (match) => {
      return this.registerSecret(match, 'PRIVATE_KEY');
    });

    // B2. 2FA / TOTP secrets in `otpauth://` or Google Charts QR URLs (`?secret=...`, `%3Fsecret%3D...`),
    // `google-authenticator` secret key / verification code lines, and emergency scratch code blocks
    const otpSecretsFound: string[] = [];
    const otpUriSecretRegex = /(\?|&|%3F|%26)(secret(?:=|%3D))([A-Za-z2-7=]{8,})/gi;
    masked = masked.replace(otpUriSecretRegex, (fullMatch, delim, keyEq, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'OTP_SECRET');
      otpSecretsFound.push(secretVal);
      return `${delim}${keyEq}${ph}`;
    });

    const otpSecretLabelRegex = /((?:your\s+new\s+|new\s+|totp\s+|2fa\s+)?secret\s+key(?:\s+is)?\s*[:：]\s*|(?:totp|2fa)\s+secret\s*[:：]\s*)([A-Za-z2-7][A-Za-z2-7-]{10,}[A-Za-z2-7=])/gi;
    masked = masked.replace(otpSecretLabelRegex, (fullMatch, prefix, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'OTP_SECRET');
      otpSecretsFound.push(secretVal);
      return `${prefix}${ph}`;
    });

    const otpVerifyCodeRegex = /(your\s+verification\s+code\s+is\s*[:：]?\s+)(\d{6,8})\b/gi;
    masked = masked.replace(otpVerifyCodeRegex, (fullMatch, prefix, codeVal) => {
      if (codeVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(codeVal, 'OTP_CODE');
      return `${prefix}${ph}`;
    });

    // Mask multi-line emergency scratch codes / recovery codes right below their header line
    if (/(?:emergency\s+scratch\s+codes|scratch\s+codes\s+are|recovery\s+codes\s+are|backup\s+codes\s+are)\s*[:：]/i.test(masked)) {
      const lines = masked.split(/\r?\n/);
      let inScratchBlock = false;
      const scratchLineRegex = /^(\s*)(\d{6,12}|[A-Za-z0-9]{3,6}(?:-[A-Za-z0-9]{3,6})+)(\s*)$/;
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const trimmed = line.trim();
        if (inScratchBlock) {
          if (!trimmed) {
            inScratchBlock = false;
            continue;
          }
          const m = !trimmed.includes('__REDACTED_') ? line.match(scratchLineRegex) : null;
          if (m) {
            const ph = this.registerSecret(m[2], 'SCRATCH_CODE');
            otpSecretsFound.push(m[2]);
            lines[idx] = `${m[1]}${ph}${m[3]}`;
            continue;
          }
          inScratchBlock = false;
        }
        if (/(?:emergency\s+scratch\s+codes|scratch\s+codes\s+are|recovery\s+codes\s+are|backup\s+codes\s+are)\s*[:：]\s*$/i.test(trimmed)) {
          inScratchBlock = true;
        }
      }
      masked = lines.join('\n');
    }

    // Propagate newly discovered OTP/scratch secrets to bare duplicates elsewhere in the text
    for (const sec of otpSecretsFound) {
      const ph = this.secretToPlaceholder.get(sec);
      if (ph && sec.length >= 6) {
        masked = masked.split(sec).join(ph);
      }
    }

    // C. Regex scan: CLI password arguments (--password=xxx, -p secret)
    // 1) Arguments with equals or space delimiters
    const cliPasswordRegex = /(?:--password|--passwd|--pwd|--secret|--token|--key|--api-key|--apiKey|--access-key)\s*([=:\s])\s*([^\s;&|'"]+)/gi;
    masked = masked.replace(cliPasswordRegex, (fullMatch, _sep, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'CREDENTIAL');
      return fullMatch.replace(secretVal, ph);
    });

    // 2) Quoted password arguments (e.g. --password "secret 123")
    const cliQuotedPasswordRegex = /(?:--password|--passwd|--pwd|--secret|--token|--key|--api-key|--apiKey|--access-key)\s*([=:\s])\s*(["'])(.+?)\2/gi;
    masked = masked.replace(cliQuotedPasswordRegex, (fullMatch, _sep, quote, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'CREDENTIAL');
      return fullMatch.replace(`${quote}${secretVal}${quote}`, `${quote}${ph}${quote}`);
    });

    // 3) Short options like -pSecret or -u user:pass
    const shortPRegex = /(-p)(["']?)([a-zA-Z0-9@#$%^&*()_+=\-!]{3,})\2(?=\s|$|[;&|])/g;
    masked = masked.replace(shortPRegex, (fullMatch, prefix, quote, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'PWD');
      return `${prefix}${quote}${ph}${quote}`;
    });

    // 4) Basic Auth / embedded URL credentials
    const urlCredRegex = /([a-zA-Z0-9+.-]+:\/\/)([^:\s/@]+)?:([^@\s/]+)@/g;
    masked = masked.replace(urlCredRegex, (fullMatch, protocol, user, pass) => {
      if (pass.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(pass, 'URL_PWD');
      return `${protocol}${user || ''}:${ph}@`;
    });

    // 5) HTTP Authorization Header / Bearer Token
    const authHeaderRegex = /(Authorization\s*:\s*Bearer\s+)([A-Za-z0-9_\-\.]{12,})/gi;
    masked = masked.replace(authHeaderRegex, (fullMatch, prefix, token) => {
      if (token.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(token, 'BEARER_TOKEN');
      return `${prefix}${ph}`;
    });

    // 6) Well-known API Keys & Cloud Tokens (OpenAI sk-*, GitHub ghp_*/github_pat_*, AWS AKIA*, Slack xox*, Google AIza*)
    const apiKeyTokenRegex = /\b(sk-[A-Za-z0-9_\-]{20,}|gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{24,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9\-]{16,}|AIza[0-9A-Za-z_\-]{35})\b/g;
    masked = masked.replace(apiKeyTokenRegex, (token) => {
      if (token.startsWith('__REDACTED_')) return token;
      return this.registerSecret(token, 'API_KEY');
    });

    // 7) Environment variable credential assignments (API_KEY=..., SECRET=..., TOKEN=..., PASSWORD=...)
    const envSecretRegex = /\b([A-Za-z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|DB_PASS|PASSWORD)\s*=\s*)(["']?)([^\s;&|"']{4,})\2/gi;
    masked = masked.replace(envSecretRegex, (fullMatch, lhs, quote, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'ENV_SECRET');
      return `${lhs}${quote}${ph}${quote}`;
    });

    // 8) RFC1918 Private IPv4 addresses (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)
    // Bidirectionally masked before external LLM dispatch and restored in AI responses
    const privateIpRegex = /\b(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[0-1])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b/g;
    masked = masked.replace(privateIpRegex, (ip) => {
      return this.registerSecret(ip, 'PRIVATE_IP');
    });

    return masked;
  }

  /**
   * Restores masked placeholders to original values
   */
  public restore(text: string): string {
    if (!text || typeof text !== 'string') return text;
    let restored = text;
    for (const [placeholder, secret] of this.placeholderToSecret.entries()) {
      restored = restored.split(placeholder).join(secret);
    }
    return restored;
  }

  /**
   * Restores masked fields in AiSuggestion object
   */
  public restoreSuggestion(suggestion: AiSuggestion): AiSuggestion {
    return {
      ...suggestion,
      prompt: this.restore(suggestion.prompt),
      command: this.restore(suggestion.command),
      explanation: this.restore(suggestion.explanation),
      risk_reason: suggestion.risk_reason ? this.restore(suggestion.risk_reason) : undefined,
      tool_steps: suggestion.tool_steps?.map((st) => ({
        ...st,
        summary: st.summary ? this.restore(st.summary) : st.summary,
      })),
    };
  }

  /**
   * Restores masked fields in ExecutionReview object
   */
  public restoreReview(review: ExecutionReview): ExecutionReview {
    return {
      ...review,
      goal: this.restore(review.goal),
      executed_command: this.restore(review.executed_command),
      summary: this.restore(review.summary),
      table_rows: review.table_rows
        ? review.table_rows.map((row) => row.map((cell) => this.restore(cell)))
        : undefined,
      analysis: review.analysis ? review.analysis.map((item) => this.restore(item)) : [],
      recommendation: review.recommendation ? this.restore(review.recommendation) : undefined,
      next_command: review.next_command ? this.restore(review.next_command) : undefined,
    };
  }

  /**
   * Checks if any masked tokens were applied
   */
  public hasMasked(): boolean {
    return this.placeholderToSecret.size > 0;
  }

  /**
   * Count of masked items
   */
  public getMaskCount(): number {
    return this.placeholderToSecret.size;
  }
}

const STORAGE_KEY_PRIVACY_MASKING = 'aiterminal_privacy_masking_enabled';

export function isPrivacyMaskingEnabled(): boolean {
  const val = localStorage.getItem(STORAGE_KEY_PRIVACY_MASKING);
  return val === null ? true : val === 'true'; // Default to enabled privacy masking
}

export function setPrivacyMaskingEnabled(enabled: boolean): void {
  localStorage.setItem(STORAGE_KEY_PRIVACY_MASKING, String(enabled));
}
