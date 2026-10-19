import React from 'react';
import { Session } from '../types';
import { Terminal, Server, Network, Monitor, Cpu, Plus, Settings, Sparkles } from 'lucide-react';

interface SidebarProps {
  sessions: Session[];
  activeSessionId: string;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onOpenSettings: () => void;
  isAiEnabled: boolean;
}

export const Sidebar: React.FC<SidebarProps> = ({
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  onOpenSettings,
  isAiEnabled,
}) => {
  const getIcon = (type: Session['type']) => {
    switch (type) {
      case 'local':
        return <Terminal className="w-4 h-4 text-emerald-400" />;
      case 'ssh':
        return <Server className="w-4 h-4 text-indigo-400" />;
      case 'telnet':
        return <Network className="w-4 h-4 text-amber-400" />;
      case 'serial':
        return <Cpu className="w-4 h-4 text-rose-400" />;
      case 'rdp':
        return <Monitor className="w-4 h-4 text-cyan-400" />;
    }
  };

  return (
    <div className="w-60 h-full bg-[#0b0f19] border-r border-slate-800 flex flex-col justify-between select-none">
      {/* Top Brand & Actions */}
      <div>
        {/* App Title */}
        <div className="h-11 px-4 border-b border-slate-800/80 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-md bg-gradient-to-tr from-indigo-600 to-violet-500 flex items-center justify-center text-white shadow-sm font-bold text-xs">
              AI
            </div>
            <span className="font-semibold text-xs text-slate-200 tracking-wide">AITerminal</span>
          </div>
          <button
            onClick={onNewSession}
            className="p-1 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
            title="新建会话"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>

        {/* Sessions Section */}
        <div className="p-2">
          <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider px-2 py-1 flex items-center justify-between">
            <span>活跃会话 ({sessions.length})</span>
          </div>

          <div className="space-y-1 mt-1">
            {sessions.map((session) => {
              const isActive = session.id === activeSessionId;
              return (
                <button
                  key={session.id}
                  onClick={() => onSelectSession(session.id)}
                  className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs transition-all ${
                    isActive
                      ? 'bg-slate-800 text-slate-100 font-medium border border-slate-700/60 shadow-sm'
                      : 'text-slate-400 hover:bg-slate-800/40 hover:text-slate-200'
                  }`}
                >
                  {getIcon(session.type)}
                  <span className="truncate flex-1 text-left">{session.name}</span>
                  {isActive && <div className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Bottom Status & Settings */}
      <div className="p-2 border-t border-slate-800/80 space-y-1">
        {/* AI Status Pill */}
        <button
          onClick={onOpenSettings}
          className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-300 hover:border-slate-700 transition-colors"
        >
          <div className="flex items-center gap-1.5">
            <Sparkles className={`w-3.5 h-3.5 ${isAiEnabled ? 'text-indigo-400' : 'text-slate-500'}`} />
            <span className="text-[11px]">{isAiEnabled ? 'Workbench AI: 运行中' : 'AI 未启用'}</span>
          </div>
          <div className={`w-2 h-2 rounded-full ${isAiEnabled ? 'bg-indigo-400 animate-pulse' : 'bg-slate-600'}`} />
        </button>

        {/* Settings button */}
        <button
          onClick={onOpenSettings}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors"
        >
          <Settings className="w-4 h-4" />
          <span>系统与大模型设置</span>
        </button>
      </div>
    </div>
  );
};
