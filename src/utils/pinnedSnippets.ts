import { Snippet } from '../types';
import { reportNonFatalError } from './errorHandling';

export const STORAGE_KEY_CUSTOM_SNIPPETS = 'aiterminal_snippets';
export const STORAGE_KEY_PINNED_SNIPPET_IDS = 'aiterminal_pinned_snippet_ids';
export const STORAGE_KEY_PINNED_BAR_COLLAPSED = 'aiterminal_pinned_bar_collapsed';
export const STORAGE_KEY_PINNED_BAR_ROWS = 'aiterminal_pinned_bar_rows';
export const STORAGE_KEY_SNIPPET_TITLE_OVERRIDES = 'aiterminal_snippet_title_overrides';
export const PINNED_SNIPPETS_UPDATED_EVENT = 'aiterminal_pinned_snippets_updated';
export const OPEN_SNIPPETS_MODAL_EVENT = 'aiterminal_open_snippets_modal';

export const MIN_PINNED_BAR_ROWS = 1;
export const MAX_PINNED_BAR_ROWS = 6;
export const PINNED_BAR_ROW_OPTIONS = [1, 2, 3, 4, 5, 6] as const;

export const DEFAULT_SNIPPETS: Snippet[] = [
  {
    id: 'sys-cpu-top',
    title: 'CPU 占用 Top 10 进程',
    category: '系统监控',
    command: 'ps aux --sort=-%cpu | head -n 11',
    description: '按 CPU 占用降序排列显示最消耗 CPU 的进程及 PID',
  },
  {
    id: 'sys-mem-top',
    title: '内存占用 Top 10 进程',
    category: '系统监控',
    command: 'ps aux --sort=-%mem | head -n 11',
    description: '按物理内存占用降序排列查看高内存消耗进程',
  },
  {
    id: 'sys-mem-free',
    title: '内存与缓存空间分布',
    category: '系统监控',
    command: 'free -h',
    description: '以易读的单位展示物理内存与 Swap 分区空闲率',
  },
  {
    id: 'disk-df',
    title: '磁盘分区剩余空间',
    category: '磁盘文件',
    command: 'df -h',
    description: '查看所有挂载磁盘卷的容量与百分比使用率',
  },
  {
    id: 'disk-large-files',
    title: '扫描当前目录 >100MB 大文件',
    category: '磁盘文件',
    command: 'find . -type f -size +100M -exec ls -lh {} + 2>/dev/null',
    description: '排查当前目录及其子目录下占用超过 100M 的文件',
  },
  {
    id: 'disk-dir-size',
    title: '当前目录文件夹大小排行',
    category: '磁盘文件',
    command: 'du -sh * 2>/dev/null | sort -hr | head -n 10',
    description: '查看当前目录下各个子文件夹占用的空间大小',
  },
  {
    id: 'net-ports',
    title: '监听中的端口与进程',
    category: '网络排查',
    command: 'ss -tulpn',
    description: '查看当前服务器正在监听的所有 TCP/UDP 端口及对应进程',
  },
  {
    id: 'net-tcp-states',
    title: 'TCP 网络连接状态统计',
    category: '网络排查',
    command: "netstat -ant 2>/dev/null | awk '{print $6}' | sort | uniq -c | sort -n",
    description: '汇总 ESTABLISHED, TIME_WAIT, LISTEN 等连接分布',
  },
  {
    id: 'docker-ps',
    title: 'Docker 容器状态一览',
    category: '容器服务',
    command: 'docker ps -a',
    description: '列出所有已创建的 Docker 容器及其退出状态',
  },
  {
    id: 'docker-stats',
    title: 'Docker 容器实时资源统计',
    category: '容器服务',
    command: 'docker stats --no-stream',
    description: '获取当前所有运行中容器的 CPU、内存、网络 IO 快照',
  },
  {
    id: 'service-failed',
    title: '查看启动失败的系统服务',
    category: '系统管理',
    command: 'systemctl --failed',
    description: '列出 systemd 中处于 failed 状态的后台服务',
  },
  {
    id: 'service-error-log',
    title: '内核与系统错误日志跟踪',
    category: '系统管理',
    command: 'journalctl -p 3 -xb',
    description: '查看本次开机启动周期内所有 Error 级别以上的系统日志',
  },
  {
    id: 'sec-failed-login',
    title: 'SSH 失败登录 IP 统计排行',
    category: '安全审计',
    command: "grep 'Failed password' /var/log/auth.log 2>/dev/null | awk '{print $(NF-3)}' | sort | uniq -c | sort -nr | head -n 10",
    description: '排查暴力破解攻击源 IP 频次及近期恶意尝试',
  },
  {
    id: 'sec-logged-users',
    title: '当前在线登录用户会话',
    category: '安全审计',
    command: 'w',
    description: '查看当前登录系统的所有用户、来源 IP 与执行命令',
  },
];

export const SNIPPET_I18N: Record<string, { title: { en: string; zh: string }; desc: { en: string; zh: string } }> = {
  'sys-cpu-top': {
    title: { zh: 'CPU 占用 Top 10 进程', en: 'Top 10 CPU Consuming Processes' },
    desc: { zh: '按 CPU 占用降序排列显示最消耗 CPU 的进程及 PID', en: 'Sort processes by CPU usage descending' },
  },
  'sys-mem-top': {
    title: { zh: '内存占用 Top 10 进程', en: 'Top 10 Memory Consuming Processes' },
    desc: { zh: '按物理内存占用降序排列查看高内存消耗进程', en: 'Sort processes by memory usage descending' },
  },
  'sys-mem-free': {
    title: { zh: '内存与缓存空间分布', en: 'Memory & Swap Distribution' },
    desc: { zh: '以易读的单位展示物理内存与 Swap 分区空闲率', en: 'Display RAM and Swap usage in human-readable units' },
  },
  'disk-df': {
    title: { zh: '磁盘分区剩余空间', en: 'Disk Partition Usage' },
    desc: { zh: '查看所有挂载磁盘卷的容量与百分比使用率', en: 'Display all mounted filesystems and free space' },
  },
  'disk-large-files': {
    title: { zh: '扫描当前目录 >100MB 大文件', en: 'Find Files >100MB in Current Dir' },
    desc: { zh: '排查当前目录及其子目录下占用超过 100M 的文件', en: 'Search files larger than 100MB in current tree' },
  },
  'disk-dir-size': {
    title: { zh: '当前目录文件夹大小排行', en: 'Directory Size Ranking' },
    desc: { zh: '查看当前目录下各个子文件夹占用的空间大小', en: 'Top 10 largest subdirectories in current path' },
  },
  'net-ports': {
    title: { zh: '监听中的端口与进程', en: 'Listening Ports & Processes' },
    desc: { zh: '查看当前服务器正在监听的所有 TCP/UDP 端口及对应进程', en: 'List all listening TCP/UDP ports and sockets' },
  },
  'net-tcp-states': {
    title: { zh: 'TCP 网络连接状态统计', en: 'TCP Connection States Summary' },
    desc: { zh: '汇总 ESTABLISHED, TIME_WAIT, LISTEN 等连接分布', en: 'Count network connections grouped by state' },
  },
  'docker-ps': {
    title: { zh: 'Docker 容器状态一览', en: 'Docker Containers Status' },
    desc: { zh: '列出所有已创建的 Docker 容器及其退出状态', en: 'List all Docker containers including stopped ones' },
  },
  'docker-stats': {
    title: { zh: 'Docker 容器实时资源统计', en: 'Docker Container Resource Stats' },
    desc: { zh: '获取当前所有运行中容器的 CPU、内存、网络 IO 快照', en: 'One-off snapshot of CPU and memory usage of containers' },
  },
  'service-failed': {
    title: { zh: '查看启动失败的系统服务', en: 'Failed Systemd Services' },
    desc: { zh: '列出 systemd 中处于 failed 状态的后台服务', en: 'Show all units in failed state' },
  },
  'service-error-log': {
    title: { zh: '内核与系统错误日志跟踪', en: 'Kernel & System Error Logs' },
    desc: { zh: '查看本次开机启动周期内所有 Error 级别以上的系统日志', en: 'Inspect system journal for error-level logs since boot' },
  },
  'sec-failed-login': {
    title: { zh: 'SSH 失败登录 IP 统计排行', en: 'Failed SSH Login IP Ranking' },
    desc: { zh: '排查暴力破解攻击源 IP 频次及近期恶意尝试', en: 'Top brute-force attacking IPs from auth logs' },
  },
  'sec-logged-users': {
    title: { zh: '当前在线登录用户会话', en: 'Active Logged-in User Sessions' },
    desc: { zh: '查看当前登录系统的所有用户、来源 IP 与执行命令', en: 'Display users currently on the machine and their processes' },
  },
};

export function getSnippetTitleOverrides(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SNIPPET_TITLE_OVERRIDES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim().length > 0) {
          cleaned[k] = v.trim();
        }
      }
      return cleaned;
    }
  } catch (nonFatalErr) {
    reportNonFatalError('pinnedSnippets', nonFatalErr);
  }
  return {};
}

export function renameSnippet(id: string, nextTitle: string): void {
  const trimmed = nextTitle.trim();
  const overrides = getSnippetTitleOverrides();

  if (id.startsWith('custom-')) {
    if (trimmed) {
      try {
        const saved = localStorage.getItem(STORAGE_KEY_CUSTOM_SNIPPETS);
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed)) {
            const updated = parsed.map((s: Snippet) =>
              s && s.id === id ? { ...s, title: trimmed } : s
            );
            localStorage.setItem(STORAGE_KEY_CUSTOM_SNIPPETS, JSON.stringify(updated));
          }
        }
      } catch (nonFatalErr) {
        reportNonFatalError('pinnedSnippets', nonFatalErr);
      }
      delete overrides[id];
    }
  } else {
    if (trimmed) {
      overrides[id] = trimmed;
    } else {
      delete overrides[id];
    }
  }

  try {
    localStorage.setItem(STORAGE_KEY_SNIPPET_TITLE_OVERRIDES, JSON.stringify(overrides));
  } catch (nonFatalErr) {
    reportNonFatalError('pinnedSnippets', nonFatalErr);
  }
  notifyPinnedSnippetsUpdated();
}

export function localizeSnippet(snippet: Snippet, lang: string): Snippet {
  const overrides = getSnippetTitleOverrides();
  const customTitle = overrides[snippet.id];
  const meta = SNIPPET_I18N[snippet.id];
  if (!meta) {
    return customTitle ? { ...snippet, title: customTitle } : snippet;
  }
  const isEn = lang.startsWith('en');
  return {
    ...snippet,
    title: customTitle || (isEn ? meta.title.en : meta.title.zh),
    description: isEn ? meta.desc.en : meta.desc.zh,
  };
}

export function getAllSnippets(): Snippet[] {
  try {
    const saved = localStorage.getItem(STORAGE_KEY_CUSTOM_SNIPPETS);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        return [...DEFAULT_SNIPPETS, ...parsed];
      }
    }
  } catch (nonFatalErr) {
    reportNonFatalError('pinnedSnippets', nonFatalErr);
  }
  return [...DEFAULT_SNIPPETS];
}

export function getPinnedSnippetIds(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PINNED_SNIPPET_IDS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    }
  } catch (nonFatalErr) {
    reportNonFatalError('pinnedSnippets', nonFatalErr);
  }
  return [];
}

function notifyPinnedSnippetsUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PINNED_SNIPPETS_UPDATED_EVENT));
  }
}

export function setPinnedSnippetIds(ids: string[]): string[] {
  const deduped = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0)));
  try {
    localStorage.setItem(STORAGE_KEY_PINNED_SNIPPET_IDS, JSON.stringify(deduped));
  } catch (nonFatalErr) {
    reportNonFatalError('pinnedSnippets', nonFatalErr);
  }
  notifyPinnedSnippetsUpdated();
  return deduped;
}

export function togglePinnedSnippet(id: string): { pinnedIds: string[]; isNowPinned: boolean } {
  const current = getPinnedSnippetIds();
  const exists = current.includes(id);
  const next = exists ? current.filter((x) => x !== id) : [...current, id];
  if (!exists) {
    // Auto-expand the pinned bar when user pins a new snippet so feedback is immediate
    try {
      localStorage.setItem(STORAGE_KEY_PINNED_BAR_COLLAPSED, 'false');
    } catch (err) {
      console.debug('[PinnedSnippets] Failed to persist expanded bar state:', err);
    }
  }
  const saved = setPinnedSnippetIds(next);
  return { pinnedIds: saved, isNowPinned: !exists };
}

export function unpinSnippet(id: string): string[] {
  const current = getPinnedSnippetIds();
  if (!current.includes(id)) return current;
  return setPinnedSnippetIds(current.filter((x) => x !== id));
}

export function getPinnedSnippets(): Snippet[] {
  const pinnedIds = getPinnedSnippetIds();
  if (pinnedIds.length === 0) return [];
  const all = getAllSnippets();
  const map = new Map<string, Snippet>(all.map((s) => [s.id, s]));
  const resolved: Snippet[] = [];
  for (const id of pinnedIds) {
    const item = map.get(id);
    if (item) {
      resolved.push(item);
    }
  }
  return resolved;
}

export function isPinnedBarCollapsed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY_PINNED_BAR_COLLAPSED) === 'true';
  } catch {
    return false;
  }
}

export function setPinnedBarCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY_PINNED_BAR_COLLAPSED, collapsed ? 'true' : 'false');
  } catch (nonFatalErr) {
    reportNonFatalError('pinnedSnippets', nonFatalErr);
  }
  notifyPinnedSnippetsUpdated();
}

export function clampPinnedBarRows(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return MIN_PINNED_BAR_ROWS;
  return Math.min(MAX_PINNED_BAR_ROWS, Math.max(MIN_PINNED_BAR_ROWS, Math.round(num)));
}

export function getPinnedBarRows(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PINNED_BAR_ROWS);
    if (raw === null || raw === '') return MIN_PINNED_BAR_ROWS;
    return clampPinnedBarRows(raw);
  } catch {
    return MIN_PINNED_BAR_ROWS;
  }
}

export function setPinnedBarRows(rows: number): number {
  const clamped = clampPinnedBarRows(rows);
  try {
    localStorage.setItem(STORAGE_KEY_PINNED_BAR_ROWS, String(clamped));
  } catch (nonFatalErr) {
    reportNonFatalError('pinnedSnippets', nonFatalErr);
  }
  notifyPinnedSnippetsUpdated();
  return clamped;
}
