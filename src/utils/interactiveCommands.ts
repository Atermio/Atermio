/**
 * Determines if a command must run in real PTY for native interactive behavior.
 *
 * These programs require alternate screen buffer, raw input, or cursor positioning.
 * Standard pipe execution causes errors (e.g. top: failed tty get) or broken layouts.
 * Handled directly by xterm.js + PTY.
 */

// Full-screen / dynamic dashboard programs
const FULLSCREEN_PROGRAMS = new Set([
  'top', 'htop', 'atop', 'btop', 'bpytop', 'gtop', 'glances', 'nmon', 'iotop', 'iftop',
  'nload', 'nethogs', 'bmon', 'slurm', 'powertop',
  'watch',
  'vi', 'vim', 'nvim', 'view', 'vimdiff', 'nano', 'pico', 'emacs', 'joe', 'mcedit', 'micro',
  'mc', 'ranger', 'nnn', 'lf', 'vifm', 'ncdu', 'tig', 'lazygit', 'lazydocker', 'k9s', 'ctop',
  'tmux', 'screen', 'byobu', 'zellij',
  'visudo', 'vipw', 'vigr', 'sudoedit',
  'alsamixer', 'nmtui', 'nmtui-edit', 'nmtui-connect', 'setup', 'system-config-network-tui',
  'dialog', 'whiptail', 'sl', 'cmatrix',
]);

// Pager programs (more, less, etc.)
const PAGER_PROGRAMS = new Set([
  'more', 'less', 'most', 'man', 'info', 'pinfo', 'fzf', 'peco',
]);

// Remote login and connection utilities
const REMOTE_PROGRAMS = new Set([
  'ssh', 'telnet', 'sftp', 'ftp', 'lftp', 'mosh', 'rlogin', 'rsh', 'minicom', 'picocom',
]);

// REPL / interactive interpreters: enter interactive mode without scripts or -c/-e
const REPL_PROGRAMS = new Set([
  'python', 'python2', 'python3', 'ipython', 'node', 'deno', 'irb', 'pry', 'php', 'lua', 'R', 'ghci', 'scala', 'erl', 'iex',
  'mysql', 'mariadb', 'psql', 'sqlite3', 'redis-cli', 'mongo', 'mongosh', 'clickhouse-client', 'cqlsh', 'influx',
  'bash', 'sh', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'dash', 'pwsh', 'powershell', 'cmd',
  'gdb', 'lldb', 'bc', 'dc', 'nslookup',
]);

// Package managers interactive install/remove (prompts for confirmation [Y/n] without -y / -q)
const PKG_MANAGERS = new Set([
  'apt', 'apt-get', 'yum', 'dnf', 'pacman', 'zypper', 'apk',
]);

// Flags indicating that REPL programs are running non-interactively
const NON_INTERACTIVE_REPL_FLAGS = /(^|\s)(-c|-e|--eval|--execute|-m|--version|-V|--help|-h|-f|--file|-E|-p)(\s|=|$)/;

/** Safely tokenize argument string into tokens, respecting quotes and escapes */
function tokenizeArgs(s: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

/** Split command line by top-level pipe character '|' (ignoring pipes inside quotes) */
function splitPipeline(cmd: string): string[] {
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
  const prog = first[1].replace(/^.*[\\/]/, ''); // Strip path prefix: /usr/bin/top -> top
  return { prog, rest: first[2] || '' };
}

/** Accurately determine whether an ssh command is an interactive remote shell session */
function isSshInteractive(rest: string): boolean {
  const tokens = tokenizeArgs(rest);
  // OpenSSH flags with explicit arguments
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
        // If '-p 22', skip next token
        if (t.length === 2 && i + 1 < tokens.length) {
          i++;
        }
      }
    } else {
      positionals.push(t);
    }
  }

  if (forceInteractive) return true;
  // positionals[0] is remote destination [user@]hostname. If no further positional args, it is interactive
  return positionals.length <= 1;
}

export function isInteractiveCommand(command: string, sessionType: string): boolean {
  if (sessionType !== 'ssh' && sessionType !== 'local') return false;
  const raw = command.trim();
  if (!raw) return false;

  // 1. Pipeline commands: if the last stage is a pager (more, less, fzf, etc.), delegate to PTY
  const pipeSegments = splitPipeline(raw);
  if (pipeSegments.length > 1) {
    const lastSeg = pipeSegments[pipeSegments.length - 1];
    const { prog: lastProg, rest: lastRest } = unwrapCommand(lastSeg);
    const lastLower = lastProg.toLowerCase();
    if (PAGER_PROGRAMS.has(lastLower)) {
      // If output is redirected to file, no interaction needed
      const hasOutputRedirect = /(^|\s)\d?>{1,2}\s*\S/.test(lastRest);
      if (!hasOutputRedirect) return true;
    }
    return false;
  }

  // Output redirected to file (> or >>)
  const hasFileRedirect = /(^|\s)\d?>{1,2}\s*\S/.test(raw);
  if (hasFileRedirect) return false;

  const { prog, rest } = unwrapCommand(raw);
  if (!prog) return false;
  const lower = prog.toLowerCase();

  // 2. User switch / privilege escalation interactive shells
  if (/^sudo\s+(-i|-s|su\b)/.test(raw) || (lower === 'su' && !/(^|\s)-c(\s|$)/.test(rest))) return true;

  // 3. top and watch
  if (lower === 'top') {
    // top -b is batch text mode
    if (/(^|\s)-[a-zA-Z]*b/.test(rest)) return false;
    return true;
  }
  if (lower === 'watch') return true;

  // 4. Pager programs (more, less, most, man, info)
  if (PAGER_PROGRAMS.has(lower)) {
    return true;
  }

  // 5. Remote login utilities (ssh, telnet, sftp, ftp, lftp, mosh)
  if (REMOTE_PROGRAMS.has(lower)) {
    if (lower === 'ssh') {
      return isSshInteractive(rest);
    }
    if (lower === 'sftp') {
      return !/(^|\s)-b\s+\S+/.test(rest); // sftp -b batchfile
    }
    if (lower === 'ftp') {
      return !/(^|\s)-s:\S+/.test(rest);
    }
    return true;
  }

  // 6. System configuration and interactive tools
  if (lower === 'passwd') return true;
  if (/^(fdisk|cfdisk|gdisk|parted)$/.test(lower)) return true;
  if (lower === 'crontab') return /(^|\s)-e(\s|$)/.test(rest);
  if (lower === 'systemctl') return /^(edit)\b/.test(rest.trim());
  if (lower === 'mtr') return !/(^|\s)(-r|--report|-w|--report-wide|-j|--json|-c\s*\d+)/.test(rest);

  // 7. Git interactive commands (git commit, git log / diff, git add -p, git rebase -i)
  if (lower === 'git') {
    const trimmedRest = rest.trim();
    if (/^(add\s+(-p|-i|--patch|--interactive)|rebase\s+(-i|--interactive))\b/.test(trimmedRest)) return true;
    if (/^commit\b/.test(trimmedRest) && !/(^|\s)(-m\b|--message\b|-F\b|--no-edit\b|-C\b)/.test(trimmedRest)) return true;
    if (/^(log|diff|show)\b/.test(trimmedRest) && !/(^|\s)--no-pager(\s|$)/.test(trimmedRest)) return true;
  }

  // 8. Container interactive mode
  if (lower === 'docker' || lower === 'podman' || lower === 'kubectl') {
    return /(^|\s)-(it|ti|[a-z]*t[a-z]*i|[a-z]*i[a-z]*t)(\s|$)/.test(rest) && /\b(exec|run|attach)\b/.test(rest);
  }

  // 9. Package managers without -y / -q flags
  if (PKG_MANAGERS.has(lower)) {
    const tokens = tokenizeArgs(rest);
    const hasAssumeyes = tokens.some((t) => /^(-y|--yes|--assumeyes|-q|--quiet|--noconfirm)$/i.test(t));
    const isInteractiveAction = tokens.some((t) =>
      /^(install|remove|purge|erase|update|upgrade|dist-upgrade|reinstall|-S|-R)$/i.test(t)
    );
    if (isInteractiveAction && !hasAssumeyes) {
      return true;
    }
  }

  // 10. Fullscreen TUI programs (vim, nano, htop, etc.)
  if (FULLSCREEN_PROGRAMS.has(lower)) {
    return true;
  }

  // 11. REPL / database client shells
  if (REPL_PROGRAMS.has(lower) || REPL_PROGRAMS.has(prog)) {
    if (NON_INTERACTIVE_REPL_FLAGS.test(` ${rest}`)) return false;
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
