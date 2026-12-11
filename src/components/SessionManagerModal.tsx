import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Z_LAYER } from '../utils/zIndex';
import {
  AppWindow,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Cpu,
  Download,
  Edit2,
  ExternalLink,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  Layers,
  List,
  Monitor,
  Network,
  Palette,
  Play,
  Plus,
  RotateCcw,
  Search,
  Server,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { SavedSession, Session, SessionGroup, SessionType } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { canMoveGroup, getGroupFullPath } from '../utils/sessionStorage';
import { reportNonFatalError } from '../utils/errorHandling';

const GROUP_COLOR_PRESETS = [
  '#818cf8',
  '#38bdf8',
  '#22d3ee',
  '#34d399',
  '#a3e635',
  '#fbbf24',
  '#fb923c',
  '#fb7185',
  '#f472b6',
  '#c084fc',
];

const VIEW_MODE_STORAGE_KEY = 'aiterminal_session_manager_view';

type SortKey = 'name' | 'type' | 'host' | 'recent';
type ViewMode = 'table' | 'grid';

interface SessionManagerModalProps {
  isOpen: boolean;
  onClose: () => void;
  suppressEscape?: boolean;
  activeSessions: Session[];
  activeSessionId: string;
  groups: SessionGroup[];
  savedSessions: SavedSession[];
  onSelectActiveSession: (id: string) => void;
  onOpenSavedSession: (session: SavedSession) => void;
  onOpenSessionInNewTab?: (session: SavedSession) => void;
  onOpenAllGroupSessions?: (groupId: string) => void;
  onDuplicateSession?: (session: SavedSession) => void;
  onNewSessionInGroup: (groupId: string) => void;
  onEditSavedSession: (session: SavedSession) => void;
  onDeleteSavedSession: (id: string) => void;
  onBatchDeleteSavedSessions?: (ids: string[]) => void;
  onMoveSessionToGroup?: (sessionId: string, targetGroupId: string) => void;
  onBatchMoveSessionsToGroup?: (ids: string[], targetGroupId: string) => void;
  onAddGroup: (name: string, parentId?: string | null) => void;
  onRenameGroup: (id: string, newName: string) => void;
  onUpdateGroupColor?: (id: string, color?: string) => void;
  onMoveGroup?: (groupId: string, targetParentId: string | null) => void;
  onDeleteGroup: (id: string) => void;
  onOpenImport?: () => void;
  onOpenCloudSync?: () => void;
  onViewSessionLogs?: (session: SavedSession) => void;
}

const matchesSavedSession = (active: Session, saved: SavedSession): boolean => {
  if (active.savedId) {
    return active.savedId === saved.id;
  }
  if (active.type !== saved.type) return false;
  if (saved.type === 'local') return active.name === saved.name;
  if (saved.type === 'serial') return Boolean(saved.serialPort && active.serialPort === saved.serialPort);
  if (active.host !== saved.host) return false;
  if ((active.port || 0) !== (saved.port || 0)) return false;
  if ((active.user || '') !== (saved.user || '')) return false;
  return true;
};

const getProtocolBadgeClasses = (type: SessionType, isLight: boolean): string => {
  switch (type) {
    case 'ssh':
      return isLight
        ? 'bg-indigo-100 text-indigo-700 border-indigo-200'
        : 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30';
    case 'telnet':
      return isLight
        ? 'bg-amber-100 text-amber-800 border-amber-200'
        : 'bg-amber-500/15 text-amber-300 border-amber-500/30';
    case 'serial':
      return isLight
        ? 'bg-rose-100 text-rose-700 border-rose-200'
        : 'bg-rose-500/15 text-rose-300 border-rose-500/30';
    case 'rdp':
      return isLight
        ? 'bg-cyan-100 text-cyan-800 border-cyan-200'
        : 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30';
    case 'vnc':
      return isLight
        ? 'bg-sky-100 text-sky-800 border-sky-200'
        : 'bg-sky-500/15 text-sky-300 border-sky-500/30';
    case 'spice':
      return isLight
        ? 'bg-purple-100 text-purple-800 border-purple-200'
        : 'bg-purple-500/15 text-purple-300 border-purple-500/30';
    case 'x11':
      return isLight
        ? 'bg-blue-100 text-blue-800 border-blue-200'
        : 'bg-blue-500/15 text-blue-300 border-blue-500/30';
    case 'local':
    default:
      return isLight
        ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
        : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
  }
};

const getSessionEndpoint = (session: SavedSession): string => {
  if (session.type === 'local') return 'localhost';
  if (session.type === 'serial') {
    return `${session.serialPort || 'COM1'}${session.baudRate ? ` @ ${session.baudRate}` : ''}`;
  }
  const userPrefix = session.user ? `${session.user}@` : '';
  const portSuffix = session.port ? `:${session.port}` : '';
  return `${userPrefix}${session.host || '-'}${portSuffix}`;
};

export const SessionManagerModal: React.FC<SessionManagerModalProps> = ({
  isOpen,
  onClose,
  suppressEscape = false,
  activeSessions,
  activeSessionId,
  groups,
  savedSessions,
  onSelectActiveSession,
  onOpenSavedSession,
  onOpenSessionInNewTab,
  onOpenAllGroupSessions,
  onDuplicateSession,
  onNewSessionInGroup,
  onEditSavedSession,
  onDeleteSavedSession,
  onBatchDeleteSavedSessions,
  onMoveSessionToGroup,
  onBatchMoveSessionsToGroup,
  onAddGroup,
  onRenameGroup,
  onUpdateGroupColor,
  onMoveGroup,
  onDeleteGroup,
  onOpenImport,
  onOpenCloudSync,
  onViewSessionLogs,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const isLight = Boolean(theme.isLight);

  const [selectedScope, setSelectedScope] = useState<'all' | 'connected' | string>('all');
  const [protocolFilter, setProtocolFilter] = useState<SessionType | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('name');
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      const saved = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
      if (saved === 'table' || saved === 'grid') return saved;
    } catch (nonFatalErr) {
      reportNonFatalError('SessionManagerModal', nonFatalErr);
    }
    return 'table';
  });

  const [expandedGroupIds, setExpandedGroupIds] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [batchMoveTarget, setBatchMoveTarget] = useState('');

  // Group CRUD state
  const [newGroupPromptOpen, setNewGroupPromptOpen] = useState(false);
  const [newGroupParentId, setNewGroupParentId] = useState<string | null>(null);
  const [newGroupName, setNewGroupName] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editGroupName, setEditGroupName] = useState('');
  const [colorPickerPopover, setColorPickerPopover] = useState<{
    groupId: string;
    x: number;
    y: number;
  } | null>(null);
  const [moveGroupPopover, setMoveGroupPopover] = useState<{
    groupId: string;
    x: number;
    y: number;
  } | null>(null);
  const [movingSingleSessionId, setMovingSingleSessionId] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);

  const handleViewModeChange = (next: ViewMode) => {
    setViewMode(next);
    try {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, next);
    } catch (nonFatalErr) {
      reportNonFatalError('SessionManagerModal', nonFatalErr);
    }
  };

  // Focus search input on open and reset transient selection state
  useEffect(() => {
    if (!isOpen) return;
    setSelectedIds(new Set());
    setConfirmBatchDelete(false);
    setColorPickerPopover(null);
    setMoveGroupPopover(null);
    setMovingSingleSessionId(null);
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  // Escape key handling (respects child modals and inline popovers)
  useEffect(() => {
    if (!isOpen || suppressEscape) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (colorPickerPopover) {
        e.stopPropagation();
        setColorPickerPopover(null);
        return;
      }
      if (editingGroupId) {
        e.stopPropagation();
        setEditingGroupId(null);
        return;
      }
      if (newGroupPromptOpen) {
        e.stopPropagation();
        setNewGroupPromptOpen(false);
        return;
      }
      if (movingSingleSessionId) {
        e.stopPropagation();
        setMovingSingleSessionId(null);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isOpen,
    suppressEscape,
    colorPickerPopover,
    editingGroupId,
    newGroupPromptOpen,
    movingSingleSessionId,
    onClose,
  ]);

  // Dismiss color popover on outside click
  useEffect(() => {
    if (!colorPickerPopover) return;
    const close = () => setColorPickerPopover(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [colorPickerPopover]);

  // Reset selectedScope if a selected group was deleted
  useEffect(() => {
    if (selectedScope !== 'all' && selectedScope !== 'connected') {
      if (!groups.some((g) => g.id === selectedScope)) {
        setSelectedScope('all');
      }
    }
  }, [groups, selectedScope]);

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

  const getSessionDisplayName = (name: string, type: Session['type']) => {
    if (type === 'local') {
      if (
        name.includes('PowerShell') ||
        name === '本地终端 (PowerShell)' ||
        name === 'Local Terminal (PowerShell)' ||
        name.includes('控制台') ||
        name.includes('Console')
      ) {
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

  const getIcon = (type: SessionType, sizeClass = 'w-4 h-4') => {
    switch (type) {
      case 'local':
        return <Terminal className={`${sizeClass} text-emerald-400 shrink-0`} />;
      case 'ssh':
        return <Server className={`${sizeClass} text-indigo-400 shrink-0`} />;
      case 'telnet':
        return <Network className={`${sizeClass} text-amber-400 shrink-0`} />;
      case 'serial':
        return <Cpu className={`${sizeClass} text-rose-400 shrink-0`} />;
      case 'rdp':
        return <Monitor className={`${sizeClass} text-cyan-400 shrink-0`} />;
      case 'vnc':
        return <Monitor className={`${sizeClass} text-sky-400 shrink-0`} />;
      case 'spice':
        return <Layers className={`${sizeClass} text-purple-400 shrink-0`} />;
      case 'x11':
        return <AppWindow className={`${sizeClass} text-blue-400 shrink-0`} />;
    }
  };

  const currentActiveSession = useMemo(
    () => activeSessions.find((s) => s.id === activeSessionId),
    [activeSessions, activeSessionId]
  );

  const findMatchingActive = (saved: SavedSession): Session | undefined => {
    if (currentActiveSession && matchesSavedSession(currentActiveSession, saved)) {
      return currentActiveSession;
    }
    return activeSessions.find((s) => matchesSavedSession(s, saved));
  };

  const groupMap = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);

  const getDescendantGroupIds = useMemo(() => {
    const cache = new Map<string, Set<string>>();
    const collect = (gid: string): Set<string> => {
      const existing = cache.get(gid);
      if (existing) return existing;
      const set = new Set<string>([gid]);
      for (const g of groups) {
        if (g.parentId === gid) {
          for (const subId of collect(g.id)) {
            set.add(subId);
          }
        }
      }
      cache.set(gid, set);
      return set;
    };
    return collect;
  }, [groups]);

  const validGroupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);
  const rootGroups = useMemo(
    () => groups.filter((g) => !g.parentId || !validGroupIds.has(g.parentId)),
    [groups, validGroupIds]
  );

  const connectedSavedCount = useMemo(
    () => savedSessions.filter((s) => Boolean(findMatchingActive(s))).length,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [savedSessions, activeSessions, activeSessionId]
  );

  const protocolCounts = useMemo(() => {
    const counts: Partial<Record<SessionType, number>> = {};
    for (const s of savedSessions) {
      counts[s.type] = (counts[s.type] || 0) + 1;
    }
    return counts;
  }, [savedSessions]);

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const allowedGroupSet =
      selectedScope !== 'all' && selectedScope !== 'connected'
        ? getDescendantGroupIds(selectedScope)
        : null;

    const list = savedSessions.filter((s) => {
      if (selectedScope === 'connected' && !findMatchingActive(s)) {
        return false;
      }
      if (allowedGroupSet) {
        const gid = s.groupId || 'default';
        if (!allowedGroupSet.has(gid)) return false;
      }
      if (protocolFilter !== 'all' && s.type !== protocolFilter) {
        return false;
      }
      if (q) {
        const groupPath = getGroupFullPath(s.groupId || 'default', groups).toLowerCase();
        const hay = [
          s.name,
          s.host,
          s.user,
          s.port ? String(s.port) : '',
          s.serialPort,
          s.jumpHost,
          s.type,
          groupPath,
          ...(s.tags || []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === 'type') {
        const tc = a.type.localeCompare(b.type);
        if (tc !== 0) return tc;
      } else if (sortBy === 'host') {
        const hc = getSessionEndpoint(a).localeCompare(getSessionEndpoint(b));
        if (hc !== 0) return hc;
      } else if (sortBy === 'recent') {
        const rc = (b.savedAt || 0) - (a.savedAt || 0);
        if (rc !== 0) return rc;
      }
      return (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
    });
    return sorted;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedSessions, selectedScope, protocolFilter, searchQuery, sortBy, groups, activeSessions, activeSessionId, getDescendantGroupIds]);

  // Prune selection when savedSessions changes
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(savedSessions.map((s) => s.id));
      const next = new Set<string>();
      prev.forEach((id) => {
        if (valid.has(id)) next.add(id);
      });
      return next.size === prev.size ? prev : next;
    });
  }, [savedSessions]);

  if (!isOpen) return null;

  const allFilteredSelected =
    filteredSessions.length > 0 && filteredSessions.every((s) => selectedIds.has(s.id));

  const toggleSelectOne = (id: string) => {
    setConfirmBatchDelete(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    setConfirmBatchDelete(false);
    if (allFilteredSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        filteredSessions.forEach((s) => next.delete(s.id));
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        filteredSessions.forEach((s) => next.add(s.id));
        return next;
      });
    }
  };

  const handleConnectAndClose = (session: SavedSession) => {
    const active = findMatchingActive(session);
    if (active) {
      onSelectActiveSession(active.id);
    } else {
      onOpenSavedSession(session);
    }
    onClose();
  };

  const handleOpenNewTabAndClose = (session: SavedSession) => {
    if (onOpenSessionInNewTab) {
      onOpenSessionInNewTab(session);
    } else {
      onOpenSavedSession(session);
    }
    onClose();
  };

  const handleBatchConnect = () => {
    const targets = savedSessions.filter((s) => selectedIds.has(s.id));
    if (targets.length === 0) return;
    targets.forEach((s) => onOpenSavedSession(s));
    setSelectedIds(new Set());
    onClose();
  };

  const handleBatchMove = (targetGroupId: string) => {
    if (!targetGroupId || selectedIds.size === 0) return;
    const ids = Array.from(selectedIds);
    if (onBatchMoveSessionsToGroup) {
      onBatchMoveSessionsToGroup(ids, targetGroupId);
    } else if (onMoveSessionToGroup) {
      ids.forEach((id) => onMoveSessionToGroup(id, targetGroupId));
    }
    setBatchMoveTarget('');
    setSelectedIds(new Set());
  };

  const handleBatchDelete = () => {
    if (selectedIds.size === 0) return;
    if (!confirmBatchDelete) {
      setConfirmBatchDelete(true);
      return;
    }
    const ids = Array.from(selectedIds);
    if (onBatchDeleteSavedSessions) {
      onBatchDeleteSavedSessions(ids);
    } else {
      ids.forEach((id) => onDeleteSavedSession(id));
    }
    setSelectedIds(new Set());
    setConfirmBatchDelete(false);
  };

  const handleSaveNewGroup = () => {
    if (newGroupName.trim()) {
      onAddGroup(newGroupName.trim(), newGroupParentId);
      if (newGroupParentId) {
        setExpandedGroupIds((prev) => ({ ...prev, [newGroupParentId]: true }));
      }
    }
    setNewGroupName('');
    setNewGroupParentId(null);
    setNewGroupPromptOpen(false);
  };

  const handleSaveRenameGroup = (groupId: string) => {
    if (editGroupName.trim()) {
      onRenameGroup(groupId, editGroupName.trim());
    }
    setEditingGroupId(null);
  };

  const activeScopeTitle =
    selectedScope === 'all'
      ? t('session_manager_all')
      : selectedScope === 'connected'
      ? t('session_manager_connected')
      : getGroupFullPath(selectedScope, groups);

  const activeCreateGroupId =
    selectedScope !== 'all' && selectedScope !== 'connected' ? selectedScope : 'default';

  const renderGroupTreeNode = (group: SessionGroup, depth = 0): React.ReactNode => {
    const childGroups = groups.filter((g) => g.parentId === group.id);
    const hasChildren = childGroups.length > 0;
    const isExpanded = expandedGroupIds[group.id] ?? true;
    const isSelected = selectedScope === group.id;
    const treeIds = getDescendantGroupIds(group.id);
    const totalCount = savedSessions.filter((s) => treeIds.has(s.groupId || 'default')).length;
    const hasActiveInTree = savedSessions.some(
      (s) => treeIds.has(s.groupId || 'default') && Boolean(findMatchingActive(s))
    );

    return (
      <div key={group.id}>
        <div
          style={{ paddingLeft: `${10 + Math.min(depth, 4) * 14}px` }}
          className={`group relative flex items-center justify-between pr-2 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
            isSelected
              ? isLight
                ? 'bg-indigo-50 text-indigo-900 font-semibold border border-indigo-200'
                : 'bg-indigo-500/15 text-indigo-100 font-medium border border-indigo-500/40'
              : isLight
              ? 'text-slate-700 hover:bg-slate-100 border border-transparent'
              : 'text-slate-300 hover:bg-slate-800/70 border border-transparent'
          }`}
          onClick={() => setSelectedScope(group.id)}
        >
          {editingGroupId === group.id ? (
            <input
              type="text"
              autoFocus
              value={editGroupName}
              onChange={(e) => setEditGroupName(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSaveRenameGroup(group.id);
                if (e.key === 'Escape') setEditingGroupId(null);
              }}
              onBlur={() => handleSaveRenameGroup(group.id)}
              className={`w-full px-1.5 py-0.5 text-xs rounded border focus:outline-none ${
                isLight
                  ? 'bg-white border-indigo-400 text-slate-900'
                  : 'bg-slate-950 border-indigo-500 text-slate-100'
              }`}
            />
          ) : (
            <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
              {hasChildren ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpandedGroupIds((prev) => ({ ...prev, [group.id]: !isExpanded }));
                  }}
                  className="p-0.5 rounded hover:bg-slate-700/40 text-slate-500 shrink-0 cursor-pointer"
                >
                  {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                </button>
              ) : (
                <span className="w-4 shrink-0" />
              )}
              {isSelected || (hasChildren && isExpanded) ? (
                <FolderOpen
                  className={`w-3.5 h-3.5 shrink-0 ${group.color ? '' : 'text-indigo-400'}`}
                  style={group.color ? { color: group.color } : undefined}
                />
              ) : (
                <Folder
                  className={`w-3.5 h-3.5 shrink-0 ${group.color ? '' : 'text-indigo-400/80'}`}
                  style={group.color ? { color: group.color } : undefined}
                />
              )}
              <span className="truncate flex-1" title={getGroupDisplayName(group)}>
                {getGroupDisplayName(group)}
              </span>
              {hasActiveInTree && (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0"
                  title={t('group_active_session_tip')}
                />
              )}
              <span className="text-[10px] text-slate-500 font-mono shrink-0">{totalCount}</span>
            </div>
          )}

          {editingGroupId !== group.id && (
            <div
              className={`hidden group-hover:flex items-center gap-0.5 absolute right-1.5 top-1/2 -translate-y-1/2 rounded px-1 py-0.5 border shadow-md z-10 ${
                isLight
                  ? 'bg-white/95 border-slate-200'
                  : 'bg-slate-900/95 border-slate-700/80'
              }`}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onNewSessionInGroup(group.id);
                }}
                className="p-1 text-slate-400 hover:text-indigo-400 rounded cursor-pointer"
                title={t('new_session_in_group')}
              >
                <Plus className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setNewGroupParentId(group.id);
                  setNewGroupName('');
                  setNewGroupPromptOpen(true);
                }}
                className="p-1 text-slate-400 hover:text-sky-400 rounded cursor-pointer"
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
                    setColorPickerPopover((prev) =>
                      prev?.groupId === group.id
                        ? null
                        : { groupId: group.id, x: rect.left, y: rect.bottom + 6 }
                    );
                  }}
                  className="p-1 text-slate-400 hover:text-sky-300 rounded cursor-pointer"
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
                  {onMoveGroup && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        setColorPickerPopover(null);
                        setMoveGroupPopover((prev) =>
                          prev?.groupId === group.id
                            ? null
                            : { groupId: group.id, x: rect.left, y: rect.bottom + 6 }
                        );
                      }}
                      className="p-1 text-slate-400 hover:text-sky-300 rounded cursor-pointer"
                      title={t('move_group_to')}
                    >
                      <FolderInput className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditingGroupId(group.id);
                      setEditGroupName(group.name);
                    }}
                    className="p-1 text-slate-400 hover:text-slate-100 rounded cursor-pointer"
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
                    className="p-1 text-slate-400 hover:text-rose-400 rounded cursor-pointer"
                    title={t('delete_group')}
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {hasChildren && isExpanded && (
          <div className="mt-0.5 space-y-0.5">
            {childGroups.map((child) => renderGroupTreeNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const renderStatusBadge = (saved: SavedSession) => {
    const active = findMatchingActive(saved);
    if (!active) {
      return (
        <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 whitespace-nowrap shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-slate-500 shrink-0" />
          <span>{t('session_manager_status_idle')}</span>
        </span>
      );
    }
    const status = active.connectionStatus || 'connected';
    if (status === 'connecting') {
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] bg-amber-500/15 text-amber-300 border border-amber-500/30 whitespace-nowrap shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse shrink-0" />
          <span>{t('session_connecting')}</span>
        </span>
      );
    }
    if (status === 'error') {
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] bg-rose-500/15 text-rose-300 border border-rose-500/30 whitespace-nowrap shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-rose-400 shrink-0" />
          <span>{t('session_error')}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 whitespace-nowrap shrink-0">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
        <span>{t('session_connected')}</span>
      </span>
    );
  };

  const protocolOrder: SessionType[] = ['ssh', 'telnet', 'serial', 'rdp', 'vnc', 'spice', 'x11', 'local'];

  return (
    <div
      className={`fixed inset-0 ${Z_LAYER.OVERLAY} bg-black/70 backdrop-blur-md flex items-center justify-center p-3 sm:p-5 animate-in fade-in duration-150`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`w-full max-w-[1440px] h-[90vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden ${
          isLight
            ? 'bg-slate-50 border-slate-300 text-slate-900'
            : 'bg-[#0c1220] border-slate-800/90 text-slate-100'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Modal Header */}
        <div
          className={`flex items-center justify-between px-5 py-3.5 border-b shrink-0 ${
            isLight ? 'bg-white border-slate-200' : 'bg-slate-950/70 border-slate-800/80'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500 to-sky-500 flex items-center justify-center shadow-lg shadow-indigo-500/20 shrink-0">
              <FolderOpen className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5 flex-wrap">
                <h2 className="text-sm sm:text-base font-semibold tracking-tight truncate">
                  {t('session_manager_title')}
                </h2>
                <span
                  className={`text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                    isLight
                      ? 'bg-slate-100 border-slate-200 text-slate-600'
                      : 'bg-slate-900 border-slate-800 text-slate-300'
                  }`}
                >
                  {savedSessions.length} {t('session_manager_total_suffix')}
                </span>
                <span
                  className={`text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                    isLight
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  }`}
                >
                  {connectedSavedCount} {t('session_connected')}
                </span>
                <span
                  className={`hidden md:inline-flex text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                    isLight
                      ? 'bg-slate-100 border-slate-200 text-slate-600'
                      : 'bg-slate-900 border-slate-800 text-slate-400'
                  }`}
                >
                  {groups.length} {t('session_manager_groups_suffix')}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 truncate mt-0.5">
                {t('session_manager_subtitle')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 ml-3">
            {onOpenImport && (
              <button
                type="button"
                onClick={onOpenImport}
                className={`hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border transition-colors cursor-pointer ${
                  isLight
                    ? 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100'
                    : 'bg-slate-900/90 border-slate-800 text-slate-300 hover:border-sky-500/40 hover:text-sky-300'
                }`}
                title={t('menu_import_sessions')}
              >
                <Download className="w-3.5 h-3.5" />
                <span>{t('menu_import_sessions')}</span>
              </button>
            )}
            {onOpenCloudSync && (
              <button
                type="button"
                onClick={onOpenCloudSync}
                className={`hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border transition-colors cursor-pointer ${
                  isLight
                    ? 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100'
                    : 'bg-slate-900/90 border-slate-800 text-slate-300 hover:border-indigo-500/40 hover:text-indigo-300'
                }`}
                title={t('menu_cloud_sync')}
              >
                <Cloud className="w-3.5 h-3.5" />
                <span>{t('menu_cloud_sync')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onNewSessionInGroup(activeCreateGroupId)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 shadow-md shadow-indigo-500/20 transition-all cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('new_session')}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className={`p-1.5 rounded-lg border transition-colors cursor-pointer ${
                isLight
                  ? 'border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-900'
                  : 'border-slate-800 text-slate-400 hover:bg-slate-800 hover:text-white'
              }`}
              title={t('session_manager_exit_fullscreen')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Main Two-Column Body */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left Navigation Column */}
          <aside
            className={`w-[270px] shrink-0 border-r flex flex-col overflow-hidden ${
              isLight
                ? 'bg-slate-100/70 border-slate-200'
                : 'bg-slate-950/50 border-slate-800/80'
            }`}
          >
            <div className="flex-1 overflow-y-auto p-3 space-y-4">
              {/* Smart Scopes */}
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => setSelectedScope('all')}
                  className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-xs transition-colors cursor-pointer ${
                    selectedScope === 'all'
                      ? isLight
                        ? 'bg-indigo-50 text-indigo-900 font-semibold border border-indigo-200'
                        : 'bg-indigo-500/15 text-indigo-100 font-medium border border-indigo-500/40'
                      : isLight
                      ? 'text-slate-700 hover:bg-slate-200/70 border border-transparent'
                      : 'text-slate-300 hover:bg-slate-800/70 border border-transparent'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Layers className="w-3.5 h-3.5 text-indigo-400" />
                    {t('session_manager_all')}
                  </span>
                  <span className="text-[11px] font-mono text-slate-500">{savedSessions.length}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedScope('connected')}
                  className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-xs transition-colors cursor-pointer ${
                    selectedScope === 'connected'
                      ? isLight
                        ? 'bg-emerald-50 text-emerald-900 font-semibold border border-emerald-200'
                        : 'bg-emerald-500/15 text-emerald-100 font-medium border border-emerald-500/40'
                      : isLight
                      ? 'text-slate-700 hover:bg-slate-200/70 border border-transparent'
                      : 'text-slate-300 hover:bg-slate-800/70 border border-transparent'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-emerald-400" />
                    {t('session_manager_connected')}
                  </span>
                  <span className="text-[11px] font-mono text-emerald-400">{connectedSavedCount}</span>
                </button>
              </div>

              {/* Protocol Filter Pills */}
              <div>
                <div className="px-1.5 mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {t('session_manager_protocols')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setProtocolFilter('all')}
                    className={`px-2 py-1 rounded-md text-[11px] border transition-colors cursor-pointer ${
                      protocolFilter === 'all'
                        ? 'bg-indigo-500/20 text-indigo-200 border-indigo-500/50 font-medium'
                        : isLight
                        ? 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                        : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t('session_manager_all')}
                  </button>
                  {protocolOrder
                    .filter((proto) => (protocolCounts[proto] || 0) > 0 || protocolFilter === proto)
                    .map((proto) => {
                      const active = protocolFilter === proto;
                      return (
                        <button
                          key={proto}
                          type="button"
                          onClick={() => setProtocolFilter(active ? 'all' : proto)}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] uppercase font-mono border transition-colors cursor-pointer ${
                            active
                              ? getProtocolBadgeClasses(proto, isLight)
                              : isLight
                              ? 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                              : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          <span>{proto}</span>
                          <span className="opacity-70">{protocolCounts[proto] || 0}</span>
                        </button>
                      );
                    })}
                </div>
              </div>

              {/* Recursive Groups Tree */}
              <div>
                <div className="flex items-center justify-between px-1.5 mb-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                    {t('session_manager_groups')}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setNewGroupParentId(null);
                      setNewGroupName('');
                      setNewGroupPromptOpen(true);
                    }}
                    className={`p-1 rounded-md transition-colors cursor-pointer ${
                      isLight
                        ? 'text-slate-500 hover:text-indigo-600 hover:bg-slate-200'
                        : 'text-slate-400 hover:text-indigo-300 hover:bg-slate-800'
                    }`}
                    title={t('new_group')}
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                  </button>
                </div>

                {newGroupPromptOpen && (
                  <div
                    className={`mb-2 p-2 rounded-lg border space-y-1.5 ${
                      isLight
                        ? 'bg-white border-indigo-300'
                        : 'bg-slate-900 border-indigo-500/40'
                    }`}
                  >
                    {newGroupParentId && (
                      <div className="text-[10px] text-indigo-400 truncate">
                        {t('new_subgroup')}: {getGroupFullPath(newGroupParentId, groups)}
                      </div>
                    )}
                    <input
                      type="text"
                      autoFocus
                      value={newGroupName}
                      onChange={(e) => setNewGroupName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleSaveNewGroup();
                        if (e.key === 'Escape') setNewGroupPromptOpen(false);
                      }}
                      placeholder={t('group_name_placeholder')}
                      className={`w-full px-2 py-1 text-xs rounded border focus:outline-none ${
                        isLight
                          ? 'bg-slate-50 border-slate-300 text-slate-900 focus:border-indigo-500'
                          : 'bg-slate-950 border-slate-700 text-slate-100 focus:border-indigo-500'
                      }`}
                    />
                    <div className="flex justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => setNewGroupPromptOpen(false)}
                        className="px-2 py-0.5 text-[11px] rounded text-slate-400 hover:text-slate-200 cursor-pointer"
                      >
                        {t('cancel')}
                      </button>
                      <button
                        type="button"
                        onClick={handleSaveNewGroup}
                        className="px-2 py-0.5 text-[11px] rounded bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer"
                      >
                        {t('save')}
                      </button>
                    </div>
                  </div>
                )}

                <div className="space-y-0.5">
                  {rootGroups.map((g) => renderGroupTreeNode(g, 0))}
                </div>
              </div>
            </div>
          </aside>

          {/* Right Workspace Column */}
          <section className="flex-1 min-w-0 flex flex-col overflow-hidden">
            {/* Search, Sort & View Toolbar */}
            <div
              className={`px-5 py-3 border-b flex flex-wrap items-center justify-between gap-2.5 shrink-0 ${
                isLight ? 'bg-white border-slate-200' : 'bg-slate-900/40 border-slate-800/80'
              }`}
            >
              <div className="flex items-center gap-2.5 flex-1 min-w-[240px]">
                <div className="relative flex-1 max-w-md">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('session_manager_search_placeholder')}
                    className={`w-full pl-9 pr-8 py-1.5 text-xs rounded-lg border focus:outline-none transition-colors ${
                      isLight
                        ? 'bg-slate-50 border-slate-300 text-slate-900 placeholder-slate-400 focus:border-indigo-500 focus:bg-white'
                        : 'bg-slate-950/90 border-slate-800 text-slate-100 placeholder-slate-500 focus:border-indigo-500/70'
                    }`}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <span className="hidden lg:inline-flex items-center gap-1.5 text-xs text-slate-400 truncate max-w-[240px]">
                  <span className="truncate font-medium text-slate-300">{activeScopeTitle}</span>
                  <span className="text-[11px] font-mono text-slate-500">({filteredSessions.length})</span>
                </span>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {selectedScope !== 'all' &&
                  selectedScope !== 'connected' &&
                  onOpenAllGroupSessions &&
                  filteredSessions.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onOpenAllGroupSessions(selectedScope);
                        onClose();
                      }}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border transition-colors cursor-pointer ${
                        isLight
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100'
                          : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20'
                      }`}
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>{t('open_all_in_group')}</span>
                    </button>
                  )}

                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortKey)}
                  className={`px-2.5 py-1.5 text-xs rounded-lg border focus:outline-none cursor-pointer ${
                    isLight
                      ? 'bg-white border-slate-300 text-slate-700'
                      : 'bg-slate-950 border-slate-800 text-slate-300'
                  }`}
                >
                  <option value="name">{t('session_manager_sort_name')}</option>
                  <option value="type">{t('session_manager_sort_type')}</option>
                  <option value="host">{t('session_manager_sort_host')}</option>
                  <option value="recent">{t('session_manager_sort_recent')}</option>
                </select>

                <div
                  className={`flex items-center p-0.5 rounded-lg border ${
                    isLight ? 'bg-slate-100 border-slate-200' : 'bg-slate-950 border-slate-800'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => handleViewModeChange('table')}
                    className={`p-1.5 rounded-md transition-colors cursor-pointer ${
                      viewMode === 'table'
                        ? isLight
                          ? 'bg-white text-indigo-600 shadow-xs'
                          : 'bg-indigo-500/20 text-indigo-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                    title={t('session_manager_view_table')}
                  >
                    <List className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleViewModeChange('grid')}
                    className={`p-1.5 rounded-md transition-colors cursor-pointer ${
                      viewMode === 'grid'
                        ? isLight
                          ? 'bg-white text-indigo-600 shadow-xs'
                          : 'bg-indigo-500/20 text-indigo-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                    title={t('session_manager_view_grid')}
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* Contextual Batch Action Bar */}
            {selectedIds.size > 0 && (
              <div
                className={`px-5 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0 ${
                  isLight
                    ? 'bg-indigo-50/90 border-indigo-200 text-indigo-900'
                    : 'bg-indigo-950/50 border-indigo-500/30 text-indigo-100'
                }`}
              >
                <div className="flex items-center gap-3 text-xs">
                  <span className="font-semibold">
                    {t('session_manager_selected_count')}: {selectedIds.size}
                  </span>
                  <button
                    type="button"
                    onClick={toggleSelectAllFiltered}
                    className="text-indigo-400 hover:text-indigo-300 underline-offset-2 hover:underline cursor-pointer"
                  >
                    {allFilteredSelected ? t('session_manager_clear_selection') : t('session_manager_select_all')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedIds(new Set());
                      setConfirmBatchDelete(false);
                    }}
                    className="text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    {t('session_manager_clear_selection')}
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleBatchConnect}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer"
                  >
                    <Play className="w-3 h-3 fill-current" />
                    <span>{t('session_manager_batch_connect')}</span>
                  </button>

                  <div className="inline-flex items-center gap-1">
                    <FolderInput className="w-3.5 h-3.5 text-sky-400" />
                    <select
                      value={batchMoveTarget}
                      onChange={(e) => handleBatchMove(e.target.value)}
                      className={`px-2 py-1 text-xs rounded-md border focus:outline-none cursor-pointer ${
                        isLight
                          ? 'bg-white border-slate-300 text-slate-800'
                          : 'bg-slate-900 border-slate-700 text-slate-200'
                      }`}
                    >
                      <option value="">{t('session_manager_batch_move')}...</option>
                      {groups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {getGroupFullPath(g.id, groups)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <button
                    type="button"
                    onClick={handleBatchDelete}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors cursor-pointer ${
                      confirmBatchDelete
                        ? 'bg-rose-600 hover:bg-rose-500 border-rose-500 text-white'
                        : 'bg-rose-500/15 hover:bg-rose-500/25 border-rose-500/40 text-rose-300'
                    }`}
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>
                      {confirmBatchDelete
                        ? t('session_manager_confirm_delete')
                        : t('session_manager_batch_delete')}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* Main Session Listing */}
            <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5">
              {filteredSessions.length === 0 ? (
                <div className="h-full min-h-[260px] flex flex-col items-center justify-center text-center text-slate-500 gap-3">
                  <div
                    className={`w-12 h-12 rounded-2xl border flex items-center justify-center ${
                      isLight
                        ? 'bg-slate-100 border-slate-200 text-slate-400'
                        : 'bg-slate-900/80 border-slate-800 text-slate-500'
                    }`}
                  >
                    <FolderOpen className="w-6 h-6" />
                  </div>
                  <p className="text-sm">{t('session_manager_empty_filtered')}</p>
                  <button
                    type="button"
                    onClick={() => onNewSessionInGroup(activeCreateGroupId)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-indigo-300 border border-indigo-500/40 bg-indigo-500/10 hover:bg-indigo-500/20 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('new_session')}</span>
                  </button>
                </div>
              ) : viewMode === 'table' ? (
                <div
                  className={`rounded-xl border overflow-x-auto ${
                    isLight ? 'bg-white border-slate-200' : 'bg-slate-950/60 border-slate-800/80'
                  }`}
                >
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr
                        className={`text-[11px] uppercase tracking-wider border-b ${
                          isLight
                            ? 'bg-slate-100/80 border-slate-200 text-slate-500'
                            : 'bg-slate-900/80 border-slate-800 text-slate-400'
                        }`}
                      >
                        <th className="w-10 px-3 py-2.5 text-center whitespace-nowrap">
                          <button
                            type="button"
                            onClick={toggleSelectAllFiltered}
                            className="text-slate-400 hover:text-indigo-400 cursor-pointer align-middle"
                            title={t('session_manager_select_all')}
                          >
                            {allFilteredSelected ? (
                              <CheckSquare className="w-4 h-4 text-indigo-400" />
                            ) : (
                              <Square className="w-4 h-4" />
                            )}
                          </button>
                        </th>
                        <th className="px-3 py-2.5 font-semibold whitespace-nowrap">{t('session_manager_col_name')}</th>
                        <th className="px-3 py-2.5 font-semibold w-24 min-w-[84px] whitespace-nowrap">{t('session_manager_col_protocol')}</th>
                        <th className="px-3 py-2.5 font-semibold whitespace-nowrap">{t('session_manager_col_endpoint')}</th>
                        <th className="px-3 py-2.5 font-semibold hidden xl:table-cell whitespace-nowrap">{t('session_manager_col_group')}</th>
                        <th className="px-3 py-2.5 font-semibold w-32 min-w-[104px] whitespace-nowrap">{t('session_manager_col_status')}</th>
                        <th className="px-3 py-2.5 font-semibold text-right w-52 min-w-[196px] whitespace-nowrap">{t('session_manager_col_actions')}</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${isLight ? 'divide-slate-100' : 'divide-slate-800/60'}`}>
                      {filteredSessions.map((session) => {
                        const isChecked = selectedIds.has(session.id);
                        const group = groupMap.get(session.groupId || 'default');
                        const groupPath = getGroupFullPath(session.groupId || 'default', groups);
                        const isMovingThis = movingSingleSessionId === session.id;

                        return (
                          <tr
                            key={session.id}
                            onDoubleClick={() => handleConnectAndClose(session)}
                            className={`group text-xs transition-colors ${
                              isChecked
                                ? isLight
                                  ? 'bg-indigo-50/80'
                                  : 'bg-indigo-500/10'
                                : isLight
                                ? 'hover:bg-slate-50'
                                : 'hover:bg-slate-800/40'
                            }`}
                          >
                            <td className="px-3 py-2.5 text-center">
                              <button
                                type="button"
                                onClick={() => toggleSelectOne(session.id)}
                                className="text-slate-400 hover:text-indigo-400 cursor-pointer align-middle"
                              >
                                {isChecked ? (
                                  <CheckSquare className="w-4 h-4 text-indigo-400" />
                                ) : (
                                  <Square className="w-4 h-4" />
                                )}
                              </button>
                            </td>
                            <td className="px-3 py-2.5 max-w-[260px]">
                              <div className="flex items-center gap-2.5 min-w-0">
                                {getIcon(session.type, 'w-4 h-4 shrink-0')}
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span
                                      className="font-medium truncate cursor-pointer hover:text-indigo-300"
                                      onClick={() => handleConnectAndClose(session)}
                                      title={session.name}
                                    >
                                      {getSessionDisplayName(session.name, session.type)}
                                    </span>
                                    {session.sshConfigManaged && (
                                      <span
                                        className="text-[9px] px-1 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 font-mono shrink-0"
                                        title={t('import_ssh_badge_managed')}
                                      >
                                        ssh_config
                                      </span>
                                    )}
                                  </div>
                                  {session.tags && session.tags.length > 0 && (
                                    <div className="flex flex-wrap gap-1 mt-0.5">
                                      {session.tags.slice(0, 3).map((tag) => (
                                        <span
                                          key={tag}
                                          className={`text-[10px] px-1.5 rounded ${
                                            isLight
                                              ? 'bg-slate-200 text-slate-600'
                                              : 'bg-slate-800 text-slate-400'
                                          }`}
                                        >
                                          #{tag}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-mono uppercase border whitespace-nowrap ${getProtocolBadgeClasses(
                                  session.type,
                                  isLight
                                )}`}
                              >
                                {session.type}
                              </span>
                            </td>
                            <td className="px-3 py-2.5 max-w-[280px]">
                              <div className="font-mono text-[11px] truncate text-slate-300" title={getSessionEndpoint(session)}>
                                {getSessionEndpoint(session)}
                              </div>
                              {session.jumpHost && (
                                <div className="text-[10px] text-sky-400/90 font-mono truncate mt-0.5">
                                  {t('session_manager_via_jump')}: {session.jumpHost}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2.5 hidden xl:table-cell max-w-[200px]">
                              {isMovingThis ? (
                                <select
                                  autoFocus
                                  defaultValue={session.groupId || 'default'}
                                  onBlur={() => setMovingSingleSessionId(null)}
                                  onChange={(e) => {
                                    if (onMoveSessionToGroup) {
                                      onMoveSessionToGroup(session.id, e.target.value);
                                    }
                                    setMovingSingleSessionId(null);
                                  }}
                                  className={`w-full px-1.5 py-1 text-[11px] rounded border focus:outline-none ${
                                    isLight
                                      ? 'bg-white border-indigo-400 text-slate-900'
                                      : 'bg-slate-900 border-indigo-500 text-slate-100'
                                  }`}
                                >
                                  {groups.map((g) => (
                                    <option key={g.id} value={g.id}>
                                      {getGroupFullPath(g.id, groups)}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setMovingSingleSessionId(session.id)}
                                  className="inline-flex items-center gap-1.5 max-w-full text-[11px] text-slate-400 hover:text-indigo-300 cursor-pointer"
                                  title={`${t('session_manager_move_group')}: ${groupPath}`}
                                >
                                  <span
                                    className="w-2 h-2 rounded-full shrink-0"
                                    style={{ backgroundColor: group?.color || '#818cf8' }}
                                  />
                                  <span className="truncate">{groupPath}</span>
                                </button>
                              )}
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">{renderStatusBadge(session)}</td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <div className="flex items-center justify-end gap-1">
                                <button
                                  type="button"
                                  onClick={() => handleConnectAndClose(session)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 cursor-pointer"
                                  title={t('open_and_connect')}
                                >
                                  <Play className="w-3 h-3 fill-current" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenNewTabAndClose(session)}
                                  className="p-1.5 rounded-md text-slate-400 hover:text-sky-300 hover:bg-slate-800/80 cursor-pointer"
                                  title={t('session_manager_open_new_tab')}
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onEditSavedSession(session)}
                                  className="p-1.5 rounded-md text-slate-400 hover:text-indigo-300 hover:bg-slate-800/80 cursor-pointer"
                                  title={t('edit_session')}
                                >
                                  <Edit2 className="w-3.5 h-3.5" />
                                </button>
                                {onDuplicateSession && (
                                  <button
                                    type="button"
                                    onClick={() => onDuplicateSession(session)}
                                    className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800/80 cursor-pointer"
                                    title={t('duplicate_session')}
                                  >
                                    <Copy className="w-3.5 h-3.5" />
                                  </button>
                                )}
                                {onViewSessionLogs && (
                                  <button
                                    type="button"
                                    onClick={() => onViewSessionLogs(session)}
                                    className="p-1.5 rounded-md text-slate-400 hover:text-amber-300 hover:bg-slate-800/80 cursor-pointer"
                                    title={t('recent_session_logs')}
                                  >
                                    <FileText className="w-3.5 h-3.5" />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => onDeleteSavedSession(session.id)}
                                  className="p-1.5 rounded-md text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                                  title={t('delete_session')}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                /* Card Grid View */
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                  {filteredSessions.map((session) => {
                    const isChecked = selectedIds.has(session.id);
                    const group = groupMap.get(session.groupId || 'default');
                    const groupPath = getGroupFullPath(session.groupId || 'default', groups);

                    return (
                      <div
                        key={session.id}
                        onDoubleClick={() => handleConnectAndClose(session)}
                        className={`group rounded-xl border p-3.5 flex flex-col justify-between gap-3 transition-all ${
                          isChecked
                            ? isLight
                              ? 'bg-indigo-50/70 border-indigo-400 shadow-sm'
                              : 'bg-indigo-950/40 border-indigo-500/60 shadow-lg shadow-indigo-950/40'
                            : isLight
                            ? 'bg-white border-slate-200 hover:border-indigo-300 hover:shadow-sm'
                            : 'bg-slate-900/60 border-slate-800/80 hover:border-indigo-500/50 hover:bg-slate-900/90'
                        }`}
                      >
                        <div className="space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              <button
                                type="button"
                                onClick={() => toggleSelectOne(session.id)}
                                className="text-slate-400 hover:text-indigo-400 shrink-0 cursor-pointer"
                              >
                                {isChecked ? (
                                  <CheckSquare className="w-4 h-4 text-indigo-400" />
                                ) : (
                                  <Square className="w-4 h-4" />
                                )}
                              </button>
                              {getIcon(session.type, 'w-4 h-4')}
                              <span
                                className="text-xs font-semibold truncate cursor-pointer hover:text-indigo-300"
                                onClick={() => handleConnectAndClose(session)}
                                title={session.name}
                              >
                                {getSessionDisplayName(session.name, session.type)}
                              </span>
                            </div>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-mono uppercase border shrink-0 ${getProtocolBadgeClasses(
                                session.type,
                                isLight
                              )}`}
                            >
                              {session.type}
                            </span>
                          </div>

                          <div
                            className={`font-mono text-[11px] px-2.5 py-1.5 rounded-lg border truncate ${
                              isLight
                                ? 'bg-slate-50 border-slate-200 text-slate-700'
                                : 'bg-slate-950/80 border-slate-800/80 text-slate-300'
                            }`}
                            title={getSessionEndpoint(session)}
                          >
                            {getSessionEndpoint(session)}
                          </div>

                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="inline-flex items-center gap-1.5 text-slate-400 truncate">
                              <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: group?.color || '#818cf8' }}
                              />
                              <span className="truncate" title={groupPath}>
                                {groupPath}
                              </span>
                            </span>
                            {renderStatusBadge(session)}
                          </div>
                        </div>

                        <div
                          className={`pt-2.5 border-t flex items-center justify-between gap-1 ${
                            isLight ? 'border-slate-100' : 'border-slate-800/70'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => handleConnectAndClose(session)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 cursor-pointer"
                          >
                            <Play className="w-3 h-3 fill-current" />
                            <span>{t('open_and_connect')}</span>
                          </button>

                          <div className="flex items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => handleOpenNewTabAndClose(session)}
                              className="p-1.5 rounded-md text-slate-400 hover:text-sky-300 hover:bg-slate-800/80 cursor-pointer"
                              title={t('session_manager_open_new_tab')}
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onEditSavedSession(session)}
                              className="p-1.5 rounded-md text-slate-400 hover:text-indigo-300 hover:bg-slate-800/80 cursor-pointer"
                              title={t('edit_session')}
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                            </button>
                            {onDuplicateSession && (
                              <button
                                type="button"
                                onClick={() => onDuplicateSession(session)}
                                className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800/80 cursor-pointer"
                                title={t('duplicate_session')}
                              >
                                <Copy className="w-3.5 h-3.5" />
                              </button>
                            )}
                            {onViewSessionLogs && (
                              <button
                                type="button"
                                onClick={() => onViewSessionLogs(session)}
                                className="p-1.5 rounded-md text-slate-400 hover:text-amber-300 hover:bg-slate-800/80 cursor-pointer"
                                title={t('recent_session_logs')}
                              >
                                <FileText className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => onDeleteSavedSession(session.id)}
                              className="p-1.5 rounded-md text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                              title={t('delete_session')}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>

      {/* Portaled Group Color Picker Popover */}
      {colorPickerPopover && onUpdateGroupColor && (() => {
        const targetGroup = groups.find((g) => g.id === colorPickerPopover.groupId);
        if (!targetGroup) return null;
        const left = Math.min(colorPickerPopover.x, Math.max(8, window.innerWidth - 230));
        const top = Math.min(colorPickerPopover.y, Math.max(8, window.innerHeight - 150));
        return createPortal(
          <div
            style={{ top, left }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            className={`fixed ${Z_LAYER.POPOVER} w-52 p-2.5 bg-slate-900 border border-slate-700/80 rounded-xl shadow-2xl space-y-2 text-xs text-slate-200`}
          >
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-slate-300 flex items-center gap-1.5">
                <Palette className="w-3.5 h-3.5 text-sky-400" />
                {t('group_icon_color')}
              </span>
              {targetGroup.color && (
                <button
                  type="button"
                  onClick={() => {
                    onUpdateGroupColor(targetGroup.id, undefined);
                    setColorPickerPopover(null);
                  }}
                  className="flex items-center gap-1 text-[10px] text-slate-400 hover:text-white cursor-pointer"
                  title={t('group_color_reset')}
                >
                  <RotateCcw className="w-3 h-3" />
                  {t('group_color_reset')}
                </button>
              )}
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {GROUP_COLOR_PRESETS.map((hex) => {
                const isActive = (targetGroup.color || '').toLowerCase() === hex.toLowerCase();
                return (
                  <button
                    key={hex}
                    type="button"
                    onClick={() => {
                      onUpdateGroupColor(targetGroup.id, hex);
                      setColorPickerPopover(null);
                    }}
                    className={`w-7 h-7 rounded-lg flex items-center justify-center border transition-transform hover:scale-110 cursor-pointer ${
                      isActive ? 'border-white ring-2 ring-indigo-400/70' : 'border-white/15'
                    }`}
                    style={{ backgroundColor: hex }}
                    title={hex}
                  >
                    {isActive && <Check className="w-3.5 h-3.5 text-slate-950" />}
                  </button>
                );
              })}
            </div>
            <label className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-800 cursor-pointer">
              <span className="text-[11px] text-slate-400">{t('group_color_custom')}</span>
              <input
                type="color"
                value={targetGroup.color || '#818cf8'}
                onChange={(e) => onUpdateGroupColor(targetGroup.id, e.target.value)}
                className="w-7 h-5 rounded border border-slate-700 bg-transparent cursor-pointer"
              />
            </label>
          </div>,
          document.body
        );
      })()}

      {/* Portaled Move Group Popover */}
      {moveGroupPopover && onMoveGroup && (() => {
        const sourceGroup = groups.find((g) => g.id === moveGroupPopover.groupId);
        if (!sourceGroup || sourceGroup.isDefault) return null;
        const left = Math.min(moveGroupPopover.x, Math.max(8, window.innerWidth - 250));
        const top = Math.min(moveGroupPopover.y, Math.max(8, window.innerHeight - 240));
        const validTargets = groups.filter((g) => canMoveGroup(sourceGroup.id, g.id, groups));
        const canMoveToRoot = canMoveGroup(sourceGroup.id, null, groups);
        return createPortal(
          <>
            <div
              className={`fixed inset-0 ${Z_LAYER.MODAL}`}
              onClick={() => setMoveGroupPopover(null)}
            />
            <div
              style={{ top, left }}
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              className={`fixed ${Z_LAYER.POPOVER} w-56 p-2 bg-slate-900 border border-slate-700/80 rounded-xl shadow-2xl space-y-1 text-xs text-slate-200`}
            >
              <div className="px-2 py-1 text-[11px] font-medium text-slate-300 border-b border-slate-800 flex items-center gap-1.5">
                <FolderInput className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span className="truncate">{t('move_group_to')}</span>
              </div>
              <div className="max-h-48 overflow-y-auto space-y-0.5 pt-0.5">
                {canMoveToRoot && (
                  <button
                    type="button"
                    onClick={() => {
                      onMoveGroup(sourceGroup.id, null);
                      setMoveGroupPopover(null);
                    }}
                    className="w-full flex items-center gap-1.5 px-2 py-1.5 rounded-lg hover:bg-indigo-600/25 hover:text-indigo-200 text-left text-xs text-slate-300 cursor-pointer"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                    <span className="truncate">{t('move_group_to_root')}</span>
                  </button>
                )}
                {validTargets.map((target) => (
                  <button
                    key={target.id}
                    type="button"
                    onClick={() => {
                      onMoveGroup(sourceGroup.id, target.id);
                      setExpandedGroupIds((prev) => ({ ...prev, [target.id]: true }));
                      setMoveGroupPopover(null);
                    }}
                    className="w-full flex items-center gap-1.5 px-2 py-1.5 rounded-lg hover:bg-indigo-600/25 hover:text-indigo-200 text-left text-xs text-slate-300 cursor-pointer"
                    title={getGroupFullPath(target.id, groups)}
                  >
                    <Folder
                      className={`w-3.5 h-3.5 shrink-0 ${target.color ? '' : 'text-indigo-400/80'}`}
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
            </div>
          </>,
          document.body
        );
      })()}
    </div>
  );
};
