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
            !MULTI_SUBCOMMAND_CLI_FAMILIES.has(s)
        );
      if (filtered.length !== arr.length) {
        localStorage.setItem(STORAGE_KEY_INTERACTIVE_COMMANDS, JSON.stringify(filtered));
      }
      return new Set(filtered);
    }
  } catch (_e) {
    /* ignore parse error */
  }
  return new Set();
}

export function rememberInteractiveCommand(progOrCmd: string): void {
  try {
    const { prog, rest } = unwrapCommand(progOrCmd);
    if (!prog) return;
    const lower = prog.toLowerCase().trim();
    if (!lower || STANDARD_NON_INTERACTIVE_UTILITIES.has(lower)) return;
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
    /* ignore storage error */
  }
}

export function forgetInteractiveCommand(prog: string): void {
  try {
    const lower = prog.toLowerCase().trim();
    const set = getLearnedInteractiveCommands();
    set.delete(lower);
    localStorage.setItem(STORAGE_KEY_INTERACTIVE_COMMANDS, JSON.stringify(Array.from(set)));
  } catch (_e) {
    /* ignore storage error */
  }
}

export function resetLearnedInteractiveCommands(): void {
  try {
    localStorage.removeItem(STORAGE_KEY_INTERACTIVE_COMMANDS);
  } catch (_e) {
    /* ignore */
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

/**
 * Inspects execution output to detect whether any command failed or warned due to missing TTY/stdin.
 */
export function isRequiresTtyOutput(output: string): boolean {
  if (!output) return false;
  return TTY_DEMAND_PATTERNS.some((pattern) => pattern.test(output));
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

  // 0. Standard non-interactive utilities and package managers must NEVER trigger full-screen PTY
  if (STANDARD_NON_INTERACTIVE_UTILITIES.has(lower)) {
    return false;
  }

  // 1. If explicit batch / quiet / print / version flags are present, it is non-interactive
  if (BATCH_OR_NON_INTERACTIVE_FLAGS.test(trimmedRest)) {
    return false;
  }

  // 2. Baseline classic TUI programs (top, htop, watch, vim, nano, claude, etc.)
  if (lower === 'top') {
    return !/(^|\s)-[a-zA-Z]*b/.test(rest);
  }
  if (lower === 'watch') return true;
  if (PAGER_PROGRAMS.has(lower)) return true;
  if (BASELINE_FULLSCREEN_PROGRAMS.has(lower)) return true;

  // 3. Dynamically learned interactive programs from user sessions (supports both `prog` and `prog subcmd`)
  const learned = getLearnedInteractiveCommands();
  const firstSubToken = tokenizeArgs(trimmedRest)[0]?.toLowerCase() || '';
  if (learned.has(lower) || (firstSubToken && learned.has(`${lower} ${firstSubToken}`))) {
    return true;
  }

  // 4. Container sessions (docker, podman, kubectl): ONLY interactive when -it or -ti is specified
  if (lower === 'docker' || lower === 'podman' || lower === 'kubectl') {
    return /(^|\s)-(it|ti|[a-z]*t[a-z]*i|[a-z]*i[a-z]*t)(\s|$)/.test(rest);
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

  // 0. Standard non-interactive utilities and package managers must NEVER trigger PTY
  if (STANDARD_NON_INTERACTIVE_UTILITIES.has(lower)) {
    return false;
  }

  if (isSubshellCommand(raw, sessionType)) return true;
  if (isFullscreenTuiCommand(raw, sessionType)) return true;

  // Remote programs with non-interactive flags or batch files
  if (REMOTE_PROGRAMS.has(lower)) {
    if (lower === 'sftp') return !/(^|\s)-b\s+\S+/.test(rest);
    if (lower === 'ftp') return !/(^|\s)-s:\S+/.test(rest);
    return true;
  }

  // System configuration and interactive tools
  if (lower === 'passwd') return true;
  if (/^(fdisk|cfdisk|gdisk|parted)$/.test(lower)) return true;
  if (lower === 'crontab') return /(^|\s)-e(\s|$)/.test(rest);
  if (lower === 'systemctl') return /^(edit)\b/.test(rest.trim());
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
