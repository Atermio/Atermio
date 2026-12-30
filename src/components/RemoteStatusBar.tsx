import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Session } from '../types';
import { invoke } from '@tauri-apps/api/core';
import { useI18n } from '../utils/i18n';
import { buildJumpHostAuthPayload, buildSshProxyPayload } from '../utils/sshProxy';
import { useTheme } from '../utils/theme';
import {
  Cpu,
  Activity,
  HardDrive,
  Clock,
  RefreshCw,
  ArrowUp,
  ArrowDown,
  Copy,
  Check,
  Network,
  Star,
} from 'lucide-react';

interface RemoteStatusBarProps {
  session: Session;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onHostnameDetected?: (hostname: string) => void;
  onSessionDisconnected?: (reason: string) => void;
  reconnectTrigger?: number;
  runtimeUser?: string;
  runtimePassword?: string;
}

interface DiskMountInfo {
  filesystem: string;
  mount_point: string;
  used_gb: number;
  total_gb: number;
  percent: number;
}

interface NetworkInterfaceMetric {
  ip: string;
  interface_name: string;
  upload_speed: string;
  download_speed: string;
}

interface SystemMetrics {
  os_name: string;
  os_kernel?: string;
  hostname?: string;
  cpu_usage: number;
  cpu_cores: number;
  memory_used_mb: number;
  memory_total_mb: number;
  memory_percent: number;
  disk_used_gb: number;
  disk_total_gb: number;
  disk_percent: number;
  disks?: DiskMountInfo[];
  uptime: string;
  ip: string;
  ips?: string[];
  net_interfaces?: NetworkInterfaceMetric[];
  net_upload_speed: string;
  net_download_speed: string;
}

const PRIMARY_IP_STORAGE_KEY = 'atermio_telemetry_primary_ips';

function getSessionIpPrefKey(session: Session): string {
  if (session.type === 'local') return 'local';
  return session.savedId || session.host || session.id;
}

function readPreferredPrimaryIp(prefKey: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(PRIMARY_IP_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const val = parsed?.[prefKey];
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function writePreferredPrimaryIp(prefKey: string, ip: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const map: Record<string, string> = {};
    const raw = localStorage.getItem(PRIMARY_IP_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            map[k] = v.trim();
          }
        }
      }
    }
    map[prefKey] = ip;
    localStorage.setItem(PRIMARY_IP_STORAGE_KEY, JSON.stringify(map));
    import('../utils/preferencesSync')
      .then(({ schedulePreferencesMirrorSync }) => schedulePreferencesMirrorSync())
      .catch(() => {});
  } catch {
    // Ignore storage write errors in restricted environments
  }
}

function resolveMetricsIpList(metrics: SystemMetrics, sessionHost?: string): string[] {
  const out: string[] = [];
  const pushUnique = (raw?: string | null) => {
    const val = (raw || '').trim();
    if (val && !out.includes(val)) {
      out.push(val);
    }
  };
  pushUnique(metrics.ip);
  if (Array.isArray(metrics.ips)) {
    for (const item of metrics.ips) {
      pushUnique(item);
    }
  }
  if (out.length === 0) {
    pushUnique(sessionHost);
  }
  if (out.length === 0) {
    out.push('127.0.0.1');
  }
  return out;
}

// Render native branded OS icon based on detected OS
const getOsIcon = (osName: string) => {
  const lower = (osName || '').toLowerCase();
  if (lower.includes('ubuntu')) {
    // Ubuntu classic orange logo
    return (
      <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="10" fill="#E95420" />
        <circle cx="12" cy="5.2" r="1.5" fill="#fff" />
        <circle cx="6.1" cy="15.4" r="1.5" fill="#fff" />
        <circle cx="17.9" cy="15.4" r="1.5" fill="#fff" />
        <path d="M12 8.2 A 3.8 3.8 0 0 0 8.2 12" stroke="#fff" strokeWidth="1.2" strokeLinecap="round" />
        <path d="M14.7 13.6 A 3.8 3.8 0 0 0 10.3 15.3" stroke="#fff" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    );
  }
  if (lower.includes('debian')) {
    // Debian crimson swirl logo
    return (
      <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="10" fill="#A80030" />
        <path d="M11 6 C 15 6, 17 9, 16 13 C 15 17, 12 17, 10 16 C 9 14, 10 12, 12 12" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  if (lower.includes('centos') || lower.includes('red hat') || lower.includes('rhel') || lower.includes('rocky') || lower.includes('alma')) {
    // Red Hat / CentOS logo
    return (
      <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
        <rect width="20" height="20" x="2" y="2" rx="4" fill="#EE0000" />
        <path d="M6 14 C 8 13, 10 11, 12 11 C 14 11, 16 13, 18 14 C 17 17, 15 18, 12 18 C 9 18, 7 17, 6 14 Z" fill="#fff" />
        <circle cx="12" cy="8.8" r="2.2" fill="#fff" />
      </svg>
    );
  }
  if (lower.includes('alpine')) {
    // Alpine blue mountain logo
    return (
      <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
        <rect width="20" height="20" x="2" y="2" rx="4" fill="#0D597F" />
        <path d="M5 18 L12 7 L15 12 L17 9 L20 18 Z" fill="#fff" />
      </svg>
    );
  }
  if (lower.includes('arch')) {
    // Arch Linux blue arch logo
    return (
      <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
        <rect width="20" height="20" x="2" y="2" rx="4" fill="#1793D1" />
        <path d="M12 4 L5 18 L8 18 L10 14 L14 14 L16 18 L19 18 Z M12 9 L13.5 12.5 L10.5 12.5 Z" fill="#fff" />
      </svg>
    );
  }
  if (lower.includes('fedora')) {
    // Fedora blue logo
    return (
      <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="10" fill="#294172" />
        <path d="M8 12 C 8 9, 11 9, 12 9 L 16 9 M12 9 L12 17" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  if (lower.includes('windows')) {
    // Windows grid logo
    return (
      <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
        <path d="M3 5.5 L10.5 4.5 V11 H3 Z M11.5 4.3 L21 3 V11 H11.5 Z M3 12 H10.5 V18.5 L3 17.5 Z M11.5 12 H21 V20 L11.5 18.7 Z" fill="#00A4EF" />
      </svg>
    );
  }
  if (lower.includes('mac') || lower.includes('darwin') || lower.includes('apple')) {
    // Apple macOS logo
    return (
      <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
        <path d="M18.7 15.3 C 18 16.3 17.3 17.4 16 17.4 C 14.8 17.4 14.4 16.7 13 16.7 C 11.6 16.7 11.2 17.4 10 17.4 C 8.7 17.4 8 16.2 7.3 15.2 C 5.8 13.1 4.7 9.8 6.2 7.2 C 7 5.9 8.3 5.1 9.8 5.1 C 11 5.1 11.8 5.8 12.7 5.8 C 13.5 5.8 14.2 5.1 15.6 5.1 C 16.9 5.1 18 5.7 18.8 6.7 C 16.4 8.1 16.9 11.7 19.3 12.6 C 18.8 13.7 18.2 14.6 17.5 15.5 M14.8 4.7 C 15.3 4.1 15.7 3.2 15.6 2.3 C 14.8 2.3 13.8 2.9 13.3 3.5 C 12.8 4 12.4 5 12.5 5.9 C 13.4 6 14.3 5.3 14.8 4.7 Z" fill="#E2E8F0" />
      </svg>
    );
  }
  // Generic Linux Tux penguin icon
  return (
    <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none">
      <ellipse cx="12" cy="14" rx="6" ry="7" fill="#F8FAFC" stroke="#0F172A" strokeWidth="1.5" />
      <circle cx="12" cy="7" r="4.5" fill="#0F172A" />
      <circle cx="10.5" cy="6.5" r="0.8" fill="#F8FAFC" />
      <circle cx="13.5" cy="6.5" r="0.8" fill="#F8FAFC" />
      <polygon points="12,8 10.5,10 13.5,10" fill="#F59E0B" />
      <ellipse cx="9" cy="20" rx="2.5" ry="1.2" fill="#F59E0B" />
      <ellipse cx="15" cy="20" rx="2.5" ry="1.2" fill="#F59E0B" />
    </svg>
  );
};

// Generate MobaXterm-style smooth sparkline path and area fill
const generateSparklinePaths = (data: number[], width: number, height: number, padding = 2) => {
  if (data.length === 0) return { linePath: '', areaPath: '', lastX: 0, lastY: height / 2 };

  const innerWidth = width - padding * 2;
  const innerHeight = height - padding * 2;
  const maxIdx = Math.max(data.length - 1, 1);

  const points = data.map((val, idx) => {
    const clamped = Math.max(0, Math.min(100, val));
    const x = padding + (idx / maxIdx) * innerWidth;
    const y = padding + innerHeight - (clamped / 100) * innerHeight;
    return { x, y };
  });

  const linePath = points.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const lastPoint = points[points.length - 1];
  const firstPoint = points[0];
  const bottomY = height - padding;
  const areaPath = `${linePath} L ${lastPoint.x.toFixed(1)} ${bottomY.toFixed(1)} L ${firstPoint.x.toFixed(1)} ${bottomY.toFixed(1)} Z`;

  return { linePath, areaPath, lastX: lastPoint.x, lastY: lastPoint.y };
};

export const RemoteStatusBar: React.FC<RemoteStatusBarProps> = ({
  session,
  onUpdateSessionStatus,
  onHostnameDetected,
  onSessionDisconnected,
  reconnectTrigger = 0,
  runtimeUser,
  runtimePassword,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [cpuHistory, setCpuHistory] = useState<number[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [showOsTooltip, setShowOsTooltip] = useState<boolean>(false);
  const [showCpuTooltip, setShowCpuTooltip] = useState<boolean>(false);
  const [showDiskTooltip, setShowDiskTooltip] = useState<boolean>(false);
  const [showNetTooltip, setShowNetTooltip] = useState<boolean>(false);
  const [osPopupLeft, setOsPopupLeft] = useState<number>(12);
  const [cpuPopupLeft, setCpuPopupLeft] = useState<number>(120);
  const [diskPopupLeft, setDiskPopupLeft] = useState<number>(320);
  const [netPopupLeft, setNetPopupLeft] = useState<number>(480);
  const [preferredIp, setPreferredIp] = useState<string | null>(() =>
    readPreferredPrimaryIp(getSessionIpPrefKey(session))
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const outerBarRef = useRef<HTMLDivElement>(null);
  const osCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cpuCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const diskCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const netCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const computePopupLeft = (triggerEl: HTMLElement | null, popupWidth: number): number => {
    if (!triggerEl || !outerBarRef.current) return 12;
    const barRect = outerBarRef.current.getBoundingClientRect();
    const trigRect = triggerEl.getBoundingClientRect();
    const rawLeft = trigRect.left - barRect.left;
    const maxLeft = Math.max(12, barRect.width - popupWidth - 12);
    return Math.max(8, Math.min(rawLeft, maxLeft));
  };

  const openOsPopup = (e?: React.MouseEvent<HTMLElement>) => {
    if (osCloseTimerRef.current) clearTimeout(osCloseTimerRef.current);
    if (e?.currentTarget && e.currentTarget.dataset.trigger === 'os') {
      setOsPopupLeft(computePopupLeft(e.currentTarget, 320));
    }
    setShowOsTooltip(true);
  };
  const closeOsPopupDelayed = () => {
    if (osCloseTimerRef.current) clearTimeout(osCloseTimerRef.current);
    osCloseTimerRef.current = setTimeout(() => setShowOsTooltip(false), 220);
  };

  const openCpuPopup = (e?: React.MouseEvent<HTMLElement>) => {
    if (cpuCloseTimerRef.current) clearTimeout(cpuCloseTimerRef.current);
    if (e?.currentTarget && e.currentTarget.dataset.trigger === 'cpu') {
      setCpuPopupLeft(computePopupLeft(e.currentTarget, 260));
    }
    setShowCpuTooltip(true);
  };
  const closeCpuPopupDelayed = () => {
    if (cpuCloseTimerRef.current) clearTimeout(cpuCloseTimerRef.current);
    cpuCloseTimerRef.current = setTimeout(() => setShowCpuTooltip(false), 220);
  };

  const openDiskPopup = (e?: React.MouseEvent<HTMLElement>) => {
    if (diskCloseTimerRef.current) clearTimeout(diskCloseTimerRef.current);
    if (e?.currentTarget && e.currentTarget.dataset.trigger === 'disk') {
      setDiskPopupLeft(computePopupLeft(e.currentTarget, 350));
    }
    setShowDiskTooltip(true);
  };
  const closeDiskPopupDelayed = () => {
    if (diskCloseTimerRef.current) clearTimeout(diskCloseTimerRef.current);
    diskCloseTimerRef.current = setTimeout(() => setShowDiskTooltip(false), 220);
  };

  const openNetPopup = (e?: React.MouseEvent<HTMLElement>) => {
    if (netCloseTimerRef.current) clearTimeout(netCloseTimerRef.current);
    if (e?.currentTarget && e.currentTarget.dataset.trigger === 'net') {
      setNetPopupLeft(computePopupLeft(e.currentTarget, 350));
    }
    setShowNetTooltip(true);
  };
  const closeNetPopupDelayed = () => {
    if (netCloseTimerRef.current) clearTimeout(netCloseTimerRef.current);
    netCloseTimerRef.current = setTimeout(() => setShowNetTooltip(false), 220);
  };

  const handleSelectPrimaryIp = (ip: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const prefKey = getSessionIpPrefKey(session);
    setPreferredIp(ip);
    writePreferredPrimaryIp(prefKey, ip);
  };

  const handleCopyText = (key: string, text: string, e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };
  const isFetchingRef = useRef<boolean>(false);
  const sessionRef = useRef<Session>(session);
  const runtimeUserRef = useRef<string | undefined>(runtimeUser);
  const runtimePasswordRef = useRef<string | undefined>(runtimePassword);
  const onUpdateStatusRef = useRef(onUpdateSessionStatus);
  const onHostnameRef = useRef(onHostnameDetected);
  const onDisconnectedRef = useRef(onSessionDisconnected);
  const hadConnectedOnceRef = useRef<boolean>(false);
  const [metricsDisabledFor2fa, setMetricsDisabledFor2fa] = useState<boolean>(Boolean(session.totpEntryId));

  useEffect(() => {
    sessionRef.current = session;
    runtimeUserRef.current = runtimeUser;
    runtimePasswordRef.current = runtimePassword;
    onUpdateStatusRef.current = onUpdateSessionStatus;
    onHostnameRef.current = onHostnameDetected;
    onDisconnectedRef.current = onSessionDisconnected;
  }, [session, runtimeUser, runtimePassword, onUpdateSessionStatus, onHostnameDetected, onSessionDisconnected]);

  const sessionIpPrefKey = getSessionIpPrefKey(session);

  // Reset metrics, sparkline history, and preferred primary IP on session switch
  useEffect(() => {
    setMetrics(null);
    setCpuHistory([]);
    setFetchError(null);
    setShowNetTooltip(false);
    setPreferredIp(readPreferredPrimaryIp(sessionIpPrefKey));
    hadConnectedOnceRef.current = false;
    setMetricsDisabledFor2fa(Boolean(session.totpEntryId));
  }, [session.id, sessionIpPrefKey, session.connectNonce, session.totpEntryId]);

  const fetchMetrics = useCallback(async () => {
    const curSession = sessionRef.current;
    // Query system metrics only for local or SSH sessions
    if (curSession.type !== 'ssh' && curSession.type !== 'local') {
      return;
    }

    const effectiveUser = runtimeUserRef.current || curSession.user;
    const effectivePass = (curSession.password || '').trim() || (curSession.connectionStatus === 'connected' ? (runtimePasswordRef.current || '') : '');

    // Defer secondary SSH metrics probing until the primary SSH terminal is connected so
    // first-time TOFU host-key writes and sshd MaxStartups never collide with initial login.
    if (curSession.type === 'ssh' && curSession.connectionStatus !== 'connected') {
      return;
    }

    // Never open a secondary SSH metrics channel on ephemeral JumpServer tokens (`JMS-...`)
    if (curSession.type === 'ssh' && Boolean(effectiveUser?.trim().toUpperCase().startsWith('JMS-'))) {
      return;
    }

    // If remote SSH lacks credentials, wait until interactive login completes before probing
    if (curSession.type === 'ssh' && (!effectiveUser || (curSession.authType !== 'key' && !effectivePass))) {
      return;
    }

    if (isFetchingRef.current) {
      return;
    }
    isFetchingRef.current = true;
    setLoading(true);

    try {
      const remoteSession = curSession.type === 'ssh' ? {
        id: curSession.id,
        name: curSession.name,
        session_type: curSession.type,
        host: curSession.host || null,
        port: curSession.port || null,
        user: effectiveUser || null,
        password: effectivePass || null,
        key_path: curSession.keyPath || null,
        jump_host: curSession.jumpHost || null,
        ...buildJumpHostAuthPayload(curSession),
        proxy_command: curSession.proxyCommand || null,
        ...buildSshProxyPayload(curSession),
        serial_port: null,
        baud_rate: null,
        data_bits: null,
        stop_bits: null,
        parity: null,
        ssh_algorithms: curSession.sshAlgorithms || 'legacy',
        totp_entry_id: curSession.totpEntryId || null,
        x11_forwarding: Boolean(curSession.x11Forwarding),
        x11_display: curSession.x11Display || null,
      } : null;

      const res = await invoke<SystemMetrics>('get_session_system_metrics', {
        session: remoteSession,
      });
      setMetrics(res);
      if (res.hostname) {
        onHostnameRef.current?.(res.hostname);
      }
      setCpuHistory((prev) => {
        if (prev.length === 0) {
          return Array(16).fill(res.cpu_usage);
        }
        const next = [...prev, res.cpu_usage];
        return next.slice(-24); // Keep last 24 sample points (~48s)
      });
      setFetchError(null);
      if (curSession.type === 'local' || ((res.uptime !== '连接中' && res.uptime !== 'Connecting') && res.cpu_cores > 0 && !res.os_name.includes('就绪') && !res.os_name.includes('Ready'))) {
        hadConnectedOnceRef.current = true;
      }
    } catch (err) {
      const errStr = String(err);
      if (errStr.includes('SSH_2FA_METRICS_DISABLED')) {
        setMetricsDisabledFor2fa(true);
        setFetchError(null);
        return;
      }
      if (errStr.includes('正在连接远程主机') || errStr.includes('Connecting')) {
        return;
      }
      console.warn('System metrics polling timeout or disconnected:', err);
      setFetchError(errStr);
      if (curSession.type !== 'local' && hadConnectedOnceRef.current) {
        onUpdateStatusRef.current?.('error');
        onDisconnectedRef.current?.(errStr);
      }
    } finally {
      setLoading(false);
      isFetchingRef.current = false;
    }
  }, []);

  const isSwitchMetrics = metrics?.os_name === 'Network Switch CLI';

  useEffect(() => {
    const isEphemeralJmsToken =
      session.type === 'ssh' &&
      Boolean((runtimeUser || session.user)?.trim().toUpperCase().startsWith('JMS-'));
    // Disable background system metrics polling for network switches (telnet / switch SSH),
    // serial connections, 2FA-protected SSH hosts, and ephemeral JumpServer token sessions.
    if (
      session.type === 'telnet' ||
      session.type === 'serial' ||
      isSwitchMetrics ||
      Boolean(session.totpEntryId) ||
      isEphemeralJmsToken ||
      metricsDisabledFor2fa
    ) {
      return;
    }
    if (session.type === 'ssh' && session.connectionStatus !== 'connected') {
      return;
    }
    setFetchError(null);
    // Stagger initial remote metrics probe (1000ms) after SSH connects so SFTP and
    // terminal bootstrap do not compete on Windows Defender scans, TOFU known_hosts, or sshd MaxStartups.
    const startDelay = session.type === 'ssh' ? 1000 : 0;
    let interval: ReturnType<typeof setInterval> | null = null;
    const startTimer = setTimeout(() => {
      fetchMetrics();
      // 2.0s polling interval with EMA smoothing
      interval = setInterval(fetchMetrics, 2000);
    }, startDelay);
    return () => {
      clearTimeout(startTimer);
      if (interval) clearInterval(interval);
    };
  }, [session.id, session.type, session.host, session.user, session.connectionStatus, session.connectNonce, session.totpEntryId, runtimeUser, runtimePassword, reconnectTrigger, fetchMetrics, isSwitchMetrics, metricsDisabledFor2fa]);

  // Completely disable bottom status bar for switch (telnet / switch SSH), serial, 2FA, and ephemeral JumpServer SSH hosts
  if (
    session.type === 'telnet' ||
    session.type === 'serial' ||
    metrics?.os_name === 'Network Switch CLI' ||
    Boolean(session.totpEntryId) ||
    (session.type === 'ssh' && Boolean((runtimeUser || session.user)?.trim().toUpperCase().startsWith('JMS-'))) ||
    metricsDisabledFor2fa
  ) {
    return null;
  }

  // If connection is broken or metrics error occurs, do not render duplicate reconnect bar here
  // (AgentStreamView provides the unified, single reconnect bar above the prompt line)
  if (fetchError) {
    return null;
  }

  if (!metrics) {
    return (
      <div className="h-7 bg-[#080d1a] border-t border-slate-800/80 px-3 flex items-center justify-between text-[11px] text-slate-400 font-mono select-none flex-shrink-0">
        <div className="flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
          <span>{t('status_probing_remote')}</span>
        </div>
        <RefreshCw className="w-3 h-3 animate-spin text-slate-500" />
      </div>
    );
  }

  // Calculate CPU peak, average, and sparkline path
  const cpuValues = cpuHistory.length > 0 ? cpuHistory : [metrics.cpu_usage];
  const cpuPeak = Math.max(...cpuValues);
  const cpuAvg = cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length;
  const miniSparkline = generateSparklinePaths(cpuValues, 64, 18, 2);
  const largeSparkline = generateSparklinePaths(cpuValues, 220, 52, 2);

  const cpuColorStyle =
    metrics.cpu_usage > 85
      ? { stroke: '#f43f5e', dot: '#fda4af', text: 'text-rose-400' }
      : metrics.cpu_usage > 60
      ? { stroke: '#f59e0b', dot: '#fde68a', text: 'text-amber-400' }
      : { stroke: '#06b6d4', dot: '#a5f3fc', text: 'text-cyan-400' };

  // Memory color thresholds
  const memColor =
    metrics.memory_percent > 85
      ? 'bg-rose-500'
      : metrics.memory_percent > 70
      ? 'bg-amber-500'
      : 'bg-emerald-500';

  // Resolve all detected IP addresses, active primary IP, and matched per-interface traffic
  const ipList = resolveMetricsIpList(metrics, session.host);
  const activePrimaryIp =
    preferredIp && ipList.includes(preferredIp) ? preferredIp : ipList[0];
  const netInterfaceMap = new Map<string, NetworkInterfaceMetric>();
  if (Array.isArray(metrics.net_interfaces)) {
    for (const item of metrics.net_interfaces) {
      if (item?.ip && !netInterfaceMap.has(item.ip)) {
        netInterfaceMap.set(item.ip, item);
      }
    }
  }
  const activeInterfaceMetric = netInterfaceMap.get(activePrimaryIp);
  const displayUploadSpeed = activeInterfaceMetric?.upload_speed ?? metrics.net_upload_speed;
  const displayDownloadSpeed = activeInterfaceMetric?.download_speed ?? metrics.net_download_speed;

  // Disk color thresholds
  const diskColor =
    metrics.disk_percent > 85
      ? 'bg-rose-500'
      : metrics.disk_percent > 70
      ? 'bg-amber-500'
      : 'bg-indigo-500';

  return (
    <div
      ref={outerBarRef}
      className={`relative z-30 h-7 border-t text-[11px] font-mono select-none flex-shrink-0 overflow-visible ${
        theme.isLight
          ? 'bg-slate-100/90 text-slate-700 border-slate-300'
          : 'bg-[#080d1a] text-slate-300 border-slate-800/80'
      }`}
      style={{
        backgroundColor: theme.isLight ? '#f8fafc' : undefined,
        borderColor: theme.ui.borderColor,
      }}
    >
      {/* Horizontal scrollable container (overflow-x-auto, no vertical scroll) */}
      <div className="w-full h-full px-3 flex items-center justify-between whitespace-nowrap overflow-x-auto overflow-y-hidden custom-scrollbar gap-4">
        {/* 1. OS version with brand icon */}
        <div
          data-trigger="os"
          className="flex items-center gap-1.5 flex-shrink-0 cursor-pointer group py-0.5"
          onMouseEnter={openOsPopup}
          onMouseLeave={closeOsPopupDelayed}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="p-0.5 rounded bg-slate-800/80 border border-slate-700/80 group-hover:border-cyan-500/60 transition-colors shadow-xs">
            {getOsIcon(metrics.os_name)}
          </div>
          <span className="text-slate-300 font-medium group-hover:text-cyan-300 transition-colors truncate max-w-[130px]">
            {metrics.os_name.split(' ')[0]}
          </span>
        </div>

        {/* 2. CPU usage: MobaXterm-style sparkline */}
        <div
          data-trigger="cpu"
          className="flex items-center gap-1.5 flex-shrink-0 cursor-pointer group py-0.5"
          onMouseEnter={openCpuPopup}
          onMouseLeave={closeCpuPopupDelayed}
          onClick={(e) => e.stopPropagation()}
        >
          <Cpu className={`w-3.5 h-3.5 ${cpuColorStyle.text}`} />
          <span className="text-slate-400">{t('cpu_label')}:</span>
          <span className="text-slate-200 font-semibold group-hover:text-cyan-300 transition-colors inline-block min-w-[6ch] text-right tabular-nums">
            {metrics.cpu_usage.toFixed(1)}%
          </span>
          <span className="text-slate-500 text-[10px]">[{metrics.cpu_cores} {t('status_cores_short')}]</span>

          {/* Mini real-time sparkline */}
          <div className="relative w-16 h-[18px] bg-slate-950/90 border border-slate-800 group-hover:border-cyan-500/50 rounded overflow-hidden flex items-center shadow-inner transition-colors ml-0.5">
            <svg className="w-full h-full" viewBox="0 0 64 18" preserveAspectRatio="none">
              <defs>
                <linearGradient id={`cpu-grad-${session.id}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={cpuColorStyle.stroke} stopOpacity="0.45" />
                  <stop offset="100%" stopColor={cpuColorStyle.stroke} stopOpacity="0.02" />
                </linearGradient>
              </defs>
              <line x1="0" y1="9" x2="64" y2="9" stroke="#334155" strokeWidth="0.5" strokeDasharray="2,2" opacity="0.3" />
              {miniSparkline.areaPath && (
                <path d={miniSparkline.areaPath} fill={`url(#cpu-grad-${session.id})`} />
              )}
              {miniSparkline.linePath && (
                <path
                  d={miniSparkline.linePath}
                  fill="none"
                  stroke={cpuColorStyle.stroke}
                  strokeWidth="1.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              {miniSparkline.linePath && (
                <circle
                  cx={miniSparkline.lastX}
                  cy={miniSparkline.lastY}
                  r="1.8"
                  fill={cpuColorStyle.dot}
                  className="animate-pulse"
                />
              )}
            </svg>
          </div>
        </div>

        {/* 3. RAM memory */}
        <div className="flex items-center gap-1.5 flex-shrink-0 tabular-nums">
          <Activity className="w-3.5 h-3.5 text-emerald-400" />
          <span className="text-slate-400">{t('mem_label')}:</span>
          <span className="text-slate-200 font-medium transition-all duration-500">
            {(metrics.memory_used_mb / 1024).toFixed(1)}G / {(metrics.memory_total_mb / 1024).toFixed(1)}G
          </span>
          <span className="text-slate-400 text-[10px] inline-block min-w-[7ch] text-right tabular-nums">
            ({metrics.memory_percent}%)
          </span>
          <div className="w-10 h-1.5 bg-slate-800 rounded-full overflow-hidden inline-flex ml-0.5">
            <div
              className={`${memColor} h-full transition-all duration-700 ease-out`}
              style={{ width: `${Math.min(metrics.memory_percent, 100)}%` }}
            />
          </div>
        </div>

        {/* 4. Disk */}
        <div
          data-trigger="disk"
          className="flex items-center gap-1.5 flex-shrink-0 tabular-nums cursor-pointer group py-0.5"
          onMouseEnter={openDiskPopup}
          onMouseLeave={closeDiskPopupDelayed}
          onClick={(e) => e.stopPropagation()}
        >
          <HardDrive className="w-3.5 h-3.5 text-amber-400" />
          <span className="text-slate-400">{t('disk_label')}:</span>
          <span className="text-slate-200 font-medium group-hover:text-cyan-300 transition-colors">
            {metrics.disk_used_gb}G / {metrics.disk_total_gb}G
          </span>
          <span className="text-slate-400 text-[10px] inline-block min-w-[7ch] text-right tabular-nums">
            ({metrics.disk_percent}%)
          </span>
          <div className="w-10 h-1.5 bg-slate-800 rounded-full overflow-hidden inline-flex ml-0.5">
            <div
              className={`${diskColor} h-full transition-all duration-700 ease-out`}
              style={{ width: `${Math.min(metrics.disk_percent, 100)}%` }}
            />
          </div>
        </div>

        {/* 5. Real-time network upload & download (hover to inspect/switch IP & interface traffic) */}
        <div
          data-trigger="net"
          data-no-custom-tooltip="true"
          className="flex items-center gap-1.5 flex-shrink-0 tabular-nums cursor-pointer group py-0.5"
          onMouseEnter={openNetPopup}
          onMouseLeave={closeNetPopupDelayed}
          onClick={(e) => {
            e.stopPropagation();
            if (showNetTooltip) {
              setShowNetTooltip(false);
            } else {
              openNetPopup(e);
            }
          }}
        >
          <span className="text-slate-400 group-hover:text-indigo-300 transition-colors">{t('net_label')}:</span>
          <div className="flex items-center gap-1.5 text-slate-200">
            <span
              className="inline-flex items-center gap-0.5 text-cyan-400 font-semibold tabular-nums"
              title={t('status_upload_tooltip')}
            >
              <ArrowUp className="w-3 h-3 flex-shrink-0 text-cyan-400" />
              <span
                data-metric="net-upload"
                className="text-[11px] inline-block min-w-[9ch] text-left tabular-nums"
              >
                {displayUploadSpeed}
              </span>
            </span>
            <span
              className="inline-flex items-center gap-0.5 text-emerald-400 font-semibold tabular-nums"
              title={t('status_download_tooltip')}
            >
              <ArrowDown className="w-3 h-3 flex-shrink-0 text-emerald-400" />
              <span
                data-metric="net-download"
                className="text-[11px] inline-block min-w-[9ch] text-left tabular-nums"
              >
                {displayDownloadSpeed}
              </span>
            </span>
          </div>
        </div>

        {/* 6. Uptime & refresh button */}
        <div className="flex items-center gap-2 flex-shrink-0">
          <div className="flex items-center gap-1">
            <Clock className="w-3.5 h-3.5 text-purple-400" />
            <span className="text-slate-400">{t('uptime_label')}:</span>
            <span className="text-slate-300">{metrics.uptime}</span>
          </div>
          <button
            onClick={fetchMetrics}
            className="text-slate-400 hover:text-slate-100 p-1 rounded hover:bg-slate-800 transition-colors cursor-pointer ml-1"
            title={t('status_refresh_metrics_tooltip')}
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin text-cyan-400' : ''}`} />
          </button>
        </div>
      </div>

      {/* Floating details popover mounted outside horizontal scroller */}
      {showOsTooltip && (
        <div
          style={{ left: `${osPopupLeft}px` }}
          onMouseEnter={() => openOsPopup()}
          onMouseLeave={closeOsPopupDelayed}
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-full pb-2 z-50 pointer-events-auto cursor-auto select-text"
        >
          <div className="p-3 bg-[#0b101c] border border-cyan-700/80 rounded-lg shadow-2xl text-[11px] font-mono text-slate-200 min-w-[310px] backdrop-blur-md">
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-1.5 mb-2 font-semibold text-cyan-300">
              <div className="flex items-center gap-2 truncate">
                {getOsIcon(metrics.os_name)}
                <span className="truncate">{metrics.os_name}</span>
              </div>
              <button
                type="button"
                onClick={(e) =>
                  handleCopyText(
                    'os',
                    `${t('status_os_version_label')} ${metrics.os_name}\n${t('status_os_kernel_label')} ${metrics.os_kernel || 'Linux Kernel'}\n${t('status_os_hostname_label')} ${metrics.hostname || '-'}\n${t('status_os_ip_label')} ${ipList.join(', ')}`,
                    e
                  )
                }
                className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[10px] font-normal cursor-pointer transition-colors flex-shrink-0"
                title={t('status_copy_os_tooltip')}
              >
                {copiedKey === 'os' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span className="text-emerald-400">{t('copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3 text-cyan-400" />
                    <span>{t('copy')}</span>
                  </>
                )}
              </button>
            </div>
            <div className="space-y-1.5 text-[10px] whitespace-normal">
              <div className="flex items-start justify-between gap-3">
                <span className="text-slate-400 flex-shrink-0 select-none">{t('status_os_version_label')}</span>
                <span className="text-slate-100 font-semibold text-right break-all select-text">
                  {metrics.os_name}
                </span>
              </div>
              <div className="flex items-start justify-between gap-3">
                <span className="text-slate-400 flex-shrink-0 select-none">{t('status_os_kernel_label')}</span>
                <span className="text-emerald-400 font-medium text-right break-all select-text">
                  {metrics.os_kernel || 'Linux Kernel'}
                </span>
              </div>
              {metrics.hostname && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-slate-400 flex-shrink-0 select-none">{t('status_os_hostname_label')}</span>
                  <span className="text-cyan-300 font-medium select-text">{metrics.hostname}</span>
                </div>
              )}
              <div className="flex items-start justify-between gap-3">
                <span className="text-slate-400 flex-shrink-0 select-none">{t('status_os_ip_label')}</span>
                <span className="text-amber-300 font-medium text-right break-all select-text">
                  {activePrimaryIp}
                  {ipList.length > 1 && (
                    <span className="text-slate-400 ml-1">({ipList.length})</span>
                  )}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-slate-400 flex-shrink-0 select-none">{t('status_os_arch_label')}</span>
                <span className="text-slate-200 select-text">
                  {metrics.os_kernel?.includes('x86_64')
                    ? t('status_arch_x86_64')
                    : metrics.os_kernel?.includes('aarch64')
                    ? 'ARM64 (aarch64)'
                    : '64-Bit'}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {showCpuTooltip && (
        <div
          style={{ left: `${cpuPopupLeft}px` }}
          onMouseEnter={() => openCpuPopup()}
          onMouseLeave={closeCpuPopupDelayed}
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-full pb-2 z-50 pointer-events-auto cursor-auto select-text"
        >
          <div className="p-2.5 bg-[#0b101c] border border-cyan-800/80 rounded-lg shadow-2xl text-[11px] font-mono text-slate-200 min-w-[240px] backdrop-blur-md">
            <div className="flex items-center justify-between border-b border-slate-800 pb-1.5 mb-2 font-semibold text-cyan-300">
              <div className="flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5 text-cyan-400" />
                <span>{t('status_cpu_sparkline_title')}</span>
              </div>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                {metrics.cpu_cores} {t('status_cpu_cores_full')}
              </span>
            </div>

            <div className="relative w-full h-[52px] bg-slate-950/90 border border-slate-800 rounded p-1 mb-2 overflow-hidden shadow-inner">
              <svg className="w-full h-full" viewBox="0 0 220 52" preserveAspectRatio="none">
                <defs>
                  <linearGradient id={`cpu-grad-lg-${session.id}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={cpuColorStyle.stroke} stopOpacity="0.5" />
                    <stop offset="100%" stopColor={cpuColorStyle.stroke} stopOpacity="0.03" />
                  </linearGradient>
                </defs>
                <line x1="0" y1="13" x2="220" y2="13" stroke="#334155" strokeWidth="0.5" strokeDasharray="3,3" opacity="0.3" />
                <line x1="0" y1="26" x2="220" y2="26" stroke="#334155" strokeWidth="0.5" strokeDasharray="3,3" opacity="0.4" />
                <line x1="0" y1="39" x2="220" y2="39" stroke="#334155" strokeWidth="0.5" strokeDasharray="3,3" opacity="0.3" />

                {largeSparkline.areaPath && (
                  <path d={largeSparkline.areaPath} fill={`url(#cpu-grad-lg-${session.id})`} />
                )}
                {largeSparkline.linePath && (
                  <path
                    d={largeSparkline.linePath}
                    fill="none"
                    stroke={cpuColorStyle.stroke}
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}
                {largeSparkline.linePath && (
                  <circle
                    cx={largeSparkline.lastX}
                    cy={largeSparkline.lastY}
                    r="2.5"
                    fill={cpuColorStyle.dot}
                    className="animate-pulse"
                  />
                )}
              </svg>
              <div className="absolute right-1.5 top-1 text-[9px] text-slate-500 font-mono">100%</div>
              <div className="absolute right-1.5 bottom-1 text-[9px] text-slate-500 font-mono">0%</div>
            </div>

            <div className="grid grid-cols-3 gap-2 text-center text-[10px] bg-slate-900/60 p-1.5 rounded border border-slate-800/80">
              <div>
                <div className="text-slate-400">{t('status_cpu_current')}</div>
                <div className="font-semibold text-slate-100 mt-0.5">{metrics.cpu_usage.toFixed(1)}%</div>
              </div>
              <div>
                <div className="text-slate-400">{t('status_cpu_peak')}</div>
                <div className="font-semibold text-rose-400 mt-0.5">{cpuPeak.toFixed(1)}%</div>
              </div>
              <div>
                <div className="text-slate-400">{t('status_cpu_avg')}</div>
                <div className="font-semibold text-cyan-300 mt-0.5">{cpuAvg.toFixed(1)}%</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {showNetTooltip && (
        <div
          data-popover="net"
          style={{ left: `${netPopupLeft}px` }}
          onMouseEnter={() => openNetPopup()}
          onMouseLeave={closeNetPopupDelayed}
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-full pb-2 z-50 pointer-events-auto cursor-auto select-text"
        >
          <div className="p-3 bg-[#0b101c] border border-slate-700/90 rounded-lg shadow-2xl text-[11px] font-mono text-slate-200 min-w-[330px] backdrop-blur-md">
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-1.5 mb-2 font-semibold text-indigo-300">
              <div className="flex items-center gap-1.5">
                <Network className="w-3.5 h-3.5 text-indigo-400" />
                <span>{t('status_net_details_title')}</span>
                <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-300 font-normal">
                  {t('status_net_ips_count').replace('{count}', String(ipList.length))}
                </span>
              </div>
              <button
                type="button"
                onClick={(e) => handleCopyText('net-all', ipList.join('\n'), e)}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[10px] font-normal cursor-pointer transition-colors flex-shrink-0"
                title={t('status_net_copy_all_ips')}
              >
                {copiedKey === 'net-all' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span className="text-emerald-400">{t('copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3 text-indigo-400" />
                    <span>{t('copy')}</span>
                  </>
                )}
              </button>
            </div>

            <div className="mb-2 text-[10px] bg-slate-900/60 p-2 rounded border border-slate-800/80 space-y-1.5 tabular-nums">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-slate-400 flex-shrink-0">{t('status_network_host')}:</span>
                  <span data-metric="net-popover-active-ip" className="text-indigo-300 font-semibold truncate select-text">
                    {activePrimaryIp}
                  </span>
                </div>
                {activeInterfaceMetric?.interface_name && (
                  <span className="px-1.5 py-0.2 rounded bg-slate-800 text-slate-300 text-[9.5px] truncate max-w-[120px]">
                    {activeInterfaceMetric.interface_name}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-800/80">
                <div className="flex items-center justify-between px-1">
                  <span className="text-slate-400">{t('status_upload_tooltip')}</span>
                  <span className="text-cyan-400 font-semibold">{displayUploadSpeed}</span>
                </div>
                <div className="flex items-center justify-between px-1 border-l border-slate-800">
                  <span className="text-slate-400">{t('status_download_tooltip')}</span>
                  <span className="text-emerald-400 font-semibold">{displayDownloadSpeed}</span>
                </div>
              </div>
            </div>

            <div className="space-y-1 max-h-56 overflow-y-auto pr-0.5 custom-scrollbar">
              {ipList.map((addr) => {
                const isPrimary = addr === activePrimaryIp;
                const ifaceMetric = netInterfaceMap.get(addr);
                const copyId = `ip-${addr}`;
                return (
                  <div
                    key={addr}
                    data-ip-row={addr}
                    data-selected={isPrimary ? 'true' : 'false'}
                    onClick={(e) => handleSelectPrimaryIp(addr, e)}
                    className={`px-2 py-1.5 rounded border text-[10.5px] transition-colors cursor-pointer space-y-1 ${
                      isPrimary
                        ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-100'
                        : 'bg-slate-900/60 border-slate-800/80 text-slate-300 hover:border-indigo-500/40 hover:bg-slate-800/70'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Star
                          className={`w-3 h-3 flex-shrink-0 ${
                            isPrimary ? 'text-indigo-400 fill-indigo-400' : 'text-slate-500'
                          }`}
                        />
                        <span className="font-semibold truncate select-text">{addr}</span>
                        {ifaceMetric?.interface_name && (
                          <span className="px-1 py-0.2 rounded bg-slate-800/90 text-slate-400 text-[9.5px] truncate max-w-[96px]">
                            {ifaceMetric.interface_name}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        {isPrimary ? (
                          <span className="px-1.5 py-0.2 rounded bg-indigo-500/20 border border-indigo-500/30 text-indigo-300 text-[9.5px] font-medium">
                            {t('status_net_primary_badge')}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => handleSelectPrimaryIp(addr, e)}
                            className="px-1.5 py-0.2 rounded bg-slate-800 hover:bg-indigo-500/25 text-slate-300 hover:text-indigo-200 text-[9.5px] transition-colors cursor-pointer"
                          >
                            {t('status_net_set_primary')}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => handleCopyText(copyId, addr, e)}
                          className="p-1 rounded bg-slate-800/90 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors cursor-pointer"
                          title={t('copy')}
                        >
                          {copiedKey === copyId ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                    </div>
                    {ifaceMetric && (
                      <div className="flex items-center gap-3 pl-4.5 text-[9.5px] tabular-nums">
                        <span className="inline-flex items-center gap-0.5 text-cyan-400/90">
                          <ArrowUp className="w-2.5 h-2.5" />
                          <span>{ifaceMetric.upload_speed}</span>
                        </span>
                        <span className="inline-flex items-center gap-0.5 text-emerald-400/90">
                          <ArrowDown className="w-2.5 h-2.5" />
                          <span>{ifaceMetric.download_speed}</span>
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {ipList.length > 1 && (
              <div className="mt-2 pt-1.5 border-t border-slate-800/80 text-[9.5px] text-slate-400">
                {t('status_net_switch_ip_hint')}
              </div>
            )}
          </div>
        </div>
      )}

      {showDiskTooltip && (
        <div
          style={{ left: `${diskPopupLeft}px` }}
          onMouseEnter={() => openDiskPopup()}
          onMouseLeave={closeDiskPopupDelayed}
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-full pb-2 z-50 pointer-events-auto cursor-auto select-text"
        >
          <div className="p-3 bg-[#0b101c] border border-cyan-700/80 rounded-lg shadow-2xl text-[11px] font-mono text-slate-200 min-w-[340px] backdrop-blur-md">
            <div className="flex items-center justify-between border-b border-slate-800 pb-1.5 mb-2 font-semibold text-amber-300">
              <div className="flex items-center gap-1.5">
                <HardDrive className="w-3.5 h-3.5 text-amber-400" />
                <span>{t('status_disk_details_title')}</span>
                <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-300 font-normal">
                  {t('status_disk_partitions_count').replace(
                    '{count}',
                    String(metrics.disks && metrics.disks.length > 0 ? metrics.disks.length : 1)
                  )}
                </span>
              </div>
              <button
                type="button"
                onClick={(e) => {
                  const diskList =
                    metrics.disks && metrics.disks.length > 0
                      ? metrics.disks
                      : [
                          {
                            filesystem: session.type === 'local' ? t('status_disk_local_primary') : '/dev/root',
                            mount_point: session.type === 'local' ? 'C:\\' : '/',
                            used_gb: metrics.disk_used_gb,
                            total_gb: metrics.disk_total_gb,
                            percent: metrics.disk_percent,
                          },
                        ];
                  const summary = diskList
                    .map((d) => `${d.mount_point} (${d.filesystem}): ${d.used_gb}G / ${d.total_gb}G (${d.percent}%)`)
                    .join('\n');
                  handleCopyText('disk', summary, e);
                }}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[10px] font-normal cursor-pointer transition-colors flex-shrink-0"
                title={t('status_copy_disk_tooltip')}
              >
                {copiedKey === 'disk' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span className="text-emerald-400">{t('copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3 text-amber-400" />
                    <span>{t('copy')}</span>
                  </>
                )}
              </button>
            </div>

            <div className="space-y-1.5 max-h-80 overflow-y-auto pr-1 custom-scrollbar">
              {(metrics.disks && metrics.disks.length > 0
                ? metrics.disks
                : [
                    {
                      filesystem: session.type === 'local' ? t('status_disk_local_primary') : '/dev/root',
                      mount_point: session.type === 'local' ? 'C:\\' : '/',
                      used_gb: metrics.disk_used_gb,
                      total_gb: metrics.disk_total_gb,
                      percent: metrics.disk_percent,
                    },
                  ]
              ).map((d, i) => {
                const partColor =
                  d.percent > 85
                    ? 'bg-rose-500'
                    : d.percent > 70
                    ? 'bg-amber-500'
                    : 'bg-indigo-500';
                return (
                  <div
                    key={`${d.mount_point}-${i}`}
                    className="bg-slate-900/70 p-2 rounded border border-slate-800/80 space-y-1 select-text"
                  >
                    <div className="flex items-center justify-between gap-3 text-[10px]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-bold text-cyan-300 select-text">{d.mount_point}</span>
                        <span className="text-slate-400 break-all select-text">({d.filesystem})</span>
                      </div>
                      <span className="text-slate-200 font-semibold flex-shrink-0 select-text">
                        {d.used_gb}G / {d.total_gb}G ({d.percent}%)
                      </span>
                    </div>
                    <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className={`${partColor} h-full transition-all duration-500`}
                        style={{ width: `${Math.min(d.percent, 100)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
