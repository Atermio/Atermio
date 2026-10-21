import React, { useEffect, useState } from 'react';
import { Session, AiConfig } from '../types';
import { AgentStreamView } from './AgentStreamView';
import { Terminal as TerminalIcon, Bot } from 'lucide-react';

interface TerminalViewProps {
  session: Session;
  aiConfig: AiConfig;
  isActive?: boolean;
  onOpenSettings?: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onUpdateSessionCredentials?: (user?: string, pass?: string) => void;
  onSplitScreen?: (direction: 'right' | 'down' | 'left' | 'up') => void;
  isSplitMode?: boolean;
  onCloseSplit?: () => void;
  onCloseSession?: () => void;
}

export const TerminalView: React.FC<TerminalViewProps> = ({
  session,
  aiConfig,
  isActive = true,
  onOpenSettings,
  onUpdateSessionStatus,
  onUpdateSessionCredentials,
  onSplitScreen,
  isSplitMode,
  onCloseSplit,
  onCloseSession,
}) => {
  // Mode switcher: 'agent' (AI features enabled) vs 'shell' (AI features disabled, pure shell)
  // Default to 'agent' mode to offer the full Alibaba Cloud Workbench experience!
  const [activeMode, setActiveMode] = useState<'agent' | 'shell'>('agent');

  // Global hotkey: Ctrl+Shift+I to toggle between Shell and Agent mode
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'I' || e.key === 'i')) {
        e.preventDefault();
        setActiveMode((prev) => (prev === 'agent' ? 'shell' : 'agent'));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  return (
    <div className="relative w-full h-full bg-[#090d16] flex flex-col overflow-hidden">
      {/* Top Toolbar */}
      <div className="h-8 bg-[#0b101c] border-b border-slate-800/80 px-3 flex items-center justify-between text-xs select-none flex-shrink-0 z-20">
        <div className="flex items-center gap-2 text-slate-300 font-mono text-xs">
          <span className="font-semibold text-slate-200">
            {session.name}
          </span>
        </div>

        {/* Right: Alibaba Cloud Workbench segmented mode switcher */}
        <div className="flex items-center gap-2">
          <div className="bg-[#070b14] p-0.5 rounded-lg border border-slate-800 flex items-center gap-0.5 shadow-inner">
            <button
              type="button"
              onClick={() => setActiveMode('shell')}
              className={`flex items-center gap-1.5 px-3 py-1 rounded text-xs transition-all cursor-pointer ${
                activeMode === 'shell'
                  ? 'bg-slate-700/90 text-white font-medium shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
              title="切换为原生 Shell 纯终端模式（关闭 AI 拦截）"
            >
              <TerminalIcon className="w-3.5 h-3.5 text-emerald-400" />
              <span>Shell</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveMode('agent')}
              className={`flex items-center gap-1.5 px-3 py-1 rounded text-xs transition-all cursor-pointer ${
                activeMode === 'agent'
                  ? 'bg-blue-600 text-white font-medium shadow-md shadow-blue-600/30'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
              title="开启 Agent 智能终端模式 (Ctrl+Shift+I)"
            >
              <Bot className="w-3.5 h-3.5 text-cyan-300" />
              <span>Agent</span>
              <span className="text-[10px] text-blue-200/90 bg-blue-700/60 px-1 py-0.2 rounded ml-0.5">
                Ctrl+Shift+I
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Unified Terminal Viewport */}
      <div className="flex-1 min-h-0 relative overflow-hidden flex flex-col">
        <AgentStreamView
          session={session}
          aiConfig={aiConfig}
          isActive={isActive}
          isAgentActive={activeMode === 'agent'}
          onToggleAgent={() => setActiveMode((prev) => (prev === 'agent' ? 'shell' : 'agent'))}
          onOpenSettings={onOpenSettings}
          onUpdateSessionStatus={onUpdateSessionStatus}
          onUpdateSessionCredentials={onUpdateSessionCredentials}
          onSplitScreen={onSplitScreen}
          isSplitMode={isSplitMode}
          onCloseSplit={onCloseSplit}
          onCloseSession={onCloseSession}
        />
      </div>
    </div>
  );
};
