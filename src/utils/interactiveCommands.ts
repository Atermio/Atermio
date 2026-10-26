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

// REPL / 交互式解释器：不带脚本或 -c/-e 参数时进入交互模式
const REPL_PROGRAMS = new Set([
  'python', 'python2', 'python3', 'ipython', 'node', 'deno', 'irb', 'pry', 'php', 'lua', 'R', 'ghci', 'scala', 'erl', 'iex',
  'mysql', 'mariadb', 'psql', 'sqlite3', 'redis-cli', 'mongo', 'mongosh', 'clickhouse-client', 'cqlsh', 'influx',
  'bash', 'sh', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'dash', 'pwsh', 'powershell', 'cmd',
  'gdb', 'lldb', 'bc', 'dc', 'nslookup',
]);

// 包管理器交互式安装/卸载命令（未带 -y / -q 等免确认参数时需在 TTY 中提示确认 [Y/n]）
const PKG_MANAGERS = new Set([
  'apt', 'apt-get', 'yum', 'dnf', 'pacman', 'zypper', 'apk',
]);

// 这些参数说明 REPL 程序是在非交互地执行脚本/语句
const NON_INTERACTIVE_REPL_FLAGS = /(^|\s)(-c|-e|--eval|--execute|-m|--version|-V|--help|-h|-f|--file|-E|-p)(\s|=|$)/;

/** 安全地将参数字符串切分为 token 列表，正确处理双引号、单引号与转义 */
function tokenizeArgs(s: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

/** 将命令行按顶层管道符 `|` 分割（忽略引号内的管道符） */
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

/** 去掉前置的 sudo / env 赋值 / time 等包装，返回真正执行的程序及参数 */
export function unwrapCommand(cmd: string): { prog: string; rest: string } {
  let s = cmd.trim();
  for (let guard = 0; guard < 6; guard++) {
    const m = s.match(/^(sudo(\s+-[a-zA-Z]+(\s+\S+)?)*|time|nice(\s+-n\s*-?\d+)?|nohup|exec|command|builtin|env(\s+-\S+)*|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+/);
    if (!m) break;
    s = s.slice(m[0].length);
  }
  const first = s.match(/^(\S+)\s*([\s\S]*)$/);
  if (!first) return { prog: '', rest: '' };
  const prog = first[1].replace(/^.*[\\/]/, ''); // 去掉路径前缀：/usr/bin/top -> top
  return { prog, rest: first[2] || '' };
}

/** 精准判断 ssh 命令行是否为交互式远程登录会话（支持各类常用 -p/-i/-o/-l/-J 组合） */
function isSshInteractive(rest: string): boolean {
  const tokens = tokenizeArgs(rest);
  // OpenSSH 中带有显式参数的选项列表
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
        // 若为 '-p' 且参数为后续独立的 '22'，则跳过下一个 token
        if (t.length === 2 && i + 1 < tokens.length) {
          i++;
        }
      }
    } else {
      positionals.push(t);
    }
  }

  if (forceInteractive) return true;
  // positionals[0] 是远程目标 [user@]hostname，若没有更多位置参数，说明是交互式 Shell
  // 若有 >=2 个位置参数（如 ssh host uptime），则为非交互式单条远程命令
  return positionals.length <= 1;
}

export function isInteractiveCommand(command: string, sessionType: string): boolean {
  if (sessionType !== 'ssh' && sessionType !== 'local') return false;
  const raw = command.trim();
  if (!raw) return false;

  // 1. 处理管道命令：如果管道最后一级是分页器（more, less, most, fzf 等），整体必须交由 PTY 交互接管
  const pipeSegments = splitPipeline(raw);
  if (pipeSegments.length > 1) {
    const lastSeg = pipeSegments[pipeSegments.length - 1];
    const { prog: lastProg, rest: lastRest } = unwrapCommand(lastSeg);
    const lastLower = lastProg.toLowerCase();
    if (PAGER_PROGRAMS.has(lastLower)) {
      // 若最后重定向到了文件（如 cat file | more > out.txt），则无需交互
      const hasOutputRedirect = /(^|\s)\d?>{1,2}\s*\S/.test(lastRest);
      if (!hasOutputRedirect) return true;
    }
    // 其余普通管道（如 ps -ef | grep java）以纯文本流运行
    return false;
  }

  // 输出被重定向到文件（> 或 >>），说明是保存文件而非屏幕交互
  const hasFileRedirect = /(^|\s)\d?>{1,2}\s*\S/.test(raw);
  if (hasFileRedirect) return false;

  const { prog, rest } = unwrapCommand(raw);
  if (!prog) return false;
  const lower = prog.toLowerCase();

  // 2. 用户切换 / 权限提升交互式登录 shell
  if (/^sudo\s+(-i|-s|su\b)/.test(raw) || (lower === 'su' && !/(^|\s)-c(\s|$)/.test(rest))) return true;

  // 3. top 与 watch
  if (lower === 'top') {
    // top -b 是批处理文本模式，无需 TTY 接管
    if (/(^|\s)-[a-zA-Z]*b/.test(rest)) return false;
    return true;
  }
  if (lower === 'watch') return true;

  // 4. 分页器（more, less, most, man, info）
  if (PAGER_PROGRAMS.has(lower)) {
    return true;
  }

  // 5. 远程连接程序（ssh, telnet, sftp, ftp, lftp, mosh 等）
  if (REMOTE_PROGRAMS.has(lower)) {
    if (lower === 'ssh') {
      return isSshInteractive(rest);
    }
    if (lower === 'sftp') {
      return !/(^|\s)-b\s+\S+/.test(rest); // sftp -b batchfile 是批处理
    }
    if (lower === 'ftp') {
      return !/(^|\s)-s:\S+/.test(rest);
    }
    return true;
  }

  // 6. 系统配置与交互式编辑
  if (lower === 'passwd') return true;
  if (/^(fdisk|cfdisk|gdisk|parted)$/.test(lower)) return true;
  if (lower === 'crontab') return /(^|\s)-e(\s|$)/.test(rest);
  if (lower === 'systemctl') return /^(edit)\b/.test(rest.trim());
  if (lower === 'mtr') return !/(^|\s)(-r|--report|-w|--report-wide|-j|--json|-c\s*\d+)/.test(rest);

  // 7. Git 交互式指令（git commit 触发编辑器，git log / diff 默认使用 pager，git add -p / -i，git rebase -i）
  if (lower === 'git') {
    const trimmedRest = rest.trim();
    if (/^(add\s+(-p|-i|--patch|--interactive)|rebase\s+(-i|--interactive))\b/.test(trimmedRest)) return true;
    if (/^commit\b/.test(trimmedRest) && !/(^|\s)(-m\b|--message\b|-F\b|--no-edit\b|-C\b)/.test(trimmedRest)) return true;
    // git log / diff 未指定 --no-pager 且不是单纯状态查询时需要 PTY 分页查看
    if (/^(log|diff|show)\b/.test(trimmedRest) && !/(^|\s)--no-pager(\s|$)/.test(trimmedRest)) return true;
  }

  // 8. 容器交互模式
  if (lower === 'docker' || lower === 'podman' || lower === 'kubectl') {
    return /(^|\s)-(it|ti|[a-z]*t[a-z]*i|[a-z]*i[a-z]*t)(\s|$)/.test(rest) && /\b(exec|run|attach)\b/.test(rest);
  }

  // 9. 包管理器安装/更新时若缺少 -y / -q 等免确认参数，需要 TTY 进行 [Y/n] 确认交互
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

  // 10. 全屏独占程序（vim, nano, htop 等）
  if (FULLSCREEN_PROGRAMS.has(lower)) {
    return true;
  }

  // 11. REPL / 数据库交互客户端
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
