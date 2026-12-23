/**
 * Pure execution output classifiers, inline shell `read` detectors, interactive prompt
 * analyzers, and column formatters extracted from AgentStreamView.tsx for unit testability.
 */

export interface InlineShellReadInfo {
  isRead: boolean;
  isSecret: boolean;
  hasPromptFlag: boolean;
}

export interface InteractivePromptInfo {
  type: 'confirm' | 'password' | 'username' | 'text';
  prompt: string;
}

/** Deduplicates SIGINT `^C` indicators in terminal output. */
export function appendCtrlCMarker(currentText: string | undefined): string {
  const trimmed = (currentText || '').replace(/^\r?\n+/, '').trimEnd();
  if (!trimmed) return '^C';
  if (trimmed.endsWith('^C') || /(?:^|\n)\^C(?:\n|$)/.test(trimmed)) return trimmed;
  return `${trimmed}\n^C`;
}

/** Detects whether command output indicates an unknown / unrecognized CLI command. */
export function isCommandNotFoundOutput(out?: string, switchMode: boolean = false): boolean {
  if (!out) return false;
  const isShellNotFound =
    out.includes('CommandNotFoundException') ||
    out.includes('command not found') ||
    out.includes('未找到命令') ||
    out.includes('找不到命令') ||
    out.includes('命令未找到') ||
    out.includes('未找到该命令') ||
    out.includes('无此命令') ||
    /无法将[“"'‘].*项识别为/.test(out) ||
    out.includes('不是内部或外部命令') ||
    out.includes('is not recognized as an internal or external command');
  if (isShellNotFound) return true;
  if (!switchMode) return false;
  return (
    out.includes('Unknown command') ||
    out.includes('% Ambiguous command') ||
    out.includes('% Unrecognized command') ||
    out.includes('% Incomplete command') ||
    out.includes('% Invalid input') ||
    out.includes('% Wrong parameter') ||
    out.includes('% Too many parameters') ||
    out.includes('% Bad command') ||
    out.includes('Ambiguous command') ||
    out.includes('Unrecognized command') ||
    out.includes('Incomplete command') ||
    out.includes('Invalid input') ||
    out.includes('Wrong parameter') ||
    out.includes('Too many parameters')
  );
}

/**
 * Extracts the trailing command's executable basename and tokens after top-level pipelines/lists
 * and common wrapper prefixes (`sudo`, `env`, `command`, `time`, `nice`, `nohup`, env vars),
 * since POSIX `$?` reflects the exit status of the final stage in a pipeline.
 */
function extractEffectiveExitTokens(cmd: string): string[] {
  const raw = cmd.trim();
  if (!raw) return [];
  let inSq = false;
  let inDq = false;
  let escaped = false;
  let lastSplit = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (!inSq && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inDq && ch === "'") {
      inSq = !inSq;
      continue;
    }
    if (!inSq && ch === '"') {
      inDq = !inDq;
      continue;
    }
    if (!inSq && !inDq) {
      if (ch === ';' || ch === '\n') {
        lastSplit = i + 1;
      } else if (ch === '|' || ch === '&') {
        if (raw[i + 1] === ch) {
          i++;
        }
        lastSplit = i + 1;
      }
    }
  }
  const tail = raw.slice(lastSplit).trim();
  if (!tail) return [];
  const tokens = tail.split(/\s+/);
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (/^[A-Za-z_]\w*=/.test(t)) {
      idx++;
      continue;
    }
    const base = t.replace(/^.*[\\/]/, '').toLowerCase();
    if (base === 'sudo' || base === 'env' || base === 'nice' || base === 'nohup' || base === 'time' || base === 'command' || base === 'builtin') {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const flag = tokens[idx];
        idx++;
        if ((base === 'sudo' && (flag === '-u' || flag === '-g' || flag === '-C')) || (base === 'nice' && flag === '-n')) {
          idx++;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

/**
 * Filters out well-known non-error non-zero exit codes (e.g. `grep`/`rg`/`pgrep` returning 1
 * on zero matches, `diff`/`cmp` returning 1 when files differ, `systemctl status` returning 3
 * for an inactive service, or cleanly closed interactive sessions) so the AI troubleshooting
 * banner never misfires on normal query results.
 */
export function isNonErrorNonZeroExit(
  cmd: string,
  exitCode: number,
  output: string,
  usedInteractiveCanvas: boolean = false
): boolean {
  if (exitCode === 0 || exitCode === 130) return true;
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0].replace(/^.*[\\/]/, '').toLowerCase();
  const second = (tokens[1] || '').toLowerCase();
  const effectiveTokens = extractEffectiveExitTokens(trimmed);
  const effectiveCmd = (effectiveTokens[0] || first).replace(/^.*[\\/]/, '').toLowerCase();
  const lowerOut = output.toLowerCase();

  // Normal shell exit / logout
  if (first === 'exit' || first === 'logout' || first === 'quit') {
    return true;
  }

  // POSIX search / match / diff / boolean-probe commands where exit code 1 is a normal
  // "no match / differences found / false" result and exit code >= 2 indicates an actual error.
  const isExit1QueryCmd =
    effectiveCmd === 'grep' ||
    effectiveCmd === 'egrep' ||
    effectiveCmd === 'fgrep' ||
    effectiveCmd === 'zgrep' ||
    effectiveCmd === 'bzgrep' ||
    effectiveCmd === 'xzgrep' ||
    effectiveCmd === 'rg' ||
    effectiveCmd === 'ag' ||
    effectiveCmd === 'ack' ||
    effectiveCmd === 'pgrep' ||
    effectiveCmd === 'pidof' ||
    effectiveCmd === 'diff' ||
    effectiveCmd === 'cmp' ||
    effectiveCmd === 'test' ||
    effectiveCmd === '[' ||
    effectiveCmd === '[[';
  if (isExit1QueryCmd && exitCode === 1) {
    const hasExplicitCliError =
      isCommandNotFoundOutput(output, false) ||
      /(?:no such file or directory|permission denied|invalid option|unrecognized option|unknown option|cannot open|is a directory|invalid regular expression|missing operand|usage:|没有那个文件或目录|权限不够|无效选项|无法打开)/i.test(
        lowerOut
      );
    if (!hasExplicitCliError) {
      return true;
    }
  }

  // `systemctl status` / `service <name> status`: LSB exit code 3 means unit is inactive/stopped
  const isSystemctlStatus =
    (first === 'systemctl' && second === 'status') ||
    (first === 'sudo' && second === 'systemctl' && (tokens[2] || '').toLowerCase() === 'status') ||
    (first === 'service' && tokens.some((tk) => tk.toLowerCase() === 'status'));
  if (
    isSystemctlStatus &&
    exitCode === 3 &&
    !lowerOut.includes('could not be found') &&
    !lowerOut.includes('not-found')
  ) {
    return true;
  }

  // Any command that ran interactively inside Alt-Screen or NativeCanvas (dynamically promoted via CSI
  // or runtime REPL detection, reported by the PTY backend as `usedInteractiveCanvas`) or nested shell
  // (`ssh`/`su`/`sudo -i`) — exiting non-zero on user Esc / Cancel / Ctrl+C is normal unless an explicit
  // launch/connection error occurred.
  const isInteractiveCli =
    usedInteractiveCanvas ||
    first === 'ssh' ||
    first === 'su' ||
    (first === 'sudo' && (second === '-i' || second === '-s' || second === 'su'));
  if (isInteractiveCli) {
    const hasExplicitLaunchOrConnFailure =
      isCommandNotFoundOutput(output, false) ||
      /(?:connection refused|unable to connect|no route to host|could not resolve|name or service not known|network is unreachable|permission denied|authentication fail|认证失败|鉴定故障|access denied|can't connect|cannot execute|timed out|operation timed out)/i.test(
        lowerOut
      );
    if (!hasExplicitLaunchOrConnFailure) {
      return true;
    }
  }

  return false;
}

/**
 * Inspects a POSIX command line for an interactive `read` builtin (including `read -s` secret
 * reads and `read -p` prompted reads) while ignoring piped/redirected or `-t 0` non-blocking reads.
 */
export function detectInlineShellRead(cmd?: string): InlineShellReadInfo {
  const raw = (cmd || '').trim();
  if (!raw) return { isRead: false, isSecret: false, hasPromptFlag: false };
  const segments = raw.split(/(?:[;\n]|&&|\|\|)/);
  for (const seg of segments) {
    const s = seg.trim();
    if (!s || s.startsWith('#') || s.includes('|') || s.includes('<<<') || /\s</.test(s)) {
      continue;
    }
    const tokens = s.split(/\s+/);
    let i = 0;
    while (
      i < tokens.length &&
      (tokens[i] === 'builtin' || tokens[i] === 'command' || /^[A-Za-z_]\w*=/.test(tokens[i]))
    ) {
      i++;
    }
    if (tokens[i] !== 'read') continue;
    let isSecret = false;
    let hasPromptFlag = false;
    let hasZeroTimeout = false;
    for (let j = i + 1; j < tokens.length; j++) {
      const tok = tokens[j];
      if (tok === '--') break;
      if (!tok.startsWith('-') || tok.length < 2) break;
      const flags = tok.slice(1);
      if (flags.includes('s')) isSecret = true;
      if (flags.includes('p')) hasPromptFlag = true;
      if (flags.endsWith('t') && tokens[j + 1] === '0') hasZeroTimeout = true;
      if (/[padinNtu]$/.test(flags)) j++;
    }
    if (!hasZeroTimeout) {
      return { isRead: true, isSecret, hasPromptFlag };
    }
  }
  return { isRead: false, isSecret: false, hasPromptFlag: false };
}

/**
 * Real-time detection of switch / command interactive confirmation, credential, or text prompt
 * (e.g., switch save `[Y/N]:`, `vncpasswd` `Password:`/`Verify:`, `ssh-keygen` file path, `read -sp`).
 */
export function detectInteractivePromptInfo(params: {
  rawOut: string;
  command: string;
  awaitingInlinePrompt?: boolean;
  sessionType: string;
  isSwitch: boolean;
}): InteractivePromptInfo | null {
  const { rawOut, command, awaitingInlinePrompt, sessionType, isSwitch } = params;
  const readInfo =
    sessionType === 'ssh' && !isSwitch
      ? detectInlineShellRead(command)
      : { isRead: false, isSecret: false, hasPromptFlag: false };

  // If output is empty or ends with '\n':
  // - For bare/promptless `read` (e.g. `read`, `read x`, `read -s pwd`) or `echo "Enter:"; read x`,
  //   immediately unlock interactive stdin so the command never deadlocks with a disabled input bar.
  // - For regular commands, ending with '\n' means awaiting next output/prompt.
  if (!rawOut || rawOut.endsWith('\n')) {
    if (readInfo.isRead && (!readInfo.hasPromptFlag || rawOut.endsWith('\n'))) {
      return { type: readInfo.isSecret ? 'password' : 'text', prompt: '' };
    }
    return null;
  }

  const out = rawOut.trimEnd();
  // Strip CSI/OSC ANSI escapes before inspecting the trailing line for interactive prompts
  const rawLastLine = out.split('\n').pop() || '';
  const lastLine = rawLastLine
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .trim();
  const lower = lastLine.toLowerCase();

  if (readInfo.isRead && readInfo.isSecret && lastLine && !lastLine.startsWith('%')) {
    return { type: 'password', prompt: lastLine };
  }

  // Reject streaming package-manager / URL / network-error log lines so continuous output
  // (`apt update`, `apt install`, `curl`, `docker`) never false-triggers interactive input mode.
  const looksLikeStreamingLogOrError =
    lower.includes('http://') ||
    lower.includes('https://') ||
    lastLine.startsWith('E: ') ||
    lastLine.startsWith('W: ') ||
    lastLine.startsWith('N: ') ||
    lastLine.startsWith('Err:') ||
    lastLine.startsWith('Ign:') ||
    lastLine.startsWith('Get:') ||
    lastLine.startsWith('Hit:') ||
    lower.startsWith('the following ') ||
    lower.startsWith('suggested packages:') ||
    lower.startsWith('recommended packages:') ||
    lower.startsWith('processing triggers ') ||
    lower.includes('failed to fetch') ||
    lower.includes('network is unreachable') ||
    lower.includes('connection timed out') ||
    lower.includes('connection refused') ||
    /\[\s*(?:working|waiting for headers|connecting to |downloading |fetching )\b/i.test(lastLine) ||
    /\[\d+(?:\.\d+)?\s*(?:b|kb|mb|gb)\]/i.test(lastLine);

  if (
    lower.includes('[y/n]') ||
    lower.includes('[y/d/n]') ||
    lower.includes('(y/n)') ||
    lower.includes('[yes/no]') ||
    lower.includes('(yes/no)') ||
    lower.includes('(yes/no/[fingerprint])') ||
    lower.includes('[confirm]') ||
    lower.includes('are you sure') ||
    lower.includes('confirm to replace') ||
    lower.includes('overwrite?[y/n]') ||
    lower.includes('overwrite? [y/n]') ||
    /^(?:rm|cp|mv):\s+.*\?\s*$/i.test(lastLine) ||
    /\b(?:y\/n|y\/d\/n|yes\/no)\b/i.test(lastLine)
  ) {
    return { type: 'confirm', prompt: lastLine };
  }

  if (looksLikeStreamingLogOrError) {
    return null;
  }

  if (
    lastLine.length <= 120 &&
    !lastLine.startsWith('%') &&
    /(?:password|passphrase|passcode|api\s*key|secret|token|verify|pin|密码|口令|密钥)[^:\n：]*[：:]\s*$/i.test(
      lastLine
    )
  ) {
    return { type: 'password', prompt: lastLine };
  }

  if (/(?:login|username|user name)[：:]\s*$/i.test(lastLine)) {
    return { type: 'username', prompt: lastLine };
  }

  // Any-key / Press RETURN wakeup prompts (e.g. Cisco console "Press RETURN to get started.")
  if (
    !lastLine.startsWith('%') &&
    (lower.includes('press return') || lower.includes('press enter') || lower.includes('press any key'))
  ) {
    return { type: 'text', prompt: lastLine };
  }

  // Universal fallback for any unlisted script/CLI prompt flushed via live-prompt sentinel (\x1e)
  if (awaitingInlinePrompt && lastLine && !lastLine.startsWith('%')) {
    if (/(?:secret|token|key|pin|密码|口令|密钥)[^:\n：]*[：:]\s*$/i.test(lastLine)) {
      return { type: 'password', prompt: lastLine };
    }
    if (/(?:是否|确认|继续)[^:\n：?？]{0,12}[?？:：\s]*$/.test(lastLine)) {
      return { type: 'confirm', prompt: lastLine };
    }
    if (/(?:用户名|账号)[：:]\s*$/i.test(lastLine)) {
      return { type: 'username', prompt: lastLine };
    }
    return { type: 'text', prompt: lastLine };
  }

  // Explicit interactive query prompts ending with ':', '：', '?', or bracketed defaults
  if (
    lastLine.length <= 140 &&
    (lastLine.endsWith(':') ||
      lastLine.endsWith('：') ||
      lastLine.endsWith('?') ||
      /\[.*\]\??$/.test(lastLine) ||
      /\(.*\)\??$/.test(lastLine))
  ) {
    if (
      !lastLine.startsWith('%') &&
      (lower.includes('login') ||
        lower.includes('username') ||
        lower.includes('user name') ||
        lower.includes('password') ||
        lower.includes('passphrase') ||
        lower.includes('passcode') ||
        lower.includes('please input') ||
        lower.includes('press the enter key') ||
        lower.includes('enter key') ||
        lower.includes('enter file') ||
        lower.includes('save the key') ||
        lower.includes("type 'yes'") ||
        lower.includes('full name') ||
        lower.includes('room number') ||
        lower.includes('work phone') ||
        lower.includes('home phone') ||
        lower.includes('file name') ||
        lower.includes('filename') ||
        lower.includes('remote host') ||
        lower.includes('address or name') ||
        lower.includes('destination') ||
        lower.includes('source') ||
        lower.includes('host name') ||
        lower.includes('ip address') ||
        lower.includes('vrf') ||
        lower.includes('tftp') ||
        lower.includes('ftp') ||
        lower.includes('delete') ||
        lower.includes('reload') ||
        lower.includes('erase') ||
        lower.includes('.cfg') ||
        lower.includes('modulus') ||
        lower.includes('default =') ||
        lower.includes('default:') ||
        lower.includes('confirm') ||
        lower.includes('sure') ||
        lower.includes('[y/n]') ||
        lower.includes('(y/n)'))
    ) {
      return { type: 'text', prompt: lastLine };
    }
  }

  return null;
}

/** Formats completion candidates into neatly aligned multi-column text. */
export function formatTerminalColumns(items: string[], maxLineWidth: number = 84): string {
  if (items.length === 0) return '';
  const displayItems = items.length > 80 ? items.slice(0, 80) : items;
  const maxLen = Math.max(...displayItems.map((it) => it.length)) + 2;
  const cols = Math.max(1, Math.floor(maxLineWidth / maxLen));
  const rows: string[] = [];
  for (let i = 0; i < displayItems.length; i += cols) {
    const chunk = displayItems.slice(i, i + cols);
    rows.push(chunk.map((it) => it.padEnd(maxLen)).join(''));
  }
  if (items.length > 80) {
    rows.push(`... (Total ${items.length} matches, showing first 80)`);
  }
  return rows.join('\n');
}
