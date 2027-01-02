import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  SessionType,
  SessionEncoding,
  SshProxyType,
  SessionGroup,
  SavedSession,
  SerialPortDetail,
  TotpEntrySummary,
  ManagedSshKeySummary,
} from '../types';
import { fetchVaultStatus, listManagedSshKeys, listTotpEntries } from '../utils/vault';
import { useI18n } from '../utils/i18n';
import {
  X,
  Server,
  Terminal as TermIcon,
  Network,
  Cpu,
  Monitor,
  KeyRound,
  Lock,
  Eye,
  EyeOff,
  Plus,
  Save,
  Play,
  RefreshCw,
  Upload,
  Layers,
  AppWindow,
  ArrowLeft,
  Sliders,
  Waypoints,
  ShieldCheck,
  AlertCircle,
  CheckCircle2,
  Bluetooth,
  Usb,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { getGroupFullPath } from '../utils/sessionStorage';
import { ignoreNonFatal } from '../utils/errorHandling';
import { ProtocolGalleryStep } from './newSession/ProtocolGalleryStep';
import { TunnelAuthFields } from './newSession/TunnelAuthFields';
import { TerminalExtrasFields } from './newSession/TerminalExtrasFields';
import type {
  ProtocolCardMeta,
  SectionNavItem,
  SessionConfigSection,
} from './newSession/types';

interface NewSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (session: Omit<SavedSession, 'id' | 'savedAt'>, openImmediately?: boolean) => void;
  initialData?: SavedSession | null;
  groups: SessionGroup[];
  defaultGroupId?: string;
  savedSessions?: SavedSession[];
  onOpenTotpVault?: () => void;
}

const COMMON_PORT_PROTOCOLS: Record<number, string> = {
  20: 'FTP',
  21: 'FTP',
  22: 'SSH',
  23: 'Telnet',
  25: 'SMTP',
  53: 'DNS',
  69: 'TFTP',
  80: 'HTTP',
  110: 'POP3',
  123: 'NTP',
  143: 'IMAP',
  161: 'SNMP',
  389: 'LDAP',
  443: 'HTTPS',
  445: 'SMB',
  514: 'Syslog',
  636: 'LDAPS',
  873: 'Rsync',
  993: 'IMAPS',
  995: 'POP3S',
  1433: 'MSSQL',
  1521: 'Oracle',
  3306: 'MySQL',
  3389: 'RDP',
  5432: 'PostgreSQL',
  5900: 'VNC',
  5901: 'SPICE',
  6379: 'Redis',
  8080: 'HTTP',
  8443: 'HTTPS',
  9200: 'Elasticsearch',
  27017: 'MongoDB',
};

export const NewSessionModal: React.FC<NewSessionModalProps> = ({
  isOpen,
  onClose,
  onSave,
  initialData,
  groups,
  defaultGroupId,
  savedSessions = [],
  onOpenTotpVault,
}) => {
  const { t } = useI18n();
  const [step, setStep] = useState<'select' | 'configure'>(initialData ? 'configure' : 'select');
  const [activeSection, setActiveSection] = useState<SessionConfigSection>('basic');
  const [validationError, setValidationError] = useState<string | null>(null);

  const [type, setType] = useState<SessionType>('local');
  const [name, setName] = useState(t('local_terminal_label'));
  const [groupId, setGroupId] = useState(defaultGroupId || 'default');
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState<string>('22');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [authType, setAuthType] = useState<'password' | 'key'>('password');
  const [keyPath, setKeyPath] = useState('');
  const [managedKeyId, setManagedKeyId] = useState('');
  const [totpEntryId, setTotpEntryId] = useState('');
  const [totpAutoFill, setTotpAutoFill] = useState(false);
  const [availableTotps, setAvailableTotps] = useState<TotpEntrySummary[]>([]);
  const [availableManagedKeys, setAvailableManagedKeys] = useState<ManagedSshKeySummary[]>([]);
  const [vaultLocked, setVaultLocked] = useState<boolean>(false);
  const [jumpHost, setJumpHost] = useState('');
  const [jumpHostAuthType, setJumpHostAuthType] = useState<'password' | 'key'>('password');
  const [jumpHostPassword, setJumpHostPassword] = useState('');
  const [jumpHostKeyPath, setJumpHostKeyPath] = useState('');
  const [jumpHostTotpEntryId, setJumpHostTotpEntryId] = useState('');
  const [showJumpHostPassword, setShowJumpHostPassword] = useState(false);
  const [saveJumpHostPassword, setSaveJumpHostPassword] = useState(true);
  const [proxyType, setProxyType] = useState<SshProxyType>('none');
  const [proxyHost, setProxyHost] = useState('');
  const [proxyPort, setProxyPort] = useState('1080');
  const [proxyUser, setProxyUser] = useState('');
  const [proxyPassword, setProxyPassword] = useState('');
  const [showProxyPassword, setShowProxyPassword] = useState(false);
  const [proxyCommand, setProxyCommand] = useState('');
  const [remoteCommand, setRemoteCommand] = useState('');
  const [sshAlgorithms, setSshAlgorithms] = useState<'legacy' | 'standard' | 'all'>('legacy');
  const [encoding, setEncoding] = useState<SessionEncoding>('auto');
  const [defaultMode, setDefaultMode] = useState<'native' | 'shell' | 'agent'>('agent');
  const [showPassword, setShowPassword] = useState(false);
  const [savePassword, setSavePassword] = useState(true);

  // Full Serial UART parameters
  const [serialPort, setSerialPort] = useState('COM1');
  const [baudRate, setBaudRate] = useState(9600);
  const [dataBits, setDataBits] = useState<number>(8);
  const [stopBits, setStopBits] = useState<number>(1);
  const [parity, setParity] = useState<'none' | 'even' | 'odd'>('none');
  const [flowControl, setFlowControl] = useState<'none' | 'software' | 'hardware'>('none');
  const [availablePorts, setAvailablePorts] = useState<SerialPortDetail[]>([]);
  const [isRefreshingPorts, setIsRefreshingPorts] = useState(false);

  // Cross-Platform RDP, VNC & SPICE parameters
  const [rdpDisplayMode, setRdpDisplayMode] = useState<'embedded' | 'external' | 'web'>('embedded');
  const [rdpResolution, setRdpResolution] = useState<
    'smart' | '1920x1080' | '1600x900' | '1366x768' | 'fullscreen'
  >('smart');
  const [rdpClipboard, setRdpClipboard] = useState<boolean>(true);
  const [rdpAudio, setRdpAudio] = useState<0 | 1 | 2>(0);
  const [rdpDrives, setRdpDrives] = useState<boolean>(false);

  const [vncViewOnly, setVncViewOnly] = useState<boolean>(false);
  const [vncScaling, setVncScaling] = useState<'fit' | 'actual'>('fit');

  const [spiceDisplayMode, setSpiceDisplayMode] = useState<'embedded' | 'external' | 'web'>(
    'embedded'
  );
  const [spiceScaling, setSpiceScaling] = useState<'fit' | 'actual'>('fit');
  const [spiceTlsPort, setSpiceTlsPort] = useState<string>('');
  const [spiceProxy, setSpiceProxy] = useState<string>('');
  const [spiceHostSubject, setSpiceHostSubject] = useState<string>('');
  const [spiceUsbRedirect, setSpiceUsbRedirect] = useState<boolean>(false);
  const [spiceRawVv, setSpiceRawVv] = useState<string>('');
  const [webGatewayUrl, setWebGatewayUrl] = useState<string>('');
  const [x11Forwarding, setX11Forwarding] = useState<boolean>(false);
  const [x11Mode, setX11Mode] = useState<'embedded' | 'external'>('embedded');
  const [disableTelemetry, setDisableTelemetry] = useState<boolean>(false);
  const vvInputRef = useRef<HTMLInputElement>(null);
  const hostInputRef = useRef<HTMLInputElement>(null);
  const userInputRef = useRef<HTMLInputElement>(null);

  const [isCustomName, setIsCustomName] = useState(false);

  const isGraphicalType =
    type === 'rdp' || type === 'vnc' || type === 'spice' || type === 'x11';
  const isNetworkType = type !== 'local' && type !== 'serial' && type !== 'x11';

  const getPrefix = (proto: SessionType): string => {
    switch (proto) {
      case 'ssh':
        return 'SSH: ';
      case 'telnet':
        return 'Telnet: ';
      case 'serial':
        return 'Serial: ';
      case 'rdp':
        return 'RDP: ';
      case 'vnc':
        return 'VNC: ';
      case 'spice':
        return 'SPICE: ';
      case 'x11':
        return 'X11: ';
      case 'local':
        return t('local_terminal_label');
    }
  };

  const pickPreferredSerialPort = (ports: SerialPortDetail[]): string => {
    const score = (p: SerialPortDetail): number => {
      if (p.port_type === 'usb') return 0;
      if (p.port_type === 'bluetooth' && p.bluetooth_direction === 'outgoing') return 1;
      if (p.port_type === 'pci' || p.port_type === 'serial') return 2;
      if (p.port_type === 'virtual') return 3;
      if (p.port_type === 'bluetooth' && p.bluetooth_direction === 'incoming') return 4;
      return 5;
    };
    const sorted = [...ports].sort((a, b) => score(a) - score(b));
    return sorted[0]?.port_name || '';
  };

  const formatSerialPortOptionLabel = (p: SerialPortDetail): string => {
    if (p.port_type === 'bluetooth') {
      const dirLabel =
        p.bluetooth_direction === 'outgoing'
          ? t('serial_bt_outgoing')
          : p.bluetooth_direction === 'incoming'
          ? t('serial_bt_incoming')
          : '';
      const btTag = dirLabel
        ? `${t('serial_type_bluetooth')} · ${dirLabel}`
        : t('serial_type_bluetooth');
      return p.bluetooth_device
        ? `${p.port_name} — ${p.bluetooth_device} (${btTag})`
        : `${p.port_name} — ${btTag}`;
    }
    return `${p.port_name} — ${p.description}`;
  };

  const refreshPorts = useCallback(async () => {
    setIsRefreshingPorts(true);
    try {
      const detailed = await invoke<SerialPortDetail[]>('list_serial_ports_detailed');
      setAvailablePorts(detailed || []);
      if (detailed && detailed.length > 0) {
        const preferred = pickPreferredSerialPort(detailed);
        setSerialPort((prev) =>
          detailed.some((d) => d.port_name === prev) ? prev : preferred || detailed[0].port_name
        );
      }
    } catch {
      try {
        const names = await invoke<string[]>('list_serial_ports');
        const mapped = (names || []).map((n) => ({
          port_name: n,
          port_type: 'serial',
          description: t('available_devices'),
        }));
        setAvailablePorts(mapped);
      } catch (err) {
        console.error('Failed to list serial ports:', err);
      }
    } finally {
      setIsRefreshingPorts(false);
    }
  }, [t]);

  useEffect(() => {
    if (isOpen && type === 'serial') {
      refreshPorts();
    }
  }, [isOpen, type, refreshPorts]);

  const getDefaultPort = (proto: SessionType): number => {
    if (proto === 'telnet') return 23;
    if (proto === 'rdp') return 3389;
    if (proto === 'vnc' || proto === 'spice') return 5900;
    return 22;
  };

  useEffect(() => {
    setValidationError(null);
    setActiveSection('basic');
    if (initialData) {
      setStep('configure');
      setType(initialData.type);
      setName(initialData.name);
      setGroupId(initialData.groupId || defaultGroupId || 'default');
      setHost(initialData.host || '127.0.0.1');
      setPort(String(initialData.port || getDefaultPort(initialData.type)));
      setUser(initialData.user || '');
      setPassword(initialData.password || '');
      setAuthType(initialData.authType || 'password');
      setKeyPath(initialData.keyPath || '');
      setManagedKeyId(initialData.managedKeyId || '');
      setTotpEntryId(initialData.totpEntryId || '');
      setTotpAutoFill(Boolean(initialData.totpAutoFill));
      setJumpHost(initialData.jumpHost || '');
      setJumpHostAuthType(
        initialData.jumpHostAuthType ||
          (initialData.jumpHostKeyPath || (initialData.type !== 'ssh' && initialData.keyPath && !initialData.jumpHostPassword)
            ? 'key'
            : 'password')
      );
      setJumpHostPassword(initialData.jumpHostPassword || '');
      setJumpHostKeyPath(initialData.jumpHostKeyPath || '');
      setJumpHostTotpEntryId(initialData.jumpHostTotpEntryId || '');
      setSaveJumpHostPassword(true);
      const initProxyType: SshProxyType =
        initialData.proxyType === 'socks5' || initialData.proxyType === 'http'
          ? initialData.proxyType
          : 'none';
      setProxyType(initProxyType);
      setProxyHost(initialData.proxyHost || '');
      setProxyPort(
        initialData.proxyPort
          ? String(initialData.proxyPort)
          : initProxyType === 'http'
          ? '8080'
          : '1080'
      );
      setProxyUser(initialData.proxyUser || '');
      setProxyPassword(initialData.proxyPassword || '');
      setShowProxyPassword(false);
      setProxyCommand(initialData.proxyCommand || '');
      setRemoteCommand(initialData.remoteCommand || '');
      setSshAlgorithms(initialData.sshAlgorithms || 'legacy');
      setEncoding(initialData.encoding || 'auto');
      setDefaultMode(initialData.defaultMode || 'agent');
      setSerialPort(initialData.serialPort || 'COM1');
      setBaudRate(initialData.baudRate || 9600);
      setDataBits(initialData.dataBits || 8);
      setStopBits(initialData.stopBits || 1);
      setParity(initialData.parity || 'none');
      setFlowControl(initialData.flowControl || 'none');
      setRdpDisplayMode(
        initialData.rdpDisplayMode || (initialData.webGatewayUrl ? 'web' : 'embedded')
      );
      setRdpResolution(initialData.rdpResolution || 'smart');
      setRdpClipboard(initialData.rdpClipboard ?? true);
      setRdpAudio(initialData.rdpAudio ?? 0);
      setRdpDrives(initialData.rdpDrives ?? false);
      setVncViewOnly(initialData.vncViewOnly ?? false);
      setVncScaling(initialData.vncScaling || 'fit');
      setSpiceDisplayMode(
        initialData.spiceDisplayMode ||
          (initialData.webGatewayUrl && initialData.type === 'spice' ? 'web' : 'embedded')
      );
      setSpiceScaling(initialData.spiceScaling || 'fit');
      setSpiceTlsPort(initialData.spiceTlsPort ? String(initialData.spiceTlsPort) : '');
      setSpiceProxy(initialData.spiceProxy || '');
      setSpiceHostSubject(initialData.spiceHostSubject || '');
      setSpiceUsbRedirect(initialData.spiceUsbRedirect ?? false);
      setSpiceRawVv(initialData.spiceRawVv || '');
      setWebGatewayUrl(initialData.webGatewayUrl || '');
      setX11Forwarding(initialData.x11Forwarding ?? false);
      setX11Mode(initialData.x11Mode || 'embedded');
      setDisableTelemetry(initialData.disableTelemetry ?? false);
      setIsCustomName(true);
    } else {
      setStep('select');
      setType('ssh');
      setHost('127.0.0.1');
      setPort('22');
      setUser('');
      setPassword('');
      setAuthType('password');
      setKeyPath('');
      setManagedKeyId('');
      setTotpEntryId('');
      setTotpAutoFill(false);
      setJumpHost('');
      setJumpHostAuthType('password');
      setJumpHostPassword('');
      setJumpHostKeyPath('');
      setJumpHostTotpEntryId('');
      setSaveJumpHostPassword(true);
      setProxyType('none');
      setProxyHost('');
      setProxyPort('1080');
      setProxyUser('');
      setProxyPassword('');
      setShowProxyPassword(false);
      setProxyCommand('');
      setRemoteCommand('');
      setSshAlgorithms('legacy');
      setEncoding('auto');
      setDefaultMode('agent');
      setSerialPort('COM1');
      setBaudRate(9600);
      setDataBits(8);
      setStopBits(1);
      setParity('none');
      setFlowControl('none');
      setRdpDisplayMode('embedded');
      setRdpResolution('smart');
      setRdpClipboard(true);
      setRdpAudio(0);
      setRdpDrives(false);
      setVncViewOnly(false);
      setVncScaling('fit');
      setSpiceDisplayMode('embedded');
      setSpiceScaling('fit');
      setSpiceTlsPort('');
      setSpiceProxy('');
      setSpiceHostSubject('');
      setSpiceUsbRedirect(false);
      setSpiceRawVv('');
      setWebGatewayUrl('');
      setX11Forwarding(false);
      setX11Mode('embedded');
      setDisableTelemetry(false);
      setName('SSH: 127.0.0.1');
      setIsCustomName(false);
      setGroupId(defaultGroupId || 'default');
    }
  }, [initialData, isOpen, defaultGroupId]);

  const loadVaultCredentials = useCallback(() => {
    fetchVaultStatus()
      .then((status) => {
        setVaultLocked(!status.unlocked);
      })
      .catch(ignoreNonFatal('NewSessionModal'));
    listTotpEntries().then(setAvailableTotps).catch(ignoreNonFatal('NewSessionModal'));
    listManagedSshKeys().then(setAvailableManagedKeys).catch(ignoreNonFatal('NewSessionModal'));
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    loadVaultCredentials();
    const onRefresh = () => loadVaultCredentials();
    window.addEventListener('atermio_totp_updated', onRefresh);
    window.addEventListener('atermio_vault_changed', onRefresh);
    return () => {
      window.removeEventListener('atermio_totp_updated', onRefresh);
      window.removeEventListener('atermio_vault_changed', onRefresh);
    };
  }, [isOpen, loadVaultCredentials]);

  // Protocol-adaptive left navigation tabs with live "configured" badge status
  const navItems: SectionNavItem[] = useMemo(() => {
    const hasTunnelConfig = Boolean(
      jumpHost.trim() ||
        (type === 'ssh' &&
          (proxyCommand.trim() ||
            remoteCommand.trim() ||
            (proxyType !== 'none' && proxyHost.trim())))
    );
    const hasTerminalConfig = Boolean(
      defaultMode !== 'agent' || encoding !== 'auto' || totpEntryId
    );
    const hasRdpDisplayConfig = Boolean(
      rdpResolution !== 'smart' || rdpAudio !== 0 || !rdpClipboard || rdpDrives
    );
    const hasSshAdvancedConfig = Boolean(sshAlgorithms !== 'legacy' || x11Forwarding);
    const hasSpiceAdvancedConfig = Boolean(
      spiceTlsPort.trim() || spiceProxy.trim() || spiceHostSubject.trim() || spiceUsbRedirect
    );
    const hasSerialAdvancedConfig = Boolean(
      dataBits !== 8 ||
        stopBits !== 1 ||
        parity !== 'none' ||
        flowControl !== 'none' ||
        hasTerminalConfig
    );

    const basicItem: SectionNavItem = {
      id: 'basic',
      label: t('session_tab_basic'),
      desc: t('session_tab_basic_desc'),
      icon: Server,
      hasCustomConfig: false,
    };

    switch (type) {
      case 'ssh':
        return [
          basicItem,
          {
            id: 'tunnel',
            label: t('session_tab_tunnel'),
            desc: t('session_tab_tunnel_desc'),
            icon: Waypoints,
            hasCustomConfig: hasTunnelConfig,
          },
          {
            id: 'terminal',
            label: t('session_tab_terminal'),
            desc: t('session_tab_terminal_desc'),
            icon: ShieldCheck,
            hasCustomConfig: hasTerminalConfig,
          },
          {
            id: 'advanced',
            label: t('session_tab_advanced'),
            desc: t('session_tab_advanced_desc'),
            icon: Sliders,
            hasCustomConfig: hasSshAdvancedConfig,
          },
        ];
      case 'spice':
        return [
          basicItem,
          {
            id: 'tunnel',
            label: t('session_tab_tunnel'),
            desc: t('session_tab_tunnel_desc'),
            icon: Waypoints,
            hasCustomConfig: hasTunnelConfig,
          },
          {
            id: 'advanced',
            label: t('session_tab_advanced'),
            desc: t('session_tab_advanced_desc'),
            icon: Sliders,
            hasCustomConfig: hasSpiceAdvancedConfig,
          },
        ];
      case 'rdp':
        return [
          basicItem,
          {
            id: 'display',
            label: t('session_tab_display'),
            desc: t('session_tab_display_desc'),
            icon: Monitor,
            hasCustomConfig: hasRdpDisplayConfig,
          },
          {
            id: 'tunnel',
            label: t('session_tab_tunnel'),
            desc: t('session_tab_tunnel_desc'),
            icon: Waypoints,
            hasCustomConfig: hasTunnelConfig,
          },
        ];
      case 'vnc':
        return [
          basicItem,
          {
            id: 'tunnel',
            label: t('session_tab_tunnel'),
            desc: t('session_tab_tunnel_desc'),
            icon: Waypoints,
            hasCustomConfig: hasTunnelConfig,
          },
        ];
      case 'telnet':
        return [
          basicItem,
          {
            id: 'terminal',
            label: t('session_tab_terminal'),
            desc: t('session_tab_terminal_desc'),
            icon: ShieldCheck,
            hasCustomConfig: hasTerminalConfig,
          },
        ];
      case 'serial':
        return [
          basicItem,
          {
            id: 'advanced',
            label: t('session_tab_advanced'),
            desc: t('session_tab_advanced_desc'),
            icon: Sliders,
            hasCustomConfig: hasSerialAdvancedConfig,
          },
        ];
      case 'local':
      case 'x11':
      default:
        return [basicItem];
    }
  }, [
    type,
    jumpHost,
    proxyType,
    proxyHost,
    proxyCommand,
    remoteCommand,
    defaultMode,
    encoding,
    totpEntryId,
    rdpResolution,
    rdpAudio,
    rdpClipboard,
    rdpDrives,
    sshAlgorithms,
    x11Forwarding,
    spiceTlsPort,
    spiceProxy,
    spiceHostSubject,
    spiceUsbRedirect,
    dataBits,
    stopBits,
    parity,
    flowControl,
    t,
  ]);

  // Keep activeSection valid whenever protocol switches dynamically (e.g. port auto-detect)
  useEffect(() => {
    if (!navItems.some((n) => n.id === activeSection)) {
      setActiveSection('basic');
    }
  }, [navItems, activeSection]);

  if (!isOpen) return null;

  const getPortProtocolPrefix = (portNum: number): string => {
    return COMMON_PORT_PROTOCOLS[portNum] || (portNum ? String(portNum) : '');
  };

  const handleTypeSelect = (newType: SessionType) => {
    setType(newType);
    setPort(String(getDefaultPort(newType)));
    setDefaultMode('agent');
    setActiveSection('basic');
    setValidationError(null);

    if (newType === 'serial') {
      refreshPorts();
    }

    const match = name.match(/^([^:]+):\s*(.*)$/);
    if (match) {
      if (newType === 'local') {
        setName(t('local_terminal_label'));
      } else if (newType === 'x11') {
        setName(t('x11_tab_title'));
      } else if (newType === 'serial') {
        setName(`Serial: ${serialPort}`);
      } else {
        setName(`${getPrefix(newType)}${match[2] || host}`);
      }
    } else if (!isCustomName) {
      if (newType === 'local') {
        setName(t('local_terminal_label'));
      } else if (newType === 'x11') {
        setName(t('x11_tab_title'));
      } else if (newType === 'serial') {
        setName(`Serial: ${serialPort}`);
      } else {
        setName(`${getPrefix(newType)}${host}`);
      }
    }
  };

  const handlePortChange = (rawValue: string) => {
    const cleaned = rawValue.replace(/[^\d]/g, '');
    setPort(cleaned);
    if (!cleaned) return;

    const newPort = parseInt(cleaned, 10);
    if (Number.isNaN(newPort) || newPort <= 0) return;

    if (!isGraphicalType) {
      if (newPort === 22 && type !== 'ssh') {
        setType('ssh');
      } else if (newPort === 23 && type !== 'telnet') {
        setType('telnet');
      } else if (newPort === 3389) {
        setType('rdp');
      }
    }

    const match = name.match(/^([^:]+):\s*(.*)$/);
    const newPrefix = getPortProtocolPrefix(newPort);
    if (match) {
      if (newPrefix && !isGraphicalType) {
        setName(`${newPrefix}: ${match[2]}`);
      }
    } else if (!isCustomName && type !== 'local' && type !== 'serial' && !isGraphicalType) {
      if (newPrefix) {
        setName(`${newPrefix}: ${host}`);
      }
    }
  };

  const handleHostChange = (newHost: string) => {
    setHost(newHost);
    if (validationError) setValidationError(null);
    if (!isCustomName && type !== 'local' && type !== 'serial') {
      setName(`${getPrefix(type)}${newHost}`);
    }
  };

  const handleSerialPortChange = (newPort: string) => {
    setSerialPort(newPort);
    if (validationError) setValidationError(null);
    if (!isCustomName && type === 'serial') {
      setName(`Serial: ${newPort}`);
    }
  };

  const handleNameChange = (val: string) => {
    setName(val);
    setIsCustomName(true);
  };

  const handleImportVv = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const raw = String(reader.result || '');
      try {
        const parsed = await invoke<{
          host: string;
          port?: number | null;
          tls_port?: number | null;
          password?: string | null;
          proxy?: string | null;
          host_subject?: string | null;
          title?: string | null;
        }>('parse_spice_vv_content', { content: raw });
        setSpiceRawVv(raw);
        setHost(parsed.host);
        if (parsed.port) setPort(String(parsed.port));
        if (parsed.tls_port) setSpiceTlsPort(String(parsed.tls_port));
        if (parsed.password) setPassword(parsed.password);
        if (parsed.proxy) setSpiceProxy(parsed.proxy);
        if (parsed.host_subject) setSpiceHostSubject(parsed.host_subject);
        if (!isCustomName) {
          setName(parsed.title ? `SPICE: ${parsed.title}` : `SPICE: ${parsed.host}`);
        }
      } catch (err) {
        console.warn('Failed to parse .vv file:', err);
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleSubmit = (e: React.FormEvent, openImmediately: boolean = false) => {
    e.preventDefault();

    if (isNetworkType && !host.trim()) {
      setActiveSection('basic');
      setValidationError(t('session_validation_host_required'));
      setTimeout(() => hostInputRef.current?.focus(), 20);
      return;
    }
    if ((type === 'ssh' || type === 'telnet') && !user.trim()) {
      setActiveSection('basic');
      setValidationError(t('session_validation_user_required'));
      setTimeout(() => userInputRef.current?.focus(), 20);
      return;
    }
    if (type === 'serial' && !serialPort.trim()) {
      setActiveSection('basic');
      setValidationError(t('session_validation_serial_required'));
      return;
    }
    if (type === 'ssh' && proxyType !== 'none' && !proxyHost.trim()) {
      setActiveSection('tunnel');
      setValidationError(t('ssh_proxy_host_required'));
      return;
    }

    setValidationError(null);
    const parsedProxyPort = parseInt(proxyPort, 10);
    const resolvedProxyPort =
      !Number.isNaN(parsedProxyPort) && parsedProxyPort > 0 && parsedProxyPort <= 65535
        ? parsedProxyPort
        : proxyType === 'http'
        ? 8080
        : 1080;
    const parsedPort = parseInt(port, 10);
    const resolvedPort =
      !Number.isNaN(parsedPort) && parsedPort > 0 && parsedPort <= 65535
        ? parsedPort
        : getDefaultPort(type);

    onSave(
      {
        name: name.trim() || t('sessions'),
        type,
        groupId,
        host: isNetworkType ? host.trim() : undefined,
        port: isNetworkType ? resolvedPort : undefined,
        user:
          type !== 'local' &&
          type !== 'serial' &&
          type !== 'vnc' &&
          type !== 'spice' &&
          type !== 'x11'
            ? user
            : undefined,
        password: savePassword && password && type !== 'x11' ? password : undefined,
        authType: type === 'ssh' ? authType : undefined,
        keyPath:
          (type === 'ssh' && authType === 'key') ||
          (isGraphicalType &&
            type !== 'x11' &&
            jumpHost.trim() &&
            jumpHostAuthType === 'key' &&
            keyPath.trim())
            ? keyPath.trim()
            : undefined,
        managedKeyId:
          type === 'ssh' && authType === 'key' && managedKeyId ? managedKeyId : undefined,
        totpEntryId:
          (type === 'ssh' || type === 'telnet' || type === 'serial') && totpEntryId
            ? totpEntryId
            : undefined,
        totpAutoFill:
          (type === 'ssh' || type === 'telnet' || type === 'serial') && totpEntryId
            ? totpAutoFill
            : undefined,
        bastionExpectSteps: initialData?.bastionExpectSteps,
        jumpHost:
          (type === 'ssh' || (isGraphicalType && type !== 'x11')) && jumpHost.trim()
            ? jumpHost.trim()
            : undefined,
        jumpHostAuthType:
          (type === 'ssh' || (isGraphicalType && type !== 'x11')) && jumpHost.trim()
            ? jumpHostAuthType
            : undefined,
        jumpHostPassword:
          (type === 'ssh' || (isGraphicalType && type !== 'x11')) &&
          jumpHost.trim() &&
          jumpHostAuthType === 'password' &&
          saveJumpHostPassword &&
          jumpHostPassword
            ? jumpHostPassword
            : undefined,
        jumpHostKeyPath:
          type === 'ssh' &&
          jumpHost.trim() &&
          jumpHostAuthType === 'key' &&
          jumpHostKeyPath.trim()
            ? jumpHostKeyPath.trim()
            : undefined,
        jumpHostTotpEntryId:
          (type === 'ssh' || (isGraphicalType && type !== 'x11')) &&
          jumpHost.trim() &&
          jumpHostTotpEntryId
            ? jumpHostTotpEntryId
            : undefined,
        proxyCommand: type === 'ssh' && proxyCommand.trim() ? proxyCommand.trim() : undefined,
        proxyType:
          type === 'ssh' && proxyType !== 'none' && proxyHost.trim() ? proxyType : undefined,
        proxyHost:
          type === 'ssh' && proxyType !== 'none' && proxyHost.trim() ? proxyHost.trim() : undefined,
        proxyPort:
          type === 'ssh' && proxyType !== 'none' && proxyHost.trim()
            ? resolvedProxyPort
            : undefined,
        proxyUser:
          type === 'ssh' && proxyType !== 'none' && proxyHost.trim() && proxyUser.trim()
            ? proxyUser.trim()
            : undefined,
        proxyPassword:
          type === 'ssh' && proxyType !== 'none' && proxyHost.trim() && proxyPassword
            ? proxyPassword
            : undefined,
        remoteCommand: type === 'ssh' && remoteCommand.trim() ? remoteCommand.trim() : undefined,
        sshConfigAlias: initialData?.sshConfigAlias,
        sshConfigManaged: initialData?.sshConfigManaged,
        sshConfigSourcePath: initialData?.sshConfigSourcePath,
        sshConfigRemoteCommandManaged:
          initialData?.sshConfigRemoteCommandManaged &&
          (initialData?.remoteCommand || '') === remoteCommand.trim(),
        tags: initialData?.tags,
        sshAlgorithms: type === 'ssh' ? sshAlgorithms : undefined,
        encoding:
          type === 'ssh' || type === 'telnet' || type === 'serial' ? encoding : undefined,
        defaultMode: !isGraphicalType ? defaultMode : undefined,
        serialPort: type === 'serial' ? serialPort : undefined,
        baudRate: type === 'serial' ? Number(baudRate) : undefined,
        dataBits: type === 'serial' ? Number(dataBits) : undefined,
        stopBits: type === 'serial' ? Number(stopBits) : undefined,
        parity: type === 'serial' ? parity : undefined,
        flowControl: type === 'serial' ? flowControl : undefined,
        rdpDisplayMode: type === 'rdp' ? rdpDisplayMode : undefined,
        rdpResolution: type === 'rdp' ? rdpResolution : undefined,
        rdpClipboard: type === 'rdp' ? rdpClipboard : undefined,
        rdpAudio: type === 'rdp' ? rdpAudio : undefined,
        rdpDrives: type === 'rdp' ? rdpDrives : undefined,
        vncViewOnly: type === 'vnc' ? vncViewOnly : undefined,
        vncScaling: type === 'vnc' ? vncScaling : undefined,
        spiceDisplayMode: type === 'spice' ? spiceDisplayMode : undefined,
        spiceScaling: type === 'spice' ? spiceScaling : undefined,
        spiceTlsPort: type === 'spice' && spiceTlsPort ? Number(spiceTlsPort) : undefined,
        spiceProxy: type === 'spice' && spiceProxy ? spiceProxy.trim() : undefined,
        spiceHostSubject:
          type === 'spice' && spiceHostSubject ? spiceHostSubject.trim() : undefined,
        spiceUsbRedirect: type === 'spice' ? spiceUsbRedirect : undefined,
        spiceRawVv: type === 'spice' && spiceRawVv ? spiceRawVv : undefined,
        webGatewayUrl:
          (type === 'rdp' || type === 'spice') && webGatewayUrl.trim()
            ? webGatewayUrl.trim()
            : undefined,
        x11Forwarding: type === 'ssh' ? x11Forwarding : undefined,
        x11Mode: type === 'x11' ? x11Mode : undefined,
        disableTelemetry: type === 'ssh' || type === 'local' ? disableTelemetry : undefined,
      },
      openImmediately
    );
    onClose();
  };

  const protocolCards: ProtocolCardMeta[] = [
    {
      group: 'terminal',
      type: 'ssh',
      label: t('proto_ssh'),
      desc: t('proto_desc_ssh'),
      badge: 'TCP 22',
      icon: Server,
      accent: 'bg-indigo-500/15 border-indigo-500/35 text-indigo-300',
    },
    {
      group: 'terminal',
      type: 'local',
      label: t('proto_local'),
      desc: t('proto_desc_local'),
      badge: 'Shell',
      icon: TermIcon,
      accent: 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300',
    },
    {
      group: 'terminal',
      type: 'telnet',
      label: t('proto_telnet'),
      desc: t('proto_desc_telnet'),
      badge: 'TCP 23',
      icon: Network,
      accent: 'bg-amber-500/15 border-amber-500/35 text-amber-300',
    },
    {
      group: 'terminal',
      type: 'serial',
      label: t('proto_serial'),
      desc: t('proto_desc_serial'),
      badge: 'COM / TTY',
      icon: Cpu,
      accent: 'bg-violet-500/15 border-violet-500/35 text-violet-300',
    },
    {
      group: 'graphical',
      type: 'rdp',
      label: t('proto_rdp'),
      desc: t('proto_desc_rdp'),
      badge: 'TCP 3389',
      icon: Monitor,
      accent: 'bg-sky-500/15 border-sky-500/35 text-sky-300',
    },
    {
      group: 'graphical',
      type: 'vnc',
      label: t('proto_vnc'),
      desc: t('proto_desc_vnc'),
      badge: 'TCP 5900',
      icon: Monitor,
      accent: 'bg-cyan-500/15 border-cyan-500/35 text-cyan-300',
    },
    {
      group: 'graphical',
      type: 'spice',
      label: t('proto_spice'),
      desc: t('proto_desc_spice'),
      badge: 'TCP 5900',
      icon: Layers,
      accent: 'bg-fuchsia-500/15 border-fuchsia-500/35 text-fuchsia-300',
    },
    {
      group: 'graphical',
      type: 'x11',
      label: t('proto_x11'),
      desc: t('proto_desc_x11'),
      badge: 'TCP 6000',
      icon: AppWindow,
      accent: 'bg-rose-500/15 border-rose-500/35 text-rose-300',
    },
  ];

  const activeProtocolMeta =
    protocolCards.find((p) => p.type === type) || protocolCards[0];
  const ActiveProtocolIcon = activeProtocolMeta.icon;
  const activeNavMeta =
    navItems.find((n) => n.id === activeSection) || navItems[0];

  const serialParityChar = parity === 'none' ? 'N' : parity === 'even' ? 'E' : 'O';
  const serialFlowLabel =
    flowControl === 'none'
      ? t('flow_none')
      : flowControl === 'software'
      ? t('flow_software')
      : t('flow_hardware');
  const serialFramingSummary = `${dataBits}-${serialParityChar}-${stopBits} · ${serialFlowLabel}`;

  const supportsTunnelTab = type === 'ssh' || type === 'spice' || type === 'rdp' || type === 'vnc';
  const supportsTerminalTab = type === 'ssh' || type === 'telnet';
  const supportsDisplayTab = type === 'rdp';
  const supportsAdvancedTab = type === 'ssh' || type === 'spice' || type === 'serial';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-4 animate-in fade-in">
      <div
        className={`bg-[#0b101d] border border-slate-800/90 rounded-2xl shadow-2xl w-full overflow-hidden text-slate-100 flex flex-col max-h-[90vh] ${
          step === 'select' ? 'max-w-2xl' : 'max-w-3xl h-[590px]'
        }`}
      >
        {/* Pinned Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-800 bg-[#0d1322] shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30 shrink-0">
              {initialData ? <Save className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
            </div>
            <div className="min-w-0">
              <h3 className="font-semibold text-sm text-slate-100 truncate">
                {initialData
                  ? t('edit_session_title')
                  : step === 'select'
                  ? t('new_session_select_proto_title')
                  : t('new_session_title')}
              </h3>
              <p className="text-[11px] text-slate-400 truncate">
                {step === 'select'
                  ? t('new_session_select_proto_subtitle')
                  : t('new_session_subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step 1: Protocol Card Gallery */}
        {step === 'select' ? (
          <ProtocolGalleryStep
            protocolCards={protocolCards}
            onSelectProtocol={(proto) => {
              handleTypeSelect(proto);
              setStep('configure');
            }}
            onCancel={onClose}
          />
        ) : (
          /* Step 2: Modern Two-Column Tabbed Configuration Workspace */
          <form
            noValidate
            onSubmit={(e) => handleSubmit(e, true)}
            className="flex flex-col flex-1 min-h-0 overflow-hidden"
          >
            <div className="flex flex-1 min-h-0 overflow-hidden">
              {/* Left Column: Selected Protocol Card + Category Navigation */}
              <aside
                data-session-nav="true"
                className="w-52 bg-[#070b14] border-r border-slate-800/80 p-3 flex flex-col gap-3 overflow-y-auto shrink-0 select-none"
              >
                {/* Compact Active Protocol Summary + 1-Click Switch */}
                <div className="p-2.5 rounded-xl bg-slate-900/75 border border-slate-800/90 space-y-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div
                      className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${activeProtocolMeta.accent}`}
                    >
                      <ActiveProtocolIcon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-slate-100 truncate">
                        {activeProtocolMeta.label}
                      </div>
                      <div className="text-[10px] font-mono text-slate-400">
                        {activeProtocolMeta.badge}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStep('select')}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800/85 hover:bg-slate-700/90 border border-slate-700/80 text-[11px] font-medium text-slate-200 transition-colors cursor-pointer"
                  >
                    <ArrowLeft className="w-3 h-3 text-indigo-400" />
                    <span>{t('change_protocol')}</span>
                  </button>
                </div>

                {/* Category Tab List */}
                <nav className="space-y-1 flex-1">
                  {navItems.map((item) => {
                    const TabIcon = item.icon;
                    const isActive = activeSection === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-section-tab={item.id}
                        onClick={() => setActiveSection(item.id)}
                        className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                          isActive
                            ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
                            : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <TabIcon className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate">{item.label}</span>
                        </span>
                        {item.hasCustomConfig && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-sky-400 shrink-0"
                            title={t('session_tab_configured')}
                          />
                        )}
                      </button>
                    );
                  })}
                </nav>
              </aside>

              {/* Right Column: Scrollable Detail Panel */}
              <div className="flex-1 min-w-0 overflow-y-auto p-5 custom-scrollbar space-y-4">
                {/* Section Header */}
                <div className="pb-2.5 border-b border-slate-800/80 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h4 className="text-xs font-semibold text-slate-100">{activeNavMeta.label}</h4>
                    <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                      {activeNavMeta.desc}
                    </p>
                  </div>
                  {activeSection === 'basic' && type === 'spice' && (
                    <div className="flex items-center gap-2 shrink-0">
                      {spiceRawVv && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-[10px] text-emerald-300">
                          <CheckCircle2 className="w-3 h-3" />
                          <span>{t('session_spice_vv_loaded')}</span>
                        </span>
                      )}
                      <input
                        ref={vvInputRef}
                        type="file"
                        accept=".vv,.ini,.txt"
                        onChange={handleImportVv}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => vvInputRef.current?.click()}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-[11px] font-medium text-indigo-300 cursor-pointer"
                      >
                        <Upload className="w-3 h-3" />
                        <span>{t('spice_import_vv')}</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Inline Validation Banner */}
                {validationError && (
                  <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-rose-950/40 border border-rose-500/40 text-xs text-rose-300">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{validationError}</span>
                  </div>
                )}

                {/* ================= SECTION: BASIC ================= */}
                <div className={activeSection === 'basic' ? 'space-y-4' : 'hidden'}>
                  {/* Group & Session Name */}
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-1">
                      <label className="text-xs font-medium text-slate-300 mb-1 block">
                        {t('session_group')}
                      </label>
                      <select
                        value={groupId}
                        onChange={(e) => setGroupId(e.target.value)}
                        className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                      >
                        {groups.map((g) => (
                          <option key={g.id} value={g.id}>
                            {getGroupFullPath(g.id, groups)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="col-span-2">
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-medium text-slate-300 block">
                          {t('session_name')}
                        </label>
                        {!isCustomName && (
                          <span className="text-[10px] text-indigo-400 font-mono truncate ml-2">
                            {t('dynamic_sync')}: {getPrefix(type)}&lt;{t('address_placeholder')}&gt;
                          </span>
                        )}
                      </div>
                      <input
                        type="text"
                        value={name}
                        onChange={(e) => handleNameChange(e.target.value)}
                        placeholder={t('session_name_placeholder')}
                        className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                  </div>

                  {/* LOCAL Terminal Basic Panel */}
                  {type === 'local' && (
                    <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
                      <p className="text-xs text-slate-400 leading-relaxed">
                        {t('session_local_desc')}
                      </p>
                      <div>
                        <label className="text-xs font-medium text-slate-300 mb-1 block">
                          {t('default_mode_label')}
                        </label>
                        <select
                          value={defaultMode}
                          onChange={(e) =>
                            setDefaultMode(e.target.value as 'agent' | 'shell' | 'native')
                          }
                          className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                        >
                          <option value="agent">{t('mode_agent_desc')}</option>
                          <option value="shell">{t('mode_shell_desc')}</option>
                          <option value="native">{t('mode_native_desc')}</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {/* X11 Display Server Basic Panel */}
                  {type === 'x11' && (
                    <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
                      <div className="text-xs font-semibold text-sky-300 flex items-center gap-1.5">
                        <AppWindow className="w-3.5 h-3.5" />
                        <span>{t('proto_x11')} (:0 · TCP 6000)</span>
                      </div>
                      <select
                        value={x11Mode}
                        onChange={(e) => setX11Mode(e.target.value as 'embedded' | 'external')}
                        className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                      >
                        <option value="embedded">{t('x11_mode_embedded')}</option>
                        <option value="external">{t('x11_mode_external')}</option>
                      </select>
                      <p className="text-[11px] text-slate-400 leading-relaxed">
                        {t('x11_forwarding_desc')}
                      </p>
                    </div>
                  )}

                  {/* SERIAL Basic Panel */}
                  {type === 'serial' && (
                    <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-violet-300 flex items-center gap-1.5">
                          <Cpu className="w-3.5 h-3.5" />
                          <span>{t('serial_config_title')}</span>
                        </span>
                        <button
                          type="button"
                          onClick={refreshPorts}
                          disabled={isRefreshingPorts}
                          className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer"
                          title={t('rescan_serial_ports')}
                        >
                          <RefreshCw
                            className={`w-3 h-3 ${isRefreshingPorts ? 'animate-spin' : ''}`}
                          />
                          <span>{t('refresh_ports')}</span>
                        </button>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                            {t('serial_port')}
                          </label>
                          {availablePorts.length > 0 ? (
                            <select
                              data-testid="serial-port-select"
                              value={serialPort}
                              onChange={(e) => handleSerialPortChange(e.target.value)}
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            >
                              {availablePorts.map((p) => (
                                <option key={p.port_name} value={p.port_name}>
                                  {formatSerialPortOptionLabel(p)}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              type="text"
                              value={serialPort}
                              onChange={(e) => handleSerialPortChange(e.target.value)}
                              placeholder={t('serial_port_placeholder')}
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            />
                          )}
                        </div>

                        <div>
                          <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                            {t('baud_rate')}
                          </label>
                          <select
                            value={baudRate}
                            onChange={(e) => setBaudRate(Number(e.target.value))}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value={9600}>9600 ({t('baud_9600_desc')})</option>
                            <option value={115200}>115200 ({t('baud_115200_desc')})</option>
                            <option value={1200}>1200</option>
                            <option value={2400}>2400</option>
                            <option value={4800}>4800</option>
                            <option value={19200}>19200</option>
                            <option value={38400}>38400</option>
                            <option value={57600}>57600</option>
                            <option value={230400}>230400</option>
                            <option value={460800}>460800</option>
                            <option value={921600}>921600</option>
                          </select>
                        </div>
                      </div>

                      {(() => {
                        const selectedMeta = availablePorts.find((p) => p.port_name === serialPort);
                        if (!selectedMeta) return null;
                        const isBt = selectedMeta.port_type === 'bluetooth';
                        const isUsb = selectedMeta.port_type === 'usb';
                        const typeLabel =
                          selectedMeta.port_type === 'usb'
                            ? t('serial_type_usb')
                            : selectedMeta.port_type === 'bluetooth'
                            ? t('serial_type_bluetooth')
                            : selectedMeta.port_type === 'pci'
                            ? t('serial_type_pci')
                            : selectedMeta.port_type === 'virtual'
                            ? t('serial_type_virtual')
                            : t('serial_type_standard');
                        return (
                          <div
                            data-testid="serial-port-meta-badge"
                            className="px-2.5 py-2 rounded-lg bg-slate-900/80 border border-slate-800/90 space-y-1.5 text-[11px]"
                          >
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span
                                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-medium text-[10px] border ${
                                  isBt
                                    ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                                    : isUsb
                                    ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
                                    : 'bg-slate-800 text-slate-300 border-slate-700/70'
                                }`}
                              >
                                {isBt ? (
                                  <Bluetooth className="w-3 h-3 shrink-0" />
                                ) : isUsb ? (
                                  <Usb className="w-3 h-3 shrink-0" />
                                ) : (
                                  <Cpu className="w-3 h-3 shrink-0" />
                                )}
                                <span>{typeLabel}</span>
                              </span>
                              {isBt && selectedMeta.bluetooth_direction && (
                                <span
                                  className={`px-1.5 py-0.5 rounded font-medium text-[10px] border ${
                                    selectedMeta.bluetooth_direction === 'outgoing'
                                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                      : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                  }`}
                                >
                                  {selectedMeta.bluetooth_direction === 'outgoing'
                                    ? t('serial_bt_outgoing')
                                    : t('serial_bt_incoming')}
                                </span>
                              )}
                              {selectedMeta.bluetooth_device && (
                                <span className="text-slate-200 font-medium truncate">
                                  {selectedMeta.bluetooth_device}
                                </span>
                              )}
                              {selectedMeta.bluetooth_address && (
                                <span className="font-mono text-[10px] text-slate-400">
                                  {selectedMeta.bluetooth_address}
                                </span>
                              )}
                              {isUsb && selectedMeta.vid != null && selectedMeta.pid != null && (
                                <span className="font-mono text-[10px] text-slate-400">
                                  VID:PID{' '}
                                  {selectedMeta.vid.toString(16).toUpperCase().padStart(4, '0')}:
                                  {selectedMeta.pid.toString(16).toUpperCase().padStart(4, '0')}
                                </span>
                              )}
                              {!isBt && selectedMeta.manufacturer && (
                                <span className="text-slate-400 truncate">
                                  · {selectedMeta.manufacturer}
                                </span>
                              )}
                            </div>
                            {isBt && (
                              <p
                                className={`text-[10px] leading-relaxed ${
                                  selectedMeta.bluetooth_direction === 'incoming'
                                    ? 'text-amber-300/90'
                                    : 'text-slate-400'
                                }`}
                              >
                                {selectedMeta.bluetooth_direction === 'incoming'
                                  ? t('serial_bt_incoming_hint')
                                  : t('serial_bt_outgoing_hint')}
                              </p>
                            )}
                          </div>
                        );
                      })()}

                      <div className="pt-1 flex items-center justify-between gap-2 text-[11px] text-slate-400">
                        <span className="font-mono text-slate-300">
                          {t('session_serial_framing_summary', { summary: serialFramingSummary })}
                        </span>
                        <button
                          type="button"
                          onClick={() => setActiveSection('advanced')}
                          className="text-indigo-400 hover:text-indigo-300 font-medium cursor-pointer"
                        >
                          {t('session_tab_advanced')} →
                        </button>
                      </div>
                    </div>
                  )}

                  {/* NETWORK Protocols Basic Panel (SSH / Telnet / RDP / VNC / SPICE) */}
                  {isNetworkType && (
                    <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <span className="text-xs font-semibold text-indigo-300 flex items-center gap-1.5">
                          <Server className="w-3.5 h-3.5" />
                          <span>{t('session_section_connection')}</span>
                        </span>
                        {savedSessions.length > 0 && (
                          <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                            <span className="text-slate-500">{t('reuse_credentials')}</span>
                            <select
                              onChange={(e) => {
                                const target = savedSessions.find((s) => s.id === e.target.value);
                                if (!target) return;
                                if (type !== 'vnc' && type !== 'spice' && target.user) {
                                  setUser(target.user);
                                }
                                if (target.password) setPassword(target.password);
                                if (type === 'ssh' && target.authType) {
                                  setAuthType(target.authType);
                                }
                                if (type === 'ssh' && target.keyPath) {
                                  setKeyPath(target.keyPath);
                                }
                                if (target.jumpHost) setJumpHost(target.jumpHost);
                              }}
                              defaultValue=""
                              className="bg-slate-900 border border-slate-700 rounded-md px-2 py-0.5 text-[11px] text-indigo-300 focus:outline-none focus:border-indigo-500 cursor-pointer"
                            >
                              <option value="" disabled>
                                {t('select_credentials')}
                              </option>
                              {savedSessions.map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name} ({s.user || t('account_not_set')})
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>

                      {/* Host & Port */}
                      <div className="grid grid-cols-3 gap-2.5">
                        <div className="col-span-2">
                          <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                            {t('host_ip')}
                            <span className="text-rose-400 ml-1">*</span>
                          </label>
                          <input
                            ref={hostInputRef}
                            type="text"
                            value={host}
                            onChange={(e) => handleHostChange(e.target.value)}
                            placeholder={t('host_placeholder')}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                            {t('port')}
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={65535}
                            value={port}
                            onChange={(e) => handlePortChange(e.target.value)}
                            placeholder={String(getDefaultPort(type))}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      </div>

                      {/* Username (SSH / Telnet / RDP) */}
                      {type !== 'vnc' && type !== 'spice' && (
                        <div>
                          <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                            {t('username')}
                            {(type === 'ssh' || type === 'telnet') && (
                              <span className="text-rose-400 ml-1">*</span>
                            )}
                          </label>
                          <input
                            ref={userInputRef}
                            type="text"
                            value={user}
                            onChange={(e) => {
                              setUser(e.target.value);
                              if (validationError) setValidationError(null);
                            }}
                            placeholder={t('username_placeholder')}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      )}

                      {/* SSH Auth Method Segmented Toggle */}
                      {type === 'ssh' && (
                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <span className="text-[11px] font-medium text-slate-400">
                            {t('auth_method')}
                          </span>
                          <div className="inline-flex rounded-lg bg-slate-900 p-0.5 border border-slate-800 text-xs">
                            <button
                              type="button"
                              onClick={() => setAuthType('password')}
                              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-[11px] transition-colors cursor-pointer ${
                                authType === 'password'
                                  ? 'bg-indigo-600/30 text-indigo-200 font-semibold'
                                  : 'text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              <Lock className="w-3 h-3" />
                              <span>{t('auth_password')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setAuthType('key')}
                              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-[11px] transition-colors cursor-pointer ${
                                authType === 'key'
                                  ? 'bg-indigo-600/30 text-indigo-200 font-semibold'
                                  : 'text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              <KeyRound className="w-3 h-3" />
                              <span>{t('auth_key')}</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Password Input */}
                      {(type !== 'ssh' || authType === 'password') && (
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <label className="text-[11px] font-medium text-slate-400">
                              {t('password_label')}
                            </label>
                            <label className="flex items-center gap-1 text-[10px] text-slate-400 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={savePassword}
                                onChange={(e) => setSavePassword(e.target.checked)}
                                className="rounded text-indigo-600 focus:ring-0"
                              />
                              <span>{t('save_password')}</span>
                            </label>
                          </div>
                          <div className="relative">
                            <input
                              type={showPassword ? 'text' : 'password'}
                              value={password}
                              onChange={(e) => setPassword(e.target.value)}
                              placeholder={t('password_placeholder')}
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 pr-8"
                            />
                            <button
                              type="button"
                              onClick={() => setShowPassword(!showPassword)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
                            >
                              {showPassword ? (
                                <EyeOff className="w-3.5 h-3.5" />
                              ) : (
                                <Eye className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        </div>
                      )}

                      {/* SSH Private Key + Vault Managed Key (colocated cleanly on Basic!) */}
                      {type === 'ssh' && authType === 'key' && (
                        <div className="space-y-2.5">
                          <div>
                            <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                              {t('private_key_path')}
                            </label>
                            <input
                              type="text"
                              value={keyPath}
                              onChange={(e) => setKeyPath(e.target.value)}
                              placeholder={t('private_key_placeholder')}
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            />
                          </div>
                          {availableManagedKeys.length > 0 && (
                            <div>
                              <label className="text-[11px] text-slate-400 mb-1 block">
                                {t('session_managed_ssh_key_label')}
                              </label>
                              <select
                                value={managedKeyId}
                                onChange={(e) => setManagedKeyId(e.target.value)}
                                className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                              >
                                <option value="">{t('session_managed_ssh_key_none')}</option>
                                {availableManagedKeys.map((k) => (
                                  <option key={k.id} value={k.id}>
                                    {k.name} ({k.keyType} · {k.fingerprint.slice(0, 18)})
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Essential Display Mode Card on Basic for Graphical Protocols */}
                  {(type === 'rdp' || type === 'spice' || type === 'vnc') && (
                    <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
                      <span className="text-xs font-semibold text-sky-300 flex items-center gap-1.5">
                        <Monitor className="w-3.5 h-3.5" />
                        <span>{t('session_section_display')}</span>
                      </span>

                      {type === 'rdp' && (
                        <div>
                          <label className="text-[11px] text-slate-400 mb-1 block">
                            {t('rdp_display_mode_label')}
                          </label>
                          <select
                            value={rdpDisplayMode}
                            onChange={(e) =>
                              setRdpDisplayMode(
                                e.target.value as 'embedded' | 'external' | 'web'
                              )
                            }
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value="embedded">{t('rdp_mode_embedded')}</option>
                            <option value="external">{t('rdp_mode_external')}</option>
                            <option value="web">{t('rdp_mode_web')}</option>
                          </select>
                        </div>
                      )}

                      {type === 'spice' && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="text-[11px] text-slate-400 mb-1 block">
                              {t('spice_display_mode_label')}
                            </label>
                            <select
                              value={spiceDisplayMode}
                              onChange={(e) =>
                                setSpiceDisplayMode(
                                  e.target.value as 'embedded' | 'external' | 'web'
                                )
                              }
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                            >
                              <option value="embedded">{t('spice_mode_embedded')}</option>
                              <option value="external">{t('spice_mode_external')}</option>
                              <option value="web">{t('spice_mode_web')}</option>
                            </select>
                          </div>
                          {spiceDisplayMode === 'embedded' && (
                            <div>
                              <label className="text-[11px] text-slate-400 mb-1 block">
                                {t('vnc_scale_fit')}
                              </label>
                              <select
                                value={spiceScaling}
                                onChange={(e) =>
                                  setSpiceScaling(e.target.value as 'fit' | 'actual')
                                }
                                className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                              >
                                <option value="fit">{t('vnc_scale_fit')}</option>
                                <option value="actual">{t('vnc_scale_actual')}</option>
                              </select>
                            </div>
                          )}
                        </div>
                      )}

                      {type === 'vnc' && (
                        <div className="flex items-center justify-between gap-3 flex-wrap">
                          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={vncViewOnly}
                              onChange={(e) => setVncViewOnly(e.target.checked)}
                              className="rounded text-indigo-600"
                            />
                            <span>{t('vnc_view_only')}</span>
                          </label>
                          <select
                            value={vncScaling}
                            onChange={(e) => setVncScaling(e.target.value as 'fit' | 'actual')}
                            className="px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value="fit">{t('vnc_scale_fit')}</option>
                            <option value="actual">{t('vnc_scale_actual')}</option>
                          </select>
                        </div>
                      )}

                      {((type === 'rdp' && rdpDisplayMode === 'web') ||
                        (type === 'spice' && spiceDisplayMode === 'web')) && (
                        <div>
                          <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                            {t('web_gateway_url_label')}
                          </label>
                          <input
                            type="text"
                            value={webGatewayUrl}
                            onChange={(e) => setWebGatewayUrl(e.target.value)}
                            placeholder={t('web_gateway_url_placeholder')}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* ================= SECTION: TUNNEL & PROXY ================= */}
                {supportsTunnelTab && (
                  <div className={activeSection === 'tunnel' ? 'space-y-4' : 'hidden'}>
                    <TunnelAuthFields
                      type={type}
                      isGraphicalType={isGraphicalType}
                      savedSessions={savedSessions}
                      jumpHost={jumpHost}
                      onJumpHostChange={setJumpHost}
                      jumpHostAuthType={jumpHostAuthType}
                      onJumpHostAuthTypeChange={setJumpHostAuthType}
                      jumpHostPassword={jumpHostPassword}
                      onJumpHostPasswordChange={setJumpHostPassword}
                      showJumpHostPassword={showJumpHostPassword}
                      onToggleShowJumpHostPassword={() => setShowJumpHostPassword((v) => !v)}
                      saveJumpHostPassword={saveJumpHostPassword}
                      onSaveJumpHostPasswordChange={setSaveJumpHostPassword}
                      jumpHostTotpEntryId={jumpHostTotpEntryId}
                      onJumpHostTotpEntryIdChange={setJumpHostTotpEntryId}
                      availableTotps={availableTotps}
                      vaultLocked={vaultLocked}
                      onOpenTotpVault={onOpenTotpVault}
                      keyPath={keyPath}
                      onKeyPathChange={setKeyPath}
                      jumpHostKeyPath={jumpHostKeyPath}
                      onJumpHostKeyPathChange={setJumpHostKeyPath}
                      proxyType={proxyType}
                      onProxyTypeChange={(next) => {
                        setProxyType(next);
                        if (validationError) setValidationError(null);
                        if (next === 'socks5' && (!proxyPort.trim() || proxyPort === '8080')) {
                          setProxyPort('1080');
                        } else if (next === 'http' && (!proxyPort.trim() || proxyPort === '1080')) {
                          setProxyPort('8080');
                        }
                      }}
                      proxyHost={proxyHost}
                      onProxyHostChange={(val) => {
                        setProxyHost(val);
                        if (validationError) setValidationError(null);
                      }}
                      proxyPort={proxyPort}
                      onProxyPortChange={setProxyPort}
                      proxyUser={proxyUser}
                      onProxyUserChange={setProxyUser}
                      proxyPassword={proxyPassword}
                      onProxyPasswordChange={setProxyPassword}
                      showProxyPassword={showProxyPassword}
                      onToggleShowProxyPassword={() => setShowProxyPassword((v) => !v)}
                      proxyCommand={proxyCommand}
                      onProxyCommandChange={setProxyCommand}
                      remoteCommand={remoteCommand}
                      onRemoteCommandChange={setRemoteCommand}
                    />
                  </div>
                )}

                {/* ================= SECTION: TERMINAL & 2FA (SSH / Telnet) ================= */}
                {supportsTerminalTab && (
                  <div className={activeSection === 'terminal' ? 'space-y-4' : 'hidden'}>
                    <TerminalExtrasFields
                      defaultMode={defaultMode}
                      onDefaultModeChange={setDefaultMode}
                      encoding={encoding}
                      onEncodingChange={setEncoding}
                      totpEntryId={totpEntryId}
                      onTotpEntryIdChange={setTotpEntryId}
                      totpAutoFill={totpAutoFill}
                      onTotpAutoFillChange={setTotpAutoFill}
                      availableTotps={availableTotps}
                      vaultLocked={vaultLocked}
                      onOpenTotpVault={onOpenTotpVault}
                    />
                  </div>
                )}

                {/* ================= SECTION: DISPLAY & DEVICES (RDP) ================= */}
                {supportsDisplayTab && (
                  <div className={activeSection === 'display' ? 'space-y-4' : 'hidden'}>
                    <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="text-xs font-medium text-slate-300 mb-1 block">
                            {t('rdp_resolution_label')}
                          </label>
                          <select
                            value={rdpResolution}
                            onChange={(e) =>
                              setRdpResolution(
                                e.target.value as
                                  | 'smart'
                                  | '1920x1080'
                                  | '1600x900'
                                  | '1366x768'
                                  | 'fullscreen'
                              )
                            }
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value="smart">{t('rdp_res_smart')}</option>
                            <option value="1920x1080">1920 × 1080</option>
                            <option value="1600x900">1600 × 900</option>
                            <option value="1366x768">1366 × 768</option>
                            <option value="fullscreen">{t('rdp_res_fullscreen')}</option>
                          </select>
                        </div>
                        <div>
                          <label className="text-xs font-medium text-slate-300 mb-1 block">
                            {t('rdp_audio_label')}
                          </label>
                          <select
                            value={rdpAudio}
                            onChange={(e) =>
                              setRdpAudio(Number(e.target.value) as 0 | 1 | 2)
                            }
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value={0}>{t('rdp_audio_local')}</option>
                            <option value={1}>{t('rdp_audio_remote')}</option>
                            <option value={2}>{t('rdp_audio_mute')}</option>
                          </select>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                        <label className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-slate-900/80 border border-slate-800 hover:border-indigo-500/40 text-xs text-slate-300 cursor-pointer transition-colors">
                          <input
                            type="checkbox"
                            checked={rdpClipboard}
                            onChange={(e) => setRdpClipboard(e.target.checked)}
                            className="rounded text-indigo-600"
                          />
                          <span className="truncate">{t('rdp_clipboard_label')}</span>
                        </label>
                        <label className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-slate-900/80 border border-slate-800 hover:border-indigo-500/40 text-xs text-slate-300 cursor-pointer transition-colors">
                          <input
                            type="checkbox"
                            checked={rdpDrives}
                            onChange={(e) => setRdpDrives(e.target.checked)}
                            className="rounded text-indigo-600"
                          />
                          <span className="truncate">{t('rdp_drives_label')}</span>
                        </label>
                      </div>
                    </div>
                  </div>
                )}

                {/* ================= SECTION: ADVANCED (SSH / SPICE / Serial) ================= */}
                {supportsAdvancedTab && (
                  <div className={activeSection === 'advanced' ? 'space-y-4' : 'hidden'}>
                    {/* SSH Advanced */}
                    {type === 'ssh' && (
                      <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3.5">
                        <div>
                          <label className="text-xs font-medium text-slate-300 mb-1 block">
                            {t('ssh_algorithms_label')}
                          </label>
                          <select
                            value={sshAlgorithms}
                            onChange={(e) =>
                              setSshAlgorithms(e.target.value as 'legacy' | 'standard' | 'all')
                            }
                            className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value="legacy">{t('ssh_algo_legacy')}</option>
                            <option value="standard">{t('ssh_algo_standard')}</option>
                            <option value="all">{t('ssh_algo_all')}</option>
                          </select>
                        </div>

                        <label className="flex items-start gap-2.5 p-3 rounded-lg bg-slate-900/80 border border-slate-800 hover:border-fuchsia-500/40 cursor-pointer transition-colors">
                          <input
                            type="checkbox"
                            checked={x11Forwarding}
                            onChange={(e) => setX11Forwarding(e.target.checked)}
                            className="mt-0.5 rounded text-indigo-600 focus:ring-0"
                          />
                          <div className="space-y-0.5">
                            <div className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
                              <AppWindow className="w-3.5 h-3.5 text-fuchsia-400" />
                              <span>{t('x11_forwarding_label')}</span>
                            </div>
                            <p className="text-[11px] text-slate-400 leading-relaxed">
                              {t('x11_forwarding_desc')}
                            </p>
                          </div>
                        </label>

                        <label className="flex items-start gap-2.5 p-3 rounded-lg bg-slate-900/80 border border-slate-800 hover:border-emerald-500/40 cursor-pointer transition-colors">
                          <input
                            type="checkbox"
                            checked={disableTelemetry}
                            onChange={(e) => setDisableTelemetry(e.target.checked)}
                            className="mt-0.5 rounded text-indigo-600 focus:ring-0"
                          />
                          <div className="space-y-0.5">
                            <div className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
                              <Cpu className="w-3.5 h-3.5 text-emerald-400" />
                              <span>{t('session_disable_telemetry_label')}</span>
                            </div>
                            <p className="text-[11px] text-slate-400 leading-relaxed">
                              {t('session_disable_telemetry_desc')}
                            </p>
                          </div>
                        </label>
                      </div>
                    )}

                    {/* SPICE Advanced */}
                    {type === 'spice' && (
                      <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
                        <div className="text-xs font-semibold text-fuchsia-300 flex items-center gap-1.5">
                          <Sliders className="w-3.5 h-3.5" />
                          <span>{t('session_spice_tls_section')}</span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="text-[11px] text-slate-400 mb-1 block">
                              {t('spice_tls_port_label')}
                            </label>
                            <input
                              type="number"
                              value={spiceTlsPort}
                              onChange={(e) => setSpiceTlsPort(e.target.value)}
                              placeholder="5901"
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-slate-400 mb-1 block">
                              {t('spice_proxy_label')}
                            </label>
                            <input
                              type="text"
                              value={spiceProxy}
                              onChange={(e) => setSpiceProxy(e.target.value)}
                              placeholder={t('spice_proxy_placeholder')}
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            />
                          </div>
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 mb-1 block">
                            {t('spice_host_subject_label')}
                          </label>
                          <input
                            type="text"
                            value={spiceHostSubject}
                            onChange={(e) => setSpiceHostSubject(e.target.value)}
                            placeholder="CN=pve.example.com"
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <label className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-slate-900/80 border border-slate-800 hover:border-indigo-500/40 text-xs text-slate-300 cursor-pointer transition-colors">
                          <input
                            type="checkbox"
                            checked={spiceUsbRedirect}
                            onChange={(e) => setSpiceUsbRedirect(e.target.checked)}
                            className="rounded text-indigo-600"
                          />
                          <span>{t('spice_usb_redirect')}</span>
                        </label>
                      </div>
                    )}

                    {/* Serial Advanced (UART Framing + Terminal Mode / Encoding / 2FA) */}
                    {type === 'serial' && (
                      <>
                        <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-2.5">
                          <div className="text-xs font-semibold text-violet-300">
                            {t('session_section_serial_framing')}
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                            <div>
                              <label className="text-[11px] text-slate-400 mb-1 block">
                                {t('data_bits_label')}
                              </label>
                              <select
                                value={dataBits}
                                onChange={(e) => setDataBits(Number(e.target.value))}
                                className="w-full px-2 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200"
                              >
                                <option value={8}>8</option>
                                <option value={7}>7</option>
                                <option value={6}>6</option>
                                <option value={5}>5</option>
                              </select>
                            </div>
                            <div>
                              <label className="text-[11px] text-slate-400 mb-1 block">
                                {t('stop_bits_label')}
                              </label>
                              <select
                                value={stopBits}
                                onChange={(e) => setStopBits(Number(e.target.value))}
                                className="w-full px-2 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200"
                              >
                                <option value={1}>1</option>
                                <option value={2}>2</option>
                              </select>
                            </div>
                            <div>
                              <label className="text-[11px] text-slate-400 mb-1 block">
                                {t('parity_label')}
                              </label>
                              <select
                                value={parity}
                                onChange={(e) =>
                                  setParity(e.target.value as 'none' | 'even' | 'odd')
                                }
                                className="w-full px-2 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200"
                              >
                                <option value="none">{t('parity_none')}</option>
                                <option value="even">{t('parity_even')}</option>
                                <option value="odd">{t('parity_odd')}</option>
                              </select>
                            </div>
                            <div>
                              <label className="text-[11px] text-slate-400 mb-1 block">
                                {t('flow_control_label')}
                              </label>
                              <select
                                value={flowControl}
                                onChange={(e) =>
                                  setFlowControl(
                                    e.target.value as 'none' | 'software' | 'hardware'
                                  )
                                }
                                className="w-full px-2 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200"
                              >
                                <option value="none">{t('flow_none')}</option>
                                <option value="software">{t('flow_software')}</option>
                                <option value="hardware">{t('flow_hardware')}</option>
                              </select>
                            </div>
                          </div>
                        </div>

                        <TerminalExtrasFields
                          defaultMode={defaultMode}
                          onDefaultModeChange={setDefaultMode}
                          encoding={encoding}
                          onEncodingChange={setEncoding}
                          totpEntryId={totpEntryId}
                          onTotpEntryIdChange={setTotpEntryId}
                          totpAutoFill={totpAutoFill}
                          onTotpAutoFillChange={setTotpAutoFill}
                          availableTotps={availableTotps}
                          vaultLocked={vaultLocked}
                          onOpenTotpVault={onOpenTotpVault}
                        />
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Pinned Footer — Action Buttons Always Accessible Without Scrolling */}
            <div className="px-5 py-3 border-t border-slate-800 bg-[#0d1322] flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 rounded-lg text-xs font-medium text-slate-400 hover:bg-slate-800 hover:text-slate-200 transition-colors cursor-pointer shrink-0"
                >
                  {t('cancel')}
                </button>
                {navItems.length > 1 && (
                  <span className="hidden sm:inline text-[11px] text-slate-500 truncate">
                    {t('session_advanced_hint')}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={(e) => handleSubmit(e, false)}
                  className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-colors cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{t('save_session')}</span>
                </button>
                <button
                  type="submit"
                  className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 transition-colors shadow-md shadow-indigo-600/30 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>{t('save_and_connect')} ↵</span>
                </button>
              </div>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
