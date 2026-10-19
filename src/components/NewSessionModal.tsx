import React, { useState } from 'react';
import { Session, SessionType } from '../types';
import { X, Terminal as TermIcon, Network, Monitor, Server, Cpu, Plus } from 'lucide-react';

interface NewSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreate: (session: Omit<Session, 'id' | 'active'>) => void;
}

export const NewSessionModal: React.FC<NewSessionModalProps> = ({
  isOpen,
  onClose,
  onCreate,
}) => {
  const [type, setType] = useState<SessionType>('local');
  const [name, setName] = useState('本地终端');
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState(22);
  const [user, setUser] = useState('root');
  const [serialPort, setSerialPort] = useState('COM1');
  const [baudRate, setBaudRate] = useState(9600);

  if (!isOpen) return null;

  const handleTypeSelect = (selected: SessionType) => {
    setType(selected);
    switch (selected) {
      case 'local':
        setName('本地终端 (PowerShell)');
        break;
      case 'ssh':
        setName(`SSH: ${host}`);
        setPort(22);
        break;
      case 'telnet':
        setName(`Telnet: ${host}`);
        setPort(23);
        break;
      case 'serial':
        setName(`Serial: ${serialPort} (${baudRate})`);
        break;
      case 'rdp':
        setName(`RDP: ${host}`);
        setPort(3389);
        break;
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onCreate({
      name,
      type,
      host: (type === 'ssh' || type === 'telnet' || type === 'rdp') ? host : undefined,
      port: (type === 'ssh' || type === 'telnet' || type === 'rdp') ? port : undefined,
      user: (type === 'ssh' || type === 'telnet' || type === 'rdp') ? user : undefined,
      serialPort: type === 'serial' ? serialPort : undefined,
      baudRate: type === 'serial' ? baudRate : undefined,
      dataBits: type === 'serial' ? 8 : undefined,
      stopBits: type === 'serial' ? 1 : undefined,
      parity: type === 'serial' ? 'none' : undefined,
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in">
      <div className="bg-slate-900 border border-slate-700 rounded-xl shadow-2xl w-full max-w-md overflow-hidden text-slate-100">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              <Plus className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-semibold text-sm text-slate-100">新建会话 (New Session)</h3>
              <p className="text-xs text-slate-400">选择连接协议并配置参数</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {/* Protocol Type Selector */}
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
                      ? 'bg-indigo-600/20 border-indigo-500 text-indigo-300'
                      : 'bg-slate-800/60 border-slate-700 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 mb-1" />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>

          {/* Session Name */}
          <div>
            <label className="text-xs font-medium text-slate-300 mb-1 block">会话标识名称</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* 串口配置表单 */}
          {type === 'serial' && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-xs font-medium text-slate-300 mb-1 block">串口端口 (Port / COM)</label>
                  <input
                    type="text"
                    value={serialPort}
                    onChange={(e) => setSerialPort(e.target.value)}
                    required
                    placeholder="COM1 或 /dev/ttyUSB0"
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-300 mb-1 block">波特率 (Baud Rate)</label>
                  <select
                    value={baudRate}
                    onChange={(e) => setBaudRate(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    <option value={9600}>9600 (交换机/路由器默认)</option>
                    <option value={115200}>115200 (常用/单板调试)</option>
                    <option value={19200}>19200</option>
                    <option value={38400}>38400</option>
                    <option value={57600}>57600</option>
                  </select>
                </div>
              </div>
              <div className="flex items-center justify-between px-3 py-2 bg-slate-950/60 border border-slate-800 rounded-lg text-[11px] text-slate-400 font-mono">
                <span>参数规范: 8 数据位 · 1 停止位 · 无校验 (8-N-1)</span>
                <span className="text-amber-400/80">无流控</span>
              </div>
            </div>
          )}

          {/* SSH / Telnet / RDP 远程网络配置表单 */}
          {type !== 'local' && type !== 'serial' && (
            <>
              {/* Host and Port */}
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <label className="text-xs font-medium text-slate-300 mb-1 block">服务器地址 (Host / IP)</label>
                  <input
                    type="text"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    required
                    placeholder="192.168.1.100"
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-300 mb-1 block">端口 (Port)</label>
                  <input
                    type="number"
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value))}
                    required
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Username */}
              <div>
                <label className="text-xs font-medium text-slate-300 mb-1 block">登录用户名 (Username)</label>
                <input
                  type="text"
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                  placeholder="root / admin"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </>
          )}

          <div className="pt-3 border-t border-slate-800 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg text-xs font-medium text-slate-400 hover:bg-slate-800 transition-colors"
            >
              取消
            </button>
            <button
              type="submit"
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 transition-colors shadow-md"
            >
              <Plus className="w-3.5 h-3.5" />
              创建并开启会话
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
