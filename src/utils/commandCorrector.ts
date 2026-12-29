/**
 * Zero-Latency Command Auto-Correction (`thefuck`-style Layer 1 Engine) &
 * Inline Ghost-Text Autocomplete Predictor.
 *
 * Design principles:
 * - Pure, deterministic, <2ms execution with zero LLM token cost.
 * - Strictly non-conflicting with AI Natural-Language routing:
 *   - Ghost-text autocomplete activates ONLY when live route is CLI Direct.
 *   - Post-execution error correction runs on non-zero exit codes / switch CLI errors.
 *   - Risk-classified fixes never silently execute destructive commands.
 */

import { RiskLevel } from '../types';

export interface CommandFixSuggestion {
  correctedCommand: string;
  ruleId: string;
  reasonKey: string;
  reasonParams?: Record<string, string>;
  riskLevel: RiskLevel;
  confidence: 'high' | 'medium';
}

export interface GhostSuggestion {
  fullText: string;
  suffix: string;
  source: 'history' | 'shared_history' | 'snippet' | 'pack' | 'template';
}

export type GhostMatchKind = 'prefix' | 'token_prefix';

export interface GhostCandidate extends GhostSuggestion {
  matchKind: GhostMatchKind;
  /** Matched character ranges `[start, end)` within `fullText` for subtle highlighting */
  matchRanges: Array<[number, number]>;
}

export interface GhostExtraSources {
  sharedHistory?: string[];
  snippetCommands?: string[];
  packCommands?: string[];
}

export interface InlineTypoHint {
  typoToken: string;
  suggestedToken: string;
  correctedInput: string;
}

const CORE_CLI_BINARIES = [
  'ls', 'll', 'la', 'cd', 'pwd', 'cat', 'less', 'more', 'head', 'tail', 'tac', 'grep', 'egrep', 'rg',
  'ack', 'ag', 'find', 'locate', 'awk', 'sed', 'sort', 'uniq', 'wc', 'cut', 'tr', 'xargs', 'tee', 'diff',
  'patch', 'touch', 'stat', 'file', 'tree', 'realpath', 'basename', 'dirname', 'column', 'split', 'shuf',
  'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'ln', 'chmod', 'chown', 'chgrp', 'chattr', 'lsattr', 'getfacl', 'setfacl',
  'tar', 'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'zstd', 'pigz', 'zip', 'unzip', '7z', 'unrar', 'zcat', 'cpio', 'dd',
  'rz', 'sz', 'rc', 'zc', 'lrz', 'lsz', 'sx', 'rx', 'sb', 'rb',
  'ps', 'top', 'htop', 'atop', 'iotop', 'iftop', 'nethogs', 'slabtop', 'pstree', 'pidof', 'pgrep', 'pkill',
  'kill', 'killall', 'fuser', 'lsof', 'pmap', 'strace', 'ltrace', 'nice', 'renice', 'nohup', 'timeout', 'watch',
  'free', 'df', 'du', 'ncdu', 'lsblk', 'blkid', 'blockdev', 'fdisk', 'parted', 'partprobe', 'mkfs', 'fsck',
  'e2fsck', 'mount', 'umount', 'swapon', 'swapoff', 'mkswap', 'sync', 'losetup', 'hdparm', 'smartctl',
  'pvs', 'vgs', 'lvs', 'pvcreate', 'pvdisplay', 'vgcreate', 'vgdisplay', 'vgextend', 'lvcreate', 'lvdisplay', 'lvextend', 'lvresize',
  'uname', 'uptime', 'whoami', 'id', 'w', 'who', 'last', 'lastb', 'lastlog', 'sudo', 'su', 'passwd', 'chage',
  'useradd', 'usermod', 'userdel', 'groupadd', 'groupmod', 'groupdel', 'groups', 'visudo', 'chroot', 'getent',
  'crontab', 'at', 'systemctl', 'journalctl', 'service', 'hostnamectl', 'timedatectl', 'hwclock', 'sysctl',
  'dmesg', 'dmidecode', 'lscpu', 'lspci', 'lsusb', 'lsmod', 'modprobe', 'modinfo', 'insmod', 'rmmod', 'nproc',
  'lsb_release', 'ldd', 'ldconfig', 'ulimit', 'logrotate', 'logger', 'getenforce', 'setenforce', 'semanage', 'restorecon', 'getsebool', 'setsebool',
  'firewall-cmd', 'ufw', 'iptables', 'iptables-save', 'iptables-restore', 'ip6tables', 'ipset', 'nft',
  'ip', 'ifconfig', 'netplan', 'nmcli', 'nmtui', 'route', 'ss', 'netstat', 'ping', 'fping', 'arping',
  'traceroute', 'tracepath', 'mtr', 'curl', 'wget', 'axel', 'ssh', 'scp', 'rsync', 'rclone', 'sftp', 'ftp', 'lftp', 'tftp', 'telnet', 'ssh-keygen', 'ssh-copy-id', 'ssh-keyscan', 'sshpass',
  'nslookup', 'dig', 'host', 'whois', 'tcpdump', 'ngrep', 'nmap', 'hping3', 'nc', 'socat', 'iperf', 'iperf3', 'ab', 'ethtool', 'arp', 'ipcalc', 'dhclient', 'wg',
  'exportfs', 'showmount', 'nfsstat', 'iscsiadm', 'smbclient',
  'iostat', 'vmstat', 'mpstat', 'pidstat', 'sar', 'dstat',
  'git', 'gh', 'docker', 'docker-compose', 'podman', 'kubectl', 'helm', 'terraform', 'ansible', 'ansible-playbook',
  'apt', 'apt-get', 'dnf', 'yum', 'pacman', 'apk', 'brew', 'rpm', 'dpkg', 'winget', 'choco',
  'python', 'python3', 'pip', 'pip3', 'uv', 'node', 'npm', 'pnpm', 'yarn', 'npx', 'cargo', 'rustc', 'go',
  'nvidia-smi', 'rocm-smi', 'amd-smi', 'ollama', 'vllm',
  'vim', 'vi', 'nvim', 'nano', 'tmux', 'screen', 'bash', 'sh', 'zsh', 'fish', 'fd', 'bat', 'eza', 'fzf', 'nl', 'od', 'cmp', 'readlink', 'printf', 'sleep', 'date', 'type', 'alias', 'unalias', 'set', 'unset', 'reset', 'clear', 'cls', 'history', 'echo', 'env', 'export', 'source', 'which', 'whereis', 'base64', 'md5sum', 'sha256sum', 'iconv', 'dos2unix', 'bc',
  'mysql', 'mysqldump', 'psql', 'redis-cli', 'mongosh', 'sqlite3', 'nginx', 'apachectl', 'openssl', 'gpg', 'htpasswd', 'mkcert', 'jq', 'yq', 'pm2', 'virsh', 'supervisord',
  'reboot', 'shutdown', 'poweroff', 'grub2-mkconfig',
  'ipconfig', 'tasklist', 'taskkill', 'netsh', 'systeminfo', 'powershell', 'pwsh',
];

const SWITCH_CLI_VERBS = [
  'display', 'show', 'do', 'interface', 'system-view', 'configure', 'config', 'enable', 'disable',
  'vlan', 'port', 'switchport', 'trunk', 'access', 'hybrid', 'undo', 'no', 'quit', 'exit',
  'return', 'end', 'save', 'write', 'copy', 'delete', 'dir', 'more', 'ping', 'tracert',
  'traceroute', 'telnet', 'ssh', 'tftp', 'ftp', 'sftp', 'scp', 'ospf', 'bgp', 'stp',
  'spanning-tree', 'lldp', 'lacp', 'acl', 'arp', 'mac-address', 'dhcp', 'nat', 'vrrp', 'qos',
  'snmp-agent', 'ntp-service', 'logging', 'info-center', 'hostname', 'sysname', 'description',
  'shutdown', 'terminal', 'screen-length', 'reset', 'reboot', 'reload', 'version',
];

// High-frequency switch CLI command & abbreviation transpositions (Huawei VRP, H3C Comware, Cisco IOS, Ruijie RGOS)
const SWITCH_EXACT_SWAPS: Record<string, string> = {
  'dsi': 'display',
  'dsip': 'display',
  'dips': 'display',
  'diplay': 'display',
  'dispaly': 'display',
  'disply': 'display',
  'disaply': 'display',
  'dislpay': 'display',
  'shwo': 'show',
  'sohw': 'show',
  'swho': 'show',
  'hsow': 'show',
  'ssy': 'system-view',
  'sysy': 'system-view',
  'sytem-view': 'system-view',
  'system-veiw': 'system-view',
  'systme-view': 'system-view',
  'itn': 'interface',
  'inft': 'interface',
  'itnerface': 'interface',
  'interafce': 'interface',
  'inteface': 'interface',
  'cnof': 'configure',
  'cofn': 'configure',
  'confgi': 'configure',
  'configuer': 'configure',
  'udno': 'undo',
  'unod': 'undo',
  'quti': 'quit',
  'qiut': 'quit',
  'exti': 'exit',
  'exiy': 'exit',
  'svae': 'save',
  'saev': 'save',
  'wrtie': 'write',
  'wirte': 'write',
  'pign': 'ping',
  'pnig': 'ping',
  'vlna': 'vlan',
  'valn': 'vlan',
  'enabel': 'enable',
  'enble': 'enable',
  'rebot': 'reboot',
  'reobot': 'reboot',
  'reloda': 'reload',
  'relaod': 'reload',
  'shudown': 'shutdown',
  'shutdwon': 'shutdown',
};

const SWITCH_SUBCOMMANDS: Record<string, string[]> = {
  display: [
    'this', 'version', 'current-configuration', 'saved-configuration', 'interface', 'ip', 'vlan',
    'mac-address', 'arp', 'logbuffer', 'device', 'cpu-usage', 'memory', 'memory-usage',
    'lldp', 'stp', 'ospf', 'bgp', 'acl', 'dhcp', 'vrrp', 'clock', 'alarm', 'trapbuffer',
    'users', 'power', 'fan', 'environment', 'transceiver', 'link-aggregation', 'eth-trunk',
    'port', 'qos', 'nat', 'route-policy', 'ssh', 'telnet', 'snmp-agent', 'ntp-service',
  ],
  show: [
    'version', 'running-config', 'startup-config', 'interfaces', 'interface', 'ip', 'vlan',
    'mac', 'arp', 'logging', 'processes', 'memory', 'cdp', 'lldp', 'spanning-tree', 'ospf',
    'bgp', 'access-lists', 'etherchannel', 'port-channel', 'inventory', 'environment',
    'clock', 'users', 'line', 'controllers', 'power', 'vtp', 'standby', 'vrrp', 'crypto',
  ],
};

// Canonical full-word expansions for switch abbreviations when the device reports `% Ambiguous command`
const SWITCH_VERB_PREFIX_EXPANSIONS: Record<string, string> = {
  dis: 'display',
  disp: 'display',
  sh: 'show',
  sho: 'show',
  sys: 'system-view',
  int: 'interface',
  conf: 'configure',
  und: 'undo',
  wr: 'write',
  ret: 'return',
  ter: 'terminal',
};

const SWITCH_SUBCOMMAND_PREFIX_EXPANSIONS: Record<string, Record<string, string>> = {
  display: {
    ver: 'version',
    vers: 'version',
    cur: 'current-configuration',
    curr: 'current-configuration',
    sav: 'saved-configuration',
    int: 'interface',
    inter: 'interface',
    mac: 'mac-address',
    log: 'logbuffer',
    dev: 'device',
    cpu: 'cpu-usage',
    mem: 'memory',
    tra: 'transceiver',
    env: 'environment',
    ala: 'alarm',
    clk: 'clock',
  },
  show: {
    ver: 'version',
    vers: 'version',
    run: 'running-config',
    runn: 'running-config',
    sta: 'startup-config',
    start: 'startup-config',
    int: 'interfaces',
    inter: 'interfaces',
    log: 'logging',
    pro: 'processes',
    mem: 'memory',
    inv: 'inventory',
    env: 'environment',
    clk: 'clock',
  },
};

const TOOL_SUBCOMMANDS: Record<string, string[]> = {
  ip: [
    'addr', 'address', 'addrlabel', 'link', 'route', 'rule', 'neigh', 'neighbor',
    'netns', 'tunnel', 'tuntap', 'maddress', 'mroute', 'monitor', 'vrf', 'xfrm', 'mptcp',
  ],
  git: [
    'status', 'checkout', 'switch', 'commit', 'branch', 'pull', 'push', 'fetch', 'merge', 'rebase',
    'stash', 'diff', 'log', 'add', 'reset', 'restore', 'cherry-pick', 'clone', 'remote', 'tag',
    'blame', 'bisect', 'reflog', 'init', 'show', 'clean', 'revert', 'config',
  ],
  systemctl: [
    'status', 'start', 'stop', 'restart', 'reload', 'enable', 'disable', 'is-active', 'is-enabled',
    'daemon-reload', 'list-units', 'list-unit-files', 'cat', 'edit', 'mask', 'unmask', 'show', 'failed',
  ],
  docker: [
    'ps', 'images', 'run', 'exec', 'logs', 'build', 'pull', 'push', 'stop', 'start', 'restart',
    'rm', 'rmi', 'inspect', 'stats', 'top', 'network', 'volume', 'compose', 'system', 'prune', 'cp', 'tag',
  ],
  podman: [
    'ps', 'images', 'run', 'exec', 'logs', 'build', 'pull', 'push', 'stop', 'start', 'restart',
    'rm', 'rmi', 'inspect', 'stats', 'top', 'network', 'volume', 'compose', 'system', 'prune', 'cp', 'tag',
  ],
  kubectl: [
    'get', 'describe', 'logs', 'exec', 'apply', 'delete', 'create', 'edit', 'patch', 'scale',
    'rollout', 'top', 'port-forward', 'cp', 'config', 'cluster-info', 'events', 'drain', 'cordon',
  ],
  nmcli: ['general', 'networking', 'radio', 'connection', 'device', 'agent', 'monitor'],
  netplan: ['apply', 'try', 'generate', 'status', 'get', 'set', 'info', 'ip'],
  ufw: ['status', 'enable', 'disable', 'allow', 'deny', 'reject', 'delete', 'reload', 'reset'],
  npm: [
    'install', 'run', 'test', 'build', 'start', 'init', 'uninstall', 'update', 'outdated', 'audit',
    'list', 'ci', 'publish', 'cache', 'version', 'exec',
  ],
  pnpm: ['install', 'run', 'dev', 'test', 'build', 'start', 'add', 'remove', 'update', 'list'],
  yarn: ['install', 'run', 'dev', 'test', 'build', 'start', 'add', 'remove', 'upgrade', 'list'],
  cargo: [
    'build', 'check', 'test', 'run', 'clippy', 'fmt', 'clean', 'doc', 'update', 'add', 'remove', 'bench', 'tree',
  ],
  apt: ['update', 'upgrade', 'install', 'remove', 'purge', 'autoremove', 'search', 'show', 'list'],
  dnf: ['update', 'upgrade', 'install', 'remove', 'search', 'info', 'list', 'repolist', 'clean', 'provides'],
  yum: ['update', 'upgrade', 'install', 'remove', 'search', 'info', 'list', 'repolist', 'clean', 'provides'],
  pip: ['install', 'uninstall', 'list', 'show', 'freeze', 'search', 'cache', 'check'],
  pip3: ['install', 'uninstall', 'list', 'show', 'freeze', 'search', 'cache', 'check'],
};

const EXACT_COMMAND_SWAPS: Record<string, string> = {
  'sl': 'ls',
  'cd..': 'cd ..',
  'cd-': 'cd -',
  'ls-la': 'ls -la',
  'ls-l': 'ls -l',
  'ls-a': 'ls -a',
  'll-a': 'll -a',
  'gitstatus': 'git status',
  'gitpull': 'git pull',
  'gitpush': 'git push',
  'gitdiff': 'git diff',
  'gitlog': 'git log',
  'dockerps': 'docker ps',
  'clea': 'clear',
  'clera': 'clear',
  'exti': 'exit',
  'exiy': 'exit',
  'quti': 'quit',
  'suod': 'sudo',
  'sduo': 'sudo',
};

const LINUX_GHOST_TEMPLATES = [
  // Systemd & Journald
  'systemctl status ',
  'systemctl restart ',
  'systemctl reload ',
  'systemctl start ',
  'systemctl stop ',
  'systemctl enable --now ',
  'systemctl disable --now ',
  'systemctl daemon-reload',
  'systemctl --failed',
  'systemctl list-units --type=service --state=running',
  'systemctl list-timers --all',
  'journalctl -u ',
  'journalctl -xe --no-pager',
  'journalctl -f -u ',
  'journalctl -p 3 -xb',
  'journalctl --since "1 hour ago" --no-pager',
  'journalctl --disk-usage',
  'journalctl --vacuum-time=7d',

  // Docker, Compose & Podman
  'docker ps -a',
  'docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"',
  'docker images --format "table {{.Repository}}:{{.Tag}}\\t{{.Size}}"',
  'docker compose up -d',
  'docker compose down',
  'docker compose restart',
  'docker compose pull && docker compose up -d',
  'docker compose logs -f --tail 100 ',
  'docker compose ps',
  'docker logs -f --tail 100 ',
  'docker exec -it ',
  'docker inspect ',
  'docker stats --no-stream',
  'docker system df',
  'docker system prune -af',
  'docker network ls',
  'docker volume ls',
  'podman ps -a',
  'podman logs -f --tail 100 ',
  'podman exec -it ',

  // Kubernetes & Helm
  'kubectl get pods -A',
  'kubectl get pods -o wide',
  'kubectl get nodes -o wide',
  'kubectl get svc -A',
  'kubectl get ingress -A',
  'kubectl get events --sort-by=.lastTimestamp',
  'kubectl describe pod ',
  'kubectl logs -f --tail=100 ',
  'kubectl exec -it ',
  'kubectl top pods -A --sort-by=memory',
  'kubectl top nodes',
  'kubectl rollout status deployment/',
  'kubectl rollout restart deployment/',
  'kubectl rollout undo deployment/',
  'kubectl apply -f ',
  'kubectl delete -f ',
  'kubectl port-forward ',
  'kubectl config get-contexts',
  'kubectl config use-context ',
  'helm list -A',
  'helm upgrade --install ',

  // GPU / AI / LLM Operations
  'nvidia-smi',
  'nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv',
  'watch -n 1 nvidia-smi',
  'rocm-smi',
  'rocm-smi --showuse --showmemuse --showtemp',
  'amd-smi monitor',
  'ollama list',
  'ollama ps',
  'ollama run ',
  'vllm serve ',

  // Networking, Sockets, DNS & Firewall
  'ss -tulnp',
  'ss -antp',
  'ss -s',
  'netstat -tulnp',
  'netstat -ant | awk \'{print $6}\' | sort | uniq -c | sort -n',
  'ip addr',
  'ip addr show',
  'ip -br addr',
  'ip -br link',
  'ip route show',
  'ip link show',
  'ip neigh show',
  'ip rule show',
  'ethtool ',
  'tcpdump -i any -nn port ',
  'tcpdump -i any -nn -w capture.pcap port ',
  'curl -sSL ',
  'curl -I ',
  'curl -v ',
  'curl -w "DNS:%{time_namelookup}s Connect:%{time_connect}s TTFB:%{time_starttransfer}s Total:%{time_total}s Code:%{http_code}\\n" -o /dev/null -s ',
  'wget -c ',
  'dig +short ',
  'dig @8.8.8.8 ',
  'nslookup ',
  'mtr -rwzc 10 ',
  'traceroute -n ',
  'ping -c 4 ',
  'nmap -sV -Pn ',
  'nc -zv ',
  'firewall-cmd --list-all',
  'firewall-cmd --permanent --add-port=',
  'firewall-cmd --reload',
  'ufw status verbose',
  'ufw allow ',
  'iptables -L -n -v --line-numbers',
  'iptables -t nat -L -n -v',
  'nft list ruleset',
  'wg show',
  'nmcli device status',
  'nmcli connection show',
  'netplan status',
  'netplan apply',
  'netplan try',
  'netplan generate',
  'netplan --debug apply',
  'sudo netplan apply',
  'sudo netplan try --timeout 30',
  'sudo netplan generate',
  'arping -I eth0 -c 4 ',
  'fping -a -g ',
  'iperf3 -s',
  'iperf3 -c ',
  'socat TCP-LISTEN:8080,fork TCP:',
  'whois ',
  'host ',
  'ipcalc ',

  // Hardware, Kernel, Sysctl, LVM & Storage Ops (curated from linux-command)
  'sysctl -a | grep ',
  'sysctl -p',
  'sysctl -w ',
  'lscpu',
  'lspci -nn | grep -iE "vga|3d|nvidia|amd|network|eth"',
  'lsusb',
  'dmidecode -t memory',
  'dmidecode -t system',
  'lsmod | grep ',
  'modinfo ',
  'modprobe ',
  'smartctl -a /dev/sda',
  'smartctl -H /dev/nvme0n1',
  'fdisk -l',
  'parted -l',
  'pvs && vgs && lvs',
  'pvdisplay',
  'vgdisplay',
  'lvdisplay',
  'lvextend -r -l +100%FREE ',
  'swapon --show',
  'ncdu -x /',
  'fuser -v -n tcp ',
  'strace -f -p ',
  'pstree -ap',
  'iotop -oPa',
  'iftop -nNP',
  'nethogs',
  'mpstat -P ALL 1 5',
  'pidstat -u -r -d 1 5',
  'slabtop -o',
  'getenforce',
  'setenforce 0',
  'semanage port -l | grep ',
  'restorecon -Rv ',
  'getfacl ',
  'setfacl -m u::rwx ',
  'lsattr ',
  'chattr +i ',
  'chattr -i ',
  'logrotate -f /etc/logrotate.conf',
  'dpkg -l | grep -i ',
  'rpm -qa | grep -i ',
  'rpm -qf ',
  'ldd ',
  'sha256sum ',
  'md5sum ',
  'base64 -d',
  'dos2unix ',
  'mysqldump -u root -p --single-transaction ',
  'ab -n 1000 -c 50 ',
  'showmount -e ',
  'exportfs -v',
  'iscsiadm -m session',
  'chage -l ',
  'visudo',
  'ulimit -a',
  'tree -L 2',
  'watch -n 2 ',
  'nohup  > app.log 2>&1 &',
  'timeout 30 ',
  '7z x ',
  'unzip ',
  'zip -r ',

  // Process, CPU, Memory & Disk Performance
  'ps aux --sort=-%mem | head -n 15',
  'ps aux --sort=-%cpu | head -n 15',
  'ps -ef | grep -i ',
  'pgrep -af ',
  'free -h',
  'df -hT',
  'df -i',
  'du -sh * | sort -rh | head -n 20',
  'du -h --max-depth=1 | sort -rh',
  'lsblk -f',
  'blkid',
  'mount | column -t',
  'lsof -i :',
  'lsof +L1',
  'uptime',
  'uname -a',
  'cat /etc/os-release',
  'hostnamectl',
  'timedatectl',
  'dmesg -T | tail -n 50',
  'dmesg -T -l err,crit,alert,emerg',
  'iostat -xz 1 5',
  'vmstat 1 5',
  'sar -u 1 5',
  'top -bn1 | head -n 20',
  'htop',

  // Files, Archives, Search & Remote Transfer
  'ls -lah',
  'ls -laht | head -n 20',
  'find . -type f -size +100M -exec ls -lh {} + 2>/dev/null',
  'find . -type f -mtime -1',
  'find . -name ""',
  'grep -rn --color=auto "" .',
  'grep -iE "" ',
  'tail -f /var/log/',
  'tail -n 100 ',
  'tar -zxvf ',
  'tar -zcvf ',
  'tar -xvf ',
  'tar -Jxf ',
  'rsync -avz --progress ',
  'rsync -avz --delete ',
  'scp -r ',
  'chmod +x ',
  'chmod 600 ',
  'chown -R ',
  'ln -s ',

  // Git & Development Toolchains
  'git status',
  'git log --oneline -n 15',
  'git log --oneline --graph --decorate -n 20',
  'git pull --rebase',
  'git push -u origin ',
  'git checkout ',
  'git switch -c ',
  'git branch -a',
  'git commit -m ""',
  'git diff --stat',
  'git stash push -m ""',
  'git stash pop',
  'git fetch --all --prune',
  'git reset --hard HEAD',
  'npm run build',
  'npm run dev',
  'pnpm install',
  'pnpm run build',
  'cargo check',
  'cargo test',
  'cargo build --release',
  'python3 -m venv .venv',
  'python3 -m http.server 8000',
  'pip list',
  'uv pip install ',

  // Web, TLS, Security, Databases & Cron
  'nginx -t && systemctl reload nginx',
  'openssl x509 -in  -noout -text',
  'openssl s_client -connect :443 -servername ',
  'ssh-keygen -t ed25519 -C ""',
  'ssh-copy-id ',
  'last -n 20',
  'lastb -n 20',
  'crontab -l',
  'crontab -e',
  'mysql -u root -p',
  'psql -U postgres',
  'redis-cli ping',
  'redis-cli info memory',
  'tmux ls',
  'tmux attach -t ',
  'tmux new -s ',

  // Package Managers
  'apt update && apt upgrade -y',
  'apt install -y ',
  'dnf update -y',
  'dnf install -y ',
  'yum install -y ',

  // Windows Local Shell
  'ipconfig /all',
  'netstat -ano | findstr ',
  'tasklist /fi "imagename eq "',
  'Get-Process | Sort-Object WorkingSet -Descending | Select-Object -First 15',
  'Get-Service | Where-Object {$_.Status -eq "Running"}',
  'Test-NetConnection -ComputerName  -Port ',
];

const SWITCH_GHOST_TEMPLATES = [
  // Huawei VRP / H3C Comware — System & Hardware Health
  'display version',
  'display device',
  'display device manuinfo',
  'display cpu-usage',
  'display memory',
  'display memory-usage',
  'display power',
  'display fan',
  'display environment',
  'display temperature',
  'display alarm active',
  'display clock',
  'display users',
  'display patch-information',
  'display license',
  'display esn',

  // Huawei VRP / H3C Comware — Config & Logs
  'display current-configuration',
  'display current-configuration interface ',
  'display current-configuration configuration ',
  'display saved-configuration',
  'display logbuffer',
  'display logbuffer reverse',
  'display trapbuffer',
  'display this',
  'system-view',
  'save force',
  'save safely',
  'compare configuration',
  'reset saved-configuration',
  'screen-length 0 temporary',
  'undo terminal monitor',

  // Huawei VRP / H3C Comware — L2 / Interfaces / Optics / Trunk
  'display interface brief',
  'display ip interface brief',
  'display interface description',
  'display interface GigabitEthernet ',
  'display interface Ten-GigabitEthernet ',
  'display transceiver diagnosis interface ',
  'display transceiver interface ',
  'display optical-module brief',
  'display vlan all',
  'display vlan brief',
  'display port vlan',
  'display mac-address',
  'display mac-address count',
  'display arp',
  'display arp all',
  'display stp brief',
  'display stp abnormal-port',
  'display lldp neighbor-information list',
  'display lldp neighbor brief',
  'display link-aggregation summary',
  'display eth-trunk',
  'reset counters interface',

  // Huawei VRP / H3C Comware — L3 / Routing / ACL / VRRP / DHCP
  'display ip routing-table',
  'display ip routing-table statistics',
  'display ip vpn-instance',
  'display ospf peer brief',
  'display ospf interface',
  'display bgp peer',
  'display bgp routing-table',
  'display vrrp brief',
  'display acl all',
  'display dhcp server ip-in-use all',
  'display nat session',
  'display ssh user-information',
  'display ntp-service status',

  // Cisco IOS / NX-OS / Ruijie RGOS
  'show version',
  'show running-config',
  'show running-config interface ',
  'show startup-config',
  'show ip interface brief',
  'show interfaces status',
  'show interfaces description',
  'show interfaces transceiver detail',
  'show vlan brief',
  'show mac address-table',
  'show ip arp',
  'show ip route',
  'show ip route summary',
  'show ip ospf neighbor',
  'show ip bgp summary',
  'show spanning-tree',
  'show etherchannel summary',
  'show port-channel summary',
  'show cdp neighbors',
  'show cdp neighbors detail',
  'show lldp neighbors',
  'show lldp neighbors detail',
  'show logging',
  'show processes cpu sorted',
  'show memory statistics',
  'show environment all',
  'show inventory',
  'show standby brief',
  'show vrrp brief',
  'show access-lists',
  'configure terminal',
  'copy running-config startup-config',
  'write memory',
  'terminal length 0',
];

export const BUILTIN_LINUX_TEMPLATE_COUNT = LINUX_GHOST_TEMPLATES.length;
export const BUILTIN_SWITCH_TEMPLATE_COUNT = SWITCH_GHOST_TEMPLATES.length;

/**
 * Computes optimal string alignment (Damerau-Levenshtein) distance between two lowercase strings.
 * Adjacent character transpositions (e.g. `gti` <-> `git`, `dockre` <-> `docker`) count as distance 1.
 */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  if (Math.abs(m - n) > 3) return Math.abs(m - n);

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = best;
    }
  }
  return dp[m][n];
}

function findClosestToken(token: string, candidates: Iterable<string>, maxDist = 2): { match: string; dist: number } | null {
  const lower = token.toLowerCase();
  if (lower.length < 2) return null;
  let bestMatch: string | null = null;
  let bestDist = maxDist + 1;

  for (const cand of candidates) {
    const cLower = cand.toLowerCase();
    if (cLower === lower) return null; // Already exact
    // For very short tokens (<=3 chars), require distance 1 so we don't make wild guesses
    const effectiveMax = lower.length <= 3 ? 1 : maxDist;
    if (Math.abs(cLower.length - lower.length) > effectiveMax) continue;
    const d = damerauLevenshtein(lower, cLower);
    if (d <= effectiveMax && d < bestDist) {
      bestDist = d;
      bestMatch = cand;
      if (d === 1 && cLower[0] === lower[0]) {
        // Strong early favorite, keep scanning only for exact same-length transpositions
      }
    }
  }
  return bestMatch ? { match: bestMatch, dist: bestDist } : null;
}

/**
 * Classifies risk level of a suggested auto-corrected command so destructive fixes
 * are clearly marked and never silently executed.
 */
export function assessFixRisk(command: string): RiskLevel {
  const lower = command.trim().toLowerCase();
  const criticalPatterns = [
    'rm -rf /',
    'rm -rf *',
    'mkfs',
    'dd if=',
    'iptables -f',
    'shutdown',
    'reboot',
    'poweroff',
    'reset saved-configuration',
    'write erase',
    'erase startup-config',
    'delete /unreserved',
    'format-volume',
  ];
  if (criticalPatterns.some((p) => lower.includes(p))) {
    return 'critical';
  }

  const warningPatterns = [
    'rm -rf',
    'rm -r',
    'sudo rm',
    'git push --force',
    'git push -f',
    'git reset --hard',
    'chmod -r 777',
    'systemctl stop',
    'systemctl disable',
    'kill -9',
    'killall',
    'ssh-keygen -r',
  ];
  if (warningPatterns.some((p) => lower.includes(p))) {
    return 'warning';
  }
  if (lower.startsWith('sudo ')) {
    const afterSudo = lower.slice(5).trim();
    const readOnlyAfterSudo = /^(?:cat|less|more|head|tail|ls|ll|la|stat|find|grep|rg|journalctl|systemctl\s+status|ss|netstat|lsof|dmesg|fdisk\s+-l|lsblk|blkid|df|du|iptables\s+-l|ufw\s+status|firewall-cmd\s+--list)/i.test(afterSudo);
    return readOnlyAfterSudo ? 'safe' : 'warning';
  }
  return 'safe';
}

export interface SuggestFixOptions {
  isSwitch?: boolean;
  sessionType?: string;
  history?: string[];
  extraBinaries?: string[];
  currentUser?: string;
}

/**
 * Layer 1 deterministic `thefuck`-style command corrector.
 * Runs synchronously in <2ms on any failed command (`exitCode !== 0` or switch CLI error).
 */
export function suggestCommandFix(
  command: string,
  output: string,
  exitCode: number,
  options: SuggestFixOptions = {}
): CommandFixSuggestion | null {
  const rawCmd = (command || '').trim();
  const rawOut = (output || '').trim();
  if (!rawCmd) return null;

  const isSwitch = Boolean(options.isSwitch || options.sessionType === 'telnet' || options.sessionType === 'serial');
  const outLower = rawOut.toLowerCase();
  const cmdLower = rawCmd.toLowerCase();

  // Do not suggest fixes for commands that succeeded (unless switch printed explicit % or Error: CLI error)
  const hasSwitchError =
    isSwitch &&
    (/%\s*(?:unrecognized|invalid|ambiguous|incomplete|unknown|wrong|too many|bad command)/i.test(rawOut) ||
      /error:\s*(?:unrecognized|ambiguous|incomplete|wrong|too many|invalid)/i.test(rawOut) ||
      /ssh:\s*unknown host or wrong ip address/i.test(rawOut));
  if (exitCode === 0 && !hasSwitchError) {
    return null;
  }

  // ---------------------------------------------------------------------------
  // A. Network Switch CLI Correction Rules (H3C Comware, Huawei VRP, Cisco IOS)
  // ---------------------------------------------------------------------------
  if (isSwitch) {
    // H3C Comware / Huawei VRP switch `ssh` / `ssh2` does NOT accept Linux `user@host` syntax:
    // passing `ssh admin@10.0.0.1` causes the switch to treat `admin@10.0.0.1` as a literal hostname
    // and fail with `ssh: Unknown host or wrong IP address.`
    const switchSshUserAtHost = rawCmd.match(/^ssh2?\s+[^\s@]+@([^\s]+)(.*)$/i);
    if (switchSshUserAtHost && /unknown host or wrong ip address/i.test(rawOut)) {
      const targetHost = switchSshUserAtHost[1];
      const extraArgs = switchSshUserAtHost[2] || '';
      return {
        correctedCommand: `ssh2 ${targetHost}${extraArgs}`.trim(),
        ruleId: 'switch_ssh_user_at_host',
        reasonKey: 'fix_reason_switch_ssh_syntax',
        riskLevel: 'safe',
        confidence: 'high',
      };
    }

    if (/incomplete command/i.test(rawOut) && !rawCmd.endsWith('?')) {
      return {
        correctedCommand: `${rawCmd} ?`,
        ruleId: 'switch_incomplete_help',
        reasonKey: 'fix_reason_switch_incomplete',
        riskLevel: 'safe',
        confidence: 'high',
      };
    }

    if (/ambiguous command/i.test(rawOut)) {
      const tokens = rawCmd.split(/\s+/);
      const firstLow = tokens[0].toLowerCase();
      const expandedTokens = [...tokens];
      const canonicalVerb = SWITCH_VERB_PREFIX_EXPANSIONS[firstLow] || (SWITCH_SUBCOMMANDS[firstLow] ? firstLow : null);
      if (SWITCH_VERB_PREFIX_EXPANSIONS[firstLow]) {
        expandedTokens[0] = SWITCH_VERB_PREFIX_EXPANSIONS[firstLow];
      }
      if (canonicalVerb && tokens.length >= 2) {
        const subLow = tokens[1].toLowerCase();
        const subExpansion = SWITCH_SUBCOMMAND_PREFIX_EXPANSIONS[canonicalVerb]?.[subLow];
        if (subExpansion) {
          expandedTokens[1] = subExpansion;
        } else if (SWITCH_SUBCOMMANDS[canonicalVerb]) {
          const prefixMatches = SWITCH_SUBCOMMANDS[canonicalVerb].filter((s) => s.startsWith(subLow));
          if (prefixMatches.length === 1 && prefixMatches[0] !== subLow) {
            expandedTokens[1] = prefixMatches[0];
          }
        }
      }
      const expandedCmd = expandedTokens.join(' ');
      if (expandedCmd.toLowerCase() !== rawCmd.toLowerCase()) {
        return {
          correctedCommand: expandedCmd,
          ruleId: 'switch_ambiguous_expand',
          reasonKey: 'fix_reason_switch_ambiguous',
          riskLevel: assessFixRisk(expandedCmd),
          confidence: 'high',
        };
      }
      if (!rawCmd.endsWith('?')) {
        return {
          correctedCommand: `${rawCmd}?`,
          ruleId: 'switch_ambiguous_help',
          reasonKey: 'fix_reason_switch_ambiguous_help',
          riskLevel: 'safe',
          confidence: 'high',
        };
      }
      return null;
    }

    if (hasSwitchError) {
      // Cisco IOS / Ruijie `do <cmd>` accidentally run in privileged EXEC mode (`Switch#`) instead of config mode
      const ciscoDoMatch = rawCmd.match(/^do\s+(.+)$/i);
      if (ciscoDoMatch && ciscoDoMatch[1].trim()) {
        const stripped = ciscoDoMatch[1].trim();
        return {
          correctedCommand: stripped,
          ruleId: 'switch_cisco_strip_do',
          reasonKey: 'fix_reason_typo',
          reasonParams: { from: 'do (config mode)', to: stripped.split(/\s+/)[0] },
          riskLevel: assessFixRisk(stripped),
          confidence: 'high',
        };
      }

      // Cross-vendor CLI translation when H3C/Huawei command is run on Cisco IOS/RGOS (or vice versa)
      const h3cTftpMatch = rawCmd.match(/^tftp\s+(\S+)\s+put\s+(\S+)(?:\s+(\S+))?$/i);
      if (h3cTftpMatch) {
        const [, ip, src, dst] = h3cTftpMatch;
        const targetFile = dst || src.split(/[/:]/).pop() || 'running-config.cfg';
        const ciscoSrc = /startup|saved/i.test(src) ? 'startup-config' : 'running-config';
        return {
          correctedCommand: `copy ${ciscoSrc} tftp://${ip}/${targetFile}`,
          ruleId: 'switch_cross_vendor_tftp',
          reasonKey: 'fix_reason_typo',
          reasonParams: { from: 'tftp ... put (H3C/Huawei)', to: 'copy ... tftp:// (Cisco)' },
          riskLevel: 'safe',
          confidence: 'high',
        };
      }
      if (/^display\s+current-configuration\b/i.test(rawCmd)) {
        return {
          correctedCommand: 'show running-config',
          ruleId: 'switch_cross_vendor_show_run',
          reasonKey: 'fix_reason_typo',
          reasonParams: { from: 'display current-configuration', to: 'show running-config' },
          riskLevel: 'safe',
          confidence: 'high',
        };
      }
      if (/^show\s+running-config\b/i.test(rawCmd)) {
        return {
          correctedCommand: 'display current-configuration',
          ruleId: 'switch_cross_vendor_disp_cur',
          reasonKey: 'fix_reason_typo',
          reasonParams: { from: 'show running-config', to: 'display current-configuration' },
          riskLevel: 'safe',
          confidence: 'high',
        };
      }
      if (/^system-view$/i.test(rawCmd)) {
        return {
          correctedCommand: 'configure terminal',
          ruleId: 'switch_cross_vendor_conf_t',
          reasonKey: 'fix_reason_typo',
          reasonParams: { from: 'system-view', to: 'configure terminal' },
          riskLevel: 'warning',
          confidence: 'high',
        };
      }

      const tokens = rawCmd.split(/\s+/);
      const first = tokens[0];
      const firstLow = first.toLowerCase();

      // Exact switch command & abbreviation typo swaps (e.g. `dsi version` -> `display version`, `shwo ver` -> `show ver`)
      if (SWITCH_EXACT_SWAPS[firstLow]) {
        const replacement = SWITCH_EXACT_SWAPS[firstLow];
        const rest = tokens.slice(1).join(' ');
        const corrected = rest ? `${replacement} ${rest}` : replacement;
        return {
          correctedCommand: corrected,
          ruleId: 'switch_exact_swap',
          reasonKey: 'fix_reason_typo',
          reasonParams: { from: first, to: replacement },
          riskLevel: assessFixRisk(corrected),
          confidence: 'high',
        };
      }

      // Never treat a valid switch verb or valid prefix abbreviation (e.g. `dis`, `sh`, `int`, `sys`, `conf`)
      // as a first-token typo (otherwise `dis` would falsely match `dir`).
      const isValidSwitchVerbOrPrefix = SWITCH_CLI_VERBS.some((v) => v.startsWith(firstLow));
      if (!isValidSwitchVerbOrPrefix) {
        const maxDist = first.length <= 4 ? 1 : 2;
        const match = findClosestToken(first, SWITCH_CLI_VERBS, maxDist);
        if (match) {
          const rest = tokens.slice(1).join(' ');
          const corrected = rest ? `${match.match} ${rest}` : match.match;
          return {
            correctedCommand: corrected,
            ruleId: 'switch_verb_typo',
            reasonKey: 'fix_reason_typo',
            reasonParams: { from: first, to: match.match },
            riskLevel: assessFixRisk(corrected),
            confidence: match.dist === 1 ? 'high' : 'medium',
          };
        }
      }

      // Switch 2nd-token subcommand typo correction (e.g. `dis vresion` -> `dis version`, `sh runnign-config` -> `sh running-config`)
      if (tokens.length >= 2) {
        const canonicalVerb =
          firstLow === 'display' || firstLow === 'dis' || firstLow === 'disp'
            ? 'display'
            : firstLow === 'show' || firstLow === 'sh' || firstLow === 'sho'
            ? 'show'
            : null;
        if (canonicalVerb && SWITCH_SUBCOMMANDS[canonicalVerb]) {
          const sub = tokens[1];
          const subLow = sub.toLowerCase();
          const subs = SWITCH_SUBCOMMANDS[canonicalVerb];
          const isValidPrefix = subs.some((s) => s.startsWith(subLow));
          if (!isValidPrefix && sub.length >= 3) {
            const subMatch = findClosestToken(sub, subs, 2);
            if (subMatch) {
              const rest = tokens.slice(2).join(' ');
              const corrected = rest
                ? `${first} ${subMatch.match} ${rest}`
                : `${first} ${subMatch.match}`;
              return {
                correctedCommand: corrected,
                ruleId: 'switch_subcommand_typo',
                reasonKey: 'fix_reason_typo',
                reasonParams: { from: sub, to: subMatch.match },
                riskLevel: assessFixRisk(corrected),
                confidence: subMatch.dist === 1 ? 'high' : 'medium',
              };
            }
          }
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // B. Standard Shell / DevOps Correction Rules (Linux / macOS / Windows)
  // ---------------------------------------------------------------------------

  // 1. Git push with no upstream branch -> extract exact suggested command from Git stderr
  const gitUpstreamMatch = rawOut.match(/git push --set-upstream\s+\S+\s+\S+/);
  if (gitUpstreamMatch && cmdLower.startsWith('git push')) {
    const corrected = gitUpstreamMatch[0].trim();
    return {
      correctedCommand: corrected,
      ruleId: 'git_push_upstream',
      reasonKey: 'fix_reason_git_upstream',
      riskLevel: 'safe',
      confidence: 'high',
    };
  }

  // 2. Git subcommand typo -> use Git's own "The most similar command is" or edit-distance
  if (cmdLower.startsWith('git ') && /is not a git command/i.test(rawOut)) {
    const gitHintMatch = rawOut.match(/most similar command(?:s)?\s+(?:is|are)\s*\r?\n\s*([a-z0-9-]+)/i);
    const parts = rawCmd.split(/\s+/);
    const badSub = parts[1] || '';
    const suggestedSub =
      gitHintMatch?.[1] ||
      findClosestToken(badSub, TOOL_SUBCOMMANDS.git, 2)?.match;
    if (badSub && suggestedSub && suggestedSub !== badSub) {
      const rest = parts.slice(2).join(' ');
      const corrected = rest ? `git ${suggestedSub} ${rest}` : `git ${suggestedSub}`;
      return {
        correctedCommand: corrected,
        ruleId: 'git_subcommand_typo',
        reasonKey: 'fix_reason_typo',
        reasonParams: { from: badSub, to: suggestedSub },
        riskLevel: assessFixRisk(corrected),
        confidence: 'high',
      };
    }
  }

  // 3. SSH remote host identification changed -> extract `ssh-keygen -R ...`
  const sshKeygenMatch = rawOut.match(/ssh-keygen\s+(?:-f\s+\S+\s+)?-R\s+\S+/);
  if (sshKeygenMatch && /remote host identification has changed/i.test(rawOut)) {
    const corrected = sshKeygenMatch[0].trim();
    return {
      correctedCommand: corrected,
      ruleId: 'ssh_host_key_changed',
      reasonKey: 'fix_reason_ssh_hostkey',
      riskLevel: 'warning',
      confidence: 'high',
    };
  }

  // 4. Permission denied / root privileges required -> prepend `sudo` (Linux/SSH)
  // Never suggest `sudo` when already running as `root`, or on remote SSH/SCP/SFTP authentication
  // failures (`Permission denied (publickey,password)`).
  const isRemoteSshAuthError =
    /^(?:ssh|scp|sftp)\b/i.test(rawCmd) &&
    /permission denied\s*\((?:publickey|password|keyboard-interactive|gssapi)|too many authentication failures|authentication failed/i.test(
      rawOut
    );
  const isAlreadyRoot = (options.currentUser || '').trim().toLowerCase() === 'root';
  const isPermissionError =
    !isRemoteSshAuthError &&
    !isAlreadyRoot &&
    /permission denied|operation not permitted|must be root|you need to be root|are you root|superuser privileges|could not open lock file|eacces/i.test(
      rawOut
    );
  const isLocalWindows = options.sessionType === 'local' && navigator.userAgent.toLowerCase().includes('windows');
  if (isPermissionError && !cmdLower.startsWith('sudo ') && !isLocalWindows) {
    const corrected = `sudo ${rawCmd}`;
    return {
      correctedCommand: corrected,
      ruleId: 'sudo_prepend',
      reasonKey: 'fix_reason_permission',
      riskLevel: assessFixRisk(corrected),
      confidence: 'high',
    };
  }

  // 5. `mkdir` missing intermediate parent directories -> add `-p`
  if (/^mkdir\s+/.test(cmdLower) && !/\s-[a-z]*p/i.test(rawCmd) && /no such file or directory|cannot create directory/i.test(rawOut)) {
    const corrected = rawCmd.replace(/^mkdir\s+/i, 'mkdir -p ');
    return {
      correctedCommand: corrected,
      ruleId: 'mkdir_parents',
      reasonKey: 'fix_reason_mkdir_p',
      riskLevel: 'safe',
      confidence: 'high',
    };
  }

  // 6. `rm` on directory without `-r` -> suggest `rm -rf` (flagged warning/critical!)
  if (/^rm\s+/.test(cmdLower) && !/\s-[a-z]*r/i.test(rawCmd) && /is a directory/i.test(rawOut)) {
    const corrected = rawCmd.replace(/^rm\s+/i, 'rm -rf ');
    return {
      correctedCommand: corrected,
      ruleId: 'rm_recursive',
      reasonKey: 'fix_reason_rm_dir',
      riskLevel: assessFixRisk(corrected),
      confidence: 'high',
    };
  }

  // 7. `cp` omitting directory without `-r` -> add `-r`
  if (/^cp\s+/.test(cmdLower) && !/\s-[a-z]*[rR]/i.test(rawCmd) && /omitting directory|-r not specified/i.test(rawOut)) {
    const corrected = rawCmd.replace(/^cp\s+/i, 'cp -r ');
    return {
      correctedCommand: corrected,
      ruleId: 'cp_recursive',
      reasonKey: 'fix_reason_cp_dir',
      riskLevel: 'safe',
      confidence: 'high',
    };
  }

  // 8. Exact classic swaps (`sl` -> `ls`, `cd..` -> `cd ..`, `gitstatus` -> `git status`)
  const parts = rawCmd.split(/\s+/);
  const firstToken = parts[0];
  const firstLower = firstToken.toLowerCase();
  const isCommandNotFound =
    exitCode === 127 ||
    /command not found|not found|is not recognized|不是内部或外部命令|无法将.*识别为|no such file or directory/i.test(
      outLower
    );

  if (isCommandNotFound && EXACT_COMMAND_SWAPS[firstLower]) {
    const rest = parts.slice(1).join(' ');
    const replacement = EXACT_COMMAND_SWAPS[firstLower];
    const corrected = rest ? `${replacement} ${rest}` : replacement;
    return {
      correctedCommand: corrected,
      ruleId: 'exact_swap',
      reasonKey: 'fix_reason_typo',
      reasonParams: { from: firstToken, to: replacement },
      riskLevel: assessFixRisk(corrected),
      confidence: 'high',
    };
  }

  // 9. General CLI binary typo matching (`gti` -> `git`, `dockre` -> `docker`, `systmectl` -> `systemctl`)
  if (isCommandNotFound && !firstToken.includes('/') && !firstToken.includes('\\')) {
    const pool = new Set<string>(CORE_CLI_BINARIES);
    if (options.extraBinaries) {
      for (const b of options.extraBinaries) pool.add(b);
    }
    if (options.history) {
      for (const h of options.history) {
        const hFirst = h.trim().split(/\s+/)[0];
        if (hFirst && /^[a-zA-Z0-9._-]+$/.test(hFirst) && hFirst.toLowerCase() !== firstLower) {
          pool.add(hFirst);
        }
      }
    }
    const closest = findClosestToken(firstToken, pool, 2);
    if (closest) {
      const rest = parts.slice(1).join(' ');
      const corrected = rest ? `${closest.match} ${rest}` : closest.match;
      return {
        correctedCommand: corrected,
        ruleId: 'command_typo',
        reasonKey: 'fix_reason_typo',
        reasonParams: { from: firstToken, to: closest.match },
        riskLevel: assessFixRisk(corrected),
        confidence: closest.dist === 1 ? 'high' : 'medium',
      };
    }
  }

  // 10. Multi-subcommand tool typos (`systemctl statsu nginx`, `docker iamges`, `kubectl gte pods`, `cargo chekc`)
  if (parts.length >= 2 && TOOL_SUBCOMMANDS[firstLower]) {
    const sub = parts[1];
    if (sub && !sub.startsWith('-') && !TOOL_SUBCOMMANDS[firstLower].includes(sub.toLowerCase())) {
      const subErrorLikely =
        /unknown (?:command|operation|subcommand)|object ".*" is unknown|invalid (?:command|operation)|no such command|is not a .* command|unrecognized|usage:/i.test(
          rawOut
        );
      if (subErrorLikely) {
        const subMatch = findClosestToken(sub, TOOL_SUBCOMMANDS[firstLower], 2);
        if (subMatch) {
          const rest = parts.slice(2).join(' ');
          const corrected = rest
            ? `${firstToken} ${subMatch.match} ${rest}`
            : `${firstToken} ${subMatch.match}`;
          return {
            correctedCommand: corrected,
            ruleId: 'subcommand_typo',
            reasonKey: 'fix_reason_typo',
            reasonParams: { from: sub, to: subMatch.match },
            riskLevel: assessFixRisk(corrected),
            confidence: subMatch.dist === 1 ? 'high' : 'medium',
          };
        }
      }
    }
  }

  return null;
}

/**
 * Returns true if the current CLI input looks like the user is typing an inline credential,
 * password, API key, or bearer token, so Ghost Autocomplete stays strictly silent.
 */
function looksLikeInlineCredentialInput(input: string): boolean {
  return (
    /(?:^|\s)(?:--password|--passwd|--pass|--token|--secret|--api-?key)(?:=|\s|$)/i.test(input) ||
    /(?:^|\s)sshpass\s+-p(?:\s|$|\S)/i.test(input) ||
    /(?:^|\s)(?:mysql|mariadb|mysqldump)\b.*\s-p\S*/i.test(input) ||
    /\b(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)\s*=/i.test(input) ||
    /\bAuthorization\s*:\s*Bearer\s/i.test(input)
  );
}

/**
 * Computes an inline Fish/Zsh-style Ghost-Text autocomplete suggestion for the active CLI input.
 * Caller MUST invoke this only when live route is CLI Direct (never when AI Parse is active).
 */
export function computeGhostSuggestion(
  input: string,
  history: string[],
  isSwitch: boolean,
  extraSources: GhostExtraSources = {}
): GhostSuggestion | null {
  if (!input || input.includes('\n') || input.length < 2) {
    return null;
  }
  // Never suggest ghost text for explicit AI prefixes, leading spaces, or inline credential entry
  if (
    /^\s/.test(input) ||
    /^[@\/]ai(?:\s|$)/i.test(input) ||
    input.startsWith('? ') ||
    looksLikeInlineCredentialInput(input)
  ) {
    return null;
  }

  const inputLower = input.toLowerCase();

  // 1. Prioritize most-recent matching command in current session history
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (!entry || entry.includes('\n')) continue;
    if (entry.length > input.length && entry.startsWith(input)) {
      return {
        fullText: entry,
        suffix: entry.slice(input.length),
        source: 'history',
      };
    }
  }

  // 2. Cross-session persistent shared history (most-recent first)
  if (extraSources.sharedHistory && extraSources.sharedHistory.length > 0) {
    for (let i = extraSources.sharedHistory.length - 1; i >= 0; i--) {
      const entry = extraSources.sharedHistory[i];
      if (!entry || entry.includes('\n')) continue;
      if (entry.length > input.length && entry.startsWith(input)) {
        return {
          fullText: entry,
          suffix: entry.slice(input.length),
          source: 'shared_history',
        };
      }
    }
  }

  // 3. User Snippets & Built-in Ops Snippets (case-insensitive prefix match)
  if (extraSources.snippetCommands && extraSources.snippetCommands.length > 0) {
    for (const cmd of extraSources.snippetCommands) {
      if (!cmd || cmd.includes('\n')) continue;
      if (cmd.length > input.length && cmd.toLowerCase().startsWith(inputLower)) {
        return {
          fullText: input + cmd.slice(input.length),
          suffix: cmd.slice(input.length),
          source: 'snippet',
        };
      }
    }
  }

  // 4. Imported / Online-Updated Community Command Packs (`tldr`, `cheat`, `.cheat`, `.txt`, `.json`)
  if (extraSources.packCommands && extraSources.packCommands.length > 0) {
    for (const cmd of extraSources.packCommands) {
      if (!cmd || cmd.includes('\n')) continue;
      if (cmd.length > input.length && cmd.toLowerCase().startsWith(inputLower)) {
        return {
          fullText: input + cmd.slice(input.length),
          suffix: cmd.slice(input.length),
          source: 'pack',
        };
      }
    }
  }

  // 5. Fall back to expanded built-in DevOps / Switch curated command templates
  const templates = isSwitch ? SWITCH_GHOST_TEMPLATES : LINUX_GHOST_TEMPLATES;
  for (const tpl of templates) {
    if (tpl.length > input.length && tpl.toLowerCase().startsWith(inputLower)) {
      return {
        fullText: input + tpl.slice(input.length),
        suffix: tpl.slice(input.length),
        source: 'template',
      };
    }
  }

  return null;
}

interface PrecomputedGhostToken {
  lower: string;
  start: number;
}

interface PrecomputedGhostEntry {
  raw: string;
  lower: string;
  normKey: string;
  endsWithSpace: boolean;
  tokens: PrecomputedGhostToken[];
}

interface CachedGhostList {
  length: number;
  lastRaw: string;
  entries: PrecomputedGhostEntry[];
}

const ghostListCache = new WeakMap<string[], CachedGhostList>();

function tokenizeGhostCandidate(lower: string): PrecomputedGhostToken[] {
  const tokens: PrecomputedGhostToken[] = [];
  const len = lower.length;
  let i = 0;
  while (i < len && tokens.length < 8) {
    while (i < len && lower.charCodeAt(i) <= 32) i++;
    if (i >= len) break;
    const start = i;
    while (i < len && lower.charCodeAt(i) > 32) i++;
    tokens.push({ lower: lower.slice(start, i), start });
  }
  return tokens;
}

function getPrecomputedGhostEntries(items: string[] | undefined): PrecomputedGhostEntry[] {
  if (!items || items.length === 0) return [];
  const lastRaw = items[items.length - 1] || '';
  const cached = ghostListCache.get(items);
  if (cached && cached.length === items.length && cached.lastRaw === lastRaw) {
    return cached.entries;
  }

  const entries: PrecomputedGhostEntry[] = [];
  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    if (!raw || raw.includes('\n')) continue;
    const lower = raw.toLowerCase();
    const tokens = tokenizeGhostCandidate(lower);
    const normKey = tokens.map((t) => t.lower).join(' ');
    entries.push({
      raw,
      lower,
      normKey,
      endsWithSpace: raw.charCodeAt(raw.length - 1) === 32,
      tokens,
    });
  }

  ghostListCache.set(items, { length: items.length, lastRaw, entries });
  return entries;
}

/**
 * Matches multi-word abbreviated inputs against pre-tokenized candidate commands sequentially by token prefix
 * (e.g. `dis int` -> `display interface brief`, `sys st` -> `systemctl status `).
 * Zero RegExp / zero per-keystroke allocation hot path.
 */
function matchGhostTokenPrefixFast(
  inputTokens: string[],
  trailingSpace: boolean,
  entry: PrecomputedGhostEntry
): Array<[number, number]> | null {
  if (inputTokens.length < 2) return null;
  const candTokens = entry.tokens;
  if (candTokens.length < inputTokens.length) return null;
  if (trailingSpace && candTokens.length <= inputTokens.length && !entry.endsWithSpace) {
    return null;
  }

  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < inputTokens.length; i++) {
    const tok = inputTokens[i];
    const ct = candTokens[i];
    if (!ct.lower.startsWith(tok)) return null;
    ranges.push([ct.start, ct.start + tok.length]);
  }
  return ranges;
}

/**
 * Computes a multi-source, diversity-balanced list of Ghost Autocomplete candidates.
 *
 * Prevents recent command history from monopolizing all suggestion slots while preserving
 * strict-prefix inline Ghost-Text priority at index 0.
 * Caller MUST invoke this only when live route is CLI Direct (never when AI Parse is active).
 */
export function computeGhostSuggestions(
  input: string,
  history: string[],
  isSwitch: boolean,
  extraSources: GhostExtraSources = {},
  maxTotal: number = 12
): GhostCandidate[] {
  if (!input || input.includes('\n') || input.length < 2) {
    return [];
  }
  // Never suggest ghost text for explicit AI prefixes, leading spaces, or inline credential entry
  if (
    /^\s/.test(input) ||
    /^[@\/]ai(?:\s|$)/i.test(input) ||
    input.startsWith('? ') ||
    looksLikeInlineCredentialInput(input)
  ) {
    return [];
  }

  const inputLower = input.toLowerCase();
  const hasWhitespace = /\s/.test(input);
  const trailingSpace = /\s$/.test(input);
  const inputTokens = hasWhitespace ? inputLower.trim().split(/\s+/).filter(Boolean) : [];
  const canTokenMatch = inputTokens.length >= 2;

  const seen = new Set<string>();

  const tryMatch = (
    entry: PrecomputedGhostEntry,
    source: GhostSuggestion['source'],
    caseSensitivePrefix: boolean
  ): GhostCandidate | null => {
    const raw = entry.raw;
    if (raw.length <= input.length) return null;

    const isPrefix = caseSensitivePrefix
      ? raw.startsWith(input)
      : entry.lower.startsWith(inputLower);

    if (isPrefix) {
      if (seen.has(entry.normKey)) return null;
      seen.add(entry.normKey);
      const fullText = caseSensitivePrefix ? raw : input + raw.slice(input.length);
      return {
        fullText,
        suffix: raw.slice(input.length),
        source,
        matchKind: 'prefix',
        matchRanges: [[0, input.length]],
      };
    }

    if (canTokenMatch) {
      const ranges = matchGhostTokenPrefixFast(inputTokens, trailingSpace, entry);
      if (ranges) {
        if (seen.has(entry.normKey)) return null;
        seen.add(entry.normKey);
        return {
          fullText: raw,
          suffix: '',
          source,
          matchKind: 'token_prefix',
          matchRanges: ranges,
        };
      }
    }

    return null;
  };

  // Collect bounded per-source buckets so no single source can starve the others
  const historyBucket: GhostCandidate[] = [];
  const snippetBucket: GhostCandidate[] = [];
  const packBucket: GhostCandidate[] = [];
  const templateBucket: GhostCandidate[] = [];

  const collectFromList = (
    items: string[] | undefined,
    source: GhostSuggestion['source'],
    bucket: GhostCandidate[],
    bucketCap: number,
    reverse: boolean,
    caseSensitivePrefix: boolean
  ) => {
    if (!items || items.length === 0 || bucket.length >= bucketCap) return;
    const entries = getPrecomputedGhostEntries(items);
    if (reverse) {
      for (let i = entries.length - 1; i >= 0 && bucket.length < bucketCap; i--) {
        const matched = tryMatch(entries[i], source, caseSensitivePrefix);
        if (matched) bucket.push(matched);
      }
    } else {
      for (let i = 0; i < entries.length && bucket.length < bucketCap; i++) {
        const matched = tryMatch(entries[i], source, caseSensitivePrefix);
        if (matched) bucket.push(matched);
      }
    }
  };

  // Prioritize strict prefix matches first inside each bucket so inline ghost text stays accurate
  const sortBucketPrefixFirst = (bucket: GhostCandidate[]) => {
    bucket.sort((a, b) => {
      if (a.matchKind === b.matchKind) return 0;
      return a.matchKind === 'prefix' ? -1 : 1;
    });
  };

  // 1. Session + cross-session history (most-recent first)
  collectFromList(history, 'history', historyBucket, 4, true, true);
  collectFromList(extraSources.sharedHistory, 'shared_history', historyBucket, 4, true, true);
  sortBucketPrefixFirst(historyBucket);

  // 2. User & built-in ops snippets
  collectFromList(extraSources.snippetCommands, 'snippet', snippetBucket, 6, false, false);
  sortBucketPrefixFirst(snippetBucket);

  // 3. Imported / online community packs (`tldr`, `cheat`, `.cheat`, `.txt`, `.json`)
  collectFromList(extraSources.packCommands, 'pack', packBucket, 8, false, false);
  sortBucketPrefixFirst(packBucket);

  // 4. Curated built-in Linux / Network Switch templates
  const templates = isSwitch ? SWITCH_GHOST_TEMPLATES : LINUX_GHOST_TEMPLATES;
  collectFromList(templates, 'template', templateBucket, 10, false, false);
  sortBucketPrefixFirst(templateBucket);

  // Assemble with balanced quotas: history <= 2 in the primary slice so snippets/packs/templates surface immediately
  const result: GhostCandidate[] = [];
  const takeFrom = (bucket: GhostCandidate[], count: number) => {
    let taken = 0;
    while (taken < count && bucket.length > 0 && result.length < maxTotal) {
      const next = bucket.shift();
      if (next) {
        result.push(next);
        taken++;
      }
    }
  };

  // Pass 1: Core diverse top slice
  takeFrom(historyBucket, 2);
  takeFrom(snippetBucket, 2);
  takeFrom(packBucket, 3);
  takeFrom(templateBucket, 4);

  // Pass 2: Backfill remaining capacity up to maxTotal
  takeFrom(templateBucket, maxTotal);
  takeFrom(packBucket, maxTotal);
  takeFrom(snippetBucket, maxTotal);
  takeFrom(historyBucket, maxTotal);

  // Ensure index 0 is always a strict prefix match if any exists (preserving inline ghost consistency)
  const firstPrefixIdx = result.findIndex((c) => c.matchKind === 'prefix');
  if (firstPrefixIdx > 0) {
    const [picked] = result.splice(firstPrefixIdx, 1);
    result.unshift(picked);
  }

  return result;
}

/**
 * Real-time non-intrusive pre-execution typo hint when user finishes typing a misspelled binary token
 * followed by a space (e.g. `gti status` -> hint `gti -> git`).
 */
export function computeInlineTypoHint(input: string, isSwitch: boolean): InlineTypoHint | null {
  if (!input || input.includes('\n')) return null;
  // Trigger only once the user has typed a space after the first token so we don't nag mid-word
  const spaceIdx = input.indexOf(' ');
  if (spaceIdx < 2) return null;

  const firstToken = input.slice(0, spaceIdx);
  if (!/^[a-zA-Z0-9_-]+$/.test(firstToken)) return null;
  const firstLower = firstToken.toLowerCase();
  const rest = input.slice(spaceIdx);

  if (isSwitch && SWITCH_EXACT_SWAPS[firstLower]) {
    const target = SWITCH_EXACT_SWAPS[firstLower];
    return {
      typoToken: firstToken,
      suggestedToken: target,
      correctedInput: `${target}${rest}`,
    };
  }

  if (EXACT_COMMAND_SWAPS[firstLower] && !isSwitch) {
    const target = EXACT_COMMAND_SWAPS[firstLower];
    return {
      typoToken: firstToken,
      suggestedToken: target,
      correctedInput: `${target}${rest}`,
    };
  }

  const dict = isSwitch ? SWITCH_CLI_VERBS : CORE_CLI_BINARIES;
  if (dict.includes(firstLower)) {
    // When first token is a valid tool (e.g. `ip`, `systemctl`, `git`, `docker`), check if the 2nd token is a subcommand typo (e.g. `ip adrr` -> `addr`)
    if (!isSwitch && TOOL_SUBCOMMANDS[firstLower]) {
      const m = rest.match(/^(\s+)([a-zA-Z0-9_-]+)(.*)$/);
      if (m) {
        const [, ws, subTok, afterSub] = m;
        const subLower = subTok.toLowerCase();
        const subs = TOOL_SUBCOMMANDS[firstLower];
        // Never nag while typing a valid prefix (e.g. `ip ad` is a valid prefix of `addr`/`address`)
        const isPrefixOrExact = subs.some((s) => s.toLowerCase().startsWith(subLower));
        if (!isPrefixOrExact && subTok.length >= 3) {
          const subClosest = findClosestToken(subTok, subs, 1);
          if (subClosest) {
            return {
              typoToken: subTok,
              suggestedToken: subClosest.match,
              correctedInput: `${firstToken}${ws}${subClosest.match}${afterSub}`,
            };
          }
        }
      }
    }
    return null;
  }
  // On switches, valid abbreviations (e.g. `dis`, `sh`, `int`, `conf`, `sys`) are NOT typos
  if (isSwitch && SWITCH_CLI_VERBS.some((v) => v.startsWith(firstLower))) {
    return null;
  }

  // Skip generic fuzzy matching on 2-char tokens in pre-execution hints: 1-char substitution changes
  // 50% of the command and triggers false positives on short tools / user aliases (e.g. `sz -> xz`).
  // Well-known 2-char typos like `sl -> ls` are handled explicitly via EXACT_COMMAND_SWAPS above.
  if (firstLower.length < 3) {
    return null;
  }

  // Strict distance 1 only for live pre-execution hints to ensure near-zero false positives
  const closest = findClosestToken(firstToken, dict, 1);
  if (!closest) return null;

  return {
    typoToken: firstToken,
    suggestedToken: closest.match,
    correctedInput: `${closest.match}${rest}`,
  };
}
