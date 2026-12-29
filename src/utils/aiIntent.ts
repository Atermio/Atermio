/**
 * Unified Syntax-Aware Natural Language & AI Intent Detection Engine (aligned with Rust backend).
 * Differentiates standard Shell / Switch / SQL / REPL / Instrument commands from natural-language
 * DevOps goals across local terminals, remote SSH hosts, network switches (Telnet / Serial),
 * containers, and DB REPLs.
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
  'vlan', 'port', 'port-group', 'link-aggregation', 'trunk', 'access', 'hybrid', 'switchport', 'sw',
  'route', 'router', 'bgp', 'ospf', 'isis', 'rip', 'mpls', 'bfd', 'stp', 'spanning-tree', 'lldp', 'lacp',
  'quit', 'q', 'exit', 'end', 'return', 'save', 'sa', 'reset', 'reboot', 'reload', 'conf', 'config', 'configure',
  'enable', 'en', 'disable', 'write', 'wr', 'copy', 'erase', 'delete', 'dir', 'more', 'terminal', 'term',
  'screen-length', 'clock', 'header', 'banner', 'debugging', 'debug', 'undebugging', 'undebug',
  'tracert', 'traceroute', 'acl', 'access-list', 'rule', 'permit', 'deny', 'dhcp', 'nat', 'vrrp', 'standby',
  'qos', 'user-interface', 'line', 'username', 'service', 'hostname', 'sysname', 'super', 'local-user',
  'radius', 'hwtacacs', 'tacacs', 'version', 'ver', 'snmp', 'snmp-agent', 'snmp-server', 'ntp', 'ntp-service',
  'ftp', 'tftp', 'info-center', 'logging', 'traffic-filter', 'traffic-policy', 'ip', 'ipv6', 'arp', 'mac',
  'mac-address', 'mac-address-table', 'description', 'desc', 'shutdown', 'shut', 'ping', 'telnet', 'ssh',
  'sftp', 'do', 'clear', 'area', 'network', 'peer', 'neighbor', 'channel-group', 'transport', 'login',
  'authentication-mode', 'protocol', 'service-type', 'this',
]);

// Comprehensive OS, DevOps, virtualization, storage, network, bus, and language CLI binaries
// (Switch-only verbs like `show`, `display`, `config`, `enable`, `disable`, `delete`, `save`
// are intentionally kept in NETWORK_DEVICE_CLI_COMMANDS so English queries like `show memory` or `open ports`
// are not misclassified as Linux CLI commands.)
const KNOWN_CLI_COMMANDS = new Set([
  // Network & HTTP
  'curl', 'wget', 'http', 'ssh', 'scp', 'rsync', 'rclone', 'sftp', 'ftp', 'lftp', 'ping', 'ping6',
  'rz', 'sz', 'rc', 'zc', 'lrz', 'lsz', 'sx', 'rx', 'sb', 'rb',
  'traceroute', 'tracert', 'tracepath', 'mtr', 'telnet', 'nc', 'ncat', 'netcat', 'socat', 'netstat', 'ss',
  'ip', 'ifconfig', 'iwconfig', 'iw', 'route', 'arp', 'ethtool', 'tc', 'bridge', 'nmcli', 'nmtui',
  'networkctl', 'resolvectl', 'nslookup', 'dig', 'host', 'whois', 'tcpdump', 'tshark', 'nmap',
  'iptables', 'ip6tables', 'ipset', 'nft', 'ebtables', 'conntrack', 'firewall-cmd', 'ufw',
  // Industrial bus & IoT tools
  'candump', 'cansend', 'cangen', 'canplayer', 'cansniffer', 'modpoll', 'mbpoll', 'mosquitto_pub', 'mosquitto_sub',
  // Containers, K8s, Cloud & Virtualization
  'docker', 'docker-compose', 'podman', 'nerdctl', 'crictl', 'ctr', 'buildah', 'skopeo',
  'kubectl', 'helm', 'k9s', 'minikube', 'kind', 'kubeadm', 'kustomize', 'istioctl', 'argocd', 'flux',
  'aws', 'az', 'gcloud', 'gsutil', 'doctl', 'flyctl', 'wrangler', 'vercel', 'netlify',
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
  'pvdisplay', 'vgdisplay', 'lvdisplay', 'zpool', 'zfs', 'mdadm', 'diff', 'cmp', 'open', 'bat', 'eza', 'fzf',
  // Users, Auth & Security
  'whoami', 'id', 'w', 'who', 'last', 'lastlog', 'groups', 'useradd', 'usermod', 'userdel',
  'groupadd', 'groupdel', 'passwd', 'chage', 'su', 'sudo', 'visudo', 'openssl', 'ssh-keygen',
  'ssh-copy-id', 'gpg', 'certbot', 'getenforce', 'setenforce', 'sestatus', 'ausearch', 'vault',
  // Package Managers, Build & Languages
  'git', 'svn', 'gh', 'glab', 'yum', 'dnf', 'apt', 'apt-get', 'apt-cache', 'pacman', 'zypper', 'apk',
  'rpm', 'dpkg', 'snap', 'flatpak', 'brew', 'winget', 'choco', 'scoop', 'pkg', 'nix', 'mise', 'just',
  'pip', 'pip3', 'uv', 'poetry', 'conda', 'npm', 'pnpm', 'yarn', 'npx', 'bun', 'deno', 'node',
  'cargo', 'rustup', 'rustc', 'go', 'python', 'python3', 'java', 'javac', 'mvn', 'gradle',
  'dotnet', 'php', 'composer', 'ruby', 'gem', 'bundle', 'gcc', 'g++', 'clang', 'make', 'cmake',
  'ansible', 'ansible-playbook', 'terraform', 'tofu', 'packer', 'ollama', 'vllm', 'ffmpeg', 'jq', 'yq',
  'nginx', 'httpd', 'apachectl', 'redis-server', 'restic', 'borg',
  // Android / mobile / desktop utilities
  'adb', 'fastboot', 'pm', 'am', 'wm', 'dumpsys', 'screencap', 'bugreport', 'bugreportz',
  // Shells, Editors & Builtins
  'bash', 'sh', 'zsh', 'fish', 'nu', 'ksh', 'csh', 'pwsh', 'powershell', 'cmd',
  'vim', 'vi', 'nvim', 'nano', 'emacs', 'tmux', 'screen', 'code',
  'export', 'unset', 'set', 'env', 'printenv', 'alias', 'unalias', 'source', 'history', 'clear',
  'cls', 'true', 'false', 'test', 'sleep', 'date', 'cal', 'bc', 'watch', 'exit', 'logout',
  // Databases & Windows Native Admin
  'mysql', 'mysqldump', 'mariadb', 'psql', 'pg_dump', 'redis-cli', 'mongo', 'mongosh', 'sqlite3',
  'clickhouse-client', 'influx', 'sc', 'net', 'netsh', 'tasklist', 'taskkill', 'reg', 'systeminfo',
  'ipconfig', 'pathping', 'robocopy', 'xcopy', 'icacls', 'takeown', 'gpupdate', 'gpresult',
  'diskpart', 'chkdsk', 'sfc', 'dism', 'wmic', 'wevtutil', 'schtasks', 'certutil',
  'del', 'copy', 'move', 'ren', 'choice', 'getmac', 'attrib', 'assoc', 'ftype', 'findstr',
]);

// Commands that legitimately accept unquoted CJK filenames/patterns/arguments (e.g. `mkdir 备份目录`, `cp 配置.yml /tmp/`, `sz 报告.pdf`)
const FILE_ARG_CLI_COMMANDS = new Set([
  'ls', 'll', 'la', 'dir', 'cd', 'cat', 'tac', 'head', 'tail', 'less', 'more', 'mkdir', 'rmdir',
  'touch', 'cp', 'mv', 'rm', 'ln', 'chmod', 'chown', 'chgrp', 'stat', 'file', 'readlink', 'realpath',
  'tar', 'gzip', 'gunzip', 'bzip2', 'xz', 'zip', 'unzip', '7z', 'scp', 'rsync', 'rclone',
  'rz', 'sz', 'rc', 'zc', 'lrz', 'lsz', 'sx', 'rx', 'sb', 'rb',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'awk', 'sed', 'find', 'fd', 'diff', 'cmp', 'wc', 'sort',
  'echo', 'printf', 'vim', 'vi', 'nvim', 'nano', 'code', 'open', 'bat', 'tree', 'du',
  'git', 'python', 'python3', 'node', 'bash', 'sh', 'del', 'copy', 'move', 'ren', 'xcopy', 'robocopy', 'type',
]);

// Valid subcommands for top subcommand-driven DevOps CLIs so topic queries (`git hooks`, `kubectl statefulsets`,
// `terraform modules`, `go channels`) are recognized as natural language while real commands stay CLI.
const STRICT_SUBCOMMANDS: Record<string, Set<string>> = {
  git: new Set([
    'add', 'am', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bundle', 'checkout', 'cherry-pick',
    'clean', 'clone', 'commit', 'config', 'describe', 'diff', 'fetch', 'format-patch', 'fsck', 'gc',
    'grep', 'help', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge', 'mv', 'notes', 'pull',
    'push', 'range-diff', 'rebase', 'reflog', 'remote', 'repack', 'replace', 'reset', 'restore',
    'rev-list', 'rev-parse', 'revert', 'rm', 'shortlog', 'show', 'sparse-checkout', 'stash', 'status',
    'submodule', 'switch', 'tag', 'version', 'whatchanged', 'worktree',
  ]),
  kubectl: new Set([
    'annotate', 'api-resources', 'api-versions', 'apply', 'attach', 'auth', 'autoscale', 'certificate',
    'cluster-info', 'completion', 'config', 'cordon', 'cp', 'create', 'debug', 'delete', 'describe',
    'diff', 'drain', 'edit', 'events', 'exec', 'explain', 'expose', 'get', 'help', 'kustomize', 'label',
    'logs', 'options', 'patch', 'plugin', 'port-forward', 'proxy', 'replace', 'rollout', 'run', 'scale',
    'set', 'taint', 'top', 'uncordon', 'version', 'wait',
  ]),
  docker: new Set([
    'attach', 'build', 'buildx', 'builder', 'commit', 'compose', 'config', 'container', 'context', 'cp',
    'create', 'diff', 'events', 'exec', 'export', 'help', 'history', 'image', 'images', 'import', 'info',
    'init', 'inspect', 'kill', 'load', 'login', 'logout', 'logs', 'manifest', 'network', 'node', 'pause',
    'plugin', 'port', 'ps', 'pull', 'push', 'rename', 'restart', 'rm', 'rmi', 'run', 'save', 'scout',
    'search', 'secret', 'service', 'stack', 'start', 'stats', 'stop', 'swarm', 'system', 'tag', 'top',
    'trust', 'unpause', 'update', 'version', 'volume', 'wait',
  ]),
  helm: new Set([
    'completion', 'create', 'dependency', 'env', 'get', 'help', 'history', 'install', 'lint', 'list',
    'ls', 'package', 'plugin', 'pull', 'push', 'registry', 'repo', 'rollback', 'search', 'show', 'status',
    'template', 'test', 'uninstall', 'upgrade', 'verify', 'version',
  ]),
  terraform: new Set([
    'apply', 'console', 'destroy', 'fmt', 'force-unlock', 'get', 'graph', 'import', 'init', 'login',
    'logout', 'metadata', 'output', 'plan', 'providers', 'refresh', 'show', 'state', 'taint', 'test',
    'untaint', 'validate', 'version', 'workspace',
  ]),
  cargo: new Set([
    'add', 'bench', 'build', 'check', 'clean', 'clippy', 'doc', 'fetch', 'fix', 'fmt', 'generate-lockfile',
    'help', 'info', 'init', 'install', 'locate-project', 'login', 'logout', 'metadata', 'new', 'owner',
    'package', 'pkgid', 'publish', 'read-manifest', 'remove', 'report', 'run', 'rustc', 'rustdoc', 'search',
    'test', 'tree', 'uninstall', 'update', 'vendor', 'verify-project', 'version', 'yank',
  ]),
  systemctl: new Set([
    'add-requires', 'add-wants', 'cancel', 'cat', 'clean', 'daemon-reexec', 'daemon-reload', 'default',
    'disable', 'edit', 'emergency', 'enable', 'freeze', 'get-default', 'halt', 'help', 'hibernate',
    'hybrid-sleep', 'is-active', 'is-enabled', 'is-failed', 'isolate', 'kexec', 'kill', 'link',
    'list-automounts', 'list-dependencies', 'list-jobs', 'list-machines', 'list-paths', 'list-sockets',
    'list-timers', 'list-unit-files', 'list-units', 'mask', 'poweroff', 'preset', 'preset-all', 'reboot',
    'reenable', 'reload', 'reload-or-restart', 'rescue', 'reset-failed', 'restart', 'revert', 'set-default',
    'set-environment', 'set-property', 'show', 'show-environment', 'start', 'status', 'stop', 'suspend',
    'switch-root', 'thaw', 'try-reload-or-restart', 'try-restart', 'unmask', 'unset-environment', 'whoami',
  ]),
  go: new Set([
    'bug', 'build', 'clean', 'doc', 'env', 'fix', 'fmt', 'generate', 'get', 'help', 'install', 'list',
    'mod', 'run', 'telemetry', 'test', 'tool', 'version', 'vet', 'work',
  ]),
};

const INTERPRETER_TOPIC_BINARIES = new Set(['python', 'python3', 'node', 'java', 'bash', 'zsh']);

const SSH_TOPIC_WORDS = new Set([
  'keys', 'key', 'tunnel', 'tunnels', 'tunneling', 'agent', 'forwarding', 'config', 'known',
  'timeout', 'connection', 'login', 'port', 'ports', 'auth', 'authentication', 'bastion', 'jump', 'proxy',
]);

// PowerShell standard approved verbs (e.g. Get-Process, Restart-Service, Test-NetConnection)
const POWERSHELL_VERBS = new Set([
  'get', 'set', 'new', 'remove', 'add', 'clear', 'copy', 'move', 'rename', 'start', 'stop',
  'restart', 'suspend', 'resume', 'wait', 'enable', 'disable', 'invoke', 'test', 'select',
  'where', 'foreach', 'sort', 'group', 'measure', 'compare', 'out', 'format', 'convert',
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

// Strong English prose markers that almost never appear unquoted as CLI/Switch arguments
const STRONG_PROSE_WORDS = new Set([
  'the', 'me', 'my', 'your', 'our', 'their', 'this', 'that', 'these', 'those',
  'is', 'are', 'was', 'were', 'am', 'been', 'being',
  'cannot', "can't", 'cant', "won't", 'wont', "doesn't", 'doesnt', "don't", 'dont',
  "isn't", 'isnt', "aren't", 'arent', "wasn't", "weren't", "haven't", "hasn't",
  'please', 'because', 'both', 'every', 'between', 'through', 'without', 'instead',
  'tonight', 'today', 'again', 'unexpectedly', 'unused', 'unable', 'should', 'would', 'could',
]);

// Troubleshooting & runtime symptom words when appearing in multi-word phrases
const TROUBLE_PROSE_WORDS = new Set([
  'keeps', 'flapping', 'dropping', 'blocking', 'failing', 'failed', 'fails', 'crashed', 'crashing',
  'stuck', 'refused', 'refuses', 'rejected', 'exhausted', 'violation', 'forming', 'restarting', 'timed',
  'register', 'reach', 'returns', 'returning', 'hangs', 'hanging', 'broken', 'timeout', 'expired',
  'invalid', 'oomkilled', 'limited', 'error', 'slow', 'reports', 'vulnerabilities',
]);

// Non-CLI English nouns/phrases that indicate natural language on switches even without articles
const SWITCH_NL_WORDS = new Set([
  'usage', 'utilization', 'phones', 'switches', 'traffic', 'firmware', 'unused', 'old',
  'hosts', 'packets', 'flapping', 'dropping', 'blocking', 'exhausted', 'violation',
  'forming', 'unexpectedly', 'tonight', 'today', 'backup',
]);

// Conceptual DevOps/programming nouns that turn `<known-binary> <concept>` into a Q&A topic rather than a CLI command
const CONCEPT_TOPIC_WORDS = new Set([
  'vs', 'meaning', 'conflicts', 'keybindings', 'shortcuts', 'replication', 'persistence',
  'eviction', 'indexes', 'joins', 'hooks', 'reflogs', 'statefulsets', 'daemonsets', 'cronjobs',
  'affinity', 'liveness', 'probes', 'timers', 'vacuum', 'commands', 'dependencies', 'healthcheck',
  'tutorial', 'guide', 'cheatsheet', 'examples', 'syntax', 'basics', 'internals', 'lifecycle',
  'comparison', 'difference', 'differences',
]);

// Unambiguous single-word / short English conversational greetings (non-switch shell mode)
const CONVERSATIONAL_GREETINGS = new Set([
  'hello', 'hi', 'hey', 'thanks', 'thank you', 'good morning', 'good afternoon', 'good evening',
  'sorry', 'goodbye', 'please', 'who am i',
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
  'docker', 'systemd', 'sshd', 'ssh', 'vlan', 'vlans', 'interface', 'interfaces', 'switch', 'switches',
  'bgp', 'ospf', 'stp', 'acl', 'nat', 'arp', 'mac', 'trunk', 'gateway', 'firmware',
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
  'exhausted', 'flapping', 'dropping', 'blocking', 'violation', 'changed', 'timed',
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
  if (
    SYSTEM_TOPICS.has(word) ||
    METRIC_QUALIFIERS.has(word) ||
    COMMON_PINYIN_WORDS.has(word) ||
    /^(?:is|are|was|were|do|does|did|can|has|had|how|who|why|what|when|where|which|my|me|we|you|all|any|no|not|on|in|at|to|of|for|by|or|as|if|it|an|the|get|set|see|add|run|fix|top|big|old|new|out|too|bad|try|put|cut|let|may|now|end|use|log|ram|cpu|mem|net|dir|app|web|api|sql|key|url|dns|ssl|tls|tcp|udp|vpn|nat|acl|stp|bgp|arp|mac|lan|wan|hdd|ssd|gpu|pid|uid|gid|env|dev|var|tmp|opt|etc|bin|usr|src|lib|doc|man|cfg|ini|yml|xml|csv|pdf|png|jpg|zip|tar|gz|xz|sh|py|js|ts|go|rs|rb|pl)$/.test(word)
  ) {
    return false;
  }
  return TYPO_GUARD_BINARIES.some((bin) => bin.length >= 3 && isEditDistanceOne(word, bin));
}

// Explicit natural-language question & conversational openers
const CONVERSATIONAL_PREFIXES = [
  'where is ', 'where are ', 'where can i ', 'where does ', 'where to ', 'where do ', 'where should ', "where's ",
  'how about ', 'how to ', 'how do i ', 'how do ', 'how can i ', 'how can ', 'how should i ',
  'how should ', 'how is ', 'how are ', 'how much ', 'how many ', 'how long ', "how's ",
  'what is ', 'what are ', 'what does ', 'what did ', 'what was ', 'what happened', 'what command ',
  'what can ', 'what uses ', "what's ", 'what vlan ', 'what port ',
  'why is ', 'why did ', 'why does ', 'why are ', 'why can', 'why won', 'why slow', "why's ",
  'who is ', 'who are ', 'who logged ', 'who uses ', "who's ", 'when did ', 'when was ',
  'which file ', 'which process ', 'which port ', 'which service ', 'which container ', 'which user ',
  'can you ', 'could you ', 'would you ', 'should i ', 'please ', 'show me ', 'tell me ',
  'help me ', 'explain ', 'describe ', 'summarize ', 'translate ', 'look for ', 'search for ',
  'find where ', 'find all ', 'find files ', 'find which ', 'find one ', 'find strings ', 'find a ',
  'check the ', 'check if ', 'check my ', 'is there ', 'are there ', 'is my ', 'is the ', 'are the ',
  'do we ', 'do i ', 'does the ', 'has the ', 'have we ', 'list all ', 'list the ', 'give me ',
  'diagnose ', 'troubleshoot ', 'suggest ', 'out of memory', 'no space left', 'too many ',
  'cannot connect', 'cant connect', "can't connect", "it's ", "that's ", "i'm ", "i've ", "let's ",
];

const CJK_OR_INTL_REGEX = /(?!\p{ASCII})\p{Letter}/u;

const NON_LATIN_START_REGEX = /^(?!\p{Script=Latin})\p{Letter}/u;

const QUESTION_ABOUT_CMD_REGEX =
  /(?:怎么|如何|怎样|为什么|为啥|啥意思|什么意思|请问|用法|使用方法|报错|失败|卡住|进不去|打不开|查看|查询|帮我|排查|定位|解决|统计|列出)|(?:\b(?:how to|how do|how can|what is|what does|why is|why does|why did|cannot|can't|won't|doesn't|failed to|not working|keeps|timed out)\b)/i;

const STRICT_QUESTION_ABOUT_CMD_REGEX =
  /(?:怎么|如何|怎样|为什么|为啥|啥意思|什么意思|请问|帮我|用法|使用方法|[？：。，?])|(?:\b(?:how to|how do|how can|what is|what does|why is|why does|why did|cannot|can't|won't|doesn't|failed to|not working|keeps|timed out)\b)/i;

/**
 * Recognizes file-argument CLI commands whose non-flag arguments all look like paths or files with
 * extensions (e.g. `sz 故障排查报告.pdf`, `cat /var/log/报错.log`), preventing filenames that happen
 * to contain words like `排查` or `报错` from being misrouted as AI questions.
 */
function isLikelyFilePathInvocation(
  firstWord: string,
  rawTokens: string[],
  unquotedNoTemplates: string
): boolean {
  if (!FILE_ARG_CLI_COMMANDS.has(firstWord) || rawTokens.length < 2) {
    return false;
  }
  if (STRICT_QUESTION_ABOUT_CMD_REGEX.test(unquotedNoTemplates)) {
    return false;
  }
  const nonFlagArgs = rawTokens.slice(1).filter((tok) => !tok.startsWith('-'));
  if (nonFlagArgs.length === 0) {
    return false;
  }
  return nonFlagArgs.every((tok) => /[/\\]/.test(tok) || /\.[a-zA-Z0-9]{1,8}$/.test(tok));
}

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
 * Recognizes industrial / serial instrument commands (SCPI / IEEE 488.2, Hayes AT, CNC G-code)
 * so trailing `?` (e.g. `*IDN?`, `:MEAS:VOLT:DC?`, `AT+CSQ`, `AT+COPS?`, `G01 X10 Y20 F500`)
 * is never misrouted as a natural-language question.
 */
function isInstrumentCommand(trimmed: string): boolean {
  // IEEE 488.2 common commands: *IDN?, *RST, *CLS
  if (/^\*[A-Z]{3}\??$/.test(trimmed)) {
    return true;
  }
  // SCPI colon-delimited hierarchy: :MEAS:VOLT:DC?, SYST:ERR?, VOLT:LEV 5.0
  const spaceIdx = trimmed.search(/\s/);
  const head = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).replace(/[;?]$/, '');
  const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();
  if (head.includes(':')) {
    const colonLed = head.startsWith(':');
    const parts = head.replace(/^:+/, '').split(':');
    if (
      (colonLed || parts.length >= 2) &&
      parts.every((p) => {
        const clean = p.replace(/\d+$/, '');
        return (
          clean.length >= 2 &&
          /^[A-Za-z_]+$/.test(clean) &&
          (colonLed || /^[A-Z]{2}/.test(clean))
        );
      })
    ) {
      if (!CJK_OR_INTL_REGEX.test(args)) {
        const argWords = args.toLowerCase().split(/\s+/).filter(Boolean);
        if (!argWords.some((w) => STRONG_PROSE_WORDS.has(w))) {
          return true;
        }
      }
    }
  }
  // Hayes AT modem commands: AT, AT+CGMR, AT+COPS?, ATI, ATE0
  if (/^AT(?:[+&^$%#][A-Za-z0-9_]+(?:[=?].*)?|[EIQVZHD]\d{0,2})?$/.test(trimmed)) {
    return true;
  }
  // CNC G-code: G00 X0 Y0 Z10, G01 X10 Y20 F500, N10 G28, M104 S200
  const gcodePart = trimmed.split(';')[0].trim();
  if (/^(?:N\d+\s+)?[GMT]\d{1,4}(?:\.\d+)?(?:\s+[A-Z][-+]?\d*\.?\d*)*$/.test(gcodePart)) {
    return true;
  }
  return false;
}

/**
 * Recognizes source-code declarations and runtime exception / stack-trace lines pasted into a shell.
 */
function looksLikeCodeOrStackTrace(trimmed: string): boolean {
  if (
    /^(?:pub\s+)?fn\s+[a-zA-Z_]\w*\s*\(/.test(trimmed) ||
    /^let\s+mut\s+[a-zA-Z_]\w*/.test(trimmed) ||
    /^async\s+function\s+[a-zA-Z_]\w*/.test(trimmed) ||
    /^export\s+default\s+/.test(trimmed) ||
    /^const\s+\[[^\]]+\]\s*=/.test(trimmed) ||
    /^interface\s+[A-Z]\w*\s*\{/.test(trimmed)
  ) {
    return true;
  }
  if (
    /^Traceback \(most recent call last\):/i.test(trimmed) ||
    /^[A-Za-z_][\w.]*(?:Error|Exception):\s+\S/.test(trimmed)
  ) {
    return true;
  }
  return false;
}

/**
 * Checks whether the argument tokens after a known CLI / Switch command look like English prose
 * rather than genuine command arguments (e.g. `git commit the changes`, `tail the error logs`,
 * `clear arp cache on both switches`, `show me all vlans on trunk port`).
 */
function hasEnglishProseAfterCommand(
  rawTokens: string[],
  words: string[],
  isSwitch: boolean
): boolean {
  if (words.length < 2) {
    return false;
  }
  const rest = words.slice(1);
  const first = words[0];

  // Huawei VRP / H3C Comware `display this` (and abbreviations `dis th`, `dis this`, `display this include-default`,
  // `dis this interface`) is a core switch view command — `this` is a real CLI keyword, never English prose.
  const isDisplayThisCommand =
    (first === 'dis' || first === 'disp' || first === 'display') &&
    (words[1] === 'this' || words[1] === 'th') &&
    (words.length === 2 ||
      (words.length === 3 &&
        ['include-default', 'interface', 'slot', 'all', 'verbose', 'brief', 'configuration', 'section'].includes(
          words[2]
        )));
  if (isDisplayThisCommand) {
    return false;
  }

  // 1. Strong English articles / pronouns / auxiliaries / modals / sentence adverbs
  if (rest.some((w) => STRONG_PROSE_WORDS.has(w))) {
    return true;
  }

  // 2. Indefinite article `a` / `an` followed by a real English word (>= 3 alpha chars),
  //    excluding short placeholder filenames like `cmp a b` or `mv a b`.
  for (let i = 1; i < words.length - 1; i++) {
    if ((words[i] === 'a' || words[i] === 'an') && /^[a-z]{3,}$/.test(words[i + 1])) {
      return true;
    }
  }

  // 3. Troubleshooting / runtime failure symptoms in 3+ word phrases
  if (words.length >= 3 && rest.some((w) => TROUBLE_PROSE_WORDS.has(w))) {
    return true;
  }

  // 4. English coordinating conjunction `and` in 3+ word unquoted phrases (e.g. `show cpu and memory utilization`)
  if (words.length >= 3 && rest.includes('and')) {
    return true;
  }

  // 5. Title-case sentence starting with a known command word (e.g. `Clear the screen:`, `Ping a host ...`,
  //    `Sort results by date/time`, `Find one or more strings`)
  const firstRaw = rawTokens[0] || '';
  if (
    /^[A-Z][a-z]{2,}$/.test(firstRaw) &&
    !isPowerShellCmdlet(firstRaw) &&
    !rawTokens.slice(1).some((tok) => /[/\\:]/.test(tok) && !tok.endsWith(':')) &&
    !rawTokens.slice(1).some((tok) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(tok))
  ) {
    return true;
  }

  // 6. Switch-context specific English natural-language guard
  if (isSwitch) {
    // Switch `configure` only takes terminal/t/memory/replace/network/exclusive/private/? (never `configure vlan 100 on ...`)
    if (
      (first === 'configure' || first === 'config' || first === 'conf') &&
      words.length >= 3 &&
      !['terminal', 't', 'memory', 'replace', 'network', 'exclusive', 'private'].includes(words[1])
    ) {
      return true;
    }
    // `... from <place>` on delete/remove (`remove vlan 50 from trunk`, `delete old firmware image from flash`)
    if ((first === 'delete' || first === 'remove') && rest.includes('from')) {
      return true;
    }
    // `... on <noun>` on switch action verbs (except legitimate `logging on` / `debug ... on` / `mode on` / `power inline`)
    if (
      ['disable', 'enable', 'reset', 'configure', 'clear', 'show', 'display', 'shutdown', 'switchport', 'ssh', 'ping'].includes(first) &&
      rest.includes('on') &&
      words.length >= 4 &&
      !rest.includes('mode')
    ) {
      return true;
    }
    // Distinct non-CLI English nouns/metrics on switches (`display current memory usage`, `show open ports`,
    // `display all down interfaces`, `nat translation table exhausted`, `route traffic ...`)
    if (rest.some((w) => SWITCH_NL_WORDS.has(w))) {
      return true;
    }
    if (first === 'reset' && rest.includes('counters') && rest.includes('on')) {
      return true;
    }
    if (
      (first === 'show' || first === 'display') &&
      ((words[1] === 'open' && words.includes('ports')) ||
        (words[1] === 'all' && words.includes('down')) ||
        (words.includes('current') && words.includes('memory')))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Checks whether a known DevOps / interpreter / network binary is being used as a conceptual topic
 * or English prose phrase instead of an executable command (e.g. `git hooks`, `kubectl statefulsets`,
 * `python comprehensions`, `nginx reload`, `ps memory usage`, `tar compress folder`, `ssh tunnel`).
 */
function isKnownBinaryTopicOrProse(
  firstWord: string,
  rawTokens: string[],
  words: string[],
  hasQuotes: boolean
): boolean {
  if (words.length < 2 || hasQuotes) {
    return false;
  }
  const restRaw = rawTokens.slice(1);
  const hasPathUrlOrExt = restRaw.some(
    (tok) =>
      tok.includes('/') ||
      tok.includes('\\') ||
      tok.includes('://') ||
      tok.includes('@') ||
      tok.includes(':') ||
      tok.includes('=') ||
      /\.[a-zA-Z0-9]{1,8}$/.test(tok) ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(tok)
  );

  // 1. Subcommand-driven CLIs (`git`, `kubectl`, `docker`, `helm`, `terraform`, `cargo`, `systemctl`, `go`)
  const validSubs = STRICT_SUBCOMMANDS[firstWord];
  if (validSubs && !hasPathUrlOrExt) {
    if (!validSubs.has(words[1])) {
      return true;
    }
  }

  // 1b. Conceptual topic nouns after any known binary (e.g. `vim commands`, `tmux shortcuts`,
  //     `mysql replication`, `psql joins`, `redis eviction`, `git rebase vs merge`, `npm peer dependencies`)
  if (!hasPathUrlOrExt) {
    const rest = words.slice(1);
    if (rest.some((w) => CONCEPT_TOPIC_WORDS.has(w))) {
      return true;
    }
    if (
      (firstWord === 'npm' || firstWord === 'pnpm' || firstWord === 'yarn') &&
      words.length === 2 &&
      words[1] === 'scripts'
    ) {
      return true;
    }
    if ((firstWord === 'screen' || firstWord === 'tmux') && words.length === 2 && words[1] === 'sessions') {
      return true;
    }
    if (firstWord === 'git' && words.includes('message') && words.includes('format')) {
      return true;
    }
    if (firstWord === 'docker' && rest.includes('too')) {
      return true;
    }
  }

  // 2. Interpreters & shells (`python`, `node`, `java`, `bash`, `zsh`): bare multi-word lowercase prose
  //    with no file path, extension, flag, or code punctuation is a topic question (`python comprehensions`, `bash traps`).
  if (INTERPRETER_TOPIC_BINARIES.has(firstWord) && !hasPathUrlOrExt) {
    if (restRaw.every((tok) => /^[a-zA-Z][a-zA-Z0-9'-]*$/.test(tok))) {
      return true;
    }
  }

  // 3. Flag-only daemon binaries (`nginx` takes `-s reload`, `-t`, `-v`; bare `nginx reload` is NL)
  if (firstWord === 'nginx' && !hasPathUrlOrExt) {
    return true;
  }

  // 4. `ps` without flags (allow BSD flag forms like `ps aux`, `ps ef`, `ps ax`, `ps auxf`)
  if (firstWord === 'ps' && !hasPathUrlOrExt) {
    const second = rawTokens[1] || '';
    if (!/^[aAeEfFlLuUxXwWHhT0-9]+$/.test(second) || words.length >= 3) {
      return true;
    }
  }

  // 5. `tar` without flags/extensions (allow BSD flags like `tar xvf archive`)
  if (firstWord === 'tar' && !hasPathUrlOrExt) {
    const second = rawTokens[1] || '';
    if (!/^[ctxru][vfzjJpP]+$/.test(second)) {
      return true;
    }
  }

  // 6. `curl` without URL/host/IP/colon/flag (`curl timeout error` -> AI)
  if (firstWord === 'curl' && !hasPathUrlOrExt && !restRaw.some((t) => t.toLowerCase() === 'localhost')) {
    return true;
  }

  // 7. `ssh` topic phrases (`ssh keys`, `ssh tunnel`, `ssh agent`, `ssh known hosts`) while keeping `ssh mybox` CLI
  if (firstWord === 'ssh' && !hasPathUrlOrExt) {
    if (SSH_TOPIC_WORDS.has(words[1]) || words.length >= 4) {
      return true;
    }
  }

  return false;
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

  // Windows native help invocation (`ipconfig /?`, `del /?`, `choice /?`) and industrial instrument commands
  if (/^[a-zA-Z0-9_.-]+(?:\s+[a-zA-Z0-9_.-]+)*\s+\/\?$/.test(trimmed)) {
    return false;
  }
  if (isInstrumentCommand(trimmed)) {
    return false;
  }

  // Leading non-Latin natural language script (Chinese, Japanese, Korean, Cyrillic, Arabic, Indic, Lao, Thai, etc.)
  // is always natural language regardless of embedded URLs (`<https://...>`) or punctuation.
  if (NON_LATIN_START_REGEX.test(trimmed)) {
    return true;
  }

  const unquoted = stripQuotedLiterals(trimmed);
  const unquotedNoTemplates = unquoted.replace(/\{\{[^{}]*\}\}/g, '');
  const lower = trimmed.toLowerCase();
  const unquotedLower = unquoted.toLowerCase();
  const rawTokens = unquoted.trim().split(/\s+/).filter(Boolean);
  const firstWordMatch = unquoted.match(/^([^\s\r\n;(]+)/);
  const rawFirstToken = firstWordMatch ? firstWordMatch[1] : '';
  const firstWord = rawFirstToken.toLowerCase();
  const words = unquotedLower
    .replace(/[.,!?;:]+$/g, '')
    .split(/\s+/)
    .filter(Boolean);

  const hasUnquotedIntl = CJK_OR_INTL_REGEX.test(unquotedNoTemplates);
  const hasAnyIntl = CJK_OR_INTL_REGEX.test(trimmed.replace(/\{\{[^{}]*\}\}/g, ''));
  const hasQuotes = /["'`]/.test(trimmed);

  // 2. Specialized handling inside nested Database / Language REPLs (SQL, Redis, Mongo, Python, Node)
  if (subCli === 'sql') {
    if (
      /^(?:show me|tell me|give me|find all|list all|please|how|what|why|can you)\b/i.test(unquoted) ||
      hasUnquotedIntl
    ) {
      return true;
    }
    if (SQL_REPL_KEYWORDS.has(firstWord) || trimmed.endsWith(';')) {
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }
    return words.length >= 2 && words.some((w) => STRONG_PROSE_WORDS.has(w));
  }
  if (subCli === 'redis') {
    if (
      /^(?:show me|tell me|give me|find all|find |list all|please|how|what|why|can you|check |count )\b/i.test(unquoted) ||
      hasUnquotedIntl
    ) {
      return true;
    }
    if (REDIS_REPL_KEYWORDS.has(firstWord)) {
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }
    return words.length >= 2 && words.some((w) => STRONG_PROSE_WORDS.has(w));
  }
  if (subCli === 'mongo') {
    if (
      /^(?:show me|tell me|give me|find all|list all|please|how|what|why|can you)\b/i.test(unquoted) ||
      hasUnquotedIntl
    ) {
      return true;
    }
    if (firstWord.startsWith('db.') || firstWord.startsWith('rs.') || firstWord.startsWith('sh.') || firstWord === 'use' || firstWord === 'show') {
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }
    return words.length >= 2 && words.some((w) => STRONG_PROSE_WORDS.has(w));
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
      const qWords = lower.replace(/[?？.,!]+$/, '').split(/\s+/).filter(Boolean);
      if (
        qWords.length >= 3 &&
        (qWords[0] === 'how' || qWords[0] === 'what' || qWords[0] === 'why' || qWords[0] === 'where' || qWords[0] === 'which')
      ) {
        return true;
      }
      return false;
    }

    if (words.length >= 2) {
      const nlStarters = new Set([
        'how', 'what', 'why', 'can', 'could', 'should', 'would', 'is', 'are',
        'explain', 'tell', 'check', 'find', 'which', 'who', 'where', 'please',
        'add', 'remove', 'backup',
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
      if (hasEnglishProseAfterCommand(rawTokens, words, true)) {
        return true;
      }
      return QUESTION_ABOUT_CMD_REGEX.test(unquoted);
    }

    // Also detect English ops phrases & Chinese Pinyin on switches when NOT a switch CLI command
    if (words.length >= 2 && !/[-/\\|><;]/.test(unquoted)) {
      if (hasEnglishProseAfterCommand(rawTokens, words, true)) {
        return true;
      }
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

  // 4. Conversational greetings, prefixes, and pasted code / stack traces
  const normalizedGreeting = unquotedLower.replace(/[.,!?]+$/g, '').trim();
  if (CONVERSATIONAL_GREETINGS.has(normalizedGreeting)) {
    return true;
  }

  for (const prefix of CONVERSATIONAL_PREFIXES) {
    if (unquotedLower.startsWith(prefix)) {
      return true;
    }
  }

  if (looksLikeCodeOrStackTrace(trimmed)) {
    return true;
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

  const isPowerShell = isPowerShellCmdlet(rawFirstToken);
  const isKnownCommand = KNOWN_CLI_COMMANDS.has(firstWord) || isPowerShell;
  const hasCliFlags = /(?:^|\s)--?[a-zA-Z0-9][a-zA-Z0-9_-]*/.test(unquoted);
  // Ignore angle-bracketed URLs (`<https://...>`) and keyboard hints (`<Ctrl d>`) when checking shell redirections
  const unquotedNoAngleMeta = unquoted
    .replace(/<https?:\/\/[^>\s]+>/gi, '')
    .replace(/<[A-Za-z]+(?:\s+[A-Za-z0-9+-]+)?>/g, '');
  const hasShellOperators = /(?:\|\||&&|[|><;])/.test(unquotedNoAngleMeta);

  if (isKnownCommand || isPathOrExecutable || hasCliFlags || hasShellOperators) {
    // Allow genuine questions or unquoted CJK instructions about a known command
    if (!hasShellOperators) {
      const isFilePathArgs = isLikelyFilePathInvocation(firstWord, rawTokens, unquotedNoTemplates);

      // Unquoted CJK prose after a known CLI binary (e.g. `kubectl 查看崩溃的 pod 日志`, `Ping 主機：`, `mysql在哪里？`)
      if (hasUnquotedIntl && !isPathOrExecutable && !hasCliFlags && !isFilePathArgs) {
        const hasCjkSentenceCue =
          /(?:查看|查询|怎么|如何|怎样|为什么|为啥|啥意思|什么意思|请问|帮我|列出|统计|排查|定位|解决|一直|报错|失败|哪些|什么|哪里|[：？。，])/.test(
            unquotedNoTemplates
          );
        if (hasCjkSentenceCue || !FILE_ARG_CLI_COMMANDS.has(firstWord)) {
          return true;
        }
      }

      if (!isFilePathArgs && QUESTION_ABOUT_CMD_REGEX.test(unquoted)) {
        if (
          (firstWord === 'grep' || firstWord === 'egrep' || firstWord === 'rg' || firstWord === 'find' || firstWord === 'echo' || firstWord === 'printf' || firstWord === 'git') &&
          !/[?？]$/.test(unquoted) &&
          !/(?:怎么|如何|怎样|为什么|为啥|啥意思|什么意思|用法|how to|how do|what is|why )/i.test(unquoted)
        ) {
          return false;
        }
        return true;
      }

      if (!hasCliFlags && !isPathOrExecutable && !isPowerShell) {
        // Question mark on known command outside quotes (`mysql status?`)
        if (/[?？]$/.test(unquoted.trim())) {
          return true;
        }
        // English prose or trouble phrases after a known command (`git commit the changes`, `tail the error logs`,
        // `ssh connection timed out`, `clear arp cache on both switches`, `ip phones cannot register`, `Clear the screen:`)
        if (hasEnglishProseAfterCommand(rawTokens, words, false)) {
          return true;
        }
        // Conceptual topic phrases on subcommand/interpreter binaries (`git hooks`, `kubectl statefulsets`,
        // `python comprehensions`, `go channels`, `nginx reload`, `ps memory usage`, `tar compress folder`)
        if (isKnownBinaryTopicOrProse(firstWord, rawTokens, words, hasQuotes)) {
          return true;
        }
      }
    }
    return false;
  }

  // 6. Question mark at end in non-switch shells (? / ？ / ¿)
  if (trimmed.endsWith('?') || trimmed.endsWith('？') || trimmed.startsWith('¿')) {
    return true;
  }

  // 7. Unquoted CJK / non-ASCII script when the first word is NOT a CLI command/path
  if (hasUnquotedIntl || (hasAnyIntl && !isKnownCommand && !isPathOrExecutable)) {
    return true;
  }

  // 8. English & Pinyin multi-word DevOps natural-language heuristic
  if (words.length >= 2) {
    // Guard against obvious 1-edit CLI command typos (e.g. `gti status`, `dockre ps`)
    // so typos stay in the CLI lane instead of triggering a slow LLM query.
    if (isLikelyCommandTypo(words[0])) {
      return false;
    }

    // 8a. Title-case prose sentence (English, German, French, Norwegian, Swahili, etc.)
    // e.g. "Encrypt an existing archive", "Setze eine Konfiguration", "Recursively delete file(s)"
    const firstRaw = rawTokens[0] || '';
    const firstNormalized = firstRaw.replace(/\[([a-zA-Z])\]/g, '$1');
    if (
      /^[A-Z][a-z]{2,}$/.test(firstNormalized) &&
      !rawTokens.slice(1).some((tok) => /[/\\]/.test(tok) && !tok.includes('file(s)') && !tok.startsWith('<http'))
    ) {
      return true;
    }

    // 8a-2. Unambiguous troubleshooting / conceptual / strong prose words in unknown multi-word input
    // (works even when tokens include interfaces like `gi0/12` or paths)
    if (
      words.some(
        (w) =>
          TROUBLE_PROSE_WORDS.has(w) ||
          CONCEPT_TOPIC_WORDS.has(w) ||
          STRONG_PROSE_WORDS.has(w)
      )
    ) {
      return true;
    }

    const stopwords = new Set([
      'is', 'are', 'was', 'were', 'be', 'been', 'being', 'the', 'a', 'an', 'of', 'in', 'to', 'for',
      'with', 'from', 'about', 'that', 'which', 'who', 'whom', 'whose', 'please', 'me', 'my', 'your',
      'our', 'their', 'this', 'these', 'those', 'than', 'any', 'all', 'some', 'many', 'much', 'more',
      'less', 'most', 'on', 'at', 'by', 'why', 'how', 'what', 'where', 'when', 'not', 'no', 'can',
      'could', 'would', 'should', 'will', 'do', 'does', 'did', 'has', 'have', 'had', 'out', 'too',
    ]);
    const stopwordCount = words.filter((w) => stopwords.has(w)).length;

    // 8b. Natural-language action verbs (for non-CLI verbs like `check`, `show`, `view`, `get`, `restart`, `delete`, etc.)
    const nlLeadVerbs = new Set([
      'check', 'show', 'display', 'view', 'get', 'see', 'look', 'search', 'locate', 'inspect',
      'analyze', 'analyse', 'monitor', 'debug', 'diagnose', 'troubleshoot', 'explain', 'describe',
      'summarize', 'translate', 'tell', 'give', 'fix', 'solve', 'repair', 'suggest', 'recommend',
      'count', 'list', 'help', 'clean', 'cleanup', 'remove', 'delete', 'create', 'make', 'add',
      'install', 'uninstall', 'setup', 'configure', 'config', 'enable', 'disable', 'start', 'stop',
      'restart', 'reload', 'update', 'upgrade', 'backup', 'restore', 'compare', 'compress', 'extract',
      'download', 'upload', 'scan', 'verify', 'optimize', 'write', 'generate', 'convert', 'need', 'want',
      'reset',
    ]);
    if (nlLeadVerbs.has(words[0])) {
      return true;
    }

    // 8c. System / DevOps topic + distinct metric qualifier / digit / topic pair
    // Require distinct indices for topic & qualifier so `<unknown-cli> info` (e.g. `bazel info`) stays CLI.
    const topicIndices = words.reduce<number[]>((acc, w, idx) => {
      if (SYSTEM_TOPICS.has(w)) acc.push(idx);
      return acc;
    }, []);
    const qualifierIndices = words.reduce<number[]>((acc, w, idx) => {
      if (METRIC_QUALIFIERS.has(w)) acc.push(idx);
      return acc;
    }, []);
    const hasTopic = topicIndices.length > 0;
    const hasQualifier = qualifierIndices.length > 0;
    const hasDistinctTopicAndQualifier =
      hasTopic &&
      hasQualifier &&
      topicIndices.some((ti) => qualifierIndices.some((qi) => qi !== ti));
    if (
      hasTopic &&
      (hasDistinctTopicAndQualifier ||
        stopwordCount >= 1 ||
        words.every((w) => SYSTEM_TOPICS.has(w) || /^\d+$/.test(w)))
    ) {
      return true;
    }

    // 8d. Chinese Pinyin natural-language queries (e.g. "zhe shi shenme", "cha kan nei cun", "chongqi nginx")
    const pinyinCount = words.filter((w) => COMMON_PINYIN_WORDS.has(w)).length;
    if (
      pinyinCount >= 2 ||
      (STRONG_PINYIN_STARTERS.has(words[0]) && words.length >= 2)
    ) {
      return true;
    }

    // 8e. English / multilingual conversational sentences or 4+ plain alphabetic prose words
    const plainAlphaWords = words.every((w) => /^[a-z0-9'?.-]+$/.test(w) && !w.startsWith('-'));
    if (plainAlphaWords) {
      if (
        (stopwordCount >= 1 && (words.length >= 3 || stopwords.has(words[0]) || hasTopic || hasQualifier)) ||
        words.some((w) => STRONG_PROSE_WORDS.has(w) || TROUBLE_PROSE_WORDS.has(w))
      ) {
        return true;
      }
      if (METRIC_QUALIFIERS.has(words[0]) && (hasTopic || words.length >= 2)) {
        return true;
      }
      if (words.length >= 4 && words.every((w) => /^[a-z']+$/.test(w))) {
        return true;
      }
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Persistent User Manual CLI / AI Intent Route Override Memory
// ---------------------------------------------------------------------------

export type LearnedIntentRoute = 'cli' | 'ai';

export interface LearnedIntentEntry {
  route: LearnedIntentRoute;
  updatedAt: number;
}

const STORAGE_KEY_INTENT_OVERRIDES = 'atermio_intent_route_memory';
const MAX_LEARNED_INTENT_ENTRIES = 500;
export const INTENT_ROUTE_MEMORY_UPDATED_EVENT = 'atermio_intent_route_memory_updated';

function readLearnedIntentMap(): Record<string, LearnedIntentEntry> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(STORAGE_KEY_INTENT_OVERRIDES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, LearnedIntentEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === 'object' &&
        ((v as { route?: unknown }).route === 'cli' || (v as { route?: unknown }).route === 'ai')
      ) {
        const ts = (v as { updatedAt?: unknown }).updatedAt;
        out[k] = {
          route: (v as { route: LearnedIntentRoute }).route,
          updatedAt: typeof ts === 'number' && Number.isFinite(ts) ? ts : 0,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeLearnedIntentMap(map: Record<string, LearnedIntentEntry>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const entries = Object.entries(map);
    let trimmed = map;
    if (entries.length > MAX_LEARNED_INTENT_ENTRIES) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      trimmed = Object.fromEntries(entries.slice(0, MAX_LEARNED_INTENT_ENTRIES));
    }
    localStorage.setItem(STORAGE_KEY_INTENT_OVERRIDES, JSON.stringify(trimmed));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(INTENT_ROUTE_MEMORY_UPDATED_EVENT));
    }
  } catch {
    // Non-fatal storage quota / privacy mode guard
  }
}

/**
 * Normalizes a user input + execution lane (`switch` vs `shell` vs specific REPL) into a stable
 * memory lookup key so repeated inputs recall the user's last manual CLI / AI toggle accurately.
 */
export function normalizeIntentMemoryKey(
  input: string,
  isSwitch?: boolean,
  subCli?: SubCliKind
): string | null {
  const normalized = (input || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized || normalized.length > 300) return null;
  // Never store explicit AI prefix directives or inline credentials/secrets
  if (/^[@/]ai(?:\s|$)/i.test(normalized) || normalized.startsWith('? ')) return null;
  if (
    /(?:--password(?:=|\s+)|-p\s*\S+|bearer\s+\S+|api[_-]?key[=:]\s*\S+|token[=:]\s*\S+|secret[=:]\s*\S+)/i.test(
      normalized
    )
  ) {
    return null;
  }
  const lane = subCli ? `repl:${subCli}` : isSwitch ? 'switch' : 'shell';
  return `${lane}::${normalized}`;
}

/**
 * Returns the user's previously learned manual CLI / AI route for this input in the current lane,
 * or `null` if no manual preference has been recorded.
 */
export function lookupLearnedIntentRoute(
  input: string,
  isSwitch?: boolean,
  subCli?: SubCliKind
): LearnedIntentRoute | null {
  const key = normalizeIntentMemoryKey(input, isSwitch, subCli);
  if (!key) return null;
  const map = readLearnedIntentMap();
  return map[key]?.route ?? null;
}

/**
 * Persists a user's manual CLI Direct / AI Parse route choice for `input` so subsequent entries
 * automatically default to the last chosen intent across sessions and restarts.
 */
export function recordLearnedIntentRoute(
  input: string,
  route: LearnedIntentRoute,
  isSwitch?: boolean,
  subCli?: SubCliKind
): void {
  const key = normalizeIntentMemoryKey(input, isSwitch, subCli);
  if (!key) return;
  const map = readLearnedIntentMap();
  map[key] = { route, updatedAt: Date.now() };
  writeLearnedIntentMap(map);
}

/**
 * Removes any learned manual intent override for `input` so built-in heuristics apply again.
 */
export function clearLearnedIntentRoute(
  input: string,
  isSwitch?: boolean,
  subCli?: SubCliKind
): void {
  const key = normalizeIntentMemoryKey(input, isSwitch, subCli);
  if (!key) return;
  const map = readLearnedIntentMap();
  if (key in map) {
    delete map[key];
    writeLearnedIntentMap(map);
  }
}

/**
 * Unified intent resolver combining built-in heuristics with persistent user manual overrides.
 * Explicit AI prefixes (`@ai`, `/ai`, `? `) always win; otherwise a learned manual override
 * takes precedence over the heuristic classifier.
 */
export function resolveEffectiveAiIntent(
  input: string,
  sessionType?: string,
  isSwitch?: boolean,
  subCli?: SubCliKind
): boolean {
  const trimmed = input.trim();
  if (!trimmed) return false;
  if (
    /^@ai(?:\s|$)/i.test(trimmed) ||
    /^\/ai(?:\s|$)/i.test(trimmed) ||
    /^\?\s+\S/i.test(trimmed)
  ) {
    return true;
  }
  const learned = lookupLearnedIntentRoute(trimmed, isSwitch, subCli);
  if (learned !== null) {
    return learned === 'ai';
  }
  return isAiIntent(trimmed, sessionType, isSwitch, subCli);
}
