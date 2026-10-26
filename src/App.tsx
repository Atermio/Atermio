import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Session, SessionGroup, SavedSession, AiConfig } from './types';
import { Sidebar } from './components/Sidebar';
import { TerminalView } from './components/TerminalView';
import { UnifiedCommandBar } from './components/UnifiedCommandBar';
import { NewSessionModal } from './components/NewSessionModal';
import { SettingsModal } from './components/SettingsModal';
import { ShortcutsModal } from './components/ShortcutsModal';
import { AboutModal } from './components/AboutModal';
import { UpdateModal } from './components/UpdateModal';
import { BackupModal } from './components/BackupModal';
import { SessionLogsModal } from './components/SessionLogsModal';
import { SnippetsModal } from './components/SnippetsModal';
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
  Minimize2,
  ChevronDown,
  Check,
  Keyboard,
  Globe,
  ShieldCheck,
  FileText,
  Info,
  Settings,
  Sparkles,
  FileCode,
  Edit2,
  Copy,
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
import { useI18n } from './utils/i18n';
import { useTheme } from './utils/theme';
import './App.css';

export function App() {
  const { lang, setLanguage, t } = useI18n();
  const { theme, setTheme, allThemes } = useTheme();

  // 分组与持久化会话状态
  const [groups, setGroups] = useState<SessionGroup[]>(() => getSavedGroups());
  const [savedSessions, setSavedSessions] = useState<SavedSession[]>(() => getSavedSessions());

  // 活跃工作区标签会话
  const [activeSessions, setActiveSessions] = useState<Session[]>([
    {
      id: 'local-1',
      savedId: 'saved-local-powershell',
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

  // 快捷键、关于、更新、凭据备份、会话日志弹窗状态
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [isAboutOpen, setIsAboutOpen] = useState(false);
  const [isUpdateOpen, setIsUpdateOpen] = useState(false);
  const [isBackupOpen, setIsBackupOpen] = useState(false);
  const [sessionLogsState, setSessionLogsState] = useState<{
    isOpen: boolean;
    session: SavedSession | Session | null;
  }>({ isOpen: false, session: null });

  // 顶栏经典下拉菜单状态 (会话 / 视图 / 设置 / 帮助)
  const [openMenu, setOpenMenu] = useState<'session' | 'view' | 'settings' | 'help' | null>(null);
  const menuContainerRef = useRef<HTMLDivElement>(null);

  // 常用运维代码片段弹窗状态
  const [isSnippetsOpen, setIsSnippetsOpen] = useState(false);

  // 标签页宽度模式 ('auto' | 'compact' | 'standard' | 'wide')
  type TabWidthMode = 'auto' | 'compact' | 'standard' | 'wide';
  const [tabWidthMode, setTabWidthMode] = useState<TabWidthMode>(() => {
    return (localStorage.getItem('aiterminal_tab_width_mode') as TabWidthMode) || 'auto';
  });

  // 标签页专用右键菜单状态
  const [tabContextMenu, setTabContextMenu] = useState<{
    x: number;
    y: number;
    session: Session;
  } | null>(null);

  // 标签页重命名编辑态
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabName, setEditingTabName] = useState<string>('');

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
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
      if (splitDropdownRef.current && !splitDropdownRef.current.contains(e.target as Node)) {
        setIsSplitDropdownOpen(false);
      }
    };
    if (openMenu || isSplitDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [openMenu, isSplitDropdownOpen]);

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

  // 关闭除指定会话外的其他标签页
  const handleCloseOtherSessions = (keepId: string) => {
    activeSessions.forEach((s) => {
      if (s.id !== keepId) {
        invoke('stop_session_monitor', { sessionId: s.id }).catch(() => {});
      }
    });
    const kept = activeSessions.filter((s) => s.id === keepId);
    if (kept.length > 0) {
      setActiveSessions(kept);
      setActiveSessionId(keepId);
      setSplitPaneIds([keepId]);
      setSplitLayout('single');
    }
  };

  // 关闭右侧所有标签页
  const handleCloseTabsToRight = (targetId: string) => {
    const targetIdx = activeSessions.findIndex((s) => s.id === targetId);
    if (targetIdx === -1 || targetIdx === activeSessions.length - 1) return;
    const kept = activeSessions.slice(0, targetIdx + 1);
    const toRemove = activeSessions.slice(targetIdx + 1);
    toRemove.forEach((s) => {
      invoke('stop_session_monitor', { sessionId: s.id }).catch(() => {});
    });
    setActiveSessions(kept);
    if (!kept.some((s) => s.id === activeSessionId)) {
      setActiveSessionId(targetId);
    }
    setSplitPaneIds((prev) => {
      const next = prev.filter((id) => kept.some((s) => s.id === id));
      return next.length > 0 ? next : [targetId];
    });
  };

  // 克隆/复制标签页会话
  const handleDuplicateActiveTab = (session: Session) => {
    if (session.type === 'local') {
      handleCreateLocalSession();
    } else {
      const newActiveId = `active-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const newActiveSession: Session = {
        ...session,
        id: newActiveId,
        name: `${session.name} (${t('edit')})`,
        active: true,
        connectionStatus: 'connecting',
        connectNonce: Date.now(),
      };
      setActiveSessions((prev) => [...prev, newActiveSession]);
      handleFocusOrAssignSession(newActiveId);
    }
  };

  // 在右侧分屏打开会话
  const handleOpenTabInRightSplit = (sessionId: string) => {
    if (splitLayout === 'single') {
      const other = activeSessions.find((s) => s.id !== sessionId);
      if (other) {
        setSplitLayout('split-h');
        setSplitPaneIds([activeSessionId === sessionId ? other.id : activeSessionId, sessionId]);
      } else {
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
        setSplitLayout('split-h');
        setSplitPaneIds([sessionId, newId]);
      }
    } else {
      setSplitPaneIds((prev) => {
        const next = [...prev];
        if (next.length > 1) {
          next[1] = sessionId;
        } else {
          next.push(sessionId);
        }
        return next;
      });
    }
    setActiveSessionId(sessionId);
  };

  // 在下方分屏打开会话
  const handleOpenTabInDownSplit = (sessionId: string) => {
    if (splitLayout === 'single') {
      const other = activeSessions.find((s) => s.id !== sessionId);
      if (other) {
        setSplitLayout('split-v');
        setSplitPaneIds([activeSessionId === sessionId ? other.id : activeSessionId, sessionId]);
      } else {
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
        setSplitLayout('split-v');
        setSplitPaneIds([sessionId, newId]);
      }
    } else {
      setSplitPaneIds((prev) => {
        const next = [...prev];
        if (next.length > 1) {
          next[1] = sessionId;
        } else {
          next.push(sessionId);
        }
        return next;
      });
    }
    setActiveSessionId(sessionId);
  };

  // 保存标签页重命名
  const handleSaveTabRename = (sessionId: string, newName: string) => {
    const trimmed = newName.trim();
    if (trimmed) {
      setActiveSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, name: trimmed } : s))
      );
    }
    setEditingTabId(null);
  };

  // 切换标签页宽度模式
  const handleChangeTabWidthMode = (mode: TabWidthMode) => {
    setTabWidthMode(mode);
    try {
      localStorage.setItem('aiterminal_tab_width_mode', mode);
    } catch {}
  };

  // 国际化自适应会话名称计算
  const getSessionDisplayName = (name: string, type: Session['type']) => {
    if (type === 'local') {
      if (name.includes('PowerShell') || name === '本地终端 (PowerShell)' || name === 'Local Terminal (PowerShell)') {
        return t('local_terminal_label');
      }
      if (name.startsWith('本地终端 #') || name.startsWith('Local Terminal #')) {
        const num = name.replace(/[^0-9]/g, '');
        return `${t('local_terminal')} #${num}`;
      }
      if (name === '本地终端' || name === 'Local Terminal') {
        return t('local_terminal');
      }
    }
    return name;
  };

  // 新建或更新会话表单提交
  const handleSaveSessionModal = (sessionData: Omit<SavedSession, 'id' | 'savedAt'>, openImmediately: boolean = false) => {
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

  // Group operations（支持多级分组树）
  const handleAddGroup = (name: string, parentId?: string | null) => {
    addGroup(name, parentId);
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
    <div
      className="flex flex-col h-screen w-screen font-sans overflow-hidden"
      style={{
        backgroundColor: theme.ui.appBg,
        color: theme.ui.textColor,
      }}
    >
      {/* 顶部单独一栏经典菜单栏 (Dedicated Classic Menu Bar) */}
      <div
        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
        className={`relative h-8 border-b flex items-center justify-between px-3 select-none flex-shrink-0 ${
          openMenu || isSplitDropdownOpen ? 'z-50' : 'z-40'
        }`}
        style={{
          backgroundColor: theme.ui.topbarBg,
          borderColor: theme.ui.borderColor,
          color: theme.ui.textColor,
        }}
      >
        <div className="flex items-center gap-1.5" ref={menuContainerRef}>
          <div className="flex items-center gap-1.5 font-semibold text-xs tracking-wide pr-2">
            <img src="/icon.png" className="w-4 h-4 object-contain rounded" alt="AITerminal" />
            <span className="font-bold text-slate-100">AITerminal</span>
          </div>

          <div className="h-3 w-px bg-slate-800/80 mr-1" />

          {/* 1. 会话 (S) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === 'session' ? null : 'session')}
              className={`px-2.5 py-1 rounded text-xs transition-colors cursor-pointer ${
                openMenu === 'session'
                  ? 'bg-indigo-600/25 text-indigo-200 font-medium'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/80'
              }`}
            >
              <span>{t('menu_session')}</span>
            </button>

            {openMenu === 'session' && (
              <div
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute left-0 top-full mt-1 w-64 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in-50 zoom-in-95 border backdrop-blur-md"
                style={{
                  backgroundColor: theme.isLight ? '#ffffff' : '#0f1523',
                  borderColor: theme.ui.borderColor,
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    handleCreateLocalSession();
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    <TermIcon className="w-3.5 h-3.5 text-emerald-400" />
                    <span>{t('menu_new_local')}</span>
                  </div>
                  <span className="text-[10px] text-slate-500 font-mono">Ctrl+Shift+T</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditingSession(null);
                    setModalDefaultGroupId('default');
                    setIsNewSessionOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    <Plus className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('menu_new_session')}</span>
                  </div>
                  <span className="text-[10px] text-slate-500 font-mono">Ctrl+N</span>
                </button>
                <div className="h-px bg-slate-800/80 my-1" />
                <button
                  type="button"
                  onClick={() => {
                    setIsBackupOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{t('menu_credentials_backup')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const currentSess = activeSessions.find((s) => s.id === activeSessionId) || activeSessions[0] || null;
                    setSessionLogsState({ isOpen: true, session: currentSess });
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5 text-cyan-400" />
                  <span>{t('menu_session_logs')}</span>
                </button>
                <div className="h-px bg-slate-800/80 my-1" />
                <button
                  type="button"
                  onClick={() => {
                    if (activeSessionId) handleCloseActiveSession(activeSessionId);
                    setOpenMenu(null);
                  }}
                  disabled={activeSessions.length <= 1}
                  className="w-full px-3 py-1.5 flex items-center justify-between text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer disabled:opacity-40"
                >
                  <div className="flex items-center gap-2">
                    <X className="w-3.5 h-3.5 text-slate-400" />
                    <span>{t('close_current_tab')}</span>
                  </div>
                  <span className="text-[10px] text-slate-500 font-mono">Ctrl+W</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleCloseOtherSessions(activeSessionId);
                    setOpenMenu(null);
                  }}
                  disabled={activeSessions.length <= 1}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer disabled:opacity-40"
                >
                  <Minimize2 className="w-3.5 h-3.5 text-slate-400" />
                  <span>{t('close_other_tabs')}</span>
                </button>
              </div>
            )}
          </div>

          {/* 2. 视图 (V) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === 'view' ? null : 'view')}
              className={`px-2.5 py-1 rounded text-xs transition-colors cursor-pointer ${
                openMenu === 'view'
                  ? 'bg-indigo-600/25 text-indigo-200 font-medium'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/80'
              }`}
            >
              <span>{t('menu_view')}</span>
            </button>

            {openMenu === 'view' && (
              <div
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute left-0 top-full mt-1 w-64 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in-50 zoom-in-95 border backdrop-blur-md"
                style={{
                  backgroundColor: theme.isLight ? '#ffffff' : '#0f1523',
                  borderColor: theme.ui.borderColor,
                }}
              >
                <div className="px-3 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                  {t('menu_split_layout')}
                </div>
                <div className="grid grid-cols-4 gap-1 px-2.5 py-1">
                  {[
                    { mode: 'single' as SplitLayoutMode, label: t('single_screen'), icon: Square },
                    { mode: 'split-h' as SplitLayoutMode, label: t('split_h'), icon: Columns },
                    { mode: 'split-v' as SplitLayoutMode, label: t('split_v'), icon: Rows },
                    { mode: 'grid-4' as SplitLayoutMode, label: t('grid_4'), icon: LayoutGrid },
                  ].map((item) => {
                    const Icon = item.icon;
                    const isCur = splitLayout === item.mode;
                    return (
                      <button
                        key={item.mode}
                        type="button"
                        onClick={() => {
                          handleChangeSplitLayout(item.mode);
                          setOpenMenu(null);
                        }}
                        className={`flex flex-col items-center py-1.5 px-1 rounded border text-[10px] transition-colors cursor-pointer ${
                          isCur
                            ? 'bg-indigo-600/30 border-indigo-500 text-indigo-200 font-medium'
                            : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                        title={item.label}
                      >
                        <Icon className="w-3 h-3 mb-0.5" />
                        <span className="truncate">{item.label.slice(0, 2)}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="h-px bg-slate-800/80 my-1.5" />
                <button
                  type="button"
                  onClick={() => {
                    setIsUnifiedCommandOpen((prev) => !prev);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    <Layers className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('menu_unified_bar')}</span>
                  </div>
                  {isUnifiedCommandOpen && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                </button>
                <div className="h-px bg-slate-800/80 my-1.5" />
                <div className="px-3 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                  {t('menu_theme_select')}
                </div>
                {allThemes.map((thm) => {
                  const isCurrent = theme.id === thm.id;
                  return (
                    <button
                      type="button"
                      key={thm.id}
                      onClick={() => {
                        setTheme(thm.id);
                        setOpenMenu(null);
                      }}
                      className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                        isCurrent
                          ? 'bg-purple-600/20 text-purple-200 font-medium'
                          : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                      }`}
                    >
                      <div className="flex items-center gap-2 truncate">
                        <span
                          className="w-2.5 h-2.5 rounded-full border border-white/20 flex-shrink-0"
                          style={{ backgroundColor: thm.terminal.background }}
                        />
                        <span className="truncate">{lang === 'zh-CN' ? thm.name : thm.enName}</span>
                      </div>
                      {isCurrent && <Check className="w-3 h-3 text-purple-400 flex-shrink-0" />}
                    </button>
                  );
                })}
                <div className="h-px bg-slate-800/80 my-1.5" />
                <div className="px-3 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                  {t('menu_lang_select')}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setLanguage(lang === 'zh-CN' ? 'en-US' : 'zh-CN');
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    <Globe className="w-3.5 h-3.5 text-sky-400" />
                    <span>{lang === 'zh-CN' ? '切换为 English' : 'Switch to 简体中文'}</span>
                  </div>
                  <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-400 font-mono">
                    {lang === 'zh-CN' ? 'zh-CN' : 'en-US'}
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* 3. 设置 (O) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === 'settings' ? null : 'settings')}
              className={`px-2.5 py-1 rounded text-xs transition-colors cursor-pointer ${
                openMenu === 'settings'
                  ? 'bg-indigo-600/25 text-indigo-200 font-medium'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/80'
              }`}
            >
              <span>{t('menu_settings_menu')}</span>
            </button>

            {openMenu === 'settings' && (
              <div
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute left-0 top-full mt-1 w-60 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in-50 zoom-in-95 border backdrop-blur-md"
                style={{
                  backgroundColor: theme.isLight ? '#ffffff' : '#0f1523',
                  borderColor: theme.ui.borderColor,
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    setIsSettingsOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer font-medium"
                >
                  <Settings className="w-3.5 h-3.5 text-indigo-400" />
                  <span>{t('menu_settings')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsShortcutsOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    <Keyboard className="w-3.5 h-3.5 text-amber-400" />
                    <span>{t('menu_shortcuts')}</span>
                  </div>
                  <span className="text-[10px] text-slate-500 font-mono">Ctrl+/</span>
                </button>
              </div>
            )}
          </div>

          {/* 4. 帮助 (H) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === 'help' ? null : 'help')}
              className={`px-2.5 py-1 rounded text-xs transition-colors cursor-pointer ${
                openMenu === 'help'
                  ? 'bg-indigo-600/25 text-indigo-200 font-medium'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/80'
              }`}
            >
              <span>{t('menu_help')}</span>
            </button>

            {openMenu === 'help' && (
              <div
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute left-0 top-full mt-1 w-56 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in-50 zoom-in-95 border backdrop-blur-md"
                style={{
                  backgroundColor: theme.isLight ? '#ffffff' : '#0f1523',
                  borderColor: theme.ui.borderColor,
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    setIsUpdateOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
                  <span>{t('menu_check_update')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsAboutOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Info className="w-3.5 h-3.5 text-sky-400" />
                  <span>{t('menu_about')}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* 右侧：代码片段、分屏下拉切换器 & 统一命令同步广播按钮 */}
        <div className="flex items-center gap-2">
          {/* 常用运维代码片段按钮（原语言切换位置，移至此处，采用沉稳优雅的蓝靛配色，不使用刺眼黄色） */}
          <button
            type="button"
            onClick={() => setIsSnippetsOpen(true)}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] border transition-all cursor-pointer shadow-xs ${
              theme.isLight
                ? 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100 hover:text-indigo-900'
                : 'bg-indigo-950/40 text-indigo-300 border-indigo-700/50 hover:bg-indigo-900/60 hover:text-white'
            }`}
            title={t('snippets')}
          >
            <FileCode className="w-3.5 h-3.5 text-indigo-400" />
            <span className="font-medium">{t('snippets')}</span>
          </button>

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
                {splitLayout === 'single' && t('single_screen')}
                {splitLayout === 'split-h' && t('split_h')}
                {splitLayout === 'split-v' && t('split_v')}
                {splitLayout === 'grid-4' && t('grid_4')}
              </span>
              <ChevronDown
                className={`w-3 h-3 text-slate-400 transition-transform duration-200 ${
                  isSplitDropdownOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {isSplitDropdownOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute right-0 top-full mt-1.5 w-36 bg-[#0f1523] border border-slate-700/80 rounded-lg shadow-2xl py-1 z-50 animate-in fade-in-50 zoom-in-95 backdrop-blur-md"
                style={{
                  backgroundColor: theme.isLight ? '#ffffff' : '#0f1523',
                  borderColor: theme.ui.borderColor,
                }}
              >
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
                    <span>{t('single_screen')}</span>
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
                    <span>{t('split_h')}</span>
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
                    <span>{t('split_v')}</span>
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
                    <span>{t('grid_4')}</span>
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
            <span>{t('unified_bar')}</span>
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
          onViewSessionLogs={(sess) => setSessionLogsState({ isOpen: true, session: sess })}
          isAiEnabled={aiConfig.enabled}
        />

        {/* 右侧主工作区 */}
        <div className="flex-1 flex flex-col h-full overflow-hidden">
          {/* 顶部标签栏：全宽独占显示所有打开的会话标签，再无右上角按钮挤压空间 */}
          <div
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
            className="h-9 border-b flex items-center px-2 gap-1 overflow-x-auto select-none flex-shrink-0"
            style={{
              backgroundColor: theme.ui.sidebarBg,
              borderColor: theme.ui.borderColor,
            }}
          >
            {activeSessions.map((session) => {
              const isActive = session.id === activeSessionId;
              const isInSplit = splitLayout !== 'single' && visibleSessionIds.includes(session.id);
              const isEditing = editingTabId === session.id;

              // 动态宽度样式适配
              const widthClass =
                tabWidthMode === 'compact'
                  ? 'w-[130px] flex-shrink-0'
                  : tabWidthMode === 'standard'
                  ? 'w-[185px] flex-shrink-0'
                  : tabWidthMode === 'wide'
                  ? 'w-[245px] flex-shrink-0'
                  : 'min-w-[120px] max-w-[260px] flex-1 flex-shrink-0';

              return (
                <div
                  key={session.id}
                  onClick={() => handleFocusOrAssignSession(session.id)}
                  onDoubleClick={() => {
                    setEditingTabId(session.id);
                    setEditingTabName(session.name);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setTabContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      session,
                    });
                  }}
                  className={`group relative flex items-center justify-between gap-1.5 px-2.5 py-1 rounded-md text-xs cursor-pointer transition-all border ${widthClass} ${
                    isActive
                      ? 'shadow-sm font-medium'
                      : isInSplit
                      ? 'border-slate-700/70'
                      : 'border-transparent hover:bg-slate-800/40 hover:text-slate-200'
                  }`}
                  style={
                    isActive
                      ? {
                          backgroundColor: theme.terminal.background,
                          borderColor: theme.ui.accentColor,
                          color: theme.terminal.foreground,
                        }
                      : isInSplit
                      ? {
                          backgroundColor: `${theme.terminal.background}cc`,
                          borderColor: theme.ui.borderColor,
                          color: theme.ui.textColor,
                        }
                      : {
                          color: 'var(--text-color)',
                          opacity: 0.75,
                        }
                  }
                  title={`${session.name} (${t('shortcuts')}: 双击重命名，右键打开菜单)`}
                >
                  <div className="flex items-center gap-1.5 truncate flex-1 min-w-0">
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
                    {isEditing ? (
                      <input
                        type="text"
                        autoFocus
                        value={editingTabName}
                        onChange={(e) => setEditingTabName(e.target.value)}
                        onBlur={() => handleSaveTabRename(session.id, editingTabName)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleSaveTabRename(session.id, editingTabName);
                          if (e.key === 'Escape') setEditingTabId(null);
                        }}
                        onClick={(e) => e.stopPropagation()}
                        className="flex-1 bg-slate-950/80 border-b border-indigo-400 text-xs px-1 text-white outline-none rounded-none"
                      />
                    ) : (
                      <span className="truncate flex-1 text-left">
                        {getSessionDisplayName(session.name, session.type)}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 flex-shrink-0">
                    {isInSplit && (
                      <span className="text-[10px] px-1 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                        #{visibleSessionIds.indexOf(session.id) + 1}
                      </span>
                    )}
                    {activeSessions.length > 1 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleCloseActiveSession(session.id);
                        }}
                        className="p-0.5 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 transition-colors"
                        title={t('tab_menu_close')}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {/* 用户明确要求的还原按钮：会话标签页后面紧跟的 + 本地 与 + 远程 按钮 */}
            <div className="flex items-center gap-1 ml-1 flex-shrink-0">
              <button
                type="button"
                onClick={() => handleCreateLocalSession()}
                className={`flex items-center gap-1 px-2 py-1 rounded text-xs transition-all cursor-pointer ${
                  theme.isLight
                    ? 'text-slate-700 hover:text-slate-900 hover:bg-slate-200/80 border border-slate-300/80'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800/80 border border-slate-700/60'
                }`}
                title={t('menu_new_local')}
              >
                <Plus className="w-3.5 h-3.5 text-emerald-400" />
                <span className="font-medium">{t('btn_add_local')}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setEditingSession(null);
                  setModalDefaultGroupId('default');
                  setIsNewSessionOpen(true);
                }}
                className={`flex items-center gap-1 px-2 py-1 rounded text-xs transition-all cursor-pointer ${
                  theme.isLight
                    ? 'text-slate-700 hover:text-slate-900 hover:bg-slate-200/80 border border-slate-300/80'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800/80 border border-slate-700/60'
                }`}
                title={t('menu_new_session')}
              >
                <Plus className="w-3.5 h-3.5 text-cyan-400" />
                <span className="font-medium">{t('btn_add_remote')}</span>
              </button>
            </div>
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
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                      }}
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
                          {t('split_screen')} #{paneIndex + 1}
                        </span>
                        {getSessionIcon(sess.type)}
                        <select
                          value={sess.id}
                          onChange={(e) => handleSwitchPaneSession(paneIndex, e.target.value)}
                          className="bg-[#090d16] border border-slate-700/80 rounded px-1.5 py-0.5 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-500 max-w-[180px] truncate cursor-pointer"
                          title={lang === 'zh-CN' ? '切换此分屏窗格显示的本地或远程会话' : 'Switch session in this pane'}
                        >
                          <optgroup label={t('active_sessions')}>
                            {activeSessions.map((openSess) => (
                              <option key={openSess.id} value={openSess.id}>
                                {getSessionDisplayName(openSess.name, openSess.type)} ({openSess.type === 'local' ? t('local_terminal') : openSess.host || openSess.type})
                              </option>
                            ))}
                          </optgroup>
                          {savedSessions.length > 0 && (
                            <optgroup label={t('saved_sessions')}>
                              {savedSessions.map((saved) => (
                                <option key={`saved:${saved.id}`} value={`saved:${saved.id}`}>
                                  + {lang === 'zh-CN' ? '连接' : 'Connect'}: {getSessionDisplayName(saved.name, saved.type)} ({saved.host || saved.type})
                                </option>
                              ))}
                            </optgroup>
                          )}
                          <optgroup label={t('new_session')}>
                            <option value="__NEW_LOCAL__">+ {t('new_local_terminal')}</option>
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
                          +{t('local_terminal')}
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
        onOpenBackup={() => setIsBackupOpen(true)}
        onOpenUpdater={() => setIsUpdateOpen(true)}
        onOpenLogs={() => {
          const currentSess = activeSessions.find((s) => s.id === activeSessionId) || activeSessions[0] || null;
          setSessionLogsState({ isOpen: true, session: currentSess });
        }}
      />

      {/* 弹窗：快捷键说明 */}
      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />

      {/* 弹窗：关于软件 */}
      <AboutModal
        isOpen={isAboutOpen}
        onClose={() => setIsAboutOpen(false)}
        onCheckUpdate={() => {
          setIsAboutOpen(false);
          setIsUpdateOpen(true);
        }}
      />

      {/* 弹窗：软件在线更新 */}
      <UpdateModal
        isOpen={isUpdateOpen}
        onClose={() => setIsUpdateOpen(false)}
      />

      {/* 弹窗：会话与凭据加密备份 */}
      <BackupModal
        isOpen={isBackupOpen}
        onClose={() => setIsBackupOpen(false)}
      />

      {/* 弹窗：会话日志记录 */}
      <SessionLogsModal
        isOpen={sessionLogsState.isOpen}
        session={sessionLogsState.session}
        onClose={() => setSessionLogsState({ isOpen: false, session: null })}
      />

      {/* 弹窗：常用运维代码片段库 */}
      <SnippetsModal
        isOpen={isSnippetsOpen}
        onClose={() => setIsSnippetsOpen(false)}
        onInsertCommand={(cmd) => {
          window.dispatchEvent(
            new CustomEvent('aiterminal-insert-command', {
              detail: { command: cmd, targetSessionId: activeSessionId },
            })
          );
        }}
        onExecuteCommand={(cmd) => {
          window.dispatchEvent(
            new CustomEvent('aiterminal-broadcast-command', {
              detail: {
                commandsBySessionId: { [activeSessionId]: cmd },
              },
            })
          );
        }}
      />

      {/* 标签页专用右键菜单 */}
      {tabContextMenu && (
        <div
          className="fixed inset-0 z-50"
          onClick={() => setTabContextMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setTabContextMenu(null);
          }}
        >
          <div
            className="absolute rounded-xl shadow-2xl py-1.5 z-50 text-xs border backdrop-blur-md w-56 animate-in fade-in-50 zoom-in-95"
            style={{
              left: Math.min(tabContextMenu.x, window.innerWidth - 240),
              top: Math.min(tabContextMenu.y, window.innerHeight - 340),
              backgroundColor: theme.isLight ? '#ffffff' : '#0f1523',
              borderColor: theme.ui.borderColor,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* 标签页名称 */}
            <div className="px-3 py-1.5 border-b border-slate-700/50 mb-1 flex items-center justify-between">
              <span className="font-semibold text-slate-300 truncate max-w-[170px]">
                {tabContextMenu.session.name}
              </span>
              <span className="text-[10px] text-slate-500 uppercase">{tabContextMenu.session.type}</span>
            </div>

            {/* 重命名 */}
            <button
              type="button"
              onClick={() => {
                setEditingTabId(tabContextMenu.session.id);
                setEditingTabName(tabContextMenu.session.name);
                setTabContextMenu(null);
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Edit2 className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('tab_menu_rename')}</span>
            </button>

            {/* 克隆 / 复制 */}
            <button
              type="button"
              onClick={() => {
                handleDuplicateActiveTab(tabContextMenu.session);
                setTabContextMenu(null);
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5 text-emerald-400" />
              <span>{t('tab_menu_duplicate')}</span>
            </button>

            {/* 在右侧分屏打开 */}
            <button
              type="button"
              onClick={() => {
                handleOpenTabInRightSplit(tabContextMenu.session.id);
                setTabContextMenu(null);
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Columns className="w-3.5 h-3.5 text-cyan-400" />
              <span>{t('tab_menu_split_right')}</span>
            </button>

            {/* 在下方分屏打开 */}
            <button
              type="button"
              onClick={() => {
                handleOpenTabInDownSplit(tabContextMenu.session.id);
                setTabContextMenu(null);
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Rows className="w-3.5 h-3.5 text-cyan-400" />
              <span>{t('tab_menu_split_down')}</span>
            </button>

            {/* 查看此会话日志 */}
            <button
              type="button"
              onClick={() => {
                setSessionLogsState({ isOpen: true, session: tabContextMenu.session });
                setTabContextMenu(null);
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <FileText className="w-3.5 h-3.5 text-amber-400" />
              <span>{t('tab_menu_logs')}</span>
            </button>

            {/* 复制连接信息 */}
            <button
              type="button"
              onClick={() => {
                const info = tabContextMenu.session.type === 'local'
                  ? 'Local Terminal'
                  : `${tabContextMenu.session.user || 'root'}@${tabContextMenu.session.host || '127.0.0.1'}:${tabContextMenu.session.port || 22}`;
                navigator.clipboard.writeText(info).catch(() => {});
                setTabContextMenu(null);
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Server className="w-3.5 h-3.5 text-sky-400" />
              <span>{t('tab_menu_copy_info')}</span>
            </button>

            {/* 分割线 */}
            <div className="h-px bg-slate-700/60 my-1" />

            {/* 标签宽度调节子项 */}
            <div className="px-3 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
              {t('tab_menu_width_adjust')}
            </div>
            <div className="grid grid-cols-2 gap-1 px-2.5 py-1">
              {[
                { mode: 'auto' as const, label: t('tab_width_auto') },
                { mode: 'compact' as const, label: t('tab_width_compact') },
                { mode: 'standard' as const, label: t('tab_width_standard') },
                { mode: 'wide' as const, label: t('tab_width_wide') },
              ].map((w) => (
                <button
                  key={w.mode}
                  type="button"
                  onClick={() => {
                    handleChangeTabWidthMode(w.mode);
                    setTabContextMenu(null);
                  }}
                  className={`px-2 py-1 rounded text-[10px] text-center border transition-colors cursor-pointer ${
                    tabWidthMode === w.mode
                      ? 'bg-indigo-600/30 border-indigo-500 text-indigo-300 font-semibold'
                      : 'border-slate-800 hover:bg-slate-800 text-slate-400'
                  }`}
                >
                  {w.label.split(' ')[0]}
                </button>
              ))}
            </div>

            {/* 分割线 */}
            <div className="h-px bg-slate-700/60 my-1" />

            {/* 关闭此标签页 */}
            <button
              type="button"
              onClick={() => {
                handleCloseActiveSession(tabContextMenu.session.id);
                setTabContextMenu(null);
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-rose-300 hover:bg-rose-950/40 hover:text-rose-200 transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5 text-rose-400" />
              <span>{t('tab_menu_close')}</span>
            </button>

            {/* 关闭其他标签页 */}
            {activeSessions.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  handleCloseOtherSessions(tabContextMenu.session.id);
                  setTabContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5 text-slate-400" />
                <span>{t('tab_menu_close_others')}</span>
              </button>
            )}

            {/* 关闭右侧所有标签页 */}
            {activeSessions.findIndex((s) => s.id === tabContextMenu.session.id) < activeSessions.length - 1 && (
              <button
                type="button"
                onClick={() => {
                  handleCloseTabsToRight(tabContextMenu.session.id);
                  setTabContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5 text-slate-400" />
                <span>{t('tab_menu_close_right')}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
