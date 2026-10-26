/**
 * Natural language & AI intent detection engine (aligned with Rust backend).
 * Intelligently differentiates standard Shell commands from natural language goals.
 */

// Common standard CLI tools, system services, and interpreters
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

// DevOps & system topics commonly targeted in natural language queries
const SYSTEM_TOPICS = new Set([
  'memory', 'mem', 'ram', 'cpu', 'processor', 'disk', 'disks', 'storage', 'drive', 'gpu',
  'swap', 'filesystem', 'fs', 'partition', 'partitions', 'network', 'net', 'bandwidth',
  'port', 'ports', 'ip', 'dns', 'socket', 'sockets', 'process', 'processes', 'proc',
  'thread', 'threads', 'service', 'services', 'daemon', 'daemons', 'system', 'os', 'kernel',
  'uptime', 'load', 'usage', 'utilization', 'use', 'status', 'health', 'info', 'information',
  'spec', 'specs', 'log', 'logs', 'error', 'errors', 'warning', 'firewall', 'docker',
  'container', 'containers', 'k8s', 'kubernetes', 'pod', 'pods', 'cert', 'certificate',
  'ssl', 'ssh', 'user', 'users', 'permission', 'permissions', 'cron', 'crontab', 'temperature',
  'temp', 'hardware', 'version', 'connection', 'connections', 'speed', 'traffic'
]);

// Common natural language question & action prefixes/verbs
const CONVERSATIONAL_PREFIXES = [
  'where is ', 'where are ', 'where can i ', 'where does ', 'where to ', 'where do ', 'where the ', 'where should ',
  'how about ', 'how to ', 'how do i ', 'how do ', 'how can i ', 'how can ', 'how should i ',
  'how should ', 'how is ', 'how are ', 'how much ', 'how many ', 'what is ', 'what are ',
  'what does ', 'what command ', 'what can ', 'why is ', 'why did ', 'why does ', 'why are ',
  'who is ', 'who are ', 'which file ', 'which process ', 'which port ', 'which service ',
  'can you ', 'could you ', 'would you ', 'should i ', 'please ', 'show me ', 'tell me ',
  'help me ', 'explain ', 'look for ', 'search for ', 'search the ', 'find the ', 'find my ',
  'find where ', 'find all ', 'find any ', 'find files ', 'locate ', 'locate the ', 'locate all ',
  'check the ', 'check if ', 'check my ', 'is there ', 'are there ', 'list the ', 'give me ',
  'display ', 'analyze ', 'inspect ', 'monitor ', 'diagnose ', 'suggest '
];

export function isAiIntent(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) {
    return false;
  }

  // 1. Explicit AI prefixes (@ai, /ai, or leading ?)
  if (
    /^@ai(?:\s|$)/i.test(trimmed) ||
    /^\/ai(?:\s|$)/i.test(trimmed) ||
    /^\?\s+/i.test(trimmed)
  ) {
    return true;
  }

  // Comments are terminal/code input even when followed by prose
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
    return false;
  }

  const lower = trimmed.toLowerCase();

  // 2. Conversational prefix check (English and universal openers)
  // Checked prior to known commands so that "where is ...", "find all ..." trigger AI,
  // while "where git", "find . -name ..." remain native shell commands.
  for (const prefix of CONVERSATIONAL_PREFIXES) {
    if (lower.startsWith(prefix) || lower.includes(' ' + prefix)) {
      return true;
    }
  }

  // Extract first word
  const firstWordMatch = trimmed.match(/^([^\s\r\n]+)/);
  const firstWord = firstWordMatch ? firstWordMatch[1].toLowerCase() : '';

  // 3. Check if first word is a known CLI command, path, or has flags
  const isPathOrExecutable =
    firstWord.startsWith('./') ||
    firstWord.startsWith('../') ||
    firstWord.startsWith('/') ||
    firstWord.startsWith('~') ||
    /^[a-zA-Z]:[\\/]/.test(firstWord);

  const isKnownCommand = KNOWN_CLI_COMMANDS.has(firstWord);
  const hasCliFlags = /\s+--?[a-zA-Z0-9_-]+/.test(trimmed);

  // If first token is a known command or executable path or has flags
  if (isKnownCommand || isPathOrExecutable || hasCliFlags) {
    // Only treat as AI if it asks a question about the command (e.g. "curl 怎么用", "git how to undo", ending in ?)
    const isQuestionAboutCommand =
      /(?:怎么|如何|怎样|为什么|啥意思|什么意思|请问|用法|使用方法)[^a-zA-Z0-9_-]/.test(trimmed) ||
      /\b(?:how to|how do|usage|what is|explain)\b/i.test(trimmed) ||
      trimmed.endsWith('?') ||
      trimmed.endsWith('？');

    if (!isQuestionAboutCommand) {
      return false;
    }
    return true;
  }

  // 4. Question mark at end in any language (? / ？ / ¿ at start)
  if (trimmed.endsWith('?') || trimmed.endsWith('？') || trimmed.startsWith('¿')) {
    return true;
  }

  // 5. Non-ASCII natural language script detection (covers international users worldwide):
  // CJK (\u4e00-\u9fff, \u3400-\u4dbf, \u3040-\u30ff),
  // Hangul Korean (\uac00-\ud7af),
  // Cyrillic Russian/Slavic (\u0400-\u04ff),
  // Arabic (\u0600-\u06ff),
  // Greek (\u0370-\u03ff),
  // Latin with diacritics / accents (\u00c0-\u024f, e.g. French 'mémoire', Spanish 'información', German 'auslastung')
  const hasInternationalScript = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0370-\u03ff\u00c0-\u024f]/.test(trimmed);
  if (hasInternationalScript) {
    return true;
  }

  // 6. Natural language DevOps multi-word heuristic:
  const words = lower.split(/\s+/).filter(Boolean);

  // If input contains 2 or more words, and has NO shell pipes or redirections:
  if (words.length >= 2 && !trimmed.includes('|') && !trimmed.includes('>') && !trimmed.includes('<')) {
    // Check if any word belongs to system topics (e.g. "current memory use", "cpu info", "disk space")
    const hasSystemTopic = words.some(w => SYSTEM_TOPICS.has(w));
    if (hasSystemTopic) {
      return true;
    }

    // Common action verbs in English operations
    const actionVerbs = new Set([
      'show', 'check', 'find', 'list', 'get', 'view', 'display', 'see', 'look',
      'search', 'locate', 'monitor', 'inspect', 'analyze', 'clean', 'clear', 'kill',
      'restart', 'stop', 'start', 'test', 'help', 'tell', 'explain', 'give', 'fix',
      'diagnose', 'suggest', 'count'
    ]);
    if (actionVerbs.has(words[0])) {
      return true;
    }

    // Stopword density check for grammatical sentences (e.g. "where is the file of mysql.log")
    const stopwords = new Set([
      'is', 'are', 'the', 'of', 'in', 'to', 'for', 'with', 'from', 'about',
      'that', 'which', 'please', 'file', 'files', 'me', 'my', 'your',
      'than', 'all', 'any', 'more', 'less', 'on', 'at', 'by'
    ]);
    const stopwordCount = words.filter((w) => stopwords.has(w)).length;
    if (stopwordCount >= 1 && words.length >= 3) {
      return true;
    }
  }

  return false;
}
