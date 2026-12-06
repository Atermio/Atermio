import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import {
  X,
  Wrench,
  UploadCloud,
  Globe,
  Server,
  Radio,
  ArrowLeftRight,
  Activity,
  Calculator,
  Play,
  Square,
  FolderOpen,
  FolderSearch,
  RefreshCw,
  Copy,
  Check,
  Trash2,
  Pause,
  AlertCircle,
  KeyRound,
  Clock,
  FileText,
  Folder,
  Loader2,
  Search,
  ShieldCheck,
  ShieldAlert,
} from 'lucide-react';
import { SavedSession } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { highlightCode } from '../utils/codeHighlighter';
import {
  calculateSubnet,
  splitSubnet,
  convertMacAddress,
  encodeBase64Utf8,
  decodeBase64Utf8,
  textToHex,
  hexToText,
  generateStrongPassword,
  computeNextCronRuns,
} from '../utils/netopsCalc';
import { getErrorMessage, ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';

export interface ToolboxSummary {
  tftp_running: boolean;
  http_running: boolean;
  ftp_running: boolean;
  syslog_running: boolean;
  active_tunnels: number;
  total_active: number;
}

interface LocalInterfaceInfo {
  ip: string;
  label: string;
  is_primary: boolean;
}

interface ToolboxLogEntry {
  id: string;
  timestamp: string;
  level: string;
  peer: string;
  message: string;
}

interface ToolboxDirFile {
  name: string;
  size: number;
  is_dir: boolean;
  modified: string;
}

interface TftpStatus {
  running: boolean;
  bind_ip: string;
  port: number;
  root_dir: string;
  allow_write: boolean;
  allow_overwrite: boolean;
  files_sent: number;
  files_received: number;
  bytes_transferred: number;
  logs: ToolboxLogEntry[];
}

interface HttpServerStatus {
  running: boolean;
  bind_ip: string;
  port: number;
  root_dir: string;
  allow_upload: boolean;
  auth_enabled: boolean;
  requests_served: number;
  bytes_sent: number;
  bytes_received: number;
  logs: ToolboxLogEntry[];
}

interface FtpServerStatus {
  running: boolean;
  bind_ip: string;
  advertise_ip: string;
  port: number;
  root_dir: string;
  allow_write: boolean;
  allow_anonymous: boolean;
  files_sent: number;
  files_received: number;
  bytes_transferred: number;
  logs: ToolboxLogEntry[];
}

interface SyslogEntry {
  id: string;
  timestamp: string;
  source_ip: string;
  facility: string;
  severity: number;
  severity_label: string;
  message: string;
}

interface SyslogStatus {
  running: boolean;
  bind_ip: string;
  port: number;
  total_received: number;
  entries: SyslogEntry[];
}

interface SshTunnelInfo {
  id: string;
  name: string;
  mode: string;
  ssh_host: string;
  ssh_port: number;
  ssh_user: string;
  bind_host: string;
  bind_port: number;
  target_host?: string | null;
  target_port?: number | null;
  status: string;
  error?: string | null;
  started_at: string;
}

interface PortProbeResult {
  port: number;
  open: boolean;
  latency_ms: number;
  service: string;
  banner?: string | null;
}

interface SubnetHostResult {
  ip: string;
  alive: boolean;
  latency_ms: number;
  open_ports: number[];
}

interface DnsLookupResult {
  host: string;
  ipv4: string[];
  ipv6: string[];
  latency_ms: number;
}

interface HttpCheckResult {
  url: string;
  final_url: string;
  ok: boolean;
  status_code?: number | null;
  status_text: string;
  latency_ms: number;
  server?: string | null;
  content_type?: string | null;
  content_length?: number | null;
  error?: string | null;
}

interface SslCertInfo {
  host: string;
  port: number;
  valid: boolean;
  expired: boolean;
  expiring_soon: boolean;
  days_remaining: number;
  subject: string;
  common_name: string;
  issuer: string;
  not_before: string;
  not_after: string;
  serial_number: string;
  sha256_fingerprint: string;
  sha1_fingerprint: string;
  signature_algorithm: string;
  tls_protocol: string;
  cipher_suite: string;
  san_list: string[];
  chain_subjects: string[];
  validation_error?: string | null;
  latency_ms: number;
  error?: string | null;
}

interface DnsRecordEntry {
  record_type: string;
  value: string;
  ttl?: number | null;
}

interface DomainInfoResult {
  domain: string;
  root_domain: string;
  latency_ms: number;
  source: string;
  registrar?: string | null;
  created_date?: string | null;
  updated_date?: string | null;
  expiry_date?: string | null;
  days_until_expiry?: number | null;
  statuses: string[];
  nameservers: string[];
  dnssec?: string | null;
  dns_records: DnsRecordEntry[];
  raw_whois?: string | null;
  whois_error?: string | null;
}

type ToolboxTab = 'tftp' | 'http' | 'ftp' | 'syslog' | 'tunnels' | 'netdiag' | 'calc';

interface ToolboxModalProps {
  isOpen: boolean;
  onClose: () => void;
  savedSessions: SavedSession[];
  onSummaryChange?: (summary: ToolboxSummary) => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const ToolboxModal: React.FC<ToolboxModalProps> = ({
  isOpen,
  onClose,
  savedSessions,
  onSummaryChange,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const [activeTab, setActiveTab] = useState<ToolboxTab>('tftp');
  const [localIps, setLocalIps] = useState<LocalInterfaceInfo[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // 1. TFTP State
  const [tftpStatus, setTftpStatus] = useState<TftpStatus | null>(null);
  const [tftpBindIp, setTftpBindIp] = useState('0.0.0.0');
  const [tftpPort, setTftpPort] = useState('69');
  const [tftpRootDir, setTftpRootDir] = useState('');
  const [tftpAllowWrite, setTftpAllowWrite] = useState(true);
  const [tftpAllowOverwrite, setTftpAllowOverwrite] = useState(true);
  const [tftpFiles, setTftpFiles] = useState<ToolboxDirFile[]>([]);
  const [tftpBusy, setTftpBusy] = useState(false);

  // 2. HTTP Share State
  const [httpStatus, setHttpStatus] = useState<HttpServerStatus | null>(null);
  const [httpBindIp, setHttpBindIp] = useState('0.0.0.0');
  const [httpPort, setHttpPort] = useState('8080');
  const [httpRootDir, setHttpRootDir] = useState('');
  const [httpAllowUpload, setHttpAllowUpload] = useState(true);
  const [httpUser, setHttpUser] = useState('');
  const [httpPass, setHttpPass] = useState('');
  const [httpFiles, setHttpFiles] = useState<ToolboxDirFile[]>([]);
  const [httpBusy, setHttpBusy] = useState(false);

  // 3. FTP Server State
  const [ftpStatus, setFtpStatus] = useState<FtpServerStatus | null>(null);
  const [ftpBindIp, setFtpBindIp] = useState('0.0.0.0');
  const [ftpAdvIp, setFtpAdvIp] = useState('');
  const [ftpPort, setFtpPort] = useState('2121');
  const [ftpRootDir, setFtpRootDir] = useState('');
  const [ftpAllowWrite, setFtpAllowWrite] = useState(true);
  const [ftpAllowAnon, setFtpAllowAnon] = useState(true);
  const [ftpUser, setFtpUser] = useState('admin');
  const [ftpPass, setFtpPass] = useState('admin');
  const [ftpFiles, setFtpFiles] = useState<ToolboxDirFile[]>([]);
  const [ftpBusy, setFtpBusy] = useState(false);

  // 4. Syslog State
  const [syslogStatus, setSyslogStatus] = useState<SyslogStatus | null>(null);
  const [syslogBindIp, setSyslogBindIp] = useState('0.0.0.0');
  const [syslogPort, setSyslogPort] = useState('514');
  const [syslogFilter, setSyslogFilter] = useState('');
  const [syslogMinSev, setSyslogMinSev] = useState<number>(7);
  const [syslogPaused, setSyslogPaused] = useState(false);
  const [syslogBusy, setSyslogBusy] = useState(false);
  const syslogPausedRef = useRef(false);
  syslogPausedRef.current = syslogPaused;

  // 5. SSH Tunnels State
  const [tunnels, setTunnels] = useState<SshTunnelInfo[]>([]);
  const [tunName, setTunName] = useState('');
  const [tunMode, setTunMode] = useState<'local' | 'remote' | 'dynamic'>('local');
  const [tunSshHost, setTunSshHost] = useState('');
  const [tunSshPort, setTunSshPort] = useState('22');
  const [tunSshUser, setTunSshUser] = useState('root');
  const [tunSshPass, setTunSshPass] = useState('');
  const [tunSshKey, setTunSshKey] = useState('');
  const [tunJumpHost, setTunJumpHost] = useState('');
  const [tunBindHost, setTunBindHost] = useState('127.0.0.1');
  const [tunBindPort, setTunBindPort] = useState('13306');
  const [tunTargetHost, setTunTargetHost] = useState('127.0.0.1');
  const [tunTargetPort, setTunTargetPort] = useState('3306');
  const [tunBusy, setTunBusy] = useState(false);

  // 6. Network Diagnostics State
  const [diagMode, setDiagMode] = useState<'tcp' | 'subnet' | 'dns' | 'http' | 'ssl' | 'domain'>('tcp');
  const [diagHost, setDiagHost] = useState('127.0.0.1');
  const [diagPorts, setDiagPorts] = useState('22,23,80,443,3306,3389,5432,6379,8080');
  const [diagCidr, setDiagCidr] = useState('192.168.1.0/24');
  const [diagUrl, setDiagUrl] = useState('https://www.baidu.com');
  const [diagSslHost, setDiagSslHost] = useState('github.com');
  const [diagSslPort, setDiagSslPort] = useState('443');
  const [diagDomain, setDiagDomain] = useState('github.com');
  const [diagRunning, setDiagRunning] = useState(false);
  const [portResults, setPortResults] = useState<PortProbeResult[]>([]);
  const [subnetResults, setSubnetResults] = useState<SubnetHostResult[]>([]);
  const [dnsResult, setDnsResult] = useState<DnsLookupResult | null>(null);
  const [httpCheckResult, setHttpCheckResult] = useState<HttpCheckResult | null>(null);
  const [sslCertResult, setSslCertResult] = useState<SslCertInfo | null>(null);
  const [domainInfoResult, setDomainInfoResult] = useState<DomainInfoResult | null>(null);

  // 7. Calculator & Codecs State
  const [calcTab, setCalcTab] = useState<'subnet' | 'mac' | 'codec'>('subnet');
  const [cidrInput, setCidrInput] = useState('192.168.10.1/24');
  const [splitTargetPrefix, setSplitTargetPrefix] = useState<number>(26);
  const [macInput, setMacInput] = useState('00:1a:2b:3c:4d:5e');
  const [codecKind, setCodecKind] = useState<'base64' | 'url' | 'hex' | 'json' | 'password' | 'cron'>('base64');
  const [codecInput, setCodecInput] = useState('');
  const [codecOutput, setCodecOutput] = useState('');
  const [codecErr, setCodecErr] = useState<string | null>(null);
  const [pwdLength, setPwdLength] = useState('20');
  const [pwdOpts, setPwdOpts] = useState({ upper: true, lower: true, digits: true, symbols: true });
  const [generatedPwd, setGeneratedPwd] = useState(() => generateStrongPassword(20));
  const [cronInput, setCronInput] = useState('*/15 * * * *');

  const sshSessions = useMemo(
    () => savedSessions.filter((s) => s.type === 'ssh' && s.host),
    [savedSessions]
  );

  const primaryLanIp = useMemo(() => {
    const p = localIps.find((i) => i.is_primary && i.ip !== '0.0.0.0');
    if (p) return p.ip;
    const firstNonZero = localIps.find((i) => i.ip !== '0.0.0.0' && i.ip !== '127.0.0.1');
    return firstNonZero?.ip || '127.0.0.1';
  }, [localIps]);

  const effectiveDisplayIp = (bindIp: string) => (bindIp === '0.0.0.0' ? primaryLanIp : bindIp);

  const copyText = useCallback((key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(ignoreNonFatal('ToolboxModal'));
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
  }, []);

  const syncSummary = useCallback(async () => {
    try {
      const s = await invoke<ToolboxSummary>('toolbox_get_summary');
      onSummaryChange?.(s);
    } catch (nonFatalErr) { reportNonFatalError('ToolboxModal', nonFatalErr); }
  }, [onSummaryChange]);

  const refreshDirFiles = useCallback(
    async (dir: string, setter: (files: ToolboxDirFile[]) => void) => {
      if (!dir) return;
      try {
        const files = await invoke<ToolboxDirFile[]>('toolbox_list_dir_files', { dirPath: dir });
        setter(files || []);
      } catch {
        setter([]);
      }
    },
    []
  );

  const refreshLocalIps = useCallback(async () => {
    try {
      const ips = await invoke<LocalInterfaceInfo[]>('toolbox_get_local_ips');
      setLocalIps(ips || []);
      const prim = ips?.find((i) => i.is_primary && i.ip !== '0.0.0.0')?.ip;
      if (prim) {
        setFtpAdvIp((cur) => cur || prim);
        const octs = prim.split('.');
        if (octs.length === 4) {
          setDiagCidr((cur) => (cur === '192.168.1.0/24' ? `${octs[0]}.${octs[1]}.${octs[2]}.0/24` : cur));
        }
      }
    } catch (nonFatalErr) { reportNonFatalError('ToolboxModal', nonFatalErr); }
  }, []);

  // Load initial statuses when modal opens
  const onSummaryChangeRef = useRef(onSummaryChange);
  onSummaryChangeRef.current = onSummaryChange;

  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    setErrorBanner(null);
    refreshLocalIps();

    let unlistenSummary: (() => void) | null = null;
    listen<ToolboxSummary>('toolbox-summary-changed', async (ev) => {
      if (disposed) return;
      if (ev.payload) {
        onSummaryChangeRef.current?.(ev.payload);
      }
      try {
        const [tSt, hSt, fSt, sSt] = await Promise.all([
          invoke<TftpStatus>('toolbox_tftp_status'),
          invoke<HttpServerStatus>('toolbox_http_status'),
          invoke<FtpServerStatus>('toolbox_ftp_status'),
          invoke<SyslogStatus>('toolbox_syslog_status'),
        ]);
        if (disposed) return;
        setTftpStatus(tSt);
        setHttpStatus(hSt);
        setFtpStatus(fSt);
        setSyslogStatus(sSt);
      } catch (nonFatalErr) { reportNonFatalError('ToolboxModal', nonFatalErr); }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenSummary = fn;
        }
      })
      .catch(ignoreNonFatal('ToolboxModal'));

    (async () => {
      try {
        const [defDir, tSt, hSt, fSt, sSt, tunList] = await Promise.all([
          invoke<string>('toolbox_get_default_dir'),
          invoke<TftpStatus>('toolbox_tftp_status'),
          invoke<HttpServerStatus>('toolbox_http_status'),
          invoke<FtpServerStatus>('toolbox_ftp_status'),
          invoke<SyslogStatus>('toolbox_syslog_status'),
          invoke<SshTunnelInfo[]>('toolbox_tunnel_list'),
        ]);
        if (disposed) return;
        setTftpStatus(tSt);
        setTftpBindIp(tSt.bind_ip || '0.0.0.0');
        setTftpPort(String(tSt.port || 69));
        setTftpRootDir(tSt.root_dir || defDir);
        setTftpAllowWrite(tSt.allow_write);
        setTftpAllowOverwrite(tSt.allow_overwrite);
        refreshDirFiles(tSt.root_dir || defDir, setTftpFiles);

        setHttpStatus(hSt);
        setHttpBindIp(hSt.bind_ip || '0.0.0.0');
        setHttpPort(String(hSt.port || 8080));
        setHttpRootDir(hSt.root_dir || defDir);
        setHttpAllowUpload(hSt.allow_upload);
        refreshDirFiles(hSt.root_dir || defDir, setHttpFiles);

        setFtpStatus(fSt);
        setFtpBindIp(fSt.bind_ip || '0.0.0.0');
        if (fSt.advertise_ip) setFtpAdvIp(fSt.advertise_ip);
        setFtpPort(String(fSt.port || 2121));
        setFtpRootDir(fSt.root_dir || defDir);
        setFtpAllowWrite(fSt.allow_write);
        setFtpAllowAnon(fSt.allow_anonymous);
        refreshDirFiles(fSt.root_dir || defDir, setFtpFiles);

        setSyslogStatus(sSt);
        setSyslogBindIp(sSt.bind_ip || '0.0.0.0');
        setSyslogPort(String(sSt.port || 514));

        setTunnels(tunList || []);
        syncSummary();
      } catch (err: unknown) {
        if (!disposed) {
          setErrorBanner(getErrorMessage(err));
        }
      }
    })();

    return () => {
      disposed = true;
      unlistenSummary?.();
    };
  }, [isOpen, refreshLocalIps, refreshDirFiles, syncSummary]);

  // Subscribe to real-time backend toolbox events while modal is open
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const unlisteners: UnlistenFn[] = [];

    (async () => {
      const u1 = await listen<ToolboxLogEntry>('toolbox-tftp-log', (e) => {
        if (!active) return;
        setTftpStatus((prev) =>
          prev
            ? { ...prev, logs: [...prev.logs.slice(-249), e.payload] }
            : prev
        );
        invoke<TftpStatus>('toolbox_tftp_status').then((st) => {
          if (active) {
            setTftpStatus(st);
            refreshDirFiles(st.root_dir, setTftpFiles);
          }
        }).catch(ignoreNonFatal('ToolboxModal'));
      });
      const u2 = await listen<ToolboxLogEntry>('toolbox-http-log', (e) => {
        if (!active) return;
        setHttpStatus((prev) =>
          prev
            ? { ...prev, logs: [...prev.logs.slice(-249), e.payload] }
            : prev
        );
        invoke<HttpServerStatus>('toolbox_http_status').then((st) => {
          if (active) {
            setHttpStatus(st);
            refreshDirFiles(st.root_dir, setHttpFiles);
          }
        }).catch(ignoreNonFatal('ToolboxModal'));
      });
      const u3 = await listen<ToolboxLogEntry>('toolbox-ftp-log', (e) => {
        if (!active) return;
        setFtpStatus((prev) =>
          prev
            ? { ...prev, logs: [...prev.logs.slice(-249), e.payload] }
            : prev
        );
        invoke<FtpServerStatus>('toolbox_ftp_status').then((st) => {
          if (active) {
            setFtpStatus(st);
            refreshDirFiles(st.root_dir, setFtpFiles);
          }
        }).catch(ignoreNonFatal('ToolboxModal'));
      });
      const u4 = await listen<SyslogEntry>('toolbox-syslog-entry', (e) => {
        if (!active || syslogPausedRef.current) return;
        setSyslogStatus((prev) =>
          prev
            ? {
                ...prev,
                total_received: prev.total_received + 1,
                entries: [...prev.entries.slice(-999), e.payload],
              }
            : prev
        );
      });
      const u5 = await listen<SshTunnelInfo>('toolbox-tunnel-update', (e) => {
        if (!active) return;
        setTunnels((prev) => prev.map((t) => (t.id === e.payload.id ? e.payload : t)));
        syncSummary();
      });
      if (active) {
        unlisteners.push(u1, u2, u3, u4, u5);
      } else {
        u1(); u2(); u3(); u4(); u5();
      }
    })();

    return () => {
      active = false;
      unlisteners.forEach((u) => u());
    };
  }, [isOpen, refreshDirFiles, syncSummary]);

  const handleBrowseDir = async (onPick: (dir: string) => void) => {
    try {
      const picked = await invoke<string | null>('toolbox_pick_directory', {
        title: t('toolbox_root_dir'),
      });
      if (picked) {
        onPick(picked);
      }
    } catch (nonFatalErr) { reportNonFatalError('ToolboxModal', nonFatalErr); }
  };

  const handleOpenFolder = async (dir: string) => {
    if (!dir) return;
    try {
      await invoke('open_path_in_os', { path: dir });
    } catch (nonFatalErr) { reportNonFatalError('ToolboxModal', nonFatalErr); }
  };

  // Server toggle handlers
  const handleToggleTftp = async () => {
    setErrorBanner(null);
    setTftpBusy(true);
    try {
      if (tftpStatus?.running) {
        const st = await invoke<TftpStatus>('toolbox_tftp_stop');
        setTftpStatus(st);
      } else {
        const p = Math.max(1, Math.min(65535, parseInt(tftpPort, 10) || 69));
        setTftpPort(String(p));
        const st = await invoke<TftpStatus>('toolbox_tftp_start', {
          config: {
            bind_ip: tftpBindIp,
            port: p,
            root_dir: tftpRootDir,
            allow_write: tftpAllowWrite,
            allow_overwrite: tftpAllowOverwrite,
          },
        });
        setTftpStatus(st);
        refreshDirFiles(st.root_dir, setTftpFiles);
      }
      await syncSummary();
    } catch (err: unknown) {
      setErrorBanner(getErrorMessage(err));
    } finally {
      setTftpBusy(false);
    }
  };

  const handleToggleHttp = async () => {
    setErrorBanner(null);
    setHttpBusy(true);
    try {
      if (httpStatus?.running) {
        const st = await invoke<HttpServerStatus>('toolbox_http_stop');
        setHttpStatus(st);
      } else {
        const p = Math.max(1, Math.min(65535, parseInt(httpPort, 10) || 8080));
        setHttpPort(String(p));
        const st = await invoke<HttpServerStatus>('toolbox_http_start', {
          config: {
            bind_ip: httpBindIp,
            port: p,
            root_dir: httpRootDir,
            allow_upload: httpAllowUpload,
            username: httpUser.trim() || null,
            password: httpPass || null,
          },
        });
        setHttpStatus(st);
        refreshDirFiles(st.root_dir, setHttpFiles);
      }
      await syncSummary();
    } catch (err: unknown) {
      setErrorBanner(getErrorMessage(err));
    } finally {
      setHttpBusy(false);
    }
  };

  const handleToggleFtp = async () => {
    setErrorBanner(null);
    setFtpBusy(true);
    try {
      if (ftpStatus?.running) {
        const st = await invoke<FtpServerStatus>('toolbox_ftp_stop');
        setFtpStatus(st);
      } else {
        const p = Math.max(1, Math.min(65535, parseInt(ftpPort, 10) || 2121));
        setFtpPort(String(p));
        const st = await invoke<FtpServerStatus>('toolbox_ftp_start', {
          config: {
            bind_ip: ftpBindIp,
            advertise_ip: ftpAdvIp.trim() || primaryLanIp,
            port: p,
            root_dir: ftpRootDir,
            allow_write: ftpAllowWrite,
            allow_anonymous: ftpAllowAnon,
            username: ftpUser.trim() || null,
            password: ftpPass || null,
          },
        });
        setFtpStatus(st);
        refreshDirFiles(st.root_dir, setFtpFiles);
      }
      await syncSummary();
    } catch (err: unknown) {
      setErrorBanner(getErrorMessage(err));
    } finally {
      setFtpBusy(false);
    }
  };

  const handleToggleSyslog = async () => {
    setErrorBanner(null);
    setSyslogBusy(true);
    try {
      if (syslogStatus?.running) {
        const st = await invoke<SyslogStatus>('toolbox_syslog_stop');
        setSyslogStatus(st);
      } else {
        const p = Math.max(1, Math.min(65535, parseInt(syslogPort, 10) || 514));
        setSyslogPort(String(p));
        const st = await invoke<SyslogStatus>('toolbox_syslog_start', {
          config: {
            bind_ip: syslogBindIp,
            port: p,
          },
        });
        setSyslogStatus(st);
      }
      await syncSummary();
    } catch (err: unknown) {
      setErrorBanner(getErrorMessage(err));
    } finally {
      setSyslogBusy(false);
    }
  };

  const handleClearSyslog = async () => {
    try {
      const st = await invoke<SyslogStatus>('toolbox_syslog_clear');
      setSyslogStatus(st);
    } catch (nonFatalErr) { reportNonFatalError('ToolboxModal', nonFatalErr); }
  };

  const handleCreateTunnel = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    setTunBusy(true);
    try {
      const sp = Math.max(1, Math.min(65535, parseInt(tunSshPort, 10) || 22));
      const bp = Math.max(1, Math.min(65535, parseInt(tunBindPort, 10) || 1080));
      const tp = tunMode === 'dynamic' ? null : Math.max(1, Math.min(65535, parseInt(tunTargetPort, 10) || 80));
      const info = await invoke<SshTunnelInfo>('toolbox_tunnel_start', {
        spec: {
          id: null,
          name: tunName.trim() || `${tunMode.toUpperCase()} :${bp}`,
          mode: tunMode,
          ssh_host: tunSshHost.trim(),
          ssh_port: sp,
          ssh_user: tunSshUser.trim(),
          ssh_password: tunSshPass || null,
          ssh_key_path: tunSshKey.trim() || null,
          jump_host: tunJumpHost.trim() || null,
          bind_host: tunBindHost.trim() || '127.0.0.1',
          bind_port: bp,
          target_host: tunMode === 'dynamic' ? null : (tunTargetHost.trim() || '127.0.0.1'),
          target_port: tp,
        },
      });
      setTunnels((prev) => [info, ...prev.filter((t) => t.id !== info.id)]);
      await syncSummary();
    } catch (err: unknown) {
      setErrorBanner(getErrorMessage(err));
    } finally {
      setTunBusy(false);
    }
  };

  const handleStopTunnel = async (id: string) => {
    try {
      const list = await invoke<SshTunnelInfo[]>('toolbox_tunnel_stop', { id });
      setTunnels(list || []);
      await syncSummary();
    } catch (nonFatalErr) { reportNonFatalError('ToolboxModal', nonFatalErr); }
  };

  const handleRunDiag = async () => {
    setErrorBanner(null);
    setDiagRunning(true);
    try {
      if (diagMode === 'tcp') {
        const res = await invoke<PortProbeResult[]>('toolbox_probe_ports', {
          host: diagHost,
          portsSpec: diagPorts,
          timeoutMs: 1500,
        });
        setPortResults(res || []);
      } else if (diagMode === 'subnet') {
        const res = await invoke<SubnetHostResult[]>('toolbox_scan_subnet', {
          cidr: diagCidr,
          timeoutMs: 450,
        });
        setSubnetResults(res || []);
      } else if (diagMode === 'dns') {
        const res = await invoke<DnsLookupResult>('toolbox_dns_lookup', { host: diagHost });
        setDnsResult(res);
      } else if (diagMode === 'http') {
        const res = await invoke<HttpCheckResult>('toolbox_http_check', {
          url: diagUrl,
          timeoutMs: 6000,
        });
        setHttpCheckResult(res);
      } else if (diagMode === 'ssl') {
        const parsedPort = diagSslPort.trim()
          ? Math.max(1, Math.min(65535, parseInt(diagSslPort, 10) || 443))
          : null;
        const res = await invoke<SslCertInfo>('toolbox_inspect_ssl_cert', {
          host: diagSslHost,
          port: parsedPort,
          timeoutMs: 7000,
        });
        setSslCertResult(res);
      } else {
        const res = await invoke<DomainInfoResult>('toolbox_domain_info', {
          domain: diagDomain,
        });
        setDomainInfoResult(res);
      }
    } catch (err: unknown) {
      setErrorBanner(getErrorMessage(err));
    } finally {
      setDiagRunning(false);
    }
  };

  // Pure-frontend calculations
  const subnetInfo = useMemo(() => calculateSubnet(cidrInput), [cidrInput]);
  const splitRows = useMemo(
    () => (subnetInfo && splitTargetPrefix > subnetInfo.prefix ? splitSubnet(subnetInfo, splitTargetPrefix, 32) : []),
    [subnetInfo, splitTargetPrefix]
  );
  const macInfo = useMemo(() => convertMacAddress(macInput), [macInput]);
  const cronRuns = useMemo(() => computeNextCronRuns(cronInput, 5), [cronInput]);

  const runCodec = (direction: 'encode' | 'decode') => {
    setCodecErr(null);
    try {
      if (codecKind === 'base64') {
        setCodecOutput(direction === 'encode' ? encodeBase64Utf8(codecInput) : decodeBase64Utf8(codecInput));
      } else if (codecKind === 'url') {
        setCodecOutput(direction === 'encode' ? encodeURIComponent(codecInput) : decodeURIComponent(codecInput));
      } else if (codecKind === 'hex') {
        setCodecOutput(direction === 'encode' ? textToHex(codecInput) : hexToText(codecInput));
      } else if (codecKind === 'json') {
        const parsed = JSON.parse(codecInput);
        setCodecOutput(direction === 'encode' ? JSON.stringify(parsed, null, 2) : JSON.stringify(parsed));
      }
    } catch (err: unknown) {
      setCodecErr(getErrorMessage(err));
    }
  };

  const filteredSyslog = useMemo(() => {
    const list = syslogStatus?.entries || [];
    const kw = syslogFilter.trim().toLowerCase();
    return list
      .filter((e) => e.severity <= syslogMinSev)
      .filter((e) => !kw || e.source_ip.toLowerCase().includes(kw) || e.message.toLowerCase().includes(kw) || e.facility.toLowerCase().includes(kw))
      .slice()
      .reverse();
  }, [syslogStatus, syslogFilter, syslogMinSev]);

  if (!isOpen) return null;

  const activeTunnelsCount = tunnels.filter((x) => x.status === 'running').length;

  const navItems: Array<{
    id: ToolboxTab;
    label: string;
    icon: React.ReactNode;
    running?: boolean;
    badge?: number;
  }> = [
    { id: 'tftp', label: t('toolbox_tab_tftp'), icon: <UploadCloud className="w-4 h-4" />, running: Boolean(tftpStatus?.running) },
    { id: 'http', label: t('toolbox_tab_http'), icon: <Globe className="w-4 h-4" />, running: Boolean(httpStatus?.running) },
    { id: 'ftp', label: t('toolbox_tab_ftp'), icon: <Server className="w-4 h-4" />, running: Boolean(ftpStatus?.running) },
    { id: 'syslog', label: t('toolbox_tab_syslog'), icon: <Radio className="w-4 h-4" />, running: Boolean(syslogStatus?.running) },
    { id: 'tunnels', label: t('toolbox_tab_tunnels'), icon: <ArrowLeftRight className="w-4 h-4" />, badge: activeTunnelsCount || undefined },
    { id: 'netdiag', label: t('toolbox_tab_netdiag'), icon: <Activity className="w-4 h-4" /> },
    { id: 'calc', label: t('toolbox_tab_calc'), icon: <Calculator className="w-4 h-4" /> },
  ];

  const renderLogList = (logs: ToolboxLogEntry[]) => (
    <div className="rounded-xl border border-slate-800/80 bg-[#070b14] overflow-hidden">
      <div className="px-3 py-1.5 border-b border-slate-800/80 bg-slate-900/60 flex items-center justify-between text-[11px] text-slate-400">
        <span className="font-semibold">{t('toolbox_logs_title')}</span>
        <span className="font-mono text-[10px]">{logs.length}</span>
      </div>
      <div className="max-h-40 overflow-y-auto p-2 space-y-1 font-mono text-[11px] custom-scrollbar select-text">
        {logs.length === 0 ? (
          <div className="py-4 text-center text-slate-500 font-sans text-xs">{t('toolbox_logs_empty')}</div>
        ) : (
          logs
            .slice()
            .reverse()
            .map((log) => (
              <div key={log.id} className="flex items-start gap-2 leading-snug">
                <span className="text-slate-500 flex-shrink-0">[{log.timestamp}]</span>
                <span className="text-sky-400 flex-shrink-0">{log.peer}</span>
                <span
                  className={
                    log.level === 'success'
                      ? 'text-emerald-400'
                      : log.level === 'error'
                      ? 'text-rose-400'
                      : log.level === 'warn'
                      ? 'text-amber-300'
                      : 'text-slate-300'
                  }
                >
                  {log.message}
                </span>
              </div>
            ))
        )}
      </div>
    </div>
  );

  const renderFileList = (files: ToolboxDirFile[], dir: string, onRefresh: () => void) => (
    <div className="rounded-xl border border-slate-800/80 bg-[#070b14] overflow-hidden">
      <div className="px-3 py-1.5 border-b border-slate-800/80 bg-slate-900/60 flex items-center justify-between text-[11px] text-slate-400">
        <span className="font-semibold">{t('toolbox_dir_files')} ({files.length})</span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleOpenFolder(dir)}
            className="px-1.5 py-0.5 rounded hover:bg-slate-800 text-slate-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
          >
            <FolderOpen className="w-3 h-3" />
            <span>{t('toolbox_open_folder')}</span>
          </button>
          <button
            type="button"
            onClick={onRefresh}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
          </button>
        </div>
      </div>
      <div className="max-h-32 overflow-y-auto divide-y divide-slate-800/50 font-mono text-[11px] custom-scrollbar">
        {files.length === 0 ? (
          <div className="py-4 text-center text-slate-500 font-sans text-xs">{t('toolbox_dir_empty')}</div>
        ) : (
          files.slice(0, 40).map((f) => (
            <div key={f.name} className="px-3 py-1 flex items-center justify-between gap-2 hover:bg-slate-900/60">
              <div className="flex items-center gap-1.5 min-w-0">
                {f.is_dir ? (
                  <Folder className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                )}
                <span className={`truncate ${f.is_dir ? 'text-cyan-300 font-medium' : 'text-slate-200'}`}>{f.name}</span>
              </div>
              <span className="text-slate-500 flex-shrink-0">{f.is_dir ? 'DIR' : formatBytes(f.size)}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );

  const renderQuickCommandRow = (id: string, label: string, cmd: string) => (
    <div key={id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-800/80">
      <div className="min-w-0 flex-1">
        <span className="text-[10px] text-indigo-300 font-semibold mr-2">{label}</span>
        <code className="text-[11px] font-mono text-cyan-300 break-all select-text">{cmd}</code>
      </div>
      <button
        type="button"
        onClick={() => copyText(id, cmd)}
        className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white flex-shrink-0 cursor-pointer"
        title={t('copy')}
      >
        {copiedKey === id ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
    </div>
  );

  const renderBindIpSelect = (val: string, onChange: (v: string) => void, disabled: boolean) => (
    <div className="flex items-center gap-1">
      <select
        value={val}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
      >
        {localIps.map((item) => (
          <option key={item.ip} value={item.ip}>
            {item.label}
          </option>
        ))}
        {!localIps.some((i) => i.ip === val) && <option value={val}>{val}</option>}
      </select>
      <button
        type="button"
        onClick={refreshLocalIps}
        className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-slate-400 hover:text-cyan-300 cursor-pointer"
        title={t('toolbox_refresh_ips')}
      >
        <RefreshCw className="w-3.5 h-3.5" />
      </button>
    </div>
  );

  const tftpIp = effectiveDisplayIp(tftpBindIp);
  const httpIp = effectiveDisplayIp(httpBindIp);
  const ftpIp = ftpAdvIp.trim() || effectiveDisplayIp(ftpBindIp);
  const syslogIp = effectiveDisplayIp(syslogBindIp);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-4 animate-in fade-in"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[1040px] max-w-[96vw] h-[720px] max-h-[90vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden ${
          theme.isLight ? 'bg-white border-slate-300 text-slate-900' : 'bg-[#0c1220] border-slate-800/90 text-slate-100'
        }`}
      >
        {/* Top Modal Header */}
        <div className="h-14 px-5 border-b border-slate-800/80 flex items-center justify-between flex-shrink-0 bg-[#090f1d]">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-500 to-sky-500 flex items-center justify-center text-white shadow-md shadow-indigo-500/20">
              <Wrench className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white">{t('toolbox_title')}</h2>
              <p className="text-[11px] text-slate-400">{t('toolbox_subtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer"
            title={t('close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Two-Column Body */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          {/* Left Navigation Rail */}
          <div className="w-52 border-r border-slate-800/80 bg-[#080d18] p-2.5 space-y-1 flex-shrink-0 overflow-y-auto select-none">
            {navItems.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.id);
                    setErrorBanner(null);
                  }}
                  className={`w-full px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs font-medium transition-all cursor-pointer ${
                    isActive
                      ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/40 shadow-xs'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 border border-transparent'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className={isActive ? 'text-cyan-400' : 'text-slate-500'}>{item.icon}</span>
                    <span className="truncate">{item.label}</span>
                  </div>
                  {item.running && (
                    <span className="w-2 h-2 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)] animate-pulse flex-shrink-0" />
                  )}
                  {item.badge !== undefined && item.badge > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[10px] font-mono">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Right Detail Panel */}
          <div className="flex-1 min-w-0 overflow-y-auto p-5 space-y-4 custom-scrollbar">
            {errorBanner && (
              <div className="p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-300 text-xs flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 text-rose-400 flex-shrink-0" />
                  <span className="break-all">{errorBanner}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setErrorBanner(null)}
                  className="p-0.5 hover:bg-rose-900/50 rounded cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* ================= 1. TFTP SERVER ================= */}
            {activeTab === 'tftp' && (
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-white">{t('toolbox_tab_tftp')}</h3>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                          tftpStatus?.running
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                            : 'bg-slate-800/80 text-slate-400 border-slate-700'
                        }`}
                      >
                        {tftpStatus?.running ? t('toolbox_status_running') : t('toolbox_status_stopped')}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">{t('toolbox_tftp_desc')}</p>
                  </div>
                  <button
                    type="button"
                    disabled={tftpBusy}
                    onClick={handleToggleTftp}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer flex-shrink-0 ${
                      tftpStatus?.running
                        ? 'bg-rose-600 hover:bg-rose-500 text-white'
                        : 'bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white shadow-md shadow-indigo-600/20'
                    }`}
                  >
                    {tftpBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : tftpStatus?.running ? (
                      <Square className="w-3.5 h-3.5 fill-current" />
                    ) : (
                      <Play className="w-3.5 h-3.5 fill-current" />
                    )}
                    <span>{tftpStatus?.running ? t('toolbox_stop') : t('toolbox_start')}</span>
                  </button>
                </div>

                {/* Config Card */}
                <div className="p-3.5 rounded-xl border border-slate-800/80 bg-slate-900/40 space-y-3">
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-2">
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_bind_ip')}</label>
                      {renderBindIpSelect(tftpBindIp, setTftpBindIp, Boolean(tftpStatus?.running))}
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_port')}</label>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        disabled={Boolean(tftpStatus?.running)}
                        value={tftpPort}
                        placeholder="69"
                        onChange={(e) => setTftpPort(e.target.value.replace(/[^\d]/g, ''))}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_root_dir')}</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        disabled={Boolean(tftpStatus?.running)}
                        value={tftpRootDir}
                        onChange={(e) => setTftpRootDir(e.target.value)}
                        className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                      />
                      <button
                        type="button"
                        disabled={Boolean(tftpStatus?.running)}
                        onClick={() =>
                          handleBrowseDir((dir) => {
                            setTftpRootDir(dir);
                            refreshDirFiles(dir, setTftpFiles);
                          })
                        }
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <FolderSearch className="w-3.5 h-3.5 text-cyan-400" />
                        <span>{t('toolbox_browse')}</span>
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center gap-5 pt-1 text-xs text-slate-300">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={Boolean(tftpStatus?.running)}
                        checked={tftpAllowWrite}
                        onChange={(e) => setTftpAllowWrite(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-800 text-indigo-500"
                      />
                      <span>{t('toolbox_allow_write')}</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={Boolean(tftpStatus?.running) || !tftpAllowWrite}
                        checked={tftpAllowOverwrite}
                        onChange={(e) => setTftpAllowOverwrite(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-800 text-indigo-500"
                      />
                      <span>{t('toolbox_allow_overwrite')}</span>
                    </label>
                  </div>
                </div>

                {/* Stats */}
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="p-2.5 rounded-xl border border-slate-800/80 bg-[#080d18]">
                    <div className="text-[10px] text-slate-500">{t('toolbox_stats_sent')}</div>
                    <div className="text-sm font-mono font-bold text-cyan-300 mt-0.5">{tftpStatus?.files_sent ?? 0}</div>
                  </div>
                  <div className="p-2.5 rounded-xl border border-slate-800/80 bg-[#080d18]">
                    <div className="text-[10px] text-slate-500">{t('toolbox_stats_received')}</div>
                    <div className="text-sm font-mono font-bold text-emerald-400 mt-0.5">{tftpStatus?.files_received ?? 0}</div>
                  </div>
                  <div className="p-2.5 rounded-xl border border-slate-800/80 bg-[#080d18]">
                    <div className="text-[10px] text-slate-500">{t('toolbox_stats_bytes')}</div>
                    <div className="text-sm font-mono font-bold text-amber-300 mt-0.5">{formatBytes(tftpStatus?.bytes_transferred ?? 0)}</div>
                  </div>
                </div>

                {/* Switch Quick Commands */}
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-400">{t('toolbox_quick_cmds')}</div>
                  <div className="space-y-1.5">
                    {renderQuickCommandRow('tftp-hw-put', 'Huawei / H3C (Export)', `tftp ${tftpIp} put vrpcfg.zip`)}
                    {renderQuickCommandRow('tftp-hw-get', 'Huawei / H3C (Import)', `tftp ${tftpIp} get firmware.bin`)}
                    {renderQuickCommandRow('tftp-cisco', 'Cisco IOS', `copy running-config tftp://${tftpIp}/switch-backup.cfg`)}
                    {renderQuickCommandRow('tftp-ruijie', 'Ruijie', `copy running-config tftp://${tftpIp}/config.text`)}
                  </div>
                </div>

                {renderFileList(tftpFiles, tftpRootDir, () => refreshDirFiles(tftpRootDir, setTftpFiles))}
                {renderLogList(tftpStatus?.logs || [])}
              </div>
            )}

            {/* ================= 2. HTTP FILE SHARE ================= */}
            {activeTab === 'http' && (
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-white">{t('toolbox_tab_http')}</h3>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                          httpStatus?.running
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                            : 'bg-slate-800/80 text-slate-400 border-slate-700'
                        }`}
                      >
                        {httpStatus?.running ? t('toolbox_status_running') : t('toolbox_status_stopped')}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">{t('toolbox_http_desc')}</p>
                  </div>
                  <button
                    type="button"
                    disabled={httpBusy}
                    onClick={handleToggleHttp}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer flex-shrink-0 ${
                      httpStatus?.running
                        ? 'bg-rose-600 hover:bg-rose-500 text-white'
                        : 'bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white shadow-md shadow-indigo-600/20'
                    }`}
                  >
                    {httpBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : httpStatus?.running ? <Square className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                    <span>{httpStatus?.running ? t('toolbox_stop') : t('toolbox_start')}</span>
                  </button>
                </div>

                <div className="p-3.5 rounded-xl border border-slate-800/80 bg-slate-900/40 space-y-3">
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-2">
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_bind_ip')}</label>
                      {renderBindIpSelect(httpBindIp, setHttpBindIp, Boolean(httpStatus?.running))}
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_port')}</label>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        disabled={Boolean(httpStatus?.running)}
                        value={httpPort}
                        placeholder="8080"
                        onChange={(e) => setHttpPort(e.target.value.replace(/[^\d]/g, ''))}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_root_dir')}</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        disabled={Boolean(httpStatus?.running)}
                        value={httpRootDir}
                        onChange={(e) => setHttpRootDir(e.target.value)}
                        className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                      />
                      <button
                        type="button"
                        disabled={Boolean(httpStatus?.running)}
                        onClick={() =>
                          handleBrowseDir((dir) => {
                            setHttpRootDir(dir);
                            refreshDirFiles(dir, setHttpFiles);
                          })
                        }
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <FolderSearch className="w-3.5 h-3.5 text-cyan-400" />
                        <span>{t('toolbox_browse')}</span>
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_auth_user')} ({t('toolbox_auth_optional')})</label>
                      <input
                        type="text"
                        disabled={Boolean(httpStatus?.running)}
                        value={httpUser}
                        onChange={(e) => setHttpUser(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 disabled:opacity-50"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_auth_pass')}</label>
                      <input
                        type="password"
                        disabled={Boolean(httpStatus?.running)}
                        value={httpPass}
                        onChange={(e) => setHttpPass(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 disabled:opacity-50"
                      />
                    </div>
                  </div>

                  <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={Boolean(httpStatus?.running)}
                      checked={httpAllowUpload}
                      onChange={(e) => setHttpAllowUpload(e.target.checked)}
                      className="rounded border-slate-600 bg-slate-800 text-indigo-500"
                    />
                    <span>{t('toolbox_allow_upload')}</span>
                  </label>
                </div>

                <div className="grid grid-cols-3 gap-2.5">
                  <div className="p-2.5 rounded-xl border border-slate-800/80 bg-[#080d18]">
                    <div className="text-[10px] text-slate-500">{t('toolbox_stats_requests')}</div>
                    <div className="text-sm font-mono font-bold text-cyan-300 mt-0.5">{httpStatus?.requests_served ?? 0}</div>
                  </div>
                  <div className="p-2.5 rounded-xl border border-slate-800/80 bg-[#080d18]">
                    <div className="text-[10px] text-slate-500">{t('toolbox_stats_sent')}</div>
                    <div className="text-sm font-mono font-bold text-emerald-400 mt-0.5">{formatBytes(httpStatus?.bytes_sent ?? 0)}</div>
                  </div>
                  <div className="p-2.5 rounded-xl border border-slate-800/80 bg-[#080d18]">
                    <div className="text-[10px] text-slate-500">{t('toolbox_stats_received')}</div>
                    <div className="text-sm font-mono font-bold text-amber-300 mt-0.5">{formatBytes(httpStatus?.bytes_received ?? 0)}</div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-400">{t('toolbox_quick_cmds')}</div>
                  <div className="space-y-1.5">
                    {renderQuickCommandRow('http-url', 'Browser URL', `http://${httpIp}:${httpPort || '8080'}/`)}
                    {renderQuickCommandRow('http-dl', 'Linux Download', `curl -O http://${httpIp}:${httpPort || '8080'}/filename.tar.gz`)}
                    {renderQuickCommandRow('http-ul', 'Linux Upload (PUT)', `curl -T local.log http://${httpIp}:${httpPort || '8080'}/local.log`)}
                  </div>
                </div>

                {renderFileList(httpFiles, httpRootDir, () => refreshDirFiles(httpRootDir, setHttpFiles))}
                {renderLogList(httpStatus?.logs || [])}
              </div>
            )}

            {/* ================= 3. FTP SERVER ================= */}
            {activeTab === 'ftp' && (
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-white">{t('toolbox_tab_ftp')}</h3>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                          ftpStatus?.running
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                            : 'bg-slate-800/80 text-slate-400 border-slate-700'
                        }`}
                      >
                        {ftpStatus?.running ? t('toolbox_status_running') : t('toolbox_status_stopped')}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">{t('toolbox_ftp_desc')}</p>
                  </div>
                  <button
                    type="button"
                    disabled={ftpBusy}
                    onClick={handleToggleFtp}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer flex-shrink-0 ${
                      ftpStatus?.running
                        ? 'bg-rose-600 hover:bg-rose-500 text-white'
                        : 'bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white shadow-md shadow-indigo-600/20'
                    }`}
                  >
                    {ftpBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : ftpStatus?.running ? <Square className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                    <span>{ftpStatus?.running ? t('toolbox_stop') : t('toolbox_start')}</span>
                  </button>
                </div>

                <div className="p-3.5 rounded-xl border border-slate-800/80 bg-slate-900/40 space-y-3">
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_bind_ip')}</label>
                      {renderBindIpSelect(ftpBindIp, setFtpBindIp, Boolean(ftpStatus?.running))}
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_adv_ip')}</label>
                      <input
                        type="text"
                        disabled={Boolean(ftpStatus?.running)}
                        value={ftpAdvIp}
                        placeholder={primaryLanIp}
                        onChange={(e) => setFtpAdvIp(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 disabled:opacity-50"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_port')}</label>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        disabled={Boolean(ftpStatus?.running)}
                        value={ftpPort}
                        placeholder="2121"
                        onChange={(e) => setFtpPort(e.target.value.replace(/[^\d]/g, ''))}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 disabled:opacity-50"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_root_dir')}</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        disabled={Boolean(ftpStatus?.running)}
                        value={ftpRootDir}
                        onChange={(e) => setFtpRootDir(e.target.value)}
                        className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 disabled:opacity-50"
                      />
                      <button
                        type="button"
                        disabled={Boolean(ftpStatus?.running)}
                        onClick={() =>
                          handleBrowseDir((dir) => {
                            setFtpRootDir(dir);
                            refreshDirFiles(dir, setFtpFiles);
                          })
                        }
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <FolderSearch className="w-3.5 h-3.5 text-cyan-400" />
                        <span>{t('toolbox_browse')}</span>
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_auth_user')}</label>
                      <input
                        type="text"
                        disabled={Boolean(ftpStatus?.running)}
                        value={ftpUser}
                        onChange={(e) => setFtpUser(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 disabled:opacity-50"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_auth_pass')}</label>
                      <input
                        type="password"
                        disabled={Boolean(ftpStatus?.running)}
                        value={ftpPass}
                        onChange={(e) => setFtpPass(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 disabled:opacity-50"
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-5 text-xs text-slate-300">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={Boolean(ftpStatus?.running)}
                        checked={ftpAllowWrite}
                        onChange={(e) => setFtpAllowWrite(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-800 text-indigo-500"
                      />
                      <span>{t('toolbox_allow_write')}</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={Boolean(ftpStatus?.running)}
                        checked={ftpAllowAnon}
                        onChange={(e) => setFtpAllowAnon(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-800 text-indigo-500"
                      />
                      <span>{t('toolbox_allow_anonymous')}</span>
                    </label>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-400">{t('toolbox_quick_cmds')}</div>
                  {renderQuickCommandRow('ftp-sw', 'Huawei / H3C / Linux', `ftp ${ftpIp} ${ftpPort || '2121'}`)}
                </div>

                {renderFileList(ftpFiles, ftpRootDir, () => refreshDirFiles(ftpRootDir, setFtpFiles))}
                {renderLogList(ftpStatus?.logs || [])}
              </div>
            )}

            {/* ================= 4. SYSLOG RECEIVER ================= */}
            {activeTab === 'syslog' && (
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-white">{t('toolbox_tab_syslog')}</h3>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                          syslogStatus?.running
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                            : 'bg-slate-800/80 text-slate-400 border-slate-700'
                        }`}
                      >
                        {syslogStatus?.running ? t('toolbox_status_running') : t('toolbox_status_stopped')}
                      </span>
                      <span className="text-[11px] font-mono text-slate-400">
                        {t('toolbox_syslog_total')}: {syslogStatus?.total_received ?? 0}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">{t('toolbox_syslog_desc')}</p>
                  </div>
                  <button
                    type="button"
                    disabled={syslogBusy}
                    onClick={handleToggleSyslog}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer flex-shrink-0 ${
                      syslogStatus?.running
                        ? 'bg-rose-600 hover:bg-rose-500 text-white'
                        : 'bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white'
                    }`}
                  >
                    {syslogBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : syslogStatus?.running ? <Square className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                    <span>{syslogStatus?.running ? t('toolbox_stop') : t('toolbox_start')}</span>
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-3 p-3 rounded-xl border border-slate-800/80 bg-slate-900/40">
                  <div className="col-span-2">
                    <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_bind_ip')}</label>
                    {renderBindIpSelect(syslogBindIp, setSyslogBindIp, Boolean(syslogStatus?.running))}
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_port')}</label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      disabled={Boolean(syslogStatus?.running)}
                      value={syslogPort}
                      placeholder="514"
                      onChange={(e) => setSyslogPort(e.target.value.replace(/[^\d]/g, ''))}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 disabled:opacity-50"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  {renderQuickCommandRow('sys-hw', 'Huawei / H3C', `info-center loghost ${syslogIp} port ${syslogPort || '514'}`)}
                  {renderQuickCommandRow('sys-cisco', 'Cisco IOS', `logging host ${syslogIp} transport udp port ${syslogPort || '514'}`)}
                </div>

                {/* Filter Toolbar */}
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2" />
                    <input
                      type="text"
                      value={syslogFilter}
                      onChange={(e) => setSyslogFilter(e.target.value)}
                      placeholder={t('toolbox_syslog_filter_placeholder')}
                      className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <select
                    value={syslogMinSev}
                    onChange={(e) => setSyslogMinSev(Number(e.target.value))}
                    className="px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs text-slate-200"
                  >
                    <option value={7}>{t('toolbox_syslog_all_levels')}</option>
                    <option value={6}>INFO+</option>
                    <option value={4}>WARN+</option>
                    <option value={3}>ERROR+</option>
                    <option value={2}>CRIT+</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => setSyslogPaused((p) => !p)}
                    className={`px-2.5 py-1.5 rounded-lg border text-xs flex items-center gap-1 cursor-pointer ${
                      syslogPaused
                        ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                        : 'bg-slate-900 border-slate-700 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    {syslogPaused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
                    <span>{syslogPaused ? t('toolbox_syslog_resume') : t('toolbox_syslog_pause')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleClearSyslog}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-slate-300 flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>{t('toolbox_syslog_clear')}</span>
                  </button>
                </div>

                <div className="rounded-xl border border-slate-800/80 bg-[#070b14] h-72 overflow-y-auto p-2.5 space-y-1 font-mono text-[11px] custom-scrollbar select-text">
                  {filteredSyslog.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-slate-500 font-sans text-xs">
                      {t('toolbox_syslog_empty')}
                    </div>
                  ) : (
                    filteredSyslog.map((entry) => {
                      const sevCls =
                        entry.severity <= 2
                          ? 'bg-rose-500/25 text-rose-300 border-rose-500/50 font-bold'
                          : entry.severity === 3
                          ? 'bg-rose-500/15 text-rose-400 border-rose-500/35'
                          : entry.severity === 4
                          ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                          : entry.severity <= 6
                          ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                          : 'bg-slate-800 text-slate-400 border-slate-700';
                      return (
                        <div key={entry.id} className="flex items-start gap-2 leading-snug hover:bg-slate-900/60 px-1.5 py-0.5 rounded">
                          <span className="text-slate-500 flex-shrink-0">{entry.timestamp}</span>
                          <span className="text-cyan-300 flex-shrink-0">{entry.source_ip}</span>
                          <span className={`px-1 rounded border text-[10px] flex-shrink-0 ${sevCls}`}>{entry.severity_label}</span>
                          <span className="text-purple-300 flex-shrink-0">[{entry.facility}]</span>
                          <span className="text-slate-200 break-all">{entry.message}</span>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* ================= 5. SSH PORT FORWARDING TUNNELS ================= */}
            {activeTab === 'tunnels' && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-white">{t('toolbox_tab_tunnels')}</h3>
                  <p className="text-xs text-slate-400 mt-1">{t('toolbox_tunnels_desc')}</p>
                </div>

                <form onSubmit={handleCreateTunnel} className="p-4 rounded-xl border border-slate-800/80 bg-slate-900/40 space-y-3">
                  {sshSessions.length > 0 && (
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_from_session')}</label>
                      <select
                        defaultValue=""
                        onChange={(e) => {
                          const s = sshSessions.find((x) => x.id === e.target.value);
                          if (!s) return;
                          setTunSshHost(s.host || '');
                          setTunSshPort(String(s.port || 22));
                          setTunSshUser(s.user || 'root');
                          setTunSshPass(s.password || '');
                          setTunSshKey(s.keyPath || '');
                          setTunJumpHost(s.jumpHost || '');
                          if (!tunName.trim()) setTunName(`${s.name} Tunnel`);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs text-slate-200"
                      >
                        <option value="">{t('toolbox_tunnel_select_session')}</option>
                        {sshSessions.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.user ? `${s.user}@` : ''}{s.host}:{s.port || 22})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_name')}</label>
                      <input
                        type="text"
                        value={tunName}
                        onChange={(e) => setTunName(e.target.value)}
                        placeholder="MySQL / SOCKS5"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs text-slate-200"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_mode')}</label>
                      <select
                        value={tunMode}
                        onChange={(e) => setTunMode(e.target.value as 'local' | 'remote' | 'dynamic')}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs text-slate-200"
                      >
                        <option value="local">{t('toolbox_tunnel_mode_local')}</option>
                        <option value="remote">{t('toolbox_tunnel_mode_remote')}</option>
                        <option value="dynamic">{t('toolbox_tunnel_mode_dynamic')}</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-4 gap-2.5">
                    <div className="col-span-2">
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_ssh_host')}</label>
                      <input
                        type="text"
                        required
                        value={tunSshHost}
                        onChange={(e) => setTunSshHost(e.target.value)}
                        placeholder="10.0.0.10"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_ssh_port')}</label>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={tunSshPort}
                        placeholder="22"
                        onChange={(e) => setTunSshPort(e.target.value.replace(/[^\d]/g, ''))}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_ssh_user')}</label>
                      <input
                        type="text"
                        value={tunSshUser}
                        onChange={(e) => setTunSshUser(e.target.value)}
                        placeholder="root"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_ssh_pass')}</label>
                      <input
                        type="password"
                        value={tunSshPass}
                        onChange={(e) => setTunSshPass(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_ssh_key')}</label>
                      <input
                        type="text"
                        value={tunSshKey}
                        onChange={(e) => setTunSshKey(e.target.value)}
                        placeholder="~/.ssh/id_rsa"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-4 gap-2.5">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_bind_host')}</label>
                      <input
                        type="text"
                        value={tunBindHost}
                        onChange={(e) => setTunBindHost(e.target.value)}
                        placeholder="127.0.0.1"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_bind_port')}</label>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        required
                        value={tunBindPort}
                        placeholder="13306"
                        onChange={(e) => setTunBindPort(e.target.value.replace(/[^\d]/g, ''))}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                    {tunMode !== 'dynamic' && (
                      <>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_target_host')}</label>
                          <input
                            type="text"
                            value={tunTargetHost}
                            onChange={(e) => setTunTargetHost(e.target.value)}
                            placeholder="127.0.0.1"
                            className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_tunnel_target_port')}</label>
                          <input
                            type="number"
                            min={1}
                            max={65535}
                            required
                            value={tunTargetPort}
                            placeholder="3306"
                            onChange={(e) => setTunTargetPort(e.target.value.replace(/[^\d]/g, ''))}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                          />
                        </div>
                      </>
                    )}
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={tunBusy}
                      className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      {tunBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                      <span>{t('toolbox_tunnel_create')}</span>
                    </button>
                  </div>
                </form>

                {/* Active Tunnels List */}
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-slate-300">
                    {t('toolbox_tunnel_active_list')} ({tunnels.length})
                  </div>
                  {tunnels.length === 0 ? (
                    <div className="p-6 rounded-xl border border-slate-800/80 bg-[#070b14] text-center text-xs text-slate-500">
                      {t('toolbox_tunnel_empty')}
                    </div>
                  ) : (
                    tunnels.map((tun) => (
                      <div
                        key={tun.id}
                        className="p-3 rounded-xl border border-slate-800/80 bg-[#080d18] flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            <span
                              className={`w-2 h-2 rounded-full ${
                                tun.status === 'running'
                                  ? 'bg-emerald-400 animate-pulse'
                                  : tun.status === 'error'
                                  ? 'bg-rose-400'
                                  : 'bg-slate-500'
                              }`}
                            />
                            <span className="text-xs font-semibold text-white">{tun.name}</span>
                            <span className="px-1.5 py-0.2 rounded bg-indigo-500/20 text-indigo-300 font-mono text-[10px] uppercase">
                              {tun.mode === 'local' ? '-L' : tun.mode === 'remote' ? '-R' : '-D SOCKS5'}
                            </span>
                            <span className="text-[10px] text-slate-500 font-mono">{tun.started_at}</span>
                          </div>
                          <div className="text-[11px] font-mono text-cyan-300 truncate">
                            {tun.mode === 'dynamic'
                              ? `socks5://${tun.bind_host}:${tun.bind_port}  ⇄  ${tun.ssh_user}@${tun.ssh_host}:${tun.ssh_port}`
                              : `${tun.bind_host}:${tun.bind_port}  →  ${tun.target_host}:${tun.target_port}  (via ${tun.ssh_user}@${tun.ssh_host}:${tun.ssh_port})`}
                          </div>
                          {tun.error && <div className="text-[11px] text-rose-400 break-all">{tun.error}</div>}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleStopTunnel(tun.id)}
                          className="px-2.5 py-1 rounded-lg bg-rose-950/60 hover:bg-rose-600 border border-rose-500/40 text-rose-300 hover:text-white text-xs flex items-center gap-1 cursor-pointer flex-shrink-0"
                        >
                          <Square className="w-3 h-3 fill-current" />
                          <span>{t('toolbox_stop')}</span>
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* ================= 6. NETWORK DIAGNOSTICS ================= */}
            {activeTab === 'netdiag' && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-white">{t('toolbox_tab_netdiag')}</h3>
                  <p className="text-xs text-slate-400 mt-1">{t('toolbox_netdiag_desc')}</p>
                </div>

                {/* Sub-mode pills */}
                <div className="flex items-center gap-1.5 flex-wrap">
                  {(
                    [
                      ['tcp', t('toolbox_diag_tcp')],
                      ['subnet', t('toolbox_diag_subnet')],
                      ['dns', t('toolbox_diag_dns')],
                      ['http', t('toolbox_diag_http')],
                      ['ssl', t('toolbox_diag_ssl')],
                      ['domain', t('toolbox_diag_domain')],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setDiagMode(id)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                        diagMode === id
                          ? 'bg-indigo-600 text-white border-indigo-500'
                          : 'bg-slate-900/70 text-slate-400 border-slate-800 hover:text-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="p-3.5 rounded-xl border border-slate-800/80 bg-slate-900/40 space-y-3">
                  {diagMode === 'tcp' && (
                    <div className="grid grid-cols-3 gap-3">
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_diag_host')}</label>
                        <input
                          type="text"
                          value={diagHost}
                          onChange={(e) => setDiagHost(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                        />
                      </div>
                      <div className="col-span-2">
                        <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_diag_ports')}</label>
                        <input
                          type="text"
                          value={diagPorts}
                          onChange={(e) => setDiagPorts(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                        />
                      </div>
                    </div>
                  )}

                  {diagMode === 'subnet' && (
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_diag_cidr')}</label>
                      <input
                        type="text"
                        value={diagCidr}
                        onChange={(e) => setDiagCidr(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                  )}

                  {diagMode === 'dns' && (
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_diag_host')}</label>
                      <input
                        type="text"
                        value={diagHost}
                        onChange={(e) => setDiagHost(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                  )}

                  {diagMode === 'http' && (
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_diag_url')}</label>
                      <input
                        type="text"
                        value={diagUrl}
                        onChange={(e) => setDiagUrl(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleRunDiag()}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                  )}

                  {diagMode === 'ssl' && (
                    <div className="grid grid-cols-4 gap-3">
                      <div className="col-span-3">
                        <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_diag_ssl_host')}</label>
                        <input
                          type="text"
                          value={diagSslHost}
                          onChange={(e) => setDiagSslHost(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && handleRunDiag()}
                          placeholder="github.com"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_diag_ssl_port')}</label>
                        <input
                          type="text"
                          inputMode="numeric"
                          value={diagSslPort}
                          onChange={(e) => setDiagSslPort(e.target.value.replace(/[^\d]/g, ''))}
                          onKeyDown={(e) => e.key === 'Enter' && handleRunDiag()}
                          placeholder="443"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                        />
                      </div>
                    </div>
                  )}

                  {diagMode === 'domain' && (
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_diag_domain_input')}</label>
                      <input
                        type="text"
                        value={diagDomain}
                        onChange={(e) => setDiagDomain(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleRunDiag()}
                        placeholder="github.com"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200"
                      />
                    </div>
                  )}

                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={diagRunning}
                      onClick={handleRunDiag}
                      className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {diagRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                      <span>{diagRunning ? t('toolbox_diag_running') : t('toolbox_diag_run')}</span>
                    </button>
                  </div>
                </div>

                {/* Diagnostic Output */}
                {diagMode === 'tcp' && portResults.length > 0 && (
                  <div className="rounded-xl border border-slate-800/80 bg-[#070b14] overflow-hidden">
                    <div className="max-h-72 overflow-y-auto divide-y divide-slate-800/60 font-mono text-xs custom-scrollbar">
                      {portResults.map((r) => (
                        <div key={r.port} className="px-3 py-1.5 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <span className="text-cyan-300 font-semibold w-14">:{r.port}</span>
                            <span className="text-purple-300 w-24 truncate">{r.service}</span>
                            <span
                              className={`px-1.5 py-0.2 rounded text-[10px] font-semibold ${
                                r.open
                                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                  : 'bg-slate-800 text-slate-500 border border-slate-700'
                              }`}
                            >
                              {r.open ? t('toolbox_diag_open') : t('toolbox_diag_closed')}
                            </span>
                            {r.banner && <span className="text-slate-400 text-[11px] truncate">{r.banner}</span>}
                          </div>
                          <span className="text-amber-300 text-[11px] flex-shrink-0">{r.latency_ms}ms</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {diagMode === 'subnet' && (
                  <div className="rounded-xl border border-slate-800/80 bg-[#070b14] overflow-hidden">
                    {subnetResults.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">{t('toolbox_diag_no_hosts')}</div>
                    ) : (
                      <div className="max-h-72 overflow-y-auto divide-y divide-slate-800/60 font-mono text-xs custom-scrollbar">
                        {subnetResults.map((h) => (
                          <div key={h.ip} className="px-3 py-2 flex items-center justify-between gap-3">
                            <div className="flex items-center gap-2.5 flex-wrap">
                              <span className="w-2 h-2 rounded-full bg-emerald-400" />
                              <span className="text-sky-300 font-semibold">{h.ip}</span>
                              {h.open_ports.map((p) => (
                                <span key={p} className="px-1.5 py-0.2 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[10px]">
                                  {p}
                                </span>
                              ))}
                            </div>
                            <span className="text-amber-300 text-[11px]">{h.latency_ms}ms</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {diagMode === 'dns' && dnsResult && (
                  <div className="p-4 rounded-xl border border-slate-800/80 bg-[#070b14] space-y-2.5 font-mono text-xs select-text">
                    <div className="flex items-center justify-between">
                      <span className="text-cyan-300 font-semibold">{dnsResult.host}</span>
                      <span className="text-amber-300">{dnsResult.latency_ms}ms</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {dnsResult.ipv4.map((ip) => (
                        <span key={ip} className="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/35 text-sky-300">
                          A: {ip}
                        </span>
                      ))}
                      {dnsResult.ipv6.map((ip) => (
                        <span key={ip} className="px-2 py-0.5 rounded bg-purple-500/15 border border-purple-500/35 text-purple-300">
                          AAAA: {ip}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {diagMode === 'http' && httpCheckResult && (
                  <div className="p-4 rounded-xl border border-slate-800/80 bg-[#070b14] space-y-2 font-mono text-xs select-text">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`px-2 py-0.5 rounded font-bold ${
                          httpCheckResult.ok
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                            : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                        }`}
                      >
                        {httpCheckResult.status_code ?? 'ERR'} {httpCheckResult.status_text}
                      </span>
                      <span className="text-amber-300">{httpCheckResult.latency_ms}ms</span>
                    </div>
                    <div className="text-slate-300 break-all">URL: {httpCheckResult.final_url}</div>
                    {httpCheckResult.server && <div className="text-slate-400">Server: {httpCheckResult.server}</div>}
                    {httpCheckResult.content_type && <div className="text-slate-400">Content-Type: {httpCheckResult.content_type}</div>}
                    {httpCheckResult.error && <div className="text-rose-400">{httpCheckResult.error}</div>}
                  </div>
                )}

                {diagMode === 'ssl' && sslCertResult && (
                  <div className="p-4 rounded-xl border border-slate-800/80 bg-[#070b14] space-y-3 text-xs select-text">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        {sslCertResult.error ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-semibold bg-rose-500/20 text-rose-300 border border-rose-500/40">
                            <ShieldAlert className="w-3.5 h-3.5" />
                            ERR
                          </span>
                        ) : sslCertResult.expired ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-semibold bg-rose-500/20 text-rose-300 border border-rose-500/40">
                            <ShieldAlert className="w-3.5 h-3.5" />
                            {t('toolbox_ssl_expired')}
                          </span>
                        ) : !sslCertResult.valid ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40">
                            <ShieldAlert className="w-3.5 h-3.5" />
                            {t('toolbox_ssl_invalid')}
                          </span>
                        ) : sslCertResult.expiring_soon ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40">
                            <ShieldAlert className="w-3.5 h-3.5" />
                            {t('toolbox_ssl_expiring_soon')}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                            <ShieldCheck className="w-3.5 h-3.5" />
                            {t('toolbox_ssl_valid')}
                          </span>
                        )}
                        <span className="font-mono text-cyan-300 font-semibold">
                          {sslCertResult.host}:{sslCertResult.port}
                        </span>
                        {!sslCertResult.error && (
                          <span
                            className={`px-2 py-0.5 rounded font-mono text-[11px] border ${
                              sslCertResult.days_remaining < 0
                                ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                : sslCertResult.days_remaining <= 30
                                ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                                : 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                            }`}
                          >
                            {sslCertResult.days_remaining < 0
                              ? t('toolbox_ssl_days_overdue', { days: Math.abs(sslCertResult.days_remaining) })
                              : t('toolbox_ssl_days_left', { days: sslCertResult.days_remaining })}
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-amber-300">{sslCertResult.latency_ms}ms</span>
                    </div>

                    {sslCertResult.error ? (
                      <div className="p-2.5 rounded-lg bg-rose-950/40 border border-rose-500/30 font-mono text-rose-300 break-all">
                        {sslCertResult.error}
                      </div>
                    ) : (
                      <div className="space-y-2.5 font-mono text-[11px]">
                        {sslCertResult.validation_error && (
                          <div className="p-2 rounded-lg bg-amber-950/40 border border-amber-500/30 text-amber-300">
                            {sslCertResult.validation_error}
                          </div>
                        )}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_ssl_subject')}</div>
                            <div className="text-emerald-300 font-semibold break-all">
                              {sslCertResult.common_name || sslCertResult.subject}
                            </div>
                            {sslCertResult.subject && sslCertResult.subject !== sslCertResult.common_name && (
                              <div className="text-slate-400 text-[10px] break-all mt-0.5">{sslCertResult.subject}</div>
                            )}
                          </div>
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_ssl_issuer')}</div>
                            <div className="text-sky-300 break-all">{sslCertResult.issuer}</div>
                          </div>
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_ssl_validity')}</div>
                            <div className="text-slate-200">{sslCertResult.not_before}</div>
                            <div className="text-amber-300">→ {sslCertResult.not_after}</div>
                          </div>
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_ssl_protocol')}</div>
                            <div className="text-purple-300">
                              {sslCertResult.tls_protocol} {sslCertResult.cipher_suite ? `· ${sslCertResult.cipher_suite}` : ''}
                            </div>
                            <div className="text-slate-400 text-[10px] mt-0.5 break-all">
                              {t('toolbox_ssl_serial')}: {sslCertResult.serial_number}
                              {sslCertResult.signature_algorithm ? ` (${sslCertResult.signature_algorithm})` : ''}
                            </div>
                          </div>
                        </div>

                        {sslCertResult.sha256_fingerprint && (
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_ssl_fingerprint')}</div>
                            <div className="text-slate-300 break-all">{sslCertResult.sha256_fingerprint}</div>
                          </div>
                        )}

                        {sslCertResult.san_list.length > 0 && (
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-1.5">
                              {t('toolbox_ssl_sans')} ({sslCertResult.san_list.length})
                            </div>
                            <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto custom-scrollbar">
                              {sslCertResult.san_list.map((san) => (
                                <span
                                  key={san}
                                  className="px-2 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/35 text-indigo-300"
                                >
                                  {san}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {sslCertResult.chain_subjects.length > 1 && (
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1">
                            <div className="text-[10px] text-slate-500">{t('toolbox_ssl_chain')}</div>
                            {sslCertResult.chain_subjects.map((sub, i) => (
                              <div key={i} className="text-slate-300 break-all">
                                <span className="text-slate-500 mr-1.5">#{i + 1}</span>
                                {sub}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {diagMode === 'domain' && domainInfoResult && (
                  <div className="p-4 rounded-xl border border-slate-800/80 bg-[#070b14] space-y-3 text-xs select-text">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <Globe className="w-4 h-4 text-cyan-400" />
                        <span className="font-mono text-cyan-300 font-semibold">{domainInfoResult.domain}</span>
                        {domainInfoResult.root_domain !== domainInfoResult.domain && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-mono text-[10px]">
                            root: {domainInfoResult.root_domain}
                          </span>
                        )}
                        <span className="px-2 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 font-mono text-[10px]">
                          {domainInfoResult.source}
                        </span>
                        {domainInfoResult.days_until_expiry != null && (
                          <span
                            className={`px-2 py-0.5 rounded font-mono text-[10px] border ${
                              domainInfoResult.days_until_expiry < 0
                                ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                : domainInfoResult.days_until_expiry <= 30
                                ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                                : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                            }`}
                          >
                            {domainInfoResult.days_until_expiry < 0
                              ? t('toolbox_ssl_days_overdue', { days: Math.abs(domainInfoResult.days_until_expiry) })
                              : t('toolbox_ssl_days_left', { days: domainInfoResult.days_until_expiry })}
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-amber-300">{domainInfoResult.latency_ms}ms</span>
                    </div>

                    {domainInfoResult.whois_error && (
                      <div className="p-2 rounded-lg bg-amber-950/35 border border-amber-500/30 font-mono text-[11px] text-amber-300">
                        {domainInfoResult.whois_error}
                      </div>
                    )}

                    {/* Registration Summary Grid */}
                    {(domainInfoResult.registrar || domainInfoResult.created_date || domainInfoResult.expiry_date) && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2 font-mono text-[11px]">
                        {domainInfoResult.registrar && (
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_domain_registrar')}</div>
                            <div className="text-emerald-300 break-all">{domainInfoResult.registrar}</div>
                          </div>
                        )}
                        {domainInfoResult.created_date && (
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_domain_created')}</div>
                            <div className="text-slate-200">{domainInfoResult.created_date}</div>
                          </div>
                        )}
                        {domainInfoResult.updated_date && (
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_domain_updated')}</div>
                            <div className="text-slate-300">{domainInfoResult.updated_date}</div>
                          </div>
                        )}
                        {domainInfoResult.expiry_date && (
                          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                            <div className="text-[10px] text-slate-500 mb-0.5">{t('toolbox_domain_expiry')}</div>
                            <div className="text-amber-300">{domainInfoResult.expiry_date}</div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Statuses & Nameservers */}
                    {domainInfoResult.statuses.length > 0 && (
                      <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                        <div className="text-[10px] text-slate-500 mb-1.5">{t('toolbox_domain_status')}</div>
                        <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                          {domainInfoResult.statuses.map((s) => (
                            <span key={s} className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300">
                              {s}
                            </span>
                          ))}
                          {domainInfoResult.dnssec && (
                            <span className="px-2 py-0.5 rounded bg-purple-500/15 border border-purple-500/35 text-purple-300">
                              DNSSEC: {domainInfoResult.dnssec}
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    {domainInfoResult.nameservers.length > 0 && (
                      <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
                        <div className="text-[10px] text-slate-500 mb-1.5">{t('toolbox_domain_ns')}</div>
                        <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                          {domainInfoResult.nameservers.map((ns) => (
                            <span key={ns} className="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/35 text-sky-300">
                              {ns}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Extended DNS Records */}
                    <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                      <div className="text-[10px] text-slate-500">
                        {t('toolbox_domain_dns_records')} ({domainInfoResult.dns_records.length})
                      </div>
                      {domainInfoResult.dns_records.length === 0 ? (
                        <div className="text-[11px] text-slate-500">{t('toolbox_domain_no_records')}</div>
                      ) : (
                        <div className="max-h-48 overflow-y-auto divide-y divide-slate-800/60 font-mono text-[11px] custom-scrollbar">
                          {domainInfoResult.dns_records.map((rec, idx) => (
                            <div key={idx} className="py-1 flex items-start justify-between gap-2">
                              <div className="flex items-start gap-2 min-w-0">
                                <span
                                  className={`px-1.5 py-0.2 rounded text-[10px] font-bold flex-shrink-0 ${
                                    rec.record_type === 'A'
                                      ? 'bg-sky-500/20 text-sky-300'
                                      : rec.record_type === 'AAAA'
                                      ? 'bg-purple-500/20 text-purple-300'
                                      : rec.record_type === 'MX'
                                      ? 'bg-emerald-500/20 text-emerald-300'
                                      : rec.record_type === 'TXT'
                                      ? 'bg-amber-500/20 text-amber-300'
                                      : 'bg-indigo-500/20 text-indigo-300'
                                  }`}
                                >
                                  {rec.record_type}
                                </span>
                                <span className="text-slate-200 break-all">{rec.value}</span>
                              </div>
                              {rec.ttl != null && (
                                <span className="text-slate-500 text-[10px] flex-shrink-0">TTL {rec.ttl}s</span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Collapsible Raw WHOIS if returned */}
                    {domainInfoResult.raw_whois && (
                      <details className="rounded-lg bg-slate-900/60 border border-slate-800/80 p-2">
                        <summary className="cursor-pointer text-[11px] text-slate-400 hover:text-slate-200">
                          {t('toolbox_domain_raw_whois')}
                        </summary>
                        <pre className="mt-2 max-h-48 overflow-auto font-mono text-[10px] text-slate-300 whitespace-pre-wrap custom-scrollbar">
                          {domainInfoResult.raw_whois}
                        </pre>
                      </details>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* ================= 7. CALCULATORS & CODECS ================= */}
            {activeTab === 'calc' && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-white">{t('toolbox_tab_calc')}</h3>
                  <p className="text-xs text-slate-400 mt-1">{t('toolbox_calc_desc')}</p>
                </div>

                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ['subnet', t('toolbox_calc_subnet')],
                      ['mac', t('toolbox_calc_mac')],
                      ['codec', t('toolbox_calc_codec')],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setCalcTab(id)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                        calcTab === id
                          ? 'bg-indigo-600 text-white border-indigo-500'
                          : 'bg-slate-900/70 text-slate-400 border-slate-800 hover:text-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* 7A: CIDR Subnet Calculator */}
                {calcTab === 'subnet' && (
                  <div className="space-y-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_calc_cidr_input')}</label>
                      <input
                        type="text"
                        value={cidrInput}
                        onChange={(e) => {
                          setCidrInput(e.target.value);
                          const info = calculateSubnet(e.target.value);
                          if (info && splitTargetPrefix <= info.prefix) {
                            setSplitTargetPrefix(Math.min(30, info.prefix + 2));
                          }
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-[#070b14] border border-slate-700/80 text-sm font-mono text-cyan-300 focus:outline-none focus:border-indigo-500"
                      />
                    </div>

                    {!subnetInfo ? (
                      <div className="p-3 rounded-xl bg-rose-950/30 border border-rose-500/30 text-xs text-rose-300">
                        {t('toolbox_calc_invalid_input')}
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                          {(
                            [
                              ['net', t('toolbox_calc_network'), `${subnetInfo.networkAddress}/${subnetInfo.prefix}`, 'text-cyan-300'],
                              ['bcast', t('toolbox_calc_broadcast'), subnetInfo.broadcastAddress, 'text-amber-300'],
                              ['mask', t('toolbox_calc_netmask'), subnetInfo.subnetMask, 'text-sky-300'],
                              ['wild', t('toolbox_calc_wildcard'), subnetInfo.wildcardMask, 'text-purple-300'],
                              ['range', t('toolbox_calc_usable_range'), `${subnetInfo.firstUsable} - ${subnetInfo.lastUsable}`, 'text-emerald-300'],
                              ['cnt', t('toolbox_calc_host_count'), `${subnetInfo.usableHosts.toLocaleString()} / ${subnetInfo.totalAddresses.toLocaleString()}`, 'text-slate-100'],
                            ] as const
                          ).map(([k, label, val, cls]) => (
                            <div key={k} className="p-2.5 rounded-xl border border-slate-800/80 bg-[#080d18] flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="text-[10px] text-slate-500">{label}</div>
                                <div className={`text-xs font-mono font-semibold mt-0.5 break-all select-text ${cls}`}>{val}</div>
                              </div>
                              <button
                                type="button"
                                onClick={() => copyText(`sub-${k}`, val)}
                                className="p-1 rounded hover:bg-slate-800 text-slate-500 hover:text-white cursor-pointer flex-shrink-0"
                              >
                                {copiedKey === `sub-${k}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                              </button>
                            </div>
                          ))}
                        </div>

                        <div className="p-2.5 rounded-xl border border-slate-800/80 bg-[#070b14] font-mono text-[11px] space-y-1 text-slate-400">
                          <div>{t('toolbox_calc_scope')}: <span className="text-indigo-300 font-semibold">Class {subnetInfo.ipClass} · {subnetInfo.scope}</span></div>
                          <div>IP Bin:   <span className="text-cyan-300">{subnetInfo.binaryIp}</span></div>
                          <div>Mask Bin: <span className="text-amber-300">{subnetInfo.binaryMask}</span></div>
                        </div>

                        {subnetInfo.prefix < 31 && (
                          <div className="space-y-2">
                            <div className="flex items-center gap-2 text-xs text-slate-300">
                              <span>{t('toolbox_calc_split_to')}:</span>
                              <select
                                value={splitTargetPrefix}
                                onChange={(e) => setSplitTargetPrefix(Number(e.target.value))}
                                className="px-2 py-1 rounded-lg bg-[#070b14] border border-slate-700 text-xs font-mono text-cyan-300"
                              >
                                {Array.from({ length: 32 - subnetInfo.prefix }, (_, idx) => subnetInfo.prefix + idx + 1).map((p) => (
                                  <option key={p} value={p}>/{p}</option>
                                ))}
                              </select>
                            </div>
                            <div className="rounded-xl border border-slate-800/80 bg-[#070b14] max-h-44 overflow-y-auto divide-y divide-slate-800/50 font-mono text-[11px] custom-scrollbar select-text">
                              {splitRows.map((row) => (
                                <div key={row.cidr} className="px-3 py-1.5 flex items-center justify-between gap-2">
                                  <span className="text-cyan-300 font-semibold">{row.cidr}</span>
                                  <span className="text-emerald-300">{row.range}</span>
                                  <span className="text-slate-500">Bcast: {row.broadcast}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* 7B: MAC Converter & OUI */}
                {calcTab === 'mac' && (
                  <div className="space-y-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{t('toolbox_calc_mac_input')}</label>
                      <input
                        type="text"
                        value={macInput}
                        onChange={(e) => setMacInput(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl bg-[#070b14] border border-slate-700/80 text-sm font-mono text-purple-300 focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                    {!macInfo ? (
                      <div className="p-3 rounded-xl bg-rose-950/30 border border-rose-500/30 text-xs text-rose-300">
                        {t('toolbox_calc_invalid_input')}
                      </div>
                    ) : (
                      <>
                        <div className="p-3 rounded-xl border border-indigo-500/30 bg-indigo-950/20 flex items-center justify-between text-xs">
                          <div>
                            <span className="text-slate-400 mr-2">{t('toolbox_calc_vendor')}:</span>
                            <span className="text-cyan-300 font-semibold">{macInfo.vendor}</span>
                            <span className="text-slate-500 font-mono ml-2">(OUI {macInfo.oui})</span>
                          </div>
                          <span className="text-[10px] font-mono text-slate-400">
                            {macInfo.isMulticast ? 'Multicast' : 'Unicast'} · {macInfo.isLocallyAdministered ? 'LAA' : 'UAA'}
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2.5">
                          {(
                            [
                              ['colon-u', 'Linux / IEEE (UPPER)', macInfo.colonUpper],
                              ['colon-l', 'Linux / IEEE (lower)', macInfo.colonLower],
                              ['win', 'Windows (Hyphen)', macInfo.hyphenUpper],
                              ['cisco', 'Cisco IOS (Dot)', macInfo.ciscoDot],
                              ['huawei', 'Huawei / H3C (Hyphen)', macInfo.huaweiHyphen],
                              ['plain', 'Plain Hex', macInfo.plainHex],
                            ] as const
                          ).map(([k, label, val]) => (
                            <div key={k} className="p-2.5 rounded-xl border border-slate-800/80 bg-[#080d18] flex items-center justify-between gap-2">
                              <div>
                                <div className="text-[10px] text-slate-500">{label}</div>
                                <div className="text-xs font-mono text-emerald-300 font-semibold mt-0.5 select-text">{val}</div>
                              </div>
                              <button
                                type="button"
                                onClick={() => copyText(`mac-${k}`, val)}
                                className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
                              >
                                {copiedKey === `mac-${k}` ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                              </button>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {/* 7C: Codecs / JSON / Password / Cron */}
                {calcTab === 'codec' && (
                  <div className="space-y-3">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {(
                        [
                          ['base64', t('toolbox_codec_base64')],
                          ['url', t('toolbox_codec_url')],
                          ['hex', t('toolbox_codec_hex')],
                          ['json', t('toolbox_codec_json')],
                          ['password', t('toolbox_codec_password')],
                          ['cron', t('toolbox_codec_cron')],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => {
                            setCodecKind(id);
                            setCodecErr(null);
                          }}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border cursor-pointer ${
                            codecKind === id
                              ? 'bg-sky-600/25 text-sky-300 border-sky-500/50'
                              : 'bg-slate-900/70 text-slate-400 border-slate-800 hover:text-slate-200'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {codecKind === 'password' ? (
                      <div className="p-4 rounded-xl border border-slate-800/80 bg-[#080d18] space-y-3">
                        <div className="flex items-center gap-2">
                          <KeyRound className="w-4 h-4 text-amber-400 flex-shrink-0" />
                          <code className="flex-1 px-3 py-2 rounded-lg bg-[#050810] border border-slate-800 text-sm font-mono text-emerald-300 break-all select-text">
                            {generatedPwd}
                          </code>
                          <button
                            type="button"
                            onClick={() => copyText('gen-pwd', generatedPwd)}
                            className="px-2.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs cursor-pointer"
                          >
                            {copiedKey === 'gen-pwd' ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                          </button>
                        </div>
                        <div className="flex items-center flex-wrap gap-4 text-xs text-slate-300">
                          <div className="flex items-center gap-2">
                            <span>Len:</span>
                            <input
                              type="number"
                              min={6}
                              max={128}
                              value={pwdLength}
                              onChange={(e) => setPwdLength(e.target.value.replace(/[^\d]/g, ''))}
                              className="w-16 px-2 py-1 rounded bg-[#070b14] border border-slate-700 font-mono text-xs text-center"
                            />
                          </div>
                          {(['upper', 'lower', 'digits', 'symbols'] as const).map((k) => (
                            <label key={k} className="flex items-center gap-1.5 cursor-pointer uppercase text-[11px]">
                              <input
                                type="checkbox"
                                checked={pwdOpts[k]}
                                onChange={(e) => setPwdOpts((prev) => ({ ...prev, [k]: e.target.checked }))}
                              />
                              <span>{k}</span>
                            </label>
                          ))}
                          <button
                            type="button"
                            onClick={() => setGeneratedPwd(generateStrongPassword(parseInt(pwdLength, 10) || 20, pwdOpts))}
                            className="ml-auto px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                          >
                            {t('toolbox_codec_generate')}
                          </button>
                        </div>
                      </div>
                    ) : codecKind === 'cron' ? (
                      <div className="p-4 rounded-xl border border-slate-800/80 bg-[#080d18] space-y-3">
                        <input
                          type="text"
                          value={cronInput}
                          onChange={(e) => setCronInput(e.target.value)}
                          placeholder={t('toolbox_codec_cron_placeholder')}
                          className="w-full px-3 py-2 rounded-lg bg-[#050810] border border-slate-700/80 text-sm font-mono text-cyan-300"
                        />
                        {!cronRuns ? (
                          <div className="text-xs text-rose-400">{t('toolbox_calc_invalid_input')}</div>
                        ) : (
                          <div className="space-y-1.5">
                            <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                              <Clock className="w-3.5 h-3.5 text-sky-400" />
                              <span>{t('toolbox_codec_cron_next')}</span>
                            </div>
                            {cronRuns.map((r, idx) => (
                              <div key={idx} className="px-3 py-1.5 rounded-lg bg-[#050810] border border-slate-800/80 font-mono text-xs text-emerald-300">
                                #{idx + 1} · {r}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        <textarea
                          rows={4}
                          value={codecInput}
                          onChange={(e) => setCodecInput(e.target.value)}
                          placeholder={t('toolbox_codec_input_placeholder')}
                          className="w-full p-3 rounded-xl bg-[#070b14] border border-slate-700/80 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => runCodec('encode')}
                            className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                          >
                            {t('toolbox_codec_encode')}
                          </button>
                          <button
                            type="button"
                            onClick={() => runCodec('decode')}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium cursor-pointer"
                          >
                            {t('toolbox_codec_decode')}
                          </button>
                          {codecOutput && (
                            <button
                              type="button"
                              onClick={() => copyText('codec-out', codecOutput)}
                              className="ml-auto px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs flex items-center gap-1 cursor-pointer"
                            >
                              {copiedKey === 'codec-out' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                              <span>{copiedKey === 'codec-out' ? t('copied') : t('copy')}</span>
                            </button>
                          )}
                        </div>
                        {codecErr && <div className="text-xs text-rose-400">{codecErr}</div>}
                        {codecOutput && (
                          <pre className="p-3 rounded-xl bg-[#070b14] border border-slate-800/80 text-xs font-mono text-slate-200 max-h-52 overflow-auto whitespace-pre-wrap break-all select-text">
                            {codecKind === 'json' ? highlightCode(codecOutput, 'json') : codecOutput}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
