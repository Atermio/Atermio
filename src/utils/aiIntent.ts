/**
 * Unified Syntax-Aware Natural Language & AI Intent Detection Engine (aligned with Rust backend).
 * Differentiates standard Shell / Switch / SQL / REPL commands from natural-language DevOps goals
 * across local terminals, remote SSH hosts, network switches (Telnet / Serial), containers, and DB REPLs.
 */

export type SubCliKind =
  | 'sql'
  | 'redis'
  | 'mongo'
  | 'python'
  | 'node'
  | 'container'
  | 'subshell'
  | null;

// Network appliance and switch CLI commands (H3C, Huawei, Cisco, Arista, Ruijie, ZTE, etc.)
const NETWORK_DEVICE_CLI_COMMANDS = new Set([
  'dis', 'display', 'show', 'sh', 'undo', 'un', 'no', 'sys', 'system-view', 'interface', 'int',
  'vlan', 'port', 'port-group', 'link-aggregation', 'trunk', 'access', 'hybrid', 'switchport',
  'route', 'router', 'bgp', 'ospf', 'isis', 'rip', 'mpls', 'bfd', 'stp', 'spanning-tree', 'lldp', 'lacp',
  'quit', 'q', 'exit', 'end', 'return', 'save', 'sa', 'reset', 'reboot', 'reload', 'conf', 'config', 'configure',
  'enable', 'en', 'disable', 'write', 'wr', 'copy', 'erase', 'delete', 'dir', 'more', 'terminal', 'term',
  'screen-length', 'clock', 'header', 'banner', 'debugging', 'debug', 'undebugging', 'undebug',
  'tracert', 'traceroute', 'acl', 'access-list', 'dhcp', 'nat', 'vrrp', 'standby', 'qos', 'user-interface',
  'line', 'username', 'enable', 'service', 'hostname', 'sysname', 'super', 'local-user', 'radius',
  'hwtacacs', 'tacacs', 'version', 'ver', 'snmp', 'snmp-agent', 'ntp', 'ntp-service', 'ftp', 'tftp',
  'info-center', 'logging', 'traffic-filter', 'traffic-policy', 'ip', 'ipv6', 'arp', 'mac', 'mac-address',
  'mac-address-table', 'description', 'desc', 'shutdown', 'shut', 'ping', 'telnet', 'ssh', 'do',
]);

// Comprehensive OS, DevOps, virtualization, storage, network, and language CLI binaries
// (Switch-only keywords like `show`, `display`, `port`, `config`, `enable`, `disable`, `delete`, `save`
// are intentionally kept in NETWORK_DEVICE_CLI_COMMANDS so English queries like `show memory` or `open ports`
// are not misclassified as Linux CLI commands.)
const KNOWN_CLI_COMMANDS = new Set([
  // Network & HTTP
  'curl', 'wget', 'http', 'ssh', 'scp', 'rsync', 'rclone', 'sftp', 'ftp', 'lftp', 'ping', 'ping6',
  'traceroute', 'tracert', 'tracepath', 'mtr', 'telnet', 'nc', 'ncat', 'netcat', 'socat', 'netstat', 'ss',
  'ip', 'ifconfig', 'iwconfig', 'iw', 'route', 'arp', 'ethtool', 'tc', 'bridge', 'nmcli', 'nmtui',
  'networkctl', 'resolvectl', 'nslookup', 'dig', 'host', 'whois', 'tcpdump', 'tshark', 'nmap',
  'iptables', 'ip6tables', 'ipset', 'nft', 'ebtables', 'conntrack', 'firewall-cmd', 'ufw',
  // Containers, K8s & Virtualization
  'docker', 'docker-compose', 'podman', 'nerdctl', 'crictl', 'ctr', 'buildah', 'skopeo',
  'kubectl', 'helm', 'k9s', 'minikube', 'kind', 'kubeadm',
  'virsh', 'virt-install', 'qm', 'pct', 'pvesm', 'pvecm', 'vagrant', 'vboxmanage', 'wsl',
  // Process, Systemd & Service Supervisors
  'systemctl', 'journalctl', 'service', 'chkconfig', 'timedatectl', 'hostnamectl', 'loginctl', 'localectl',
  'pm2', 'supervisorctl', 'supervisord', 'monit', 'forever', 'crontab', 'at',
  'ps', 'top', 'htop', 'btop', 'atop', 'glances', 'iotop', 'iftop', 'nethogs', 'nmon',
  'kill', 'killall', 'pkill', 'pgrep', 'nice', 'renice', 'nohup', 'setsid', 'lsof', 'fuser',
  'strace', 'ltrace', 'perf', 'iostat', 'vmstat', 'mpstat', 'pidstat', 'sar', 'dmesg', 'lsmod',
  'modprobe', 'insmod', 'rmmod', 'sysctl', 'ulimit', 'uname', 'uptime', 'arch', 'lscpu', 'lsmem',
  'lspci', 'lsusb', 'dmidecode', 'sensors', 'nvidia-smi', 'rocm-smi', 'free', 'swapon', 'swapoff',
  'hostname', 'reboot', 'shutdown', 'poweroff', 'halt',
  // Filesystem, Storage, LVM & ZFS
  'ls', 'll', 'la', 'dir', 'cd', 'pwd', 'pushd', 'popd', 'cat', 'tac', 'nl', 'od', 'xxd', 'hexdump',
  'more', 'less', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'awk', 'gawk', 'sed',
  'cut', 'sort', 'uniq', 'wc', 'tr', 'paste', 'join', 'tee', 'xargs', 'find', 'fd', 'locate',
  'which', 'where', 'whereis', 'type', 'file', 'stat', 'readlink', 'realpath', 'basename', 'dirname',
  'echo', 'printf', 'touch', 'mkdir', 'rm', 'rmdir', 'cp', 'mv', 'ln', 'chmod', 'chown', 'chgrp',
  'chattr', 'lsattr', 'getfacl', 'setfacl', 'tar', 'gzip', 'gunzip', 'bzip2', 'xz', 'zstd', 'zip',
  'unzip', '7z', 'rar', 'unrar', 'df', 'du', 'ncdu', 'tree', 'lsblk', 'blkid', 'findmnt', 'mount',
  'umount', 'fdisk', 'gdisk', 'parted', 'mkfs', 'fsck', 'tune2fs', 'xfs_growfs', 'resize2fs', 'dd',
  'pvs', 'vgs', 'lvs', 'pvcreate', 'vgcreate', 'lvcreate', 'lvextend', 'lvreduce', 'lvremove',
  'pvdisplay', 'vgdisplay', 'lvdisplay', 'zpool', 'zfs', 'mdadm', 'diff',
  // Users, Auth & Security
  'whoami', 'id', 'w', 'who', 'last', 'lastlog', 'groups', 'useradd', 'usermod', 'userdel',
  'groupadd', 'groupdel', 'passwd', 'chage', 'su', 'sudo', 'visudo', 'openssl', 'ssh-keygen',
  'ssh-copy-id', 'gpg', 'certbot', 'getenforce', 'setenforce', 'sestatus', 'ausearch',
  // Package Managers, Build & Languages
  'git', 'svn', 'gh', 'yum', 'dnf', 'apt', 'apt-get', 'apt-cache', 'pacman', 'zypper', 'apk',
  'rpm', 'dpkg', 'snap', 'flatpak', 'brew', 'winget', 'choco', 'scoop',
  'pip', 'pip3', 'uv', 'poetry', 'conda', 'npm', 'pnpm', 'yarn', 'npx', 'bun', 'deno', 'node',
  'cargo', 'rustup', 'rustc', 'go', 'python', 'python3', 'java', 'javac', 'mvn', 'gradle',
  'dotnet', 'php', 'composer', 'ruby', 'gem', 'bundle', 'gcc', 'g++', 'clang', 'make', 'cmake',
  'ansible', 'ansible-playbook', 'terraform', 'packer', 'ollama', 'vllm', 'ffmpeg', 'jq', 'yq',
  // Shells, Editors & Builtins
  'bash', 'sh', 'zsh', 'fish', 'nu', 'ksh', 'csh', 'pwsh', 'powershell', 'cmd',
  'vim', 'vi', 'nvim', 'nano', 'emacs', 'tmux', 'screen',
  'export', 'unset', 'set', 'env', 'printenv', 'alias', 'unalias', 'source', 'history', 'clear',
  'cls', 'true', 'false', 'test', 'sleep', 'date', 'cal', 'bc', 'watch', 'exit', 'logout',
  // Databases & Windows Native Admin
  'mysql', 'mysqldump', 'mariadb', 'psql', 'pg_dump', 'redis-cli', 'mongo', 'mongosh', 'sqlite3',
  'clickhouse-client', 'influx', 'sc', 'net', 'netsh', 'tasklist', 'taskkill', 'reg', 'systeminfo',
  'ipconfig', 'pathping', 'robocopy', 'xcopy', 'icacls', 'takeown', 'gpupdate', 'gpresult',
  'diskpart', 'chkdsk', 'sfc', 'dism', 'wmic', 'wevtutil', 'schtasks', 'certutil',
]);

// PowerShell standard approved verbs (e.g. Get-Process, Restart-Service, Test-NetConnection)
const POWERSHELL_VERBS = new Set([
  'get', 'set', 'new', 'remove', 'add', 'clear', 'copy', 'move', 'rename', 'start', 'stop',
  'restart', 'suspend', 'resume', 'wait', 'enable', 'disable', 'invoke', 'test', 'select',
  'where', 'foreach', 'sort', 'group', 'measure', 'compare', 'Out', 'out', 'format', 'convert',
  'convertto', 'convertfrom', 'export', 'import', 'write', 'read', 'find', 'search', 'install',
  'uninstall', 'update', 'register', 'unregister', 'connect', 'disconnect', 'enter', 'exit',
]);

// SQL / Database REPL keywords that must NEVER be mistaken for English prose inside SQL sessions
const SQL_REPL_KEYWORDS = new Set([
  'select', 'show', 'explain', 'describe', 'desc', 'insert', 'update', 'delete', 'replace',
  'create', 'alter', 'drop', 'truncate', 'use', 'set', 'grant', 'revoke', 'begin', 'start',
  'commit', 'rollback', 'savepoint', 'with', 'call', 'exec', 'execute', 'prepare', 'deallocate',
  'analyze', 'optimize', 'check', 'repair', 'flush', 'reset', 'kill', 'status', 'source', 'help',
  'pragma', 'vacuum', 'attach', 'detach', 'tables', 'schema', 'quit', 'exit',
]);

const REDIS_REPL_KEYWORDS = new Set([
  'get', 'set', 'mget', 'mset', 'del', 'unlink', 'exists', 'expire', 'ttl', 'pttl', 'persist',
  'keys', 'scan', 'type', 'rename', 'incr', 'decr', 'append', 'hget', 'hset', 'hgetall', 'hdel',
  'hkeys', 'hvals', 'lpush', 'rpush', 'lpop', 'rpop', 'lrange', 'llen', 'sadd', 'srem', 'smembers',
  'scard', 'zadd', 'zrange', 'zrem', 'zcard', 'info', 'config', 'client', 'slowlog', 'dbsize',
  'select', 'auth', 'ping', 'echo', 'flushdb', 'flushall', 'save', 'bgsave', 'monitor', 'pubsub',
  'publish', 'subscribe', 'eval', 'quit', 'exit',
]);

// DevOps, infrastructure, and network topics commonly targeted in natural-language queries
const SYSTEM_TOPICS = new Set([
  'memory', 'mem', 'ram', 'cpu', 'processor', 'disk', 'disks', 'storage', 'drive', 'gpu', 'vram',
  'swap', 'filesystem', 'fs', 'partition', 'partitions', 'inode', 'inodes', 'network', 'net', 'bandwidth',
  'port', 'ports', 'ip', 'ips', 'dns', 'socket', 'sockets', 'process', 'processes', 'proc',
  'thread', 'threads', 'service', 'services', 'daemon', 'daemons', 'system', 'os', 'kernel', 'server', 'host',
  'uptime', 'load', 'usage', 'utilization', 'use', 'status', 'health', 'info', 'information', 'space',
  'spec', 'specs', 'log', 'logs', 'error', 'errors', 'warning', 'warnings', 'firewall', 'route', 'routes',
  'container', 'containers', 'image', 'images', 'k8s', 'kubernetes', 'pod', 'pods', 'cert', 'certificate',
  'ssl', 'tls', 'user', 'users', 'group', 'groups', 'permission', 'permissions', 'cron', 'temperature',
  'temp', 'hardware', 'connection', 'connections', 'speed', 'traffic', 'latency', 'packet', 'packets',
  'file', 'files', 'folder', 'folders', 'directory', 'dir', 'size', 'cache', 'buffer', 'backup',
  'nginx', 'apache', 'httpd', 'mysql', 'mariadb', 'postgres', 'postgresql', 'redis', 'mongo', 'mongodb',
  'docker', 'systemd', 'sshd', 'ssh', 'vlan', 'vlans', 'interface', 'interfaces', 'switch', 'bgp', 'ospf', 'stp',
]);

// Metric qualifiers & status adjectives paired with SYSTEM_TOPICS (e.g. "mem use", "disk full", "open ports", "server slow")
const METRIC_QUALIFIERS = new Set([
  'use', 'usage', 'used', 'util', 'utilization', 'free', 'avail', 'available', 'left', 'remaining',
  'full', 'almost', 'high', 'low', 'slow', 'fast', 'down', 'dead', 'stuck', 'hung', 'busy', 'idle',
  'open', 'closed', 'listening', 'listen', 'running', 'active', 'inactive', 'failed', 'failing', 'broken',
  'crash', 'crashed', 'crashing', 'error', 'errors', 'status', 'state', 'stat', 'stats', 'info', 'detail',
  'details', 'list', 'count', 'top', 'max', 'min', 'peak', 'rate', 'speed', 'size', 'space', 'limit', 'leak',
  'report', 'summary', 'overview', 'history', 'recent', 'latest', 'last', 'current', 'total', 'all',
  'large', 'largest', 'big', 'biggest', 'heavy', 'heaviest', 'old', 'oldest', 'zombie', 'orphan',
  'address', 'addr', 'config', 'conf', 'configuration', 'path', 'location', 'version', 'ver', 'check',
  'view', 'show', 'display', 'monitor', 'watch', 'clean', 'clear', 'flush', 'restart', 'reload', 'start', 'stop',
]);

// High-frequency Mandarin Pinyin words/compounds used when users type Chinese queries in ASCII
const COMMON_PINYIN_WORDS = new Set([
  'zhe', 'na', 'shi', 'bu', 'de', 'le', 'ma', 'ne', 'ba', 'shenme', 'zenme', 'zenmeyang', 'weishenme',
  'weisha', 'ruhe', 'nali', 'nar', 'duoshao', 'ji', 'shei', 'shui', 'wo', 'ni', 'ta', 'women', 'qing',
  'bang', 'bangwo', 'kan', 'kankan', 'kanxia', 'cha', 'chakan', 'chazhao', 'zhao', 'sousuo',
  'neicun', 'cipan', 'yingpan', 'wangluo', 'wangka', 'duankou', 'jincheng', 'fuwu', 'rizhi', 'wenjian',
  'mulu', 'lujing', 'quanxian', 'yonghu', 'mima', 'peizhi', 'xitong', 'banben', 'zhuangtai', 'fuzai',
  'liuliang', 'daikuan', 'yanchi', 'fanghuoqiang', 'rongqi', 'jingxiang', 'shujuku', 'baocuo', 'cuowu',
  'wenti', 'yuanyin', 'jiejue', 'xiufu', 'chongqi', 'qidong', 'tingzhi', 'guanbi', 'dakai', 'anzhuang',
  'xiezai', 'shanchu', 'qingli', 'beifen', 'huifu', 'jiancha', 'fenxi', 'jiankong', 'ceshi', 'lianjie',
  'duankai', 'xiazai', 'shangchuan', 'yasuo', 'jieya', 'keyi', 'neng', 'buneng', 'meiyou', 'you',
  'zen', 'me', 'shen', 'wei', 'nei', 'cun', 'ci', 'pan', 'duan', 'kou', 'jin', 'cheng', 'ri', 'zhi',
  'wen', 'jian', 'bao', 'cuo', 'chong', 'qi', 'shan', 'chu', 'an', 'zhuang', 'pei', 'kai', 'guan',
  'duo', 'shao', 'gao', 'man', 'kuai', 'hao', 'huai', 'diao', 'xian', 'zhan', 'yong', 'zhanyong', 'kongjian',
]);

// Unambiguous single-word Pinyin action/question starters (can lead mixed phrases like "chongqi nginx")
const STRONG_PINYIN_STARTERS = new Set([
  'shenme', 'zenme', 'zenmeyang', 'weishenme', 'weisha', 'ruhe', 'bangwo', 'chakan', 'chazhao',
  'chongqi', 'qidong', 'tingzhi', 'guanbi', 'dakai', 'anzhuang', 'xiezai', 'shanchu', 'qingli',
  'beifen', 'huifu', 'jiancha', 'fenxi', 'jiankong', 'xiufu', 'jiejue', 'kankan', 'kanxia', 'neicun',
  'cipan', 'duankou', 'jincheng', 'wangluo', 'fanghuoqiang', 'shujuku', 'baocuo', 'cuowu',
]);

// Core CLI binaries checked against 1-edit Damerau-Levenshtein typo guard so e.g. `gti status` or `dockre ps`
// stays CLI instead of mistakenly triggering natural-language AI chat.
const TYPO_GUARD_BINARIES = [
  'git', 'docker', 'kubectl', 'systemctl', 'journalctl', 'python', 'python3', 'node', 'npm', 'pnpm',
  'yarn', 'cargo', 'curl', 'wget', 'grep', 'find', 'tail', 'head', 'mkdir', 'chmod', 'chown', 'rsync',
  'ping', 'ssh', 'scp', 'tar', 'unzip', 'apt', 'dnf', 'yum', 'brew', 'vim', 'nvim', 'nano', 'tmux',
  'mysql', 'psql', 'nginx', 'redis', 'helm', 'terraform', 'ansible', 'ls', 'cd', 'cp', 'mv', 'rm', 'cat',
];

function isEditDistanceOne(a: string, b: string): boolean {
  if (a === b) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;

  // Adjacent transposition (e.g. `gti` <-> `git`, `sl` <-> `ls`, `dockre` <-> `docker`, `pyhton` <-> `python`)
  if (la === lb) {
    let diff1 = -1;
    let diff2 = -1;
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i]) {
        if (diff1 === -1) diff1 = i;
        else if (diff2 === -1) diff2 = i;
        else return false;
      }
    }
    if (diff2 === -1) return true; // single substitution
    return diff2 === diff1 + 1 && a[diff1] === b[diff2] && a[diff2] === b[diff1];
  }

  // Single insertion or deletion
  const shorter = la < lb ? a : b;
  const longer = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
    } else {
      if (skipped) return false;
      skipped = true;
      j++;
    }
  }
  return true;
}

function isLikelyCommandTypo(word: string): boolean {
  if (word.length < 2 || word.length > 14) return false;
  // Never treat genuine English/Pinyin vocabulary words as CLI typos (e.g. "mem", "use", "get", "see", "all", "my", "is", "no", "on", "to")
  if (
    SYSTEM_TOPICS.has(word) ||
    METRIC_QUALIFIERS.has(word) ||
    COMMON_PINYIN_WORDS.has(word) ||
    /^(?:is|are|was|were|do|does|did|can|has|had|how|who|why|what|when|where|which|my|me|we|you|all|any|no|not|on|in|at|to|of|for|by|or|as|if|it|an|the|get|set|see|add|run|fix|top|big|old|new|out|too|bad|why|try|put|cut|let|may|now|end|use|log|ram|cpu|mem|net|dir|app|web|api|sql|key|url|dns|ssl|tls|tcp|udp|vpn|nat|acl|stp|bgp|arp|mac|lan|wan|hdd|ssd|gpu|pid|uid|gid|env|dev|var|tmp|opt|etc|bin|usr|src|lib|doc|man|cfg|ini|yml|xml|csv|pdf|png|jpg|zip|tar|gz|xz|sh|py|js|ts|go|rs|rb|pl)$/.test(word)
  ) {
    return false;
  }
  return TYPO_GUARD_BINARIES.some((bin) => bin.length >= 3 && isEditDistanceOne(word, bin));
}

// Explicit natural-language question & conversational openers
const CONVERSATIONAL_PREFIXES = [
  'where is ', 'where are ', 'where can i ', 'where does ', 'where to ', 'where do ', 'where should ',
  'how about ', 'how to ', 'how do i ', 'how do ', 'how can i ', 'how can ', 'how should i ',
  'how should ', 'how is ', 'how are ', 'how much ', 'how many ', 'how long ', 'what is ', 'what are ',
  'what does ', 'what did ', 'what was ', 'what happened', 'what command ', 'what can ', 'what uses ',
  'why is ', 'why did ', 'why does ', 'why are ', 'why can', 'why won', 'why slow',
  'who is ', 'who are ', 'who logged ', 'who uses ', 'when did ', 'when was ',
  'which file ', 'which process ', 'which port ', 'which service ', 'which container ', 'which user ',
  'can you ', 'could you ', 'would you ', 'should i ', 'please ', 'show me ', 'tell me ',
  'help me ', 'explain ', 'describe ', 'summarize ', 'translate ', 'look for ', 'search for ',
  'find where ', 'find all ', 'find files ', 'check the ', 'check if ', 'check my ',
  'is there ', 'are there ', 'is my ', 'is the ', 'are the ', 'do we ', 'do i ', 'does the ',
  'has the ', 'have we ', 'list all ', 'list the ', 'give me ', 'diagnose ', 'troubleshoot ', 'suggest ',
  'out of memory', 'no space left', 'too many ', 'cannot connect', 'cant connect', "can't connect",
];

const CJK_OR_INTL_REGEX =
  /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0370-\u03ff\u00c0-\u024f]/;

const QUESTION_ABOUT_CMD_REGEX =
  /(?:怎么|如何|怎样|为什么|为啥|啥意思|什么意思|请问|用法|使用方法|报错|失败|卡住|进不去|打不开)|(?:\b(?:how to|how do|how can|what is|what does|why is|why does|why did|cannot|can't|won't|doesn't|failed to|not working|keeps)\b)/i;

/**
 * Strips quoted string literals ("...", '...', `...`) so Chinese/prose inside CLI arguments
 * (e.g. `git commit -m "修复登录"`, `grep "错误" a.log`, `SELECT * FROM t WHERE name='张三'`)
 * does not falsely trigger AI natural-language mode.
 */
function stripQuotedLiterals(input: string): string {
  return input
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

function isPowerShellCmdlet(word: string): boolean {
  const m = word.match(/^([a-zA-Z]{2,12})-[a-zA-Z][a-zA-Z0-9]{1,24}$/);
  if (!m) return false;
  return POWERSHELL_VERBS.has(m[1].toLowerCase());
}

/**
 * Detects active nested / multi-level CLI type from the launched command and/or live prompt.
 */
export function detectSubCliKind(command?: string, prompt?: string): SubCliKind {
  const cmdLower = (command || '').trim().toLowerCase();
  const promptTrim = (prompt || '').trim();
  const promptLower = promptTrim.toLowerCase();

  if (
    /^(?:mysql|mariadb|psql|sqlite3|clickhouse-client|cqlsh|influx)\b/.test(cmdLower) ||
    /(?:mysql|mariadb|postgres|sqlite|clickhouse|cqlsh)[^>\r\n]*[>#]\s*$/i.test(promptTrim) ||
    /^[a-z0-9_.-]+=[#>-]\s*$/i.test(promptTrim)
  ) {
    return 'sql';
  }
  if (
    /^redis-cli\b/.test(cmdLower) ||
    /(?:^|\s)\d{1,3}(?:\.\d{1,3}){3}:\d+>\s*$/.test(promptTrim) ||
    promptLower.startsWith('redis')
  ) {
    return 'redis';
  }
  if (/^(?:mongo|mongosh)\b/.test(cmdLower) || /(?:PRIMARY|SECONDARY|mongos|test)>\s*$/.test(promptTrim)) {
    return 'mongo';
  }
  if (/^(?:python[23]?|ipython)\b/.test(cmdLower) || promptTrim === '>>>' || /^In \[\d+\]:/.test(promptTrim)) {
    return 'python';
  }
  if (/^(?:node|deno|bun\s+repl)\b/.test(cmdLower)) {
    return 'node';
  }
  if (/^(?:sudo\s+)?(?:docker|podman|kubectl|crictl|nerdctl|pct|qm)\b/.test(cmdLower)) {
    return 'container';
  }
  if (/^(?:sudo\s+(-i|-s|su\b)|su\b|ssh\b|telnet\b)/.test(cmdLower)) {
    return 'subshell';
  }
  return null;
}

/**
 * Human-readable sub-environment label passed into LLM prompts so generated commands match the exact active REPL/container.
 */
export function detectSubCliEnvironmentLabel(
  kind: SubCliKind,
  command?: string,
  prompt?: string
): string | null {
  const p = (prompt || '').trim();
  const c = (command || '').trim();
  switch (kind) {
    case 'sql': {
      if (c.includes('psql') || p.includes('=#') || p.toLowerCase().includes('postgres')) {
        return `PostgreSQL Interactive SQL Shell (psql, Prompt: ${p || 'postgres=#'}) — Generate valid PostgreSQL SQL or \\-meta commands ending with semicolon`;
      }
      if (c.includes('sqlite')) {
        return `SQLite3 Interactive Shell (Prompt: ${p || 'sqlite>'}) — Generate valid SQLite SQL or .dot commands`;
      }
      return `MySQL / MariaDB Interactive SQL Client (Prompt: ${p || 'mysql>'}) — Generate valid SQL statements ending with ';'`;
    }
    case 'redis':
      return `Redis Interactive CLI (redis-cli, Prompt: ${p || '127.0.0.1:6379>'}) — Generate valid Redis commands (e.g. INFO memory, SCAN 0 MATCH *, HGETALL key)`;
    case 'mongo':
      return `MongoDB Shell (mongosh, Prompt: ${p || 'test>'}) — Generate valid MongoDB JavaScript shell queries (e.g. db.collection.find(...))`;
    case 'python':
      return `Python Interactive REPL (>>>) — Generate single-line or concise Python expressions`;
    case 'node':
      return `Node.js / JavaScript Interactive REPL — Generate valid JavaScript expressions`;
    case 'container':
      return `Container Interactive Shell (${c || 'docker/kubectl exec'}, Prompt: ${p || '#'}) — Generate POSIX sh / bash commands compatible with minimal container images`;
    case 'subshell':
      return `Nested Subshell Session (${c || 'su / ssh'}, Prompt: ${p || '#'}) — Generate Linux / Unix shell commands matching this target prompt`;
    default:
      return null;
  }
}

/**
 * Checks if input represents natural-language AI intent rather than a direct CLI / REPL command.
 */
export function isAiIntent(
  input: string,
  sessionType?: string,
  isSwitch?: boolean,
  subCli?: SubCliKind
): boolean {
  const trimmed = input.trim();
  if (!trimmed) {
    return false;
  }

  // 1. Explicit AI prefixes (@ai, /ai, or leading '? ' with space)
  if (
    /^@ai(?:\s|$)/i.test(trimmed) ||
    /^\/ai(?:\s|$)/i.test(trimmed) ||
    /^\?\s+\S/i.test(trimmed)
  ) {
    return true;
  }

  // Comments, shell variable assignments, and meta-commands (\dt, .tables) are direct CLI inputs
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('--') ||
    trimmed.startsWith('\\') ||
    (trimmed.startsWith('.') && !trimmed.startsWith('./') && !trimmed.startsWith('../')) ||
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(trimmed) ||
    trimmed.startsWith('$')
  ) {
    return false;
  }

  const unquoted = stripQuotedLiterals(trimmed);
  const lower = trimmed.toLowerCase();
  const unquotedLower = unquoted.toLowerCase();
  const firstWordMatch = unquoted.match(/^([^\s\r\n;(]+)/);
  const rawFirstToken = firstWordMatch ? firstWordMatch[1] : '';
  const firstWord = rawFirstToken.toLowerCase();

  const hasUnquotedIntl = CJK_OR_INTL_REGEX.test(unquoted);
  const hasAnyIntl = CJK_OR_INTL_REGEX.test(trimmed);

  // 2. Specialized handling inside nested Database / Language REPLs (SQL, Redis, Mongo, Python, Node)
  if (subCli === 'sql') {
    if (SQL_REPL_KEYWORDS.has(firstWord) || trimmed.endsWith(';')) {
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }
    return hasUnquotedIntl || /^(?:how|what|why|show me|list all|please|can you)\b/i.test(unquoted);
  }
  if (subCli === 'redis') {
    if (REDIS_REPL_KEYWORDS.has(firstWord)) {
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }
    return hasUnquotedIntl || /^(?:how|what|why|show me|please|can you)\b/i.test(unquoted);
  }
  if (subCli === 'mongo') {
    if (firstWord.startsWith('db.') || firstWord.startsWith('rs.') || firstWord.startsWith('sh.') || firstWord === 'use' || firstWord === 'show') {
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }
    return hasUnquotedIntl || /^(?:how|what|why|show me|please|can you)\b/i.test(unquoted);
  }
  if (subCli === 'python' || subCli === 'node') {
    if (/[()=\[\]{}.]/.test(unquoted) || /^(?:import|from|def|class|return|print|help|exit|quit|let|const|var|await)\b/.test(trimmed)) {
      return false;
    }
    return hasUnquotedIntl || /^(?:how|what|why|please|can you)\b/i.test(unquoted);
  }

  // 3. Specialized authoritative network appliance differentiation (Telnet / Serial / Switch SSH)
  if (isSwitch || sessionType === 'telnet' || sessionType === 'serial') {
    // Switch commands that legitimately accept free-form Chinese/prose descriptions or banners
    if (firstWord === 'description' || firstWord === 'desc' || firstWord === 'header' || firstWord === 'banner' || firstWord === 'sysname' || firstWord === 'hostname') {
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }

    if (hasUnquotedIntl) {
      return true;
    }

    // On network switch CLI, '?' or commands ending with '?' are native CLI help probes
    if (trimmed === '?' || trimmed === '？' || trimmed.endsWith('?') || trimmed.endsWith('？')) {
      const words = lower.replace(/[?？.,!]+$/, '').split(/\s+/).filter(Boolean);
      if (
        words.length >= 3 &&
        (words[0] === 'how' || words[0] === 'what' || words[0] === 'why' || words[0] === 'where' || words[0] === 'which')
      ) {
        return true;
      }
      return false;
    }

    const words = unquotedLower.replace(/[?？.,!]+$/, '').split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      const nlStarters = new Set([
        'how', 'what', 'why', 'can', 'could', 'should', 'would', 'is', 'are',
        'explain', 'tell', 'check', 'find', 'which', 'who', 'where', 'please',
      ]);
      if (nlStarters.has(words[0])) {
        return true;
      }
      if (QUESTION_ABOUT_CMD_REGEX.test(unquoted)) {
        return true;
      }
    }

    const isNetworkCliCmd =
      NETWORK_DEVICE_CLI_COMMANDS.has(firstWord) ||
      Array.from(NETWORK_DEVICE_CLI_COMMANDS).some(
        (cmd) => cmd.startsWith(firstWord) && firstWord.length >= 2
      );
    if (isNetworkCliCmd) {
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }

    // Also detect English ops phrases & Chinese Pinyin on switches when NOT a switch CLI command
    if (words.length >= 2 && !/[-/\\|><;]/.test(unquoted)) {
      const hasTopic = words.some((w) => SYSTEM_TOPICS.has(w));
      const hasQualifier = words.some((w) => METRIC_QUALIFIERS.has(w));
      if (hasTopic && hasQualifier) {
        return true;
      }
      const pinyinCount = words.filter((w) => COMMON_PINYIN_WORDS.has(w)).length;
      if (pinyinCount >= 2 || (STRONG_PINYIN_STARTERS.has(words[0]) && words.length >= 2)) {
        return true;
      }
    }

    return false;
  }

  // 4. Conversational prefix check (only when NOT starting with shell punctuation/flags)
  for (const prefix of CONVERSATIONAL_PREFIXES) {
    if (unquotedLower.startsWith(prefix)) {
      return true;
    }
  }

  // 5. Known CLI command, PowerShell Verb-Noun cmdlet, executable path, or explicit CLI flags/operators
  const isPathOrExecutable =
    rawFirstToken.startsWith('./') ||
    rawFirstToken.startsWith('../') ||
    rawFirstToken.startsWith('/') ||
    rawFirstToken.startsWith('~') ||
    rawFirstToken.includes('\\') ||
    /^[a-zA-Z]:[\\/]/.test(rawFirstToken) ||
    /\.(?:sh|py|ps1|bat|cmd|exe|pl|rb|js|ts)$/i.test(rawFirstToken);

  const isKnownCommand = KNOWN_CLI_COMMANDS.has(firstWord) || isPowerShellCmdlet(rawFirstToken);
  const hasCliFlags = /(?:^|\s)--?[a-zA-Z0-9][a-zA-Z0-9_-]*/.test(unquoted);
  const hasShellOperators = /(?:\|\||&&|[|><;])/.test(unquoted);

  if (isKnownCommand || isPathOrExecutable || hasCliFlags || hasShellOperators) {
    // Allow genuine questions about a known command (e.g. "git 怎么回退版本", "docker container keeps restarting", "curl how to send json")
    if (QUESTION_ABOUT_CMD_REGEX.test(unquoted) && !hasShellOperators) {
      // Exclude grep/find/awk/echo searching for error keywords like `grep 报错 app.log`
      if (
        (firstWord === 'grep' || firstWord === 'egrep' || firstWord === 'rg' || firstWord === 'find' || firstWord === 'echo' || firstWord === 'printf' || firstWord === 'git') &&
        !/[?？]$/.test(unquoted) &&
        !/(?:怎么|如何|怎样|为什么|为啥|啥意思|什么意思|用法|how to|how do|what is|why )/i.test(unquoted)
      ) {
        return false;
      }
      return true;
    }
    return false;
  }

  // 6. Question mark at end in non-switch shells (? / ？ / ¿)
  if (trimmed.endsWith('?') || trimmed.endsWith('？') || trimmed.startsWith('¿')) {
    return true;
  }

  // 7. Unquoted CJK / non-ASCII script when the first word is NOT a CLI command/path
  // (e.g. "查看内存使用情况", "帮我排查端口占用", "test中文提问")
  if (hasUnquotedIntl || (hasAnyIntl && !isKnownCommand && !isPathOrExecutable)) {
    return true;
  }

  // 8. English & Pinyin multi-word DevOps natural-language heuristic
  const words = unquotedLower
    .replace(/[.,!?;:]+$/g, '')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    // Guard against obvious 1-edit CLI command typos (e.g. `gti status`, `dockre ps`)
    // so typos stay in the CLI lane instead of triggering a slow LLM query.
    if (isLikelyCommandTypo(words[0])) {
      return false;
    }

    const stopwords = new Set([
      'is', 'are', 'was', 'were', 'be', 'been', 'being', 'the', 'a', 'an', 'of', 'in', 'to', 'for',
      'with', 'from', 'about', 'that', 'which', 'who', 'whom', 'whose', 'please', 'me', 'my', 'your',
      'our', 'their', 'this', 'these', 'those', 'than', 'any', 'all', 'some', 'many', 'much', 'more',
      'less', 'most', 'on', 'at', 'by', 'why', 'how', 'what', 'where', 'when', 'not', 'no', 'can',
      'could', 'would', 'should', 'will', 'do', 'does', 'did', 'has', 'have', 'had', 'out', 'too',
    ]);
    const stopwordCount = words.filter((w) => stopwords.has(w)).length;

    // 8a. Natural-language action verbs (for non-CLI verbs like `check`, `show`, `view`, `get`, `restart`, `delete`, etc.)
    const nlLeadVerbs = new Set([
      'check', 'show', 'display', 'view', 'get', 'see', 'look', 'search', 'locate', 'inspect',
      'analyze', 'analyse', 'monitor', 'debug', 'diagnose', 'troubleshoot', 'explain', 'describe',
      'summarize', 'translate', 'tell', 'give', 'fix', 'solve', 'repair', 'suggest', 'recommend',
      'count', 'list', 'help', 'clean', 'cleanup', 'remove', 'delete', 'create', 'make', 'add',
      'install', 'uninstall', 'setup', 'configure', 'config', 'enable', 'disable', 'start', 'stop',
      'restart', 'reload', 'update', 'upgrade', 'backup', 'restore', 'compare', 'compress', 'extract',
      'download', 'upload', 'scan', 'verify', 'optimize', 'write', 'generate', 'convert', 'need', 'want',
    ]);
    if (nlLeadVerbs.has(words[0])) {
      return true;
    }

    // 8b. System / DevOps topic + metric qualifier / digit / topic pair
    // Handles concise English queries: "mem use", "memory use", "cpu load", "disk full", "open ports", "port 8080", "server slow", "nginx status"
    const hasTopic = words.some((w) => SYSTEM_TOPICS.has(w));
    const hasQualifier = words.some((w) => METRIC_QUALIFIERS.has(w));
    if (
      hasTopic &&
      (hasQualifier ||
        stopwordCount >= 1 ||
        words.every((w) => SYSTEM_TOPICS.has(w) || /^\d+$/.test(w)))
    ) {
      return true;
    }

    // 8c. Chinese Pinyin natural-language queries (e.g. "zhe shi shenme", "cha kan nei cun", "chongqi nginx")
    const pinyinCount = words.filter((w) => COMMON_PINYIN_WORDS.has(w)).length;
    if (
      pinyinCount >= 2 ||
      (STRONG_PINYIN_STARTERS.has(words[0]) && words.length >= 2)
    ) {
      return true;
    }

    // 8d. English conversational sentences / questions / noun phrases with stopwords
    // (e.g. "is nginx running", "my ip", "this error", "what happened", "too slow", "server is down")
    const plainAlphaWords = words.every((w) => /^[a-z0-9'?.-]+$/.test(w) && !w.startsWith('-'));
    if (plainAlphaWords) {
      if (stopwordCount >= 1 && (words.length >= 3 || stopwords.has(words[0]) || hasTopic || hasQualifier)) {
        return true;
      }
      // Question / complaint lead words (e.g. "why slow", "cannot ssh", "high load")
      if (
        METRIC_QUALIFIERS.has(words[0]) &&
        (hasTopic || words.length >= 2)
      ) {
        return true;
      }
    }
  }

  return false;
}
