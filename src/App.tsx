import React, { useState } from 'react';
import { Session, AiConfig } from './types';
import { Sidebar } from './components/Sidebar';
import { TerminalView } from './components/TerminalView';
import { NewSessionModal } from './components/NewSessionModal';
import { SettingsModal } from './components/SettingsModal';
import { Terminal as TermIcon, Server, Network, Monitor, Cpu, X, Plus } from 'lucide-react';
import './App.css';

export function App() {
  const [sessions, setSessions] = useState<Session[]>([
    {
      id: 'local-1',
      name: '本地终端 (PowerShell)',
      type: 'local',
      active: true,
    },
  ]);
  const [activeSessionId, setActiveSessionId] = useState<string>('local-1');
  const [isNewSessionOpen, setIsNewSessionOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const [aiConfig, setAiConfig] = useState<AiConfig>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_ai_config');
      if (saved) {
        return JSON.parse(saved);
      }
    } catch {
      // ignore
    }
    return {
      enabled: true,
      apiKey: '',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };
  });

  const handleSaveAiConfig = (newConfig: AiConfig) => {
    setAiConfig(newConfig);
    try {
      localStorage.setItem('aiterminal_ai_config', JSON.stringify(newConfig));
    } catch {
      // ignore
    }
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId) || sessions[0];

  const handleCreateSession = (newSess: Omit<Session, 'id' | 'active'>) => {
    const id = `session-${Date.now()}`;
    const created: Session = {
      ...newSess,
      id,
      active: true,
    };
    setSessions((prev) => [...prev, created]);
    setActiveSessionId(id);
  };

  const handleCloseSession = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (sessions.length === 1) return; // Keep at least one

    const filtered = sessions.filter((s) => s.id !== id);
    setSessions(filtered);
    if (activeSessionId === id) {
      setActiveSessionId(filtered[0].id);
    }
  };

  const getSessionIcon = (type: Session['type']) => {
    switch (type) {
      case 'local':
        return <TermIcon className="w-3.5 h-3.5 text-emerald-400" />;
      case 'ssh':
        return <Server className="w-3.5 h-3.5 text-indigo-400" />;
      case 'telnet':
        return <Network className="w-3.5 h-3.5 text-amber-400" />;
      case 'serial':
        return <Cpu className="w-3.5 h-3.5 text-rose-400" />;
      case 'rdp':
        return <Monitor className="w-3.5 h-3.5 text-cyan-400" />;
    }
  };

  return (
    <div className="flex h-screen w-screen bg-[#090d16] text-slate-100 font-sans overflow-hidden">
      {/* Left Sidebar */}
      <Sidebar
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={setActiveSessionId}
        onNewSession={() => setIsNewSessionOpen(true)}
        onOpenSettings={() => setIsSettingsOpen(true)}
        isAiEnabled={aiConfig.enabled}
      />

      {/* Main Area */}
      <div className="flex-1 flex flex-col h-full overflow-hidden">
        {/* Top Tab Bar */}
        <div className="h-11 bg-[#0b0f19] border-b border-slate-800 flex items-center px-2 gap-1 overflow-x-auto select-none">
          {sessions.map((session) => {
            const isActive = session.id === activeSessionId;
            return (
              <div
                key={session.id}
                onClick={() => setActiveSessionId(session.id)}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-md text-xs cursor-pointer transition-all border ${
                  isActive
                    ? 'bg-[#090d16] text-slate-100 border-slate-700/80 shadow-sm font-medium'
                    : 'bg-transparent text-slate-400 border-transparent hover:bg-slate-800/40 hover:text-slate-200'
                }`}
              >
                {getSessionIcon(session.type)}
                <span className="max-w-[140px] truncate">{session.name}</span>
                {sessions.length > 1 && (
                  <button
                    onClick={(e) => handleCloseSession(e, session.id)}
                    className="p-0.5 rounded hover:bg-slate-700 text-slate-500 hover:text-slate-200 transition-colors"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}

          {/* Add Tab Button */}
          <button
            onClick={() => setIsNewSessionOpen(true)}
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors ml-1"
            title="新建会话标签"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Terminal Workspace Viewport */}
        <div className="flex-1 relative overflow-hidden">
          {activeSession && (
            <TerminalView
              key={activeSession.id}
              session={activeSession}
              aiConfig={aiConfig}
              onOpenSettings={() => setIsSettingsOpen(true)}
            />
          )}
        </div>
      </div>

      {/* Modals */}
      <NewSessionModal
        isOpen={isNewSessionOpen}
        onClose={() => setIsNewSessionOpen(false)}
        onCreate={handleCreateSession}
      />

      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        config={aiConfig}
        onSave={handleSaveAiConfig}
      />
    </div>
  );
}

export default App;
