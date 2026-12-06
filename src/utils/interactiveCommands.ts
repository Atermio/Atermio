import { reportNonFatalError } from './errorHandling';
/**
 * Dynamic Interactive & TTY Command Detection System
 *
 * Implements a multi-layered, adaptive architecture:
 * 1. Dynamic Persistent Store: Self-learning cache of commands learned at runtime (localStorage).
 * 2. Runtime TTY Error Detection: Detects missing TTY / stdin requirements from arbitrary tool outputs.
 * 3. Generalized Syntactic Heuristics:
 *    - Bare invocation heuristic (typing a standalone tool name without arguments)
 *    - Interactive naming conventions (-tui, repl, chat, agent, wizard)
 *    - Interactive subcommands (run, chat, repl, console, attach)
 *    - Batch / quiet / non-interactive flag exclusion (-y, -q, -p, --print, -c, pipes, redirects)
 * 4. Fast Baseline Table: Zero-latency baseline for classic Unix tools (top, vim, nano, less, su, ssh).
 */

const STORAGE_KEY_INTERACTIVE_COMMANDS = 'aiterminal_dynamic_interactive_commands';

/** Fast baseline set for classic full-screen / dynamic dashboard programs */
const BASELINE_FULLSCREEN_PROGRAMS = new Set([
  'top', 'htop', 'atop', 'btop', 'bpytop', 'gtop', 'glances', 'nmon', 'iotop', 'iftop',
  'nload', 'nethogs', 'bmon', 'slurm', 'powertop',
  'watch',
  'vi', 'vim', 'nvim', 'view', 'vimdiff', 'nano', 'pico', 'emacs', 'joe', 'mcedit', 'micro',
  'mc', 'ranger', 'nnn', 'lf', 'vifm', 'ncdu', 'tig', 'lazygit', 'lazydocker', 'k9s', 'ctop',
  'tmux', 'screen', 'byobu', 'zellij',
  'visudo', 'vipw', 'vigr', 'sudoedit',
  'alsamixer', 'nmtui', 'nmtui-edit', 'nmtui-connect', 'setup', 'system-config-network-tui',
  'dialog', 'whiptail', 'sl', 'cmatrix',
  'claude', 'aider', 'gemini-cli', 'chatgpt', 'sgpt',
  'rz', 'sz', 'rc', 'zc',
]);

/** Pager programs (more, less, etc.) */
const PAGER_PROGRAMS = new Set([
  'more', 'less', 'most', 'man', 'info', 'pinfo', 'fzf', 'peco',
]);

/** Remote login and connection utilities */
const REMOTE_PROGRAMS = new Set([
  'ssh', 'telnet', 'sftp', 'ftp', 'lftp', 'mosh', 'rlogin', 'rsh', 'minicom', 'picocom',
]);

/** REPL / interactive interpreters */
const REPL_PROGRAMS = new Set([
  'python', 'python2', 'python3', 'ipython', 'node', 'deno', 'irb', 'pry', 'php', 'lua', 'r', 'ghci', 'scala', 'erl', 'iex',
  'mysql', 'mariadb', 'psql', 'sqlite3', 'redis-cli', 'mongo', 'mongosh', 'clickhouse-client', 'cqlsh', 'influx',
  'bash', 'sh', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'dash', 'pwsh', 'powershell', 'cmd',
  'gdb', 'lldb', 'bc', 'dc', 'nslookup',
]);

/**
 * Standard non-interactive query / batch utilities commonly run bare or in scripts.
 * These commands produce one-off text and do NOT require an interactive TTY when run bare.
 */
const STANDARD_NON_INTERACTIVE_UTILITIES = new Set([
  'ls', 'll', 'la', 'l', 'dir', 'vdir', 'pwd', 'cd', 'date', 'whoami', 'uptime', 'id', 'uname', 'hostname',
  'free', 'df', 'du', 'ps', 'arch', 'cal', 'env', 'printenv', 'clear', 'cls',
  'groups', 'w', 'last', 'history', 'dmesg', 'sync',
  'cat', 'type', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'find', 'curl', 'wget', 'ping',
  'ip', 'ifconfig', 'netstat', 'ss', 'echo', 'touch', 'mkdir', 'cp', 'mv', 'rm',
  'chmod', 'chown', 'tar', 'zip', 'unzip', 'gzip', 'kill', 'killall',
  'git', 'cargo', 'npm', 'pnpm', 'yarn', 'docker', 'podman', 'kubectl', 'go', 'rustc',
  'dnf', 'yum', 'apt', 'apt-get', 'pacman', 'zypper', 'apk', 'rpm', 'dpkg', 'brew',
  'pip', 'pip3', 'conda', 'composer', 'make', 'cmake', 'ninja', 'mvn', 'gradle',
  'true', 'false', 'test', 'expr', 'basename', 'dirname', 'wc', 'sort', 'uniq',
]);

/** Flags indicating that an otherwise interactive tool is running non-interactively or in batch mode */
const BATCH_OR_NON_INTERACTIVE_FLAGS = /(^|\s)(-[a-zA-Z]*([yYqQspcvhVb]|print|version|help)|--yes|--assumeyes|--quiet|--silent|--print|--version|--help|--batch|--non-interactive|--noninteractive|--no-interaction|-c\b|-e\b|-m\b)(\s|=|$)/i;

/** Interactive tool naming conventions (suffixes) */
const INTERACTIVE_NAME_SUFFIX_REGEX = /(?:-tui|_tui|tui$|repl$|shell$|chat$|agent$|top$|wizard$)/i;

/** Interactive subcommands: e.g. ollama run, gh copilot, docker run -it */
const INTERACTIVE_SUBCOMMAND_REGEX = /^(run|chat|repl|shell|console|attach|interactive|wizard)\b/i;

// ---------------------------------------------------------------------------
// 1. Dynamic Self-Learning Store
// ---------------------------------------------------------------------------

/**
 * Multi-subcommand CLI families that have both interactive subcommands (e.g. `ollama run`, `docker exec -it`)
 * and non-interactive batch subcommands (e.g. `ollama list`, `ollama ps`, `virsh list`).
 * Never cache bare binary names from this set; cache exact `prog subcmd` pairs instead.
 */
const MULTI_SUBCOMMAND_CLI_FAMILIES = new Set([
  'ollama', 'gh', 'virsh', 'nmcli', 'systemctl', 'conda', 'uv', 'poetry',
  'aws', 'gcloud', 'az', 'docker', 'podman', 'kubectl', 'helm', 'crictl',
  'nerdctl', 'pm2', 'supervisorctl', 'qm', 'pct', 'zfs', 'zpool', 'ip',
]);

/**
 * Line-oriented password & prompt tools handled in-place via inline PTY (`script -qefc` + FIFO)
 * on SSH sessions without jumping to the full-screen InteractiveTerminal viewport.
 * Never persist these into the full-screen learned-command cache.
 */
const INLINE_TTY_PROMPT_PROGRAMS = new Set([
  'passwd', 'vncpasswd', 'tigervncpasswd', 'tightvncpasswd', 'smbpasswd', 'gpasswd',
  'htpasswd', 'mosquitto_passwd', 'kpasswd', 'yppasswd', 'ldappasswd', 'lpasswd',
  'ssh-keygen', 'ssh-copy-id', 'kinit', 'keytool', 'adduser',
  'mysql_secure_installation', 'mariadb-secure-installation', 'cryptsetup',
  'chsh', 'chfn', 'certbot', 'gpg', 'gpg2',
]);

export function getLearnedInteractiveCommands(): Set<string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_INTERACTIVE_COMMANDS);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      const filtered = arr
        .map((s) => String(s).toLowerCase().trim())
        .filter(
          (s) =>
            Boolean(s) &&
            !STANDARD_NON_INTERACTIVE_UTILITIES.has(s) &&
            !MULTI_SUBCOMMAND_CLI_FAMILIES.has(s) &&
            !INLINE_TTY_PROMPT_PROGRAMS.has(s)
        );
      if (filtered.length !== arr.length) {
        localStorage.setItem(STORAGE_KEY_INTERACTIVE_COMMANDS, JSON.stringify(filtered));
      }
      return new Set(filtered);
    }
  } catch (_e) {
    reportNonFatalError('interactiveCommands', _e);
  }
  return new Set();
}

export function rememberInteractiveCommand(progOrCmd: string): void {
  try {
    const { prog, rest } = unwrapCommand(progOrCmd);
    if (!prog) return;
    const lower = prog.toLowerCase().trim();
    if (!lower || STANDARD_NON_INTERACTIVE_UTILITIES.has(lower) || INLINE_TTY_PROMPT_PROGRAMS.has(lower)) return;
    const set = getLearnedInteractiveCommands();
    if (MULTI_SUBCOMMAND_CLI_FAMILIES.has(lower)) {
      const sub = tokenizeArgs(rest)[0]?.toLowerCase();
      if (sub && !sub.startsWith('-')) {
        set.add(`${lower} ${sub}`);
        localStorage.setItem(STORAGE_KEY_INTERACTIVE_COMMANDS, JSON.stringify(Array.from(set)));
      }
      return;
    }
    set.add(lower);
    localStorage.setItem(STORAGE_KEY_INTERACTIVE_COMMANDS, JSON.stringify(Array.from(set)));
  } catch (_e) {
    reportNonFatalError('interactiveCommands', _e);
  }
}

export function forgetInteractiveCommand(prog: string): void {
  try {
    const lower = prog.toLowerCase().trim();
    const set = getLearnedInteractiveCommands();
    set.delete(lower);
    localStorage.setItem(STORAGE_KEY_INTERACTIVE_COMMANDS, JSON.stringify(Array.from(set)));
  } catch (_e) {
    reportNonFatalError('interactiveCommands', _e);
  }
}

export function resetLearnedInteractiveCommands(): void {
  try {
    localStorage.removeItem(STORAGE_KEY_INTERACTIVE_COMMANDS);
  } catch (_e) {
    reportNonFatalError('interactiveCommands', _e);
  }
}

// ---------------------------------------------------------------------------
// 2. Runtime TTY Requirement Detection
// ---------------------------------------------------------------------------

const TTY_DEMAND_PATTERNS = [
  /warning:\s*no\s*stdin\s*data\s*received/i,
  /input\s*must\s*be\s*provided\s*either\s*through\s*stdin/i,
  /the\s*input\s*device\s*is\s*not\s*a\s*tty/i,
  /stdin\s*(?:is\s*)?not\s*a\s*tty/i,
  /stdout\s*(?:is\s*)?not\s*a\s*tty/i,
  /not\s*a\s*(?:tty|terminal)/i,
  /no\s*tty\s*present/i,
  /a\s*terminal\s*is\s*required\s*to\s*read\s*the\s*password/i,
  /no\s*askpass\s*program\s*specified/i,
  /cannot\s*turn\s*off\s*echo/i,
  /tcgetattr.*failed/i,
  /inappropriate\s*ioctl\s*for\s*device/i,
  /must\s*be\s*run\s*(?:from|in)\s*a\s*terminal/i,
  /requires\s*(?:an?\s*)?interactive\s*terminal/i,
  /cannot\s*open\s*\/dev\/tty/i,
  /raw\s*mode\s*(?:is\s*)?not\s*supported/i,
  /terminal\s*(?:is\s*)?not\s*fully\s*functional/i,
  /interactive\s*mode\s*is\s*not\s*supported/i,
  /TERM\s*environment\s*variable\s*not\s*set/i,
  /failed\s*to\s*get\s*terminal\s*size/i,
  /failed\s*tty\s*get/i,
  /could\s*not\s*detect\s*a\s*terminal/i,
];

const UNANSWERED_PASSWORD_PROMPT_LINE_REGEX =
  /^(?:(?:enter\s+|new\s+|old\s+|current\s+|retype\s+(?:new\s+)?|confirm\s+|verify\s+|view-only\s+|\[sudo\]\s+)?(?:password|passphrase|passcode|pin|密码|口令)(?:\s+for\s+[^:：]+)?|verify)[：:]\s*$/i;

/**
 * Inspects execution output to detect whether any command failed or exited on an unanswered
 * interactive prompt due to missing TTY/stdin.
 */
export function isRequiresTtyOutput(output: string, command?: string): boolean {
  if (!output) return false;
  if (TTY_DEMAND_PATTERNS.some((pattern) => pattern.test(output))) {
    return true;
  }

  // Detect commands that printed a trailing password/passphrase prompt (e.g. `Password:`)
  // and immediately exited due to EOF on `</dev/null` or missing `/dev/tty`.
  // Require a non-empty command so connection welcome banners (command === '') never trigger this card.
  const trimmedCmd = (command || '').trim();
  if (!trimmedCmd) {
    return false;
  }
  if (splitPipeline(trimmedCmd).length > 1) return false;
  const { prog } = unwrapCommand(trimmedCmd);
  if (prog && STANDARD_NON_INTERACTIVE_UTILITIES.has(prog.toLowerCase())) {
    return false;
  }
  const stripped = output
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .trimEnd();
  const lastNonEmptyLine = stripped
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  if (lastNonEmptyLine && UNANSWERED_PASSWORD_PROMPT_LINE_REGEX.test(lastNonEmptyLine)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3. Command Parsing & Lexical Helpers
// ---------------------------------------------------------------------------

/** Safely tokenize argument string into tokens, respecting quotes and escapes */
export function tokenizeArgs(s: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

/** Split command line by top-level pipe character '|' (ignoring pipes inside quotes) */
export function splitPipeline(cmd: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inSingle && !inDouble) {
      if (cmd[i + 1] === '|') {
        cur += '||';
        i++;
        continue;
      }
      segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * Splits a pasted multiline shell snippet into individual executable shell statements while keeping
 * heredocs (`<< 'EOF' ... EOF`), quoted strings, backslash continuations (`\`), trailing pipe/logic
 * continuations (`|`, `||`, `&&`), and compound control blocks (`if..fi`, `for/while/until..done`,
 * `case..esac`, `{ .. }`, `( .. )`) intact as single statements.
 */
export interface SplitMultilineOptions {
  /**
   * When true (non-subshell persistent SSH channel), contiguous background-job chains
   * (`cmd &` followed by `$!` or `wait`) are kept together so `$!` and background stdout
   * remain shared, while regular assignments, `read`, and sequential commands still split
   * into separate clear blocks.
   */
  preserveBackgroundGroups?: boolean;
}

export function splitMultilineShellCommands(
  input: string,
  options: SplitMultilineOptions = {}
): string[] {
  const normalized = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.includes('\n')) {
    const single = normalized.trim();
    return single ? [single] : [];
  }

  const lines = normalized.split('\n');
  const statements: string[] = [];
  let currentLines: string[] = [];
  const heredocStack: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let inSingle = false;
  let inDouble = false;
  let compoundDepth = 0;
  let braceDepth = 0;
  let parenDepth = 0;

  const flushCurrent = () => {
    const stmt = currentLines.join('\n').trim();
    if (stmt) {
      statements.push(stmt);
    }
    currentLines = [];
  };

  const scanShellLine = (line: string) => {
    // Strip unquoted trailing comment for syntactic keyword/operator analysis
    let code = '';
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escaped) {
        code += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\' && !inSingle) {
        code += ch;
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        code += ch;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        code += ch;
        continue;
      }
      if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
        break;
      }
      if (!inSingle && !inDouble) {
        if (ch === '{' && (i === 0 || /[\s;(&|]/.test(line[i - 1]))) {
          braceDepth++;
        } else if (ch === '}' && braceDepth > 0 && (i === 0 || /[\s;)]/.test(line[i - 1]))) {
          braceDepth--;
        } else if (ch === '(') {
          parenDepth++;
        } else if (ch === ')' && parenDepth > 0) {
          parenDepth--;
        }
      }
      code += ch;
    }

    // Detect heredoc openers outside quotes (ignore here-strings `<<<`)
    if (!inSingle && !inDouble) {
      const heredocRe = /(^|[^<])<<(-)?\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/g;
      let m: RegExpExecArray | null;
      while ((m = heredocRe.exec(code)) !== null) {
        const matchStart = m.index + (m[1] ? m[1].length : 0);
        if (code.slice(matchStart, matchStart + 3) === '<<<') continue;
        const delim = m[3] || m[4] || m[5];
        if (delim) {
          heredocStack.push({ delimiter: delim, stripTabs: Boolean(m[2]) });
        }
      }

      // Track compound shell blocks (`if..fi`, `case..esac`, `for/while/until/select..done`)
      const tokens = code.split(/[;\s|&()]+/).filter(Boolean);
      for (const tok of tokens) {
        if (tok === 'if' || tok === 'case' || tok === 'for' || tok === 'while' || tok === 'until' || tok === 'select') {
          compoundDepth++;
        } else if ((tok === 'fi' || tok === 'esac' || tok === 'done') && compoundDepth > 0) {
          compoundDepth--;
        }
      }
    }

    const trimmedCode = code.trimEnd();
    const endsWithBackslash = /(^|[^\\])(?:\\\\)*\\$/.test(trimmedCode);
    const endsWithCaret = /(^|\s)\^$/.test(trimmedCode);
    const endsWithContinuationOp = /(?:&&|\|\||\|)$/.test(trimmedCode);
    return { endsWithContinuation: endsWithBackslash || endsWithCaret || endsWithContinuationOp };
  };

  for (const rawLine of lines) {
    // Inside an active heredoc: copy verbatim until delimiter line matches
    if (heredocStack.length > 0) {
      currentLines.push(rawLine);
      const top = heredocStack[0];
      const candidate = top.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
      if (candidate === top.delimiter) {
        heredocStack.shift();
        if (
          heredocStack.length === 0 &&
          !inSingle &&
          !inDouble &&
          compoundDepth === 0 &&
          braceDepth === 0 &&
          parenDepth === 0
        ) {
          flushCurrent();
        }
      }
      continue;
    }

    const trimmed = rawLine.trim();
    // Skip empty lines between top-level statements, but preserve standalone `# ...` comment lines
    // as ordered statements so batch-pasted scripts display every comment line just like single runs.
    if (
      currentLines.length === 0 &&
      !inSingle &&
      !inDouble &&
      compoundDepth === 0 &&
      braceDepth === 0 &&
      parenDepth === 0
    ) {
      if (!trimmed) {
        continue;
      }
      if (trimmed.startsWith('#')) {
        statements.push(trimmed);
        continue;
      }
    }

    currentLines.push(rawLine);
    const { endsWithContinuation } = scanShellLine(rawLine);

    if (
      heredocStack.length === 0 &&
      !inSingle &&
      !inDouble &&
      compoundDepth === 0 &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      !endsWithContinuation
    ) {
      flushCurrent();
    }
  }

  if (currentLines.length > 0) {
    flushCurrent();
  }

  if (statements.length <= 1 || !options.preserveBackgroundGroups) {
    return statements;
  }

  // Group ONLY contiguous background-job chains (`... &` + subsequent statements referencing `$!` or `wait`)
  // while keeping variable assignments (`C=...`, `BODY=...`), `read`, and independent commands as separate blocks!
  const grouped: string[] = [];
  let i = 0;
  while (i < statements.length) {
    const stmt = statements[i];
    const endsWithBg = /(?:^|[^&<>|\\])&\s*$/.test(stmt.trim());
    if (endsWithBg && i + 1 < statements.length) {
      let j = i + 1;
      let consumedAny = false;
      while (j < statements.length) {
        const next = statements[j];
        const nextTrim = next.trim();
        const usesBgJob =
          !nextTrim.startsWith('#') &&
          (/\$!/.test(next) || /(?:^|[;\s]|&&|\|\|)(?:wait|kill|fg|bg|disown)\b/.test(next));
        if (usesBgJob) {
          consumedAny = true;
          j++;
        } else {
          break;
        }
      }
      if (consumedAny) {
        grouped.push(statements.slice(i, j).join('\n'));
        i = j;
        continue;
      }
    }
    grouped.push(stmt);
    i++;
  }

  return grouped;
}

/** Strip sudo, env vars, time wrappers and return the target program and arguments */
export function unwrapCommand(cmd: string): { prog: string; rest: string } {
  let s = cmd.trim();
  for (let guard = 0; guard < 6; guard++) {
    const m = s.match(/^(sudo(\s+-[a-zA-Z]+(\s+\S+)?)*|time|nice(\s+-n\s*-?\d+)?|nohup|exec|command|builtin|env(\s+-\S+)*|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+/);
    if (!m) break;
    s = s.slice(m[0].length);
  }
  const first = s.match(/^(\S+)\s*([\s\S]*)$/);
  if (!first) return { prog: '', rest: '' };
  const rawProg = first[1].replace(/^.*[\\/]/, ''); // Strip path prefix: /usr/bin/top -> top
  const prog = rawProg.replace(/\.(exe|cmd|bat|ps1)$/i, '');
  return { prog, rest: first[2] || '' };
}

/** Accurately determine whether an ssh command is an interactive remote shell session */
function isSshInteractive(rest: string): boolean {
  const tokens = tokenizeArgs(rest);
  const argFlags = new Set([
    'p', 'i', 'l', 'o', 'c', 'm', 'b', 'B', 'D', 'E', 'e', 'F', 'I', 'J', 'L', 'O', 'Q', 'R', 'S', 'W', 'w'
  ]);
  let forceInteractive = false;
  const positionals: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('-')) {
      if (/^-t+$/i.test(t)) forceInteractive = true;
      const opt = t.slice(1, 2);
      if (argFlags.has(opt)) {
        if (t.length === 2 && i + 1 < tokens.length) {
          i++;
        }
      }
    } else {
      positionals.push(t);
    }
  }

  if (forceInteractive) return true;
  return positionals.length <= 1;
}

// ---------------------------------------------------------------------------
// 4. Subshell & TUI Classification
// ---------------------------------------------------------------------------

/**
 * Checks if command starts an interactive subshell (su, sudo -i, nested ssh)
 * that should stream inline within AgentStreamView.
 */
export function isSubshellCommand(command: string, sessionType: string): boolean {
  if (sessionType !== 'ssh' && sessionType !== 'local') return false;
  const raw = command.trim();
  if (!raw) return false;
  const { prog, rest } = unwrapCommand(raw);
  if (!prog) return false;
  const lower = prog.toLowerCase();

  // 1. User switch / privilege escalation interactive shells (su, sudo -i, sudo -s, sudo su)
  if (/^sudo\s+(-i|-s|su\b)/i.test(raw) || (lower === 'su' && !/(^|\s)-c(\s|$)/.test(rest))) {
    return true;
  }

  // 2. Remote interactive shell login (ssh otherhost, telnet switch)
  if (lower === 'ssh') {
    return isSshInteractive(rest);
  }
  if (lower === 'telnet') {
    return !/(^|\s)-l\s+\S+\s+-f\b/.test(rest);
  }

  return false;
}

/**
 * Checks if command is a full-screen interactive TUI program (top, vim, claude, aider, etc.)
 * that requires an alternate screen buffer or raw PTY control.
 */
export function isFullscreenTuiCommand(command: string, sessionType: string): boolean {
  if (sessionType !== 'ssh' && sessionType !== 'local') return false;
  const raw = command.trim();
  if (!raw) return false;

  // Pipeline check: if piped into pager (more, less, fzf), delegate to PTY
  const pipeSegments = splitPipeline(raw);
  if (pipeSegments.length > 1) {
    const lastSeg = pipeSegments[pipeSegments.length - 1];
    const { prog: lastProg, rest: lastRest } = unwrapCommand(lastSeg);
    const lastLower = lastProg.toLowerCase();
    if (PAGER_PROGRAMS.has(lastLower)) {
      const hasOutputRedirect = /(^|\s)\d?>{1,2}\s*\S/.test(lastRest);
      if (!hasOutputRedirect) return true;
    }
    return false;
  }

  // If entire command redirects output to file (> or >>), it is non-interactive batch
  const hasFileRedirect = /(^|\s)\d?>{1,2}\s*\S/.test(raw);
  if (hasFileRedirect) return false;

  const { prog, rest } = unwrapCommand(raw);
  if (!prog) return false;
  const lower = prog.toLowerCase();
  const trimmedRest = rest.trim();

  // 0. Container interactive TTY sessions (docker, podman, kubectl): ONLY interactive when -it or -ti is specified
  if (lower === 'docker' || lower === 'podman' || lower === 'kubectl') {
    return /(^|\s)-(it|ti|[a-z]*t[a-z]*i|[a-z]*i[a-z]*t)(\s|$)/.test(rest);
  }

  // 1. Standard non-interactive utilities and package managers must NEVER trigger full-screen PTY
  if (STANDARD_NON_INTERACTIVE_UTILITIES.has(lower)) {
    return false;
  }

  // 2. If explicit batch / quiet / print / version flags are present, it is non-interactive
  if (BATCH_OR_NON_INTERACTIVE_FLAGS.test(trimmedRest)) {
    return false;
  }

  // 3. Baseline classic TUI programs (top, htop, watch, vim, nano, claude, etc.)
  if (lower === 'top') {
    return !/(^|\s)-[a-zA-Z]*b/.test(rest);
  }
  if (lower === 'watch') return true;
  if (PAGER_PROGRAMS.has(lower)) return true;
  if (BASELINE_FULLSCREEN_PROGRAMS.has(lower)) return true;

  // 4. Dynamically learned interactive programs from user sessions (supports both `prog` and `prog subcmd`)
  const learned = getLearnedInteractiveCommands();
  const firstSubToken = tokenizeArgs(trimmedRest)[0]?.toLowerCase() || '';
  if (learned.has(lower) || (firstSubToken && learned.has(`${lower} ${firstSubToken}`))) {
    return true;
  }

  // 5. Interactive subcommands (e.g. ollama run model, gh copilot)
  if (INTERACTIVE_SUBCOMMAND_REGEX.test(trimmedRest)) {
    return true;
  }

  // 6. Generic interactive naming conventions (-tui, repl, chat, agent, wizard)
  if (INTERACTIVE_NAME_SUFFIX_REGEX.test(lower)) {
    return true;
  }

  // 7. Bare invocation heuristic for known REPLs, interactive suffixes, or learned tools
  if (!trimmedRest && (REPL_PROGRAMS.has(lower) || INTERACTIVE_NAME_SUFFIX_REGEX.test(lower))) {
    return true;
  }

  return false;
}

/**
 * Universal interactive command gatekeeper.
 * Returns true if command requires real PTY (subshell or fullscreen TUI).
 */
export function isInteractiveCommand(command: string, sessionType: string): boolean {
  if (sessionType !== 'ssh' && sessionType !== 'local') return false;
  const raw = command.trim();
  if (!raw) return false;

  const { prog, rest } = unwrapCommand(raw);
  if (!prog) return false;
  const lower = prog.toLowerCase();
  const trimmedRest = rest.trim();
  const hasHelpOrVersion = /(^|\s)(-h|--help|-V|--version)(\s|$)/.test(` ${trimmedRest}`);

  if (isSubshellCommand(raw, sessionType)) return true;
  if (isFullscreenTuiCommand(raw, sessionType)) return true;

  // Piped or stdin-redirected commands (e.g. `echo pass | vncpasswd -f > ~/.vnc/passwd`)
  // are non-interactive batch flows and must not hijack into a foreground PTY.
  if (splitPipeline(raw).length > 1 || /(^|\s)\d?<|<<</.test(raw)) {
    return false;
  }

  // Interactive auth subcommands of standard CLI tools:
  // On SSH, these run in-place via inline PTY (`script -qefc` + FIFO) without jumping screens.
  if (sessionType === 'local') {
    if (lower === 'docker' || lower === 'podman' || lower === 'nerdctl') {
      const sub = tokenizeArgs(trimmedRest).find((tok) => !tok.startsWith('-'))?.toLowerCase() || '';
      if (sub === 'login') {
        return !hasHelpOrVersion && !/(^|\s)(-p|--password|--password-stdin)(\s|=|$)/.test(` ${trimmedRest}`);
      }
    }
    if (lower === 'npm' || lower === 'pnpm' || lower === 'yarn') {
      const sub = tokenizeArgs(trimmedRest).find((tok) => !tok.startsWith('-'))?.toLowerCase() || '';
      if (sub === 'login' || sub === 'adduser') {
        return !hasHelpOrVersion;
      }
    }
  }

  // 0. Standard non-interactive utilities and package managers must NEVER trigger PTY
  if (STANDARD_NON_INTERACTIVE_UTILITIES.has(lower)) {
    return false;
  }

  // Remote programs with non-interactive flags or batch files
  if (REMOTE_PROGRAMS.has(lower)) {
    if (lower === 'sftp') return !/(^|\s)-b\s+\S+/.test(rest);
    if (lower === 'ftp') return !/(^|\s)-s:\S+/.test(rest);
    return true;
  }

  // Line-oriented password / credential / setup tools:
  // On SSH sessions, keep them in-place via inline PTY (`script -qefc` + FIFO) so there is zero screen jump.
  // Only fall back to full-screen InteractiveTerminal for local sessions where no inline SSH FIFO exists.
  if (sessionType === 'local') {
    if (
      /(?:^|[-_a-z0-9])passwd$/i.test(lower) &&
      !/^(?:chpasswd|mkpasswd|makepasswd)$/i.test(lower)
    ) {
      if (hasHelpOrVersion) return false;
      if (lower === 'vncpasswd' || /vncpasswd$/i.test(lower)) {
        return !/(^|\s)(-f|--filter)(\s|$)/i.test(` ${trimmedRest}`);
      }
      if (lower === 'htpasswd' || lower === 'mosquitto_passwd') {
        return !/(^|\s)(-[a-zA-Z]*[biD]|--batch)(\s|$)/.test(` ${trimmedRest}`);
      }
      if (lower === 'smbpasswd') {
        return !/(^|\s)(-[a-zA-Z]*[sde]|--stdin)(\s|$)/.test(` ${trimmedRest}`);
      }
      if (lower === 'passwd') {
        return !/(^|\s)(--stdin|-S|--status|-d|--delete|-l|--lock|-u|--unlock|-e|--expire)(\s|$)/.test(
          ` ${trimmedRest}`
        );
      }
      return !/(^|\s)(--stdin|--batch|--non-interactive|-f)(\s|$)/i.test(` ${trimmedRest}`);
    }

    if (lower === 'x11vnc' && /(^|\s)-storepasswd(\s|$)/i.test(` ${trimmedRest}`)) {
      if (hasHelpOrVersion) return false;
      const tokens = tokenizeArgs(trimmedRest);
      const idx = tokens.findIndex((tok) => tok.toLowerCase() === '-storepasswd');
      const afterArgs: string[] = [];
      for (let i = idx + 1; i < tokens.length; i++) {
        if (tokens[i].startsWith('-')) break;
        afterArgs.push(tokens[i]);
      }
      return afterArgs.length < 2;
    }

    if (lower === 'ssh-copy-id' || lower === 'kinit') {
      return !hasHelpOrVersion;
    }
    if (lower === 'ssh-keygen') {
      return !/(^|\s)(-[RFHBlieyQMTN]|-h|--help|-V|--version)(\s|$)/.test(` ${trimmedRest}`);
    }
    if (lower === 'mysql_secure_installation' || lower === 'mariadb-secure-installation') {
      return !hasHelpOrVersion && !/(^|\s)(--non-interactive|--noninteractive)(\s|$)/i.test(` ${trimmedRest}`);
    }
    if (lower === 'adduser') {
      return !hasHelpOrVersion && !/(^|\s)(--disabled-password|--disabled-login|--gecos)(\s|$)/i.test(` ${trimmedRest}`);
    }
    if (lower === 'chsh' || lower === 'chfn') {
      return !hasHelpOrVersion && !/(^|\s)(-[slfrwho]|--shell|--list-shells)(\s|$)/.test(` ${trimmedRest}`);
    }
    if (lower === 'cryptsetup') {
      const sub = tokenizeArgs(trimmedRest).find((tok) => !tok.startsWith('-'))?.toLowerCase() || '';
      if (/^(luksformat|open|luksopen|luksaddkey|lukschangekey|luksremovekey)$/.test(sub)) {
        return !hasHelpOrVersion && !/(^|\s)(-d|--key-file|-q|--batch-mode)(\s|=|$)/.test(` ${trimmedRest}`);
      }
    }
  }

  // Full-screen / cursor-addressed system configuration and TUI tools
  if (lower === 'dpkg-reconfigure') {
    return !hasHelpOrVersion && !/(^|\s)(--non-interactive|--noninteractive|-f\s*noninteractive)(\s|$)/i.test(` ${trimmedRest}`);
  }
  if (/^(fdisk|cfdisk|gdisk|parted)$/.test(lower)) return !hasHelpOrVersion;
  if (lower === 'crontab') return /(^|\s)-e(\s|$)/.test(rest);
  if (lower === 'systemctl') return /^(edit)\b/.test(trimmedRest);
  if (lower === 'mtr') return !/(^|\s)(-r|--report|-w|--report-wide|-j|--json|-c\s*\d+)/.test(rest);

  // REPL / database client shells
  if (REPL_PROGRAMS.has(lower) || REPL_PROGRAMS.has(prog)) {
    if (BATCH_OR_NON_INTERACTIVE_FLAGS.test(` ${rest}`)) return false;
    if (/^(mysql|mariadb|psql|clickhouse-client|cqlsh|influx|mongo|mongosh)$/.test(lower)) {
      return true;
    }
    const positional = rest
      .replace(/(^|\s)-(h|p|a|n|u|P|U|d|H|S)\s+\S+/g, ' ')
      .split(/\s+/)
      .filter((a) => a && !a.startsWith('-'));
    if (lower === 'sqlite3') return positional.length <= 1;
    return positional.length === 0;
  }

  return false;
}

/**
 * Detects long-running package manager, container image, or file transfer commands
 * whose native animated progress bars require a real TTY (`isatty(1) == true`).
 * Routing manual invocations through InteractiveTerminal renders live colored progress bars
 * and seamlessly folds the final transcript back into a normal stream block on exit.
 */
export function isProgressBarCommand(command: string, sessionType: string): boolean {
  if (sessionType !== 'ssh' && sessionType !== 'local') return false;
  const raw = command.trim();
  if (!raw) return false;

  // Never hijack backgrounded commands (`&`), file redirects (`>`), or piped filters (`| grep`)
  if (/&\s*$/.test(raw) || /(^|\s)\d?>{1,2}\s*\S/.test(raw)) return false;
  if (splitPipeline(raw).length > 1) return false;

  // Check each chained segment (`&&` or `;`) so `dnf install -y epel-release && dnf install -y xterm` matches
  const segments = raw
    .split(/\s*(?:&&|;)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const { prog, rest } = unwrapCommand(seg);
    if (!prog) continue;
    const lower = prog.toLowerCase();
    const trimmedRest = rest.trim();

    // Respect explicit quiet / silent / help / version flags
    if (/(^|\s)(-q|--quiet|-s|--silent|-h|--help|-V|--version)(\s|$)/.test(` ${trimmedRest}`)) {
      continue;
    }

    const tokens = tokenizeArgs(trimmedRest).filter((tok) => !tok.startsWith('-'));
    const sub = (tokens[0] || '').toLowerCase();
    const sub2 = (tokens[1] || '').toLowerCase();

    if (/^(dnf|yum|apt|apt-get|zypper|apk|brew|winget|choco|scoop)$/.test(lower)) {
      if (
        /^(install|reinstall|update|upgrade|dist-upgrade|full-upgrade|remove|erase|autoremove|makecache|download|groupinstall|add|sync|fetch)$/.test(
          sub
        )
      ) {
        return true;
      }
    }
    if (lower === 'pacman' && /(^|\s)-[a-zA-Z]*[SU]/.test(` ${trimmedRest}`)) {
      return true;
    }
    if (/^(pip|pip3|uv)$/.test(lower) && /^(install|download|sync|pip)$/.test(sub)) {
      return true;
    }
    if (/^(conda|mamba)$/.test(lower) && /^(install|create|update|upgrade)$/.test(sub)) {
      return true;
    }
    if (/^(npm|pnpm|yarn|bun)$/.test(lower) && /^(i|install|add|up|update|upgrade|ci)$/.test(sub)) {
      return true;
    }
    if (lower === 'cargo' && /^(build|install|update|fetch|check|test|run)$/.test(sub)) {
      return true;
    }
    if (/^(docker|podman|nerdctl|crictl|ctr)$/.test(lower)) {
      if (/^(pull|push|build|buildx)$/.test(sub)) return true;
      if (sub === 'compose' && /^(up|pull|build)$/.test(sub2)) return true;
      if (sub === 'image' && /^(pull|push|build)$/.test(sub2)) return true;
    }
    if (lower === 'ollama' && /^(pull|push)$/.test(sub)) {
      return true;
    }
    if (/^(wget|scp|rsync|pv|aria2c|axel)$/.test(lower) && trimmedRest.length > 0) {
      return true;
    }
    if (lower === 'curl' && /(^|\s)(-#|--progress-bar|-o\b|-O\b|--output\b)/.test(` ${trimmedRest}`)) {
      return true;
    }
    if (lower === 'git' && /^(clone|fetch|pull|push)$/.test(sub)) {
      return true;
    }
    if (lower === 'dd' && /status=progress/i.test(trimmedRest)) {
      return true;
    }
  }

  return false;
}
