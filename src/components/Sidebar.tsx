import React, { useState, useEffect, useRef, useMemo, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { Session, SessionGroup, SavedSession } from '../types';
import { Z_LAYER } from '../utils/zIndex';
import { formatLocalizedSessionName } from '../utils/localShell';
import { compareSessionNaturalTieBreak, scoreSessionSearch } from '../utils/sessionSearch';
import { OsBadgeIcon, resolveOsFamily } from './OsBadgeIcon';
import {
  Terminal,
  Server,
  Network,
  Monitor,
  Cpu,
  Plus,
  Folder,
  FolderInput,
  FolderOpen,
  ChevronDown,
  ChevronRight,
  Play,
  Edit2,
  Trash2,
  FolderPlus,
  X,
  Copy,
  Layers,
  FileText,
  Search,
  FolderTree,
  AppWindow,
  Download,
  Cloud,
  Palette,
  RotateCcw,
  Maximize2,
} from 'lucide-react';
import { reportNonFatalError } from '../utils/errorHandling';
import { canMoveGroup, getGroupFullPath } from '../utils/sessionStorage';

const GROUP_COLOR_PRESETS = [
  '#818cf8', // Indigo (default)
  '#38bdf8', // Sky
  '#22d3ee', // Cyan
  '#34d399', // Emerald
  '#a3e635', // Lime
  '#fbbf24', // Amber
  '#fb923c', // Orange
  '#fb7185', // Rose
  '#f472b6', // Pink
  '#c084fc', // Purple
];
import { useI18n } from '../utils/i18n';
import { isIndustrialTheme, useTheme } from '../utils/theme';

const FileManager = lazy(() =>
  import('./FileManager').then((m) => ({ default: m.FileManager }))
);

interface SidebarProps {
  // Active session tabs
  activeSessions: Session[];
  activeSessionId: string;
  onSelectActiveSession: (id: string) => void;
  onCloseActiveSession: (id: string) => void;

  // Persistent groups and saved sessions
  groups: SessionGroup[];
  savedSessions: SavedSession[];
  onOpenSavedSession: (session: SavedSession) => void;
  onOpenSessionInNewTab?: (session: SavedSession) => void;
  onOpenAllGroupSessions?: (groupId: string) => void;
  onDuplicateSession?: (session: SavedSession) => void;
  onNewSessionInGroup: (groupId: string) => void;
  onEditSavedSession: (session: SavedSession) => void;
  onDeleteSavedSession: (id: string) => void;
  onMoveSessionToGroup?: (sessionId: string, targetGroupId: string) => void;
  onAddGroup: (name: string, parentId?: string | null) => void;
  onRenameGroup: (id: string, newName: string) => void;
  onUpdateGroupColor?: (id: string, color?: string) => void;
  onMoveGroup?: (groupId: string, targetParentId: string | null) => void;
  onDeleteGroup: (id: string) => void;
  onToggleGroupCollapse: (id: string) => void;

  onOpenSettings?: () => void;
  onOpenImport?: () => void;
  onOpenCloudSync?: () => void;
  onOpenFullscreenManager?: () => void;
  onViewSessionLogs?: (session: SavedSession) => void;
  isAiEnabled: boolean;

  // File Manager integration props
  isFileManagerOpen?: boolean;
  onToggleFileManager?: () => void;
  showLocalFiles?: boolean;
  onToggleShowLocalFiles?: () => void;
  onCloseFileManager?: () => void;
  isFileManagerFullscreen?: boolean;
  onToggleFileManagerFullscreen?: () => void;
  terminalCwd?: string;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeSessions,
  activeSessionId,
  onSelectActiveSession,
  onCloseActiveSession,
  groups,
  savedSessions,
  onOpenSavedSession,
  onOpenSessionInNewTab,
  onOpenAllGroupSessions,
  onDuplicateSession,
  onNewSessionInGroup,
  onEditSavedSession,
  onDeleteSavedSession,
  onMoveSessionToGroup,
  onAddGroup,
  onRenameGroup,
  onUpdateGroupColor,
  onMoveGroup,
  onDeleteGroup,
  onToggleGroupCollapse,
  onOpenSettings: _onOpenSettings,
  onOpenImport,
  onOpenCloudSync,
  onOpenFullscreenManager,
  onViewSessionLogs,
  isAiEnabled: _isAiEnabled,
  isFileManagerOpen = false,
  onToggleFileManager,
  showLocalFiles = false,
  onToggleShowLocalFiles,
  onCloseFileManager,
  isFileManagerFullscreen = false,
  onToggleFileManagerFullscreen,
  terminalCwd,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const industrial = isIndustrialTheme(theme);
  const [hasOpenedFileManager, setHasOpenedFileManager] = useState(isFileManagerOpen);
  useEffect(() => {
    if (isFileManagerOpen) {
      setHasOpenedFileManager(true);
    }
  }, [isFileManagerOpen]);
  const [newGroupPromptOpen, setNewGroupPromptOpen] = useState(false);
  const [newGroupParentId, setNewGroupParentId] = useState<string | null>(null);
  const [newGroupName, setNewGroupName] = useState('');

  const handleOpenNewRootGroup = () => {
    setNewGroupParentId(null);
    setNewGroupName('');
    setNewGroupPromptOpen(true);
  };

  const handleOpenNewSubgroup = (parentId: string) => {
    setNewGroupParentId(parentId);
    setNewGroupName('');
    setNewGroupPromptOpen(true);
  };

  const getSessionDisplayName = (name: string, type: Session['type']) =>
    formatLocalizedSessionName(name, type, t);

  const getGroupDisplayName = (group: SessionGroup) => {
    if (group.id === 'default' && (group.name === '默认分组' || group.name === 'Default Group')) {
      return t('group_default');
    }
    if (group.id === 'linux-servers' && (group.name === 'Linux 服务器 (SSH)' || group.name === 'Linux Servers (SSH)')) {
      return t('group_linux');
    }
    if (group.id === 'network-devices' && (group.name === '网络交换机 (Telnet)' || group.name === 'Network Switches (Telnet)')) {
      return t('group_network');
    }
    if (group.id === 'serial-consoles' && (group.name === '串口 Console 直连' || group.name === 'Serial Console Direct')) {
      return t('group_serial');
    }
    return group.name;
  };
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editGroupName, setEditGroupName] = useState('');
  const [colorPickerPopover, setColorPickerPopover] = useState<{
    groupId: string;
    x: number;
    y: number;
  } | null>(null);
  const [draggedSavedSession, setDraggedSavedSession] = useState<SavedSession | null>(null);
  const [draggedGroup, setDraggedGroup] = useState<SessionGroup | null>(null);
  const [dragCursorPos, setDragCursorPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [hoveredGroupId, setHoveredGroupId] = useState<string | null>(null);
  const [hoveredGroupDropTarget, setHoveredGroupDropTarget] = useState<string | '__root__' | null>(null);
  const [moveGroupMenuOpen, setMoveGroupMenuOpen] = useState(false);
  const groupDragSuppressClickRef = useRef(false);

  // Pointer-based group drag to nest under another group or promote back to root
  const handleGroupPointerDown = (e: React.PointerEvent, group: SessionGroup) => {
    if (e.button !== 0) return;
    if (!onMoveGroup || group.isDefault || group.id === 'default' || editingGroupId === group.id) return;
    if ((e.target as HTMLElement).closest('button, input')) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let isDraggingGroup = false;

    const resolveDropTarget = (x: number, y: number): string | '__root__' | null => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      if (el.closest('[data-group-drop-root="true"]') && canMoveGroup(group.id, null, groups)) {
        return '__root__';
      }
      const groupEl = el.closest('[data-group-id]') as HTMLElement | null;
      const targetGid = groupEl?.getAttribute('data-group-id') || null;
      if (targetGid && canMoveGroup(group.id, targetGid, groups)) {
        return targetGid;
      }
      return null;
    };

    const handlePointerMove = (moveEvt: PointerEvent) => {
      const delta = Math.hypot(moveEvt.clientX - startX, moveEvt.clientY - startY);
      if (!isDraggingGroup) {
        if (delta > 5) {
          isDraggingGroup = true;
          setDraggedGroup(group);
          setContextMenu(null);
          setColorPickerPopover(null);
          document.body.style.cursor = 'grabbing';
          document.body.style.userSelect = 'none';
        } else {
          return;
        }
      }

      setDragCursorPos({ x: moveEvt.clientX, y: moveEvt.clientY });
      setHoveredGroupDropTarget(resolveDropTarget(moveEvt.clientX, moveEvt.clientY));
    };

    const handlePointerUp = (upEvt: PointerEvent) => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);

      document.body.style.cursor = '';
      document.body.style.userSelect = '';

      if (isDraggingGroup) {
        groupDragSuppressClickRef.current = true;
        window.setTimeout(() => {
          groupDragSuppressClickRef.current = false;
        }, 0);
        const dropTarget = resolveDropTarget(upEvt.clientX, upEvt.clientY);
        if (dropTarget === '__root__') {
          onMoveGroup(group.id, null);
        } else if (dropTarget) {
          onMoveGroup(group.id, dropTarget);
        }
      }

      setDraggedGroup(null);
      setHoveredGroupDropTarget(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
  };

  // Pointer-based saved session drag into groups (100% reliable across WebView2)
  const handleSavedSessionPointerDown = (e: React.PointerEvent, session: SavedSession) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, input')) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let isDraggingSession = false;

    const handlePointerMove = (moveEvt: PointerEvent) => {
      const delta = Math.hypot(moveEvt.clientX - startX, moveEvt.clientY - startY);
      if (!isDraggingSession) {
        if (delta > 5) {
          isDraggingSession = true;
          setDraggedSavedSession(session);
          document.body.style.cursor = 'grabbing';
          document.body.style.userSelect = 'none';
        } else {
          return;
        }
      }

      setDragCursorPos({ x: moveEvt.clientX, y: moveEvt.clientY });

      const el = document.elementFromPoint(moveEvt.clientX, moveEvt.clientY);
      const groupEl = el?.closest('[data-group-id]') as HTMLElement | null;
      const targetGid = groupEl?.getAttribute('data-group-id') || null;
      setHoveredGroupId(targetGid);
    };

    const handlePointerUp = (upEvt: PointerEvent) => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);

      document.body.style.cursor = '';
      document.body.style.userSelect = '';

      if (isDraggingSession) {
        const el = document.elementFromPoint(upEvt.clientX, upEvt.clientY);
        const groupEl = el?.closest('[data-group-id]') as HTMLElement | null;
        const targetGid = groupEl?.getAttribute('data-group-id');
        if (targetGid && targetGid !== session.groupId) {
          if (onMoveSessionToGroup) {
            onMoveSessionToGroup(session.id, targetGid);
          } else {
            onEditSavedSession({ ...session, groupId: targetGid });
          }
        }
      }

      setDraggedSavedSession(null);
      setHoveredGroupId(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
  };

  // Session search and keyboard navigation state
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isSearching = normalizedQuery.length > 0;

  const matchedSessions = useMemo(() => {
    if (!isSearching) return [];
    const scored = savedSessions
      .map((session) => ({
        session,
        score: scoreSessionSearch(
          {
            name: session.name,
            host: session.host,
            user: session.user,
            port: session.port,
            type: session.type,
            serialPort: session.serialPort,
            jumpHost: session.jumpHost,
            tags: session.tags,
          },
          normalizedQuery
        ),
      }))
      .filter((item) => item.score > 0);
    scored.sort(
      (a, b) => b.score - a.score || compareSessionNaturalTieBreak(a.session, b.session)
    );
    return scored.map((item) => item.session);
  }, [savedSessions, isSearching, normalizedQuery]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [searchQuery]);

  useEffect(() => {
    if (isSearching && selectedIndex >= 0) {
      const el = document.querySelector(`[data-search-idx="${selectedIndex}"]`);
      if (el) {
        el.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex, isSearching]);

  const handleSearchKeyDown = (e: React.KeyboardEvent) => {
    if (!isSearching || matchedSessions.length === 0) {
      if (e.key === 'Escape') {
        setSearchQuery('');
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % matchedSessions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + matchedSessions.length) % matchedSessions.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = matchedSessions[selectedIndex];
      if (target) {
        const matchingActive = activeSessions.find((s) => matchesSavedSession(s, target));
        if (matchingActive) {
          onSelectActiveSession(matchingActive.id);
        } else {
          onOpenSavedSession(target);
        }
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setSearchQuery('');
    }
  };

  // Dedicated context menu state
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    type: 'group' | 'session' | 'empty';
    group?: SessionGroup;
    session?: SavedSession;
  } | null>(null);

  // Sidebar width state and persistent storage
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('atermio_sidebar_width');
      if (saved) {
        const val = parseInt(saved, 10);
        if (!isNaN(val) && val >= 180 && val <= 600) return val;
      }
    } catch (nonFatalErr) { reportNonFatalError('Sidebar', nonFatalErr); }
    return 256;
  });

  const [isDragging, setIsDragging] = useState<boolean>(false);
  const dragStartXRef = useRef<number>(0);
  const dragStartWidthRef = useRef<number>(256);

  useEffect(() => {
    if (!isDragging) return;

    const handleMouseMove = (e: MouseEvent) => {
      const deltaX = e.clientX - dragStartXRef.current;
      const nextWidth = Math.min(Math.max(dragStartWidthRef.current + deltaX, 180), 600);
      setSidebarWidth(nextWidth);
    };

    const handleMouseUp = () => {
      setIsDragging(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isDragging]);

  useEffect(() => {
    try {
      localStorage.setItem('atermio_sidebar_width', String(sidebarWidth));
    } catch (nonFatalErr) { reportNonFatalError('Sidebar', nonFatalErr); }
  }, [sidebarWidth]);

  // Close context menu and group color picker on global click or ESC
  useEffect(() => {
    const handleCloseMenu = () => {
      setContextMenu(null);
      setColorPickerPopover(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
        setColorPickerPopover(null);
      }
    };
    window.addEventListener('click', handleCloseMenu);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('click', handleCloseMenu);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const getSessionIcon = (
    session: { type: Session['type']; detectedOs?: string },
    className: string = 'w-3.5 h-3.5'
  ) => {
    if (
      session.detectedOs &&
      session.type !== 'rdp' &&
      session.type !== 'vnc' &&
      session.type !== 'spice' &&
      session.type !== 'x11' &&
      resolveOsFamily(session.detectedOs) !== 'unknown'
    ) {
      return <OsBadgeIcon osName={session.detectedOs} className={className} />;
    }
    return getIcon(session.type, className);
  };

  const getIcon = (type: Session['type'], className: string = 'w-3.5 h-3.5') => {
    if (theme.isLight) {
      switch (type) {
        case 'local':
          return <Terminal className={`${className} text-emerald-600`} />;
        case 'ssh':
          return <Server className={`${className} text-blue-600`} />;
        case 'telnet':
          return <Network className={`${className} text-amber-600`} />;
        case 'serial':
          return <Cpu className={`${className} text-rose-600`} />;
        case 'rdp':
          return <Monitor className={`${className} text-cyan-700`} />;
        case 'vnc':
          return <Monitor className={`${className} text-sky-600`} />;
        case 'spice':
          return <Layers className={`${className} text-teal-600`} />;
        case 'x11':
          return <AppWindow className={`${className} text-orange-600`} />;
      }
    }
    if (theme.id === 'dark') {
      switch (type) {
        case 'local':
          return <Terminal className={`${className} text-emerald-400`} />;
        case 'ssh':
          return <Server className={`${className} text-blue-400`} />;
        case 'telnet':
          return <Network className={`${className} text-amber-400`} />;
        case 'serial':
          return <Cpu className={`${className} text-rose-400`} />;
        case 'rdp':
          return <Monitor className={`${className} text-cyan-400`} />;
        case 'vnc':
          return <Monitor className={`${className} text-sky-400`} />;
        case 'spice':
          return <Layers className={`${className} text-teal-400`} />;
        case 'x11':
          return <AppWindow className={`${className} text-orange-400`} />;
      }
    }
    switch (type) {
      case 'local':
        return <Terminal className={`${className} text-emerald-400`} />;
      case 'ssh':
        return <Server className={`${className} text-indigo-400`} />;
      case 'telnet':
        return <Network className={`${className} text-amber-400`} />;
      case 'serial':
        return <Cpu className={`${className} text-rose-400`} />;
      case 'rdp':
        return <Monitor className={`${className} text-cyan-400`} />;
      case 'vnc':
        return <Monitor className={`${className} text-sky-400`} />;
      case 'spice':
        return <Layers className={`${className} text-purple-400`} />;
      case 'x11':
        return <AppWindow className={`${className} text-fuchsia-400`} />;
    }
  };

  const handleCreateGroup = (e: React.FormEvent) => {
    e.preventDefault();
    if (newGroupName.trim()) {
      onAddGroup(newGroupName.trim(), newGroupParentId);
      setNewGroupName('');
      setNewGroupParentId(null);
      setNewGroupPromptOpen(false);
    }
  };

  const handleSaveRenameGroup = (id: string) => {
    if (editGroupName.trim()) {
      onRenameGroup(id, editGroupName.trim());
    }
    setEditingGroupId(null);
  };

  // Get currently active session focused in main workspace
  const currentActiveSession = activeSessions.find((s) => s.id === activeSessionId);

  // Strict active-tab-to-saved-session matching:
  // When an active tab carries `savedId`, compare strictly by ID so two saved entries sharing the
  // same host/name but different usernames (e.g. `root@192.0.2.10` vs `ops@192.0.2.10`) never
  // alias each other's connection status. Legacy tabs without `savedId` also require `user` equality.
  const matchesSavedSession = (active: Session, saved: SavedSession): boolean => {
    if (active.savedId) {
      return active.savedId === saved.id;
    }
    if (active.id === saved.id) {
      return true;
    }
    return Boolean(
      active.name === saved.name &&
      active.type === saved.type &&
      (active.host || '') === (saved.host || '') &&
      (active.port || 0) === (saved.port || 0) &&
      (active.user || '') === (saved.user || '') &&
      (active.serialPort || '') === (saved.serialPort || '')
    );
  };

  // Check if saved session is the currently active session
  const checkIsSessionActive = (saved: SavedSession) => {
    if (!currentActiveSession) return false;
    return matchesSavedSession(currentActiveSession, saved);
  };

  // Check if saved session is already open in a tab
  const checkIsSessionOpen = (saved: SavedSession) => {
    return activeSessions.some((s) => matchesSavedSession(s, saved));
  };

  // Recursive subgroup helper methods
  const getChildGroups = (parentId: string) => groups.filter((g) => g.parentId === parentId);
  const rootGroups = groups.filter((g) => !g.parentId || !groups.some((p) => p.id === g.parentId));

  const isAnySessionActiveInGroupTree = (groupId: string): boolean => {
    if (savedSessions.filter((s) => s.groupId === groupId).some(checkIsSessionActive)) {
      return true;
    }
    return getChildGroups(groupId).some((child) => isAnySessionActiveInGroupTree(child.id));
  };

  const handleOpenAllInSubtree = (groupId: string) => {
    if (onOpenAllGroupSessions) {
      onOpenAllGroupSessions(groupId);
    } else {
      const collect = (gid: string): SavedSession[] => {
        const direct = savedSessions.filter((s) => s.groupId === gid);
        const children = getChildGroups(gid).flatMap((c) => collect(c.id));
        return [...direct, ...children];
      };
      collect(groupId).forEach((s) => onOpenSavedSession(s));
    }
  };

  const renderGroupNode = (group: SessionGroup, depth: number = 0): React.ReactNode => {
    const groupSessions = savedSessions.filter((s) => s.groupId === group.id);
    const childGroups = getChildGroups(group.id);
    const isCollapsed = group.collapsed ?? false;
    const isEditing = editingGroupId === group.id;
    const hasActiveInTree = isAnySessionActiveInGroupTree(group.id);
    const isRoot = depth === 0;

    return (
      <div
        key={group.id}
        className={`rounded-lg overflow-hidden transition-all ${
          isRoot
            ? `border ${
                theme.isLight ? 'bg-slate-50/80 border-slate-200' : 'bg-slate-900/40 border-slate-800/60'
              }`
            : `border-l-2 border-t border-b border-r ${
                theme.isLight
                  ? 'border-indigo-200/80 bg-slate-100/50'
                  : 'border-indigo-500/40 bg-slate-950/40 border-slate-800/40'
              } ml-2 my-1`
        }`}
      >
        {/* Group Header */}
        <div
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setMoveGroupMenuOpen(false);
            setContextMenu({
              x: e.clientX,
              y: e.clientY,
              type: 'group',
              group,
            });
          }}
          onPointerDown={(e) => handleGroupPointerDown(e, group)}
          data-group-id={group.id}
          style={{ paddingLeft: `${6 + Math.min(depth, 3) * 5}px` }}
          className={`group relative flex items-center justify-between pr-2 py-1.5 transition-all cursor-pointer ${
            draggedGroup?.id === group.id ? 'opacity-50' : ''
          } ${
            hoveredGroupId === group.id || hoveredGroupDropTarget === group.id
              ? 'ring-2 ring-indigo-400 bg-indigo-500/30 !text-white shadow-md'
              : theme.isLight
              ? isRoot
                ? 'bg-slate-100/90 hover:bg-slate-200/80 text-slate-800'
                : 'bg-slate-150/70 hover:bg-slate-200/70 text-slate-800'
              : isRoot
              ? 'bg-slate-900/80 hover:bg-slate-850 text-slate-300'
              : 'bg-slate-900/50 hover:bg-slate-850/80 text-slate-300'
          }`}
        >
          {isEditing ? (
            <div className="flex items-center gap-1 flex-1 min-w-0 mr-2">
              <input
                type="text"
                value={editGroupName}
                onChange={(e) => setEditGroupName(e.target.value)}
                autoFocus
                onBlur={() => handleSaveRenameGroup(group.id)}
                onKeyDown={(e) => e.key === 'Enter' && handleSaveRenameGroup(group.id)}
                className="w-full px-1.5 py-0.5 bg-slate-950 border border-indigo-500 rounded text-xs text-slate-200"
              />
            </div>
          ) : (
            <div
              onClick={() => {
                if (groupDragSuppressClickRef.current) return;
                onToggleGroupCollapse(group.id);
              }}
              className="flex items-center gap-1.5 flex-1 min-w-0 cursor-pointer overflow-hidden"
              title={`${getGroupDisplayName(group)}${!group.isDefault && onMoveGroup ? ` (${t('group_drag_tip')})` : ''}`}
            >
              {isCollapsed ? (
                <ChevronRight className="w-3.5 h-3.5 text-slate-500 flex-shrink-0" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 text-slate-500 flex-shrink-0" />
              )}
              {isCollapsed ? (
                <Folder
                  className={`w-3.5 h-3.5 flex-shrink-0 ${
                    group.color
                      ? ''
                      : industrial
                      ? theme.isLight
                        ? 'text-slate-500'
                        : 'text-zinc-400'
                      : 'text-indigo-400/80'
                  }`}
                  style={group.color ? { color: group.color } : undefined}
                />
              ) : (
                <FolderOpen
                  className={`w-3.5 h-3.5 flex-shrink-0 ${
                    group.color
                      ? ''
                      : industrial
                      ? theme.isLight
                        ? 'text-slate-600'
                        : 'text-zinc-300'
                      : 'text-indigo-400'
                  }`}
                  style={group.color ? { color: group.color } : undefined}
                />
              )}
              <span className="text-xs font-medium text-slate-300 truncate min-w-0">{getGroupDisplayName(group)}</span>
              {groupSessions.length > 0 && (
                <span className="text-[10px] text-slate-500 ml-0.5 flex-shrink-0">
                  ({groupSessions.length})
                </span>
              )}
              {hasActiveInTree && (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-xs shadow-emerald-400/50 ml-1 flex-shrink-0 animate-pulse"
                  title={t('group_active_session_tip')}
                />
              )}
            </div>
          )}

          {/* Group Hover Action Tools */}
          <div className="hidden group-hover:flex items-center gap-0.5 absolute right-1.5 top-1/2 -translate-y-1/2 bg-slate-900/95 border border-slate-700/60 rounded px-1 py-0.5 shadow-md backdrop-blur-sm z-10">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onNewSessionInGroup(group.id);
              }}
              className="p-1 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-750 cursor-pointer"
              title={t('new_session_in_group')}
            >
              <Plus className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleOpenNewSubgroup(group.id);
              }}
              className="p-1 text-slate-400 hover:text-indigo-300 rounded hover:bg-slate-750 cursor-pointer"
              title={t('new_subgroup')}
            >
              <FolderPlus className="w-3 h-3" />
            </button>
            {onUpdateGroupColor && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setContextMenu(null);
                  setColorPickerPopover((prev) =>
                    prev?.groupId === group.id
                      ? null
                      : { groupId: group.id, x: rect.left, y: rect.bottom + 6 }
                  );
                }}
                className="p-1 text-slate-400 hover:text-sky-300 rounded hover:bg-slate-750 cursor-pointer"
                title={t('group_icon_color')}
              >
                <Palette
                  className="w-3 h-3"
                  style={group.color ? { color: group.color } : undefined}
                />
              </button>
            )}
            {!group.isDefault && (
              <>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEditingGroupId(group.id);
                    setEditGroupName(group.name);
                  }}
                  className="p-1 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-750 cursor-pointer"
                  title={t('rename_group')}
                >
                  <Edit2 className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteGroup(group.id);
                  }}
                  className="p-1 text-slate-400 hover:text-rose-400 rounded hover:bg-slate-750 cursor-pointer"
                  title={t('delete_group')}
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </>
            )}
          </div>
        </div>

        {/* Session list and nested subgroups under group */}
        {!isCollapsed && (
          <div className="p-1 space-y-0.5 border-t border-slate-800/40">
            {/* Direct sessions under current group */}
            {groupSessions.map((session) => {
              const isCurrentActive = checkIsSessionActive(session);
              const isOpen = checkIsSessionOpen(session);
              const matchingActive =
                (currentActiveSession && matchesSavedSession(currentActiveSession, session)
                  ? currentActiveSession
                  : activeSessions.find((s) => matchesSavedSession(s, session))) || undefined;
              const status = matchingActive?.connectionStatus || (isOpen ? 'connected' : null);

              return (
                <div
                  key={session.id}
                  style={{ paddingLeft: `${10 + Math.min(depth, 3) * 6}px` }}
                  className={`group relative flex items-center justify-between pr-2.5 py-1.5 rounded-md text-xs transition-all cursor-pointer ${
                    isCurrentActive
                      ? industrial
                        ? theme.isLight
                          ? 'bg-[#eaf2fb] text-[#1f2328] font-medium border border-[#b6d4f5] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:bg-[#0969da] before:rounded-r'
                          : 'bg-[#26262c] text-[#fafafa] font-medium border border-[#3a3a44] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:bg-[#3b82f6] before:rounded-r'
                        : 'bg-indigo-500/10 text-slate-100 font-medium border border-indigo-400/32 shadow-xs shadow-black/20 before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:bg-indigo-400 before:rounded-r'
                      : isOpen
                      ? theme.isLight
                        ? 'text-slate-800 bg-white hover:bg-slate-100 hover:text-slate-900 border border-slate-200'
                        : 'text-slate-200 bg-slate-850/50 hover:bg-slate-800 hover:text-white border border-slate-750/60'
                      : theme.isLight
                      ? 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 border border-transparent'
                      : 'text-slate-400 hover:bg-slate-800/80 hover:text-slate-200 border border-transparent'
                  }`}
                  onClick={() => {
                    if (matchingActive) {
                      onSelectActiveSession(matchingActive.id);
                    }
                  }}
                  onDoubleClick={() => onOpenSavedSession(session)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      type: 'session',
                      session,
                    });
                  }}
                  onPointerDown={(e) => handleSavedSessionPointerDown(e, session)}
                  title={`${isCurrentActive ? t('connected_active') : t('double_click_to_open')} (${t('session_drag_tip')})`}
                >
                  <div className="flex items-center gap-2 truncate flex-1 min-w-0 mr-1">
                    {getSessionIcon(session, isCurrentActive ? 'w-3.5 h-3.5' : 'w-3 h-3')}
                    <div className="truncate min-w-0 flex flex-col text-left">
                      <div className="flex items-center gap-1 min-w-0">
                        <span className={`truncate text-xs ${isCurrentActive ? 'font-semibold text-white' : 'font-medium'}`} title={session.name}>
                          {getSessionDisplayName(session.name, session.type)}
                        </span>
                        {session.sshConfigManaged && (
                          <span
                            className="text-[9px] px-1 py-0.2 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 font-mono shrink-0"
                            title={t('import_ssh_badge_managed')}
                          >
                            SSH
                          </span>
                        )}
                      </div>
                      <span
                        className={`truncate text-[10px] font-mono ${
                          isCurrentActive
                            ? industrial
                              ? theme.isLight
                                ? 'text-slate-600'
                                : 'text-zinc-400'
                              : 'text-indigo-200/75'
                            : 'text-slate-500'
                        }`}
                      >
                        {session.type === 'serial'
                          ? `${session.serialPort || 'COM1'}:${session.baudRate || 9600}`
                          : session.type === 'local'
                          ? t('local_console')
                          : `${session.user ? `${session.user}@` : ''}${session.host || '127.0.0.1'}:${session.port || 22}`}
                      </span>
                    </div>
                  </div>

                  {/* Status Indicator & Hover Actions */}
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    {isCurrentActive ? (
                      <div className="flex items-center gap-1 mr-0.5">
                        {status === 'connecting' ? (
                          <>
                            <span className="px-1.5 py-0.2 text-[9px] rounded font-medium bg-amber-500/25 text-amber-300 border border-amber-500/40">
                              {t('session_connecting')}
                            </span>
                            <div className="w-1.5 h-1.5 rounded-full bg-amber-400 shadow-xs shadow-amber-400/60 animate-ping" title={t('session_connecting')} />
                          </>
                        ) : status === 'error' ? (
                          <>
                            <span className="px-1.5 py-0.2 text-[9px] rounded font-medium bg-rose-500/25 text-rose-300 border border-rose-500/40">
                              {t('session_error')}
                            </span>
                            <div className="w-1.5 h-1.5 rounded-full bg-rose-400 shadow-xs shadow-rose-400/60" title={t('session_error')} />
                          </>
                        ) : status === 'disconnected' ? (
                          <>
                            <span className="px-1.5 py-0.2 text-[9px] rounded font-medium bg-slate-500/25 text-slate-300 border border-slate-500/40">
                              {t('session_disconnected')}
                            </span>
                            <div className="w-1.5 h-1.5 rounded-full bg-slate-400 shadow-xs" title={t('session_disconnected')} />
                          </>
                        ) : (
                          <>
                            <span
                              className={`px-1.5 py-0.2 text-[9px] rounded font-medium border ${
                                industrial
                                  ? theme.isLight
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : 'bg-emerald-500/12 text-emerald-400 border-emerald-500/25'
                                  : 'bg-indigo-500/12 text-indigo-200 border-indigo-400/30'
                              }`}
                            >
                              {t('session_connected')}
                            </span>
                            <div
                              className={`w-1.5 h-1.5 rounded-full ${
                                industrial
                                  ? 'bg-emerald-500'
                                  : 'bg-emerald-400 shadow-xs shadow-emerald-400/60 animate-pulse'
                              }`}
                              title={t('connected_active')}
                            />
                          </>
                        )}
                      </div>
                    ) : isOpen ? (
                      status === 'connecting' ? (
                        <div className="w-1.5 h-1.5 rounded-full bg-amber-400 mr-0.5 animate-pulse" title={t('session_connecting')} />
                      ) : status === 'error' ? (
                        <div className="w-1.5 h-1.5 rounded-full bg-rose-400 mr-0.5" title={t('session_error')} />
                      ) : (
                        <div className="w-1.5 h-1.5 rounded-full bg-slate-500 mr-0.5" title={t('opened_in_background')} />
                      )
                    ) : null}

                    {/* Hover Actions */}
                    <div className="hidden group-hover:flex items-center gap-0.5 absolute right-1.5 top-1/2 -translate-y-1/2 bg-slate-900/95 border border-slate-700/60 rounded px-1 py-0.5 shadow-md backdrop-blur-sm z-10">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenSavedSession(session);
                        }}
                        className="p-1 text-slate-400 hover:text-emerald-400 rounded hover:bg-slate-700/60 cursor-pointer"
                        title={t('open_and_connect')}
                      >
                        <Play className="w-2.5 h-2.5 fill-current" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onEditSavedSession(session);
                        }}
                        className="p-1 text-slate-400 hover:text-indigo-300 rounded hover:bg-slate-700/60 cursor-pointer"
                        title={t('edit_session')}
                      >
                        <Edit2 className="w-2.5 h-2.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteSavedSession(session.id);
                        }}
                        className="p-1 text-slate-400 hover:text-rose-400 rounded hover:bg-slate-700/60 cursor-pointer"
                        title={t('delete_session')}
                      >
                        <Trash2 className="w-2.5 h-2.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Recursively render nested subgroups */}
            {childGroups.map((child) => renderGroupNode(child, depth + 1))}

            {groupSessions.length === 0 && childGroups.length === 0 && (
              <div
                style={{ paddingLeft: `${14 + Math.min(depth, 3) * 6}px` }}
                className="text-[10px] text-slate-600 py-1.5 italic"
              >
                {t('sidebar_no_sessions')}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="h-full flex flex-shrink-0 select-none">
      <div
        style={{
          width: `${sidebarWidth}px`,
          backgroundColor: theme.ui.sidebarBg,
          borderColor: theme.ui.borderColor,
        }}
        className="h-full border-r flex flex-col justify-between relative overflow-hidden"
      >
      {/* Sidebar Content: File Manager OR Session Tree (Mounted on first open & preserved in DOM to prevent reloads) */}
      <div className={`flex-1 min-h-0 flex flex-col overflow-hidden ${isFileManagerOpen && !showLocalFiles ? '' : 'hidden'}`}>
        {(hasOpenedFileManager || isFileManagerOpen) && (
          <Suspense fallback={null}>
            <FileManager
              session={currentActiveSession}
              terminalCwd={terminalCwd}
              isOpen={isFileManagerOpen && !showLocalFiles}
              onClose={onCloseFileManager || onToggleFileManager}
              isFullscreen={isFileManagerFullscreen}
              onToggleFullscreen={onToggleFileManagerFullscreen}
              layoutMode="sidebar"
              showLocalFiles={false}
              onToggleShowLocalFiles={onToggleShowLocalFiles}
            />
          </Suspense>
        )}
      </div>

      <div className={`flex-1 min-h-0 flex flex-col justify-between overflow-hidden ${isFileManagerOpen && !showLocalFiles ? 'hidden' : ''}`}>
        {/* Top title and quick actions */}
        <div className="flex-shrink-0">
        <div className="h-11 px-3 border-b border-slate-800/80 flex items-center justify-between">
          <div className="flex items-center gap-2 text-slate-300">
            <FolderOpen
              className={`w-4 h-4 ${
                industrial ? (theme.isLight ? 'text-slate-600' : 'text-zinc-400') : 'text-indigo-400'
              }`}
            />
            <span className="font-semibold text-xs tracking-wide">{t('sessions')}</span>
          </div>
          <div className="flex items-center gap-1">
            {onOpenFullscreenManager && (
              <button
                onClick={onOpenFullscreenManager}
                className="p-1 rounded-md text-slate-400 hover:text-indigo-300 hover:bg-slate-800 transition-colors cursor-pointer"
                title={t('session_manager_fullscreen')}
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
            )}
            {onOpenImport && (
              <button
                onClick={onOpenImport}
                className="p-1 rounded-md text-slate-400 hover:text-sky-300 hover:bg-slate-800 transition-colors cursor-pointer"
                title={t('menu_import_sessions')}
              >
                <Download className="w-3.5 h-3.5" />
              </button>
            )}
            {onOpenCloudSync && (
              <button
                onClick={onOpenCloudSync}
                className="p-1 rounded-md text-slate-400 hover:text-indigo-300 hover:bg-slate-800 transition-colors cursor-pointer"
                title={t('menu_cloud_sync')}
              >
                <Cloud className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              onClick={handleOpenNewRootGroup}
              className="p-1 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
              title={t('new_group')}
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onNewSessionInGroup('default')}
              className="p-1 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
              title={t('new_session')}
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Session search input bar */}
        <div className="px-2 py-1.5 border-b border-slate-800/80 bg-slate-950/30">
          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={t('search_sessions_placeholder')}
              className="w-full pl-7 pr-6 py-1 bg-slate-900/90 hover:bg-slate-900 focus:bg-slate-900 border border-slate-700/60 focus:border-indigo-500/80 rounded-md text-xs text-slate-200 placeholder-slate-500 outline-none transition-all shadow-inner font-mono"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  searchInputRef.current?.focus();
                }}
                className="absolute right-1.5 text-slate-400 hover:text-slate-200 p-0.5 rounded cursor-pointer"
                title={t('clear_search')}
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {/* Inline new group input bar */}
        {newGroupPromptOpen && (
          <form onSubmit={handleCreateGroup} className="p-2 bg-slate-900 border-b border-slate-800 flex flex-col gap-1.5 animate-in fade-in">
            {newGroupParentId && (
              <div className="flex items-center gap-1 text-[10px] text-indigo-400 font-mono truncate px-0.5">
                <Folder className="w-3 h-3 flex-shrink-0" />
                <span className="truncate">{groups.find((g) => g.id === newGroupParentId) ? getGroupDisplayName(groups.find((g) => g.id === newGroupParentId)!) : ''}</span>
                <span className="text-slate-500">/</span>
                <span className="text-slate-400">{t('new_subgroup')}</span>
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder={newGroupParentId ? t('subgroup_name_placeholder') : t('group_name_placeholder')}
                autoFocus
                className="flex-1 px-2 py-1 bg-slate-950 border border-slate-700 rounded text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              />
              <button
                type="submit"
                className="px-2 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-xs font-medium cursor-pointer"
              >
                {t('confirm')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setNewGroupPromptOpen(false);
                  setNewGroupParentId(null);
                }}
                className="p-1 text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Middle main scrollable area */}
      <div className="flex-1 overflow-y-auto px-2 py-2 space-y-3 custom-scrollbar">
        {isSearching ? (
          <div>
            <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider px-1.5 py-0.5 flex items-center justify-between">
              <span>{t('search_results')} ({matchedSessions.length})</span>
              <span className="text-[9px] text-slate-500 font-mono tracking-normal">{t('search_nav_hint')}</span>
            </div>

            {matchedSessions.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500">
                {t('no_matching_sessions')}
              </div>
            ) : (
              <div className="space-y-0.5 mt-1">
                {matchedSessions.map((session, idx) => {
                  const isSelected = selectedIndex === idx;
                  const group = groups.find((g) => g.id === session.groupId);
                  const groupName = group ? getGroupDisplayName(group) : '';
                  const isCurrentActive = checkIsSessionActive(session);
                  const isOpen = checkIsSessionOpen(session);
                  const matchingActive =
                    (currentActiveSession && matchesSavedSession(currentActiveSession, session)
                      ? currentActiveSession
                      : activeSessions.find((s) => matchesSavedSession(s, session))) || undefined;
                  const status = matchingActive?.connectionStatus || (isOpen ? 'connected' : null);
                  const detail = session.type === 'ssh' || session.type === 'telnet'
                    ? `${session.user ? session.user + '@' : ''}${session.host || ''}${session.port ? ':' + session.port : ''}`
                    : session.type === 'serial'
                    ? `${session.serialPort || ''}${session.baudRate ? '@' + session.baudRate : ''}`
                    : session.type === 'rdp' || session.type === 'vnc' || session.type === 'spice'
                    ? `${session.host || ''}${session.port ? ':' + session.port : ''}`
                    : session.type === 'x11'
                    ? `X11 · ${session.x11Mode === 'external' ? t('x11_mode_external') : t('x11_mode_embedded')}`
                    : t('local_console');

                  return (
                    <div
                      key={session.id}
                      data-search-idx={idx}
                      onClick={() => {
                        setSelectedIndex(idx);
                        if (matchingActive) {
                          onSelectActiveSession(matchingActive.id);
                        }
                      }}
                      onDoubleClick={() => onOpenSavedSession(session)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setSelectedIndex(idx);
                        setContextMenu({
                          x: e.clientX,
                          y: e.clientY,
                          type: 'session',
                          session,
                        });
                      }}
                      className={`group relative w-full flex flex-col px-2.5 py-1.5 rounded-lg text-xs transition-all cursor-pointer ${
                        isSelected
                          ? industrial
                            ? theme.isLight
                              ? 'bg-[#eaf2fb] text-[#1f2328] font-medium border border-[#b6d4f5] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:bg-[#0969da] before:rounded-r'
                              : 'bg-[#26262c] text-[#fafafa] font-medium border border-[#3a3a44] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:bg-[#3b82f6] before:rounded-r'
                            : 'bg-indigo-500/12 text-slate-100 font-medium border border-indigo-400/35 before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:bg-indigo-400 before:rounded-r'
                          : theme.isLight
                          ? 'text-slate-700 hover:bg-slate-200/70 hover:text-slate-900 border border-transparent'
                          : 'text-slate-300 hover:bg-slate-800/80 hover:text-slate-100 border border-transparent'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <div className="flex items-center gap-2 truncate flex-1 min-w-0">
                          {getSessionIcon(session, 'w-3.5 h-3.5 flex-shrink-0')}
                          <span className="truncate font-medium" title={session.name}>
                            {getSessionDisplayName(session.name, session.type)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          {isOpen && (
                            <span
                              className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                                status === 'connecting'
                                  ? 'bg-amber-400 animate-pulse'
                                  : status === 'error'
                                  ? 'bg-rose-400'
                                  : isCurrentActive
                                  ? 'bg-emerald-400'
                                  : 'bg-slate-500'
                              }`}
                              title={isCurrentActive ? t('connected_active') : t('opened_in_background')}
                            />
                          )}
                          {groupName && (
                            <span
                              className={`text-[10px] px-1.5 py-0.2 rounded truncate max-w-[80px] flex-shrink-0 border ${
                                theme.isLight
                                  ? 'bg-slate-100 text-slate-600 border-slate-300/80'
                                  : 'bg-slate-800/80 text-slate-400 border-slate-700/50'
                              }`}
                            >
                              {groupName}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-slate-400 mt-0.5 pl-5.5 min-w-0">
                        <span className="truncate font-mono">{detail}</span>
                        {isSelected && (
                          <span className="text-[10px] text-indigo-400 font-mono ml-1 flex-shrink-0 font-normal group-hover:opacity-0 transition-opacity">
                            ↵
                          </span>
                        )}
                      </div>

                      {/* Floating Hover Actions: Connect / Edit / Delete */}
                      <div
                        className={`hidden group-hover:flex items-center gap-0.5 absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md px-1 py-0.5 shadow-md backdrop-blur-sm z-20 border ${
                          theme.isLight
                            ? 'bg-white/95 border-slate-300/80'
                            : 'bg-slate-900/95 border-slate-700/60'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenSavedSession(session);
                          }}
                          className={`p-1 rounded cursor-pointer transition-colors ${
                            theme.isLight
                              ? 'text-slate-600 hover:text-emerald-600 hover:bg-slate-100'
                              : 'text-slate-400 hover:text-emerald-400 hover:bg-slate-700/60'
                          }`}
                          title={t('open_and_connect')}
                          aria-label={t('open_and_connect')}
                        >
                          <Play className="w-2.5 h-2.5 fill-current" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onEditSavedSession(session);
                          }}
                          className={`p-1 rounded cursor-pointer transition-colors ${
                            theme.isLight
                              ? 'text-slate-600 hover:text-blue-600 hover:bg-slate-100'
                              : 'text-slate-400 hover:text-indigo-300 hover:bg-slate-700/60'
                          }`}
                          title={t('edit_session')}
                          aria-label={t('edit_session')}
                        >
                          <Edit2 className="w-2.5 h-2.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteSavedSession(session.id);
                          }}
                          className={`p-1 rounded cursor-pointer transition-colors ${
                            theme.isLight
                              ? 'text-slate-600 hover:text-rose-600 hover:bg-slate-100'
                              : 'text-slate-400 hover:text-rose-400 hover:bg-slate-700/60'
                          }`}
                          title={t('delete_session')}
                          aria-label={t('delete_session')}
                        >
                          <Trash2 className="w-2.5 h-2.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Section 1: Active workspace session tabs */}
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider px-1.5 py-0.5 flex items-center justify-between">
                <span>{t('active_sessions')} ({activeSessions.length})</span>
              </div>

              <div className="space-y-0.5 mt-1">
                {activeSessions.map((session) => {
                  const isActive = session.id === activeSessionId;
                  return (
                    <div
                      key={session.id}
                      onClick={() => onSelectActiveSession(session.id)}
                      className={`group relative w-full flex items-center justify-between px-2 py-1.5 rounded-lg text-xs transition-all cursor-pointer ${
                        isActive
                          ? industrial
                            ? theme.isLight
                              ? 'bg-white text-[#1f2328] font-medium border border-[#c8d1da] shadow-2xs'
                              : 'bg-[#26262c] text-[#fafafa] font-medium border border-[#3a3a44]'
                            : 'bg-slate-800 text-slate-100 font-medium border border-slate-700/60 shadow-xs'
                          : theme.isLight
                          ? 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                          : 'text-slate-400 hover:bg-slate-850 hover:text-slate-200'
                      }`}
                    >
                      <div className="flex items-center gap-2 truncate flex-1 mr-1">
                        {getSessionIcon(session)}
                        <span className="truncate text-left text-xs">{getSessionDisplayName(session.name, session.type)}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {isActive && (
                          <div
                            className={`w-1.5 h-1.5 rounded-full ${
                              session.connectionStatus === 'connecting'
                                ? 'bg-amber-400 animate-pulse'
                                : session.connectionStatus === 'error'
                                ? 'bg-rose-400'
                                : session.connectionStatus === 'disconnected'
                                ? 'bg-slate-400'
                                : 'bg-emerald-400'
                            }`}
                          />
                        )}
                        {activeSessions.length > 1 && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onCloseActiveSession(session.id);
                            }}
                            className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-slate-700 text-slate-400 hover:text-slate-100 transition-opacity"
                            title={t('close_session')}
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

            {/* Section 2: Session tree and group manager */}
            <div
              onContextMenu={(e) => {
                e.preventDefault();
                setContextMenu({
                  x: e.clientX,
                  y: e.clientY,
                  type: 'empty',
                });
              }}
            >
              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider px-1.5 py-0.5 flex items-center justify-between">
                <span>{t('saved_sessions')}</span>
                <button
                  type="button"
                  onClick={handleOpenNewRootGroup}
                  className={`flex items-center gap-1 text-[11px] font-normal normal-case px-1.5 py-0.5 rounded hover:bg-slate-800 transition-colors cursor-pointer ${
                    industrial
                      ? theme.isLight
                        ? 'text-slate-600 hover:text-slate-900'
                        : 'text-zinc-400 hover:text-zinc-100'
                      : 'text-indigo-400 hover:text-indigo-300'
                  }`}
                  title={t('new_group')}
                >
                  <FolderPlus className="w-3 h-3" />
                  <span>+ {t('new_group')}</span>
                </button>
              </div>

              <div className="space-y-1.5 mt-1.5">
                {draggedGroup && canMoveGroup(draggedGroup.id, null, groups) && (
                  <div
                    data-group-drop-root="true"
                    className={`px-2.5 py-2 rounded-lg border border-dashed text-[11px] font-medium flex items-center justify-center gap-1.5 transition-all select-none ${
                      hoveredGroupDropTarget === '__root__'
                        ? 'border-indigo-400 bg-indigo-500/25 text-indigo-100 ring-2 ring-indigo-400/60'
                        : 'border-slate-600/80 bg-slate-900/70 text-slate-400'
                    }`}
                  >
                    <FolderInput className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{t('group_drop_root_hint')}</span>
                  </div>
                )}
                {rootGroups.map((group) => renderGroupNode(group, 0))}
              </div>
            </div>
          </>
        )}
      </div>
      </div>

      {/* Bottom File Manager entry (Harmonized with Indigo / Dark Slate Theme) */}
      <div className="p-2 border-t border-slate-800/80 flex-shrink-0">
        <button
          type="button"
          onClick={onToggleFileManager}
          className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
            isFileManagerOpen
              ? 'text-slate-200 bg-slate-800/80 hover:bg-slate-800 font-medium'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
          }`}
          title={isFileManagerOpen ? t('session_manager') : t('file_manager')}
        >
          <div className="flex items-center gap-2">
            {isFileManagerOpen ? (
              <Terminal className="w-4 h-4 text-indigo-400" />
            ) : (
              <FolderTree className="w-4 h-4 text-slate-400" />
            )}
            <span>{isFileManagerOpen ? t('session_manager') : t('file_manager')}</span>
          </div>
          {isFileManagerOpen && (
            <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 shadow-sm shadow-indigo-500/50" />
          )}
        </button>
      </div>

      {/* Dedicated Context Menu (Portaled to document.body at POPOVER layer so never occluded by split dividers) */}
      {contextMenu &&
        createPortal(
          <>
            <div
              className={`fixed inset-0 ${Z_LAYER.MODAL} bg-black/10`}
              onClick={() => setContextMenu(null)}
              onContextMenu={(e) => {
                e.preventDefault();
                setContextMenu(null);
              }}
            />
            <div
              data-industrial-menu="true"
              className={`fixed ${Z_LAYER.POPOVER} min-w-[190px] bg-[#0c1220]/95 backdrop-blur-md border border-slate-700/80 rounded-xl shadow-2xl py-1.5 px-1 text-xs text-slate-200 select-none animate-in fade-in zoom-in-95 duration-100`}
              style={{
                left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 210)),
                top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 290)),
              }}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Group context menu items */}
              {contextMenu.type === 'group' && contextMenu.group && (
                <>
                  <div className="px-2.5 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider border-b border-slate-800/80 mb-1 flex items-center gap-1.5">
                    <Folder
                      className={`w-3 h-3 ${contextMenu.group.color ? '' : 'text-indigo-400'}`}
                      style={contextMenu.group.color ? { color: contextMenu.group.color } : undefined}
                    />
                    <span className="truncate">{getGroupDisplayName(contextMenu.group)}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onNewSessionInGroup(contextMenu.group!.id);
                      setContextMenu(null);
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-indigo-600/30 hover:text-indigo-200 text-left text-xs transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('new_session')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleOpenNewSubgroup(contextMenu.group!.id);
                      setContextMenu(null);
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                  >
                    <FolderPlus className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('new_subgroup')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleOpenAllInSubtree(contextMenu.group!.id);
                      setContextMenu(null);
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 text-emerald-400" />
                    <span>{t('open_all_in_group')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingGroupId(contextMenu.group!.id);
                      setEditGroupName(contextMenu.group!.name);
                      setContextMenu(null);
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                  >
                    <Edit2 className="w-3.5 h-3.5 text-amber-400" />
                    <span>{t('rename_group')}</span>
                  </button>
                  {onUpdateGroupColor && (
                    <div className="px-2.5 py-1.5 border-t border-slate-800/80 mt-1">
                      <div className="flex items-center justify-between text-[10px] text-slate-400 mb-1.5">
                        <span className="flex items-center gap-1">
                          <Palette className="w-3 h-3 text-sky-400" />
                          <span>{t('group_icon_color')}</span>
                        </span>
                        {contextMenu.group.color && (
                          <button
                            type="button"
                            onClick={() => {
                              onUpdateGroupColor(contextMenu.group!.id, undefined);
                              setContextMenu(null);
                            }}
                            className="text-[10px] text-slate-400 hover:text-slate-200 flex items-center gap-0.5 cursor-pointer"
                            title={t('group_color_reset')}
                          >
                            <RotateCcw className="w-2.5 h-2.5" />
                          </button>
                        )}
                      </div>
                      <div className="flex items-center flex-wrap gap-1.5">
                        {GROUP_COLOR_PRESETS.map((hex) => {
                          const selected =
                            (contextMenu.group!.color || '').toLowerCase() === hex.toLowerCase();
                          return (
                            <button
                              key={hex}
                              type="button"
                              onClick={() => {
                                onUpdateGroupColor(contextMenu.group!.id, hex);
                                setContextMenu(null);
                              }}
                              className={`w-4 h-4 rounded-full transition-transform hover:scale-115 cursor-pointer ${
                                selected ? 'ring-2 ring-white ring-offset-1 ring-offset-slate-900' : ''
                              }`}
                              style={{ backgroundColor: hex }}
                              title={hex}
                            />
                          );
                        })}
                        <label
                          className="w-4 h-4 rounded-full border border-dashed border-slate-500 hover:border-slate-300 flex items-center justify-center cursor-pointer overflow-hidden relative"
                          title={t('group_color_custom')}
                        >
                          <Plus className="w-2.5 h-2.5 text-slate-300 pointer-events-none" />
                          <input
                            type="color"
                            value={contextMenu.group.color || '#818cf8'}
                            onChange={(e) => {
                              onUpdateGroupColor(contextMenu.group!.id, e.target.value);
                            }}
                            className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
                          />
                        </label>
                      </div>
                    </div>
                  )}
                  {!contextMenu.group.isDefault && onMoveGroup && (
                    <div className="border-t border-slate-800/80 mt-1 pt-1">
                      <button
                        type="button"
                        onClick={() => setMoveGroupMenuOpen((prev) => !prev)}
                        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <FolderInput className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                          <span className="truncate">{t('move_group_to')}</span>
                        </span>
                        <ChevronRight
                          className={`w-3 h-3 text-slate-500 shrink-0 transition-transform ${
                            moveGroupMenuOpen ? 'rotate-90' : ''
                          }`}
                        />
                      </button>
                      {moveGroupMenuOpen && (
                        <div className="mt-1 ml-2 pl-2 border-l border-slate-800/90 space-y-0.5 max-h-40 overflow-y-auto">
                          {canMoveGroup(contextMenu.group.id, null, groups) && (
                            <button
                              type="button"
                              onClick={() => {
                                onMoveGroup(contextMenu.group!.id, null);
                                setMoveGroupMenuOpen(false);
                                setContextMenu(null);
                              }}
                              className="w-full flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-indigo-600/25 hover:text-indigo-200 text-left text-[11px] text-slate-300 transition-colors cursor-pointer"
                            >
                              <FolderOpen className="w-3 h-3 text-sky-400 shrink-0" />
                              <span className="truncate">{t('move_group_to_root')}</span>
                            </button>
                          )}
                          {groups
                            .filter((target) => canMoveGroup(contextMenu.group!.id, target.id, groups))
                            .map((target) => (
                              <button
                                key={target.id}
                                type="button"
                                onClick={() => {
                                  onMoveGroup(contextMenu.group!.id, target.id);
                                  setMoveGroupMenuOpen(false);
                                  setContextMenu(null);
                                }}
                                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-indigo-600/25 hover:text-indigo-200 text-left text-[11px] text-slate-300 transition-colors cursor-pointer"
                                title={getGroupFullPath(target.id, groups)}
                              >
                                <Folder
                                  className={`w-3 h-3 shrink-0 ${target.color ? '' : 'text-indigo-400/80'}`}
                                  style={target.color ? { color: target.color } : undefined}
                                />
                                <span className="truncate">
                                  {target.id === 'default'
                                    ? getGroupDisplayName(target)
                                    : getGroupFullPath(target.id, groups)}
                                </span>
                              </button>
                            ))}
                        </div>
                      )}
                    </div>
                  )}
                  {!contextMenu.group.isDefault && (
                    <>
                      <div className="h-px bg-slate-800 my-1" />
                      <button
                        type="button"
                        onClick={() => {
                          onDeleteGroup(contextMenu.group!.id);
                          setMoveGroupMenuOpen(false);
                          setContextMenu(null);
                        }}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-rose-500/20 text-rose-300 text-left text-xs transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                        <span>{t('delete_group')}</span>
                      </button>
                    </>
                  )}
                </>
              )}

            {/* Session context menu items */}
            {contextMenu.type === 'session' && contextMenu.session && (
              <>
                <div className="px-2.5 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider border-b border-slate-800/80 mb-1 flex items-center gap-1.5">
                  {getSessionIcon(contextMenu.session, 'w-3 h-3')}
                  <span className="truncate">{contextMenu.session.name}</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onOpenSavedSession(contextMenu.session!);
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-indigo-600/30 hover:text-indigo-200 text-left text-xs transition-colors cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 text-emerald-400 fill-current" />
                  <span>{t('open_and_connect')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenSessionInNewTab) {
                      onOpenSessionInNewTab(contextMenu.session!);
                    } else {
                      onOpenSavedSession(contextMenu.session!);
                    }
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                >
                  <Layers className="w-3.5 h-3.5 text-blue-400" />
                  <span>{t('open_in_new_tab')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onEditSavedSession(contextMenu.session!);
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                >
                  <Edit2 className="w-3.5 h-3.5 text-amber-400" />
                  <span>{t('edit_session')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (onDuplicateSession) {
                      onDuplicateSession(contextMenu.session!);
                    }
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5 text-slate-400" />
                  <span>{t('duplicate_session')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onViewSessionLogs?.(contextMenu.session!);
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5 text-cyan-400" />
                  <span>{t('recent_session_logs')}</span>
                </button>
                <div className="h-px bg-slate-800 my-1" />
                <button
                  type="button"
                  onClick={() => {
                    onDeleteSavedSession(contextMenu.session!.id);
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-rose-500/20 text-rose-300 text-left text-xs transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                  <span>{t('delete_session')}</span>
                </button>
              </>
            )}

            {/* Empty space context menu items */}
            {contextMenu.type === 'empty' && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    handleOpenNewRootGroup();
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-indigo-600/30 hover:text-indigo-200 text-left text-xs transition-colors cursor-pointer"
                >
                  <FolderPlus className="w-3.5 h-3.5 text-indigo-400" />
                  <span>{t('new_group')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onNewSessionInGroup('default');
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5 text-slate-300" />
                  <span>{t('new_session')}</span>
                </button>
              </>
            )}
          </div>
          </>
        , document.body)}

      {/* Group Icon Color Picker Popover (Portaled above split bars & sidebar overflow) */}
      {colorPickerPopover &&
        onUpdateGroupColor &&
        (() => {
          const targetGroup = groups.find((g) => g.id === colorPickerPopover.groupId);
          if (!targetGroup) return null;
          return createPortal(
            <>
              <div
                className={`fixed inset-0 ${Z_LAYER.MODAL}`}
                onClick={() => setColorPickerPopover(null)}
              />
              <div
                className={`fixed ${Z_LAYER.POPOVER} w-[206px] bg-[#0c1220]/95 backdrop-blur-md border border-slate-700/80 rounded-xl shadow-2xl p-2.5 text-xs text-slate-200 select-none animate-in fade-in zoom-in-95 duration-100`}
                style={{
                  left: Math.max(8, Math.min(colorPickerPopover.x, window.innerWidth - 220)),
                  top: Math.max(8, Math.min(colorPickerPopover.y, window.innerHeight - 130)),
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-center justify-between mb-2 pb-1 border-b border-slate-800/80">
                  <span className="text-[11px] font-medium text-slate-300 flex items-center gap-1.5 truncate">
                    <Folder
                      className={`w-3.5 h-3.5 flex-shrink-0 ${targetGroup.color ? '' : 'text-indigo-400'}`}
                      style={targetGroup.color ? { color: targetGroup.color } : undefined}
                    />
                    <span className="truncate">{t('group_icon_color')}</span>
                  </span>
                  {targetGroup.color && (
                    <button
                      type="button"
                      onClick={() => {
                        onUpdateGroupColor(targetGroup.id, undefined);
                        setColorPickerPopover(null);
                      }}
                      className="text-[10px] text-slate-400 hover:text-slate-100 flex items-center gap-0.5 px-1 py-0.5 rounded hover:bg-slate-800 cursor-pointer flex-shrink-0"
                      title={t('group_color_reset')}
                    >
                      <RotateCcw className="w-3 h-3" />
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-6 gap-2 items-center justify-items-center">
                  {GROUP_COLOR_PRESETS.map((hex) => {
                    const selected = (targetGroup.color || '').toLowerCase() === hex.toLowerCase();
                    return (
                      <button
                        key={hex}
                        type="button"
                        onClick={() => {
                          onUpdateGroupColor(targetGroup.id, hex);
                          setColorPickerPopover(null);
                        }}
                        className={`w-5 h-5 rounded-full transition-transform hover:scale-115 cursor-pointer ${
                          selected ? 'ring-2 ring-white ring-offset-2 ring-offset-slate-950' : ''
                        }`}
                        style={{ backgroundColor: hex }}
                        title={hex}
                      />
                    );
                  })}
                  <label
                    className="w-5 h-5 rounded-full border border-dashed border-slate-500 hover:border-slate-300 flex items-center justify-center cursor-pointer overflow-hidden relative"
                    title={t('group_color_custom')}
                  >
                    <Plus className="w-3 h-3 text-slate-300 pointer-events-none" />
                    <input
                      type="color"
                      value={targetGroup.color || '#818cf8'}
                      onChange={(e) => onUpdateGroupColor(targetGroup.id, e.target.value)}
                      className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
                    />
                  </label>
                </div>
              </div>
            </>,
            document.body
          );
        })()}

      {/* Ghost indicator for dragging session into group */}
      {draggedSavedSession && (
        <div
          style={{ left: dragCursorPos.x + 12, top: dragCursorPos.y + 12 }}
          className={`fixed ${Z_LAYER.POPOVER} pointer-events-none px-2.5 py-1.5 rounded-lg bg-indigo-600/95 text-white text-xs shadow-2xl flex items-center gap-1.5 border border-indigo-400 select-none animate-in fade-in backdrop-blur-sm`}
        >
          <Folder className="w-3.5 h-3.5 text-indigo-200" />
          <span className="font-medium">{getSessionDisplayName(draggedSavedSession.name, draggedSavedSession.type)}</span>
          {hoveredGroupId && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-800/80 font-mono">
              &rarr; {groups.find((g) => g.id === hoveredGroupId)?.name ? getGroupDisplayName(groups.find((g) => g.id === hoveredGroupId)!) : hoveredGroupId}
            </span>
          )}
        </div>
      )}

      {/* Ghost indicator for dragging group into another group or root */}
      {draggedGroup && (
        <div
          style={{ left: dragCursorPos.x + 12, top: dragCursorPos.y + 12 }}
          className={`fixed ${Z_LAYER.POPOVER} pointer-events-none px-2.5 py-1.5 rounded-lg bg-indigo-600/95 text-white text-xs shadow-2xl flex items-center gap-1.5 border border-indigo-400 select-none animate-in fade-in backdrop-blur-sm`}
        >
          <FolderInput className="w-3.5 h-3.5 text-indigo-200" />
          <span className="font-medium">{getGroupDisplayName(draggedGroup)}</span>
          {hoveredGroupDropTarget && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-800/80 font-mono">
              &rarr;{' '}
              {hoveredGroupDropTarget === '__root__'
                ? t('move_group_to_root')
                : (() => {
                    const target = groups.find((g) => g.id === hoveredGroupDropTarget);
                    return target ? getGroupDisplayName(target) : hoveredGroupDropTarget;
                  })()}
            </span>
          )}
        </div>
      )}

      </div>

      {/* Dedicated non-overlapping splitter bar between Sidebar/FileManager and Terminal */}
      <div
        onPointerDown={(e) => {
          e.preventDefault();
          const startX = e.clientX;
          const startWidth = sidebarWidth;
          let moved = false;

          const handlePointerMove = (moveEvt: PointerEvent) => {
            const deltaX = moveEvt.clientX - startX;
            if (!moved) {
              if (Math.abs(deltaX) > 2) {
                moved = true;
                setIsDragging(true);
                document.body.style.cursor = 'col-resize';
                document.body.style.userSelect = 'none';
              }
            }
            if (moved) {
              const nextWidth = Math.min(Math.max(startWidth + deltaX, 180), 600);
              setSidebarWidth(nextWidth);
            }
          };

          const handlePointerUp = () => {
            window.removeEventListener('pointermove', handlePointerMove);
            window.removeEventListener('pointerup', handlePointerUp);
            window.removeEventListener('pointercancel', handlePointerUp);
            setIsDragging(false);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
          };

          window.addEventListener('pointermove', handlePointerMove);
          window.addEventListener('pointerup', handlePointerUp);
          window.addEventListener('pointercancel', handlePointerUp);
        }}
        onDoubleClick={() => {
          setSidebarWidth(256);
        }}
        style={{
          backgroundColor: isDragging ? undefined : theme.ui.topbarBg,
        }}
        className={`w-1.5 h-full flex-shrink-0 cursor-col-resize z-30 flex items-center justify-center transition-colors group select-none ${
          isDragging ? 'bg-indigo-500/75 shadow-[0_0_8px_rgba(96,165,250,0.45)]' : 'hover:bg-indigo-500/30'
        }`}
        title={t('sidebar_drag_tip')}
      >
        <div
          className={`w-0.5 h-7 rounded-full transition-colors ${
            isDragging ? 'bg-white' : 'bg-slate-600/70 group-hover:bg-indigo-300'
          }`}
        />
      </div>
    </div>
  );
};
