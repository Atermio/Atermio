import { Session, SavedSession, AiSuggestion, ExecutionReview } from '../types';

/**
 * 隐私脱敏与还原引擎 (Privacy Masker)
 * 在向 AI 大模型上传终端提示词与上下文时，自动对敏感账号、密码、密钥、Token 等进行精准脱敏
 * 在大模型返回结果后，再将脱敏占位符无缝还原为真实敏感信息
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
    // 1. 注册当前会话的显式敏感凭据 (密码、私钥路径等)
    if (session) {
      if (session.password && session.password.trim().length > 0) {
        this.registerSecret(session.password.trim(), 'PWD');
      }
      if (session.keyPath && session.keyPath.trim().length > 0) {
        this.registerSecret(session.keyPath.trim(), 'KEY_PATH');
      }
    }

    // 2. 注册传入的额外自定义敏感信息 (如 API Key 等)
    for (const secret of extraSecrets) {
      if (secret && secret.trim().length > 0) {
        this.registerSecret(secret.trim(), 'SECRET');
      }
    }
  }

  /**
   * 注册单个敏感字符串及其脱敏占位符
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
   * 对输入的纯文本进行全方位隐私扫描与脱敏
   */
  public mask(text: string): string {
    if (!text || typeof text !== 'string') return text;
    let masked = text;

    // A. 优先替换已知会话凭据与注册的敏感值
    for (const [secret, placeholder] of this.secretToPlaceholder.entries()) {
      // 避免误替换空或过短字符串
      if (secret.length >= 2) {
        // 全局精确替换
        masked = masked.split(secret).join(placeholder);
      }
    }

    // B. 正则扫描：RSA / OpenSSH / EC / PGP 私钥文本块
    const privateKeyRegex = /-----BEGIN [A-Z0-9 -]+ PRIVATE KEY-----[a-zA-Z0-9+/=\r\n\s]+?-----END [A-Z0-9 -]+ PRIVATE KEY-----/g;
    masked = masked.replace(privateKeyRegex, (match) => {
      return this.registerSecret(match, 'PRIVATE_KEY');
    });

    // C. 正则扫描：命令行中的密码参数 (例如: -p MyPassword123, --password=xxx, --token xxx, -u user:pass)
    // 1) 带有等号或空格的密码参数
    const cliPasswordRegex = /(?:--password|--passwd|--pwd|--secret|--token|--key|--api-key|--apiKey|--access-key)\s*([=:\s])\s*([^\s;&|'"]+)/gi;
    masked = masked.replace(cliPasswordRegex, (fullMatch, _sep, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'CREDENTIAL');
      return fullMatch.replace(secretVal, ph);
    });

    // 2) 带有引号包裹的密码参数 (例如: --password "MySecret 123")
    const cliQuotedPasswordRegex = /(?:--password|--passwd|--pwd|--secret|--token|--key|--api-key|--apiKey|--access-key)\s*([=:\s])\s*(["'])(.+?)\2/gi;
    masked = masked.replace(cliQuotedPasswordRegex, (fullMatch, _sep, quote, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'CREDENTIAL');
      return fullMatch.replace(`${quote}${secretVal}${quote}`, `${quote}${ph}${quote}`);
    });

    // 3) 短选项 -p (如 mysql -u root -pPassword123 或 curl -u user:password)
    const shortPRegex = /(-p)(["']?)([a-zA-Z0-9@#$%^&*()_+=\-!]{3,})\2(?=\s|$|[;&|])/g;
    masked = masked.replace(shortPRegex, (fullMatch, prefix, quote, secretVal) => {
      if (secretVal.startsWith('__REDACTED_')) return fullMatch;
      const ph = this.registerSecret(secretVal, 'PWD');
      return `${prefix}${quote}${ph}${quote}`;
    });

    // 4) Basic Auth / URL 内嵌账号密码 (例如: https://admin:password123@host.com 或 redis://:secret@127.0.0.1)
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

    return masked;
  }

  /**
   * 将脱敏占位符还原为原始真实敏感字符串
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
   * 还原 AI 返回的 AiSuggestion 命令建议对象
   */
  public restoreSuggestion(suggestion: AiSuggestion): AiSuggestion {
    return {
      ...suggestion,
      prompt: this.restore(suggestion.prompt),
      command: this.restore(suggestion.command),
      explanation: this.restore(suggestion.explanation),
      risk_reason: suggestion.risk_reason ? this.restore(suggestion.risk_reason) : undefined,
    };
  }

  /**
   * 还原 AI 返回的 ExecutionReview 执行复盘对象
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
   * 是否存在已被替换的脱敏项
   */
  public hasMasked(): boolean {
    return this.placeholderToSecret.size > 0;
  }

  /**
   * 被脱敏的条目数量
   */
  public getMaskCount(): number {
    return this.placeholderToSecret.size;
  }
}

const STORAGE_KEY_PRIVACY_MASKING = 'aiterminal_privacy_masking_enabled';

export function isPrivacyMaskingEnabled(): boolean {
  const val = localStorage.getItem(STORAGE_KEY_PRIVACY_MASKING);
  return val === null ? true : val === 'true'; // 默认开启隐私脱敏保护
}

export function setPrivacyMaskingEnabled(enabled: boolean): void {
  localStorage.setItem(STORAGE_KEY_PRIVACY_MASKING, String(enabled));
}
