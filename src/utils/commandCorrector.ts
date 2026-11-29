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
  source: 'history' | 'template';
}

export interface InlineTypoHint {
  typoToken: string;
  suggestedToken: string;
  correctedInput: string;
}

const CORE_CLI_BINARIES = [
  'ls', 'll', 'la', 'cd', 'pwd', 'cat', 'less', 'more', 'head', 'tail', 'grep', 'egrep', 'rg',
  'find', 'awk', 'sed', 'sort', 'uniq', 'wc', 'cut', 'tr', 'xargs', 'tee', 'diff', 'touch',
  'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'ln', 'chmod', 'chown', 'tar', 'gzip', 'gunzip', 'zip', 'unzip',
  'ps', 'top', 'htop', 'kill', 'killall', 'pkill', 'lsof', 'free', 'df', 'du', 'lsblk', 'mount', 'umount',
  'uname', 'uptime', 'whoami', 'id', 'sudo', 'su', 'passwd', 'useradd', 'usermod', 'crontab',
  'systemctl', 'journalctl', 'service', 'hostnamectl', 'timedatectl', 'firewall-cmd', 'ufw', 'iptables', 'nft',
  'ip', 'ifconfig', 'ss', 'netstat', 'ping', 'traceroute', 'mtr', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'sftp',
  'nslookup', 'dig', 'tcpdump', 'nmap', 'nmcli', 'ethtool', 'arp',
  'git', 'gh', 'docker', 'docker-compose', 'podman', 'kubectl', 'helm', 'terraform', 'ansible',
  'apt', 'apt-get', 'dnf', 'yum', 'pacman', 'apk', 'brew', 'rpm', 'dpkg', 'winget', 'choco',
  'python', 'python3', 'pip', 'pip3', 'uv', 'node', 'npm', 'pnpm', 'yarn', 'npx', 'cargo', 'rustc', 'go',
  'vim', 'nvim', 'nano', 'tmux', 'screen', 'clear', 'cls', 'history', 'echo', 'env', 'export', 'source',
  'mysql', 'psql', 'redis-cli', 'mongosh', 'sqlite3', 'openssl', 'jq', 'yq', 'pm2', 'virsh',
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
  'systemctl status ',
  'systemctl restart ',
  'systemctl reload ',
  'systemctl enable --now ',
  'journalctl -u ',
  'journalctl -xe --no-pager',
  'docker ps -a',
  'docker compose up -d',
  'docker compose logs -f ',
  'docker logs -f --tail 100 ',
  'docker exec -it ',
  'docker system df',
  'kubectl get pods -A',
  'kubectl describe pod ',
  'kubectl logs -f ',
  'git status',
  'git log --oneline -n 15',
  'git pull --rebase',
  'git checkout ',
  'git commit -m ""',
  'git diff --stat',
  'ss -tulnp',
  'netstat -tulnp',
  'df -hT',
  'du -sh * | sort -rh | head -n 20',
  'free -h',
  'ps aux --sort=-%mem | head -n 15',
  'ps aux --sort=-%cpu | head -n 15',
  'tail -f /var/log/',
  'tar -zxvf ',
  'tar -zcvf ',
  'chmod +x ',
  'chown -R ',
  'curl -sSL ',
  'firewall-cmd --list-all',
  'ip addr',
  'ip addr show',
  'ip -br addr',
  'ip route show',
  'ip link show',
  'ls -lah',
];

const SWITCH_GHOST_TEMPLATES = [
  'display current-configuration',
  'display interface brief',
  'display ip interface brief',
  'display vlan all',
  'display mac-address',
  'display arp',
  'display ip routing-table',
  'display logbuffer',
  'display version',
  'display device',
  'display cpu-usage',
  'display memory',
  'display lldp neighbor-information list',
  'display stp brief',
  'system-view',
  'save force',
  'show running-config',
  'show ip interface brief',
  'show interfaces status',
  'show vlan brief',
  'show mac address-table',
  'show ip route',
  'show version',
  'show logging',
  'show cdp neighbors',
  'show lldp neighbors',
  'configure terminal',
  'write memory',
];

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

  // Do not suggest fixes for commands that succeeded (unless switch printed explicit % error)
  const hasSwitchError =
    isSwitch &&
    (/%\s*(?:unrecognized|invalid|ambiguous|incomplete|unknown|wrong|too many)/i.test(rawOut) ||
      /error:\s*(?:unrecognized|ambiguous|incomplete)/i.test(rawOut));
  if (exitCode === 0 && !hasSwitchError) {
    return null;
  }

  // ---------------------------------------------------------------------------
  // A. Network Switch CLI Correction Rules (H3C Comware, Huawei VRP, Cisco IOS)
  // ---------------------------------------------------------------------------
  if (isSwitch) {
    if (/incomplete command/i.test(rawOut) && !rawCmd.endsWith('?')) {
      return {
        correctedCommand: `${rawCmd} ?`,
        ruleId: 'switch_incomplete_help',
        reasonKey: 'fix_reason_switch_incomplete',
        riskLevel: 'safe',
        confidence: 'high',
      };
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
  const isPermissionError =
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
 * Computes an inline Fish/Zsh-style Ghost-Text autocomplete suggestion for the active CLI input.
 * Caller MUST invoke this only when live route is CLI Direct (never when AI Parse is active).
 */
export function computeGhostSuggestion(
  input: string,
  history: string[],
  isSwitch: boolean
): GhostSuggestion | null {
  if (!input || input.includes('\n') || input.length < 2) {
    return null;
  }
  // Never suggest ghost text for explicit AI prefixes or leading spaces
  if (/^\s/.test(input) || /^[@\/]ai(?:\s|$)/i.test(input) || input.startsWith('? ')) {
    return null;
  }

  // 1. Prioritize most-recent matching command in session history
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

  // 2. Fall back to high-frequency DevOps / Switch command templates
  const templates = isSwitch ? SWITCH_GHOST_TEMPLATES : LINUX_GHOST_TEMPLATES;
  const inputLower = input.toLowerCase();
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

  // Strict distance 1 only for live pre-execution hints to ensure near-zero false positives
  const closest = findClosestToken(firstToken, dict, 1);
  if (!closest) return null;

  return {
    typoToken: firstToken,
    suggestedToken: closest.match,
    correctedInput: `${closest.match}${rest}`,
  };
}
