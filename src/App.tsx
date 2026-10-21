import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Session, SessionGroup, SavedSession, AiConfig } from './types';
import { Sidebar } from './components/Sidebar';
import { TerminalView } from './components/TerminalView';
import { UnifiedCommandBar } from './components/UnifiedCommandBar';
import { NewSessionModal } from './components/NewSessionModal';
import { SettingsModal } from './components/SettingsModal';
import {
  Terminal as TermIcon,
  Server,
  Network,
  Monitor,
  Cpu,
  X,
  Plus,
  Columns,
  Rows,
  LayoutGrid,
  Square,
  Layers,
  Maximize2,
  ChevronDown,
  Check,
} from 'lucide-react';
import {
  getSavedGroups,
  getSavedSessions,
  addGroup,
  renameGroup,
  deleteGroup,
  toggleGroupCollapse,
  addSavedSession,
  updateSavedSession,
  deleteSavedSession,
} from './utils/sessionStorage';
import './App.css';

export function App() {
  // 分组与持久化会话状态
  const [groups, setGroups] = useState<SessionGroup[]>(() => getSavedGroups());
  const [savedSessions, setSavedSessions] = useState<SavedSession[]>(() => getSavedSessions());

  // 活跃工作区标签会话
  const [activeSessions, setActiveSessions] = useState<Session[]>([
    {
      id: 'local-1',
      name: '本地终端 (PowerShell)',
      type: 'local',
      groupId: 'default',
      active: true,
    },
  ]);
  const [activeSessionId, setActiveSessionId] = useState<string>('local-1');

  // 会话弹窗状态
  const [isNewSessionOpen, setIsNewSessionOpen] = useState(false);
  const [editingSession, setEditingSession] = useState<SavedSession | null>(null);
  const [modalDefaultGroupId, setModalDefaultGroupId] = useState<string>('default');

  // 设置弹窗
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  // 分屏布局与统一命令同步广播栏状态
  type SplitLayoutMode = 'single' | 'split-h' | 'split-v' | 'grid-4';
  const [splitLayout, setSplitLayout] = useState<SplitLayoutMode>('single');
  const [splitPaneIds, setSplitPaneIds] = useState<string[]>(['local-1']);
  const [isUnifiedCommandOpen, setIsUnifiedCommandOpen] = useState<boolean>(false);
  const [isSplitDropdownOpen, setIsSplitDropdownOpen] = useState<boolean>(false);
  const splitDropdownRef = useRef<HTMLDivElement>(null);

  // 优雅过渡启动动画：主窗口在首帧就绪瞬间显示动画，无白屏/黑屏，适度展示后平滑淡出
  useEffect(() => {
    invoke('log_debug', { msg: '[FRONTEND STARTUP] App component mounted successfully!' }).catch(() => {});
    // 确保主窗口显示（兜底调用）
    invoke('show_main_window').catch(() => {});

    const timer = setTimeout(() => {
      const splash = document.getElementById('splash-screen');
      if (splash) {
        splash.style.transition = 'opacity 0.35s cubic-bezier(0.4, 0, 0.2, 1)';
        splash.style.opacity = '0';
        setTimeout(() => splash.remove(), 360);
      }
    }, 450);

    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (splitDropdownRef.current && !splitDropdownRef.current.contains(e.target as Node)) {
        setIsSplitDropdownOpen(false);
      }
    };
    if (isSplitDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isSplitDropdownOpen]);

  // 快速新建本地终端会话
  const handleCreateLocalSession = (assignToPaneIndex?: number) => {
    const localCount = activeSessions.filter((s) => s.type === 'local').length + 1;
    const newId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const newLocal: Session = {
      id: newId,
      name: `本地终端 #${localCount}`,
      type: 'local',
      groupId: 'default',
      active: true,
    };
    setActiveSessions((prev) => [...prev, newLocal]);
    setActiveSessionId(newId);
    if (assignToPaneIndex !== undefined) {
      setSplitPaneIds((prev) => {
        const next = [...prev];
        next[assignToPaneIndex] = newId;
        return next;
      });
    } else if (splitLayout !== 'single') {
      setSplitPaneIds((prev) => {
        const focusedIdx = prev.indexOf(activeSessionId);
        const next = [...prev];
        if (focusedIdx >= 0) {
          next[focusedIdx] = newId;
        } else {
          next[next.length - 1] = newId;
        }
        return next;
      });
    }
  };

  // 切换分屏模式（单屏 / 左右双分屏 / 上下双分屏 / 四分屏），不足分屏数时自动补充本地终端会话
  const handleChangeSplitLayout = (mode: SplitLayoutMode) => {
    setSplitLayout(mode);
    if (mode === 'single') {
      setSplitPaneIds([activeSessionId]);
      return;
    }

    const targetCount = mode === 'grid-4' ? 4 : 2;
    const chosenIds: string[] = [];

    // 优先保留当前激活会话与已在分屏中的有效会话
    if (activeSessions.some((s) => s.id === activeSessionId)) {
      chosenIds.push(activeSessionId);
    }
    for (const id of splitPaneIds) {
      if (chosenIds.length < targetCount && !chosenIds.includes(id) && activeSessions.some((s) => s.id === id)) {
        chosenIds.push(id);
      }
    }
    for (const s of activeSessions) {
      if (chosenIds.length < targetCount && !chosenIds.includes(s.id)) {
        chosenIds.push(s.id);
      }
    }

    // 如果当前已打开会话数少于分屏格数，自动创建新的本地终端填满空缺分屏格
    if (chosenIds.length < targetCount) {
      const missingCount = targetCount - chosenIds.length;
      const baseLocalCount = activeSessions.filter((s) => s.type === 'local').length;
      const newLocals: Session[] = [];
      for (let i = 0; i < missingCount; i++) {
        const newId = `local-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 5)}`;
        newLocals.push({
          id: newId,
          name: `本地终端 #${baseLocalCount + i + 1}`,
          type: 'local',
          groupId: 'default',
          active: true,
        });
        chosenIds.push(newId);
      }
      setActiveSessions((prev) => [...prev, ...newLocals]);
    }

    setSplitPaneIds(chosenIds.slice(0, targetCount));
    setIsUnifiedCommandOpen(true);
  };

  // 选择或聚焦指定会话（分屏模式下：若已在分屏中则直接聚焦，否则替换当前焦点分屏格）
  const handleFocusOrAssignSession = (sessionId: string) => {
    if (splitLayout !== 'single') {
      setSplitPaneIds((prev) => {
        if (prev.includes(sessionId)) return prev;
        const next = [...prev];
        const currentFocusIdx = next.indexOf(activeSessionId);
        if (currentFocusIdx >= 0) {
          next[currentFocusIdx] = sessionId;
        } else {
          next[next.length - 1] = sessionId;
        }
        return next;
      });
    }
    setActiveSessionId(sessionId);
  };

  // 当前所有处于可见视口中的会话 ID 列表
  const visibleSessionIds = useMemo(() => {
    if (splitLayout === 'single') {
      return [activeSessionId];
    }
    return splitPaneIds.filter((id) => activeSessions.some((s) => s.id === id));
  }, [splitLayout, activeSessionId, splitPaneIds, activeSessions]);

  // 需求 3: 终端内右键菜单触发的向上下左右方向分屏
  const handleDirectionalSplit = (fromSessionId: string, direction: 'right' | 'down' | 'left' | 'up') => {
    const localCount = activeSessions.filter((s) => s.type === 'local').length + 1;
    const newId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const newLocal: Session = {
      id: newId,
      name: `本地终端 #${localCount}`,
      type: 'local',
      groupId: 'default',
      active: true,
    };
    setActiveSessions((prev) => [...prev, newLocal]);

    if (direction === 'right') {
      if (splitLayout === 'single') {
        setSplitLayout('split-h');
        setSplitPaneIds([fromSessionId, newId]);
      } else {
        setSplitLayout('grid-4');
        setSplitPaneIds((prev) => {
          const others = prev.filter((id) => id !== fromSessionId && id !== newId);
          return [fromSessionId, newId, others[0] || fromSessionId, others[1] || newId].slice(0, 4);
        });
      }
    } else if (direction === 'down') {
      if (splitLayout === 'single') {
        setSplitLayout('split-v');
        setSplitPaneIds([fromSessionId, newId]);
      } else {
        setSplitLayout('grid-4');
        setSplitPaneIds((prev) => {
          const others = prev.filter((id) => id !== fromSessionId && id !== newId);
          return [fromSessionId, others[0] || fromSessionId, newId, others[1] || newId].slice(0, 4);
        });
      }
    } else if (direction === 'left') {
      if (splitLayout === 'single') {
        setSplitLayout('split-h');
        setSplitPaneIds([newId, fromSessionId]);
      } else {
        setSplitLayout('grid-4');
        setSplitPaneIds((prev) => {
          const others = prev.filter((id) => id !== fromSessionId && id !== newId);
          return [newId, fromSessionId, others[0] || fromSessionId, others[1] || newId].slice(0, 4);
        });
      }
    } else if (direction === 'up') {
      if (splitLayout === 'single') {
        setSplitLayout('split-v');
        setSplitPaneIds([newId, fromSessionId]);
      } else {
        setSplitLayout('grid-4');
        setSplitPaneIds((prev) => {
          const others = prev.filter((id) => id !== fromSessionId && id !== newId);
          return [newId, others[0] || fromSessionId, fromSessionId, others[1] || newId].slice(0, 4);
        });
      }
    }

    setActiveSessionId(newId);
    setIsUnifiedCommandOpen(true);
  };

  const handleCloseSplitPane = (sessionId: string) => {
    setSplitLayout('single');
    setActiveSessionId(sessionId);
    setSplitPaneIds([sessionId]);
  };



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

  // 打开保存的会话（连接为活跃标签页）
  const handleOpenSavedSession = (saved: SavedSession) => {
    const existing = activeSessions.find(
      (s) => s.name === saved.name && s.type === saved.type && s.host === saved.host && s.serialPort === saved.serialPort
    );
    if (existing) {
      if (existing.connectionStatus === 'error' || existing.connectionStatus === 'disconnected') {
        setActiveSessions((prev) =>
          prev.map((s) =>
            s.id === existing.id
              ? {
                  ...saved,
                  id: s.id,
                  active: true,
                  connectionStatus: saved.type === 'local' ? 'connected' : 'connecting',
                  connectNonce: Date.now(),
                }
              : s
          )
        );
      }
      handleFocusOrAssignSession(existing.id);
      return;
    }

    const newActiveId = `active-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newActiveSession: Session = {
      ...saved,
      savedId: saved.id,
      id: newActiveId,
      active: true,
      connectionStatus: saved.type === 'local' ? 'connected' : 'connecting',
      connectNonce: Date.now(),
    };
    setActiveSessions((prev) => [...prev, newActiveSession]);
    handleFocusOrAssignSession(newActiveId);
  };

  // 在新标签页中强制打开会话
  const handleOpenSavedSessionInNewTab = (saved: SavedSession) => {
    const newActiveId = `active-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newActiveSession: Session = {
      ...saved,
      savedId: saved.id,
      id: newActiveId,
      active: true,
      connectionStatus: saved.type === 'local' ? 'connected' : 'connecting',
      connectNonce: Date.now(),
    };
    setActiveSessions((prev) => [...prev, newActiveSession]);
    handleFocusOrAssignSession(newActiveId);
  };

  // 在指定分屏格中切换会话（支持切换到已打开会话或直接打开已保存的远程/本地会话）
  const handleSwitchPaneSession = (paneIndex: number, targetValue: string) => {
    if (targetValue === '__NEW_LOCAL__') {
      handleCreateLocalSession(paneIndex);
      return;
    }
    if (targetValue.startsWith('saved:')) {
      const savedId = targetValue.slice('saved:'.length);
      const saved = savedSessions.find((s) => s.id === savedId);
      if (!saved) return;
      const newActiveId = `active-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const newActiveSession: Session = {
        ...saved,
        id: newActiveId,
        active: true,
        connectionStatus: saved.type === 'local' ? 'connected' : 'connecting',
        connectNonce: Date.now(),
      };
      setActiveSessions((prev) => [...prev, newActiveSession]);
      setSplitPaneIds((prev) => {
        const next = [...prev];
        next[paneIndex] = newActiveId;
        return next;
      });
      setActiveSessionId(newActiveId);
      return;
    }

    // 切换到已打开的会话（若目标会话已在另一分屏格中，则互换两个分屏格的位置）
    setSplitPaneIds((prev) => {
      const next = [...prev];
      const existingIdx = next.indexOf(targetValue);
      if (existingIdx >= 0 && existingIdx !== paneIndex) {
        const temp = next[paneIndex];
        next[paneIndex] = targetValue;
        next[existingIdx] = temp;
      } else {
        next[paneIndex] = targetValue;
      }
      return next;
    });
    setActiveSessionId(targetValue);
  };

  // 打开指定分组下的全部会话
  const handleOpenAllGroupSessions = (groupId: string) => {
    const groupSess = savedSessions.filter((s) => s.groupId === groupId);
    groupSess.forEach((s) => handleOpenSavedSession(s));
  };

  // 复制/克隆会话
  const handleDuplicateSession = (saved: SavedSession) => {
    const { id, savedAt, ...rest } = saved;
    addSavedSession({
      ...rest,
      name: `${saved.name} (副本)`,
    });
    setSavedSessions(getSavedSessions());
  };

  // 关闭活跃标签页
  const handleCloseActiveSession = (id: string) => {
    // 通知后端停止对应会话的持久化流式监控子进程，避免后台残留
    invoke('stop_session_monitor', { sessionId: id }).catch((err) => {
      console.warn('关闭监控子进程失败:', err);
    });

    if (activeSessions.length <= 1) {
      // 若仅剩最后一个会话（如用户在唯一 SSH 会话中执行 exit），自动重置为默认本地终端
      const defaultLocal: Session = {
        id: `local-${Date.now()}`,
        name: '本地终端 (PowerShell)',
        type: 'local',
        groupId: 'default',
        active: true,
      };
      setActiveSessions([defaultLocal]);
      setActiveSessionId(defaultLocal.id);
      setSplitPaneIds([defaultLocal.id]);
      setSplitLayout('single');
      return;
    }

    const filtered = activeSessions.filter((s) => s.id !== id);
    setActiveSessions(filtered);
    if (activeSessionId === id) {
      setActiveSessionId(filtered[0].id);
    }
    setSplitPaneIds((prev) => {
      if (!prev.includes(id)) return prev;
      const replacement = filtered.find((s) => !prev.includes(s.id))?.id || filtered[0].id;
      const next = prev.map((item) => (item === id ? replacement : item));
      return Array.from(new Set(next));
    });
  };

  // 新建或更新会话表单提交
  const handleSaveSessionModal = (sessionData: Omit<Session, 'id' | 'active'>, openImmediately: boolean) => {
    if (editingSession) {
      // 编辑已有会话
      const updated: SavedSession = {
        ...sessionData,
        id: editingSession.id,
        savedAt: Date.now(),
      };
      updateSavedSession(updated);
      setSavedSessions(getSavedSessions());

      // 查找是否已有打开中的对应活跃标签
      const existingActive = activeSessions.find(
        (s) =>
          s.id === editingSession.id ||
          (s.name === editingSession.name &&
            s.type === editingSession.type &&
            s.host === editingSession.host &&
            s.serialPort === editingSession.serialPort)
      );

      if (existingActive) {
        setActiveSessions((prev) =>
          prev.map((s) =>
            s.id === existingActive.id
              ? {
                  ...sessionData,
                  id: s.id,
                  active: s.active,
                  connectionStatus: openImmediately
                    ? sessionData.type === 'local'
                      ? 'connected'
                      : 'connecting'
                    : s.connectionStatus,
                  connectNonce: openImmediately ? Date.now() : s.connectNonce,
                }
              : s
          )
        );
        if (openImmediately) {
          setActiveSessionId(existingActive.id);
        }
      } else if (openImmediately) {
        // 如果该已保存会话尚未打开且用户点击了“保存并连接”，立即打开为活跃标签并触发连接
        handleOpenSavedSession(updated);
      }
    } else {
      // 新建持久化会话
      const createdSaved = addSavedSession(sessionData);
      setSavedSessions(getSavedSessions());

      if (openImmediately) {
        handleOpenSavedSession(createdSaved);
      }
    }
    setEditingSession(null);
  };

  // 动态更新会话连接状态 (红绿灯)：状态未变化时直接返回原数组引用，避免引发组件重渲染循环
  const handleUpdateSessionStatus = useCallback((sessionId: string, status: Session['connectionStatus']) => {
    setActiveSessions((prev) => {
      const target = prev.find((s) => s.id === sessionId);
      if (!target || target.connectionStatus === status) {
        return prev;
      }
      return prev.map((s) => (s.id === sessionId ? { ...s, connectionStatus: status } : s));
    });
  }, []);

  // 动态同步会话在内存中的运行时凭据 (用户名/密码)，确保无密会话切换标签时绝不丢失登录态
  const handleUpdateSessionCredentials = useCallback((sessionId: string, user?: string, pass?: string) => {
    setActiveSessions((prev) =>
      prev.map((s) => {
        if (s.id !== sessionId) return s;
        return {
          ...s,
          user: user || s.user,
          password: pass !== undefined ? pass : s.password,
        };
      })
    );
  }, []);

  // 分组操作
  const handleAddGroup = (name: string) => {
    addGroup(name);
    setGroups(getSavedGroups());
  };

  const handleRenameGroup = (id: string, newName: string) => {
    renameGroup(id, newName);
    setGroups(getSavedGroups());
  };

  const handleDeleteGroup = (id: string) => {
    deleteGroup(id);
    setGroups(getSavedGroups());
    setSavedSessions(getSavedSessions());
  };

  const handleToggleGroupCollapse = (id: string) => {
    toggleGroupCollapse(id);
    setGroups(getSavedGroups());
  };

  const handleDeleteSavedSession = (id: string) => {
    deleteSavedSession(id);
    setSavedSessions(getSavedSessions());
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
    <div className="flex flex-col h-screen w-screen bg-[#090d16] text-slate-100 font-sans overflow-hidden">
      {/* 需求 2: 顶部统一菜单栏（将分屏切换与统一命令按钮移入顶部菜单栏，彻底释放会话标签栏右上角空间） */}
      <div className="h-9 bg-[#070b14] border-b border-slate-800/80 flex items-center justify-between px-3 select-none flex-shrink-0 z-30">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 font-semibold text-xs text-slate-200 tracking-wide">
            <img src="/icon.png" className="w-4 h-4 object-contain rounded" alt="AITerminal" />
            <span>AITerminal</span>
          </div>

          <div className="h-3 w-px bg-slate-800" />

          {/* 快捷菜单项 */}
          <button
            type="button"
            onClick={() => handleCreateLocalSession()}
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-slate-300 hover:text-white hover:bg-slate-800/80 transition-colors"
            title="新建本地 PowerShell 终端"
          >
            <TermIcon className="w-3 h-3 text-emerald-400" />
            <span>新建终端</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setEditingSession(null);
              setModalDefaultGroupId('default');
              setIsNewSessionOpen(true);
            }}
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-slate-300 hover:text-white hover:bg-slate-800/80 transition-colors"
            title="新建远程 SSH / Telnet / 串口连接会话"
          >
            <Server className="w-3 h-3 text-indigo-400" />
            <span>新建会话</span>
          </button>
          <button
            type="button"
            onClick={() => setIsSettingsOpen(true)}
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-slate-300 hover:text-white hover:bg-slate-800/80 transition-colors"
            title="打开大模型与全局配置"
          >
            <span>设置</span>
          </button>
        </div>

        {/* 右侧：分屏下拉切换器 & 统一命令同步广播按钮 */}
        <div className="flex items-center gap-2">
          {/* 分屏布局下拉选择器 */}
          <div className="relative" ref={splitDropdownRef}>
            <button
              type="button"
              onClick={() => setIsSplitDropdownOpen((prev) => !prev)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] border transition-all cursor-pointer ${
                splitLayout !== 'single'
                  ? 'bg-indigo-600/20 text-indigo-300 border-indigo-500/50 hover:bg-indigo-600/30 shadow-xs'
                  : 'bg-[#0b0f19] text-slate-300 border-slate-800 hover:text-white hover:bg-slate-800/70'
              }`}
              title="切换终端分屏布局（单屏 / 左右分屏 / 上下分屏 / 四分屏）"
            >
              {splitLayout === 'single' && <Square className="w-3 h-3 text-slate-400" />}
              {splitLayout === 'split-h' && <Columns className="w-3 h-3 text-indigo-400" />}
              {splitLayout === 'split-v' && <Rows className="w-3 h-3 text-indigo-400" />}
              {splitLayout === 'grid-4' && <LayoutGrid className="w-3 h-3 text-indigo-400" />}
              <span className="font-medium">
                {splitLayout === 'single' && '单屏'}
                {splitLayout === 'split-h' && '左右分屏'}
                {splitLayout === 'split-v' && '上下分屏'}
                {splitLayout === 'grid-4' && '四分屏'}
              </span>
              <ChevronDown
                className={`w-3 h-3 text-slate-400 transition-transform duration-200 ${
                  isSplitDropdownOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {isSplitDropdownOpen && (
              <div className="absolute right-0 top-full mt-1.5 w-36 bg-[#0f1523] border border-slate-700/80 rounded-lg shadow-2xl py-1 z-50 animate-in fade-in-50 zoom-in-95 backdrop-blur-md">
                <button
                  type="button"
                  onClick={() => {
                    handleChangeSplitLayout('single');
                    setIsSplitDropdownOpen(false);
                  }}
                  className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                    splitLayout === 'single'
                      ? 'bg-indigo-600 text-white font-medium'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Square className="w-3.5 h-3.5" />
                    <span>单屏</span>
                  </div>
                  {splitLayout === 'single' && <Check className="w-3.5 h-3.5" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleChangeSplitLayout('split-h');
                    setIsSplitDropdownOpen(false);
                  }}
                  className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                    splitLayout === 'split-h'
                      ? 'bg-indigo-600 text-white font-medium'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Columns className="w-3.5 h-3.5" />
                    <span>左右分屏</span>
                  </div>
                  {splitLayout === 'split-h' && <Check className="w-3.5 h-3.5" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleChangeSplitLayout('split-v');
                    setIsSplitDropdownOpen(false);
                  }}
                  className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                    splitLayout === 'split-v'
                      ? 'bg-indigo-600 text-white font-medium'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Rows className="w-3.5 h-3.5" />
                    <span>上下分屏</span>
                  </div>
                  {splitLayout === 'split-v' && <Check className="w-3.5 h-3.5" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleChangeSplitLayout('grid-4');
                    setIsSplitDropdownOpen(false);
                  }}
                  className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                    splitLayout === 'grid-4'
                      ? 'bg-indigo-600 text-white font-medium'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <LayoutGrid className="w-3.5 h-3.5" />
                    <span>四分屏</span>
                  </div>
                  {splitLayout === 'grid-4' && <Check className="w-3.5 h-3.5" />}
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setIsUnifiedCommandOpen((prev) => !prev)}
            className={`flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] border transition-all cursor-pointer ${
              isUnifiedCommandOpen
                ? 'bg-indigo-600 text-white border-indigo-500 font-medium shadow-xs'
                : 'bg-[#0b0f19] text-indigo-300 border-indigo-500/40 hover:bg-indigo-500/15'
            }`}
            title="开启/关闭多会话统一命令同步执行栏（支持 {{变量}} 模板输入）"
          >
            <Layers className="w-3 h-3" />
            <span>统一命令</span>
          </button>
        </div>
      </div>

      {/* 主体工作区：左侧侧边栏 + 右侧主工作区 */}
      <div className="flex-1 flex overflow-hidden">
        {/* 左侧侧边栏：多分组、账号管理与会话树 */}
        <Sidebar
          activeSessions={activeSessions}
          activeSessionId={activeSessionId}
          onSelectActiveSession={handleFocusOrAssignSession}
          onCloseActiveSession={handleCloseActiveSession}
          groups={groups}
          savedSessions={savedSessions}
          onOpenSavedSession={handleOpenSavedSession}
          onOpenSessionInNewTab={handleOpenSavedSessionInNewTab}
          onOpenAllGroupSessions={handleOpenAllGroupSessions}
          onDuplicateSession={handleDuplicateSession}
          onNewSessionInGroup={(groupId) => {
            setEditingSession(null);
            setModalDefaultGroupId(groupId);
            setIsNewSessionOpen(true);
          }}
          onEditSavedSession={(session) => {
            setEditingSession(session);
            setModalDefaultGroupId(session.groupId || 'default');
            setIsNewSessionOpen(true);
          }}
          onDeleteSavedSession={handleDeleteSavedSession}
          onAddGroup={handleAddGroup}
          onRenameGroup={handleRenameGroup}
          onDeleteGroup={handleDeleteGroup}
          onToggleGroupCollapse={handleToggleGroupCollapse}
          onOpenSettings={() => setIsSettingsOpen(true)}
          isAiEnabled={aiConfig.enabled}
        />

        {/* 右侧主工作区 */}
        <div className="flex-1 flex flex-col h-full overflow-hidden">
          {/* 顶部标签栏：全宽独占显示所有打开的会话标签，再无右上角按钮挤压空间 */}
          <div className="h-9 bg-[#0b0f19] border-b border-slate-800 flex items-center px-2 gap-1 overflow-x-auto select-none flex-shrink-0">
            {activeSessions.map((session) => {
              const isActive = session.id === activeSessionId;
              const isInSplit = splitLayout !== 'single' && visibleSessionIds.includes(session.id);
              return (
                <div
                  key={session.id}
                  onClick={() => handleFocusOrAssignSession(session.id)}
                  className={`flex items-center gap-2 px-3 py-1 rounded-md text-xs cursor-pointer transition-all border flex-shrink-0 ${
                    isActive
                      ? 'bg-[#090d16] text-slate-100 border-indigo-500/70 shadow-sm font-medium'
                      : isInSplit
                      ? 'bg-[#090d16]/70 text-slate-200 border-slate-700/70'
                      : 'bg-transparent text-slate-400 border-transparent hover:bg-slate-800/40 hover:text-slate-200'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full flex-shrink-0 transition-all duration-300 ${
                      session.type === 'local'
                        ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]'
                        : session.connectionStatus === 'connected'
                        ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]'
                        : session.connectionStatus === 'connecting'
                        ? 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.9)] animate-pulse'
                        : session.connectionStatus === 'error'
                        ? 'bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.9)] animate-pulse'
                        : 'bg-slate-500'
                    }`}
                    title={
                      session.type === 'local'
                        ? '本地终端 (已就绪)'
                        : session.connectionStatus === 'connected'
                        ? '已连接 (在线)'
                        : session.connectionStatus === 'connecting'
                        ? '正在连接...'
                        : session.connectionStatus === 'error'
                        ? '连接异常 / 断开'
                        : '未连接'
                    }
                  />
                  {getSessionIcon(session.type)}
                  <span className="max-w-[140px] truncate">{session.name}</span>
                  {isInSplit && (
                    <span className="text-[10px] px-1 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                      #{visibleSessionIds.indexOf(session.id) + 1}
                    </span>
                  )}
                  {activeSessions.length > 1 && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCloseActiveSession(session.id);
                      }}
                      className="p-0.5 rounded hover:bg-slate-700 text-slate-500 hover:text-slate-200 transition-colors"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}

            {/* 快速新建本地终端按钮 */}
            <button
              onClick={() => handleCreateLocalSession()}
              className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/10 border border-transparent hover:border-emerald-500/30 transition-colors ml-1 flex-shrink-0"
              title="新建本地终端标签页"
            >
              <Plus className="w-3 h-3" />
              <span>本地</span>
            </button>

            {/* 新建远程/自定义会话按钮 */}
            <button
              onClick={() => {
                setEditingSession(null);
                setModalDefaultGroupId('default');
                setIsNewSessionOpen(true);
              }}
              className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors flex-shrink-0"
              title="新建远程或串口连接会话"
            >
              <Plus className="w-3 h-3" />
              <span>远程</span>
            </button>
          </div>

          {/* 统一命令广播与变量输入栏（支持本地终端与远程会话同时执行命令） */}
          <UnifiedCommandBar
            isOpen={isUnifiedCommandOpen}
            onClose={() => setIsUnifiedCommandOpen(false)}
            activeSessions={activeSessions}
            visibleSessionIds={visibleSessionIds}
            activeSessionId={activeSessionId}
          />

          {/* 终端视口：所有已打开的会话保持在 DOM 中，切换标签或切换分屏布局时仅改变 CSS Grid 与 order，绝不卸载任何会话实例！ */}
          <div
            className={`flex-1 relative overflow-hidden ${
              splitLayout === 'single'
                ? ''
                : splitLayout === 'split-h'
                ? 'grid grid-cols-2 gap-1 bg-slate-900 p-1'
                : splitLayout === 'split-v'
                ? 'grid grid-rows-2 gap-1 bg-slate-900 p-1'
                : 'grid grid-cols-2 grid-rows-2 gap-1 bg-slate-900 p-1'
            }`}
          >
            {activeSessions.map((sess) => {
              const paneIndex =
                splitLayout === 'single'
                  ? sess.id === activeSessionId
                    ? 0
                    : -1
                  : visibleSessionIds.indexOf(sess.id);
              const isVisible = paneIndex >= 0;
              const isFocused = sess.id === activeSessionId;

              return (
                <div
                  key={sess.id}
                  style={isVisible && splitLayout !== 'single' ? { order: paneIndex } : undefined}
                  onMouseDown={() => {
                    if (activeSessionId !== sess.id) {
                      setActiveSessionId(sess.id);
                    }
                  }}
                  className={
                    !isVisible
                      ? 'hidden'
                      : splitLayout === 'single'
                      ? 'w-full h-full flex flex-col overflow-hidden'
                      : `w-full h-full min-w-0 min-h-0 flex flex-col overflow-hidden rounded-md border transition-colors ${
                          isFocused
                            ? 'border-indigo-500/80 shadow-[0_0_0_1px_rgba(99,102,241,0.3)]'
                            : 'border-slate-800/90'
                        }`
                  }
                >
                  {/* 分屏模式下每个分屏窗格顶部的快速切换控制条 */}
                  {splitLayout !== 'single' && isVisible && (
                    <div
                      className={`h-7 px-2.5 flex items-center justify-between text-[11px] border-b select-none flex-shrink-0 ${
                        isFocused
                          ? 'bg-indigo-950/40 border-indigo-500/30 text-indigo-200'
                          : 'bg-[#0b0f19] border-slate-800/80 text-slate-400'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`px-1.5 py-0.2 rounded text-[10px] font-mono font-semibold ${
                            isFocused ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          分屏 #{paneIndex + 1}
                        </span>
                        {getSessionIcon(sess.type)}
                        <select
                          value={sess.id}
                          onChange={(e) => handleSwitchPaneSession(paneIndex, e.target.value)}
                          className="bg-[#090d16] border border-slate-700/80 rounded px-1.5 py-0.5 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-500 max-w-[180px] truncate cursor-pointer"
                          title="切换此分屏窗格显示的本地或远程会话"
                        >
                          <optgroup label="当前已打开会话">
                            {activeSessions.map((openSess) => (
                              <option key={openSess.id} value={openSess.id}>
                                {openSess.name} ({openSess.type === 'local' ? '本地' : openSess.host || openSess.type})
                              </option>
                            ))}
                          </optgroup>
                          {savedSessions.length > 0 && (
                            <optgroup label="连接已保存的远程/本地会话">
                              {savedSessions.map((saved) => (
                                <option key={`saved:${saved.id}`} value={`saved:${saved.id}`}>
                                  + 连接：{saved.name} ({saved.host || saved.type})
                                </option>
                              ))}
                            </optgroup>
                          )}
                          <optgroup label="快捷新建">
                            <option value="__NEW_LOCAL__">+ 在此分屏新建本地终端</option>
                          </optgroup>
                        </select>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleCreateLocalSession(paneIndex)}
                          className="px-1.5 py-0.5 rounded bg-slate-800/80 hover:bg-slate-700 text-emerald-400 text-[10px] transition-colors"
                          title="在此分屏格新建一个本地终端"
                        >
                          +本地
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveSessionId(sess.id);
                            setSplitLayout('single');
                          }}
                          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors"
                          title="最大化此分屏窗格为单屏"
                        >
                          <Maximize2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
                    <TerminalView
                      session={sess}
                      aiConfig={aiConfig}
                      isActive={isFocused}
                      isSplitMode={splitLayout !== 'single'}
                      onSplitScreen={(dir) => handleDirectionalSplit(sess.id, dir)}
                      onCloseSplit={() => handleCloseSplitPane(sess.id)}
                      onCloseSession={() => handleCloseActiveSession(sess.id)}
                      onOpenSettings={() => setIsSettingsOpen(true)}
                      onUpdateSessionStatus={(status) => handleUpdateSessionStatus(sess.id, status)}
                      onUpdateSessionCredentials={(user, pass) => handleUpdateSessionCredentials(sess.id, user, pass)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 弹窗：新建 / 编辑会话 */}
      <NewSessionModal
        isOpen={isNewSessionOpen}
        onClose={() => {
          setIsNewSessionOpen(false);
          setEditingSession(null);
        }}
        onSave={handleSaveSessionModal}
        initialData={editingSession}
        groups={groups}
        defaultGroupId={modalDefaultGroupId}
        savedSessions={savedSessions}
      />

      {/* 弹窗：大模型与全局设置 */}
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
