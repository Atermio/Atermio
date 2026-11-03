import React, { useState, useEffect } from 'react';
import { SessionType, SessionGroup, SavedSession } from '../types';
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
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { getGroupFullPath } from '../utils/sessionStorage';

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
  const [type, setType] = useState<SessionType>('local');
  const [name, setName] = useState(t('local_terminal_label'));
  const [groupId, setGroupId] = useState(defaultGroupId || 'default');
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState(22);
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [authType, setAuthType] = useState<'password' | 'key'>('password');
  const [keyPath, setKeyPath] = useState('');
  const [jumpHost, setJumpHost] = useState('');
  const [sshAlgorithms, setSshAlgorithms] = useState<'legacy' | 'standard' | 'all'>('legacy');
  const [defaultMode, setDefaultMode] = useState<'native' | 'shell' | 'agent'>('agent');
  const [showPassword, setShowPassword] = useState(false);
  const [savePassword, setSavePassword] = useState(true);

  // Serial parameters
  const [serialPort, setSerialPort] = useState('COM1');
  const [baudRate, setBaudRate] = useState(9600);
  const [availablePorts, setAvailablePorts] = useState<string[]>([]);
  const [isRefreshingPorts, setIsRefreshingPorts] = useState(false);

  // Track whether session name was manually customized by user
  const [isCustomName, setIsCustomName] = useState(false);

  // Protocol name prefix ('SSH: ', 'Telnet: ', etc.)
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
      case 'local':
        return t('local_terminal_label');
    }
  };

  // Scan system serial ports
  const refreshPorts = async () => {
    setIsRefreshingPorts(true);
    try {
      const ports = await invoke<string[]>('list_serial_ports');
      setAvailablePorts(ports || []);
      if (ports && ports.length > 0 && !ports.includes(serialPort)) {
        setSerialPort(ports[0]);
      }
    } catch (err) {
      console.error('Failed to list serial ports:', err);
    } finally {
      setIsRefreshingPorts(false);
    }
  };

  useEffect(() => {
    if (isOpen && type === 'serial') {
      refreshPorts();
    }
  }, [isOpen, type]);

  useEffect(() => {
    if (initialData) {
      setType(initialData.type);
      setName(initialData.name);
      setGroupId(initialData.groupId || defaultGroupId || 'default');
      setHost(initialData.host || '127.0.0.1');
      setPort(initialData.port || (initialData.type === 'telnet' ? 23 : initialData.type === 'rdp' ? 3389 : 22));
      setUser(initialData.user || '');
      setPassword(initialData.password || '');
      setAuthType(initialData.authType || 'password');
      setKeyPath(initialData.keyPath || '');
      setJumpHost(initialData.jumpHost || '');
      setSshAlgorithms(initialData.sshAlgorithms || 'legacy');
      setDefaultMode(initialData.defaultMode || 'agent');
      setSerialPort(initialData.serialPort || 'COM1');
      setBaudRate(initialData.baudRate || 9600);
      setIsCustomName(true);
    } else {
      setType('ssh');
      setHost('127.0.0.1');
      setPort(22);
      setUser('');
      setPassword('');
      setAuthType('password');
      setKeyPath('');
      setJumpHost('');
      setSshAlgorithms('legacy');
      setDefaultMode('agent');
      setSerialPort('COM1');
      setBaudRate(9600);
      setName('SSH: 127.0.0.1');
      setIsCustomName(false);
      setGroupId(defaultGroupId || 'default');
    }
  }, [initialData, isOpen, defaultGroupId]);

  if (!isOpen) return null;

  const getPortProtocolPrefix = (portNum: number): string => {
    return COMMON_PORT_PROTOCOLS[portNum] || (portNum ? String(portNum) : '');
  };

  const handleTypeSelect = (newType: SessionType) => {
    setType(newType);
    let defaultPort = 22;
    if (newType === 'telnet') defaultPort = 23;
    if (newType === 'rdp') defaultPort = 3389;
    setPort(defaultPort);

    if (newType === 'telnet' || newType === 'serial') {
      setDefaultMode('native');
    }

    if (newType === 'serial') {
      refreshPorts();
    }

    const match = name.match(/^([^:]+):\s*(.*)$/);
    if (match) {
      if (newType === 'local') {
        setName(t('local_terminal_label'));
      } else if (newType === 'serial') {
        setName(`Serial: ${serialPort}`);
      } else {
        const prefixStr = newType === 'ssh' ? 'SSH' : newType === 'telnet' ? 'Telnet' : newType === 'rdp' ? 'RDP' : newType;
        setName(`${prefixStr}: ${match[2] || host}`);
      }
    } else if (!isCustomName) {
      if (newType === 'local') {
        setName(t('local_terminal_label'));
      } else if (newType === 'serial') {
        setName(`Serial: ${serialPort}`);
      } else {
        setName(`${getPrefix(newType)}${host}`);
      }
    }
  };

  const handlePortChange = (newPort: number) => {
    setPort(newPort);

    if (newPort === 22 && type !== 'ssh') {
      setType('ssh');
    } else if (newPort === 23 && type !== 'telnet') {
      setType('telnet');
      setDefaultMode('native');
    } else if (newPort === 3389 && type !== 'rdp') {
      setType('rdp');
    }

    const match = name.match(/^([^:]+):\s*(.*)$/);
    const newPrefix = getPortProtocolPrefix(newPort);
    if (match) {
      if (newPrefix) {
        setName(`${newPrefix}: ${match[2]}`);
      }
    } else if (!isCustomName && type !== 'local' && type !== 'serial') {
      if (newPrefix) {
        setName(`${newPrefix}: ${host}`);
      }
    }
  };

  // Sync name dynamically when host changes
  const handleHostChange = (newHost: string) => {
    setHost(newHost);
    if (!isCustomName && type !== 'local' && type !== 'serial') {
      setName(`${getPrefix(type)}${newHost}`);
    }
  };

  // Sync name dynamically when serial port changes
  const handleSerialPortChange = (newPort: string) => {
    setSerialPort(newPort);
    if (!isCustomName && type === 'serial') {
      setName(`Serial: ${newPort}`);
    }
  };

  // Lock custom name state when user edits manually
  const handleNameChange = (val: string) => {
    setName(val);
    setIsCustomName(true);
  };

  const handleSubmit = (e: React.FormEvent, openImmediately: boolean = false) => {
    e.preventDefault();
    onSave(
      {
        name: name.trim() || t('sessions'),
        type,
        groupId,
        host: type !== 'local' && type !== 'serial' ? host : undefined,
        port: type !== 'local' && type !== 'serial' ? Number(port) : undefined,
        user: type !== 'local' && type !== 'serial' ? user : undefined,
        password: savePassword && password ? password : undefined,
        authType: type === 'ssh' ? authType : undefined,
        keyPath: type === 'ssh' && authType === 'key' ? keyPath : undefined,
        jumpHost: type === 'ssh' && jumpHost ? jumpHost : undefined,
        sshAlgorithms: type === 'ssh' ? sshAlgorithms : undefined,
        defaultMode: type !== 'rdp' ? defaultMode : undefined,
        serialPort: type === 'serial' ? serialPort : undefined,
        baudRate: type === 'serial' ? Number(baudRate) : undefined,
        dataBits: type === 'serial' ? 8 : undefined,
        stopBits: type === 'serial' ? 1 : undefined,
        parity: type === 'serial' ? 'none' : undefined,
      },
      openImmediately
    );
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm animate-in fade-in">
      <div className="bg-[#0b101d] border border-slate-700/80 rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden text-slate-100 flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-800 bg-[#0d1322]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              {initialData ? <Save className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
            </div>
            <div>
              <h3 className="font-semibold text-sm text-slate-100">
                {initialData ? t('edit_session_title') : t('new_session_title')}
              </h3>
              <p className="text-[11px] text-slate-400">{t('new_session_subtitle')}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => handleSubmit(e, true)} className="p-5 space-y-4 overflow-y-auto flex-1">
          {/* Protocol Type Selector */}
          <div>
            <label className="text-xs font-medium text-slate-300 mb-1.5 block">{t('conn_protocol')}</label>
            <div className="grid grid-cols-5 gap-1.5">
              {[
                { type: 'local' as SessionType, label: t('proto_local'), icon: TermIcon },
                { type: 'ssh' as SessionType, label: t('proto_ssh'), icon: Server },
                { type: 'telnet' as SessionType, label: t('proto_telnet'), icon: Network },
                { type: 'serial' as SessionType, label: t('proto_serial'), icon: Cpu },
                { type: 'rdp' as SessionType, label: t('proto_rdp'), icon: Monitor },
              ].map((item) => {
                const Icon = item.icon;
                const isSelected = type === item.type;
                return (
                  <button
                    key={item.type}
                    type="button"
                    onClick={() => handleTypeSelect(item.type)}
                    className={`flex flex-col items-center justify-center py-2 px-1 rounded-lg border text-[11px] font-medium transition-all ${
                      isSelected
                        ? 'bg-indigo-600/25 border-indigo-500 text-indigo-300 shadow-sm'
                        : 'bg-slate-900/60 border-slate-800 text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 mb-1" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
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
                  <span className="text-[10px] text-indigo-400 font-mono">{t('dynamic_sync')}: {getPrefix(type)}&lt;{t('address_placeholder')}&gt;</span>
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

          {/* Serial communication form */}
          {type === 'serial' && (
            <div className="space-y-3 p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-rose-300 flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5" />
                  {t('serial_config_title')}
                </span>
                <button
                  type="button"
                  onClick={refreshPorts}
                  disabled={isRefreshingPorts}
                  className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-indigo-300 transition-colors"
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
                        <option key={p} value={p}>
                          {p} ({t('available_devices')})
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
                    <option value={19200}>19200</option>
                    <option value={38400}>38400</option>
                    <option value={57600}>57600</option>
                    <option value={4800}>4800</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center justify-between px-3 py-1.5 bg-slate-900/80 border border-slate-800 rounded-lg text-[11px] text-slate-400 font-mono">
                <span>{t('serial_format')}</span>
                <span className="text-amber-400/90 font-medium">{t('no_flow_control')}</span>
              </div>
            </div>
          )}

          {/* SSH / Telnet / RDP network host and credentials form */}
          {type !== 'local' && type !== 'serial' && (
            <div className="space-y-3 p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="text-xs font-semibold text-indigo-300 flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5" />
                  {t('auth_method')}
                </span>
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
                      <option value="" disabled>{t('select_credentials')}</option>
                      {savedSessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.user || t('account_not_set')})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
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
                    value={port}
                    onChange={(e) => handlePortChange(Number(e.target.value))}
                    required
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Username */}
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

              {/* Jump Host (ProxyJump) */}
              {type === 'ssh' && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-medium text-slate-400">
                      {t('jump_host')}
                    </label>
                    <span className="text-[10px] text-indigo-400 font-mono">{t('jump_host_tip')}</span>
                  </div>
                  <input
                    type="text"
                    value={jumpHost}
                    onChange={(e) => setJumpHost(e.target.value)}
                    placeholder={t('jump_host_placeholder')}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              {/* SSH Algorithm Compatibility */}
              {type === 'ssh' && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-medium text-slate-400">
                      {t('ssh_algorithms_label')}
                    </label>
                  </div>
                  <select
                    value={sshAlgorithms}
                    onChange={(e) => setSshAlgorithms(e.target.value as any)}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="legacy">{t('ssh_algo_legacy')}</option>
                    <option value="standard">{t('ssh_algo_standard')}</option>
                    <option value="all">{t('ssh_algo_all')}</option>
                  </select>
                </div>
              )}

              {/* Default Terminal Mode */}
              {type !== 'rdp' && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-medium text-slate-400">
                      {t('default_mode_label')}
                    </label>
                  </div>
                  <select
                    value={defaultMode}
                    onChange={(e) => setDefaultMode(e.target.value as any)}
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

          {/* Action Buttons */}
          <div className="pt-3 border-t border-slate-800 flex items-center justify-between">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg text-xs font-medium text-slate-400 hover:bg-slate-800 transition-colors"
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
      </div>
    </div>
  );
};
