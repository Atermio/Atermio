import { HubDeployRecipe, HubKbPack, HubMcpItem, HubSkillItem } from '../types';

export const BUILTIN_HUB_SKILLS: HubSkillItem[] = [
  {
    id: 'hub-skill-k8s-audit',
    name: 'Kubernetes Cluster & Pod Audit',
    nameZh: 'Kubernetes 集群与 Pod 排障专家',
    slashCommand: '/k8s-audit',
    description: 'Deep diagnostics for CrashLoopBackOff, ImagePullBackOff, Node NotReady, DNS, and PVC issues.',
    descriptionZh: '深度排查 Pod CrashLoopBackOff、节点 NotReady、CoreDNS、Ingress 与 PVC 挂载故障。',
    category: 'Containers',
    scope: 'linux',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['kubernetes', 'k8s', 'pods', 'cni'],
    instructions:
      'Perform systematic read-only Kubernetes triage first: check `kubectl get nodes -o wide`, unhealthy pods across namespaces (`kubectl get pods -A | grep -v Running`), recent warning events (`kubectl get events -A --sort-by=.lastTimestamp | tail -n 30`), and container termination reasons (`Last State` / OOMKilled) before suggesting any rollout restart or patch.',
  },
  {
    id: 'hub-skill-nginx-tune',
    name: 'Nginx Config & 502/504 Triage',
    nameZh: 'Nginx 配置体检与 502/504 调优',
    slashCommand: '/nginx-tune',
    description: 'Inspect upstream timeouts, worker connections, SSL certs, and error logs safely.',
    descriptionZh: '排查上游 502/504 超时、worker 连接数瓶颈、SSL 证书链与配置语法校验。',
    category: 'Web & Proxy',
    scope: 'linux',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['nginx', 'proxy', 'http', 'tls'],
    instructions:
      'Validate Nginx syntax (`nginx -t`) before any reload. Inspect recent `/var/log/nginx/error.log`, worker_connections vs `ulimit -n`, upstream keepalive/proxy_read_timeout settings, and listening sockets (`ss -tulnp | grep nginx`). Always verify config test passes before proposing reload.',
  },
  {
    id: 'hub-skill-db-triage',
    name: 'MySQL / PostgreSQL Performance Triage',
    nameZh: 'MySQL / PostgreSQL 慢查询与锁排查',
    slashCommand: '/db-triage',
    description: 'Identify blocking locks, long-running queries, replication lag, and connection exhaustion.',
    descriptionZh: '快速定位阻塞锁、慢 SQL、连接数打满、主从复制延迟与磁盘刷盘瓶颈。',
    category: 'Database',
    scope: 'linux',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['mysql', 'postgres', 'database', 'sql'],
    instructions:
      'Use strictly read-only inspection queries first (e.g. `SHOW FULL PROCESSLIST`, `pg_stat_activity`, lock wait views, buffer pool hit ratio, disk space on data dir). Never kill queries or alter tables without explicit user approval and full query context.',
  },
  {
    id: 'hub-skill-linux-sec',
    name: 'Linux Security Baseline & Hardening',
    nameZh: 'Linux 安全基线巡检与加固',
    slashCommand: '/sec-audit',
    description: 'Check SSH config, sudoers, open ports, failed logins, SUID binaries, and suspicious cron jobs.',
    descriptionZh: '一键核查 SSH 安全配置、异常端口、暴力破解来源、特权账户与可疑计划任务。',
    category: 'Security',
    scope: 'linux',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['security', 'ssh', 'hardening', 'audit'],
    instructions:
      'Audit Linux security posture in read-only mode first: inspect `/etc/ssh/sshd_config` (PermitRootLogin, PasswordAuthentication), UID 0 accounts in `/etc/passwd`, listening services (`ss -tulnp`), `/etc/crontab` & user crontabs, recent failed SSH auths, and firewall status (`ufw`/`firewalld`/`nft`).',
  },
  {
    id: 'hub-skill-h3c-inspect',
    name: 'H3C Comware Switch Health Inspection',
    nameZh: 'H3C 华三交换机全项巡检',
    slashCommand: '/h3c-inspect',
    description: 'Collect CPU, memory, environment fans/temp, interface errors, STP, and BGP/OSPF state on Comware.',
    descriptionZh: '针对 H3C Comware 设备执行只读巡检：CPU/内存、风扇电源温度、接口错包、STP 与路由邻居。',
    category: 'Network',
    scope: 'network',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['h3c', 'comware', 'switch', 'netops'],
    instructions:
      'Target is an H3C Comware switch/router. Use Comware read-only `display` commands (`display version`, `display cpu-usage`, `display memory`, `display environment`, `display power`, `display fan`, `display interface brief`, `display stp brief`, `display logbuffer reverse`). Never enter system-view or run `save`/`reboot` without explicit approval.',
  },
  {
    id: 'hub-skill-huawei-inspect',
    name: 'Huawei VRP Switch Health Inspection',
    nameZh: '华为 VRP 交换机巡检专家',
    slashCommand: '/huawei-inspect',
    description: 'Inspect Huawei VRP device health, alarms, optical transceivers, VLAN trunks, and routing.',
    descriptionZh: '针对华为 VRP 设备执行只读巡检：设备告警、光模块光功率、接口状态、VLAN Trunk 与路由表。',
    category: 'Network',
    scope: 'network',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['huawei', 'vrp', 'switch', 'netops'],
    instructions:
      'Target is a Huawei VRP switch/router. Run non-intrusive read-only inspection (`display device`, `display alarm active`, `display cpu-usage`, `display memory-usage`, `display interface brief`, `display transceiver diagnosis interface`, `display ip routing-table statistics`). Highlight any optical power warnings or CRC errors.',
  },
  {
    id: 'hub-skill-cisco-inspect',
    name: 'Cisco IOS / Ruijie RGOS Diagnostics',
    nameZh: 'Cisco IOS / 锐捷交换机排障巡检',
    slashCommand: '/cisco-inspect',
    description: 'Analyze interface counters, err-disabled ports, spanning-tree topology, and syslog on IOS/RGOS.',
    descriptionZh: '排查 Cisco IOS / 锐捷 RGOS 接口 err-disabled、错包、STP 拓扑变动与系统日志。',
    category: 'Network',
    scope: 'network',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['cisco', 'ruijie', 'ios', 'switch'],
    instructions:
      'Target uses Cisco IOS / Ruijie RGOS CLI (`show` syntax, NOT `display`). Inspect `show version`, `show processes cpu sorted`, `show interfaces status`, `show interfaces status err-disabled`, `show spanning-tree summary`, and `show logging`. Never run `reload` or `write erase`.',
  },
  {
    id: 'hub-skill-docker-clean',
    name: 'Docker Disk & Container Diagnostics',
    nameZh: 'Docker 磁盘爆满与容器故障诊断',
    slashCommand: '/docker-clean',
    description: 'Analyze overlay2 disk usage, huge container logs, zombie networks, and OOM restarts.',
    descriptionZh: '精准分析 Docker overlay2 空间占用、超大容器日志、悬空镜像与容器 OOM 重启。',
    category: 'Containers',
    scope: 'linux',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['docker', 'disk', 'containers'],
    instructions:
      'Inspect `docker system df -v`, container JSON log sizes under `/var/lib/docker/containers/`, exited containers, and dangling volumes BEFORE suggesting any `prune` or log truncation command. Clearly quantify reclaimable disk space.',
  },
  {
    id: 'hub-skill-systemd-debug',
    name: 'Systemd Unit & Boot Failure Debug',
    nameZh: 'Systemd 服务启动失败深度排查',
    slashCommand: '/systemd-debug',
    description: 'Trace failed services, exit codes, cgroup limits, permissions, and journalctl logs.',
    descriptionZh: '定位 systemd 服务退出码、权限/SELinux 拦截、环境变量缺失与 journalctl 报错链。',
    category: 'Linux Ops',
    scope: 'linux',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['systemd', 'journalctl', 'linux'],
    instructions:
      'Inspect `systemctl status <unit> --no-pager -l`, `journalctl -u <unit> -n 100 --no-pager`, `systemctl cat <unit>`, and binary/config file permissions. Pinpoint the exact root cause and propose a minimal fix.',
  },
  {
    id: 'hub-skill-ir-triage',
    name: 'Incident Response & Intrusion Triage',
    nameZh: '应急响应与入侵排查清单',
    slashCommand: '/ir-triage',
    description: 'Hunt cryptominers, hidden processes, unauthorized SSH keys, reverse shells, and persistence.',
    descriptionZh: '快速排查挖矿木马、异常外连反弹 Shell、隐藏进程、后门 SSH 公钥与持久化项。',
    category: 'Security',
    scope: 'all',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    tags: ['incident-response', 'security', 'forensics'],
    instructions:
      'Perform non-destructive forensic collection first so evidence is not destroyed: check active outbound connections (`ss -antp`), high-CPU unknown processes (`ps auxf`, `/proc/<pid>/exe`), `~/.ssh/authorized_keys`, `/etc/ld.so.preload`, systemd timers, and recently modified binaries.',
  },
];

export const BUILTIN_HUB_MCPS: HubMcpItem[] = [
  {
    id: 'hub-mcp-filesystem',
    name: 'Filesystem MCP Server',
    nameZh: '本地文件系统 MCP',
    description: 'Allow AI Copilot to read and search designated local ops/config directories safely.',
    descriptionZh: '授权 AI Copilot 安全读取与检索指定本机运维脚本/配置目录。',
    category: 'Core',
    trust: 'official',
    author: 'ModelContextProtocol',
    version: '1.0.0',
    runtime: 'npx',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '{{ALLOWED_DIR}}'],
    envFields: [
      {
        key: 'ALLOWED_DIR',
        label: 'Allowed Directory Path',
        labelZh: '允许访问的目录路径',
        placeholder: 'C:\\Users\\ops\\configs or /home/ops/runbooks',
        required: true,
      },
    ],
    permissions: ['Read/list files inside allowed directory', 'Local npx process'],
    tags: ['filesystem', 'files', 'official'],
  },
  {
    id: 'hub-mcp-fetch',
    name: 'Web Fetch MCP Server',
    nameZh: 'Web 文档抓取 MCP',
    description: 'Fetch online error documentation, release notes, and HTTP endpoints into Copilot context.',
    descriptionZh: '让 AI 直接拉取官方报错文档、CVE 说明或在线页面辅助排障。',
    category: 'Core',
    trust: 'official',
    author: 'ModelContextProtocol',
    version: '1.0.0',
    runtime: 'uvx',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    envFields: [],
    permissions: ['Outbound HTTP GET requests', 'Local uvx process'],
    tags: ['http', 'docs', 'fetch'],
  },
  {
    id: 'hub-mcp-git',
    name: 'Git Repository MCP',
    nameZh: 'Git 仓库分析 MCP',
    description: 'Inspect git diffs, commit history, branches, and blame inside local IaC/Ansible repos.',
    descriptionZh: '查询本机 Ansible / Terraform / 配置 Git 仓库的变更历史、Diff 与分支。',
    category: 'DevOps',
    trust: 'official',
    author: 'ModelContextProtocol',
    version: '1.0.0',
    runtime: 'uvx',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-git', '--repository', '{{REPO_PATH}}'],
    envFields: [
      {
        key: 'REPO_PATH',
        label: 'Git Repository Path',
        labelZh: 'Git 仓库路径',
        placeholder: 'E:\\infra-configs',
        required: true,
      },
    ],
    permissions: ['Read Git repository metadata', 'Local uvx process'],
    tags: ['git', 'iac', 'devops'],
  },
  {
    id: 'hub-mcp-github',
    name: 'GitHub Ops MCP',
    nameZh: 'GitHub 运维协同 MCP',
    description: 'Query GitHub Actions runs, issues, PRs, and release artifacts directly from terminal Copilot.',
    descriptionZh: '在终端 Copilot 中直接查询 GitHub Actions 流水线、Issue 与 Release 变更。',
    category: 'DevOps',
    trust: 'official',
    author: 'GitHub / MCP',
    version: '1.0.0',
    runtime: 'npx',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    envFields: [
      {
        key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        label: 'GitHub Personal Access Token',
        labelZh: 'GitHub 访问令牌 (PAT)',
        placeholder: 'ghp_xxxxxxxxxxxx',
        required: true,
        secret: true,
      },
    ],
    permissions: ['GitHub API access with provided token', 'Local npx process'],
    tags: ['github', 'ci', 'devops'],
  },
  {
    id: 'hub-mcp-k8s',
    name: 'Kubernetes MCP Server',
    nameZh: 'Kubernetes 集群 MCP',
    description: 'Inspect pods, deployments, logs, and events via local kubeconfig context.',
    descriptionZh: '基于本机 kubeconfig 查询 K8s Pod、Deployment、日志与事件状态。',
    category: 'Containers',
    trust: 'community',
    author: 'Community Verified',
    version: '1.0.0',
    runtime: 'npx',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'mcp-server-kubernetes'],
    envFields: [
      {
        key: 'KUBECONFIG',
        label: 'Kubeconfig Path (optional)',
        labelZh: 'Kubeconfig 路径（可选）',
        placeholder: '~/.kube/config',
      },
    ],
    permissions: ['Reads local kubeconfig', 'Interacts with Kubernetes API'],
    tags: ['kubernetes', 'k8s', 'cloud'],
  },
  {
    id: 'hub-mcp-postgres',
    name: 'PostgreSQL Read-Only MCP',
    nameZh: 'PostgreSQL 只读诊断 MCP',
    description: 'Inspect PostgreSQL schemas and execute safe read-only diagnostic SQL queries.',
    descriptionZh: '安全查询 PostgreSQL 表结构与只读诊断 SQL，辅助性能与数据排查。',
    category: 'Database',
    trust: 'official',
    author: 'ModelContextProtocol',
    version: '1.0.0',
    runtime: 'npx',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', '{{PG_URL}}'],
    envFields: [
      {
        key: 'PG_URL',
        label: 'PostgreSQL Connection URI',
        labelZh: 'PostgreSQL 连接字符串',
        placeholder: 'postgresql://readonly:pass@127.0.0.1:5432/appdb',
        required: true,
        secret: true,
      },
    ],
    permissions: ['Read-only PostgreSQL database connection', 'Local npx process'],
    tags: ['postgres', 'sql', 'database'],
  },
  {
    id: 'hub-mcp-prometheus',
    name: 'Prometheus Metrics MCP',
    nameZh: 'Prometheus 监控指标 MCP',
    description: 'Run PromQL queries and inspect active alerts directly from AI Copilot.',
    descriptionZh: '让 AI 直接执行 PromQL 指标查询与告警核查，加速故障定位。',
    category: 'Monitoring',
    trust: 'community',
    author: 'Community Verified',
    version: '1.0.0',
    runtime: 'uvx',
    transport: 'stdio',
    command: 'uvx',
    args: ['prometheus-mcp-server'],
    envFields: [
      {
        key: 'PROMETHEUS_URL',
        label: 'Prometheus Server URL',
        labelZh: 'Prometheus 服务地址',
        placeholder: 'http://10.0.0.10:9090',
        required: true,
      },
    ],
    permissions: ['HTTP queries to Prometheus API', 'Local uvx process'],
    tags: ['prometheus', 'monitoring', 'metrics'],
  },
  {
    id: 'hub-mcp-docker',
    name: 'Docker Engine MCP',
    nameZh: 'Docker 引擎管理 MCP',
    description: 'Inspect local/remote Docker containers, images, logs, and compose stacks.',
    descriptionZh: '查询本机或远程 Docker 容器状态、镜像、日志与 Compose 栈。',
    category: 'Containers',
    trust: 'community',
    author: 'Community Verified',
    version: '1.0.0',
    runtime: 'uvx',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-docker'],
    envFields: [
      {
        key: 'DOCKER_HOST',
        label: 'Docker Host (optional)',
        labelZh: 'Docker Host（可选）',
        placeholder: 'unix:///var/run/docker.sock or ssh://user@10.0.0.10',
      },
    ],
    permissions: ['Docker socket access', 'Local uvx process'],
    tags: ['docker', 'containers'],
  },
];

export const BUILTIN_DEPLOY_RECIPES: HubDeployRecipe[] = [
  {
    id: 'recipe-ops-diag-suite',
    name: 'Linux Ops Diagnostics Suite',
    nameZh: 'Linux 运维排障工具全家桶',
    description: 'Install htop, ncdu, jq, mtr, tcpdump, lsof, curl, and net-tools (auto-adapts apt/dnf/yum/apk).',
    descriptionZh: '一键安装 htop、ncdu、jq、mtr、tcpdump、lsof、curl 等常用排障利器（自动适配 apt/dnf/yum/apk）。',
    category: 'diagnostics',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    platforms: ['linux'],
    params: [
      {
        key: 'extra_pkgs',
        label: 'Extra Packages (space-separated)',
        labelZh: '附加软件包（空格分隔）',
        type: 'text',
        defaultValue: 'sysstat tmux',
        placeholder: 'sysstat tmux vim',
      },
    ],
    steps: [
      {
        id: 'update-install',
        title: 'Install diagnostics packages via system package manager',
        titleZh: '通过系统包管理器安装运维诊断套件',
        risk: 'warning',
        commandTemplate:
          'if command -v apt-get >/dev/null 2>&1; then {{sudo}}apt-get update && {{sudo}}apt-get install -y htop ncdu jq mtr-tiny tcpdump lsof curl net-tools {{extra_pkgs}}; ' +
          'elif command -v dnf >/dev/null 2>&1; then {{sudo}}dnf install -y htop ncdu jq mtr tcpdump lsof curl net-tools {{extra_pkgs}}; ' +
          'elif command -v yum >/dev/null 2>&1; then {{sudo}}yum install -y epel-release || true; {{sudo}}yum install -y htop ncdu jq mtr tcpdump lsof curl net-tools {{extra_pkgs}}; ' +
          'elif command -v apk >/dev/null 2>&1; then {{sudo}}apk add --no-cache htop ncdu jq mtr tcpdump lsof curl net-tools {{extra_pkgs}}; ' +
          'else echo "Unsupported package manager" && exit 1; fi',
      },
    ],
    verifyCommand: 'for c in htop jq tcpdump lsof; do command -v $c && $c --version 2>&1 | head -n 1; done',
    tags: ['htop', 'tcpdump', 'jq', 'mtr', 'init'],
  },
  {
    id: 'recipe-docker-engine',
    name: 'Docker Engine + Compose',
    nameZh: 'Docker 引擎 + Compose 一键装机',
    description: 'Install Docker CE & Compose plugin with selectable Official or China Aliyun mirror + registry accelerator.',
    descriptionZh: '一键部署 Docker CE 与 Compose 插件，支持官方源或阿里云国内加速源切换并启动服务。',
    category: 'containers',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    platforms: ['linux'],
    params: [
      {
        key: 'mirror',
        label: 'Install Mirror',
        labelZh: '安装镜像源',
        type: 'select',
        defaultValue: 'aliyun',
        options: [
          { value: 'aliyun', label: 'Aliyun Mirror (Fast in China)', labelZh: '阿里云国内镜像源（推荐）' },
          { value: 'official', label: 'Docker Official', labelZh: 'Docker 官方源' },
        ],
      },
      {
        key: 'add_user',
        label: 'Add current user to docker group',
        labelZh: '将当前用户加入 docker 组',
        type: 'boolean',
        defaultValue: 'true',
      },
    ],
    steps: [
      {
        id: 'install-docker',
        title: 'Run Docker installation script',
        titleZh: '安装 Docker Engine 与 Compose 插件',
        risk: 'warning',
        commandTemplate:
          'if [ "{{mirror}}" = "aliyun" ]; then curl -fsSL https://get.docker.com | {{sudo}}sh -s docker --mirror Aliyun; else curl -fsSL https://get.docker.com | {{sudo}}sh; fi',
      },
      {
        id: 'enable-docker',
        title: 'Enable and start docker systemd service',
        titleZh: '设置 Docker 开机自启并启动服务',
        risk: 'warning',
        commandTemplate:
          '{{sudo}}systemctl enable --now docker && if [ "{{add_user}}" = "true" ] && [ "$(id -u)" != "0" ]; then {{sudo}}usermod -aG docker "$USER" || true; fi',
      },
    ],
    verifyCommand: 'docker --version && docker compose version && {{sudo}}docker info --format "Docker Ready: {{.ServerVersion}}"',
    tags: ['docker', 'compose', 'containers'],
  },
  {
    id: 'recipe-node-exporter',
    name: 'Prometheus Node Exporter',
    nameZh: 'Prometheus Node Exporter 监控探针',
    description: 'Deploy node_exporter as a systemd service exposing Linux CPU/Mem/Disk/Net metrics (supports offline binary).',
    descriptionZh: '一键部署 node_exporter 并注册 systemd 服务，支持无外网主机走 SFTP 离线二进制投递。',
    category: 'monitoring',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    platforms: ['linux'],
    supportsOfflineBundle: true,
    offlineHint: 'Select a local `node_exporter-*.tar.gz` archive to push via SFTP for air-gapped hosts.',
    offlineHintZh: '无外网机器可选择本机已下载的 `node_exporter-*.tar.gz` 压缩包，自动经 SFTP 离线推送安装。',
    params: [
      {
        key: 'version',
        label: 'Version',
        labelZh: '版本号',
        type: 'text',
        defaultValue: '1.8.2',
      },
      {
        key: 'port',
        label: 'Listen Port',
        labelZh: '监听端口',
        type: 'number',
        defaultValue: '9100',
      },
    ],
    steps: [
      {
        id: 'download-extract',
        title: 'Download or extract node_exporter binary',
        titleZh: '下载或解压 node_exporter 二进制包',
        risk: 'warning',
        commandTemplate:
          'ARCH_TAG=$(uname -m | sed "s/x86_64/amd64/;s/aarch64/arm64/"); ' +
          'if [ -n "{{offline_remote_path}}" ] && [ -f "{{offline_remote_path}}" ]; then TAR="{{offline_remote_path}}"; ' +
          'else TAR="/tmp/node_exporter.tar.gz"; curl -fsSL "https://github.com/prometheus/node_exporter/releases/download/v{{version}}/node_exporter-{{version}}.linux-${ARCH_TAG}.tar.gz" -o "$TAR"; fi; ' +
          'mkdir -p /tmp/ne_extract && tar -xzf "$TAR" -C /tmp/ne_extract --strip-components=1 && {{sudo}}mv /tmp/ne_extract/node_exporter /usr/local/bin/node_exporter && {{sudo}}chmod +x /usr/local/bin/node_exporter && rm -rf /tmp/ne_extract',
      },
      {
        id: 'systemd-unit',
        title: 'Register and start systemd service',
        titleZh: '创建并启动 node_exporter 系统服务',
        risk: 'warning',
        commandTemplate:
          '{{sudo}}tee /etc/systemd/system/node_exporter.service >/dev/null <<EOF\n[Unit]\nDescription=Prometheus Node Exporter\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=/usr/local/bin/node_exporter --web.listen-address=:{{port}}\nRestart=on-failure\n\n[Install]\nWantedBy=multi-user.target\nEOF\n{{sudo}}systemctl daemon-reload && {{sudo}}systemctl enable --now node_exporter',
      },
    ],
    verifyCommand: 'systemctl is-active node_exporter && curl -fsS http://127.0.0.1:{{port}}/metrics | head -n 5',
    uninstallCommand: '{{sudo}}systemctl disable --now node_exporter && {{sudo}}rm -f /etc/systemd/system/node_exporter.service /usr/local/bin/node_exporter && {{sudo}}systemctl daemon-reload',
    tags: ['prometheus', 'monitoring', 'exporter', 'offline'],
  },
  {
    id: 'recipe-btop',
    name: 'btop++ Resource Monitor',
    nameZh: 'btop++ 现代化资源监控',
    description: 'Install btop modern terminal CPU/Memory/Disk/Network dashboard (supports offline package).',
    descriptionZh: '一键安装高颜值终端监控面板 btop（支持包管理器安装或离线压缩包投递）。',
    category: 'diagnostics',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    platforms: ['linux'],
    supportsOfflineBundle: true,
    offlineHint: 'Optional: pick a local `btop-*.tbz` or binary file for air-gapped install.',
    offlineHintZh: '可选：无外网环境可选择本地 `btop` 离线包经 SFTP 推送安装。',
    params: [],
    steps: [
      {
        id: 'install-btop',
        title: 'Install btop monitor',
        titleZh: '安装 btop 监控工具',
        risk: 'warning',
        commandTemplate:
          'if [ -n "{{offline_remote_path}}" ] && [ -f "{{offline_remote_path}}" ]; then {{sudo}}cp "{{offline_remote_path}}" /usr/local/bin/btop && {{sudo}}chmod +x /usr/local/bin/btop; ' +
          'elif command -v apt-get >/dev/null 2>&1; then {{sudo}}apt-get update && {{sudo}}apt-get install -y btop; ' +
          'elif command -v dnf >/dev/null 2>&1; then {{sudo}}dnf install -y btop; ' +
          'elif command -v apk >/dev/null 2>&1; then {{sudo}}apk add --no-cache btop; ' +
          'else echo "Package btop not found in repo, please use offline bundle or install EPEL" && exit 1; fi',
      },
    ],
    verifyCommand: 'btop --version',
    tags: ['btop', 'monitor', 'tui'],
  },
  {
    id: 'recipe-nginx-docker',
    name: 'Nginx Reverse Proxy (Docker)',
    nameZh: 'Nginx 反向代理（Docker 版）',
    description: 'Launch an isolated Nginx container with persistent conf/html volumes.',
    descriptionZh: '通过 Docker 快速拉起持久化配置目录的 Nginx 服务，支持自定义端口。',
    category: 'middleware',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    platforms: ['linux'],
    params: [
      { key: 'container_name', label: 'Container Name', labelZh: '容器名称', type: 'text', defaultValue: 'ait-nginx' },
      { key: 'http_port', label: 'Host HTTP Port', labelZh: '宿主机 HTTP 端口', type: 'number', defaultValue: '8080' },
      { key: 'data_dir', label: 'Data Directory', labelZh: '挂载目录', type: 'text', defaultValue: '/opt/ait-nginx' },
    ],
    steps: [
      {
        id: 'prep-dir',
        title: 'Prepare Nginx mount directory',
        titleZh: '创建持久化数据目录',
        risk: 'warning',
        commandTemplate: '{{sudo}}mkdir -p {{data_dir}}/html {{data_dir}}/conf.d',
      },
      {
        id: 'run-nginx',
        title: 'Start Nginx Docker container',
        titleZh: '启动 Nginx 容器',
        risk: 'warning',
        commandTemplate:
          '{{sudo}}docker rm -f {{container_name}} 2>/dev/null || true; ' +
          '{{sudo}}docker run -d --name {{container_name}} --restart unless-stopped -p {{http_port}}:80 -v {{data_dir}}/html:/usr/share/nginx/html nginx:alpine',
      },
    ],
    verifyCommand: '{{sudo}}docker ps --filter name={{container_name}} && curl -I -s http://127.0.0.1:{{http_port}} | head -n 3',
    uninstallCommand: '{{sudo}}docker rm -f {{container_name}}',
    tags: ['nginx', 'docker', 'web'],
  },
  {
    id: 'recipe-redis-docker',
    name: 'Redis 7 Cache (Docker)',
    nameZh: 'Redis 7 缓存服务（Docker 版）',
    description: 'Deploy Redis 7 Alpine with password authentication and AOF persistence.',
    descriptionZh: '一键部署开启密码认证与 AOF 持久化的 Redis 7 容器实例。',
    category: 'middleware',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    platforms: ['linux'],
    params: [
      { key: 'container_name', label: 'Container Name', labelZh: '容器名称', type: 'text', defaultValue: 'ait-redis' },
      { key: 'port', label: 'Host Port', labelZh: '监听端口', type: 'number', defaultValue: '6379' },
      { key: 'password', label: 'Redis Password', labelZh: '访问密码', type: 'password', defaultValue: 'ChangeMeRedis#2026' },
    ],
    steps: [
      {
        id: 'run-redis',
        title: 'Run Redis 7 container with AOF persistence',
        titleZh: '拉起 Redis 7 容器（开启 AOF 与密码）',
        risk: 'warning',
        commandTemplate:
          '{{sudo}}docker rm -f {{container_name}} 2>/dev/null || true; ' +
          '{{sudo}}docker run -d --name {{container_name}} --restart unless-stopped -p {{port}}:6379 redis:7-alpine redis-server --appendonly yes --requirepass "{{password}}"',
      },
    ],
    verifyCommand: '{{sudo}}docker exec {{container_name}} redis-cli -a "{{password}}" ping',
    uninstallCommand: '{{sudo}}docker rm -f {{container_name}}',
    tags: ['redis', 'cache', 'docker'],
  },
  {
    id: 'recipe-uptime-kuma',
    name: 'Uptime Kuma Status Monitor (Docker)',
    nameZh: 'Uptime Kuma 服务拨测监控面板',
    description: 'Self-hosted modern uptime & HTTP/TCP/SSL monitoring panel in one click.',
    descriptionZh: '一键部署高颜值轻量级 HTTP/TCP/SSL 拨测与告警面板 Uptime Kuma。',
    category: 'monitoring',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    platforms: ['linux'],
    params: [
      { key: 'port', label: 'Web UI Port', labelZh: 'Web 面板端口', type: 'number', defaultValue: '3001' },
    ],
    steps: [
      {
        id: 'run-kuma',
        title: 'Launch Uptime Kuma container',
        titleZh: '启动 Uptime Kuma 容器',
        risk: 'warning',
        commandTemplate:
          '{{sudo}}docker volume create uptime-kuma && ' +
          '{{sudo}}docker run -d --restart=always -p {{port}}:3001 -v uptime-kuma:/app/data --name uptime-kuma louislam/uptime-kuma:1',
      },
    ],
    verifyCommand: '{{sudo}}docker ps --filter name=uptime-kuma',
    uninstallCommand: '{{sudo}}docker rm -f uptime-kuma',
    tags: ['uptime-kuma', 'monitoring', 'docker'],
  },
  {
    id: 'recipe-fail2ban-ntp',
    name: 'Fail2ban SSH Protection & Timezone Sync',
    nameZh: 'Fail2ban SSH 防暴破 + 时区 NTP 同步',
    description: 'Configure Fail2ban to automatically ban brute-force SSH IPs and sync system timezone/NTP.',
    descriptionZh: '为新主机一键开启 Fail2ban SSH 防暴力破解保护并统一校准时区与时间同步。',
    category: 'network_security',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    platforms: ['linux'],
    params: [
      { key: 'timezone', label: 'Timezone', labelZh: '目标时区', type: 'text', defaultValue: 'Asia/Shanghai' },
      { key: 'maxretry', label: 'SSH Max Retries', labelZh: 'SSH 最大失败次数', type: 'number', defaultValue: '5' },
    ],
    steps: [
      {
        id: 'tz-sync',
        title: 'Set system timezone & enable NTP',
        titleZh: '配置系统时区并开启 NTP 时间同步',
        risk: 'warning',
        commandTemplate: '{{sudo}}timedatectl set-timezone {{timezone}} && {{sudo}}timedatectl set-ntp true || true',
      },
      {
        id: 'install-f2b',
        title: 'Install and enable Fail2ban SSH jail',
        titleZh: '安装并启用 Fail2ban SSH 防护策略',
        risk: 'warning',
        commandTemplate:
          'if command -v apt-get >/dev/null 2>&1; then {{sudo}}apt-get update && {{sudo}}apt-get install -y fail2ban; ' +
          'elif command -v dnf >/dev/null 2>&1; then {{sudo}}dnf install -y fail2ban; ' +
          'elif command -v yum >/dev/null 2>&1; then {{sudo}}yum install -y epel-release && {{sudo}}yum install -y fail2ban; fi; ' +
          '{{sudo}}tee /etc/fail2ban/jail.d/sshd-aiterminal.local >/dev/null <<EOF\n[sshd]\nenabled = true\nmaxretry = {{maxretry}}\nbantime = 3600\nEOF\n{{sudo}}systemctl enable --now fail2ban',
      },
    ],
    verifyCommand: 'timedatectl | head -n 5 && {{sudo}}fail2ban-client status sshd',
    tags: ['fail2ban', 'security', 'ntp', 'ssh'],
  },
];

export const BUILTIN_HUB_KB_PACKS: HubKbPack[] = [
  {
    id: 'hub-kb-switch-cli',
    name: 'Multi-Vendor Switch CLI Cheat Sheet',
    nameZh: '主流交换机 CLI 对照速查（Cisco / 华为 / H3C / 锐捷）',
    description: 'Side-by-side reference of configuration, VLAN, routing, optical power, and save commands across 4 vendors.',
    descriptionZh: '汇集 Cisco IOS、华为 VRP、H3C Comware 与锐捷 RGOS 高频排查与配置对照命令，供 AI 随时检索。',
    category: 'Network',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    filename: 'hub_switch_cli_cheatsheet.md',
    tags: ['cisco', 'huawei', 'h3c', 'ruijie'],
    content: `# Multi-Vendor Network Switch CLI Quick Reference

| Task | Cisco IOS / Ruijie RGOS | Huawei VRP | H3C Comware v7 |
| :--- | :--- | :--- | :--- |
| Enter config view | \`configure terminal\` | \`system-view\` | \`system-view\` |
| Save running config | \`write memory\` | \`save\` | \`save force\` |
| Show running config | \`show running-config\` | \`display current-configuration\` | \`display current-configuration\` |
| Interface brief | \`show ip interface brief\` | \`display ip interface brief\` | \`display interface brief\` |
| Disable paging | \`terminal length 0\` | \`screen-length 0 temporary\` | \`screen-length disable\` |
| VLAN table | \`show vlan brief\` | \`display vlan\` | \`display vlan brief\` |
| MAC table | \`show mac address-table\` | \`display mac-address\` | \`display mac-address\` |
| Routing table | \`show ip route\` | \`display ip routing-table\` | \`display ip routing-table\` |
| Optical power | \`show interfaces transceiver\` | \`display transceiver diagnosis interface\` | \`display transceiver diagnosis interface\` |
| View syslog | \`show logging\` | \`display logbuffer\` | \`display logbuffer reverse\` |
`,
  },
  {
    id: 'hub-kb-linux-perf',
    name: 'Linux Performance & OOM Triage Playbook',
    nameZh: 'Linux 性能瓶颈与 OOM 排查红宝书',
    description: 'Structured 60-second Linux triage checklist covering CPU, memory, OOM killer, disk I/O, and network drops.',
    descriptionZh: '覆盖 60 秒定位法、CPU 软中断、OOM Killer 日志检索、磁盘 I/O Wait 与网络丢包的标准排障手册。',
    category: 'Linux Ops',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    filename: 'hub_linux_perf_playbook.md',
    tags: ['linux', 'performance', 'oom'],
    content: `# Linux 60-Second Performance & OOM Triage Playbook

## 1. Quick Overview
- \`uptime\` — Check 1/5/15 min load averages vs CPU core count (\`nproc\`).
- \`dmesg -T | grep -iE "oom|killed process|out of memory" | tail -n 20\` — Confirm kernel OOM kills.
- \`vmstat 1 5\` — Watch \`r\` (run queue), \`si/so\` (swap thrashing), \`wa\` (IO wait).

## 2. CPU & Memory Culprits
- Top CPU: \`ps aux --sort=-%cpu | head -n 15\`
- Top RAM: \`ps aux --sort=-%mem | head -n 15\`
- Slab/Cache breakdown: \`free -h && cat /proc/meminfo | head -n 15\`

## 3. Disk & Inode Pressure
- \`df -h\` and \`df -i\` (inodes exhaustion causes "No space left on device" even when GBs remain!)
- Find deleted-but-open huge files holding disk space: \`lsof +L1 | head -n 20\`

## 4. Network & Sockets
- Listening ports: \`ss -tulnp\`
- TCP state summary: \`ss -s\`
- Interface drops/errors: \`ip -s link\`
`,
  },
  {
    id: 'hub-kb-k8s-errors',
    name: 'Kubernetes Common Failure States Field Guide',
    nameZh: 'Kubernetes 常见 Pod 异常状态速查手册',
    description: 'Root causes and verification steps for CrashLoopBackOff, OOMKilled (137), Pending, Evicted, and ImagePullBackOff.',
    descriptionZh: '速查 CrashLoopBackOff、退出码 137/143、Pending 调度失败、Evicted 驱逐与镜像拉取报错。',
    category: 'Containers',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    filename: 'hub_k8s_failure_guide.md',
    tags: ['kubernetes', 'k8s', 'pods'],
    content: `# Kubernetes Pod Failure Field Guide

## Exit Codes
- **Exit 137 (SIGKILL)**: Almost always cgroup **OOMKilled** (check \`kubectl describe pod\` -> \`Last State: Terminated, Reason: OOMKilled\`) or node memory pressure.
- **Exit 143 (SIGTERM)**: Graceful termination signal (livenessProbe failure or rolling update).
- **Exit 127**: Command/entrypoint binary not found in container image.

## Pod States
- **Pending**: Check \`kubectl describe pod\` Events for \`Insufficient cpu/memory\`, node taint/toleration mismatch, or unbound PVC.
- **ImagePullBackOff**: Verify image tag, private registry \`imagePullSecrets\`, or node DNS/proxy connectivity.
- **Evicted**: Typically node ephemeral-storage/disk pressure (>85% threshold). Inspect \`kubectl describe node\`.
`,
  },
  {
    id: 'hub-kb-tcpdump',
    name: 'TCP/TLS & tcpdump Packet Forensics Guide',
    nameZh: 'TCP / TLS 抓包与网络排障速查清单',
    description: 'Practical tcpdump filters for SYN retransmits, RST resets, DNS failures, and TLS handshake diagnosis.',
    descriptionZh: '精选 tcpdump 抓包过滤表达式，快速定位 SYN 重传、RST 复位、DNS 超时与 TLS 握手失败。',
    category: 'Network',
    trust: 'official',
    author: 'AITerminal Team',
    version: '1.0.0',
    filename: 'hub_tcpdump_forensics.md',
    tags: ['tcpdump', 'network', 'tls'],
    content: `# TCP / TLS & tcpdump Forensics Cheat Sheet

- Capture specific host & port to pcap: \`tcpdump -i any -nn host 10.0.0.10 and port 443 -w /tmp/capture.pcap\`
- Inspect TCP SYN & RST flags only: \`tcpdump -i any -nn 'tcp[tcpflags] & (tcp-syn|tcp-rst) != 0'\`
- Inspect DNS lookups: \`tcpdump -i any -nn port 53\`
- Verify TLS certificate chain & SNI: \`openssl s_client -connect example.com:443 -servername example.com -showcerts </dev/null\`
- Trace path & packet loss live: \`mtr -rwzc 20 target-host\`
`,
  },
];
