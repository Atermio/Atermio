import { useState, useCallback, useMemo, useRef, useEffect, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { Session, SessionGroup, SavedSession, AiConfig, McpInboundApprovalRequest, ExternalLaunchRequest } from './types';
import { useTauriEvent } from './hooks/useTauriEvent';
import { Sidebar } from './components/Sidebar';
import { ErrorBoundary } from './components/ErrorBoundary';
import { TerminalView } from './components/TerminalView';
import { UnifiedCommandBar } from './components/UnifiedCommandBar';
import { PinnedSnippetsBar } from './components/PinnedSnippetsBar';
import { AppGlobalOverlays } from './components/AppGlobalOverlays';
import type { PaneContextSnapshot } from './components/AiCopilotDrawer';
import { ignoreNonFatal, reportNonFatalError } from './utils/errorHandling';
import { Z_LAYER } from './utils/zIndex';
import { buildJumpHostAuthPayload, buildSshProxyPayload } from './utils/sshProxy';
import {
  lockBrowserKeyboardShortcuts,
  unlockBrowserKeyboardShortcuts,
} from './utils/remoteKeyboard';

// Lazy-load secondary modals & drawers on first open to cut cold-start bundle parsing time
const SessionManagerModal = lazy(() =>
  import('./components/SessionManagerModal').then((m) => ({ default: m.SessionManagerModal }))
);
const NewSessionModal = lazy(() =>
  import('./components/NewSessionModal').then((m) => ({ default: m.NewSessionModal }))
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const ShortcutsModal = lazy(() =>
  import('./components/ShortcutsModal').then((m) => ({ default: m.ShortcutsModal }))
);
const AboutModal = lazy(() =>
  import('./components/AboutModal').then((m) => ({ default: m.AboutModal }))
);
const UpdateModal = lazy(() =>
  import('./components/UpdateModal').then((m) => ({ default: m.UpdateModal }))
);
const BackupModal = lazy(() =>
  import('./components/BackupModal').then((m) => ({ default: m.BackupModal }))
);
const ImportModal = lazy(() =>
  import('./components/ImportModal').then((m) => ({ default: m.ImportModal }))
);
const CloudSyncModal = lazy(() =>
  import('./components/CloudSyncModal').then((m) => ({ default: m.CloudSyncModal }))
);
const SessionLogsModal = lazy(() =>
  import('./components/SessionLogsModal').then((m) => ({ default: m.SessionLogsModal }))
);
const SnippetsModal = lazy(() =>
  import('./components/SnippetsModal').then((m) => ({ default: m.SnippetsModal }))
);
const ToolboxModal = lazy(() =>
  import('./components/ToolboxModal').then((m) => ({ default: m.ToolboxModal }))
);
const TotpVaultModal = lazy(() =>
  import('./components/TotpVaultModal').then((m) => ({ default: m.TotpVaultModal }))
);
const BastionModal = lazy(() =>
  import('./components/BastionModal').then((m) => ({ default: m.BastionModal }))
);
const HubModal = lazy(() =>
  import('./components/HubModal').then((m) => ({ default: m.HubModal }))
);
const AiCopilotDrawer = lazy(() =>
  import('./components/AiCopilotDrawer').then((m) => ({ default: m.AiCopilotDrawer }))
);
const FileDiffApprovalModal = lazy(() =>
  import('./components/FileDiffApprovalModal').then((m) => ({ default: m.FileDiffApprovalModal }))
);
import {
  ENC_V2_PREFIX,
  hydrateVaultSecretsFromStorage,
  isVaultHydrated,
} from './utils/vault';
import {
  Terminal as TermIcon,
  Server,
  Network,
  Monitor,
  Cpu,
  Bot,
  X,
  Plus,
  Columns,
  Rows,
  LayoutGrid,
  Square,
  Layers,
  Maximize,
  Minimize,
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
  AppWindow,
  Download,
  Cloud,
  Wrench,
  KeyRound,
  Shield,
  Store,
  Video,
  Pin,
  List,
  Search,
  ArrowUpCircle,
  ChevronsLeft,
  ChevronsRight,
} from 'lucide-react';
import { useBackgroundUpdater } from './hooks/useBackgroundUpdater';
import {
  getSavedGroups,
  getSavedSessions,
  addGroup,
  renameGroup,
  updateGroupColor,
  moveGroup,
  deleteGroup,
  toggleGroupCollapse,
  addSavedSession,
  updateSavedSession,
  deleteSavedSession,
  batchDeleteSavedSessions,
  batchMoveSessionsToGroup,
  saveAllSessions,
  encryptSecret,
  decryptSecret,
} from './utils/sessionStorage';
import { useI18n } from './utils/i18n';
import { isIndustrialTheme, syncCurrentWindowTheme, useTheme } from './utils/theme';
import {
  setPinnedBarCollapsed,
  unpinSnippet,
} from './utils/pinnedSnippets';
import { AI_CONFIG_UPDATED_EVENT } from './utils/preferencesSync';
import { useStorageMirrors } from './hooks/useStorageMirrors';
import { useBackgroundSyncs } from './hooks/useBackgroundSyncs';
import { usePinnedSnippetShortcuts } from './hooks/usePinnedSnippetShortcuts';
import { getInboundMcpConfig, getApprovalMode, getKbConfig } from './utils/aiEcosystem';
import { isAutoLogEnabled, appendSessionLog } from './utils/logging';
import { upsertProviderProfile, resolveProviderId } from './utils/aiProviders';
import { isPrivacyMaskingEnabled } from './utils/privacyMasker';
import { getCloudSyncConfig } from './utils/cloudSync';
import { formatLocalizedSessionName, getDefaultLocalSessionName } from './utils/localShell';
import './App.css';

export function App() {
  const { lang, langPreference, setLanguage, t } = useI18n();
  const { theme, themePreference, setTheme, allThemes } = useTheme();
  const industrial = isIndustrialTheme(theme);

  // Persistent groups and saved sessions state
  const [groups, setGroups] = useState<SessionGroup[]>(() => getSavedGroups());
  const [savedSessions, setSavedSessions] = useState<SavedSession[]>(() => getSavedSessions());

  // Active workspace session tabs
  const [activeSessions, setActiveSessions] = useState<Session[]>([
    {
      id: 'local-1',
      savedId: 'saved-local-powershell',
      name: getDefaultLocalSessionName(),
      type: 'local',
      groupId: 'default',
      active: true,
      connectionStatus: 'connected',
    },
  ]);
  const [activeSessionId, setActiveSessionId] = useState<string>('local-1');

  // Session modal state
  const [isNewSessionOpen, setIsNewSessionOpen] = useState(false);
  const [editingSession, setEditingSession] = useState<SavedSession | null>(null);
  const [modalDefaultGroupId, setModalDefaultGroupId] = useState<string>('default');

  // Settings modal state
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<string | undefined>(undefined);

  // Right-side AI Copilot Drawer & Side-by-Side Config File Diff Approval state
  const [isCopilotOpen, setIsCopilotOpen] = useState<boolean>(false);
  const [hasOpenedCopilot, setHasOpenedCopilot] = useState<boolean>(false);
  useEffect(() => {
    if (isCopilotOpen) {
      setHasOpenedCopilot(true);
    }
  }, [isCopilotOpen]);
  const paneTextMapRef = useRef<Record<string, string>>({});
  const getPaneRecentText = useCallback((sessionId: string) => paneTextMapRef.current[sessionId] || '', []);
  const scheduleMcpSnapshotSyncRef = useRef<(() => void) | null>(null);
  const [mcpInboundApprovals, setMcpInboundApprovals] = useState<McpInboundApprovalRequest[]>([]);
  const [mcpBackgroundToasts, setMcpBackgroundToasts] = useState<
    Array<{
      id: string;
      sessionId: string;
      sessionName: string;
      clientHint: string;
      command: string;
      exitCode: number;
      durationMs: number;
      outputPreview: string;
      savedTarget: SavedSession;
    }>
  >([]);
  const [diffModalState, setDiffModalState] = useState<{
    isOpen: boolean;
    path?: string;
    content: string;
    description?: string;
  }>({ isOpen: false, content: '' });

  // Shortcuts, About, Update, Backup, and Logs modal states
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [isAboutOpen, setIsAboutOpen] = useState(false);
  const [isUpdateOpen, setIsUpdateOpen] = useState(false);
  const {
    availableUpdate,
    showToast: showUpdateToast,
    dismissToast: dismissUpdateToast,
    skipCurrentUpdate,
    syncCheckResult: syncUpdateCheckResult,
  } = useBackgroundUpdater();
  const [isBackupOpen, setIsBackupOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isCloudSyncOpen, setIsCloudSyncOpen] = useState(false);
  const [cloudAutoSyncMinutes, setCloudAutoSyncMinutes] = useState<number>(
    () => getCloudSyncConfig().autoSyncIntervalMinutes || 0
  );
  const [sessionLogsState, setSessionLogsState] = useState<{
    isOpen: boolean;
    session: SavedSession | Session | null;
  }>({ isOpen: false, session: null });

  // Classic top bar dropdown menu state (Session / View / Settings / Help)
  const [openMenu, setOpenMenu] = useState<'session' | 'view' | 'settings' | 'help' | null>(null);
  const menuContainerRef = useRef<HTMLDivElement>(null);

  // Far-left tab bar open-sessions overview dropdown & visual tracking flash
  const [tabListPopover, setTabListPopover] = useState<{ x: number; y: number } | null>(null);
  const [tabListFilter, setTabListFilter] = useState('');
  const [trackedTabId, setTrackedTabId] = useState<string | null>(null);
  const tabBarScrollRef = useRef<HTMLDivElement>(null);
  const tabTrackTimerRef = useRef<number | null>(null);

  // Snippets & Built-in Ops Toolbox modal state
  const [isSnippetsOpen, setIsSnippetsOpen] = useState(false);
  const [isToolboxOpen, setIsToolboxOpen] = useState(false);
  const [toolboxActiveCount, setToolboxActiveCount] = useState(0);
  const [isTotpVaultOpen, setIsTotpVaultOpen] = useState(false);
  const [isBastionOpen, setIsBastionOpen] = useState(false);
  const [isHubOpen, setIsHubOpen] = useState(false);
  const [isSessionManagerFullscreen, setIsSessionManagerFullscreen] = useState(false);
  const [sessionLogsInitialView, setSessionLogsInitialView] = useState<'logs' | 'recordings'>('logs');

  // Hydrate AES-256-GCM Vault cache & transparently migrate legacy enc:v1: / plaintext secrets on startup
  useEffect(() => {
    void hydrateVaultSecretsFromStorage();
    const reloadOnVault = () => {
      setSavedSessions(getSavedSessions());
      setAiConfig(loadAiConfigFromStorage());
      const mcpCfg = getInboundMcpConfig();
      if (mcpCfg.enabled && (!mcpCfg.require_auth || mcpCfg.bearer_token.trim().length > 0)) {
        invoke('configure_inbound_mcp_server', { config: mcpCfg }).catch(ignoreNonFatal('App'));
        scheduleMcpSnapshotSyncRef.current?.();
      }
    };
    window.addEventListener('atermio_vault_hydrated', reloadOnVault);
    window.addEventListener('atermio_vault_changed', reloadOnVault);
    return () => {
      window.removeEventListener('atermio_vault_hydrated', reloadOnVault);
      window.removeEventListener('atermio_vault_changed', reloadOnVault);
    };
  }, []);

  // Hydrate & continuously mirror sessions.json, preferences.json, and ai_config.json
  useStorageMirrors({
    themeId: themePreference,
    lang,
    langPreference,
    onSessionsReloaded: () => {
      setGroups(getSavedGroups());
      setSavedSessions(getSavedSessions());
    },
    onAiConfigReloaded: () => {
      setAiConfig(loadAiConfigFromStorage());
    },
  });

  // Background close-to-tray/Toolbox summary sync, ~/.ssh/config watcher, and periodic Cloud Sync
  const handleToolboxActiveCountChange = useCallback((count: number) => {
    setToolboxActiveCount(count);
  }, []);
  useBackgroundSyncs({
    cloudAutoSyncMinutes,
    onToolboxActiveCountChange: handleToolboxActiveCountChange,
  });

  // Pinned quick-command snippets bar state & global Alt+1..9 / Alt+Shift+1..9 keyboard shortcuts
  const anyOverlayModalOpen =
    isSnippetsOpen ||
    isSettingsOpen ||
    isNewSessionOpen ||
    isShortcutsOpen ||
    isAboutOpen ||
    isUpdateOpen ||
    isBackupOpen ||
    isImportOpen ||
    isCloudSyncOpen ||
    isToolboxOpen ||
    isTotpVaultOpen ||
    isBastionOpen ||
    isHubOpen ||
    isSessionManagerFullscreen ||
    sessionLogsState.isOpen ||
    diffModalState.isOpen;
  const handleOpenSnippetsModal = useCallback(() => {
    setIsSnippetsOpen(true);
  }, []);
  const { pinnedSnippets, pinnedBarCollapsed } = usePinnedSnippetShortcuts({
    activeSessionId,
    activeSessions,
    anyModalOpen: anyOverlayModalOpen,
    onOpenSnippetsModal: handleOpenSnippetsModal,
  });

  // File Manager state (Requirement 1 & 2: left sidebar default, bottom dock when showLocalFiles is true)
  const [isFileManagerOpen, setIsFileManagerOpen] = useState(false);
  const [showLocalFiles, setShowLocalFiles] = useState(false);
  const [isFileManagerFullscreen, setIsFileManagerFullscreen] = useState(false);
  const [fullscreenTabSessionId, setFullscreenTabSessionId] = useState<string | null>(null);
  const [terminalCwd, setTerminalCwd] = useState('~');

  // Tab width mode ('auto' | 'compact' | 'standard' | 'wide')
  type TabWidthMode = 'auto' | 'compact' | 'standard' | 'wide';
  const [tabWidthMode, setTabWidthMode] = useState<TabWidthMode>(() => {
    return (localStorage.getItem('atermio_tab_width_mode') as TabWidthMode) || 'auto';
  });

  // Tab context menu state
  const [tabContextMenu, setTabContextMenu] = useState<{
    x: number;
    y: number;
    session: Session;
  } | null>(null);

  // Tab inline rename editing state
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabName, setEditingTabName] = useState<string>('');

  // Tab Drag and Drop state (Pointer Events based horizontal follow & real-time smooth slot shifting)
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
  const dragInfoRef = useRef<{
    startX: number;
    startY: number;
    sessionId: string;
    isDragging: boolean;
  } | null>(null);

  // Split screen layout, independent per-pane ratios, and broadcast command bar state
  type SplitLayoutMode =
    | 'single'
    | 'split-h'
    | 'split-v'
    | 'split-3-l'
    | 'split-3-r'
    | 'split-3-t'
    | 'split-3-b'
    | 'grid-4';
  type SplitResizeHandleKind =
    | 'mainCol'
    | 'mainRow'
    | 'topCol'
    | 'bottomCol'
    | 'leftRow'
    | 'rightRow'
    | 'center';

  const loadSavedRatio = (key: string, fallback = 50): number => {
    try {
      const v = Number(localStorage.getItem(key));
      if (Number.isFinite(v) && v >= 15 && v <= 85) return v;
    } catch (nonFatalErr) { reportNonFatalError('App', nonFatalErr); }
    return fallback;
  };

  const [splitLayout, setSplitLayout] = useState<SplitLayoutMode>('single');
  const [splitPaneIds, setSplitPaneIds] = useState<string[]>(['local-1']);
  const [splitColRatio, setSplitColRatio] = useState<number>(() =>
    loadSavedRatio('atermio_split_col_ratio')
  );
  const [splitRowRatio, setSplitRowRatio] = useState<number>(() =>
    loadSavedRatio('atermio_split_row_ratio')
  );
  const [topColRatio, setTopColRatio] = useState<number>(() =>
    loadSavedRatio('atermio_split_top_col')
  );
  const [bottomColRatio, setBottomColRatio] = useState<number>(() =>
    loadSavedRatio('atermio_split_bottom_col')
  );
  const [leftRowRatio, setLeftRowRatio] = useState<number>(() =>
    loadSavedRatio('atermio_split_left_row')
  );
  const [rightRowRatio, setRightRowRatio] = useState<number>(() =>
    loadSavedRatio('atermio_split_right_row')
  );
  const [gridPrimaryAxis, setGridPrimaryAxis] = useState<'row' | 'col'>(() => {
    try {
      return localStorage.getItem('atermio_split_grid_axis') === 'col' ? 'col' : 'row';
    } catch {
      return 'row';
    }
  });
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const activeSessionIdRef = useRef<string>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const isFileManagerOpenRef = useRef<boolean>(isFileManagerOpen);
  isFileManagerOpenRef.current = isFileManagerOpen;

  const fallbackFileManagerToSessionTree = useCallback(() => {
    setIsFileManagerOpen(false);
    setShowLocalFiles(false);
    setIsFileManagerFullscreen(false);
  }, []);

  // Non-SSH sessions (Local, RDP, VNC, SPICE, Telnet, Serial, X11) and standalone SFTP tabs
  // (which already render a full-viewport dual-pane SFTP workspace) must not open a duplicate sidebar FileManager.
  const currentActiveSessionObj = activeSessions.find((s) => s.id === activeSessionId);
  const currentActiveSessionType = currentActiveSessionObj?.type;
  const currentActiveIsSftpOnly = Boolean(currentActiveSessionObj?.sftpOnly);
  useEffect(() => {
    if (
      isFileManagerOpenRef.current &&
      ((currentActiveSessionType && currentActiveSessionType !== 'ssh') || currentActiveIsSftpOnly)
    ) {
      fallbackFileManagerToSessionTree();
    }
  }, [activeSessionId, currentActiveSessionType, currentActiveIsSftpOnly, fallbackFileManagerToSessionTree]);

  const [isUnifiedCommandOpen, setIsUnifiedCommandOpen] = useState<boolean>(false);
  const [isSplitDropdownOpen, setIsSplitDropdownOpen] = useState<boolean>(false);
  const [topbarActionsCollapsed, setTopbarActionsCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('atermio_topbar_actions_collapsed') === 'true';
    } catch {
      return false;
    }
  });
  const toggleTopbarActionsCollapsed = useCallback(() => {
    setTopbarActionsCollapsed((prev) => {
      const next = !prev;
      if (next) {
        setIsSplitDropdownOpen(false);
      }
      try {
        localStorage.setItem('atermio_topbar_actions_collapsed', next ? 'true' : 'false');
      } catch {
        // Ignore storage write errors in restricted runtimes
      }
      return next;
    });
  }, []);
  const splitDropdownRef = useRef<HTMLDivElement>(null);

  // Splash transition: show splash on ready, smoothly fade out
  useEffect(() => {
    invoke('log_debug', { msg: '[FRONTEND STARTUP] App component mounted successfully!' }).catch(ignoreNonFatal('App'));
    // Sync native OS titlebar theme before showing main window, then re-sync once visible so Windows DWM repaints cleanly
    void syncCurrentWindowTheme()
      .finally(() => invoke('show_main_window').catch(ignoreNonFatal('App')))
      .finally(() => {
        void syncCurrentWindowTheme();
      });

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

  // Refresh groups, saved sessions, and AI config immediately when backup or cloud sync data is imported
  useEffect(() => {
    const handleBackupImported = () => {
      setGroups(getSavedGroups());
      setSavedSessions(getSavedSessions());
      setAiConfig(loadAiConfigFromStorage());
    };
    const handleAiConfigUpdated = () => {
      setAiConfig(loadAiConfigFromStorage());
    };
    window.addEventListener('atermio_backup_imported', handleBackupImported);
    window.addEventListener(AI_CONFIG_UPDATED_EVENT, handleAiConfigUpdated);
    return () => {
      window.removeEventListener('atermio_backup_imported', handleBackupImported);
      window.removeEventListener(AI_CONFIG_UPDATED_EVENT, handleAiConfigUpdated);
    };
  }, []);

  // Track per-pane terminal snapshots & Ctrl+Shift+A shortcut for AI Copilot Drawer.
  // Snapshots write exclusively to paneTextMapRef (ZERO root <App /> React re-renders even while
  // AI Copilot Drawer is open) and trigger debounced MCP sync only when Inbound MCP is enabled.
  useEffect(() => {
    const onSnapshot = (e: Event) => {
      const detail = (e as CustomEvent).detail as { sessionId?: string; recentText?: string };
      if (!detail?.sessionId) return;
      const sid = detail.sessionId;
      const nextText = detail.recentText || '';
      if (paneTextMapRef.current[sid] === nextText) return;
      paneTextMapRef.current[sid] = nextText;
      if (getInboundMcpConfig().enabled) {
        scheduleMcpSnapshotSyncRef.current?.();
      }
    };
    const onCopilotAsk = () => {
      setIsCopilotOpen(true);
    };
    const onGlobalCopilotHotkey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'A' || e.key === 'a')) {
        e.preventDefault();
        setIsCopilotOpen((prev) => !prev);
      }
    };
    window.addEventListener('atermio-pane-snapshot', onSnapshot);
    window.addEventListener('atermio-copilot-ask', onCopilotAsk);
    window.addEventListener('keydown', onGlobalCopilotHotkey);
    return () => {
      window.removeEventListener('atermio-pane-snapshot', onSnapshot);
      window.removeEventListener('atermio-copilot-ask', onCopilotAsk);
      window.removeEventListener('keydown', onGlobalCopilotHotkey);
    };
  }, []);

  // Auto-start Built-In Atermio Inbound MCP Server if enabled & listen for operator approval requests
  const openAndSavedSessionsRef = useRef<{ active: Session[]; saved: SavedSession[] }>({
    active: [],
    saved: [],
  });
  openAndSavedSessionsRef.current = { active: activeSessions, saved: savedSessions };
  const mcpLoggedClosedStepsRef = useRef<Set<string>>(new Set());
  const mcpToastTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    const cfg = getInboundMcpConfig();
    if (cfg.enabled && (!cfg.require_auth || cfg.bearer_token.trim().length > 0)) {
      invoke('configure_inbound_mcp_server', { config: cfg }).catch(ignoreNonFatal('App'));
    }
    const toastTimers = mcpToastTimersRef.current;
    return () => {
      toastTimers.forEach((timer) => clearTimeout(timer));
      toastTimers.clear();
    };
  }, []);

  useTauriEvent<McpInboundApprovalRequest>(
    'mcp-inbound-approval-req',
    (payload) => {
      if (!payload) return;
      setMcpInboundApprovals((prev) =>
        prev.some((item) => item.request_id === payload.request_id)
          ? prev
          : [...prev, payload]
      );
    },
    { scope: 'App' }
  );

  // Ensure MCP / Copilot executions targeting an unopened saved session still write to its session log
  // and surface a non-intrusive on-screen activity toast for operator transparency.
  // Open tabs mirror and log inside their mounted `AgentStreamView` listener (avoiding duplicates).
  useTauriEvent<{
    step_id?: string;
    session_id: string;
    command: string;
    explanation?: string;
    exit_code: number;
    duration_ms: number;
    output: string;
  }>(
    'copilot-mirror-terminal-block',
    (p) => {
      if (!p || !p.session_id) return;
      if (p.step_id) {
        if (mcpLoggedClosedStepsRef.current.has(p.step_id)) return;
        mcpLoggedClosedStepsRef.current.add(p.step_id);
      }
      const { active, saved } = openAndSavedSessionsRef.current;
      if (active.some((s) => s.id === p.session_id)) return;
      const savedTarget = saved.find((s) => s.id === p.session_id);
      if (!savedTarget) return;
      const isMcpOrigin = Boolean(p.explanation?.startsWith('[MCP:'));
      if (isAutoLogEnabled()) {
        const originTag = isMcpOrigin ? '[MCP]' : '[Copilot]';
        const logText = `[${new Date().toLocaleTimeString()}] ${originTag} $ ${p.command} (Exit: ${p.exit_code}, ${p.duration_ms}ms)\n${p.output || ''}\n`;
        appendSessionLog(
          savedTarget.id,
          savedTarget.name || savedTarget.host || savedTarget.type,
          savedTarget.host,
          logText
        ).catch(ignoreNonFatal('App'));
      }
      if (isMcpOrigin) {
        const clientMatch = p.explanation?.match(/^\[MCP:\s*([^\]]+)\]/);
        const clientHint = clientMatch ? clientMatch[1].trim() : 'MCP';
        const toastId = p.step_id || `mcp-bg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const firstLines = (p.output || '')
          .split(/\r?\n/)
          .map((l) => l.trimEnd())
          .filter(Boolean)
          .slice(0, 3)
          .join('\n');
        setMcpBackgroundToasts((prev) =>
          [
            ...prev.filter((item) => item.id !== toastId),
            {
              id: toastId,
              sessionId: savedTarget.id,
              sessionName: savedTarget.name || savedTarget.host || savedTarget.type,
              clientHint,
              command: p.command,
              exitCode: p.exit_code,
              durationMs: p.duration_ms,
              outputPreview: firstLines.slice(0, 260),
              savedTarget,
            },
          ].slice(-3)
        );
        const timer = setTimeout(() => {
          mcpToastTimersRef.current.delete(timer);
          setMcpBackgroundToasts((prev) => prev.filter((item) => item.id !== toastId));
        }, 10000);
        mcpToastTimersRef.current.add(timer);
      }
    },
    { scope: 'App' }
  );

  // Sync both open tabs AND unopened saved CLI sessions (SSH/Telnet/Serial) into Rust Inbound MCP Server
  // only when Inbound MCP is enabled, reading live pane snapshots from paneTextMapRef to avoid root re-renders.
  useEffect(() => {
    let snapshotSyncTimer: ReturnType<typeof setTimeout> | null = null;
    const syncWorkspace = () => {
      if (!getInboundMcpConfig().enabled) return;
      const kbCfg = getKbConfig();
      const mapToMcpSession = (s: Session | SavedSession) => ({
        id: s.id,
        name: s.name || s.host || s.id,
        session_type: s.type,
        host: s.host || null,
        port: s.port || null,
        user: s.user || null,
        password: s.password || null,
        key_path: s.keyPath || null,
        managed_key_id: s.managedKeyId || null,
        totp_entry_id: s.totpEntryId || null,
        passphrase: s.passphrase || null,
        jump_host: s.jumpHost || null,
        ...buildJumpHostAuthPayload(s),
        proxy_command: s.proxyCommand || null,
        ...buildSshProxyPayload(s),
        remote_command: s.remoteCommand || null,
        serial_port: s.serialPort || null,
        baud_rate: s.baudRate || null,
        data_bits: s.dataBits || null,
        stop_bits: s.stopBits || null,
        parity: s.parity || null,
        flow_control: s.flowControl || 'none',
        ssh_algorithms: s.sshAlgorithms || 'legacy',
        encoding: s.encoding || null,
        x11_forwarding: Boolean(s.x11Forwarding),
        device_type: s.deviceType || null,
      });

      const isCliSessionType = (t: string) =>
        t === 'local' || t === 'ssh' || t === 'telnet' || t === 'serial';

      const openCliSessions = activeSessions.filter((s) => isCliSessionType(s.type));
      const openSessionIds = openCliSessions.map((s) => s.id);
      const openSavedIds = new Set(
        openCliSessions
          .map((s) => s.savedId || s.id)
          .filter(Boolean)
      );

      const unopenedSavedCliSessions = savedSessions.filter(
        (s) => isCliSessionType(s.type) && !openSavedIds.has(s.id)
      );

      const mappedSessions = [
        ...openCliSessions.map(mapToMcpSession),
        ...unopenedSavedCliSessions.map(mapToMcpSession),
      ];

      invoke('sync_mcp_workspace_state', {
        payload: {
          sessions: mappedSessions,
          open_session_ids: openSessionIds,
          active_session_id: activeSessionId || null,
          pane_snapshots: { ...paneTextMapRef.current },
          approval_mode: getApprovalMode(),
          privacy_masking: isPrivacyMaskingEnabled(),
          kb_sources: kbCfg.sources,
          kb_enabled: kbCfg.enabled,
        },
      }).catch(ignoreNonFatal('App'));
    };

    scheduleMcpSnapshotSyncRef.current = () => {
      if (snapshotSyncTimer) return;
      snapshotSyncTimer = setTimeout(() => {
        snapshotSyncTimer = null;
        syncWorkspace();
      }, 600);
    };

    const timer = setTimeout(syncWorkspace, 200);
    window.addEventListener('atermio_approval_mode_changed', syncWorkspace);
    window.addEventListener('atermio_kb_updated', syncWorkspace);
    window.addEventListener('atermio_inbound_mcp_updated', syncWorkspace);
    return () => {
      clearTimeout(timer);
      if (snapshotSyncTimer) clearTimeout(snapshotSyncTimer);
      scheduleMcpSnapshotSyncRef.current = null;
      window.removeEventListener('atermio_approval_mode_changed', syncWorkspace);
      window.removeEventListener('atermio_kb_updated', syncWorkspace);
      window.removeEventListener('atermio_inbound_mcp_updated', syncWorkspace);
    };
  }, [activeSessions, savedSessions, activeSessionId]);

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

  // Quickly create new local terminal session
  const handleCreateLocalSession = (assignToPaneIndex?: number) => {
    const localCount = activeSessions.filter((s) => s.type === 'local').length + 1;
    const newId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const newLocal: Session = {
      id: newId,
      name: `Local Terminal #${localCount}`,
      type: 'local',
      groupId: 'default',
      active: true,
      connectionStatus: 'connected',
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

  // Switch split mode, auto-filling empty slots with local terminals
  const handleChangeSplitLayout = (mode: SplitLayoutMode) => {
    setSplitLayout(mode);
    if (mode === 'single') {
      setSplitPaneIds([activeSessionId]);
      return;
    }

    const targetCount = mode === 'grid-4' ? 4 : mode.startsWith('split-3-') ? 3 : 2;
    const chosenIds: string[] = [];

    // Retain active session and valid sessions in existing panes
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

    // If open sessions fewer than grid slots, auto-create local terminals to fill
    if (chosenIds.length < targetCount) {
      const missingCount = targetCount - chosenIds.length;
      const baseLocalCount = activeSessions.filter((s) => s.type === 'local').length;
      const newLocals: Session[] = [];
      for (let i = 0; i < missingCount; i++) {
        const newId = `local-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 5)}`;
        newLocals.push({
          id: newId,
          name: `Local Terminal #${baseLocalCount + i + 1}`,
          type: 'local',
          groupId: 'default',
          active: true,
          connectionStatus: 'connected',
        });
        chosenIds.push(newId);
      }
      setActiveSessions((prev) => [...prev, ...newLocals]);
    }

    setSplitPaneIds(chosenIds.slice(0, targetCount));
    setIsUnifiedCommandOpen(true);
  };

  // Select or focus session in split layout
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

  const focusOrAssignSessionRef = useRef(handleFocusOrAssignSession);
  focusOrAssignSessionRef.current = handleFocusOrAssignSession;
  const handledBastionLaunchIdsRef = useRef<Set<string>>(new Set());

  // Open an external bastion launch request (SecureCRT CLI / Xshell / PuTTY / jms:// / atermio:// / JumpServer API)
  const handleExternalBastionLaunch = useCallback((req: ExternalLaunchRequest) => {
    const launchId = req.launchId?.trim();
    if (launchId) {
      if (handledBastionLaunchIdsRef.current.has(launchId)) {
        return;
      }
      handledBastionLaunchIdsRef.current.add(launchId);
      if (handledBastionLaunchIdsRef.current.size > 200) {
        const first = handledBastionLaunchIdsRef.current.values().next().value;
        if (first) handledBastionLaunchIdsRef.current.delete(first);
      }
    }
    const isSftpOnly = req.protocol === 'sftp';
    const proto: Session['type'] =
      req.protocol === 'telnet'
        ? 'telnet'
        : req.protocol === 'rdp'
        ? 'rdp'
        : req.protocol === 'vnc'
        ? 'vnc'
        : 'ssh';
    const defaultPort =
      proto === 'rdp' ? 3389 : proto === 'vnc' ? 5900 : proto === 'telnet' ? 23 : 22;
    const newId = `bastion-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newSess: Session = {
      id: newId,
      name: req.name || (isSftpOnly ? `SFTP · ${req.host}` : `Bastion · ${req.host}`),
      type: proto,
      groupId: 'default',
      host: req.host,
      port: req.port || defaultPort,
      user: req.user || undefined,
      password: req.password || undefined,
      authType: req.keyPath ? 'key' : 'password',
      keyPath: req.keyPath || undefined,
      jumpHost: req.jumpHost || undefined,
      remoteCommand: isSftpOnly ? undefined : (req.remoteCommand || undefined),
      sftpOnly: isSftpOnly || undefined,
      sftpInitialPath: isSftpOnly ? (req.initialPath || undefined) : undefined,
      jumpServerMeta: req.jumpServerMeta,
      // Default SSH and Telnet bastion sessions to Smart Terminal (`agent`) workbench
      defaultMode: !isSftpOnly && (proto === 'ssh' || proto === 'telnet') ? 'agent' : undefined,
      active: true,
      connectionStatus: isSftpOnly ? 'connected' : 'connecting',
      connectNonce: Date.now(),
    };
    setActiveSessions((prev) => [
      ...prev.map((s) => ({ ...s, active: false })),
      newSess,
    ]);
    focusOrAssignSessionRef.current(newId);
  }, []);

  // Listen for cold-start and single-instance external bastion launch requests
  useEffect(() => {
    let disposed = false;
    invoke<ExternalLaunchRequest[]>('bastion_take_pending_launches')
      .then((list) => {
        if (disposed) return;
        for (const req of list || []) {
          handleExternalBastionLaunch(req);
        }
      })
      .catch(ignoreNonFatal('App'));

    return () => {
      disposed = true;
    };
  }, [handleExternalBastionLaunch]);

  useTauriEvent<ExternalLaunchRequest>(
    'bastion-external-launch',
    (payload) => {
      if (payload) {
        handleExternalBastionLaunch(payload);
      }
    },
    { scope: 'App' }
  );

  // Automatically scroll the top session tab bar so newly opened or focused tabs stay visible
  useEffect(() => {
    if (!activeSessionId) return;
    const rafId = window.requestAnimationFrame(() => {
      const container = tabBarScrollRef.current;
      if (!container) return;
      const tabEl = container.querySelector(
        `[data-tab-id="${CSS.escape(activeSessionId)}"]`
      ) as HTMLElement | null;
      tabEl?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activeSessionId, activeSessions.length]);

  // List of session IDs currently visible in split viewport
  const visibleSessionIds = useMemo(() => {
    if (splitLayout === 'single') {
      return [activeSessionId];
    }
    return splitPaneIds.filter((id) => activeSessions.some((s) => s.id === id));
  }, [splitLayout, activeSessionId, splitPaneIds, activeSessions]);

  const visiblePaneSnapshots = useMemo<PaneContextSnapshot[]>(() => {
    const snapshots: PaneContextSnapshot[] = [];
    for (const id of visibleSessionIds) {
      const s = activeSessions.find((item) => item.id === id);
      if (s) {
        snapshots.push({
          sessionId: s.id,
          sessionName: s.name,
          sessionType: s.type,
          host: s.host,
          recentText: '',
        });
      }
    }
    return snapshots;
  }, [visibleSessionIds, activeSessions]);

  // Split screen triggered from terminal context menu (supports 2-pane, independent 3-pane, and 4-pane splits)
  const handleDirectionalSplit = (fromSessionId: string, direction: 'right' | 'down' | 'left' | 'up') => {
    const localCount = activeSessions.filter((s) => s.type === 'local').length + 1;
    const newId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const newLocal: Session = {
      id: newId,
      name: `Local Terminal #${localCount}`,
      type: 'local',
      groupId: 'default',
      active: true,
      connectionStatus: 'connected',
    };
    setActiveSessions((prev) => [...prev, newLocal]);

    if (splitLayout === 'single') {
      if (direction === 'right') {
        setSplitLayout('split-h');
        setSplitPaneIds([fromSessionId, newId]);
      } else if (direction === 'left') {
        setSplitLayout('split-h');
        setSplitPaneIds([newId, fromSessionId]);
      } else if (direction === 'down') {
        setSplitLayout('split-v');
        setSplitPaneIds([fromSessionId, newId]);
      } else {
        setSplitLayout('split-v');
        setSplitPaneIds([newId, fromSessionId]);
      }
    } else if (splitLayout === 'split-h') {
      const leftId = splitPaneIds[0] || fromSessionId;
      const rightId = splitPaneIds[1] || fromSessionId;
      if (direction === 'down' || direction === 'up') {
        if (fromSessionId === rightId) {
          setSplitLayout('split-3-l');
          setSplitPaneIds(
            direction === 'down' ? [leftId, rightId, newId] : [leftId, newId, rightId]
          );
        } else {
          setSplitLayout('split-3-r');
          setSplitPaneIds(
            direction === 'down' ? [leftId, rightId, newId] : [newId, rightId, leftId]
          );
        }
      } else {
        setSplitLayout('grid-4');
        setSplitPaneIds([leftId, rightId, newId, fromSessionId].slice(0, 4));
      }
    } else if (splitLayout === 'split-v') {
      const topId = splitPaneIds[0] || fromSessionId;
      const bottomId = splitPaneIds[1] || fromSessionId;
      if (direction === 'right' || direction === 'left') {
        if (fromSessionId === bottomId) {
          setSplitLayout('split-3-t');
          setSplitPaneIds(
            direction === 'right' ? [topId, bottomId, newId] : [topId, newId, bottomId]
          );
        } else {
          setSplitLayout('split-3-b');
          setSplitPaneIds(
            direction === 'right' ? [topId, newId, bottomId] : [newId, topId, bottomId]
          );
        }
      } else {
        setSplitLayout('grid-4');
        setSplitPaneIds([topId, bottomId, newId, fromSessionId].slice(0, 4));
      }
    } else {
      setSplitLayout('grid-4');
      setSplitPaneIds((prev) => {
        const base = prev.filter((id) => id !== newId);
        return [...base.slice(0, 3), newId];
      });
    }

    setActiveSessionId(newId);
    setIsUnifiedCommandOpen(true);
  };

  const handleCloseSplitPane = (sessionId: string) => {
    const remaining = visibleSessionIds.filter((id) => id !== sessionId);
    if (remaining.length <= 1) {
      const keep = remaining[0] || sessionId;
      setSplitLayout('single');
      setActiveSessionId(keep);
      setSplitPaneIds([keep]);
    } else if (remaining.length === 2) {
      setSplitLayout('split-h');
      setSplitPaneIds(remaining);
      if (activeSessionId === sessionId) setActiveSessionId(remaining[0]);
    } else {
      setSplitLayout('split-3-l');
      setSplitPaneIds(remaining.slice(0, 3));
      if (activeSessionId === sessionId) setActiveSessionId(remaining[0]);
    }
  };

  // Independent per-pane pointer drag resizer across split-h, split-v, split-3-*, and grid-4
  const handleSplitResizePointerDown = (
    handle: SplitResizeHandleKind,
    e: React.PointerEvent<HTMLDivElement>
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const container = splitContainerRef.current;
    if (!container) return;

    const targetEl = e.currentTarget;
    try {
      targetEl.setPointerCapture(e.pointerId);
    } catch (nonFatalErr) { reportNonFatalError('App', nonFatalErr); }

    const isColHandle =
      handle === 'mainCol' || handle === 'topCol' || handle === 'bottomCol';
    document.body.style.cursor =
      handle === 'center' ? 'move' : isColHandle ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';

    // When switching independent quadrant axis in grid-4, align the orthogonal seam smoothly once at drag start
    let effectiveAxis = gridPrimaryAxis;
    let curTopCol = topColRatio;
    let curBottomCol = bottomColRatio;
    let curLeftRow = leftRowRatio;
    let curRightRow = rightRowRatio;
    let curMainCol = splitColRatio;
    let curMainRow = splitRowRatio;

    if (splitLayout === 'grid-4') {
      if ((handle === 'topCol' || handle === 'bottomCol') && effectiveAxis === 'col') {
        const sharedY = handle === 'topCol' ? curLeftRow : curRightRow;
        curLeftRow = sharedY;
        curRightRow = sharedY;
        effectiveAxis = 'row';
        setLeftRowRatio(sharedY);
        setRightRowRatio(sharedY);
        setGridPrimaryAxis('row');
      } else if ((handle === 'leftRow' || handle === 'rightRow') && effectiveAxis === 'row') {
        const sharedX = handle === 'leftRow' ? curTopCol : curBottomCol;
        curTopCol = sharedX;
        curBottomCol = sharedX;
        effectiveAxis = 'col';
        setTopColRatio(sharedX);
        setBottomColRatio(sharedX);
        setGridPrimaryAxis('col');
      }
    }

    let rafId: number | null = null;
    const triggerTerminalRefit = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        window.dispatchEvent(new Event('resize'));
      });
    };

    const clampPct = (v: number) => Math.min(85, Math.max(15, Math.round(v * 10) / 10));

    const onMove = (ev: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const pctX = clampPct(((ev.clientX - rect.left) / rect.width) * 100);
      const pctY = clampPct(((ev.clientY - rect.top) / rect.height) * 100);

      switch (handle) {
        case 'mainCol':
          curMainCol = pctX;
          setSplitColRatio(pctX);
          break;
        case 'mainRow':
          curMainRow = pctY;
          setSplitRowRatio(pctY);
          break;
        case 'topCol':
          curTopCol = pctX;
          setTopColRatio(pctX);
          break;
        case 'bottomCol':
          curBottomCol = pctX;
          setBottomColRatio(pctX);
          break;
        case 'leftRow':
          curLeftRow = pctY;
          setLeftRowRatio(pctY);
          break;
        case 'rightRow':
          curRightRow = pctY;
          setRightRowRatio(pctY);
          break;
        case 'center':
          curTopCol = pctX;
          curBottomCol = pctX;
          curLeftRow = pctY;
          curRightRow = pctY;
          setTopColRatio(pctX);
          setBottomColRatio(pctX);
          setLeftRowRatio(pctY);
          setRightRowRatio(pctY);
          break;
      }
      triggerTerminalRefit();
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      try {
        targetEl.releasePointerCapture(e.pointerId);
      } catch (nonFatalErr) { reportNonFatalError('App', nonFatalErr); }
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      try {
        localStorage.setItem('atermio_split_col_ratio', String(curMainCol));
        localStorage.setItem('atermio_split_row_ratio', String(curMainRow));
        localStorage.setItem('atermio_split_top_col', String(curTopCol));
        localStorage.setItem('atermio_split_bottom_col', String(curBottomCol));
        localStorage.setItem('atermio_split_left_row', String(curLeftRow));
        localStorage.setItem('atermio_split_right_row', String(curRightRow));
        localStorage.setItem('atermio_split_grid_axis', effectiveAxis);
      } catch (nonFatalErr) { reportNonFatalError('App', nonFatalErr); }
      window.dispatchEvent(new Event('resize'));
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleResetSplitRatio = (handle: SplitResizeHandleKind) => {
    try {
      switch (handle) {
        case 'mainCol':
          setSplitColRatio(50);
          localStorage.setItem('atermio_split_col_ratio', '50');
          break;
        case 'mainRow':
          setSplitRowRatio(50);
          localStorage.setItem('atermio_split_row_ratio', '50');
          break;
        case 'topCol':
          setTopColRatio(50);
          localStorage.setItem('atermio_split_top_col', '50');
          break;
        case 'bottomCol':
          setBottomColRatio(50);
          localStorage.setItem('atermio_split_bottom_col', '50');
          break;
        case 'leftRow':
          setLeftRowRatio(50);
          localStorage.setItem('atermio_split_left_row', '50');
          break;
        case 'rightRow':
          setRightRowRatio(50);
          localStorage.setItem('atermio_split_right_row', '50');
          break;
        case 'center':
          setTopColRatio(50);
          setBottomColRatio(50);
          setLeftRowRatio(50);
          setRightRowRatio(50);
          localStorage.setItem('atermio_split_top_col', '50');
          localStorage.setItem('atermio_split_bottom_col', '50');
          localStorage.setItem('atermio_split_left_row', '50');
          localStorage.setItem('atermio_split_right_row', '50');
          break;
      }
    } catch (nonFatalErr) { reportNonFatalError('App', nonFatalErr); }
    setTimeout(() => window.dispatchEvent(new Event('resize')), 20);
  };

  // Computes exact percentage bounding box for each visible split pane without unmounting DOM nodes
  const computeSplitPaneRect = (
    paneIdx: number
  ): { x: number; y: number; w: number; h: number } | null => {
    if (paneIdx < 0) return null;
    switch (splitLayout) {
      case 'split-h':
        return paneIdx === 0
          ? { x: 0, y: 0, w: splitColRatio, h: 100 }
          : { x: splitColRatio, y: 0, w: 100 - splitColRatio, h: 100 };
      case 'split-v':
        return paneIdx === 0
          ? { x: 0, y: 0, w: 100, h: splitRowRatio }
          : { x: 0, y: splitRowRatio, w: 100, h: 100 - splitRowRatio };
      case 'split-3-l':
        if (paneIdx === 0) return { x: 0, y: 0, w: splitColRatio, h: 100 };
        if (paneIdx === 1)
          return { x: splitColRatio, y: 0, w: 100 - splitColRatio, h: rightRowRatio };
        return {
          x: splitColRatio,
          y: rightRowRatio,
          w: 100 - splitColRatio,
          h: 100 - rightRowRatio,
        };
      case 'split-3-r':
        if (paneIdx === 0) return { x: 0, y: 0, w: splitColRatio, h: leftRowRatio };
        if (paneIdx === 1) return { x: splitColRatio, y: 0, w: 100 - splitColRatio, h: 100 };
        return { x: 0, y: leftRowRatio, w: splitColRatio, h: 100 - leftRowRatio };
      case 'split-3-t':
        if (paneIdx === 0) return { x: 0, y: 0, w: 100, h: splitRowRatio };
        if (paneIdx === 1)
          return { x: 0, y: splitRowRatio, w: bottomColRatio, h: 100 - splitRowRatio };
        return {
          x: bottomColRatio,
          y: splitRowRatio,
          w: 100 - bottomColRatio,
          h: 100 - splitRowRatio,
        };
      case 'split-3-b':
        if (paneIdx === 0) return { x: 0, y: 0, w: topColRatio, h: splitRowRatio };
        if (paneIdx === 1)
          return { x: topColRatio, y: 0, w: 100 - topColRatio, h: splitRowRatio };
        return { x: 0, y: splitRowRatio, w: 100, h: 100 - splitRowRatio };
      case 'grid-4':
        if (gridPrimaryAxis === 'row') {
          if (paneIdx === 0) return { x: 0, y: 0, w: topColRatio, h: leftRowRatio };
          if (paneIdx === 1)
            return { x: topColRatio, y: 0, w: 100 - topColRatio, h: leftRowRatio };
          if (paneIdx === 2)
            return { x: 0, y: leftRowRatio, w: bottomColRatio, h: 100 - leftRowRatio };
          return {
            x: bottomColRatio,
            y: leftRowRatio,
            w: 100 - bottomColRatio,
            h: 100 - leftRowRatio,
          };
        } else {
          if (paneIdx === 0) return { x: 0, y: 0, w: topColRatio, h: leftRowRatio };
          if (paneIdx === 1)
            return { x: topColRatio, y: 0, w: 100 - topColRatio, h: rightRowRatio };
          if (paneIdx === 2)
            return { x: 0, y: leftRowRatio, w: topColRatio, h: 100 - leftRowRatio };
          return {
            x: topColRatio,
            y: rightRowRatio,
            w: 100 - topColRatio,
            h: 100 - rightRowRatio,
          };
        }
      default:
        return { x: 0, y: 0, w: 100, h: 100 };
    }
  };

  // Quick-open or focus Built-in X11 (X Server) Display Workbench tab
  const handleOpenX11Workbench = () => {
    const existing = activeSessions.find((s) => s.type === 'x11');
    if (existing) {
      handleFocusOrAssignSession(existing.id);
      return;
    }
    const newId = `x11-${Date.now()}`;
    const x11Session: Session = {
      id: newId,
      name: t('x11_tab_title'),
      type: 'x11',
      groupId: 'default',
      x11Mode: 'embedded',
      active: true,
      connectionStatus: 'connecting',
      connectNonce: Date.now(),
    };
    setActiveSessions((prev) => [...prev, x11Session]);
    handleFocusOrAssignSession(newId);
  };

  // Auto-open the built-in X11 Display tab when the first remote X11 window is mapped
  const prevX11MappedCountRef = useRef<number>(0);
  const openX11Ref = useRef(handleOpenX11Workbench);
  openX11Ref.current = handleOpenX11Workbench;
  useTauriEvent<{ windows?: { mapped?: boolean }[] }>(
    'x11-frame',
    (payload) => {
      const mappedCount = (payload?.windows || []).filter((w) => w.mapped).length;
      const prevCount = prevX11MappedCountRef.current;
      prevX11MappedCountRef.current = mappedCount;
      if (prevCount === 0 && mappedCount > 0) {
        openX11Ref.current();
      }
    },
    { scope: 'App' }
  );

  // Suppress native browser/WebView2 right-click menu ("Back / Reload / Save as / Print / Inspect")
  // across the desktop app while keeping native editing context menu inside standard inputs & textareas.
  useEffect(() => {
    const handleGlobalContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          target.isContentEditable ||
          Boolean(target.closest('[contenteditable="true"]'))
        ) {
          return;
        }
      }
      e.preventDefault();
    };
    window.addEventListener('contextmenu', handleGlobalContextMenu);
    return () => window.removeEventListener('contextmenu', handleGlobalContextMenu);
  }, []);



  function loadAiConfigFromStorage(): AiConfig {
    try {
      const saved = localStorage.getItem('atermio_ai_config');
      if (saved) {
        const parsed = JSON.parse(saved);
        return {
          ...parsed,
          apiKey: typeof parsed.apiKey === 'string' ? decryptSecret(parsed.apiKey) : '',
          autoReviewResult: parsed.autoReviewResult ?? true,
          agentMode: parsed.agentMode ?? true,
          maxAgentSteps: parsed.maxAgentSteps || 8,
        };
      }
    } catch (nonFatalErr) {
      reportNonFatalError('App', nonFatalErr);
    }
    return {
      enabled: true,
      apiKey: '',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-6.3-astra',
      autoReviewResult: true,
      agentMode: true,
      maxAgentSteps: 8,
    };
  };

  const [aiConfig, setAiConfig] = useState<AiConfig>(() => loadAiConfigFromStorage());

  const handleSaveAiConfig = (newConfig: AiConfig) => {
    const resolvedPid = resolveProviderId(newConfig);
    const enriched: AiConfig = { ...newConfig, providerId: resolvedPid };
    setAiConfig(enriched);
    try {
      let persistedApiKey = enriched.apiKey ? encryptSecret(enriched.apiKey) : '';
      if (!enriched.apiKey && !isVaultHydrated()) {
        const existingRaw = localStorage.getItem('atermio_ai_config');
        if (existingRaw) {
          const existingParsed = JSON.parse(existingRaw);
          if (typeof existingParsed?.apiKey === 'string' && existingParsed.apiKey.startsWith(ENC_V2_PREFIX)) {
            persistedApiKey = existingParsed.apiKey;
          }
        }
      }
      localStorage.setItem(
        'atermio_ai_config',
        JSON.stringify({ ...enriched, apiKey: persistedApiKey })
      );
    } catch (nonFatalErr) {
      reportNonFatalError('App', nonFatalErr);
    }
    upsertProviderProfile({
      providerId: resolvedPid,
      apiKey: enriched.apiKey,
      baseUrl: enriched.baseUrl,
      model: enriched.model,
    });
  };

  // Open saved session as active tab (supports multi-open / multiple simultaneous connections)
  const handleOpenSavedSession = (saved: SavedSession) => {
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

  // Force open session in new tab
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

  // Switch session in specified split pane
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
        savedId: saved.id,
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

    // Switch to open session (swap positions if already in another pane)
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

  // Open all sessions in specified group
  const handleOpenAllGroupSessions = (groupId: string) => {
    const groupSess = savedSessions.filter((s) => s.groupId === groupId);
    groupSess.forEach((s) => handleOpenSavedSession(s));
  };

  // Duplicate / clone session
  const handleDuplicateSession = (saved: SavedSession) => {
    const { id: _id, savedAt: _savedAt, ...rest } = saved;
    addSavedSession({
      ...rest,
      name: `${saved.name} ${t('session_copy_suffix')}`,
    });
    setSavedSessions(getSavedSessions());
  };

  // Close active tab
  const handleCloseActiveSession = (id: string) => {
    if (fullscreenTabSessionId === id) {
      setFullscreenTabSessionId(null);
      invoke('set_window_fullscreen', { fullscreen: false }).catch(ignoreNonFatal('App'));
      unlockBrowserKeyboardShortcuts();
    }
    // Prune closed pane snapshot cache to avoid unbounded memory growth
    delete paneTextMapRef.current[id];

    // Terminate background monitor child process and any embedded native RDP HWND for this session
    invoke('stop_session_monitor', { sessionId: id }).catch((err) => {
      console.warn('Failed to stop monitor child process:', err);
    });
    invoke('disconnect_embedded_rdp', { sessionId: id }).catch(ignoreNonFatal('App'));

    // Requirement: when the active session ends while FTP/SFTP is open, automatically fall back to Session Management
    if (isFileManagerOpen && (activeSessionId === id || activeSessions.length <= 1)) {
      fallbackFileManagerToSessionTree();
    }

    if (activeSessions.length <= 1) {
      // Reset to default local terminal if last session exited
      const defaultLocal: Session = {
        id: `local-${Date.now()}`,
        name: getDefaultLocalSessionName(),
        type: 'local',
        groupId: 'default',
        active: true,
        connectionStatus: 'connected',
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

  // Close other tabs except active
  const handleCloseOtherSessions = (keepId: string) => {
    if (isFileManagerOpen && activeSessionId !== keepId) {
      fallbackFileManagerToSessionTree();
    }
    activeSessions.forEach((s) => {
      if (s.id !== keepId) {
        delete paneTextMapRef.current[s.id];
        invoke('stop_session_monitor', { sessionId: s.id }).catch(ignoreNonFatal('App'));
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

  // Close all tabs to the right
  const handleCloseTabsToRight = (targetId: string) => {
    const targetIdx = activeSessions.findIndex((s) => s.id === targetId);
    if (targetIdx === -1 || targetIdx === activeSessions.length - 1) return;
    const kept = activeSessions.slice(0, targetIdx + 1);
    const toRemove = activeSessions.slice(targetIdx + 1);
    if (isFileManagerOpen && toRemove.some((s) => s.id === activeSessionId)) {
      fallbackFileManagerToSessionTree();
    }
    toRemove.forEach((s) => {
      invoke('stop_session_monitor', { sessionId: s.id }).catch(ignoreNonFatal('App'));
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

  // Clone tab session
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

  // Open session in right split pane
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
          name: `Local Terminal #${localCount}`,
          type: 'local',
          groupId: 'default',
          active: true,
          connectionStatus: 'connected',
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

  // Open session in bottom split pane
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
          name: `Local Terminal #${localCount}`,
          type: 'local',
          groupId: 'default',
          active: true,
          connectionStatus: 'connected',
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

  // Save tab rename
  const handleSaveTabRename = (sessionId: string, newName: string) => {
    const trimmed = newName.trim();
    if (trimmed) {
      setActiveSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, name: trimmed } : s))
      );
    }
    setEditingTabId(null);
  };

  // Toggle tab width mode
  const handleChangeTabWidthMode = (mode: TabWidthMode) => {
    setTabWidthMode(mode);
    try {
      localStorage.setItem('atermio_tab_width_mode', mode);
    } catch (nonFatalErr) { reportNonFatalError('App', nonFatalErr); }
  };

  // Localized session display name calculation
  const getSessionDisplayName = (name: string, type: Session['type']) =>
    formatLocalizedSessionName(name, type, t);

  // Pointer-based Tab Drag and Drop with real-time horizontal mouse-following and smooth slot animation
  const handleTabPointerDown = (e: React.PointerEvent<HTMLDivElement>, sessionId: string) => {
    // Left click only
    if (e.button !== 0) return;
    if (editingTabId === sessionId) return;
    if ((e.target as HTMLElement).closest('button, input')) return;

    const capturedEl = e.currentTarget;
    try {
      capturedEl.setPointerCapture(e.pointerId);
    } catch (nonFatalErr) { reportNonFatalError('App', nonFatalErr); }

    const startX = e.clientX;
    const startY = e.clientY;

    const tabBar = document.querySelector('[data-tab-bar="true"]') as HTMLElement | null;
    if (!tabBar) return;

    const tabEls = Array.from(tabBar.querySelectorAll<HTMLElement>('[data-tab-id]'));
    if (tabEls.length <= 1) return;

    const initialIndex = tabEls.findIndex((el) => el.getAttribute('data-tab-id') === sessionId);
    if (initialIndex === -1) return;

    const draggedEl = tabEls[initialIndex];
    const initialRect = draggedEl.getBoundingClientRect();
    const tabRects = tabEls.map((el) => el.getBoundingClientRect());
    const slotCenters = tabRects.map((r) => r.left + r.width / 2);
    const initialCenter = initialRect.left + initialRect.width / 2;
    const tabGap = 4; // gap-1 in flex container

    let isDragging = false;
    let currentTargetIndex = initialIndex;

    dragInfoRef.current = {
      startX,
      startY,
      sessionId,
      isDragging: false,
    };

    const handlePointerMove = (moveEvt: PointerEvent) => {
      const deltaX = moveEvt.clientX - startX;
      const deltaY = moveEvt.clientY - startY;

      if (!isDragging) {
        if (Math.hypot(deltaX, deltaY) > 4) {
          isDragging = true;
          if (dragInfoRef.current) {
            dragInfoRef.current.isDragging = true;
          }
          setDraggedTabId(sessionId);
          document.body.style.cursor = 'grabbing';
          document.body.style.userSelect = 'none';
        } else {
          return;
        }
      }

      // 1. Actively dragged tab horizontally follows the mouse pointer in real time
      draggedEl.style.transform = `translate3d(${deltaX}px, 0, 0)`;
      draggedEl.style.transition = 'none';
      draggedEl.style.zIndex = '50';

      // 2. Real-time visual center crossing detection for slot positioning
      const currentCenter = initialCenter + deltaX;
      let newTargetIndex = initialIndex;

      if (currentCenter > initialCenter) {
        // Dragging right: tab advances to index i when crossing tab i's center point
        for (let i = initialIndex + 1; i < tabEls.length; i++) {
          if (currentCenter > slotCenters[i]) {
            newTargetIndex = i;
          }
        }
      } else if (currentCenter < initialCenter) {
        // Dragging left: tab retreats to index i when crossing tab i's center point
        for (let i = initialIndex - 1; i >= 0; i--) {
          if (currentCenter < slotCenters[i]) {
            newTargetIndex = i;
          }
        }
      }

      // 3. Shift neighbor tabs smoothly to vacate or fill target slot
      if (newTargetIndex !== currentTargetIndex) {
        currentTargetIndex = newTargetIndex;
      }

      const shiftDistance = initialRect.width + tabGap;
      for (let k = 0; k < tabEls.length; k++) {
        if (k === initialIndex) continue;
        const otherEl = tabEls[k];
        let shift = 0;
        if (currentTargetIndex > initialIndex) {
          if (k > initialIndex && k <= currentTargetIndex) {
            shift = -shiftDistance;
          }
        } else if (currentTargetIndex < initialIndex) {
          if (k >= currentTargetIndex && k < initialIndex) {
            shift = shiftDistance;
          }
        }
        otherEl.style.transition = 'transform 180ms cubic-bezier(0.2, 0, 0, 1)';
        otherEl.style.transform = shift === 0 ? '' : `translate3d(${shift}px, 0, 0)`;
      }
    };

    const handlePointerUp = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);

      try {
        capturedEl.releasePointerCapture(e.pointerId);
      } catch (nonFatalErr) { reportNonFatalError('App', nonFatalErr); }

      document.body.style.cursor = '';
      document.body.style.userSelect = '';

      if (!isDragging) {
        if (dragInfoRef.current) {
          dragInfoRef.current.isDragging = false;
        }
        return;
      }

      // Immediately clear all inline transforms with zero post-release animation
      tabEls.forEach((el) => {
        el.style.transform = '';
        el.style.transition = 'none';
        el.style.zIndex = '';
      });

      // Commit state reorder immediately
      if (currentTargetIndex !== initialIndex) {
        setActiveSessions((prev) => {
          const fromIndex = prev.findIndex((s) => s.id === sessionId);
          if (fromIndex === -1 || fromIndex === currentTargetIndex) return prev;
          const next = [...prev];
          const [moved] = next.splice(fromIndex, 1);
          next.splice(currentTargetIndex, 0, moved);
          return next;
        });
      }

      setDraggedTabId(null);
      if (dragInfoRef.current) {
        dragInfoRef.current.isDragging = false;
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
  };

  // Handle new or edited session submit
  const handleSaveSessionModal = (sessionData: Omit<SavedSession, 'id' | 'savedAt'>, openImmediately: boolean = false) => {
    if (editingSession) {
      // Edit existing session
      const updated: SavedSession = {
        ...sessionData,
        id: editingSession.id,
        savedAt: Date.now(),
      };
      updateSavedSession(updated);
      setSavedSessions(getSavedSessions());

      // Check if active tab already open (strictly by `savedId` when present, otherwise require user+host+name)
      const matchesEdited = (s: Session) => {
        if (s.savedId) return s.savedId === editingSession.id;
        if (s.id === editingSession.id) return true;
        return Boolean(
          s.host &&
          s.host === editingSession.host &&
          (s.user || '') === (editingSession.user || '') &&
          (s.name === editingSession.name || s.name === sessionData.name)
        );
      };
      const hasActive = activeSessions.some(matchesEdited);

      if (hasActive) {
        let focusedId: string | null = null;
        setActiveSessions((prev) =>
          prev.map((s) => {
            const isMatch = matchesEdited(s);
            if (isMatch) {
              if (!focusedId) focusedId = s.id;
              return {
                ...s,
                ...sessionData,
                id: s.id,
                savedId: editingSession.id,
                connectionStatus: sessionData.type === 'local' ? 'connected' : 'connecting',
                connectNonce: Date.now(),
              };
            }
            return s;
          })
        );
        if (openImmediately && focusedId) {
          setActiveSessionId(focusedId);
        }
      } else if (openImmediately) {
        // Open and connect immediately if user clicked Save & Connect
        handleOpenSavedSession(updated);
      }
    } else {
      // Create persistent session
      const createdSaved = addSavedSession(sessionData);
      setSavedSessions(getSavedSessions());

      if (openImmediately) {
        handleOpenSavedSession(createdSaved);
      }
    }
    setEditingSession(null);
  };

  // Update session connection status: return same array reference if unchanged to avoid re-renders
  const handleUpdateSessionStatus = useCallback(
    (sessionId: string, status: Session['connectionStatus']) => {
      if (
        isFileManagerOpenRef.current &&
        sessionId === activeSessionIdRef.current &&
        (status === 'disconnected' || status === 'error')
      ) {
        fallbackFileManagerToSessionTree();
      }
      setActiveSessions((prev) => {
        const target = prev.find((s) => s.id === sessionId);
        if (!target || target.connectionStatus === status) {
          return prev;
        }
        return prev.map((s) => (s.id === sessionId ? { ...s, connectionStatus: status } : s));
      });
    },
    [fallbackFileManagerToSessionTree]
  );

  // Synchronize in-memory credentials (username/password) across tabs without losing login state
  const handleUpdateSessionCredentials = useCallback((sessionId: string, user?: string, pass?: string) => {
    setActiveSessions((prev) =>
      prev.map((s) => {
        if (s.id !== sessionId) return s;
        return {
          ...s,
          user: user !== undefined ? user : s.user,
          password: pass !== undefined ? pass : s.password,
        };
      })
    );
  }, []);

  // Jump-Host session launcher: opens a dedicated tab with jumpHost pre-configured
  const handleOpenJumpSession = useCallback(
    (target: { host: string; port?: number; user?: string; jumpHost?: string; name?: string }) => {
      const newActiveSession: Session = {
        id: `ssh-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        name: target.name || `${target.user ? `${target.user}@` : ''}${target.host}`,
        type: 'ssh',
        host: target.host,
        port: target.port || 22,
        user: target.user || 'root',
        jumpHost: target.jumpHost,
        groupId: 'default',
        active: true,
      };
      setActiveSessions((prev) => [...prev, newActiveSession]);
      setActiveSessionId(newActiveSession.id);
    },
    []
  );

  // Group operations (supports multi-level hierarchical tree)
  const handleAddGroup = (name: string, parentId?: string | null) => {
    addGroup(name, parentId);
    setGroups(getSavedGroups());
  };

  const handleRenameGroup = (id: string, newName: string) => {
    renameGroup(id, newName);
    setGroups(getSavedGroups());
  };

  const handleUpdateGroupColor = (id: string, color?: string) => {
    updateGroupColor(id, color);
    setGroups(getSavedGroups());
  };

  const handleMoveGroup = (groupId: string, targetParentId: string | null) => {
    if (moveGroup(groupId, targetParentId)) {
      setGroups(getSavedGroups());
    }
  };

  const handleTrackAndFocusTab = (sessionId: string) => {
    handleFocusOrAssignSession(sessionId);
    setTabListPopover(null);
    setTabListFilter('');
    setTrackedTabId(sessionId);
    if (tabTrackTimerRef.current !== null) {
      window.clearTimeout(tabTrackTimerRef.current);
    }
    tabTrackTimerRef.current = window.setTimeout(() => {
      setTrackedTabId(null);
      tabTrackTimerRef.current = null;
    }, 1100);
    requestAnimationFrame(() => {
      const container = tabBarScrollRef.current;
      const tabEl = container?.querySelector(`[data-tab-id="${CSS.escape(sessionId)}"]`) as HTMLElement | null;
      tabEl?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    });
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

  const handleBatchDeleteSavedSessions = (ids: string[]) => {
    batchDeleteSavedSessions(ids);
    setSavedSessions(getSavedSessions());
  };

  const handleMoveSessionToGroup = (sessionId: string, targetGroupId: string) => {
    setSavedSessions((prev) => {
      const updated = prev.map((s) => (s.id === sessionId ? { ...s, groupId: targetGroupId } : s));
      saveAllSessions(updated);
      return updated;
    });
  };

  const handleBatchMoveSessionsToGroup = (ids: string[], targetGroupId: string) => {
    batchMoveSessionsToGroup(ids, targetGroupId);
    setSavedSessions(getSavedSessions());
  };

  const getSessionIcon = (type: Session['type']) => {
    if (theme.isLight) {
      switch (type) {
        case 'local':
          return <TermIcon className="w-3.5 h-3.5 text-emerald-600" />;
        case 'ssh':
          return <Server className="w-3.5 h-3.5 text-blue-600" />;
        case 'telnet':
          return <Network className="w-3.5 h-3.5 text-amber-600" />;
        case 'serial':
          return <Cpu className="w-3.5 h-3.5 text-rose-600" />;
        case 'rdp':
          return <Monitor className="w-3.5 h-3.5 text-cyan-700" />;
        case 'vnc':
          return <Monitor className="w-3.5 h-3.5 text-sky-600" />;
        case 'spice':
          return <Layers className="w-3.5 h-3.5 text-teal-600" />;
        case 'x11':
          return <AppWindow className="w-3.5 h-3.5 text-orange-600" />;
      }
    }
    if (theme.id === 'dark') {
      switch (type) {
        case 'local':
          return <TermIcon className="w-3.5 h-3.5 text-emerald-400" />;
        case 'ssh':
          return <Server className="w-3.5 h-3.5 text-blue-400" />;
        case 'telnet':
          return <Network className="w-3.5 h-3.5 text-amber-400" />;
        case 'serial':
          return <Cpu className="w-3.5 h-3.5 text-rose-400" />;
        case 'rdp':
          return <Monitor className="w-3.5 h-3.5 text-cyan-400" />;
        case 'vnc':
          return <Monitor className="w-3.5 h-3.5 text-sky-400" />;
        case 'spice':
          return <Layers className="w-3.5 h-3.5 text-teal-400" />;
        case 'x11':
          return <AppWindow className="w-3.5 h-3.5 text-orange-400" />;
      }
    }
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
      case 'vnc':
        return <Monitor className="w-3.5 h-3.5 text-sky-400" />;
      case 'spice':
        return <Layers className="w-3.5 h-3.5 text-purple-400" />;
      case 'x11':
        return <AppWindow className="w-3.5 h-3.5 text-sky-400" />;
    }
  };

  const isTabFullscreen = Boolean(
    fullscreenTabSessionId && activeSessions.some((s) => s.id === fullscreenTabSessionId)
  );

  const handleToggleTabFullscreen = useCallback(
    (targetSessionId?: string) => {
      const sid = targetSessionId || activeSessionId;
      if (!sid) return;
      setFullscreenTabSessionId((prev) => {
        const entering = prev !== sid;
        if (entering) {
          setActiveSessionId(sid);
          setOpenMenu(null);
          setIsSplitDropdownOpen(false);
          setTabListPopover(null);
          setTabContextMenu(null);
          invoke('set_window_fullscreen', { fullscreen: true }).catch(ignoreNonFatal('App'));
          const targetSess = activeSessions.find((s) => s.id === sid);
          if (
            targetSess &&
            (targetSess.type === 'vnc' || targetSess.type === 'spice' || targetSess.type === 'x11')
          ) {
            lockBrowserKeyboardShortcuts();
          }
          return sid;
        }
        invoke('set_window_fullscreen', { fullscreen: false }).catch(ignoreNonFatal('App'));
        unlockBrowserKeyboardShortcuts();
        return null;
      });
    },
    [activeSessionId, activeSessions]
  );

  useEffect(() => {
    if (fullscreenTabSessionId && !activeSessions.some((s) => s.id === fullscreenTabSessionId)) {
      setFullscreenTabSessionId(null);
      invoke('set_window_fullscreen', { fullscreen: false }).catch(ignoreNonFatal('App'));
      unlockBrowserKeyboardShortcuts();
    }
  }, [fullscreenTabSessionId, activeSessions]);

  return (
    <div
      className="flex flex-col h-screen w-screen font-sans overflow-hidden"
      style={{
        backgroundColor: theme.ui.appBg,
        color: theme.ui.textColor,
      }}
    >
      {/* Dedicated Classic Menu Bar */}
      <div
        data-rdp-obscure={openMenu || isSplitDropdownOpen ? 'true' : undefined}
        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
        className={`relative h-8 border-b flex items-center justify-between pl-1.5 pr-3 select-none flex-shrink-0 ${
          openMenu || isSplitDropdownOpen ? 'z-50' : 'z-40'
        } ${isTabFullscreen ? 'hidden' : ''}`}
        style={{
          backgroundColor: theme.ui.topbarBg,
          borderColor: theme.ui.borderColor,
          color: theme.ui.textColor,
        }}
      >
        <div className="flex items-center gap-1 shrink-0 whitespace-nowrap" ref={menuContainerRef}>
          {/* 1. Session (S) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === 'session' ? null : 'session')}
              className={`px-2 py-1 rounded text-xs whitespace-nowrap border transition-colors cursor-pointer ${
                openMenu === 'session'
                  ? industrial
                    ? theme.isLight
                      ? 'bg-slate-200/90 border-transparent text-slate-900 font-medium'
                      : 'bg-zinc-800 border-transparent text-zinc-100 font-medium'
                    : 'bg-indigo-500/14 border-indigo-400/35 text-indigo-100 font-medium'
                  : 'border-transparent text-slate-300 hover:text-white hover:bg-slate-800/80'
              }`}
            >
              <span>{t('menu_session')}</span>
            </button>

            {openMenu === 'session' && (
              <div
                data-industrial-menu="true"
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute left-0 top-full mt-1 w-64 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in-50 zoom-in-95 border backdrop-blur-md"
                style={{
                  backgroundColor: theme.ui.cardBg,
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
                    setIsImportOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-sky-400" />
                  <span>{t('menu_import_sessions')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsCloudSyncOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Cloud className="w-3.5 h-3.5 text-indigo-400" />
                  <span>{t('menu_cloud_sync')}</span>
                </button>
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
                    setSessionLogsInitialView('logs');
                    setSessionLogsState({ isOpen: true, session: currentSess });
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5 text-cyan-400" />
                  <span>{t('menu_session_logs')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const currentSess = activeSessions.find((s) => s.id === activeSessionId) || activeSessions[0] || null;
                    setSessionLogsInitialView('recordings');
                    setSessionLogsState({ isOpen: true, session: currentSess });
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Video className="w-3.5 h-3.5 text-rose-400" />
                  <span>{t('rec_tab_recordings')}</span>
                </button>
                <div className="h-px bg-slate-800/80 my-1" />
                <button
                  type="button"
                  onClick={() => {
                    setIsBastionOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Shield className="w-3.5 h-3.5 text-amber-400" />
                  <span>{t('bastion_title')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsTotpVaultOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <KeyRound className="w-3.5 h-3.5 text-sky-400" />
                  <span>{t('totp_vault_title')}</span>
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

          {/* 2. View (V) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === 'view' ? null : 'view')}
              className={`px-2.5 py-1 rounded text-xs border transition-colors cursor-pointer ${
                openMenu === 'view'
                  ? industrial
                    ? theme.isLight
                      ? 'bg-slate-200/90 border-transparent text-slate-900 font-medium'
                      : 'bg-zinc-800 border-transparent text-zinc-100 font-medium'
                    : 'bg-indigo-500/14 border-indigo-400/35 text-indigo-100 font-medium'
                  : 'border-transparent text-slate-300 hover:text-white hover:bg-slate-800/80'
              }`}
            >
              <span>{t('menu_view')}</span>
            </button>

            {openMenu === 'view' && (
              <div
                data-industrial-menu="true"
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute left-0 top-full mt-1 w-64 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in-50 zoom-in-95 border backdrop-blur-md"
                style={{
                  backgroundColor: theme.ui.cardBg,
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
                            ? 'bg-indigo-500/14 border-indigo-400/40 text-indigo-100 font-medium'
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
                    handleToggleTabFullscreen(activeSessionId);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    {isTabFullscreen ? (
                      <Minimize className="w-3.5 h-3.5 text-sky-400" />
                    ) : (
                      <Maximize className="w-3.5 h-3.5 text-sky-400" />
                    )}
                    <span>{isTabFullscreen ? t('tab_exit_fullscreen') : t('tab_fullscreen')}</span>
                  </div>
                  {isTabFullscreen && <Check className="w-3.5 h-3.5 text-sky-400" />}
                </button>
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
                <button
                  type="button"
                  onClick={() => {
                    setIsToolboxOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    <Wrench className="w-3.5 h-3.5 text-cyan-400" />
                    <span>{t('toolbox_title')}</span>
                  </div>
                  {toolboxActiveCount > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-emerald-500/20 text-emerald-300 font-mono text-[10px]">
                      {toolboxActiveCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsHubOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Store className="w-3.5 h-3.5 text-indigo-400" />
                  <span>{t('hub_btn')}</span>
                </button>
                <div className="h-px bg-slate-800/80 my-1.5" />
                <div className="px-3 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                  {t('menu_theme_select')}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setTheme('system');
                    setOpenMenu(null);
                  }}
                  className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                    themePreference === 'system'
                      ? 'bg-indigo-500/12 text-indigo-100 font-medium'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate">
                    <Monitor className="w-3 h-3 text-indigo-400 flex-shrink-0" />
                    <span className="truncate">{t('settings_follow_system')}</span>
                  </div>
                  {themePreference === 'system' && <Check className="w-3 h-3 text-indigo-400 flex-shrink-0" />}
                </button>
                {allThemes.map((thm) => {
                  const isCurrent = themePreference === thm.id;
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
                          ? 'bg-indigo-500/12 text-indigo-100 font-medium'
                          : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                      }`}
                    >
                      <div className="flex items-center gap-2 truncate">
                        <span
                          className="w-2.5 h-2.5 rounded-full border border-slate-400/60 flex-shrink-0"
                          style={{ backgroundColor: thm.terminal.background }}
                        />
                        <span className="truncate">{lang === 'zh-CN' ? thm.name : thm.enName}</span>
                      </div>
                      {isCurrent && <Check className="w-3 h-3 text-indigo-400 flex-shrink-0" />}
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
                    setLanguage('system');
                    setOpenMenu(null);
                  }}
                  className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                    langPreference === 'system'
                      ? 'bg-indigo-500/12 text-indigo-100 font-medium'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate">
                    <Monitor className="w-3 h-3 text-sky-400 flex-shrink-0" />
                    <span className="truncate">{t('settings_follow_system')}</span>
                  </div>
                  {langPreference === 'system' && <Check className="w-3 h-3 text-indigo-400 flex-shrink-0" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLanguage('zh-CN');
                    setOpenMenu(null);
                  }}
                  className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                    langPreference === 'zh-CN'
                      ? 'bg-indigo-500/12 text-indigo-100 font-medium'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Globe className="w-3.5 h-3.5 text-sky-400" />
                    <span>简体中文</span>
                  </div>
                  {langPreference === 'zh-CN' && <Check className="w-3 h-3 text-indigo-400 flex-shrink-0" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLanguage('en-US');
                    setOpenMenu(null);
                  }}
                  className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-xs transition-colors cursor-pointer ${
                    langPreference === 'en-US'
                      ? 'bg-indigo-500/12 text-indigo-100 font-medium'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Globe className="w-3.5 h-3.5 text-sky-400" />
                    <span>English</span>
                  </div>
                  {langPreference === 'en-US' && <Check className="w-3 h-3 text-indigo-400 flex-shrink-0" />}
                </button>
              </div>
            )}
          </div>

          {/* 3. Settings (O) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === 'settings' ? null : 'settings')}
              className={`px-2.5 py-1 rounded text-xs border transition-colors cursor-pointer ${
                openMenu === 'settings'
                  ? industrial
                    ? theme.isLight
                      ? 'bg-slate-200/90 border-transparent text-slate-900 font-medium'
                      : 'bg-zinc-800 border-transparent text-zinc-100 font-medium'
                    : 'bg-indigo-500/14 border-indigo-400/35 text-indigo-100 font-medium'
                  : 'border-transparent text-slate-300 hover:text-white hover:bg-slate-800/80'
              }`}
            >
              <span>{t('menu_settings_menu')}</span>
            </button>

            {openMenu === 'settings' && (
              <div
                data-industrial-menu="true"
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute left-0 top-full mt-1 w-60 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in-50 zoom-in-95 border backdrop-blur-md"
                style={{
                  backgroundColor: theme.ui.cardBg,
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
                <div className="h-px bg-slate-800/80 my-1" />
                <button
                  type="button"
                  onClick={() => {
                    setIsHubOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Store className="w-3.5 h-3.5 text-indigo-400" />
                  <span>{t('hub_btn')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsBastionOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Shield className="w-3.5 h-3.5 text-amber-400" />
                  <span>{t('bastion_title')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsTotpVaultOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <KeyRound className="w-3.5 h-3.5 text-sky-400" />
                  <span>{t('totp_vault_title')}</span>
                </button>
              </div>
            )}
          </div>

          {/* 4. Help (H) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === 'help' ? null : 'help')}
              className={`px-2.5 py-1 rounded text-xs border transition-colors cursor-pointer ${
                openMenu === 'help'
                  ? industrial
                    ? theme.isLight
                      ? 'bg-slate-200/90 border-transparent text-slate-900 font-medium'
                      : 'bg-zinc-800 border-transparent text-zinc-100 font-medium'
                    : 'bg-indigo-500/14 border-indigo-400/35 text-indigo-100 font-medium'
                  : 'border-transparent text-slate-300 hover:text-white hover:bg-slate-800/80'
              }`}
            >
              <span>{t('menu_help')}</span>
            </button>

            {openMenu === 'help' && (
              <div
                data-industrial-menu="true"
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute left-0 top-full mt-1 w-56 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in-50 zoom-in-95 border backdrop-blur-md"
                style={{
                  backgroundColor: theme.ui.cardBg,
                  borderColor: theme.ui.borderColor,
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    dismissUpdateToast();
                    setIsUpdateOpen(true);
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-xs text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                  <span className="flex-1 truncate">{t('menu_check_update')}</span>
                  {availableUpdate && (
                    <span
                      className={`px-1.5 py-0 rounded-full text-[10px] font-mono font-medium shrink-0 ${
                        theme.isLight
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                          : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
                      }`}
                    >
                      v{availableUpdate.latestVersion}
                    </span>
                  )}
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

          {/* Subtle top-bar new version pill — visible across all sessions without blocking terminals */}
          {availableUpdate && (
            <button
              type="button"
              data-testid="update-available-pill"
              onClick={() => {
                dismissUpdateToast();
                setIsUpdateOpen(true);
              }}
              title={t('update_pill_tip').replace('{version}', availableUpdate.latestVersion)}
              className={`ml-1.5 h-5 inline-flex items-center gap-1 px-2 rounded-full text-[10.5px] font-medium leading-none border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                theme.isLight
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-emerald-100'
                  : 'bg-emerald-500/12 text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/20 hover:text-emerald-200'
              }`}
            >
              <ArrowUpCircle className="w-3 h-3 shrink-0" />
              <span className="font-mono">v{availableUpdate.latestVersion}</span>
            </button>
          )}
        </div>

        {/* Right: X11 Server, Snippets, Toolbox | Split dropdown, Broadcast | AI Copilot + Collapse toggle */}
        <div className="flex items-center gap-1.5">
          {!topbarActionsCollapsed && (
            <>
              {/* X11 (X Server) Display Workbench quick-launch button */}
          <button
            type="button"
            onClick={handleOpenX11Workbench}
            className={`h-6 flex items-center gap-1.5 px-2.5 rounded text-[11px] leading-none whitespace-nowrap shrink-0 border transition-all cursor-pointer ${
              activeSessions.some((s) => s.type === 'x11' && s.id === activeSessionId)
                ? industrial
                  ? theme.isLight
                    ? 'bg-[#e8f1fb] text-[#0969da] border-[#9ec5f8] font-medium'
                    : 'bg-blue-500/15 text-blue-300 border-blue-500/45 font-medium'
                  : 'bg-sky-600/25 text-sky-200 border-sky-500/55 font-medium shadow-xs'
                : industrial
                ? theme.isLight
                  ? 'bg-white text-slate-700 border-[#d0d7de] hover:bg-[#f3f4f6] hover:text-slate-900'
                  : 'bg-[#1e1e22] text-zinc-300 border-[#2e2e34] hover:bg-[#27272c] hover:text-zinc-100'
                : 'bg-[#0b0f19] text-sky-300 border-slate-700/80 hover:border-sky-500/50 hover:bg-sky-500/10 hover:text-white shadow-xs'
            }`}
            title={t('x11_topbar_tip')}
          >
            <AppWindow
              className={`w-3 h-3 shrink-0 ${
                industrial ? 'text-current opacity-80' : 'text-sky-400'
              }`}
            />
            <span className="font-medium">{t('x11_topbar_btn')}</span>
          </button>

          {/* Unified Ops Snippets split button + Pinned quick-bar toggle */}
          <div
            className={`h-6 inline-flex items-stretch rounded border overflow-hidden transition-all shrink-0 ${
              industrial
                ? theme.isLight
                  ? 'bg-white border-[#d0d7de]'
                  : 'bg-[#1e1e22] border-[#2e2e34]'
                : 'bg-indigo-950/40 border-indigo-700/50 shadow-xs'
            }`}
          >
            <button
              type="button"
              onClick={() => setIsSnippetsOpen(true)}
              className={`flex items-center gap-1.5 px-2.5 text-[11px] leading-none transition-colors cursor-pointer ${
                industrial
                  ? theme.isLight
                    ? 'text-slate-700 hover:bg-[#f3f4f6] hover:text-slate-900'
                    : 'text-zinc-300 hover:bg-[#27272c] hover:text-zinc-100'
                  : 'text-indigo-300 hover:bg-indigo-900/60 hover:text-white'
              }`}
              title={t('snippets')}
            >
              <FileCode
                className={`w-3 h-3 shrink-0 ${
                  industrial ? 'text-current opacity-80' : 'text-indigo-400'
                }`}
              />
              <span className="font-medium whitespace-nowrap">{t('snippets')}</span>
            </button>
            {pinnedSnippets.length > 0 && (
              <button
                type="button"
                onClick={() => setPinnedBarCollapsed(!pinnedBarCollapsed)}
                className={`flex items-center gap-1 px-1.5 text-[11px] leading-none border-l transition-colors cursor-pointer ${
                  industrial
                    ? theme.isLight
                      ? !pinnedBarCollapsed
                        ? 'border-[#d0d7de] bg-[#eef2f6] text-slate-800 hover:bg-[#e2e8f0]'
                        : 'border-[#d0d7de] text-slate-500 hover:bg-[#f3f4f6] hover:text-slate-800'
                      : !pinnedBarCollapsed
                      ? 'border-[#2e2e34] bg-[#2a2a30] text-zinc-200 hover:bg-[#323239]'
                      : 'border-[#2e2e34] text-zinc-500 hover:bg-[#27272c] hover:text-zinc-300'
                    : !pinnedBarCollapsed
                    ? 'border-indigo-700/50 bg-indigo-500/20 text-indigo-200 hover:bg-indigo-500/30'
                    : 'border-indigo-700/50 text-indigo-400/60 hover:bg-indigo-900/60 hover:text-indigo-200'
                }`}
                title={t('pinned_bar_toggle_tip').replace('{count}', String(pinnedSnippets.length))}
              >
                <Pin className="w-2.5 h-2.5 shrink-0" />
                <span className="font-mono text-[10px] leading-none">{pinnedSnippets.length}</span>
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setIsToolboxOpen(true)}
            className={`h-6 flex items-center gap-1.5 px-2 rounded text-[11px] leading-none whitespace-nowrap shrink-0 border transition-all cursor-pointer ${
              isToolboxOpen || toolboxActiveCount > 0
                ? industrial
                  ? theme.isLight
                    ? 'bg-[#e8f1fb] text-[#0969da] border-[#9ec5f8] font-medium'
                    : 'bg-blue-500/15 text-blue-300 border-blue-500/45 font-medium'
                  : 'bg-emerald-600/20 text-emerald-300 border-emerald-500/50 font-medium shadow-xs'
                : industrial
                ? theme.isLight
                  ? 'bg-white text-slate-700 border-[#d0d7de] hover:bg-[#f3f4f6] hover:text-slate-900'
                  : 'bg-[#1e1e22] text-zinc-300 border-[#2e2e34] hover:bg-[#27272c] hover:text-zinc-100'
                : 'bg-[#0b0f19] text-cyan-300 border-cyan-500/35 hover:bg-cyan-500/15'
            }`}
            title={t('toolbox_btn_tip')}
          >
            <Wrench className={`w-3 h-3 shrink-0 ${industrial ? 'opacity-80' : ''}`} />
            <span>{t('toolbox_btn')}</span>
            {toolboxActiveCount > 0 && (
              <span
                className={`inline-flex items-center gap-1 px-1 rounded-full font-mono text-[10px] ${
                  industrial
                    ? theme.isLight
                      ? 'bg-emerald-100 text-emerald-700'
                      : 'bg-emerald-500/20 text-emerald-400'
                    : 'bg-emerald-500/25 text-emerald-300'
                }`}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                {toolboxActiveCount}
              </span>
            )}
          </button>

          <span
            className={`w-px h-3.5 mx-0.5 shrink-0 ${
              theme.isLight ? 'bg-slate-200' : 'bg-slate-800'
            }`}
          />

          {/* Split layout dropdown */}
          <div className="relative" ref={splitDropdownRef}>
            <button
              type="button"
              onClick={() => setIsSplitDropdownOpen((prev) => !prev)}
              className={`h-6 flex items-center gap-1.5 px-2.5 rounded text-[11px] leading-none whitespace-nowrap shrink-0 border transition-all cursor-pointer ${
                splitLayout !== 'single'
                  ? industrial
                    ? theme.isLight
                      ? 'bg-[#e8f1fb] text-[#0969da] border-[#9ec5f8] font-medium'
                      : 'bg-blue-500/15 text-blue-300 border-blue-500/45 font-medium'
                    : 'bg-indigo-500/14 text-indigo-200 border-indigo-400/35 hover:bg-indigo-500/20 shadow-xs'
                  : industrial
                  ? theme.isLight
                    ? 'bg-white text-slate-700 border-[#d0d7de] hover:bg-[#f3f4f6] hover:text-slate-900'
                    : 'bg-[#1e1e22] text-zinc-300 border-[#2e2e34] hover:bg-[#27272c] hover:text-zinc-100'
                  : 'bg-[#0b0f19] text-slate-300 border-slate-800 hover:text-white hover:bg-slate-800/70'
              }`}
              title={t('split_screen')}
            >
              {splitLayout === 'single' && <Square className="w-3 h-3 text-slate-400" />}
              {splitLayout === 'split-h' && <Columns className={`w-3 h-3 ${industrial ? 'text-current' : 'text-indigo-400'}`} />}
              {splitLayout === 'split-v' && <Rows className={`w-3 h-3 ${industrial ? 'text-current' : 'text-indigo-400'}`} />}
              {(splitLayout === 'grid-4' || splitLayout.startsWith('split-3-')) && (
                <LayoutGrid className={`w-3 h-3 ${industrial ? 'text-current' : 'text-indigo-400'}`} />
              )}
              <span className="font-medium">
                {splitLayout === 'single' && t('single_screen')}
                {splitLayout === 'split-h' && t('split_h')}
                {splitLayout === 'split-v' && t('split_v')}
                {splitLayout.startsWith('split-3-') && `${t('split_screen')} (3)`}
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
                data-industrial-menu="true"
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="absolute right-0 top-full mt-1.5 w-36 bg-[#0f1523] border border-slate-700/80 rounded-lg shadow-2xl py-1 z-50 animate-in fade-in-50 zoom-in-95 backdrop-blur-md"
                style={{
                  backgroundColor: theme.ui.cardBg,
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
            className={`h-6 flex items-center gap-1.5 px-2 rounded text-[11px] leading-none whitespace-nowrap shrink-0 border transition-all cursor-pointer ${
              isUnifiedCommandOpen
                ? industrial
                  ? theme.isLight
                    ? 'bg-[#0969da] text-white border-[#0969da] font-medium'
                    : 'bg-[#2563eb] text-white border-[#3b82f6] font-medium'
                  : 'bg-indigo-600 text-white border-indigo-500 font-medium shadow-xs'
                : industrial
                ? theme.isLight
                  ? 'bg-white text-slate-700 border-[#d0d7de] hover:bg-[#f3f4f6] hover:text-slate-900'
                  : 'bg-[#1e1e22] text-zinc-300 border-[#2e2e34] hover:bg-[#27272c] hover:text-zinc-100'
                : 'bg-[#0b0f19] text-indigo-300 border-indigo-500/40 hover:bg-indigo-500/15'
            }`}
            title={t('unified_bar')}
          >
            <Layers className={`w-3 h-3 shrink-0 ${industrial ? 'opacity-80' : ''}`} />
            <span>{t('unified_bar')}</span>
          </button>

          <span
            className={`w-px h-3.5 mx-0.5 shrink-0 ${
              theme.isLight ? 'bg-slate-200' : 'bg-slate-800'
            }`}
          />

          <button
            type="button"
            onClick={() => setIsCopilotOpen((prev) => !prev)}
            className={`h-6 flex items-center gap-1.5 px-2.5 rounded text-[11px] leading-none whitespace-nowrap shrink-0 border transition-all cursor-pointer ${
              isCopilotOpen
                ? industrial
                  ? theme.isLight
                    ? 'bg-[#0969da] text-white border-[#0969da] font-medium'
                    : 'bg-[#2563eb] text-white border-[#3b82f6] font-medium'
                  : 'bg-gradient-to-r from-indigo-600 to-sky-600 text-white border-indigo-400 font-medium shadow-xs'
                : industrial
                ? theme.isLight
                  ? 'bg-white text-slate-700 border-[#d0d7de] hover:bg-[#f3f4f6] hover:text-slate-900'
                  : 'bg-[#1e1e22] text-zinc-300 border-[#2e2e34] hover:bg-[#27272c] hover:text-zinc-100'
                : 'bg-[#0b0f19] text-sky-300 border-sky-500/40 hover:bg-sky-500/15'
            }`}
            title={t('copilot_toggle_tip')}
          >
            <Bot className={`w-3.5 h-3.5 shrink-0 ${industrial ? 'opacity-85' : ''}`} />
            <span>{t('copilot_toggle_btn')}</span>
          </button>
            </>
          )}

          {/* Rightmost collapse/expand toggle for topbar action buttons */}
          <button
            type="button"
            data-testid="topbar-actions-collapse-toggle"
            onClick={toggleTopbarActionsCollapsed}
            aria-label={topbarActionsCollapsed ? t('topbar_actions_expand_tip') : t('topbar_actions_collapse_tip')}
            aria-expanded={!topbarActionsCollapsed}
            title={topbarActionsCollapsed ? t('topbar_actions_expand_tip') : t('topbar_actions_collapse_tip')}
            className={`relative h-6 w-6 flex items-center justify-center rounded border shrink-0 transition-all cursor-pointer ${
              industrial
                ? theme.isLight
                  ? 'bg-white text-slate-600 border-[#d0d7de] hover:bg-[#f3f4f6] hover:text-slate-900'
                  : 'bg-[#1e1e22] text-zinc-400 border-[#2e2e34] hover:bg-[#27272c] hover:text-zinc-100'
                : 'bg-[#0b0f19] text-slate-400 border-slate-800 hover:border-indigo-500/50 hover:text-slate-100 hover:bg-slate-800/70'
            }`}
          >
            {topbarActionsCollapsed ? (
              <ChevronsLeft className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <ChevronsRight className="w-3.5 h-3.5 shrink-0" />
            )}
            {topbarActionsCollapsed && (toolboxActiveCount > 0 || isCopilotOpen || splitLayout !== 'single' || isUnifiedCommandOpen) && (
              <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-indigo-400" />
            )}
          </button>
        </div>
      </div>

      {/* Main workspace: Left sidebar + Right workspace */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left sidebar: multi-group session tree */}
        <div className={isTabFullscreen ? 'hidden' : 'flex h-full shrink-0'}>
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
          onMoveSessionToGroup={handleMoveSessionToGroup}
          onAddGroup={handleAddGroup}
          onRenameGroup={handleRenameGroup}
          onUpdateGroupColor={handleUpdateGroupColor}
          onMoveGroup={handleMoveGroup}
          onDeleteGroup={handleDeleteGroup}
          onToggleGroupCollapse={handleToggleGroupCollapse}
          onOpenSettings={() => setIsSettingsOpen(true)}
          onOpenImport={() => setIsImportOpen(true)}
          onOpenCloudSync={() => setIsCloudSyncOpen(true)}
          onOpenFullscreenManager={() => setIsSessionManagerFullscreen(true)}
          onViewSessionLogs={(sess) => setSessionLogsState({ isOpen: true, session: sess })}
          isAiEnabled={aiConfig.enabled}
          isFileManagerOpen={isFileManagerOpen}
          onToggleFileManager={() => {
            setIsFileManagerFullscreen(false);
            setIsFileManagerOpen((prev) => !prev);
          }}
          showLocalFiles={showLocalFiles}
          onToggleShowLocalFiles={() => {
            setIsFileManagerFullscreen(false);
            setShowLocalFiles((prev) => !prev);
          }}
          onCloseFileManager={() => {
            setIsFileManagerFullscreen(false);
            setIsFileManagerOpen(false);
          }}
          isFileManagerFullscreen={isFileManagerFullscreen}
          onToggleFileManagerFullscreen={() => setIsFileManagerFullscreen((prev) => !prev)}
          terminalCwd={terminalCwd}
        />
        </div>

        {/* Right main workspace */}
        <div className="flex-1 flex flex-col h-full overflow-hidden">
          {/* Top tab bar: pinned far-left all-sessions switcher + scrollable open session tabs */}
          <div
            data-tab-bar="true"
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
            className={`h-9 border-b flex items-center select-none flex-shrink-0 ${
              isTabFullscreen ? 'hidden' : ''
            }`}
            style={{
              backgroundColor: theme.ui.sidebarBg,
              borderColor: theme.ui.borderColor,
            }}
          >
            {/* Far-left pinned expand button to view & locate any open session tab */}
            <div
              className="flex items-center px-1.5 h-full border-r flex-shrink-0"
              style={{ borderColor: theme.ui.borderColor }}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setTabListFilter('');
                  setTabListPopover((prev) =>
                    prev ? null : { x: rect.left, y: rect.bottom + 4 }
                  );
                }}
                className={`flex items-center gap-1 px-1.5 py-1 rounded-md text-xs transition-colors cursor-pointer ${
                  tabListPopover
                    ? 'bg-indigo-500/14 text-indigo-200 border border-indigo-400/35'
                    : theme.isLight
                    ? 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/80 border border-transparent'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/80 border border-transparent'
                }`}
                title={`${t('tab_list_open_sessions')} (${activeSessions.length})`}
              >
                <List className="w-3.5 h-3.5" />
                <span className="text-[10px] font-mono font-semibold leading-none">
                  {activeSessions.length}
                </span>
                <ChevronDown className={`w-3 h-3 transition-transform ${tabListPopover ? 'rotate-180' : ''}`} />
              </button>
            </div>

            <div
              ref={tabBarScrollRef}
              onWheel={(e) => {
                const el = tabBarScrollRef.current;
                if (e.deltaY !== 0 && el && el.scrollWidth > el.clientWidth) {
                  el.scrollLeft += e.deltaY;
                }
              }}
              className="flex-1 min-w-0 h-full flex items-center px-2 gap-1 overflow-x-auto"
            >
            {activeSessions.map((session) => {
              const isActive = session.id === activeSessionId;
              const isTracked = trackedTabId === session.id;
              const isInSplit = splitLayout !== 'single' && visibleSessionIds.includes(session.id);
              const isEditing = editingTabId === session.id;

              // Dynamic tab width styling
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
                  data-tab-id={session.id}
                  onPointerDown={(e) => handleTabPointerDown(e, session.id)}
                  onClick={() => {
                    if (dragInfoRef.current?.isDragging) return;
                    handleFocusOrAssignSession(session.id);
                  }}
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
                  className={`group relative flex items-center justify-between gap-1.5 px-2.5 py-1 rounded-md text-xs cursor-pointer select-none border ${widthClass} ${
                    draggedTabId === session.id
                      ? 'z-50 shadow-2xl border-indigo-400 bg-indigo-600/40 text-white cursor-grabbing transition-none'
                      : isTracked
                      ? 'ring-2 ring-sky-400/90 shadow-md shadow-sky-500/20 font-medium transition-all duration-150'
                      : isActive
                      ? 'shadow-sm font-medium transition-colors duration-150'
                      : isInSplit
                      ? 'border-slate-700/70 transition-colors duration-150'
                      : 'border-transparent hover:bg-slate-800/40 hover:text-slate-200 transition-colors duration-150'
                  }`}
                  style={
                    isActive
                      ? industrial
                        ? {
                            backgroundColor: theme.terminal.background,
                            borderColor: theme.isLight ? '#c8d1da' : '#3a3a42',
                            boxShadow: `inset 0 -2px 0 0 ${theme.ui.accentColor}`,
                            color: theme.terminal.foreground,
                          }
                        : {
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
                  title={`${getSessionDisplayName(session.name, session.type)} (${t('shortcuts')}: ${t('tab_drag_tooltip_hint')})`}
                >
                  <div className="flex items-center gap-1.5 truncate flex-1 min-w-0">
                    <span
                      className={`w-2 h-2 rounded-full flex-shrink-0 transition-all duration-300 ${
                        session.type === 'local'
                          ? industrial
                            ? 'bg-emerald-500'
                            : 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]'
                          : session.connectionStatus === 'connected'
                          ? industrial
                            ? 'bg-emerald-500'
                            : 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]'
                          : session.connectionStatus === 'connecting'
                          ? 'bg-amber-400 animate-pulse'
                          : session.connectionStatus === 'error'
                          ? 'bg-rose-500'
                          : 'bg-slate-500'
                      }`}
                      title={
                        session.type === 'local'
                          ? t('session_status_local_ready')
                          : session.connectionStatus === 'connected'
                          ? t('session_status_connected')
                          : session.connectionStatus === 'connecting'
                          ? t('session_status_connecting')
                          : session.connectionStatus === 'error'
                          ? t('session_status_error')
                          : t('session_status_disconnected')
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

            {/* + Local and + Remote session tab action buttons */}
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
                <Plus className={`w-3.5 h-3.5 ${industrial ? 'text-current opacity-75' : 'text-emerald-400'}`} />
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
                <Plus className={`w-3.5 h-3.5 ${industrial ? 'text-current opacity-75' : 'text-cyan-400'}`} />
                <span className="font-medium">{t('btn_add_remote')}</span>
              </button>
            </div>
            </div>
          </div>

          {/* Open Sessions Overview Popover (Portaled to document.body at POPOVER layer) */}
          {tabListPopover &&
            createPortal(
              <>
                <div
                  className={`fixed inset-0 ${Z_LAYER.MODAL}`}
                  onClick={() => {
                    setTabListPopover(null);
                    setTabListFilter('');
                  }}
                />
                <div
                  className={`fixed ${Z_LAYER.POPOVER} w-[320px] max-w-[90vw] bg-[#0c1220]/96 backdrop-blur-md border border-slate-700/80 rounded-xl shadow-2xl overflow-hidden text-xs text-slate-200 select-none animate-in fade-in zoom-in-95 duration-100`}
                  style={{
                    left: Math.max(8, Math.min(tabListPopover.x, window.innerWidth - 332)),
                    top: Math.max(8, Math.min(tabListPopover.y, window.innerHeight - 360)),
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="px-3 py-2 border-b border-slate-800/80 flex items-center justify-between">
                    <div className="flex items-center gap-1.5 font-semibold text-slate-200">
                      <List className="w-3.5 h-3.5 text-indigo-400" />
                      <span>{t('active_sessions')}</span>
                      <span className="text-[10px] font-mono text-slate-400 font-normal">
                        ({activeSessions.length} {t('tab_list_count_suffix')})
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setTabListPopover(null);
                        setTabListFilter('');
                      }}
                      className="p-0.5 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {activeSessions.length > 5 && (
                    <div className="px-2.5 py-1.5 border-b border-slate-800/80 bg-slate-950/40">
                      <div className="relative flex items-center">
                        <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2 pointer-events-none" />
                        <input
                          type="text"
                          value={tabListFilter}
                          onChange={(e) => setTabListFilter(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              setTabListPopover(null);
                              setTabListFilter('');
                            }
                          }}
                          autoFocus
                          placeholder={t('tab_list_filter_placeholder')}
                          className="w-full pl-7 pr-2 py-1 bg-slate-900 border border-slate-700/70 focus:border-indigo-500 rounded-md text-xs text-slate-200 placeholder-slate-500 outline-none font-mono"
                        />
                      </div>
                    </div>
                  )}

                  <div className="max-h-[340px] overflow-y-auto p-1.5 space-y-0.5 custom-scrollbar">
                    {activeSessions
                      .filter((s) => {
                        const q = tabListFilter.trim().toLowerCase();
                        if (!q) return true;
                        const label = getSessionDisplayName(s.name, s.type).toLowerCase();
                        const target = `${s.user || ''}@${s.host || ''}:${s.port || ''}`.toLowerCase();
                        return label.includes(q) || target.includes(q) || s.type.toLowerCase().includes(q);
                      })
                      .map((sess) => {
                        const isCur = sess.id === activeSessionId;
                        const isSplitPane = splitLayout !== 'single' && visibleSessionIds.includes(sess.id);
                        const subtitle =
                          sess.type === 'local'
                            ? t('local_console')
                            : sess.type === 'serial'
                            ? `${sess.serialPort || 'COM1'}:${sess.baudRate || 9600}`
                            : `${sess.user ? `${sess.user}@` : ''}${sess.host || '127.0.0.1'}:${sess.port || 22}`;
                        return (
                          <div
                            key={sess.id}
                            onClick={() => handleTrackAndFocusTab(sess.id)}
                            className={`group relative flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer transition-colors ${
                              isCur
                                ? industrial
                                  ? theme.isLight
                                    ? 'bg-[#eaf2fb] border border-[#b6d4f5] text-[#1f2328] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:bg-[#0969da] before:rounded-r'
                                    : 'bg-[#26262c] border border-[#3a3a44] text-[#fafafa] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:bg-[#3b82f6] before:rounded-r'
                                  : 'bg-indigo-500/12 border border-indigo-400/32 text-white'
                                : 'border border-transparent hover:bg-slate-800/80 text-slate-300'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              <span
                                className={`w-2 h-2 rounded-full flex-shrink-0 ${
                                  sess.type === 'local' || sess.connectionStatus === 'connected'
                                    ? 'bg-emerald-400'
                                    : sess.connectionStatus === 'connecting'
                                    ? 'bg-amber-400 animate-pulse'
                                    : sess.connectionStatus === 'error'
                                    ? 'bg-rose-500'
                                    : 'bg-slate-500'
                                }`}
                              />
                              <span className="flex-shrink-0">{getSessionIcon(sess.type)}</span>
                              <div className="min-w-0 flex-1 flex flex-col">
                                <span className="truncate font-medium text-xs leading-tight">
                                  {getSessionDisplayName(sess.name, sess.type)}
                                </span>
                                <span className="truncate text-[10px] font-mono text-slate-400 leading-tight mt-0.5">
                                  {subtitle}
                                </span>
                              </div>
                            </div>
                            <div className="flex items-center gap-1 flex-shrink-0">
                              {isSplitPane && (
                                <span className="text-[10px] px-1 py-0.2 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 font-mono">
                                  #{visibleSessionIds.indexOf(sess.id) + 1}
                                </span>
                              )}
                              {isCur && (
                                <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                                  {t('tab_list_active_badge')}
                                </span>
                              )}
                              {activeSessions.length > 1 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleCloseActiveSession(sess.id);
                                  }}
                                  className="opacity-0 group-hover:opacity-100 p-1 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 transition-all cursor-pointer"
                                  title={t('tab_menu_close')}
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>
              </>,
              document.body
            )}

          {/* Unified command broadcast bar */}
          <UnifiedCommandBar
            isOpen={isUnifiedCommandOpen && !isTabFullscreen}
            onClose={() => setIsUnifiedCommandOpen(false)}
            activeSessions={activeSessions}
            visibleSessionIds={visibleSessionIds}
            activeSessionId={activeSessionId}
          />

          {/* Terminal viewport: all active sessions remain mounted in DOM with independent per-pane resizers */}
          <div
            ref={splitContainerRef}
            className={`flex-1 relative overflow-hidden ${
              isTabFullscreen || splitLayout === 'single' ? '' : 'bg-slate-950'
            }`}
          >
            {activeSessions.map((sess) => {
              const effectiveSingle = isTabFullscreen || splitLayout === 'single';
              const paneIndex = isTabFullscreen
                ? sess.id === fullscreenTabSessionId
                  ? 0
                  : -1
                : splitLayout === 'single'
                ? sess.id === activeSessionId
                  ? 0
                  : -1
                : visibleSessionIds.indexOf(sess.id);
              const isVisible = paneIndex >= 0;
              const isFocused = isTabFullscreen
                ? sess.id === fullscreenTabSessionId
                : sess.id === activeSessionId;
              const rect =
                isVisible && !effectiveSingle ? computeSplitPaneRect(paneIndex) : null;

              const panePositionStyle: React.CSSProperties | undefined = rect
                ? {
                    position: 'absolute',
                    left: `calc(${rect.x}% + 3px)`,
                    top: `calc(${rect.y}% + 3px)`,
                    width: `calc(${rect.w}% - 6px)`,
                    height: `calc(${rect.h}% - 6px)`,
                  }
                : undefined;

              return (
                <div
                  key={sess.id}
                  style={panePositionStyle}
                  onMouseDown={() => {
                    if (activeSessionId !== sess.id) {
                      setActiveSessionId(sess.id);
                    }
                  }}
                  className={
                    !isVisible
                      ? 'hidden'
                      : effectiveSingle
                      ? 'w-full h-full flex flex-col overflow-hidden'
                      : `min-w-0 min-h-0 flex flex-col overflow-hidden rounded-md border transition-colors ${
                          isFocused
                            ? 'border-indigo-400/65 shadow-[0_0_0_1px_rgba(96,165,250,0.24)]'
                            : 'border-slate-800/90'
                        }`
                  }
                >
                  {/* Fast switch control bar atop each split pane */}
                  {!effectiveSingle && isVisible && (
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
                      <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
                        <span
                          className={`px-1.5 py-0.2 rounded text-[10px] font-mono font-semibold whitespace-nowrap shrink-0 ${
                            isFocused ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-400'
                          }`}
                          title={`${t('split_screen')} #${paneIndex + 1}`}
                        >
                          #{paneIndex + 1}
                        </span>
                        <span className="shrink-0">{getSessionIcon(sess.type)}</span>
                        <select
                          value={sess.id}
                          onChange={(e) => handleSwitchPaneSession(paneIndex, e.target.value)}
                          className="bg-[#090d16] border border-slate-700/80 rounded px-1.5 py-0.5 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-500 min-w-0 flex-1 max-w-[200px] truncate cursor-pointer"
                          title={t('pane_switch_tip')}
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
                                  + {t('connect_prefix')}: {getSessionDisplayName(saved.name, saved.type)} ({saved.host || saved.type})
                                </option>
                              ))}
                            </optgroup>
                          )}
                          <optgroup label={t('new_session')}>
                            <option value="__NEW_LOCAL__">+ {t('new_local_terminal')}</option>
                          </optgroup>
                        </select>
                      </div>

                      <div className="flex items-center gap-1 shrink-0 ml-1">
                        <button
                          type="button"
                          onClick={() => handleCreateLocalSession(paneIndex)}
                          className="p-1 rounded bg-slate-800/80 hover:bg-slate-700 text-emerald-400 transition-colors cursor-pointer"
                          title={t('pane_new_local_tip')}
                          aria-label={t('pane_new_local_tip')}
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveSessionId(sess.id);
                            setSplitLayout('single');
                          }}
                          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                          title={t('terminal_restore_single')}
                        >
                          <Maximize2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
                    <ErrorBoundary scope="pane" scopeLabel={sess.name}>
                    <TerminalView
                      session={sess}
                      aiConfig={aiConfig}
                      isActive={isFocused}
                      isSplitMode={!effectiveSingle}
                      isTabFullscreen={isTabFullscreen && fullscreenTabSessionId === sess.id}
                      onToggleTabFullscreen={() => handleToggleTabFullscreen(sess.id)}
                      onSplitScreen={(dir) => handleDirectionalSplit(sess.id, dir)}
                      onCloseSplit={() => handleCloseSplitPane(sess.id)}
                      onCloseSession={() => handleCloseActiveSession(sess.id)}
                      onOpenSettings={() => setIsSettingsOpen(true)}
                      onUpdateSessionStatus={(status) => handleUpdateSessionStatus(sess.id, status)}
                      onUpdateSessionCredentials={(user, pass) => handleUpdateSessionCredentials(sess.id, user, pass)}
                      onOpenJumpSession={handleOpenJumpSession}
                      isFileManagerOpen={isFileManagerOpen}
                      showLocalFiles={showLocalFiles}
                      onToggleShowLocalFiles={() => {
                        setIsFileManagerFullscreen(false);
                        setShowLocalFiles((prev) => !prev);
                      }}
                      onCloseFileManager={() => {
                        setIsFileManagerFullscreen(false);
                        setIsFileManagerOpen(false);
                      }}
                      isFileManagerFullscreen={isFileManagerFullscreen}
                      onToggleFileManagerFullscreen={() => setIsFileManagerFullscreen((prev) => !prev)}
                      onAutoOpenFileManager={() => {
                        setIsFileManagerOpen(true);
                        setShowLocalFiles(false);
                        setIsFileManagerFullscreen(false);
                      }}
                      onCwdChange={setTerminalCwd}
                      onOpenCopilot={() => setIsCopilotOpen(true)}
                    />
                    </ErrorBoundary>
                  </div>
                </div>
              );
            })}

            {/* Independent Per-Pane Split Resizer Handles */}
            {!isTabFullscreen &&
              (splitLayout === 'split-h' ||
                splitLayout === 'split-3-l' ||
                splitLayout === 'split-3-r') && (
              <div
                style={{
                  position: 'absolute',
                  left: `calc(${splitColRatio}% - 4px)`,
                  top: 0,
                  bottom: 0,
                  width: '8px',
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onPointerDown={(e) => handleSplitResizePointerDown('mainCol', e)}
                onDoubleClick={() => handleResetSplitRatio('mainCol')}
                title={t('split_pane_resize_tip')}
                className="z-20 cursor-col-resize flex items-center justify-center group select-none"
              >
                <div className="w-[2px] h-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
              </div>
            )}

            {!isTabFullscreen &&
              (splitLayout === 'split-v' ||
                splitLayout === 'split-3-t' ||
                splitLayout === 'split-3-b') && (
              <div
                style={{
                  position: 'absolute',
                  top: `calc(${splitRowRatio}% - 4px)`,
                  left: 0,
                  right: 0,
                  height: '8px',
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onPointerDown={(e) => handleSplitResizePointerDown('mainRow', e)}
                onDoubleClick={() => handleResetSplitRatio('mainRow')}
                title={t('split_pane_resize_tip')}
                className="z-20 cursor-row-resize flex items-center justify-center group select-none"
              >
                <div className="h-[2px] w-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
              </div>
            )}

            {/* 3-Pane Secondary Independent Resizers */}
            {!isTabFullscreen && splitLayout === 'split-3-l' && (
              <div
                style={{
                  position: 'absolute',
                  left: `${splitColRatio}%`,
                  right: 0,
                  top: `calc(${rightRowRatio}% - 4px)`,
                  height: '8px',
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onPointerDown={(e) => handleSplitResizePointerDown('rightRow', e)}
                onDoubleClick={() => handleResetSplitRatio('rightRow')}
                title={t('split_pane_resize_tip')}
                className="z-20 cursor-row-resize flex items-center justify-center group select-none"
              >
                <div className="h-[2px] w-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
              </div>
            )}

            {!isTabFullscreen && splitLayout === 'split-3-r' && (
              <div
                style={{
                  position: 'absolute',
                  left: 0,
                  width: `${splitColRatio}%`,
                  top: `calc(${leftRowRatio}% - 4px)`,
                  height: '8px',
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onPointerDown={(e) => handleSplitResizePointerDown('leftRow', e)}
                onDoubleClick={() => handleResetSplitRatio('leftRow')}
                title={t('split_pane_resize_tip')}
                className="z-20 cursor-row-resize flex items-center justify-center group select-none"
              >
                <div className="h-[2px] w-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
              </div>
            )}

            {!isTabFullscreen && splitLayout === 'split-3-t' && (
              <div
                style={{
                  position: 'absolute',
                  top: `${splitRowRatio}%`,
                  bottom: 0,
                  left: `calc(${bottomColRatio}% - 4px)`,
                  width: '8px',
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onPointerDown={(e) => handleSplitResizePointerDown('bottomCol', e)}
                onDoubleClick={() => handleResetSplitRatio('bottomCol')}
                title={t('split_pane_resize_tip')}
                className="z-20 cursor-col-resize flex items-center justify-center group select-none"
              >
                <div className="w-[2px] h-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
              </div>
            )}

            {!isTabFullscreen && splitLayout === 'split-3-b' && (
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  height: `${splitRowRatio}%`,
                  left: `calc(${topColRatio}% - 4px)`,
                  width: '8px',
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onPointerDown={(e) => handleSplitResizePointerDown('topCol', e)}
                onDoubleClick={() => handleResetSplitRatio('topCol')}
                title={t('split_pane_resize_tip')}
                className="z-20 cursor-col-resize flex items-center justify-center group select-none"
              >
                <div className="w-[2px] h-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
              </div>
            )}

            {/* 4-Quadrant Independent Segment Resizers (#1|#2, #3|#4, #1/#3, #2/#4 + Center) */}
            {!isTabFullscreen && splitLayout === 'grid-4' && (
              <>
                {/* Top Vertical Bar: independently resizes Pane #1 vs Pane #2 */}
                <div
                  style={{
                    position: 'absolute',
                    left: `calc(${topColRatio}% - 4px)`,
                    top: 0,
                    height: `${
                      gridPrimaryAxis === 'row'
                        ? leftRowRatio
                        : Math.min(leftRowRatio, rightRowRatio)
                    }%`,
                    width: '8px',
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onPointerDown={(e) => handleSplitResizePointerDown('topCol', e)}
                  onDoubleClick={() => handleResetSplitRatio('topCol')}
                  title={t('split_pane_resize_tip')}
                  className="z-20 cursor-col-resize flex items-center justify-center group select-none"
                >
                  <div className="w-[2px] h-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
                </div>

                {/* Bottom Vertical Bar: independently resizes Pane #3 vs Pane #4 */}
                <div
                  style={{
                    position: 'absolute',
                    left: `calc(${
                      gridPrimaryAxis === 'row' ? bottomColRatio : topColRatio
                    }% - 4px)`,
                    top: `${
                      gridPrimaryAxis === 'row'
                        ? leftRowRatio
                        : Math.max(leftRowRatio, rightRowRatio)
                    }%`,
                    bottom: 0,
                    width: '8px',
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onPointerDown={(e) => handleSplitResizePointerDown('bottomCol', e)}
                  onDoubleClick={() => handleResetSplitRatio('bottomCol')}
                  title={t('split_pane_resize_tip')}
                  className="z-20 cursor-col-resize flex items-center justify-center group select-none"
                >
                  <div className="w-[2px] h-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
                </div>

                {/* Left Horizontal Bar: independently resizes Pane #1 vs Pane #3 */}
                <div
                  style={{
                    position: 'absolute',
                    top: `calc(${leftRowRatio}% - 4px)`,
                    left: 0,
                    width: `${
                      gridPrimaryAxis === 'col'
                        ? topColRatio
                        : Math.min(topColRatio, bottomColRatio)
                    }%`,
                    height: '8px',
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onPointerDown={(e) => handleSplitResizePointerDown('leftRow', e)}
                  onDoubleClick={() => handleResetSplitRatio('leftRow')}
                  title={t('split_pane_resize_tip')}
                  className="z-20 cursor-row-resize flex items-center justify-center group select-none"
                >
                  <div className="h-[2px] w-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
                </div>

                {/* Right Horizontal Bar: independently resizes Pane #2 vs Pane #4 */}
                <div
                  style={{
                    position: 'absolute',
                    top: `calc(${
                      gridPrimaryAxis === 'col' ? rightRowRatio : leftRowRatio
                    }% - 4px)`,
                    left: `${
                      gridPrimaryAxis === 'col'
                        ? topColRatio
                        : Math.max(topColRatio, bottomColRatio)
                    }%`,
                    right: 0,
                    height: '8px',
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onPointerDown={(e) => handleSplitResizePointerDown('rightRow', e)}
                  onDoubleClick={() => handleResetSplitRatio('rightRow')}
                  title={t('split_pane_resize_tip')}
                  className="z-20 cursor-row-resize flex items-center justify-center group select-none"
                >
                  <div className="h-[2px] w-full rounded-full bg-slate-800/90 group-hover:bg-indigo-500/85 group-active:bg-indigo-400 transition-colors" />
                </div>

                {/* Center 2D Crosshair Handle (shown when seams intersect) */}
                {Math.abs(topColRatio - bottomColRatio) < 1 &&
                  Math.abs(leftRowRatio - rightRowRatio) < 1 && (
                    <div
                      style={{
                        position: 'absolute',
                        left: `calc(${topColRatio}% - 7px)`,
                        top: `calc(${leftRowRatio}% - 7px)`,
                      }}
                      onMouseDown={(e) => e.stopPropagation()}
                      onPointerDown={(e) => handleSplitResizePointerDown('center', e)}
                      onDoubleClick={() => handleResetSplitRatio('center')}
                      title={t('split_resize_tip')}
                      className="z-30 w-3.5 h-3.5 rounded-full bg-slate-800 border border-slate-600 hover:bg-indigo-500 hover:border-indigo-300 cursor-move shadow-md transition-colors"
                    />
                  )}
              </>
            )}
          </div>

          {/* Split-screen mode global single-row pinned snippets quick-command bar */}
          {!isTabFullscreen && splitLayout !== 'single' && (
            <PinnedSnippetsBar
              targetSessionId={activeSessionId}
              snippets={pinnedSnippets}
              collapsed={pinnedBarCollapsed}
              onExecuteCommand={(cmd) => {
                if (!activeSessionId) return;
                window.dispatchEvent(
                  new CustomEvent('atermio-broadcast-command', {
                    detail: {
                      commandsBySessionId: { [activeSessionId]: cmd },
                    },
                  })
                );
              }}
              onInsertCommand={(cmd) => {
                if (!activeSessionId) return;
                window.dispatchEvent(
                  new CustomEvent('atermio-insert-command', {
                    detail: { command: cmd, targetSessionId: activeSessionId },
                  })
                );
              }}
              onUnpin={(id) => {
                unpinSnippet(id);
              }}
              onOpenSnippets={() => setIsSnippetsOpen(true)}
              onCollapse={() => setPinnedBarCollapsed(true)}
            />
          )}
        </div>

        {/* Right-side Collapsible AI Ops Copilot Drawer (mounted on first open and kept alive for chat continuity) */}
        {(isCopilotOpen || hasOpenedCopilot) && (
          <ErrorBoundary scope="pane" scopeLabel="AI Copilot" onRecover={() => setIsCopilotOpen(false)}>
          <Suspense fallback={null}>
            <AiCopilotDrawer
              isOpen={isCopilotOpen}
              onClose={() => setIsCopilotOpen(false)}
              activeSession={activeSessions.find((s) => s.id === activeSessionId) || activeSessions[0] || null}
              visiblePaneSnapshots={visiblePaneSnapshots}
              getPaneRecentText={getPaneRecentText}
              aiConfig={aiConfig}
              onUpdateAiConfig={handleSaveAiConfig}
              onExecuteInTerminal={(cmd) => {
                window.dispatchEvent(
                  new CustomEvent('atermio-broadcast-command', {
                    detail: {
                      commandsBySessionId: { [activeSessionId]: cmd },
                    },
                  })
                );
              }}
              onInsertInTerminal={(cmd) => {
                window.dispatchEvent(
                  new CustomEvent('atermio-insert-command', {
                    detail: { command: cmd, targetSessionId: activeSessionId },
                  })
                );
              }}
              onOpenFileDiff={(edit) =>
                setDiffModalState({
                  isOpen: true,
                  path: edit.path,
                  content: edit.content,
                  description: edit.description,
                })
              }
              onOpenSettingsTab={(tab) => {
                setSettingsInitialTab(tab);
                setIsSettingsOpen(true);
              }}
            />
          </Suspense>
          </ErrorBoundary>
        )}
      </div>

      <Suspense fallback={null}>
      {/* Modal: Fullscreen Session Manager (layered below NewSession / Import / CloudSync / Logs) */}
      {isSessionManagerFullscreen && (
      <ErrorBoundary scope="modal" scopeLabel="SessionManager" onRecover={() => setIsSessionManagerFullscreen(false)}>
      <SessionManagerModal
        isOpen={isSessionManagerFullscreen}
        onClose={() => setIsSessionManagerFullscreen(false)}
        suppressEscape={
          isNewSessionOpen || isImportOpen || isCloudSyncOpen || sessionLogsState.isOpen
        }
        activeSessions={activeSessions}
        activeSessionId={activeSessionId}
        groups={groups}
        savedSessions={savedSessions}
        onSelectActiveSession={handleFocusOrAssignSession}
        onOpenSavedSession={handleOpenSavedSession}
        onOpenSessionInNewTab={handleOpenSavedSessionInNewTab}
        onOpenAllGroupSessions={handleOpenAllGroupSessions}
        onDuplicateSession={handleDuplicateSession}
        onNewSessionInGroup={(groupId) => {
          setEditingSession(null);
          setModalDefaultGroupId(groupId);
          setIsNewSessionOpen(true);
        }}
        onEditSavedSession={(saved) => {
          setEditingSession(saved);
          setModalDefaultGroupId(saved.groupId || 'default');
          setIsNewSessionOpen(true);
        }}
        onDeleteSavedSession={handleDeleteSavedSession}
        onBatchDeleteSavedSessions={handleBatchDeleteSavedSessions}
        onMoveSessionToGroup={handleMoveSessionToGroup}
        onBatchMoveSessionsToGroup={handleBatchMoveSessionsToGroup}
        onAddGroup={handleAddGroup}
        onRenameGroup={handleRenameGroup}
        onUpdateGroupColor={handleUpdateGroupColor}
        onMoveGroup={handleMoveGroup}
        onDeleteGroup={handleDeleteGroup}
        onOpenImport={() => setIsImportOpen(true)}
        onOpenCloudSync={() => setIsCloudSyncOpen(true)}
        onViewSessionLogs={(saved) => {
          setSessionLogsInitialView('logs');
          setSessionLogsState({
            isOpen: true,
            session: { ...saved, active: false },
          });
        }}
      />
      </ErrorBoundary>
      )}

      {/* Modal: New / Edit Session */}
      {isNewSessionOpen && (
      <ErrorBoundary scope="modal" scopeLabel="NewSession" onRecover={() => { setIsNewSessionOpen(false); setEditingSession(null); }}>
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
        onOpenTotpVault={() => setIsTotpVaultOpen(true)}
      />
      </ErrorBoundary>
      )}

      {/* Modal: LLM and Global Settings */}
      {isSettingsOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Settings" onRecover={() => { setIsSettingsOpen(false); setSettingsInitialTab(undefined); }}>
      <SettingsModal
        isOpen={isSettingsOpen}
        initialTab={settingsInitialTab}
        onClose={() => {
          setIsSettingsOpen(false);
          setSettingsInitialTab(undefined);
        }}
        config={aiConfig}
        onSave={handleSaveAiConfig}
        onOpenBackup={() => setIsBackupOpen(true)}
        onOpenImport={() => {
          setIsSettingsOpen(false);
          setIsImportOpen(true);
        }}
        onOpenCloudSync={() => {
          setIsSettingsOpen(false);
          setIsCloudSyncOpen(true);
        }}
        onOpenUpdater={() => {
          dismissUpdateToast();
          setIsUpdateOpen(true);
        }}
        availableUpdateVersion={availableUpdate?.latestVersion ?? null}
        onOpenLogs={() => {
          const currentSess = activeSessions.find((s) => s.id === activeSessionId) || activeSessions[0] || null;
          setSessionLogsState({ isOpen: true, session: currentSess });
        }}
      />
      </ErrorBoundary>
      )}

      {/* Modal: Side-by-Side Config File Diff Approval */}
      {diffModalState.isOpen && (
      <ErrorBoundary scope="modal" scopeLabel="FileDiffApproval" onRecover={() => setDiffModalState((prev) => ({ ...prev, isOpen: false }))}>
      <FileDiffApprovalModal
        isOpen={diffModalState.isOpen}
        onClose={() => setDiffModalState((prev) => ({ ...prev, isOpen: false }))}
        session={activeSessions.find((s) => s.id === activeSessionId) || activeSessions[0] || null}
        initialPath={diffModalState.path}
        initialProposedContent={diffModalState.content}
        description={diffModalState.description}
      />
      </ErrorBoundary>
      )}

      {/* Modal: Shortcuts */}
      {isShortcutsOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Shortcuts" onRecover={() => setIsShortcutsOpen(false)}>
      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />
      </ErrorBoundary>
      )}

      {/* Modal: About */}
      {isAboutOpen && (
      <ErrorBoundary scope="modal" scopeLabel="About" onRecover={() => setIsAboutOpen(false)}>
      <AboutModal
        isOpen={isAboutOpen}
        onClose={() => setIsAboutOpen(false)}
        onCheckUpdate={() => {
          setIsAboutOpen(false);
          setIsUpdateOpen(true);
        }}
      />
      </ErrorBoundary>
      )}

      {/* Modal: Update */}
      {isUpdateOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Update" onRecover={() => setIsUpdateOpen(false)}>
      <UpdateModal
        isOpen={isUpdateOpen}
        onClose={() => setIsUpdateOpen(false)}
        initialUpdateInfo={availableUpdate}
        onUpdateResult={syncUpdateCheckResult}
      />
      </ErrorBoundary>
      )}

      {/* Non-blocking bottom-right new version card (hidden while any modal is open) */}
      {showUpdateToast && availableUpdate && !anyOverlayModalOpen && (
        <div
          role="status"
          aria-live="polite"
          data-testid="update-available-toast"
          className={`fixed bottom-10 right-4 z-40 w-80 max-w-[calc(100vw-2rem)] rounded-xl border shadow-2xl backdrop-blur-md p-3.5 animate-in fade-in-50 slide-in-from-bottom-2 duration-200 ${
            theme.isLight
              ? 'bg-white/95 border-slate-300/90 text-slate-800'
              : 'bg-slate-900/95 border-slate-700/80 text-slate-100'
          }`}
        >
          <div className="flex items-start gap-2.5">
            <div
              className={`p-1.5 rounded-lg shrink-0 ${
                theme.isLight
                  ? 'bg-emerald-50 text-emerald-600'
                  : 'bg-emerald-500/15 text-emerald-400'
              }`}
            >
              <ArrowUpCircle className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="text-xs font-semibold truncate">
                {t('update_toast_title').replace('{version}', availableUpdate.latestVersion)}
              </div>
              <div
                className={`text-[11px] truncate ${
                  theme.isLight ? 'text-slate-500' : 'text-slate-400'
                }`}
              >
                {t('update_toast_subtitle').replace('{current}', availableUpdate.currentVersion)}
              </div>
            </div>
            <button
              type="button"
              onClick={dismissUpdateToast}
              aria-label={t('update_toast_later')}
              className={`p-0.5 rounded transition-colors cursor-pointer shrink-0 ${
                theme.isLight
                  ? 'text-slate-400 hover:text-slate-700 hover:bg-slate-100'
                  : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800'
              }`}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                dismissUpdateToast();
                setIsUpdateOpen(true);
              }}
              className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap"
            >
              {t('update_toast_action')}
            </button>
            <button
              type="button"
              onClick={dismissUpdateToast}
              className={`px-2 py-1 rounded-lg text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                theme.isLight
                  ? 'border-slate-300 text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  : 'border-slate-700/80 text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
            >
              {t('update_toast_later')}
            </button>
            <button
              type="button"
              onClick={skipCurrentUpdate}
              className={`ml-auto text-[11px] transition-colors cursor-pointer whitespace-nowrap ${
                theme.isLight
                  ? 'text-slate-400 hover:text-slate-700'
                  : 'text-slate-500 hover:text-slate-300'
              }`}
            >
              {t('update_toast_skip')}
            </button>
          </div>
        </div>
      )}

      {/* Modal: Encrypted Backup */}
      {isBackupOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Backup" onRecover={() => setIsBackupOpen(false)}>
      <BackupModal
        isOpen={isBackupOpen}
        onClose={() => setIsBackupOpen(false)}
      />
      </ErrorBoundary>
      )}

      {/* Modal: Session & SSH Config Importer */}
      {isImportOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Import" onRecover={() => setIsImportOpen(false)}>
      <ImportModal
        isOpen={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        groups={groups}
        savedSessions={savedSessions}
        onImportComplete={() => {
          setGroups(getSavedGroups());
          setSavedSessions(getSavedSessions());
        }}
      />
      </ErrorBoundary>
      )}

      {/* Modal: Cloud Storage & Multi-Device Sync */}
      {isCloudSyncOpen && (
      <ErrorBoundary scope="modal" scopeLabel="CloudSync" onRecover={() => setIsCloudSyncOpen(false)}>
      <CloudSyncModal
        isOpen={isCloudSyncOpen}
        onClose={() => setIsCloudSyncOpen(false)}
        onSyncComplete={() => {
          setGroups(getSavedGroups());
          setSavedSessions(getSavedSessions());
        }}
        onConfigSaved={(cfg) => {
          setCloudAutoSyncMinutes(cfg.autoSyncIntervalMinutes || 0);
        }}
      />
      </ErrorBoundary>
      )}

      {/* Modal: Session Logs & Vector Replay Studio */}
      {sessionLogsState.isOpen && (
      <ErrorBoundary scope="modal" scopeLabel="SessionLogs" onRecover={() => { setSessionLogsState({ isOpen: false, session: null }); setSessionLogsInitialView('logs'); }}>
      <SessionLogsModal
        isOpen={sessionLogsState.isOpen}
        session={sessionLogsState.session}
        aiConfig={aiConfig}
        initialView={sessionLogsInitialView}
        onClose={() => {
          setSessionLogsState({ isOpen: false, session: null });
          setSessionLogsInitialView('logs');
        }}
      />
      </ErrorBoundary>
      )}

      {/* Modal: Ops Snippets Library */}
      {isSnippetsOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Snippets" onRecover={() => setIsSnippetsOpen(false)}>
      <SnippetsModal
        isOpen={isSnippetsOpen}
        onClose={() => setIsSnippetsOpen(false)}
        onInsertCommand={(cmd) => {
          window.dispatchEvent(
            new CustomEvent('atermio-insert-command', {
              detail: { command: cmd, targetSessionId: activeSessionId },
            })
          );
        }}
        onExecuteCommand={(cmd) => {
          window.dispatchEvent(
            new CustomEvent('atermio-broadcast-command', {
              detail: {
                commandsBySessionId: { [activeSessionId]: cmd },
              },
            })
          );
        }}
      />
      </ErrorBoundary>
      )}
      </Suspense>

      {/* Tab context menu & Global Floating Inbound MCP Approval Gate / Background Toasts */}
      <AppGlobalOverlays
        tabContextMenu={tabContextMenu}
        activeSessions={activeSessions}
        fullscreenTabSessionId={fullscreenTabSessionId}
        tabWidthMode={tabWidthMode}
        isLightTheme={Boolean(theme.isLight)}
        borderColor={theme.ui.borderColor}
        mcpInboundApprovals={mcpInboundApprovals}
        mcpBackgroundToasts={mcpBackgroundToasts}
        getSessionDisplayName={getSessionDisplayName}
        onCloseTabMenu={() => setTabContextMenu(null)}
        onStartRenameTab={(sess) => {
          setEditingTabId(sess.id);
          setEditingTabName(sess.name);
        }}
        onDuplicateTab={handleDuplicateActiveTab}
        onOpenTabInRightSplit={handleOpenTabInRightSplit}
        onOpenTabInDownSplit={handleOpenTabInDownSplit}
        onToggleTabFullscreen={handleToggleTabFullscreen}
        onViewSessionLogs={(sess) => setSessionLogsState({ isOpen: true, session: sess })}
        onChangeTabWidthMode={handleChangeTabWidthMode}
        onCloseActiveSession={handleCloseActiveSession}
        onCloseOtherSessions={handleCloseOtherSessions}
        onCloseTabsToRight={handleCloseTabsToRight}
        onOpenSavedSession={handleOpenSavedSession}
        onDismissBackgroundToast={(toastId) =>
          setMcpBackgroundToasts((prev) => prev.filter((item) => item.id !== toastId))
        }
        onRemoveInboundApproval={(requestId) =>
          setMcpInboundApprovals((prev) => prev.filter((item) => item.request_id !== requestId))
        }
      />
      <Suspense fallback={null}>
      {/* Built-in NetOps & DevOps Toolbox Modal */}
      {isToolboxOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Toolbox" onRecover={() => setIsToolboxOpen(false)}>
      <ToolboxModal
        isOpen={isToolboxOpen}
        onClose={() => setIsToolboxOpen(false)}
        savedSessions={savedSessions}
        onSummaryChange={(summary) => setToolboxActiveCount(summary.total_active)}
      />
      </ErrorBoundary>
      )}

      {/* 2FA Authenticator, Managed SSH Keys & Vault Security Modal */}
      {isTotpVaultOpen && (
      <ErrorBoundary scope="modal" scopeLabel="TotpVault" onRecover={() => setIsTotpVaultOpen(false)}>
      <TotpVaultModal
        isOpen={isTotpVaultOpen}
        onClose={() => setIsTotpVaultOpen(false)}
        onSendCodeToActiveTerminal={(code) => {
          const ptyId = `native-pty-${activeSessionId}`;
          invoke('suppress_recording_secret', { sessionId: activeSessionId, durationMs: 900 }).catch(ignoreNonFatal('App'));
          // Prefer Unified Real PTY (Smart/Modern mode) before falling back to Native/legacy PTY
          invoke('unified_pty_write_stdin', { sessionId: activeSessionId, data: `${code}\r` }).catch(() => {
            invoke('write_pty', { id: ptyId, data: `${code}\r` }).catch(() => {
              invoke('write_pty', { id: activeSessionId, data: `${code}\r` }).catch(ignoreNonFatal('App'));
            });
          });
        }}
      />
      </ErrorBoundary>
      )}

      {/* Bastion Launcher & Adapter Modal (DAS-Security/安恒, JumpServer, URI Protocols, Cloud Presets) */}
      {isBastionOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Bastion" onRecover={() => setIsBastionOpen(false)}>
      <BastionModal
        isOpen={isBastionOpen}
        onClose={() => setIsBastionOpen(false)}
        onLaunchExternalRequest={handleExternalBastionLaunch}
        onCreatePresetSession={(draft) => {
          const added = addSavedSession(draft);
          setSavedSessions(getSavedSessions());
          setEditingSession(added);
          setIsNewSessionOpen(true);
        }}
      />
      </ErrorBoundary>
      )}

      {/* Atermio Unified Ecosystem Hub (Skills, MCP Tools, One-Click Deploy Recipes, KB Packs) */}
      {isHubOpen && (
      <ErrorBoundary scope="modal" scopeLabel="Hub" onRecover={() => setIsHubOpen(false)}>
      <HubModal
        isOpen={isHubOpen}
        onClose={() => setIsHubOpen(false)}
        sessions={[...activeSessions, ...savedSessions.filter((sv) => !activeSessions.some((a) => a.savedId === sv.id || a.id === sv.id))]}
        activeSessionId={activeSessionId}
        aiConfig={aiConfig}
        onUseSkill={(slashCmd) => {
          window.dispatchEvent(
            new CustomEvent('atermio-insert-command', {
              detail: { command: `${slashCmd} `, targetSessionId: activeSessionId },
            })
          );
        }}
      />
      </ErrorBoundary>
      )}
      </Suspense>
    </div>
  );
}

export default App;
