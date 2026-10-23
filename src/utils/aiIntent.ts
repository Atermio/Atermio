/**
 * 自然语言与 AI 交互意图检测引擎 (与 Rust 后端逻辑完全对齐)
 * 智能区分标准 Shell 运维命令与自然语言交互需求
 */

// 常见标准命令行工具、系统服务及脚本解释器名称集
const KNOWN_CLI_COMMANDS = new Set([
  'curl', 'wget', 'git', 'docker', 'docker-compose', 'podman', 'kubectl', 'helm',
  'systemctl', 'journalctl', 'service', 'ssh', 'scp', 'rsync', 'sftp', 'ping',
  'traceroute', 'telnet', 'nc', 'netcat', 'netstat', 'ss', 'ip', 'ifconfig', 'route',
  'iptables', 'firewall-cmd', 'ufw', 'ls', 'll', 'la', 'dir', 'cd', 'pwd', 'cat',
  'more', 'less', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'awk', 'sed', 'find',
  'which', 'where', 'whereis', 'type', 'echo', 'printf', 'touch', 'mkdir', 'rm',
  'rmdir', 'cp', 'mv', 'ln', 'chmod', 'chown', 'tar', 'gzip', 'gunzip', 'zip',
  'unzip', 'ps', 'top', 'htop', 'kill', 'killall', 'pkill', 'df', 'du', 'free',
  'uname', 'uptime', 'whoami', 'id', 'useradd', 'usermod', 'userdel', 'passwd',
  'su', 'sudo', 'yum', 'apt', 'apt-get', 'dnf', 'pacman', 'zypper', 'rpm', 'dpkg',
  'brew', 'pip', 'pip3', 'npm', 'pnpm', 'yarn', 'npx', 'cargo', 'rustc', 'go',
  'python', 'python3', 'node', 'java', 'javac', 'dotnet', 'bash', 'sh', 'zsh',
  'powershell', 'pwsh', 'cmd', 'vim', 'vi', 'nano', 'export', 'set', 'env',
  'alias', 'unalias', 'source', 'history', 'clear', 'cls', 'nslookup', 'dig', 'host',
  'tree', 'openssl', 'tcpdump', 'nmap', 'strace', 'lsof', 'iostat', 'vmstat', 'sar',
  'mysql', 'psql', 'redis-cli', 'mongo', 'mongosh', 'sqlite3', 'ffmpeg', 'jq'
]);

export function isAiIntent(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) {
    return false;
  }

  // 1. 仅使用明确的 AI 前缀。#、// 和 ? 常见于代码、注释及 Shell，不能作为触发标志。
  if (
    /^@ai(?:\s|$)/i.test(trimmed) ||
    /^\/ai(?:\s|$)/i.test(trimmed)
  ) {
    return true;
  }

  // Comment prefixes are always treated as terminal/code input, even when followed by prose.
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
    return false;
  }

  // 获取首个词（处理换行符、制表符或空格分割）
  const firstWordMatch = trimmed.match(/^([^\s\r\n]+)/);
  const firstWord = firstWordMatch ? firstWordMatch[1].toLowerCase() : '';

  // 2. 检查是否为标准 CLI 命令、可执行文件路径或包含明确的命令行标志 (如 -X, --request, --data 等)
  const isPathOrExecutable =
    firstWord.startsWith('./') ||
    firstWord.startsWith('../') ||
    firstWord.startsWith('/') ||
    firstWord.startsWith('~') ||
    /^[a-zA-Z]:[\\/]/.test(firstWord);

  const isKnownCommand = KNOWN_CLI_COMMANDS.has(firstWord);
  const hasCliFlags = /\s+--?[a-zA-Z0-9_-]+/.test(trimmed);

  // 如果首词是已知标准命令或路径，或者包含明确的命令行标志（如 curl --request POST ...）
  if (isKnownCommand || isPathOrExecutable || hasCliFlags) {
    // 检查是否为针对命令的自然语言提问（如 "curl 怎么用？", "docker 如何查看镜像", "git 怎么回退代码"）
    const isQuestionAboutCommand =
      /(?:怎么|如何|怎样|为什么|啥意思|什么意思|请问|用法|使用方法)[^a-zA-Z0-9_-]/.test(trimmed) ||
      trimmed.endsWith('?') ||
      trimmed.endsWith('？');

    if (!isQuestionAboutCommand) {
      // 明确是标准命令（即使参数或 JSON 载荷中包含中文，例如 curl POST json 中文、grep "中文"、git commit -m "中文"）
      return false;
    }
  }

  // 3. 以中英文问号结尾
  if (trimmed.endsWith('?') || trimmed.endsWith('？')) {
    return true;
  }

  // 4. 包含中文等自然语言字符 (排除已知命令与路径)
  const hasCjk = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff]/.test(trimmed);
  if (hasCjk) {
    if (isKnownCommand || isPathOrExecutable) {
      return false;
    }
    return true;
  }

  // 5. 英文自然语言提问与对话引导前缀
  const lower = trimmed.toLowerCase();
  const conversationalPrefixes = [
    'how to ',
    'how do i ',
    'how can i ',
    'how should i ',
    'how is ',
    'how do ',
    'how can ',
    'where is ',
    'where are ',
    'where can i ',
    'where does ',
    'where to ',
    'where do ',
    'where the ',
    'where should ',
    'what is ',
    'what are ',
    'what does ',
    'what command ',
    'what can ',
    'why is ',
    'why did ',
    'why does ',
    'why are ',
    'who is ',
    'who are ',
    'which file ',
    'which process ',
    'which port ',
    'can you ',
    'could you ',
    'would you ',
    'please ',
    'show me ',
    'tell me ',
    'help me ',
    'explain ',
    'look for ',
    'search for ',
    'search the ',
    'find the ',
    'find my ',
    'find where ',
    'find all ',
    'find any ',
    'find files ',
    'locate ',
    'locate the ',
    'locate all ',
    'check the ',
    'check if ',
    'is there ',
    'are there ',
    'list the ',
    'give me ',
  ];

  for (const prefix of conversationalPrefixes) {
    if (lower.startsWith(prefix) || lower.includes(' ' + prefix)) {
      return true;
    }
  }

  // 5. 英文多词句子结构与功能停用词密度检测
  const words = lower.split(/\s+/).filter(Boolean);
  if (words.length >= 3) {
    const stopwords = new Set([
      'is',
      'are',
      'the',
      'of',
      'in',
      'to',
      'for',
      'with',
      'from',
      'about',
      'that',
      'which',
      'please',
      'file',
      'files',
      'me',
      'my',
      'your',
      'than',
      'all',
      'any',
      'more',
      'less',
    ]);
    const stopwordCount = words.filter((w) => stopwords.has(w)).length;

    // 多词且包含 2 个以上英文功能停用词 (如 "where is the file of mysql.log")
    if (stopwordCount >= 2) {
      if (
        !trimmed.includes('|') &&
        !trimmed.includes('>') &&
        !trimmed.includes(' -') &&
        !trimmed.includes(' /')
      ) {
        return true;
      }
    }
  }

  return false;
}
