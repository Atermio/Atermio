import React, { useState, useEffect, useRef, useCallback } from 'react';
import { SessionType, SessionEncoding, SessionGroup, SavedSession, SerialPortDetail, TotpEntrySummary, ManagedSshKeySummary } from '../types';
import { listManagedSshKeys, listTotpEntries } from '../utils/vault';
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
  ChevronRight,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { getGroupFullPath } from '../utils/sessionStorage';
import { ignoreNonFatal } from '../utils/errorHandling';

interface NewSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (session: Omit<SavedSession, 'id' | 'savedAt'>, openImmediately?: boolean) => void;
  initialData?: SavedSession | null;
  groups: SessionGroup[];
  defaultGroupId?: string;
  savedSessions?: SavedSession[];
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
}) => {
  const { t } = useI18n();
  const [step, setStep] = useState<'select' | 'configure'>(initialData ? 'configure' : 'select');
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
  const [jumpHost, setJumpHost] = useState('');
  const [jumpHostAuthType, setJumpHostAuthType] = useState<'password' | 'key'>('password');
  const [jumpHostPassword, setJumpHostPassword] = useState('');
  const [showJumpHostPassword, setShowJumpHostPassword] = useState(false);
  const [saveJumpHostPassword, setSaveJumpHostPassword] = useState(true);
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
  const [rdpResolution, setRdpResolution] = useState<'smart' | '1920x1080' | '1600x900' | '1366x768' | 'fullscreen'>('smart');
  const [rdpClipboard, setRdpClipboard] = useState<boolean>(true);
  const [rdpAudio, setRdpAudio] = useState<0 | 1 | 2>(0);
  const [rdpDrives, setRdpDrives] = useState<boolean>(false);

  const [vncViewOnly, setVncViewOnly] = useState<boolean>(false);
  const [vncScaling, setVncScaling] = useState<'fit' | 'actual'>('fit');

  const [spiceDisplayMode, setSpiceDisplayMode] = useState<'embedded' | 'external' | 'web'>('embedded');
  const [spiceScaling, setSpiceScaling] = useState<'fit' | 'actual'>('fit');
  const [spiceShowAdvanced, setSpiceShowAdvanced] = useState<boolean>(false);
  const [spiceTlsPort, setSpiceTlsPort] = useState<string>('');
  const [spiceProxy, setSpiceProxy] = useState<string>('');
  const [spiceHostSubject, setSpiceHostSubject] = useState<string>('');
  const [spiceUsbRedirect, setSpiceUsbRedirect] = useState<boolean>(false);
  const [spiceRawVv, setSpiceRawVv] = useState<string>('');
  const [webGatewayUrl, setWebGatewayUrl] = useState<string>('');
  const [x11Forwarding, setX11Forwarding] = useState<boolean>(false);
  const [x11Mode, setX11Mode] = useState<'embedded' | 'external'>('embedded');
  const vvInputRef = useRef<HTMLInputElement>(null);

  const [isCustomName, setIsCustomName] = useState(false);

  const isGraphicalType =
    type === 'rdp' || type === 'vnc' || type === 'spice' || type === 'x11';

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

  const refreshPorts = useCallback(async () => {
    setIsRefreshingPorts(true);
    try {
      const detailed = await invoke<SerialPortDetail[]>('list_serial_ports_detailed');
      setAvailablePorts(detailed || []);
      if (detailed && detailed.length > 0) {
        setSerialPort((prev) =>
          detailed.some((d) => d.port_name === prev) ? prev : detailed[0].port_name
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
        initialData.jumpHostAuthType || (initialData.keyPath && !initialData.jumpHostPassword ? 'key' : 'password')
      );
      setJumpHostPassword(initialData.jumpHostPassword || '');
      setSaveJumpHostPassword(true);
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
      setRdpDisplayMode(initialData.rdpDisplayMode || (initialData.webGatewayUrl ? 'web' : 'embedded'));
      setRdpResolution(initialData.rdpResolution || 'smart');
      setRdpClipboard(initialData.rdpClipboard ?? true);
      setRdpAudio(initialData.rdpAudio ?? 0);
      setRdpDrives(initialData.rdpDrives ?? false);
      setVncViewOnly(initialData.vncViewOnly ?? false);
      setVncScaling(initialData.vncScaling || 'fit');
      setSpiceDisplayMode(initialData.spiceDisplayMode || (initialData.webGatewayUrl && initialData.type === 'spice' ? 'web' : 'embedded'));
      setSpiceScaling(initialData.spiceScaling || 'fit');
      setSpiceShowAdvanced(Boolean(initialData.spiceTlsPort || initialData.spiceProxy || initialData.spiceUsbRedirect));
      setSpiceTlsPort(initialData.spiceTlsPort ? String(initialData.spiceTlsPort) : '');
      setSpiceProxy(initialData.spiceProxy || '');
      setSpiceHostSubject(initialData.spiceHostSubject || '');
      setSpiceUsbRedirect(initialData.spiceUsbRedirect ?? false);
      setSpiceRawVv(initialData.spiceRawVv || '');
      setWebGatewayUrl(initialData.webGatewayUrl || '');
      setX11Forwarding(initialData.x11Forwarding ?? false);
      setX11Mode(initialData.x11Mode || 'embedded');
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
      setSaveJumpHostPassword(true);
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
      setSpiceShowAdvanced(false);
      setSpiceTlsPort('');
      setSpiceProxy('');
      setSpiceHostSubject('');
      setSpiceUsbRedirect(false);
      setSpiceRawVv('');
      setWebGatewayUrl('');
      setX11Forwarding(false);
      setX11Mode('embedded');
      setName('SSH: 127.0.0.1');
      setIsCustomName(false);
      setGroupId(defaultGroupId || 'default');
    }
  }, [initialData, isOpen, defaultGroupId]);

  useEffect(() => {
    if (!isOpen) return;
    listTotpEntries().then(setAvailableTotps).catch(ignoreNonFatal('NewSessionModal'));
    listManagedSshKeys().then(setAvailableManagedKeys).catch(ignoreNonFatal('NewSessionModal'));
  }, [isOpen]);

  if (!isOpen) return null;

  const getPortProtocolPrefix = (portNum: number): string => {
    return COMMON_PORT_PROTOCOLS[portNum] || (portNum ? String(portNum) : '');
  };

  const handleTypeSelect = (newType: SessionType) => {
    setType(newType);
    setPort(String(getDefaultPort(newType)));
    setDefaultMode('agent');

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
    // Allow clearing completely without forcing 0; accept digits only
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
    if (!isCustomName && type !== 'local' && type !== 'serial') {
      setName(`${getPrefix(type)}${newHost}`);
    }
  };

  const handleSerialPortChange = (newPort: string) => {
    setSerialPort(newPort);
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
        host: type !== 'local' && type !== 'serial' && type !== 'x11' ? host : undefined,
        port: type !== 'local' && type !== 'serial' && type !== 'x11' ? resolvedPort : undefined,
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
          (isGraphicalType && type !== 'x11' && jumpHost.trim() && jumpHostAuthType === 'key' && keyPath.trim())
            ? keyPath.trim()
            : undefined,
        managedKeyId: type === 'ssh' && authType === 'key' && managedKeyId ? managedKeyId : undefined,
        totpEntryId: (type === 'ssh' || type === 'telnet' || type === 'serial') && totpEntryId ? totpEntryId : undefined,
        totpAutoFill: (type === 'ssh' || type === 'telnet' || type === 'serial') && totpEntryId ? totpAutoFill : undefined,
        bastionExpectSteps: initialData?.bastionExpectSteps,
        jumpHost:
          (type === 'ssh' || (isGraphicalType && type !== 'x11')) && jumpHost.trim()
            ? jumpHost.trim()
            : undefined,
        jumpHostAuthType:
          isGraphicalType && type !== 'x11' && jumpHost.trim()
            ? jumpHostAuthType
            : undefined,
        jumpHostPassword:
          isGraphicalType &&
          type !== 'x11' &&
          jumpHost.trim() &&
          jumpHostAuthType === 'password' &&
          saveJumpHostPassword &&
          jumpHostPassword
            ? jumpHostPassword
            : undefined,
        proxyCommand: type === 'ssh' && proxyCommand.trim() ? proxyCommand.trim() : undefined,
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
          type === 'ssh' || type === 'telnet' || type === 'serial'
            ? encoding
            : undefined,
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
        spiceHostSubject: type === 'spice' && spiceHostSubject ? spiceHostSubject.trim() : undefined,
        spiceUsbRedirect: type === 'spice' ? spiceUsbRedirect : undefined,
        spiceRawVv: type === 'spice' && spiceRawVv ? spiceRawVv : undefined,
        webGatewayUrl:
          (type === 'rdp' || type === 'spice') && webGatewayUrl.trim()
            ? webGatewayUrl.trim()
            : undefined,
        x11Forwarding: type === 'ssh' ? x11Forwarding : undefined,
        x11Mode: type === 'x11' ? x11Mode : undefined,
      },
      openImmediately
    );
    onClose();
  };

  const protocolCards: {
    group: 'terminal' | 'graphical';
    type: SessionType;
    label: string;
    desc: string;
    badge: string;
    icon: React.ComponentType<{ className?: string }>;
    accent: string;
  }[] = [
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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-4 animate-in fade-in">
      <div className="bg-[#0b101d] border border-slate-800/90 rounded-2xl shadow-2xl w-full max-w-2xl overflow-hidden text-slate-100 flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-800 bg-[#0d1322] shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              {initialData ? <Save className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
            </div>
            <div>
              <h3 className="font-semibold text-sm text-slate-100">
                {initialData
                  ? t('edit_session_title')
                  : step === 'select'
                  ? t('new_session_select_proto_title')
                  : t('new_session_title')}
              </h3>
              <p className="text-[11px] text-slate-400">
                {step === 'select' ? t('new_session_select_proto_subtitle') : t('new_session_subtitle')}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step 1: Large Protocol Card Gallery */}
        {step === 'select' ? (
          <div className="p-5 space-y-5 overflow-y-auto flex-1 custom-scrollbar">
            {(['terminal', 'graphical'] as const).map((groupKey) => {
              const items = protocolCards.filter((c) => c.group === groupKey);
              return (
                <div key={groupKey} className="space-y-2.5">
                  <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    <span>
                      {groupKey === 'terminal' ? t('proto_group_terminal') : t('proto_group_graphical')}
                    </span>
                    <div className="flex-1 h-px bg-slate-800/80" />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {items.map((item) => {
                      const Icon = item.icon;
                      return (
                        <button
                          key={item.type}
                          type="button"
                          onClick={() => {
                            handleTypeSelect(item.type);
                            setStep('configure');
                          }}
                          className="group p-3.5 rounded-xl border border-slate-800/90 bg-slate-900/55 hover:bg-slate-800/75 hover:border-indigo-500/60 transition-all text-left flex items-center gap-3.5 cursor-pointer shadow-xs hover:shadow-md hover:shadow-indigo-950/30"
                        >
                          <div
                            className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 transition-transform group-hover:scale-105 ${item.accent}`}
                          >
                            <Icon className="w-5 h-5" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold text-slate-100 group-hover:text-white">
                                {item.label}
                              </span>
                              <span className="px-1.5 py-0.2 rounded bg-slate-950/90 border border-slate-800 font-mono text-[10px] text-slate-400 shrink-0">
                                {item.badge}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-400 mt-0.5 line-clamp-1">
                              {item.desc}
                            </p>
                          </div>
                          <ChevronRight className="w-4 h-4 text-slate-600 group-hover:text-indigo-400 group-hover:translate-x-0.5 transition-all shrink-0" />
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            <div className="pt-3 border-t border-slate-800 flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg text-xs font-medium text-slate-400 hover:bg-slate-800 transition-colors cursor-pointer"
              >
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : (
        <form onSubmit={(e) => handleSubmit(e, true)} className="p-5 space-y-4 overflow-y-auto flex-1 custom-scrollbar">
          {/* Selected Protocol Header Banner with 1-Click Switch Back */}
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl bg-slate-900/75 border border-slate-800/90">
            <div className="flex items-center gap-3 min-w-0">
              <div
                className={`w-9 h-9 rounded-lg border flex items-center justify-center shrink-0 ${activeProtocolMeta.accent}`}
              >
                <ActiveProtocolIcon className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-slate-100">
                    {activeProtocolMeta.label}
                  </span>
                  <span className="px-1.5 py-0.2 rounded bg-slate-950 border border-slate-800 font-mono text-[10px] text-slate-400">
                    {activeProtocolMeta.badge}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 truncate">{activeProtocolMeta.desc}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setStep('select')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 transition-colors cursor-pointer shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('change_protocol')}</span>
            </button>
          </div>

          {/* Group and Name */}
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-1">
              <label className="text-xs font-medium text-slate-300 mb-1 block">{t('session_group')}</label>
              <select
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              >
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    📁 {getGroupFullPath(g.id, groups)}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-span-2">
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-slate-300 block">{t('session_name')}</label>
                {!isCustomName && (
                  <span className="text-[10px] text-indigo-400 font-mono">
                    {t('dynamic_sync')}: {getPrefix(type)}&lt;{t('address_placeholder')}&gt;
                  </span>
                )}
              </div>
              <input
                type="text"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                required
                placeholder={t('session_name_placeholder')}
                className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          {/* Serial UART Communication Form */}
          {type === 'serial' && (
            <div className="space-y-3 p-3.5 bg-slate-950/60 border border-slate-800/80 rounded-xl">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-rose-300 flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5" />
                  {t('serial_config_title')}
                </span>
                <button
                  type="button"
                  onClick={refreshPorts}
                  disabled={isRefreshingPorts}
                  className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer"
                  title={t('rescan_serial_ports')}
                >
                  <RefreshCw className={`w-3 h-3 ${isRefreshingPorts ? 'animate-spin' : ''}`} />
                  <span>{t('refresh_ports')}</span>
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('serial_port')}
                  </label>
                  {availablePorts.length > 0 ? (
                    <select
                      value={serialPort}
                      onChange={(e) => handleSerialPortChange(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    >
                      {availablePorts.map((p) => (
                        <option key={p.port_name} value={p.port_name}>
                          {p.port_name} — {p.description}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={serialPort}
                      onChange={(e) => handleSerialPortChange(e.target.value)}
                      required
                      placeholder={t('serial_port_placeholder')}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  )}
                </div>

                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">{t('baud_rate')}</label>
                  <select
                    value={baudRate}
                    onChange={(e) => setBaudRate(Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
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

              <div className="grid grid-cols-4 gap-2">
                <div>
                  <label className="text-[11px] text-slate-400 mb-1 block">{t('data_bits_label')}</label>
                  <select
                    value={dataBits}
                    onChange={(e) => setDataBits(Number(e.target.value))}
                    className="w-full px-2 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                  >
                    <option value={8}>8</option>
                    <option value={7}>7</option>
                    <option value={6}>6</option>
                    <option value={5}>5</option>
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-slate-400 mb-1 block">{t('stop_bits_label')}</label>
                  <select
                    value={stopBits}
                    onChange={(e) => setStopBits(Number(e.target.value))}
                    className="w-full px-2 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                  >
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-slate-400 mb-1 block">{t('parity_label')}</label>
                  <select
                    value={parity}
                    onChange={(e) => setParity(e.target.value as 'none' | 'even' | 'odd')}
                    className="w-full px-2 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200"
                  >
                    <option value="none">{t('parity_none')}</option>
                    <option value="even">{t('parity_even')}</option>
                    <option value="odd">{t('parity_odd')}</option>
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-slate-400 mb-1 block">{t('flow_control_label')}</label>
                  <select
                    value={flowControl}
                    onChange={(e) => setFlowControl(e.target.value as 'none' | 'software' | 'hardware')}
                    className="w-full px-2 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200"
                  >
                    <option value="none">{t('flow_none')}</option>
                    <option value="software">{t('flow_software')}</option>
                    <option value="hardware">{t('flow_hardware')}</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                  {t('default_mode_label')}
                </label>
                <select
                  value={defaultMode}
                  onChange={(e) => setDefaultMode(e.target.value as 'agent' | 'shell' | 'native')}
                  className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                >
                  <option value="agent">{t('mode_agent_desc')}</option>
                  <option value="shell">{t('mode_shell_desc')}</option>
                  <option value="native">{t('mode_native_desc')}</option>
                </select>
              </div>
            </div>
          )}

          {/* X11 Display Server Configuration Form */}
          {type === 'x11' && (
            <div className="space-y-3 p-3.5 bg-slate-950/60 border border-slate-800/80 rounded-xl">
              <div className="text-xs font-semibold text-sky-300 flex items-center gap-1.5">
                <AppWindow className="w-3.5 h-3.5" />
                <span>{t('proto_x11')} (:0 · TCP 6000)</span>
              </div>
              <div>
                <select
                  value={x11Mode}
                  onChange={(e) => setX11Mode(e.target.value as 'embedded' | 'external')}
                  className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                >
                  <option value="embedded">{t('x11_mode_embedded')}</option>
                  <option value="external">{t('x11_mode_external')}</option>
                </select>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">{t('x11_forwarding_desc')}</p>
            </div>
          )}

          {/* SSH / Telnet / RDP / VNC / SPICE Network Form */}
          {type !== 'local' && type !== 'serial' && type !== 'x11' && (
            <div className="space-y-3 p-3.5 bg-slate-950/60 border border-slate-800/80 rounded-xl">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="text-xs font-semibold text-indigo-300 flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5" />
                  {t('auth_method')}
                </span>
                <div className="flex items-center gap-2">
                  {type === 'spice' && (
                    <>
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
                        className="flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-[11px] text-indigo-300 cursor-pointer"
                      >
                        <Upload className="w-3 h-3" />
                        <span>{t('spice_import_vv')}</span>
                      </button>
                    </>
                  )}
                  {savedSessions.length > 0 && (
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                      <span className="text-slate-500">{t('reuse_credentials')}</span>
                      <select
                        onChange={(e) => {
                          const target = savedSessions.find((s) => s.id === e.target.value);
                          if (target) {
                            if (target.user) setUser(target.user);
                            if (target.password) setPassword(target.password);
                            if (target.authType) setAuthType(target.authType);
                            if (target.keyPath) setKeyPath(target.keyPath);
                            if (target.jumpHost) setJumpHost(target.jumpHost);
                          }
                        }}
                        defaultValue=""
                        className="bg-slate-900 border border-slate-700 rounded px-2 py-0.5 text-[11px] text-indigo-300 focus:outline-none cursor-pointer"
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
              </div>

              {/* Host and Port */}
              <div className="grid grid-cols-3 gap-2.5">
                <div className="col-span-2">
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">{t('host_ip')}</label>
                  <input
                    type="text"
                    value={host}
                    onChange={(e) => handleHostChange(e.target.value)}
                    required
                    placeholder={t('host_placeholder')}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">{t('port')}</label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) => handlePortChange(e.target.value)}
                    placeholder={String(getDefaultPort(type))}
                    required
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Username (SSH / Telnet / RDP) */}
              {type !== 'vnc' && type !== 'spice' && (
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('username')}
                    {(type === 'ssh' || type === 'telnet') && <span className="text-rose-400 ml-1">*</span>}
                  </label>
                  <input
                    type="text"
                    value={user}
                    onChange={(e) => setUser(e.target.value)}
                    required={type === 'ssh' || type === 'telnet'}
                    placeholder={t('username_placeholder')}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              {/* SSH Auth Type Toggle */}
              {type === 'ssh' && (
                <div className="flex items-center gap-4 text-xs pt-1">
                  <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer">
                    <input
                      type="radio"
                      name="authType"
                      checked={authType === 'password'}
                      onChange={() => setAuthType('password')}
                      className="text-indigo-600 focus:ring-0"
                    />
                    <Lock className="w-3 h-3 text-slate-400" />
                    <span>{t('auth_password')}</span>
                  </label>
                  <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer">
                    <input
                      type="radio"
                      name="authType"
                      checked={authType === 'key'}
                      onChange={() => setAuthType('key')}
                      className="text-indigo-600 focus:ring-0"
                    />
                    <KeyRound className="w-3 h-3 text-slate-400" />
                    <span>{t('auth_key')}</span>
                  </label>
                </div>
              )}

              {/* Password Input */}
              {(type !== 'ssh' || authType === 'password') && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-medium text-slate-400">{t('password_label')}</label>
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
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 pr-8"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
                    >
                      {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
              )}

              {/* Private Key Input */}
              {type === 'ssh' && authType === 'key' && (
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('private_key_path')}
                  </label>
                  <input
                    type="text"
                    value={keyPath}
                    onChange={(e) => setKeyPath(e.target.value)}
                    placeholder={t('private_key_placeholder')}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              {/* RDP Specific Options (All RDP config consolidated into Session Editor) */}
              {type === 'rdp' && (
                <div className="space-y-2.5 pt-1">
                  <div>
                    <label className="text-[11px] text-slate-400 mb-1 block">{t('rdp_display_mode_label')}</label>
                    <select
                      value={rdpDisplayMode}
                      onChange={(e) => setRdpDisplayMode(e.target.value as 'embedded' | 'external' | 'web')}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                    >
                      <option value="embedded">{t('rdp_mode_embedded')}</option>
                      <option value="external">{t('rdp_mode_external')}</option>
                      <option value="web">{t('rdp_mode_web')}</option>
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-[11px] text-slate-400 mb-1 block">{t('rdp_resolution_label')}</label>
                      <select
                        value={rdpResolution}
                        onChange={(e) => setRdpResolution(e.target.value as 'smart' | '1920x1080' | '1600x900' | '1366x768' | 'fullscreen')}
                        className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200"
                      >
                        <option value="smart">{t('rdp_res_smart')}</option>
                        <option value="1920x1080">1920 × 1080</option>
                        <option value="1600x900">1600 × 900</option>
                        <option value="1366x768">1366 × 768</option>
                        <option value="fullscreen">{t('rdp_res_fullscreen')}</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-[11px] text-slate-400 mb-1 block">{t('rdp_audio_label')}</label>
                      <select
                        value={rdpAudio}
                        onChange={(e) => setRdpAudio(Number(e.target.value) as 0 | 1 | 2)}
                        className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200"
                      >
                        <option value={0}>{t('rdp_audio_local')}</option>
                        <option value={1}>{t('rdp_audio_remote')}</option>
                        <option value={2}>{t('rdp_audio_mute')}</option>
                      </select>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900/80 border border-slate-800 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={rdpClipboard}
                        onChange={(e) => setRdpClipboard(e.target.checked)}
                        className="rounded text-indigo-600"
                      />
                      <span className="truncate">{t('rdp_clipboard_label')}</span>
                    </label>
                    <label className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900/80 border border-slate-800 text-xs text-slate-300 cursor-pointer">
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
              )}

              {/* VNC Specific Options */}
              {type === 'vnc' && (
                <div className="flex items-center justify-between gap-3 pt-1">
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
                    className="px-2.5 py-1 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200"
                  >
                    <option value="fit">{t('vnc_scale_fit')}</option>
                    <option value="actual">{t('vnc_scale_actual')}</option>
                  </select>
                </div>
              )}

              {/* SPICE Specific Options (Consolidated into Session Editor — double-click connects immediately) */}
              {type === 'spice' && (
                <div className="space-y-2.5 pt-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-[11px] text-slate-400 mb-1 block">{t('spice_display_mode_label')}</label>
                      <select
                        value={spiceDisplayMode}
                        onChange={(e) => setSpiceDisplayMode(e.target.value as 'embedded' | 'external' | 'web')}
                        className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                      >
                        <option value="embedded">{t('spice_mode_embedded')}</option>
                        <option value="external">{t('spice_mode_external')}</option>
                        <option value="web">{t('spice_mode_web')}</option>
                      </select>
                    </div>
                    {spiceDisplayMode === 'embedded' && (
                      <div>
                        <label className="text-[11px] text-slate-400 mb-1 block">{t('vnc_scale_fit')}</label>
                        <select
                          value={spiceScaling}
                          onChange={(e) => setSpiceScaling(e.target.value as 'fit' | 'actual')}
                          className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                        >
                          <option value="fit">{t('vnc_scale_fit')}</option>
                          <option value="actual">{t('vnc_scale_actual')}</option>
                        </select>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => setSpiceShowAdvanced((v) => !v)}
                    className="text-[11px] text-indigo-300/90 hover:text-indigo-200 transition-colors cursor-pointer"
                  >
                    {spiceShowAdvanced ? '▾ ' : '▸ '}
                    {t('spice_advanced_options')}
                  </button>

                  {spiceShowAdvanced && (
                    <div className="space-y-2.5 p-2.5 rounded-lg bg-slate-900/60 border border-slate-800/80">
                      <div className="grid grid-cols-2 gap-2.5">
                        <div>
                          <label className="text-[11px] text-slate-400 mb-1 block">{t('spice_tls_port_label')}</label>
                          <input
                            type="number"
                            value={spiceTlsPort}
                            onChange={(e) => setSpiceTlsPort(e.target.value)}
                            placeholder="5901"
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 mb-1 block">{t('spice_proxy_label')}</label>
                          <input
                            type="text"
                            value={spiceProxy}
                            onChange={(e) => setSpiceProxy(e.target.value)}
                            placeholder={t('spice_proxy_placeholder')}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                          />
                        </div>
                      </div>
                      <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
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
                </div>
              )}

              {/* Optional Hybrid In-Tab Web Console URL for RDP / SPICE (Web mode only) */}
              {((type === 'rdp' && rdpDisplayMode === 'web') || (type === 'spice' && spiceDisplayMode === 'web')) && (
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('web_gateway_url_label')}
                  </label>
                  <input
                    type="text"
                    value={webGatewayUrl}
                    onChange={(e) => setWebGatewayUrl(e.target.value)}
                    placeholder={t('web_gateway_url_placeholder')}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              {/* Jump Host (SSH ProxyJump or Local Port Tunnel for RDP/VNC/SPICE) */}
              {(type === 'ssh' || isGraphicalType) && (
                <div className="space-y-2.5">
                  <div>
                    <div className="flex items-center justify-between gap-2 flex-wrap mb-1">
                      <label className="text-[11px] font-medium text-slate-400">{t('jump_host')}</label>
                      {isGraphicalType && savedSessions.some((s) => s.type === 'ssh' && s.host) ? (
                        <div className="flex items-center gap-1.5 text-[11px]">
                          <span className="text-slate-500">{t('tunnel_reuse_ssh')}</span>
                          <select
                            defaultValue=""
                            onChange={(e) => {
                              const sshSess = savedSessions.find((s) => s.id === e.target.value);
                              if (!sshSess || !sshSess.host) return;
                              const u = (sshSess.user || 'root').trim();
                              const p = sshSess.port || 22;
                              setJumpHost(`${u}@${sshSess.host}:${p}`);
                              if (sshSess.authType === 'key') {
                                setJumpHostAuthType('key');
                                setKeyPath(sshSess.keyPath || '');
                                setJumpHostPassword('');
                              } else {
                                setJumpHostAuthType('password');
                                setJumpHostPassword(sshSess.password || '');
                                setSaveJumpHostPassword(Boolean(sshSess.password));
                              }
                            }}
                            className="bg-slate-900 border border-slate-700 rounded px-2 py-0.5 text-[11px] text-indigo-300 focus:outline-none cursor-pointer"
                          >
                            <option value="" disabled>
                              {t('tunnel_select_ssh')}
                            </option>
                            {savedSessions
                              .filter((s) => s.type === 'ssh' && s.host)
                              .map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name} ({s.user || 'root'}@{s.host}:{s.port || 22})
                                </option>
                              ))}
                          </select>
                        </div>
                      ) : (
                        <span className="text-[10px] text-indigo-400 font-mono">
                          {isGraphicalType ? t('graphical_Bastion_hint') : t('jump_host_tip')}
                        </span>
                      )}
                    </div>
                    <input
                      type="text"
                      value={jumpHost}
                      onChange={(e) => setJumpHost(e.target.value)}
                      placeholder={t('jump_host_placeholder')}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>

                  {/* Independent SSH Tunnel Authentication (VNC / RDP / SPICE only) */}
                  {isGraphicalType && jumpHost.trim() && (
                    <div className="p-3 rounded-xl bg-slate-900/75 border border-indigo-500/25 space-y-2.5">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="text-[11px] font-semibold text-indigo-300 flex items-center gap-1.5">
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>{t('tunnel_auth_section')}</span>
                        </span>
                        <div className="flex items-center gap-3 text-[11px]">
                          <label className="flex items-center gap-1 text-slate-300 cursor-pointer">
                            <input
                              type="radio"
                              name="jumpHostAuthType"
                              checked={jumpHostAuthType === 'password'}
                              onChange={() => setJumpHostAuthType('password')}
                              className="text-indigo-600 focus:ring-0"
                            />
                            <span>{t('auth_password')}</span>
                          </label>
                          <label className="flex items-center gap-1 text-slate-300 cursor-pointer">
                            <input
                              type="radio"
                              name="jumpHostAuthType"
                              checked={jumpHostAuthType === 'key'}
                              onChange={() => setJumpHostAuthType('key')}
                              className="text-indigo-600 focus:ring-0"
                            />
                            <span>{t('auth_key')}</span>
                          </label>
                        </div>
                      </div>

                      {jumpHostAuthType === 'password' ? (
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <label className="text-[11px] text-slate-400">{t('tunnel_password_label')}</label>
                            <label className="flex items-center gap-1 text-[10px] text-slate-400 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={saveJumpHostPassword}
                                onChange={(e) => setSaveJumpHostPassword(e.target.checked)}
                                className="rounded text-indigo-600 focus:ring-0"
                              />
                              <span>{t('tunnel_save_password')}</span>
                            </label>
                          </div>
                          <div className="relative">
                            <input
                              type={showJumpHostPassword ? 'text' : 'password'}
                              value={jumpHostPassword}
                              onChange={(e) => setJumpHostPassword(e.target.value)}
                              placeholder={t('tunnel_password_placeholder')}
                              className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 pr-8"
                            />
                            <button
                              type="button"
                              onClick={() => setShowJumpHostPassword((v) => !v)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
                            >
                              {showJumpHostPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div>
                          <label className="text-[11px] text-slate-400 mb-1 block">{t('private_key_path')}</label>
                          <input
                            type="text"
                            value={keyPath}
                            onChange={(e) => setKeyPath(e.target.value)}
                            placeholder={t('tunnel_key_placeholder')}
                            className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* SSH ProxyCommand & RemoteCommand */}
              {type === 'ssh' && (
                <div className="grid grid-cols-1 gap-2.5">
                  <div>
                    <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                      {t('remote_command_label')}
                    </label>
                    <input
                      type="text"
                      value={remoteCommand}
                      onChange={(e) => setRemoteCommand(e.target.value)}
                      placeholder={t('remote_command_placeholder')}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                      {t('proxy_command_label')}
                    </label>
                    <input
                      type="text"
                      value={proxyCommand}
                      onChange={(e) => setProxyCommand(e.target.value)}
                      placeholder={t('proxy_command_placeholder')}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>
              )}

              {/* SSH Algorithm Compatibility & X11 Forwarding */}
              {type === 'ssh' && (
                <div className="space-y-2.5">
                  <div>
                    <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                      {t('ssh_algorithms_label')}
                    </label>
                    <select
                      value={sshAlgorithms}
                      onChange={(e) => setSshAlgorithms(e.target.value as 'legacy' | 'standard' | 'all')}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    >
                      <option value="legacy">{t('ssh_algo_legacy')}</option>
                      <option value="standard">{t('ssh_algo_standard')}</option>
                      <option value="all">{t('ssh_algo_all')}</option>
                    </select>
                  </div>

                  <label className="flex items-start gap-2.5 p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 hover:border-fuchsia-500/40 cursor-pointer transition-colors">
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
                      <p className="text-[10px] text-slate-400 leading-relaxed">
                        {t('x11_forwarding_desc')}
                      </p>
                    </div>
                  </label>
                </div>
              )}

              {/* Default Terminal Mode */}
              {!isGraphicalType && (
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('default_mode_label')}
                  </label>
                  <select
                    value={defaultMode}
                    onChange={(e) => setDefaultMode(e.target.value as 'agent' | 'shell' | 'native')}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="agent">{t('mode_agent_desc')}</option>
                    <option value="shell">{t('mode_shell_desc')}</option>
                    <option value="native">{t('mode_native_desc')}</option>
                  </select>
                </div>
              )}
            </div>
          )}

          {/* Per-Session Character Encoding (SSH / Telnet / Serial) */}
          {(type === 'ssh' || type === 'telnet' || type === 'serial') && (
            <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/80">
              <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                {t('session_encoding_label')}
              </label>
              <select
                value={encoding}
                onChange={(e) => setEncoding(e.target.value as SessionEncoding)}
                className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
              >
                <option value="auto">{t('session_encoding_auto')}</option>
                <option value="utf-8">{t('session_encoding_utf8')}</option>
                <option value="gb18030">{t('session_encoding_gb18030')}</option>
                <option value="big5">{t('session_encoding_big5')}</option>
                <option value="shift_jis">{t('session_encoding_shift_jis')}</option>
                <option value="euc-kr">{t('session_encoding_euc_kr')}</option>
              </select>
            </div>
          )}

          {/* Cross-Platform Vault Managed SSH Key & 2FA Authentication Binding (SSH / Telnet / Serial) */}
          {(type === 'ssh' || type === 'telnet' || type === 'serial') && (
            <div className="p-3 rounded-xl bg-slate-900/50 border border-slate-800/80 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-sky-300 flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>{t('session_2fa_vault_section')}</span>
                </span>
              </div>

              {type === 'ssh' && authType === 'key' && availableManagedKeys.length > 0 && (
                <div>
                  <label className="text-[11px] text-slate-400 mb-1 block">
                    {t('session_managed_ssh_key_label')}
                  </label>
                  <select
                    value={managedKeyId}
                    onChange={(e) => setManagedKeyId(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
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

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
                <div>
                  <label className="text-[11px] text-slate-400 mb-1 block">
                    {t('session_2fa_token_label')}
                  </label>
                  <select
                    value={totpEntryId}
                    onChange={(e) => setTotpEntryId(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">{t('session_2fa_token_none')}</option>
                    {availableTotps.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </div>

                <label
                  className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer ${
                    totpEntryId
                      ? 'bg-slate-950 border-slate-700/80 text-slate-200'
                      : 'bg-slate-950/40 border-slate-800/60 text-slate-500 cursor-not-allowed'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!totpEntryId}
                    checked={totpAutoFill}
                    onChange={(e) => setTotpAutoFill(e.target.checked)}
                    className="rounded text-indigo-600 focus:ring-0"
                  />
                  <span className="truncate">{t('session_2fa_autofill_label')}</span>
                </label>
              </div>
            </div>
          )}

          {/* Action Buttons */}
          <div className="pt-3 border-t border-slate-800 flex items-center justify-between">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg text-xs font-medium text-slate-400 hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {t('cancel')}
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={(e) => handleSubmit(e, false)}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-colors cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{t('save_session')}</span>
              </button>
              <button
                type="button"
                onClick={(e) => handleSubmit(e, true)}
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
