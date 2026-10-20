import React, { useState, useEffect } from 'react';
import { Session, SessionType, SessionGroup, SavedSession } from '../types';
import { X, Terminal as TermIcon, Network, Monitor, Server, Cpu, Plus, Eye, EyeOff, Save, Play, RefreshCw, KeyRound, Lock } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';

interface NewSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (session: Omit<Session, 'id' | 'active'>, openImmediately: boolean) => void;
  initialData?: SavedSession | null;
  groups: SessionGroup[];
  defaultGroupId?: string;
  savedSessions?: SavedSession[];
}

export const NewSessionModal: React.FC<NewSessionModalProps> = ({
  isOpen,
  onClose,
  onSave,
  initialData,
  groups,
  defaultGroupId,
  savedSessions = [],
}) => {
  const [type, setType] = useState<SessionType>('local');
  const [name, setName] = useState('本地终端');
  const [groupId, setGroupId] = useState(defaultGroupId || 'default');
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState(22);
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [authType, setAuthType] = useState<'password' | 'key'>('password');
  const [keyPath, setKeyPath] = useState('');
  const [jumpHost, setJumpHost] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [savePassword, setSavePassword] = useState(true);

  // Serial parameters
  const [serialPort, setSerialPort] = useState('COM1');
  const [baudRate, setBaudRate] = useState(9600);
  const [availablePorts, setAvailablePorts] = useState<string[]>([]);
  const [isRefreshingPorts, setIsRefreshingPorts] = useState(false);

  // 记录会话名称是否被用户手动定制
  const [isCustomName, setIsCustomName] = useState(false);

  // 获取协议名称前缀（如 'SSH: ', 'Telnet: ', 'Serial: ', 'RDP: '）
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
        return '本地终端 (PowerShell)';
    }
  };

  // 生成默认会话名称
  const getDefaultName = (proto: SessionType, targetHost: string, targetPort?: string, targetBaud?: number): string => {
    switch (proto) {
      case 'ssh':
        return `SSH: ${targetHost || '127.0.0.1'}`;
      case 'telnet':
        return `Telnet: ${targetHost || '127.0.0.1'}`;
      case 'serial':
        return `Serial: ${targetPort || 'COM1'} (${targetBaud || 9600})`;
      case 'rdp':
        return `RDP: ${targetHost || '127.0.0.1'}`;
      case 'local':
        return '本地终端 (PowerShell)';
    }
  };

  // 加载系统真实串口列表
  const refreshPorts = async () => {
    setIsRefreshingPorts(true);
    try {
      const ports = await invoke<string[]>('list_serial_ports');
      setAvailablePorts(ports || []);
      if (ports && ports.length > 0 && (!serialPort || serialPort === 'COM1')) {
        setSerialPort(ports[0]);
      }
    } catch (err) {
      console.error('获取串口设备列表失败:', err);
    } finally {
      setIsRefreshingPorts(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      refreshPorts();
      if (initialData) {
        setType(initialData.type);
        setName(initialData.name);
        setIsCustomName(true);
        setGroupId(initialData.groupId || 'default');
        setHost(initialData.host || '127.0.0.1');
        setPort(initialData.port || (initialData.type === 'ssh' ? 22 : initialData.type === 'telnet' ? 23 : 3389));
        setUser(initialData.user || '');
        setPassword(initialData.password || '');
        setAuthType(initialData.authType || 'password');
        setKeyPath(initialData.keyPath || '');
        setJumpHost(initialData.jumpHost || '');
        setSerialPort(initialData.serialPort || 'COM1');
        setBaudRate(initialData.baudRate || 9600);
      } else {
        setType('local');
        setName('本地终端 (PowerShell)');
        setIsCustomName(false);
        setGroupId(defaultGroupId || 'default');
        setHost('127.0.0.1');
        setPort(22);
        setUser('');
        setPassword('');
        setKeyPath('');
        setJumpHost('');
        setSerialPort('COM1');
        setBaudRate(9600);
      }
    }
  }, [isOpen, initialData, defaultGroupId]);

  if (!isOpen) return null;

  const handleTypeSelect = (selected: SessionType) => {
    setType(selected);
    if (!initialData) {
      if (!isCustomName) {
        setName(getDefaultName(selected, host, serialPort, baudRate));
      }
      switch (selected) {
        case 'ssh':
          setPort(22);
          break;
        case 'telnet':
          setPort(23);
          break;
        case 'rdp':
          setPort(3389);
          break;
      }
    }
  };

  // 服务器主机地址变化时：默认名称动态跟随，保留前缀
  const handleHostChange = (newHost: string) => {
    setHost(newHost);
    const prefix = getPrefix(type);
    if (!isCustomName || name === '' || name.startsWith(prefix)) {
      setName(`${prefix}${newHost}`);
    }
  };

  // 串口端口变化时：默认名称动态跟随
  const handleSerialPortChange = (newPort: string) => {
    setSerialPort(newPort);
    if (!isCustomName || name === '' || name.startsWith('Serial: ')) {
      setName(`Serial: ${newPort} (${baudRate})`);
    }
  };

  // 串口波特率变化时：默认名称动态跟随
  const handleBaudRateChange = (newBaud: number) => {
    setBaudRate(newBaud);
    if (!isCustomName || name === '' || name.startsWith('Serial: ')) {
      setName(`Serial: ${serialPort} (${newBaud})`);
    }
  };

  // 用户手动输入名称时的处理
  const handleNameChange = (newName: string) => {
    setName(newName);
    const defaultVal = getDefaultName(type, host, serialPort, baudRate);
    const prefix = getPrefix(type);
    if (newName === defaultVal || newName === prefix) {
      setIsCustomName(false);
    } else {
      setIsCustomName(true);
    }
  };

  const handleSubmit = (e: React.FormEvent, openImmediately: boolean) => {
    e.preventDefault();
    onSave(
      {
        name: name.trim() || '未命名会话',
        type,
        groupId,
        host: type !== 'local' && type !== 'serial' ? host.trim() : undefined,
        port: type !== 'local' && type !== 'serial' ? port : undefined,
        user: type !== 'local' && type !== 'serial' ? user.trim() : undefined,
        password: savePassword && (type === 'ssh' || type === 'telnet' || type === 'rdp') ? password : undefined,
        authType: type === 'ssh' ? authType : undefined,
        keyPath: type === 'ssh' && authType === 'key' ? keyPath.trim() : undefined,
        jumpHost: type === 'ssh' && jumpHost.trim() ? jumpHost.trim() : undefined,
        serialPort: type === 'serial' ? serialPort.trim() : undefined,
        baudRate: type === 'serial' ? baudRate : undefined,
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
                {initialData ? '编辑会话属性 (Edit Session)' : '新建会话 (New Session)'}
              </h3>
              <p className="text-[11px] text-slate-400">配置主机、认证账号、分组与串口通讯参数</p>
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
            <label className="text-xs font-medium text-slate-300 mb-1.5 block">连接协议 (Protocol)</label>
            <div className="grid grid-cols-5 gap-1.5">
              {[
                { type: 'local' as SessionType, label: '本地终端', icon: TermIcon },
                { type: 'ssh' as SessionType, label: 'SSH', icon: Server },
                { type: 'telnet' as SessionType, label: 'Telnet', icon: Network },
                { type: 'serial' as SessionType, label: '串口 Console', icon: Cpu },
                { type: 'rdp' as SessionType, label: 'RDP 桌面', icon: Monitor },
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
              <label className="text-xs font-medium text-slate-300 mb-1 block">所属分组 (Group)</label>
              <select
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              >
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    📁 {g.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-span-2">
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-slate-300 block">会话名称 (Name)</label>
                {!isCustomName && (
                  <span className="text-[10px] text-indigo-400 font-mono">动态同步: {getPrefix(type)}&lt;地址&gt;</span>
                )}
              </div>
              <input
                type="text"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                required
                placeholder="例如: 生产 Web 服务器 01"
                className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          {/* 串口通讯配置表单 */}
          {type === 'serial' && (
            <div className="space-y-3 p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-rose-300 flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5" />
                  串口通信参数配置 (RS-232 / USB UART)
                </span>
                <button
                  type="button"
                  onClick={refreshPorts}
                  disabled={isRefreshingPorts}
                  className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-indigo-300 transition-colors"
                  title="重新扫描系统 COM 端口"
                >
                  <RefreshCw className={`w-3 h-3 ${isRefreshingPorts ? 'animate-spin' : ''}`} />
                  <span>刷新端口</span>
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    串口端口 (COM / TTY)
                  </label>
                  {availablePorts.length > 0 ? (
                    <select
                      value={serialPort}
                      onChange={(e) => handleSerialPortChange(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    >
                      {availablePorts.map((p) => (
                        <option key={p} value={p}>
                          {p} (已检测可用)
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={serialPort}
                      onChange={(e) => handleSerialPortChange(e.target.value)}
                      required
                      placeholder="COM1 或 /dev/ttyUSB0"
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  )}
                </div>

                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">波特率 (Baud Rate)</label>
                  <select
                    value={baudRate}
                    onChange={(e) => handleBaudRateChange(Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    <option value={9600}>9600 (交换机/路由器默认)</option>
                    <option value={115200}>115200 (单板/Linux通用)</option>
                    <option value={19200}>19200</option>
                    <option value={38400}>38400</option>
                    <option value={57600}>57600</option>
                    <option value={4800}>4800</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center justify-between px-3 py-1.5 bg-slate-900/80 border border-slate-800 rounded-lg text-[11px] text-slate-400 font-mono">
                <span>参数规范: 8 数据位 · 1 停止位 · 无校验 (8-N-1)</span>
                <span className="text-amber-400/90 font-medium">无流控</span>
              </div>
            </div>
          )}

          {/* SSH / Telnet / RDP 网络主机与账号凭据表单 */}
          {type !== 'local' && type !== 'serial' && (
            <div className="space-y-3 p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="text-xs font-semibold text-indigo-300 flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5" />
                  网络主机与认证凭据 (Credentials)
                </span>
                {savedSessions.length > 0 && (
                  <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                    <span className="text-slate-500">套用已有凭据:</span>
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
                      <option value="" disabled>选择会话复制凭据...</option>
                      {savedSessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.user || '未设账号'})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {/* Host and Port */}
              <div className="grid grid-cols-3 gap-2.5">
                <div className="col-span-2">
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">服务器地址 (Host / IP)</label>
                  <input
                    type="text"
                    value={host}
                    onChange={(e) => handleHostChange(e.target.value)}
                    required
                    placeholder="192.168.1.100 或 example.com"
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">端口 (Port)</label>
                  <input
                    type="number"
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value))}
                    required
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Username */}
              <div>
                <label className="text-[11px] font-medium text-slate-400 mb-1 block">登录账号 (Username)</label>
                <input
                  type="text"
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                  placeholder="root / admin / ubuntu"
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
                    <span>密码认证 (Password)</span>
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
                    <span>公私钥认证 (Private Key)</span>
                  </label>
                </div>
              )}

              {/* Password Input */}
              {(type !== 'ssh' || authType === 'password') && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-medium text-slate-400">登录密码 (Password)</label>
                    <label className="flex items-center gap-1 text-[10px] text-slate-400 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={savePassword}
                        onChange={(e) => setSavePassword(e.target.checked)}
                        className="rounded text-indigo-600 focus:ring-0"
                      />
                      <span>保存密码</span>
                    </label>
                  </div>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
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
                    私钥文件路径 (Private Key Path)
                  </label>
                  <input
                    type="text"
                    value={keyPath}
                    onChange={(e) => setKeyPath(e.target.value)}
                    placeholder="例如: C:\Users\user\.ssh\id_rsa"
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              {/* Jump Host (ProxyJump) */}
              {type === 'ssh' && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-medium text-slate-400">
                      跳板机 / 堡垒机 (ProxyJump，可选)
                    </label>
                    <span className="text-[10px] text-indigo-400 font-mono">类似 Termius 穿透内网</span>
                  </div>
                  <input
                    type="text"
                    value={jumpHost}
                    onChange={(e) => setJumpHost(e.target.value)}
                    placeholder="例如: jumpuser@1.2.3.4:22 或 1.2.3.4"
                    className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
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
              取消
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={(e) => handleSubmit(e, false)}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-colors cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>仅保存会话</span>
              </button>
              <button
                type="button"
                onClick={(e) => handleSubmit(e, true)}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 transition-colors shadow-md shadow-indigo-600/30 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>保存并连接 ↵</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
