/**
 * 判断命令是否必须运行在真实 TTY（伪终端）中才能与原生终端表现一致。
 *
 * 这类命令会使用备用屏幕 (alternate screen)、光标定位、原始键盘输入等终端能力，
 * 在普通管道模式下要么直接报错（如 top: failed tty get），要么排版错乱/无法交互。
 * 命中后将交由 xterm.js + PTY 全屏接管，行为与原生 Linux 终端完全一致。
 */

// 全屏 / 动态刷新 / 分页类程序：无论参数如何都需要 TTY
const FULLSCREEN_PROGRAMS = new Set([
  'top', 'htop', 'atop', 'btop', 'bpytop', 'gtop', 'glances', 'nmon', 'iotop', 'iftop',
  'nload', 'nethogs', 'bmon', 'slurm', 'powertop',
  'watch', 'less', 'more', 'most', 'man', 'info', 'pinfo',
  'vi', 'vim', 'nvim', 'view', 'vimdiff', 'nano', 'pico', 'emacs', 'joe', 'mcedit', 'micro',
  'mc', 'ranger', 'nnn', 'lf', 'vifm', 'ncdu', 'tig', 'lazygit', 'lazydocker', 'k9s', 'ctop',
  'tmux', 'screen', 'byobu', 'zellij',
  'visudo', 'vipw', 'vigr', 'sudoedit',
  'alsamixer', 'nmtui', 'nmtui-edit', 'nmtui-connect', 'setup', 'system-config-network-tui',
  'dialog', 'whiptail', 'fzf', 'sl', 'cmatrix',
  'telnet', 'ftp', 'sftp', 'lftp', 'ssh', 'mosh', 'minicom', 'picocom',
  'passwd', 'fdisk', 'gdisk', 'cfdisk', 'parted',
]);

// REPL / 交互式解释器：不带脚本或 -c/-e 参数时进入交互模式
const REPL_PROGRAMS = new Set([
  'python', 'python2', 'python3', 'ipython', 'node', 'deno', 'irb', 'pry', 'php', 'lua', 'R', 'ghci', 'scala', 'erl', 'iex',
  'mysql', 'mariadb', 'psql', 'sqlite3', 'redis-cli', 'mongo', 'mongosh', 'clickhouse-client', 'cqlsh', 'influx',
  'bash', 'sh', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'dash', 'pwsh', 'powershell', 'cmd',
  'gdb', 'lldb', 'bc', 'dc', 'nslookup',
]);

// 这些参数说明 REPL 程序是在非交互地执行脚本/语句
const NON_INTERACTIVE_REPL_FLAGS = /(^|\s)(-c|-e|--eval|--execute|-m|--version|-V|--help|-h|-f|--file|-E|-p)(\s|=|$)/;

/** 去掉前置的 sudo / env 赋值 / time 等包装，返回真正执行的程序及参数 */
function unwrapCommand(cmd: string): { prog: string; rest: string } {
  let s = cmd.trim();
  // 仅分析管道/逻辑连接中的第一段：像 `top -b | head` 这样的管道无需 TTY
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

export function isInteractiveCommand(command: string, sessionType: string): boolean {
  if (sessionType !== 'ssh' && sessionType !== 'local') return false;
  const raw = command.trim();
  if (!raw) return false;

  // 输出被管道/重定向到别处，或输入来自文件/heredoc，说明是非交互的文本处理（如 top -b -n1 | head、mysql db < dump.sql）
  const hasPipeOrRedirect = /(^|[^|])\|(?!\|)|(^|\s)\d?>{1,2}\s*\S|(^|\s)<{1,3}\s*\S/.test(raw);

  const { prog, rest } = unwrapCommand(raw);
  if (!prog) return false;
  const lower = prog.toLowerCase();

  // sudo -i / sudo su / su：切换用户的交互式登录 shell
  if (/^sudo\s+(-i|-s|su\b)/.test(raw) || (lower === 'su' && !/(^|\s)-c(\s|$)/.test(rest))) return true;

  if (lower === 'top') {
    // top -b 是批处理文本模式，原生也可直接在管道中运行并滚动查看
    if (/(^|\s)-[a-zA-Z]*b/.test(rest)) return false;
    return !hasPipeOrRedirect;
  }

  if (lower === 'crontab') return /(^|\s)-e(\s|$)/.test(rest);
  if (lower === 'systemctl') return /^(edit)\b/.test(rest.trim());
  if (lower === 'git') return /^(add\s+(-p|-i|--patch|--interactive)|rebase\s+(-i|--interactive)|commit(?![\s\S]*(\s-m|\s--message|\s-F|\s--no-edit|\s-C)))\b/.test(rest.trim());
  if (lower === 'mtr') return !/(^|\s)(-r|--report|-w|--report-wide|-j|--json|-c\s*\d+)/.test(rest) && !hasPipeOrRedirect;
  if (lower === 'docker' || lower === 'podman' || lower === 'kubectl') {
    // docker exec -it / docker run -it / kubectl exec -it 需要 TTY
    return /(^|\s)-(it|ti|[a-z]*t[a-z]*i|[a-z]*i[a-z]*t)(\s|$)/.test(rest) && /\b(exec|run|attach)\b/.test(rest);
  }

  if (FULLSCREEN_PROGRAMS.has(lower)) {
    if (hasPipeOrRedirect) return false;
    if (lower === 'ssh' && /\s\S+\s+\S/.test(` ${rest}`) && !/(^|\s)-t{1,2}(\s|$)/.test(rest)) {
      // ssh host "command" 是远程执行单条命令（无需 TTY），ssh host 才是交互登录
      const nonFlag = rest.split(/\s+/).filter((t) => t && !t.startsWith('-'));
      if (nonFlag.length >= 2) return false;
    }
    return true;
  }

  if (REPL_PROGRAMS.has(lower) || REPL_PROGRAMS.has(prog)) {
    if (hasPipeOrRedirect) return false;
    if (NON_INTERACTIVE_REPL_FLAGS.test(` ${rest}`)) return false;
    if (/^(mysql|mariadb|psql|clickhouse-client|cqlsh|influx|mongo|mongosh)$/.test(lower)) {
      // 数据库客户端：-e/-c 语句、管道、输入重定向已在上面排除，其余（-u root -p dbname）都是交互模式
      return true;
    }
    // 去掉形如 `-h host` / `-p 6379` / `-a pass` / `-n 0` 的带值参数后，剩余的位置参数
    const positional = rest
      .replace(/(^|\s)-(h|p|a|n|u|P|U|d|H|S)\s+\S+/g, ' ')
      .split(/\s+/)
      .filter((a) => a && !a.startsWith('-'));
    if (lower === 'sqlite3') return positional.length <= 1; // sqlite3 db 交互；sqlite3 db "select ..." 非交互
    // redis-cli / nslookup / 解释器 / shell：没有位置参数（命令或脚本文件）时才是交互式
    return positional.length === 0;
  }

  return false;
}
