import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  Folder,
  FolderOpen,
  File,
  FileText,
  FileCode,
  Archive,
  Image as ImageIcon,
  Terminal,
  RefreshCw,
  FolderPlus,
  FilePlus,
  UploadCloud,
  DownloadCloud,
  ArrowUpDown,
  LocateFixed,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  CornerLeftUp,
  Search,
  MoreVertical,
  Edit3,
  Trash2,
  Copy,
  Pause,
  Play,
  RotateCcw,
  X,
  Check,
  AlertCircle,
  Maximize2,
  Minimize2,
  Server,
  Save,
  HardDrive,
  ArrowLeftRight,
  ArrowRight,
  ArrowLeft,
  ExternalLink,
  MonitorDown,
  Files,
  FolderUp,
  SlidersHorizontal,
  Palette,
} from 'lucide-react';
import { openPath } from '@tauri-apps/plugin-opener';
import { startDrag } from '@crabnebula/tauri-plugin-drag';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { Session } from '../types';
import { RemoteFileInfo, RemoteDirectoryResult, FtpConfig, TransferTask } from '../types/fileManager';
import {
  detectLanguageFromFilename,
  getLanguageBadgeLabel,
  highlightEditorLines,
  computeEditorHighlightWindow,
} from '../utils/codeHighlighter';
import {
  formatPermissions,
  formatFileTime,
  formatBytes,
  formatSpeed,
  buildRemoteBreadcrumbs,
  buildLocalBreadcrumbs,
  resolveRemoteParentPath,
} from '../utils/fileManagerHelpers';

export { formatPermissions, formatFileTime };

interface FileManagerProps {
  session?: Session | null;
  terminalCwd?: string;
  onSendTerminalCommand?: (command: string) => void;
  isOpen: boolean;
  onClose?: () => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  layoutMode?: 'sidebar' | 'dock';
  showLocalFiles?: boolean;
  onToggleShowLocalFiles?: () => void;
}

// Shared transfer state across all FileManager mounts (persists across sidebar/dock mode toggles)
let globalTransfers: TransferTask[] = [];
const transferListeners = new Set<(tasks: TransferTask[]) => void>();

function updateGlobalTransfers(updater: (prev: TransferTask[]) => TransferTask[]) {
  globalTransfers = updater(globalTransfers);
  transferListeners.forEach((listener) => listener(globalTransfers));
}

// Strict transfer queue concurrency limit (prevents SSH connection storms and MaxStartups server rate-limiting)
const MAX_CONCURRENT_TRANSFERS = 2;
const pendingTransferMap = new Map<string, () => void>();

function scheduleNextTransfers() {
  const activeCount = globalTransfers.filter((t) => t.status === 'transferring').length;
  if (activeCount >= MAX_CONCURRENT_TRANSFERS) return;

  const needed = MAX_CONCURRENT_TRANSFERS - activeCount;
  const pendingTasks = globalTransfers.filter((t) => t.status === 'pending').slice(0, needed);

  for (const task of pendingTasks) {
    const executor = pendingTransferMap.get(task.taskId);
    if (executor) {
      pendingTransferMap.delete(task.taskId);
      executor();
    }
  }
}

// Module-level in-memory directory caches (prevents full reload flicker when toggling file manager)
const remoteDirCache = new Map<string, { items: RemoteFileInfo[]; timestamp: number }>();
const localDirCache = new Map<string, { items: RemoteFileInfo[]; currentPath: string; timestamp: number }>();

// Global in-memory drag context (bulletproof across WebView2 re-renders and OLE drag drop)
export interface GlobalDragPayload {
  files: RemoteFileInfo[];
  isLocal: boolean;
  timestamp: number;
}
let globalDragPayload: GlobalDragPayload | null = null;

export type ColumnKey = 'name' | 'size' | 'actions' | 'modified' | 'permissions' | 'owner' | 'group';

// Default column order: Name, Size, Actions, Modified, Permissions, Owner, Group
const DEFAULT_COLUMN_ORDER: ColumnKey[] = [
  'name',
  'size',
  'actions',
  'modified',
  'permissions',
  'owner',
  'group',
];

const DEFAULT_COLUMN_WIDTHS: Record<ColumnKey, number> = {
  name: 180,
  size: 70,
  actions: 78,
  modified: 135,
  permissions: 105,
  owner: 75,
  group: 75,
};

export const FileManager: React.FC<FileManagerProps> = ({
  session,
  terminalCwd,
  onSendTerminalCommand,
  isOpen,
  onClose,
  isFullscreen,
  onToggleFullscreen,
  layoutMode = 'sidebar',
  showLocalFiles = false,
  onToggleShowLocalFiles,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();

  // Protocol state: SFTP or FTP
  const [protocol, setProtocol] = useState<'sftp' | 'ftp'>('sftp');
  const [isProtocolMenuOpen, setIsProtocolMenuOpen] = useState(false);
  const protocolBtnRef = useRef<HTMLButtonElement>(null);
  const [protocolMenuPos, setProtocolMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const [ftpConfig, setFtpConfig] = useState<FtpConfig>({
    host: session?.host || '',
    port: 21,
    user: session?.user || '',
    password: session?.password || '',
  });
  const [ftpPortInput, setFtpPortInput] = useState<string>('21');
  const [isFtpModalOpen, setIsFtpModalOpen] = useState(false);

  // Editable SFTP connection override (allows re-editing SFTP params or using SFTP on non-SSH sessions)
  const [sftpConfig, setSftpConfig] = useState<{
    host: string;
    port: number;
    user: string;
    password: string;
    keyPath: string;
  } | null>(null);
  const [isSftpModalOpen, setIsSftpModalOpen] = useState(false);
  const [sftpDraft, setSftpDraft] = useState<{
    host: string;
    port: string;
    user: string;
    password: string;
    keyPath: string;
  }>({
    host: session?.host || '',
    port: String(session?.type === 'ssh' ? (session?.port || 22) : 22),
    user: session?.user || '',
    password: session?.password || '',
    keyPath: session?.keyPath || '',
  });

  const sessionRef = useRef(session);
  sessionRef.current = session;

  // Sync default FTP/SFTP fields when active session changes
  useEffect(() => {
    const s = sessionRef.current;
    setSftpConfig(null);
    setFtpConfig({
      host: s?.host || '',
      port: 21,
      user: s?.user || '',
      password: s?.password || '',
    });
    setFtpPortInput('21');
    setSftpDraft({
      host: s?.host || '',
      port: String(s?.type === 'ssh' ? (s?.port || 22) : 22),
      user: s?.user || '',
      password: s?.password || '',
      keyPath: s?.keyPath || '',
    });
  }, [session?.id]);

  const openFtpModal = useCallback(() => {
    setFtpPortInput(String(ftpConfig.port || 21));
    setIsFtpModalOpen(true);
  }, [ftpConfig.port]);

  const openSftpModal = useCallback(() => {
    const base = sftpConfig || {
      host: session?.host || '',
      port: session?.type === 'ssh' ? (session?.port || 22) : 22,
      user: session?.user || '',
      password: session?.password || '',
      keyPath: session?.keyPath || '',
    };
    setSftpDraft({
      host: base.host,
      port: String(base.port || 22),
      user: base.user,
      password: base.password,
      keyPath: base.keyPath,
    });
    setIsSftpModalOpen(true);
  }, [sftpConfig, session]);

  // Column reordering & resizing state (persisted in localStorage)
  const [columnOrder, setColumnOrder] = useState<ColumnKey[]>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_sftp_col_order_v2');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return DEFAULT_COLUMN_ORDER;
  });

  const [columnWidths, setColumnWidths] = useState<Record<ColumnKey, number>>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_sftp_col_widths_v2');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed === 'object' && parsed !== null) {
          return { ...DEFAULT_COLUMN_WIDTHS, ...parsed, actions: 78 };
        }
      }
    } catch {}
    return DEFAULT_COLUMN_WIDTHS;
  });

  const [draggedCol, setDraggedCol] = useState<ColumnKey | null>(null);
  const draggedColRef = useRef<ColumnKey | null>(null);
  const [dragOverCol, setDragOverCol] = useState<ColumnKey | null>(null);
  const dragOverColRef = useRef<ColumnKey | null>(null);
  const resizingColRef = useRef<{ col: ColumnKey; startX: number; startWidth: number } | null>(null);

  const saveColumnOrder = (newOrder: ColumnKey[]) => {
    setColumnOrder(newOrder);
    try {
      localStorage.setItem('aiterminal_sftp_col_order_v2', JSON.stringify(newOrder));
    } catch {}
  };

  const saveColumnWidths = (newWidths: Record<ColumnKey, number>) => {
    setColumnWidths(newWidths);
    try {
      localStorage.setItem('aiterminal_sftp_col_widths_v2', JSON.stringify(newWidths));
    } catch {}
  };

  const handleResizeMouseDown = (e: React.MouseEvent, col: ColumnKey) => {
    e.preventDefault();
    e.stopPropagation();
    resizingColRef.current = {
      col,
      startX: e.clientX,
      startWidth: columnWidths[col] || DEFAULT_COLUMN_WIDTHS[col],
    };

    const handleMouseMove = (moveEvt: MouseEvent) => {
      if (!resizingColRef.current) return;
      const delta = moveEvt.clientX - resizingColRef.current.startX;
      const newWidth = Math.max(45, resizingColRef.current.startWidth + delta);
      setColumnWidths((prev) => ({
        ...prev,
        [resizingColRef.current!.col]: newWidth,
      }));
    };

    const handleMouseUp = () => {
      if (resizingColRef.current) {
        setColumnWidths((latest) => {
          saveColumnWidths(latest);
          return latest;
        });
        resizingColRef.current = null;
      }
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  // Local Table Column reordering & resizing state (Requirement 3: Persisted in localStorage)
  const [localColumnOrder, setLocalColumnOrder] = useState<ColumnKey[]>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_local_col_order_v2');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return DEFAULT_COLUMN_ORDER;
  });

  const [localColumnWidths, setLocalColumnWidths] = useState<Record<ColumnKey, number>>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_local_col_widths_v2');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed === 'object' && parsed !== null) {
          return { ...DEFAULT_COLUMN_WIDTHS, ...parsed, actions: 78 };
        }
      }
    } catch {}
    return DEFAULT_COLUMN_WIDTHS;
  });

  const [draggedLocalCol, setDraggedLocalCol] = useState<ColumnKey | null>(null);
  const draggedLocalColRef = useRef<ColumnKey | null>(null);
  const [dragOverLocalCol, setDragOverLocalCol] = useState<ColumnKey | null>(null);
  const dragOverLocalColRef = useRef<ColumnKey | null>(null);
  const resizingLocalColRef = useRef<{ col: ColumnKey; startX: number; startWidth: number } | null>(null);

  const saveLocalColumnOrder = (newOrder: ColumnKey[]) => {
    setLocalColumnOrder(newOrder);
    try {
      localStorage.setItem('aiterminal_local_col_order_v2', JSON.stringify(newOrder));
    } catch {}
  };

  const saveLocalColumnWidths = (newWidths: Record<ColumnKey, number>) => {
    setLocalColumnWidths(newWidths);
    try {
      localStorage.setItem('aiterminal_local_col_widths_v2', JSON.stringify(newWidths));
    } catch {}
  };

  // Pointer-based column drag reordering (100% reliable across all webview environments)
  const colPointerDragRef = useRef<{
    source: 'remote' | 'local';
    col: ColumnKey;
    startX: number;
    hasMoved: boolean;
  } | null>(null);

  const handleColHeaderPointerDown = (
    e: React.PointerEvent,
    col: ColumnKey,
    source: 'remote' | 'local'
  ) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.cursor-col-resize')) return;
    e.preventDefault();
    e.stopPropagation();

    colPointerDragRef.current = {
      source,
      col,
      startX: e.clientX,
      hasMoved: false,
    };

    const handlePointerMove = (moveEvt: PointerEvent) => {
      if (!colPointerDragRef.current) return;
      if (Math.abs(moveEvt.clientX - colPointerDragRef.current.startX) > 4) {
        colPointerDragRef.current.hasMoved = true;
        if (source === 'remote') {
          draggedColRef.current = colPointerDragRef.current.col;
          setDraggedCol(colPointerDragRef.current.col);
        } else {
          draggedLocalColRef.current = colPointerDragRef.current.col;
          setDraggedLocalCol(colPointerDragRef.current.col);
        }

        const elem = document.elementFromPoint(moveEvt.clientX, moveEvt.clientY);
        const th = elem?.closest('th[data-col-key]');
        if (th) {
          const overKey = th.getAttribute('data-col-key') as ColumnKey;
          if (overKey && overKey !== colPointerDragRef.current.col) {
            if (source === 'remote') {
              dragOverColRef.current = overKey;
              setDragOverCol(overKey);
            } else {
              dragOverLocalColRef.current = overKey;
              setDragOverLocalCol(overKey);
            }
          }
        }
      }
    };

    const handlePointerUp = (upEvt: PointerEvent) => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      if (!colPointerDragRef.current) return;
      if (colPointerDragRef.current.hasMoved) {
        const elem = document.elementFromPoint(upEvt.clientX, upEvt.clientY);
        const th = elem?.closest('th[data-col-key]');
        if (th) {
          const targetKey = th.getAttribute('data-col-key') as ColumnKey;
          const fromKey = colPointerDragRef.current.col;
          if (targetKey && fromKey && targetKey !== fromKey) {
            if (source === 'remote') {
              const fromIdx = columnOrder.indexOf(fromKey);
              const toIdx = columnOrder.indexOf(targetKey);
              if (fromIdx !== -1 && toIdx !== -1) {
                const next = [...columnOrder];
                next.splice(fromIdx, 1);
                next.splice(toIdx, 0, fromKey);
                saveColumnOrder(next);
              }
            } else {
              const fromIdx = localColumnOrder.indexOf(fromKey);
              const toIdx = localColumnOrder.indexOf(targetKey);
              if (fromIdx !== -1 && toIdx !== -1) {
                const next = [...localColumnOrder];
                next.splice(fromIdx, 1);
                next.splice(toIdx, 0, fromKey);
                saveLocalColumnOrder(next);
              }
            }
          }
        }
      }
      colPointerDragRef.current = null;
      draggedColRef.current = null;
      dragOverColRef.current = null;
      draggedLocalColRef.current = null;
      dragOverLocalColRef.current = null;
      setDraggedCol(null);
      setDragOverCol(null);
      setDraggedLocalCol(null);
      setDragOverLocalCol(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
  };

  const handleLocalResizeMouseDown = (e: React.MouseEvent, col: ColumnKey) => {
    e.preventDefault();
    e.stopPropagation();
    resizingLocalColRef.current = {
      col,
      startX: e.clientX,
      startWidth: localColumnWidths[col] || DEFAULT_COLUMN_WIDTHS[col],
    };

    const handleMouseMove = (moveEvt: MouseEvent) => {
      if (!resizingLocalColRef.current) return;
      const delta = moveEvt.clientX - resizingLocalColRef.current.startX;
      const newWidth = Math.max(45, resizingLocalColRef.current.startWidth + delta);
      setLocalColumnWidths((prev) => ({
        ...prev,
        [resizingLocalColRef.current!.col]: newWidth,
      }));
    };

    const handleMouseUp = () => {
      if (resizingLocalColRef.current) {
        setLocalColumnWidths((latest) => {
          saveLocalColumnWidths(latest);
          return latest;
        });
        resizingLocalColRef.current = null;
      }
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  // Drag over states for visual drop feedback
  const [isDragOverRemote, setIsDragOverRemote] = useState(false);
  const [isDragOverLocal, setIsDragOverLocal] = useState(false);
  const [activeDraggingPane, setActiveDraggingPane] = useState<'local' | 'remote' | null>(null);
  const remoteDragCounterRef = useRef(0);
  const localDragCounterRef = useRef(0);

  // In-memory drag context (bulletproof for dual-pane drag/drop in WebView2/Tauri)
  const activeDragContextRef = useRef<GlobalDragPayload | null>(null);

  // Internal Fullscreen state (fallback when onToggleFullscreen is not passed)
  const [internalFullscreen, setInternalFullscreen] = useState(false);
  const effectiveFullscreen = isFullscreen !== undefined ? isFullscreen : internalFullscreen;
  const toggleFullscreen = () => {
    if (onToggleFullscreen) {
      onToggleFullscreen();
    } else {
      setInternalFullscreen((prev) => !prev);
    }
  };

  // Requirement 1: Fullscreen view is ALWAYS rendered in dual-pane layout (Local + Remote)
  const isDualPane = showLocalFiles || effectiveFullscreen;

  // Requirement 2: Reset internal fullscreen state whenever mode toggles to avoid unexpected lingering fullscreen
  useEffect(() => {
    setInternalFullscreen(false);
  }, [showLocalFiles, layoutMode]);

  // Keyboard navigation state
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const [focusedLocalIndex, setFocusedLocalIndex] = useState<number>(-1);
  const localTableContainerRef = useRef<HTMLDivElement>(null);

  // Remote directory browsing state
  const [currentPath, setCurrentPath] = useState<string>('~');
  const [pathInput, setPathInput] = useState<string>('~');
  const [isEditingPath, setIsEditingPath] = useState(false);
  const [files, setFiles] = useState<RemoteFileInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRemoteFiles, setSelectedRemoteFiles] = useState<RemoteFileInfo[]>([]);
  const [lastClickedRemoteIdx, setLastClickedRemoteIdx] = useState<number>(-1);
  const selectedRemoteFile = selectedRemoteFiles[0] || null;

  // Session directory path map: remembers navigated directory per session to avoid desync
  const sessionPathsRef = useRef<Record<string, string>>({});
  const prevSessionIdRef = useRef<string | undefined>(session?.id);

  // Local directory browsing state
  const [localCurrentPath, setLocalCurrentPath] = useState<string>('');
  const [localPathInput, setLocalPathInput] = useState<string>('');
  const [isEditingLocalPath, setIsEditingLocalPath] = useState(false);
  const [localFiles, setLocalFiles] = useState<RemoteFileInfo[]>([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [localErrorMessage, setLocalErrorMessage] = useState<string | null>(null);
  const [localSearchQuery, setLocalSearchQuery] = useState('');
  const [selectedLocalFiles, setSelectedLocalFiles] = useState<RemoteFileInfo[]>([]);
  const [lastClickedLocalIdx, setLastClickedLocalIdx] = useState<number>(-1);

  // Follow terminal directory toggle (persistent)
  const [followTerminalDir, setFollowTerminalDir] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_sftp_follow_cwd');
      return saved !== 'false';
    } catch {
      return true;
    }
  });

  // Transfer Queue state synchronized with global module-level store
  const [transfers, setTransfers] = useState<TransferTask[]>(() => globalTransfers);
  useEffect(() => {
    const handleUpdate = (updated: TransferTask[]) => setTransfers([...updated]);
    transferListeners.add(handleUpdate);
    return () => {
      transferListeners.delete(handleUpdate);
    };
  }, []);
  const [isTransferDrawerOpen, setIsTransferDrawerOpen] = useState(false);

  // File Editor inline saved feedback
  const [editorSavedSuccess, setEditorSavedSuccess] = useState(false);

  // References to track fresh paths in async events
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  const localCurrentPathRef = useRef(localCurrentPath);
  localCurrentPathRef.current = localCurrentPath;
  const activeRemoteLoadingRef = useRef<string | null>(null);
  const remoteLoadReqIdRef = useRef<number>(0);
  const prevConnSignatureRef = useRef<string>('');
  const lastFollowedCwdRef = useRef<string | null>(null);

  // File Editor state
  const [editingFile, setEditingFile] = useState<{
    path: string;
    name: string;
    content: string;
    originalContent: string;
    saving: boolean;
  } | null>(null);
  const [editorSearchQuery, setEditorSearchQuery] = useState('');
  const [isEditorSearchOpen, setIsEditorSearchOpen] = useState(false);
  const [editorMatchCase, setEditorMatchCase] = useState(false);
  const [editorCurrentMatchIdx, setEditorCurrentMatchIdx] = useState(0);
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editorLineNumbersRef = useRef<HTMLDivElement | null>(null);
  const editorHighlightRef = useRef<HTMLPreElement | null>(null);
  const [editorSyntaxEnabled, setEditorSyntaxEnabled] = useState(true);
  const EDITOR_LINE_HEIGHT = 18;
  const EDITOR_VIRTUAL_THRESHOLD = 400;
  const EDITOR_OVERSCAN = 80;
  const [editorViewport, setEditorViewport] = useState<{ startLine: number; endLine: number }>({
    startLine: 0,
    endLine: 200,
  });
  const editorViewportRef = useRef<{ startLine: number; endLine: number }>({
    startLine: 0,
    endLine: 200,
  });
  const lastOpenedEditorPathRef = useRef<string | null>(null);

  const fileLines = useMemo(() => {
    return (editingFile?.content ?? '').split('\n');
  }, [editingFile?.content]);

  // Reset virtualized editor window only when opening a different file
  useEffect(() => {
    const curPath = editingFile?.path ?? null;
    if (!curPath) {
      lastOpenedEditorPathRef.current = null;
      return;
    }
    if (curPath !== lastOpenedEditorPathRef.current) {
      lastOpenedEditorPathRef.current = curPath;
      const next = computeEditorHighlightWindow(
        fileLines.length,
        0,
        720,
        EDITOR_LINE_HEIGHT,
        EDITOR_OVERSCAN
      );
      editorViewportRef.current = next;
      setEditorViewport(next);
    }
  }, [editingFile?.path, fileLines.length]);

  const updateEditorViewportForScroll = useCallback(
    (scrollTop: number, clientHeight: number, force: boolean = false) => {
      const total = fileLines.length;
      if (total <= EDITOR_VIRTUAL_THRESHOLD) return;
      const safeH = clientHeight > 0 ? clientHeight : 720;
      const visStart = Math.max(0, Math.floor(scrollTop / EDITOR_LINE_HEIGHT));
      const visEnd = Math.min(total, visStart + Math.max(20, Math.ceil(safeH / EDITOR_LINE_HEIGHT)));
      const cur = editorViewportRef.current;
      // Only shift the rendered slice when scrolling nears the overscan buffer edge
      const nearTopEdge = cur.startLine > 0 && visStart < cur.startLine + 24;
      const nearBottomEdge = cur.endLine < total && visEnd > cur.endLine - 24;
      if (force || nearTopEdge || nearBottomEdge || cur.endLine > total) {
        const next = computeEditorHighlightWindow(
          total,
          scrollTop,
          safeH,
          EDITOR_LINE_HEIGHT,
          EDITOR_OVERSCAN
        );
        if (next.startLine !== cur.startLine || next.endLine !== cur.endLine) {
          editorViewportRef.current = next;
          setEditorViewport(next);
        }
      }
    },
    [fileLines.length]
  );

  const editorRenderRange = useMemo(() => {
    const total = fileLines.length;
    if (total <= EDITOR_VIRTUAL_THRESHOLD) {
      return { startLine: 0, endLine: total };
    }
    const startLine = Math.min(Math.max(0, editorViewport.startLine), total);
    const endLine = Math.min(Math.max(startLine, editorViewport.endLine), total);
    return { startLine, endLine };
  }, [fileLines.length, editorViewport]);

  // Keep syntax backdrop and gutter pixel-locked to textarea scroll after virtual slice shifts
  useLayoutEffect(() => {
    const ta = editorTextareaRef.current;
    if (!ta) return;
    if (editorHighlightRef.current) {
      editorHighlightRef.current.scrollTop = ta.scrollTop;
      editorHighlightRef.current.scrollLeft = ta.scrollLeft;
    }
    if (editorLineNumbersRef.current) {
      editorLineNumbersRef.current.scrollTop = ta.scrollTop;
    }
  }, [editorRenderRange.startLine, editorRenderRange.endLine, editorSyntaxEnabled]);

  const editorDetectedLang = useMemo(() => {
    return detectLanguageFromFilename(
      editingFile?.name || editingFile?.path || '',
      editingFile?.content
    );
  }, [editingFile?.name, editingFile?.path, editingFile?.content]);

  const editorHighlightedContent = useMemo(() => {
    if (!editingFile || !editorSyntaxEnabled) return null;
    const slice = fileLines.slice(editorRenderRange.startLine, editorRenderRange.endLine);
    return highlightEditorLines(
      slice,
      editorDetectedLang,
      isEditorSearchOpen ? editorSearchQuery : undefined,
      editorMatchCase,
      editorRenderRange.startLine
    );
  }, [
    editingFile,
    editorSyntaxEnabled,
    fileLines,
    editorRenderRange.startLine,
    editorRenderRange.endLine,
    editorDetectedLang,
    isEditorSearchOpen,
    editorSearchQuery,
    editorMatchCase,
  ]);

  const editorMatches = useMemo(() => {
    const content = editingFile?.content;
    if (!content || !editorSearchQuery) return [];
    const query = editorMatchCase ? editorSearchQuery : editorSearchQuery.toLowerCase();
    const target = editorMatchCase ? content : content.toLowerCase();
    const result: { start: number; end: number; line: number }[] = [];
    let pos = 0;
    while ((pos = target.indexOf(query, pos)) !== -1) {
      const line = content.substring(0, pos).split('\n').length;
      result.push({ start: pos, end: pos + query.length, line });
      pos += query.length || 1;
    }
    return result;
  }, [editingFile?.content, editorSearchQuery, editorMatchCase]);

  const handleNavigateMatch = useCallback((index: number) => {
    if (!editorMatches.length || !editorTextareaRef.current) return;
    const boundedIndex = (index + editorMatches.length) % editorMatches.length;
    setEditorCurrentMatchIdx(boundedIndex);
    const match = editorMatches[boundedIndex];
    if (match) {
      editorTextareaRef.current.focus();
      editorTextareaRef.current.setSelectionRange(match.start, match.end);
      const targetScroll = Math.max(0, (match.line - 5) * EDITOR_LINE_HEIGHT);
      editorTextareaRef.current.scrollTop = targetScroll;
      updateEditorViewportForScroll(targetScroll, editorTextareaRef.current.clientHeight, true);
      if (editorLineNumbersRef.current) {
        editorLineNumbersRef.current.scrollTop = targetScroll;
      }
      if (editorHighlightRef.current) {
        editorHighlightRef.current.scrollTop = targetScroll;
        editorHighlightRef.current.scrollLeft = editorTextareaRef.current.scrollLeft;
      }
    }
  }, [editorMatches, updateEditorViewportForScroll]);

  // Dialog states (New folder, New file, Rename, Delete confirmation)
  const [promptDialog, setPromptDialog] = useState<{
    type: 'new_folder' | 'new_file' | 'rename' | 'delete';
    title: string;
    value: string;
    targetPath?: string;
    targetPaths?: string[];
    isDir?: boolean;
    isLocal?: boolean;
  } | null>(null);

  // Context Menu state
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    file?: RemoteFileInfo | null;
    isLocal: boolean;
  } | null>(null);

  // Toast message
  const [toast, setToast] = useState<string | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }, []);

  const toggleFollowCwd = () => {
    setFollowTerminalDir((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('aiterminal_sftp_follow_cwd', String(next));
      } catch {}
      return next;
    });
  };

  const buildBackendSession = useCallback(
    (overrideSftp?: {
      host: string;
      port: number;
      user: string;
      password: string;
      keyPath: string;
    } | null) => {
      const effectiveOverride = overrideSftp !== undefined ? overrideSftp : sftpConfig;
      if (effectiveOverride && effectiveOverride.host.trim()) {
        return {
          id: session ? `${session.id}-sftp-custom` : 'custom-sftp',
          name: session?.name || effectiveOverride.host.trim(),
          session_type: 'ssh',
          host: effectiveOverride.host.trim(),
          port: effectiveOverride.port || 22,
          user: effectiveOverride.user.trim() || null,
          password: effectiveOverride.password || null,
          key_path: effectiveOverride.keyPath.trim() || null,
          jump_host: session?.jumpHost || null,
          ssh_algorithms: session?.sshAlgorithms || 'legacy',
        };
      }
      if (!session || session.type !== 'ssh') return null;
      return {
        id: session.id,
        name: session.name || session.id,
        session_type: session.type,
        host: session.host || null,
        port: session.port || 22,
        user: session.user || null,
        password: session.password || null,
        key_path: session.keyPath || null,
        jump_host: session.jumpHost || null,
        ssh_algorithms: session.sshAlgorithms || 'legacy',
        proxy_command: session.proxyCommand || null,
        managed_key_id: session.managedKeyId || null,
        totp_entry_id: session.totpEntryId || null,
      };
    },
    [session, sftpConfig]
  );

  const getBackendSession = useCallback(() => buildBackendSession(), [buildBackendSession]);

  // Load Remote Directory (with in-memory cache to prevent reloading flicker on toggle)
  const loadRemoteDirectory = useCallback(
    async (
      dirPath: string,
      force = false,
      override?: {
        protocol?: 'sftp' | 'ftp';
        ftpConfig?: FtpConfig;
        silentOnAccessError?: boolean;
        _retried?: boolean;
        sftpConfig?: {
          host: string;
          port: number;
          user: string;
          password: string;
          keyPath: string;
        } | null;
      }
    ) => {
      const activeProtocol = override?.protocol ?? protocol;
      const activeFtp = override?.ftpConfig ?? ftpConfig;
      const activeSftp = override && 'sftpConfig' in override ? override.sftpConfig : sftpConfig;
      const sess = buildBackendSession(activeSftp);

      if (!sess && activeProtocol === 'sftp') {
        setErrorMessage(t('sftp_requires_ssh_session'));
        setFiles([]);
        return;
      }
      if (!session && activeProtocol !== 'ftp' && !sess) return;

      // Defer automatic SFTP probing until the parent SSH session reaches `connected` state
      // so we never fire premature unauthenticated probes on the initial mount tick or hit
      // sshd MaxStartups rate limits before interactive credentials have been supplied.
      if (
        !force &&
        activeProtocol === 'sftp' &&
        !activeSftp &&
        session?.type === 'ssh' &&
        session.connectionStatus !== 'connected'
      ) {
        setLoading(session.connectionStatus === 'connecting');
        setErrorMessage(null);
        return;
      }

      if (activeRemoteLoadingRef.current === dirPath && !force) {
        return;
      }

      const cacheTarget =
        activeProtocol === 'ftp'
          ? `${activeFtp.host}:${activeFtp.port}:${activeFtp.user || ''}`
          : `${sess?.host || session?.id || 'host'}:${sess?.port || 22}:${sess?.user || ''}`;
      const cacheKey = `${activeProtocol}:${cacheTarget}:${dirPath}`;
      if (force) {
        remoteDirCache.delete(cacheKey);
      }
      const cached = remoteDirCache.get(cacheKey);

      // Instantly serve cached directory if available and not forced (before setting loading lock)
      if (cached && !force) {
        setFiles(cached.items);
        setCurrentPath(dirPath);
        setPathInput(dirPath);
        if (Date.now() - cached.timestamp < 30000) {
          return;
        }
      }

      activeRemoteLoadingRef.current = dirPath;
      const reqId = ++remoteLoadReqIdRef.current;

      setLoading(!cached);
      setErrorMessage(null);
      try {
        const res = await invoke<RemoteDirectoryResult>('list_remote_directory', {
          session: sess,
          ftpConfig: activeProtocol === 'ftp' ? activeFtp : null,
          path: dirPath,
          protocol: activeProtocol,
          force,
        });
        if (reqId !== remoteLoadReqIdRef.current) return;
        if (res.items.length > 0 || (res.current_path && res.current_path !== '~')) {
          remoteDirCache.set(cacheKey, { items: res.items, timestamp: Date.now() });
        }
        setFiles(res.items);
        setCurrentPath(res.current_path || dirPath);
        setPathInput(res.current_path || dirPath);
      } catch (err: any) {
        if (reqId !== remoteLoadReqIdRef.current) return;
        const msg = typeof err === 'string' ? err : err?.message || String(err);
        const lowerMsg = msg.toLowerCase();
        const isPermissionOrNotFound =
          lowerMsg.includes('permission denied') ||
          lowerMsg.includes('no such file') ||
          lowerMsg.includes('cannot find the path') ||
          lowerMsg.includes('not a directory') ||
          msg.includes('权限不够') ||
          msg.includes('权限不足') ||
          msg.includes('拒绝访问') ||
          msg.includes('没有那个文件或目录') ||
          msg.includes('不是目录');
        if (override?.silentOnAccessError && isPermissionOrNotFound) {
          // Terminal CWD auto-follow landed on a path inaccessible to the outer SFTP account
          // (e.g. `/root` after `su` or a container path after `docker exec`): silently keep
          // the current SFTP directory instead of replacing the file list with an error box.
          return;
        }
        if (dirPath !== '~' && isPermissionOrNotFound) {
          // Auto fallback to home directory "~"
          activeRemoteLoadingRef.current = null;
          loadRemoteDirectory('~', true, override);
          return;
        }
        const isTransientConnectError =
          lowerMsg.includes('kex_exchange_identification') ||
          lowerMsg.includes('connection reset') ||
          lowerMsg.includes('connection closed') ||
          lowerMsg.includes('timed out') ||
          lowerMsg.includes('broken pipe') ||
          lowerMsg.includes('transport') ||
          lowerMsg.includes('eof');
        if (
          activeProtocol === 'sftp' &&
          session?.type === 'ssh' &&
          session.connectionStatus === 'connected' &&
          isTransientConnectError &&
          !override?._retried
        ) {
          // One-shot silent recovery for transient post-login sshd MaxStartups / TCP reset bursts
          activeRemoteLoadingRef.current = null;
          setTimeout(() => {
            if (reqId === remoteLoadReqIdRef.current) {
              loadRemoteDirectoryRef.current(dirPath, true, {
                ...override,
                _retried: true,
              });
            }
          }, 700);
          return;
        }
        setErrorMessage(msg);
      } finally {
        if (reqId === remoteLoadReqIdRef.current) {
          activeRemoteLoadingRef.current = null;
          setLoading(false);
        }
      }
    },
    [session, buildBackendSession, protocol, ftpConfig, sftpConfig, t]
  );

  // Load Local Directory (with in-memory cache)
  const loadLocalDirectory = useCallback(async (dirPath?: string, force = false) => {
    const targetPath = dirPath && dirPath.trim() ? dirPath.trim() : null;
    const cacheKey = targetPath || '__default__';
    if (force) {
      localDirCache.delete(cacheKey);
    }
    const cached = localDirCache.get(cacheKey);

    if (cached && !force) {
      setLocalFiles(cached.items);
      setLocalCurrentPath(cached.currentPath);
      setLocalPathInput(cached.currentPath);
      if (Date.now() - cached.timestamp < 30000) {
        return;
      }
    }

    setLocalLoading(!cached);
    setLocalErrorMessage(null);
    try {
      const res = await invoke<RemoteDirectoryResult>('list_local_directory', {
        path: targetPath,
      });
      localDirCache.set(cacheKey, { items: res.items, currentPath: res.current_path, timestamp: Date.now() });
      setLocalFiles(res.items);
      setLocalCurrentPath(res.current_path);
      setLocalPathInput(res.current_path);
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      setLocalErrorMessage(msg);
    } finally {
      setLocalLoading(false);
    }
  }, []);

  const loadRemoteDirectoryRef = useRef(loadRemoteDirectory);
  loadRemoteDirectoryRef.current = loadRemoteDirectory;
  const loadLocalDirectoryRef = useRef(loadLocalDirectory);
  loadLocalDirectoryRef.current = loadLocalDirectory;

  // Session switching tracking: switch file manager directory when user changes active session tab
  useEffect(() => {
    const curSession = sessionRef.current;
    if (!curSession?.id) return;
    if (prevSessionIdRef.current !== curSession.id) {
      if (prevSessionIdRef.current) {
        sessionPathsRef.current[prevSessionIdRef.current] = currentPathRef.current;
      }
      prevSessionIdRef.current = curSession.id;

      const targetPath = sessionPathsRef.current[curSession.id] || '~';
      setCurrentPath(targetPath);
      setPathInput(targetPath);
      setFiles([]);
      setSelectedRemoteFiles([]);
      setErrorMessage(null);
      if (curSession.type === 'ssh' && curSession.connectionStatus === 'connecting') {
        setLoading(true);
      }

      if (isOpen) {
        loadRemoteDirectory(targetPath);
      }
    }
  }, [session?.id, isOpen, loadRemoteDirectory]);

  // Keep sessionPathsRef in sync with currentPath
  useEffect(() => {
    if (session?.id && currentPath) {
      sessionPathsRef.current[session.id] = currentPath;
    }
  }, [session?.id, currentPath]);

  // Initial load
  useEffect(() => {
    if (isOpen) {
      loadRemoteDirectoryRef.current(currentPathRef.current);
      if (isDualPane) {
        loadLocalDirectoryRef.current(localCurrentPathRef.current || undefined);
      }
    }
  }, [isOpen, protocol, isDualPane]);

  // Auto-recover SFTP directory listing once SSH finishes connecting or interactive login credentials arrive
  const sessionId = session?.id;
  const sessionType = session?.type;
  const sessionConnStatus = session?.connectionStatus;
  const sessionUser = session?.user;
  const sessionHasPassword = Boolean(session?.password);
  const sessionKeyPath = session?.keyPath;
  const sessionManagedKeyId = session?.managedKeyId;
  const sessionProxyCommand = session?.proxyCommand;

  useEffect(() => {
    if (!isOpen || protocol !== 'sftp' || !sessionId || sessionType !== 'ssh') return;
    if (sessionConnStatus !== 'connected') return;
    const sig = `${sessionId}|${sessionConnStatus}|${sessionUser || ''}|${sessionHasPassword ? '1' : '0'}|${sessionKeyPath || ''}|${sessionManagedKeyId || ''}|${sessionProxyCommand || ''}`;
    if (prevConnSignatureRef.current !== sig) {
      prevConnSignatureRef.current = sig;
      activeRemoteLoadingRef.current = null;
      remoteDirCache.clear();
      // Stagger initial post-connect SFTP listing slightly (220ms) so it does not collide
      // head-on with the SSH PTY + RemoteStatusBar + completion prewarm handshake burst.
      setLoading(true);
      setErrorMessage(null);
      const timer = window.setTimeout(() => {
        loadRemoteDirectory(currentPathRef.current || '~', true);
      }, 220);
      return () => window.clearTimeout(timer);
    }
  }, [
    isOpen,
    protocol,
    sessionId,
    sessionType,
    sessionConnStatus,
    sessionUser,
    sessionHasPassword,
    sessionKeyPath,
    sessionManagedKeyId,
    sessionProxyCommand,
    loadRemoteDirectory,
  ]);

  // Follow terminal directory if enabled (skip overwriting switch storage paths like flash:/)
  useEffect(() => {
    if (!isOpen || !followTerminalDir || !terminalCwd || terminalCwd === '~') return;
    if (/^[a-zA-Z0-9#_-]+:/.test(currentPathRef.current || '')) return;
    if (terminalCwd !== lastFollowedCwdRef.current) {
      lastFollowedCwdRef.current = terminalCwd;
      loadRemoteDirectory(terminalCwd, false, { silentOnAccessError: true });
    }
  }, [isOpen, followTerminalDir, terminalCwd, loadRemoteDirectory]);

  // Listen for transfer progress events
  const scheduleNextTransfersRef = useRef(scheduleNextTransfers);
  scheduleNextTransfersRef.current = scheduleNextTransfers;
  const startUploadTaskRef = useRef<(localFile: RemoteFileInfo, customRemoteDest?: string) => Promise<void>>(
    async () => {}
  );

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<any>('file-transfer-progress', (event) => {
      if (disposed) return;
      const payload = event.payload;
      if (!payload || !payload.task_id) return;

      updateGlobalTransfers((prev) => {
        const idx = prev.findIndex((t) => t.taskId === payload.task_id);
        const updatedTask: TransferTask = {
          taskId: payload.task_id,
          sessionId: payload.session_id,
          remotePath: payload.remote_path,
          localPath: payload.local_path,
          direction: payload.direction,
          protocol: payload.protocol,
          transferredBytes: payload.transferred_bytes,
          totalBytes: payload.total_bytes,
          speedBps: payload.speed_bps,
          percentage: payload.percentage,
          status: payload.status,
          error: payload.error,
          startedAt: idx >= 0 ? prev[idx].startedAt : Date.now(),
          isDir: idx >= 0 ? prev[idx].isDir : undefined,
        };

        if (idx >= 0) {
          const newArr = [...prev];
          newArr[idx] = updatedTask;
          return newArr;
        } else {
          return [updatedTask, ...prev];
        }
      });

      if (['completed', 'error', 'cancelled'].includes(payload.status)) {
        scheduleNextTransfersRef.current();
      }

      // Auto-refresh immediately when transfer completes or cancels (so cleaned .ait_part disappears)
      if (payload.status === 'completed' || payload.status === 'cancelled') {
        remoteDirCache.clear();
        localDirCache.clear();
        loadRemoteDirectoryRef.current(currentPathRef.current, true);
        loadLocalDirectoryRef.current(localCurrentPathRef.current, true);
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  // Listen for OS native file drag-and-drop into Tauri window via Tauri v2 onDragDropEvent
  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    try {
      const webview = getCurrentWebview();
      webview.onDragDropEvent((event) => {
        if (disposed) return;
        const payload = event.payload;
        if (payload.type === 'over' || payload.type === 'enter') {
          setIsDragOverRemote(true);
        } else if (payload.type === 'leave') {
          setIsDragOverRemote(false);
          setIsDragOverLocal(false);
        } else if (payload.type === 'drop') {
          setIsDragOverRemote(false);
          setIsDragOverLocal(false);
          const paths: string[] = payload.paths || [];
          if (paths.length > 0) {
            paths.forEach((p) => {
              const fileName = p.replace(/\\/g, '/').split('/').pop() || 'uploaded_file';
              startUploadTaskRef.current({
                name: fileName,
                path: p,
                is_dir: false,
                is_symlink: false,
                size: 0,
                modified: 0,
                permissions: '-rw-r--r--',
                owner: 'local',
                group: 'local',
              });
            });
          }
        }
      }).then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      }).catch((e) => {
        console.warn('onDragDropEvent registration failed:', e);
      });
    } catch (e) {
      console.warn('getCurrentWebview failed:', e);
    }

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [isOpen]);

  // Remote Breadcrumbs: supports POSIX '/' roots and network switch storage roots (e.g. 'flash:/', 'slot1#flash:/')
  const breadcrumbSegments = useMemo(() => buildRemoteBreadcrumbs(currentPath), [currentPath]);

  // Local Breadcrumbs
  const localBreadcrumbSegments = useMemo(
    () => buildLocalBreadcrumbs(localCurrentPath),
    [localCurrentPath]
  );

  // Navigate up one remote directory level (supports both POSIX '/' and switch storage roots like 'flash:/')
  const handleRemoteGoUp = () => {
    const parent = resolveRemoteParentPath(currentPath);
    if (parent !== null) {
      loadRemoteDirectory(parent);
    }
  };

  const handleLocalGoUp = () => {
    const normalized = localCurrentPath.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normalized || normalized === '/' || /^[A-Za-z]:$/.test(normalized)) return;
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash <= 0) {
      loadLocalDirectory('/');
    } else {
      const parent = normalized.substring(0, lastSlash);
      loadLocalDirectory(parent.endsWith(':') ? parent + '/' : parent);
    }
  };

  const handleRemoteRefresh = () => {
    activeRemoteLoadingRef.current = null;
    remoteDirCache.clear();
    const target = currentPathRef.current?.trim() || '~';
    loadRemoteDirectory(target, true);
  };

  const handleLocalRefresh = () => {
    localDirCache.clear();
    loadLocalDirectory(localCurrentPathRef.current, true);
  };

  // Resumable Download (Remote -> Local)
  const startDownloadTask = async (remoteFile: RemoteFileInfo, customLocalDest?: string) => {
    try {
      let localDest = customLocalDest;
      if (!localDest) {
        localDest = (await invoke<string | null>('pick_local_save_path', {
          defaultName: remoteFile.name,
          isDir: remoteFile.is_dir,
        })) || undefined;
      }
      if (!localDest) return;

      const taskId = `dl_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const sess = getBackendSession();

      const newTask: TransferTask = {
        taskId,
        sessionId: session?.id || 'remote',
        remotePath: remoteFile.path,
        localPath: localDest!,
        direction: 'download',
        protocol,
        transferredBytes: 0,
        totalBytes: remoteFile.size,
        speedBps: 0,
        percentage: 0,
        status: 'pending',
        startedAt: Date.now(),
        isDir: remoteFile.is_dir,
      };

      const executor = () => {
        updateGlobalTransfers((prev) =>
          prev.map((t) => (t.taskId === taskId ? { ...t, status: 'transferring' } : t))
        );
        invoke('start_file_download', {
          taskId,
          session: sess,
          ftpConfig: protocol === 'ftp' ? ftpConfig : null,
          remotePath: remoteFile.path,
          localPath: localDest,
          resume: true,
          protocol,
          isDir: remoteFile.is_dir,
        }).catch((err) => {
          const errMsg = typeof err === 'string' ? err : err?.message || String(err);
          updateGlobalTransfers((prev) =>
            prev.map((t) => (t.taskId === taskId ? { ...t, status: 'error', error: errMsg } : t))
          );
          setIsTransferDrawerOpen(true);
          scheduleNextTransfers();
        });
      };

      pendingTransferMap.set(taskId, executor);
      updateGlobalTransfers((prev) => [newTask, ...prev]);
      setIsTransferDrawerOpen(true);
      scheduleNextTransfers();
    } catch (err: any) {
      const errMsg = typeof err === 'string' ? err : err?.message || String(err);
      showToast(errMsg);
    }
  };

  // Resumable Upload (Local -> Remote)
  const startUploadTask = async (localFile: RemoteFileInfo, customRemoteDest?: string) => {
    try {
      let remoteDest = customRemoteDest;
      if (!remoteDest) {
        remoteDest = currentPath.endsWith('/')
          ? `${currentPath}${localFile.name}`
          : `${currentPath}/${localFile.name}`;
      }

      const taskId = `up_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const sess = getBackendSession();

      const newTask: TransferTask = {
        taskId,
        sessionId: session?.id || 'remote',
        remotePath: remoteDest!,
        localPath: localFile.path,
        direction: 'upload',
        protocol,
        transferredBytes: 0,
        totalBytes: localFile.size,
        speedBps: 0,
        percentage: 0,
        status: 'pending',
        startedAt: Date.now(),
        isDir: localFile.is_dir,
      };

      const executor = () => {
        updateGlobalTransfers((prev) =>
          prev.map((t) => (t.taskId === taskId ? { ...t, status: 'transferring' } : t))
        );
        invoke('start_file_upload', {
          taskId,
          session: sess,
          ftpConfig: protocol === 'ftp' ? ftpConfig : null,
          localPath: localFile.path,
          remotePath: remoteDest,
          resume: true,
          protocol,
          isDir: localFile.is_dir,
        }).catch((err) => {
          const errMsg = typeof err === 'string' ? err : err?.message || String(err);
          updateGlobalTransfers((prev) =>
            prev.map((t) => (t.taskId === taskId ? { ...t, status: 'error', error: errMsg } : t))
          );
          setIsTransferDrawerOpen(true);
          scheduleNextTransfers();
        });
      };

      pendingTransferMap.set(taskId, executor);
      updateGlobalTransfers((prev) => [newTask, ...prev]);
      setIsTransferDrawerOpen(true);
      scheduleNextTransfers();
    } catch (err: any) {
      const errMsg = typeof err === 'string' ? err : err?.message || String(err);
      showToast(errMsg);
    }
  };
  startUploadTaskRef.current = startUploadTask;

  // Requirement 7: Batch multi-file transfer (supports files and folders)
  const handleDownloadBatch = async () => {
    if (selectedRemoteFiles.length === 0) return;
    if (selectedRemoteFiles.length === 1) {
      startDownloadTask(selectedRemoteFiles[0]);
      return;
    }
    const destDir = (await invoke<string | null>('pick_local_save_path', {
      defaultName: 'downloads',
      isDir: true,
    })) || undefined;
    if (!destDir) return;
    const sep = destDir.includes('/') ? '/' : '\\';
    selectedRemoteFiles.forEach((f) => {
      const target = destDir.endsWith(sep) ? `${destDir}${f.name}` : `${destDir}${sep}${f.name}`;
      startDownloadTask(f, target);
    });
  };

  const handleUploadBatch = () => {
    if (selectedLocalFiles.length === 0) return;
    selectedLocalFiles.forEach((f) => startUploadTask(f));
  };

  const cleanupPartialTaskData = (task: TransferTask) => {
    const sess = getBackendSession();
    invoke('cleanup_partial_transfer', {
      session: sess,
      remotePath: task.remotePath,
      localPath: task.localPath,
      direction: task.direction,
      isDir: Boolean(task.isDir),
    })
      .then(() => {
        remoteDirCache.clear();
        localDirCache.clear();
        loadRemoteDirectoryRef.current(currentPathRef.current, true);
        if (isDualPane) {
          loadLocalDirectoryRef.current(localCurrentPathRef.current, true);
        }
      })
      .catch(() => {});
  };

  const handleCancelTask = (task: TransferTask) => {
    const wasRunning = task.status === 'transferring';
    pendingTransferMap.delete(task.taskId);
    invoke('cancel_file_transfer', { taskId: task.taskId }).catch(() => {});
    updateGlobalTransfers((prev) =>
      prev.map((item) =>
        item.taskId === task.taskId
          ? { ...item, status: 'cancelled', transferredBytes: 0, percentage: 0, speedBps: 0 }
          : item
      )
    );
    // Running tasks clean up `.ait_part` inside the backend cancel handler once the stream closes;
    // paused or queued tasks are no longer active in Rust so clean up their `.ait_part` directly.
    if (!wasRunning) {
      cleanupPartialTaskData(task);
    }
    scheduleNextTransfers();
  };

  const handlePauseTask = (taskId: string) => {
    pendingTransferMap.delete(taskId);
    invoke('pause_file_transfer', { taskId }).catch(() => {});
    updateGlobalTransfers((prev) =>
      prev.map((t) => (t.taskId === taskId ? { ...t, status: 'paused', speedBps: 0 } : t))
    );
    scheduleNextTransfers();
  };

  const handleRemoveTask = (task: TransferTask) => {
    pendingTransferMap.delete(task.taskId);
    if (task.status === 'transferring' || task.status === 'pending') {
      invoke('cancel_file_transfer', { taskId: task.taskId }).catch(() => {});
    }
    // Removing a paused or failed record also cleans up any unfinished `.ait_part` temp file,
    // while removing a completed/cancelled record strictly removes the history entry only.
    if (task.status === 'paused' || task.status === 'error') {
      cleanupPartialTaskData(task);
    }
    updateGlobalTransfers((prev) => prev.filter((item) => item.taskId !== task.taskId));
    scheduleNextTransfers();
  };

  const handleResumeOrRetryTask = (task: TransferTask) => {
    // Replace the paused/errored card in place instead of spawning duplicate entries
    pendingTransferMap.delete(task.taskId);
    updateGlobalTransfers((prev) => prev.filter((item) => item.taskId !== task.taskId));
    if (task.direction === 'download') {
      startDownloadTask(
        {
          name: task.remotePath.split('/').pop() || '',
          path: task.remotePath,
          is_dir: Boolean(task.isDir),
          is_symlink: false,
          size: task.totalBytes,
          modified: 0,
          permissions: task.isDir ? 'drwxr-xr-x' : '-rw-r--r--',
          owner: '',
          group: '',
        },
        task.localPath
      );
    } else {
      startUploadTask(
        {
          name: task.localPath.split(/[/\\]/).pop() || '',
          path: task.localPath,
          is_dir: Boolean(task.isDir),
          is_symlink: false,
          size: task.totalBytes,
          modified: 0,
          permissions: task.isDir ? 'drwxr-xr-x' : '-rw-r--r--',
          owner: '',
          group: '',
        },
        task.remotePath
      );
    }
  };
  // Pointer-based Dual-Pane File Drag & Drop (100% reliable, zero OLE interference)
  const [activePointerDrag, setActivePointerDrag] = useState<{
    source: 'remote' | 'local';
    files: RemoteFileInfo[];
    cursorX: number;
    cursorY: number;
    targetPane: 'remote' | 'local' | null;
    targetFolder: string | null;
  } | null>(null);

  const stagedRemoteFilesRef = useRef<Map<string, string>>(new Map());

  const pointerDragInfoRef = useRef<{
    startX: number;
    startY: number;
    source: 'remote' | 'local';
    files: RemoteFileInfo[];
    isDragging: boolean;
    targetPane: 'remote' | 'local' | null;
    targetFolder: string | null;
  } | null>(null);

  const handleFileRowPointerDown = (
    e: React.PointerEvent<HTMLTableRowElement>,
    file: RemoteFileInfo,
    source: 'remote' | 'local'
  ) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, input, a, svg, [data-native-drag]')) return;
    if (file.name === '..' || file.name === '.') return;

    const startX = e.clientX;
    const startY = e.clientY;
    const selectedFiles = source === 'remote' ? selectedRemoteFiles : selectedLocalFiles;
    const dragFiles = selectedFiles.some((f) => f.path === file.path)
      ? selectedFiles
      : [file];

    pointerDragInfoRef.current = {
      startX,
      startY,
      source,
      files: dragFiles,
      isDragging: false,
      targetPane: null,
      targetFolder: null,
    };

    let dragStyleEl: HTMLStyleElement | null = null;

    const handlePointerMove = (moveEvt: PointerEvent) => {
      const deltaX = moveEvt.clientX - startX;
      const deltaY = moveEvt.clientY - startY;

      if (!pointerDragInfoRef.current?.isDragging) {
        if (Math.hypot(deltaX, deltaY) > 5) {
          if (pointerDragInfoRef.current) {
            pointerDragInfoRef.current.isDragging = true;
          }
          if (!dragStyleEl) {
            dragStyleEl = document.createElement('style');
            dragStyleEl.id = 'aiterminal-drag-cursor-style';
            document.head.appendChild(dragStyleEl);
          }
        } else {
          return;
        }
      }

      // Detect target pane and hovered subfolder using elementFromPoint
      const el = document.elementFromPoint(moveEvt.clientX, moveEvt.clientY);
      const paneEl = el?.closest('[data-pane]') as HTMLElement | null;
      const paneType = paneEl?.getAttribute('data-pane') as 'remote' | 'local' | null;

      let targetPane: 'remote' | 'local' | null = null;
      if (source === 'local' && paneType === 'remote') {
        targetPane = 'remote';
      } else if (source === 'remote' && paneType === 'local') {
        targetPane = 'local';
      }

      const folderRow = el?.closest('[data-folder-path]') as HTMLElement | null;
      const targetFolder = targetPane ? folderRow?.getAttribute('data-folder-path') || null : null;

      if (pointerDragInfoRef.current) {
        pointerDragInfoRef.current.targetPane = targetPane;
        pointerDragInfoRef.current.targetFolder = targetFolder;
      }

      // Update cursor style: native 'copy' cursor with '+' icon when hovering over valid target pane
      if (dragStyleEl) {
        dragStyleEl.textContent = targetPane
          ? '* { cursor: copy !important; user-select: none !important; }'
          : '* { cursor: not-allowed !important; user-select: none !important; }';
      }

      setActivePointerDrag({
        source,
        files: dragFiles,
        cursorX: moveEvt.clientX,
        cursorY: moveEvt.clientY,
        targetPane,
        targetFolder,
      });
    };

    const handlePointerUp = (upEvt: PointerEvent) => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      if (dragStyleEl) {
        dragStyleEl.remove();
        dragStyleEl = null;
      }
      document.getElementById('aiterminal-drag-cursor-style')?.remove();

      const dragInfo = pointerDragInfoRef.current;
      pointerDragInfoRef.current = null;

      if (dragInfo?.isDragging) {
        const el = document.elementFromPoint(upEvt.clientX, upEvt.clientY);
        const paneEl = el?.closest('[data-pane]') as HTMLElement | null;
        const paneType = paneEl?.getAttribute('data-pane') as 'remote' | 'local' | null;

        let targetPane: 'remote' | 'local' | null = dragInfo.targetPane;
        if (!targetPane) {
          if (dragInfo.source === 'local' && paneType === 'remote') {
            targetPane = 'remote';
          } else if (dragInfo.source === 'remote' && paneType === 'local') {
            targetPane = 'local';
          }
        }

        const folderRow = el?.closest('[data-folder-path]') as HTMLElement | null;
        const targetFolder = dragInfo.targetFolder || (targetPane ? folderRow?.getAttribute('data-folder-path') || null : null);

        if (targetPane === 'remote' && dragInfo.source === 'local') {
          const baseDir = targetFolder || currentPathRef.current;
          dragInfo.files.forEach((f) => {
            const dest = baseDir.endsWith('/') ? `${baseDir}${f.name}` : `${baseDir}/${f.name}`;
            startUploadTask(f, dest);
          });
        } else if (targetPane === 'local' && dragInfo.source === 'remote') {
          const baseDir = targetFolder || localCurrentPathRef.current;
          const sep = baseDir.includes('/') ? '/' : '\\';
          dragInfo.files.forEach((f) => {
            const dest = baseDir.endsWith(sep)
              ? `${baseDir}${f.name}`
              : `${baseDir}${sep}${f.name}`;
            startDownloadTask(f, dest);
          });
        }
      }

      setActivePointerDrag(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
  };

  // Open file in Editor
  const handleOpenFileEditor = async (file: RemoteFileInfo) => {
    try {
      const sess = getBackendSession();
      const res = await invoke<any>('read_remote_file', {
        session: sess,
        path: file.path,
        maxBytes: 2 * 1024 * 1024,
      });
      setEditingFile({
        path: file.path,
        name: file.name,
        content: res.content,
        originalContent: res.content,
        saving: false,
      });
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      showToast(`${t('failed')}: ${msg}`);
    }
  };

  // Save edited file
  const handleSaveFileEditor = async () => {
    if (!editingFile) return;
    setEditingFile((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      const sess = getBackendSession();
      await invoke('write_remote_file', {
        session: sess,
        path: editingFile.path,
        content: editingFile.content,
      });
      setEditingFile((prev) => (prev ? { ...prev, originalContent: prev.content, saving: false } : null));
      setEditorSavedSuccess(true);
      setTimeout(() => setEditorSavedSuccess(false), 2500);
      loadRemoteDirectory(currentPath, true);
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      showToast(`${t('failed')}: ${msg}`);
      setEditingFile((prev) => (prev ? { ...prev, saving: false } : null));
    }
  };

  // Requirement 4: Open remote/local file with Local Application (使用本地程序打开)
  const handleOpenWithLocalApp = async (file: RemoteFileInfo, isLocal: boolean = false) => {
    try {
      if (file.is_dir) return;
      if (isLocal) {
        try {
          await invoke('open_path_in_os', { path: file.path });
        } catch {
          await openPath(file.path);
        }
        showToast(t('open_with_local_app_success'));
        return;
      }
      showToast(t('open_with_local_app_opening'));
      const sess = getBackendSession();
      const localTempPath = await invoke<string>('download_remote_file_to_temp', {
        session: sess,
        remotePath: file.path,
      });
      try {
        await invoke('open_path_in_os', { path: localTempPath });
      } catch {
        await openPath(localTempPath);
      }
      showToast(t('open_with_local_app_success'));
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      showToast(`${t('failed')}: ${msg}`);
    }
  };

  // Requirement 2: Download remote file to Desktop (下载到桌面)
  const handleDownloadToDesktop = async (file: RemoteFileInfo) => {
    try {
      const desktopDir = await invoke<string>('get_desktop_dir');
      const sep = desktopDir.includes('/') ? '/' : '\\';
      const dest = `${desktopDir}${sep}${file.name}`;
      startDownloadTask(file, dest);
      showToast(t('download_to_desktop_success'));
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      showToast(`${t('failed')}: ${msg}`);
    }
  };

  // Requirement 2: Native OLE Drag out to OS Desktop / Windows Explorer
  const handleNativeDragStart = async (
    e: React.DragEvent<HTMLElement>,
    file: RemoteFileInfo,
    isLocal: boolean
  ) => {
    e.stopPropagation();
    try {
      if (isLocal) {
        await startDrag({
          item: [file.path],
          icon: '',
        });
      } else {
        const cached = stagedRemoteFilesRef.current.get(file.path);
        let stagedLocalPath = cached;
        if (!stagedLocalPath) {
          const sess = getBackendSession();
          showToast(t('open_with_local_app_opening'));
          stagedLocalPath = await invoke<string>('prepare_remote_file_for_drag', {
            session: sess,
            remotePath: file.path,
          });
          stagedRemoteFilesRef.current.set(file.path, stagedLocalPath);
          showToast(t('download_to_desktop_success'));
        }
        await startDrag({
          item: [stagedLocalPath],
          icon: '',
        });
      }
    } catch (dragErr) {
      console.warn('[NATIVE DRAG OUT] Drag out error:', dragErr);
    }
  };

  // Close context menu and protocol dropdown on click outside
  useEffect(() => {
    const handleClick = () => {
      setContextMenu(null);
      setIsProtocolMenuOpen(false);
    };
    window.addEventListener('click', handleClick);
    return () => window.removeEventListener('click', handleClick);
  }, []);

  const filteredRemoteFiles = useMemo(() => {
    if (!searchQuery.trim()) return files;
    const q = searchQuery.toLowerCase();
    return files.filter((f) => f.name.toLowerCase().includes(q));
  }, [files, searchQuery]);

  const filteredLocalFiles = useMemo(() => {
    if (!localSearchQuery.trim()) return localFiles;
    const q = localSearchQuery.toLowerCase();
    return localFiles.filter((f) => f.name.toLowerCase().includes(q));
  }, [localFiles, localSearchQuery]);

  const getFileIcon = (file: RemoteFileInfo) => {
    if (file.is_dir) {
      return <Folder className="w-4 h-4 text-amber-400 flex-shrink-0" />;
    }
    const ext = file.name.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'sh':
      case 'bash':
      case 'zsh':
      case 'py':
      case 'pl':
      case 'rb':
      case 'js':
      case 'ts':
        return <FileCode className="w-4 h-4 text-emerald-400 flex-shrink-0" />;
      case 'tar':
      case 'gz':
      case 'zip':
      case 'tgz':
      case 'bz2':
      case 'xz':
      case '7z':
        return <Archive className="w-4 h-4 text-indigo-400 flex-shrink-0" />;
      case 'conf':
      case 'cfg':
      case 'ini':
      case 'yaml':
      case 'yml':
      case 'json':
      case 'xml':
        return <FileText className="w-4 h-4 text-sky-400 flex-shrink-0" />;
      case 'log':
        return <FileText className="w-4 h-4 text-rose-400 flex-shrink-0" />;
      case 'png':
      case 'jpg':
      case 'jpeg':
      case 'gif':
      case 'svg':
        return <ImageIcon className="w-4 h-4 text-pink-400 flex-shrink-0" />;
      default:
        return <File className="w-4 h-4 text-slate-400 flex-shrink-0" />;
    }
  };

  // Requirement 9: Dual-pane Drag & Drop handling between panes
  const handleRemoteDrop = (e: React.DragEvent, targetDir?: string) => {
    e.preventDefault();
    e.stopPropagation();
    setActiveDraggingPane(null);
    setIsDragOverRemote(false);
    remoteDragCounterRef.current = 0;

    let droppedFiles: RemoteFileInfo[] = [];
    let isFromLocal = false;

    // 1. Check in-memory payload first (valid for 15s)
    const inMem = activeDragContextRef.current || globalDragPayload;
    if (inMem && inMem.isLocal && Array.isArray(inMem.files) && inMem.files.length > 0 && Date.now() - inMem.timestamp < 15000) {
      droppedFiles = inMem.files;
      isFromLocal = true;
    }

    // 2. Check dataTransfer 'text/plain' JSON
    if (droppedFiles.length === 0) {
      try {
        const text = e.dataTransfer.getData('text/plain');
        if (text && text.trim().startsWith('{')) {
          const parsed = JSON.parse(text);
          if (parsed && parsed.isLocal && Array.isArray(parsed.files)) {
            droppedFiles = parsed.files;
            isFromLocal = true;
          }
        }
      } catch {}
    }

    // 3. Check 'application/aiterminal-files'
    if (droppedFiles.length === 0) {
      try {
        const dataStr = e.dataTransfer.getData('application/aiterminal-files');
        if (dataStr) {
          const parsed = JSON.parse(dataStr);
          if (parsed && parsed.isLocal && Array.isArray(parsed.files)) {
            droppedFiles = parsed.files;
            isFromLocal = true;
          }
        }
      } catch {}
    }

    // 4. Check 'application/aiterminal-file'
    if (droppedFiles.length === 0) {
      try {
        const singleStr = e.dataTransfer.getData('application/aiterminal-file');
        if (singleStr) {
          const parsed = JSON.parse(singleStr);
          if (parsed && parsed.isLocal && parsed.file) {
            droppedFiles = [parsed.file];
            isFromLocal = true;
          }
        }
      } catch {}
    }

    // 5. Check if 'text/plain' is raw path string
    if (droppedFiles.length === 0) {
      try {
        const text = e.dataTransfer.getData('text/plain');
        if (text && !text.trim().startsWith('{')) {
          const lines = text.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
          const pathLines = lines.filter((l) => /^[a-zA-Z]:[/\\]/.test(l) || l.startsWith('/'));
          if (pathLines.length > 0) {
            droppedFiles = pathLines.map((p) => {
              const fileName = p.split(/[/\\]/).pop() || 'file';
              return {
                name: fileName,
                path: p,
                is_dir: false,
                is_symlink: false,
                size: 0,
                modified: 0,
                permissions: '-rw-r--r--',
                owner: 'local',
                group: 'local',
              };
            });
            isFromLocal = true;
          }
        }
      } catch {}
    }

    if (isFromLocal && droppedFiles.length > 0) {
      droppedFiles.forEach((f) => {
        if (targetDir) {
          const dest = targetDir.endsWith('/') ? `${targetDir}${f.name}` : `${targetDir}/${f.name}`;
          startUploadTask(f, dest);
        } else {
          startUploadTask(f);
        }
      });
      globalDragPayload = null;
      activeDragContextRef.current = null;
      return;
    }

    // 6. External drag from desktop / Windows Explorer
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      Array.from(e.dataTransfer.files).forEach((f) => {
        const filePath = (f as any).path;
        if (filePath) {
          const mockFile: RemoteFileInfo = {
            name: f.name,
            path: filePath,
            is_dir: false,
            is_symlink: false,
            size: f.size,
            modified: Math.floor(f.lastModified / 1000),
            permissions: '-rw-r--r--',
            owner: 'local',
            group: 'local',
          };
          if (targetDir) {
            const dest = targetDir.endsWith('/') ? `${targetDir}${f.name}` : `${targetDir}/${f.name}`;
            startUploadTask(mockFile, dest);
          } else {
            startUploadTask(mockFile);
          }
        }
      });
    }
  };

  const handleLocalDrop = (e: React.DragEvent, targetDir?: string) => {
    e.preventDefault();
    e.stopPropagation();
    setActiveDraggingPane(null);
    setIsDragOverLocal(false);
    localDragCounterRef.current = 0;

    let droppedFiles: RemoteFileInfo[] = [];
    let isFromRemote = false;

    // 1. Files dragged from remote pane via in-memory ref
    const inMem = activeDragContextRef.current || globalDragPayload;
    if (inMem && !inMem.isLocal && Array.isArray(inMem.files) && inMem.files.length > 0 && Date.now() - inMem.timestamp < 15000) {
      droppedFiles = inMem.files;
      isFromRemote = true;
    }

    // 2. Files dragged from remote pane via text/plain JSON
    if (droppedFiles.length === 0) {
      try {
        const text = e.dataTransfer.getData('text/plain');
        if (text && text.trim().startsWith('{')) {
          const parsed = JSON.parse(text);
          if (parsed && !parsed.isLocal && Array.isArray(parsed.files)) {
            droppedFiles = parsed.files;
            isFromRemote = true;
          }
        }
      } catch {}
    }

    // 3. Files dragged from remote pane via dataTransfer
    if (droppedFiles.length === 0) {
      try {
        const dataStr = e.dataTransfer.getData('application/aiterminal-files');
        if (dataStr) {
          const parsed = JSON.parse(dataStr);
          if (parsed && !parsed.isLocal && Array.isArray(parsed.files)) {
            droppedFiles = parsed.files;
            isFromRemote = true;
          }
        }
      } catch {}
    }

    // 4. Single file via application/aiterminal-file
    if (droppedFiles.length === 0) {
      try {
        const singleStr = e.dataTransfer.getData('application/aiterminal-file');
        if (singleStr) {
          const parsed = JSON.parse(singleStr);
          if (!parsed.isLocal && parsed.file) {
            droppedFiles = [parsed.file];
            isFromRemote = true;
          }
        }
      } catch {}
    }

    if (isFromRemote && droppedFiles.length > 0) {
      droppedFiles.forEach((f) => {
        if (targetDir) {
          const sep = targetDir.includes('/') ? '/' : '\\';
          const dest = targetDir.endsWith(sep) ? `${targetDir}${f.name}` : `${targetDir}${sep}${f.name}`;
          startDownloadTask(f, dest);
        } else {
          startDownloadTask(f);
        }
      });
      globalDragPayload = null;
      activeDragContextRef.current = null;
    }
  };

  // Synchronize keyboard focused index with first selected file
  useEffect(() => {
    if (selectedRemoteFiles.length > 0) {
      const idx = filteredRemoteFiles.findIndex((f) => f.path === selectedRemoteFiles[0].path);
      setFocusedIndex(idx);
    } else {
      setFocusedIndex(-1);
    }
  }, [filteredRemoteFiles, selectedRemoteFiles]);

  useEffect(() => {
    if (selectedLocalFiles.length > 0) {
      const idx = filteredLocalFiles.findIndex((f) => f.path === selectedLocalFiles[0].path);
      setFocusedLocalIndex(idx);
    } else {
      setFocusedLocalIndex(-1);
    }
  }, [filteredLocalFiles, selectedLocalFiles]);

  // Requirement 7 & 9: Keyboard navigation & multi-selection (Arrow keys, Shift, Ctrl+A, Enter, Del)
  const handleFileTableKeyDown = (e: React.KeyboardEvent) => {
    if (filteredRemoteFiles.length === 0) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setSelectedRemoteFiles(filteredRemoteFiles);
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const currentIdx = focusedIndex >= 0 ? focusedIndex : 0;
      const next = Math.min(currentIdx + 1, filteredRemoteFiles.length - 1);
      setFocusedIndex(next);
      const nextFile = filteredRemoteFiles[next];
      if (e.shiftKey && lastClickedRemoteIdx !== -1) {
        const start = Math.min(lastClickedRemoteIdx, next);
        const end = Math.max(lastClickedRemoteIdx, next);
        setSelectedRemoteFiles(filteredRemoteFiles.slice(start, end + 1));
      } else {
        setSelectedRemoteFiles([nextFile]);
        setLastClickedRemoteIdx(next);
      }
      const row = document.getElementById(`remote-file-row-${next}`);
      row?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const currentIdx = focusedIndex >= 0 ? focusedIndex : 0;
      const prev = Math.max(currentIdx - 1, 0);
      setFocusedIndex(prev);
      const prevFile = filteredRemoteFiles[prev];
      if (e.shiftKey && lastClickedRemoteIdx !== -1) {
        const start = Math.min(lastClickedRemoteIdx, prev);
        const end = Math.max(lastClickedRemoteIdx, prev);
        setSelectedRemoteFiles(filteredRemoteFiles.slice(start, end + 1));
      } else {
        setSelectedRemoteFiles([prevFile]);
        setLastClickedRemoteIdx(prev);
      }
      const row = document.getElementById(`remote-file-row-${prev}`);
      row?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = selectedRemoteFiles[0];
      if (target) {
        if (target.is_dir) {
          loadRemoteDirectory(target.path);
        } else {
          handleOpenFileEditor(target);
        }
      }
    } else if (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) {
      e.preventDefault();
      handleRemoteGoUp();
    } else if (e.key === 'Delete' || e.key === 'Del') {
      e.preventDefault();
      if (selectedRemoteFiles.length === 1) {
        const file = selectedRemoteFiles[0];
        setPromptDialog({
          type: 'delete',
          title: t('delete_confirm'),
          value: file.name,
          targetPath: file.path,
          isDir: file.is_dir,
          isLocal: false,
        });
      } else if (selectedRemoteFiles.length > 1) {
        setPromptDialog({
          type: 'delete',
          title: `${t('delete_selected_items')} (${selectedRemoteFiles.length} ${t('file_count')})`,
          value: selectedRemoteFiles.map((f) => f.name).join(', '),
          targetPaths: selectedRemoteFiles.map((f) => f.path),
          isLocal: false,
        });
      }
    }
  };

  const handleLocalTableKeyDown = (e: React.KeyboardEvent) => {
    if (filteredLocalFiles.length === 0) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setSelectedLocalFiles(filteredLocalFiles);
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const currentIdx = focusedLocalIndex >= 0 ? focusedLocalIndex : 0;
      const next = Math.min(currentIdx + 1, filteredLocalFiles.length - 1);
      setFocusedLocalIndex(next);
      const nextFile = filteredLocalFiles[next];
      if (e.shiftKey && lastClickedLocalIdx !== -1) {
        const start = Math.min(lastClickedLocalIdx, next);
        const end = Math.max(lastClickedLocalIdx, next);
        setSelectedLocalFiles(filteredLocalFiles.slice(start, end + 1));
      } else {
        setSelectedLocalFiles([nextFile]);
        setLastClickedLocalIdx(next);
      }
      const row = document.getElementById(`local-file-row-${next}`);
      row?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const currentIdx = focusedLocalIndex >= 0 ? focusedLocalIndex : 0;
      const prev = Math.max(currentIdx - 1, 0);
      setFocusedLocalIndex(prev);
      const prevFile = filteredLocalFiles[prev];
      if (e.shiftKey && lastClickedLocalIdx !== -1) {
        const start = Math.min(lastClickedLocalIdx, prev);
        const end = Math.max(lastClickedLocalIdx, prev);
        setSelectedLocalFiles(filteredLocalFiles.slice(start, end + 1));
      } else {
        setSelectedLocalFiles([prevFile]);
        setLastClickedLocalIdx(prev);
      }
      const row = document.getElementById(`local-file-row-${prev}`);
      row?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = selectedLocalFiles[0];
      if (target && target.is_dir) {
        loadLocalDirectory(target.path);
      }
    } else if (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) {
      e.preventDefault();
      handleLocalGoUp();
    } else if (e.key === 'Delete' || e.key === 'Del') {
      e.preventDefault();
      if (selectedLocalFiles.length === 1) {
        const file = selectedLocalFiles[0];
        setPromptDialog({
          type: 'delete',
          title: t('delete_confirm'),
          value: file.name,
          targetPath: file.path,
          isDir: file.is_dir,
          isLocal: true,
        });
      } else if (selectedLocalFiles.length > 1) {
        setPromptDialog({
          type: 'delete',
          title: `${t('delete_selected_items')} (${selectedLocalFiles.length} ${t('file_count')})`,
          value: selectedLocalFiles.map((f) => f.name).join(', '),
          targetPaths: selectedLocalFiles.map((f) => f.path),
          isLocal: true,
        });
      }
    }
  };

  const handleRemoteRowClick = (e: React.MouseEvent, file: RemoteFileInfo, index: number) => {
    if (e.ctrlKey || e.metaKey) {
      setSelectedRemoteFiles((prev) => {
        const exists = prev.some((f) => f.path === file.path);
        return exists ? prev.filter((f) => f.path !== file.path) : [...prev, file];
      });
      setLastClickedRemoteIdx(index);
    } else if (e.shiftKey && lastClickedRemoteIdx !== -1) {
      const start = Math.min(lastClickedRemoteIdx, index);
      const end = Math.max(lastClickedRemoteIdx, index);
      setSelectedRemoteFiles(filteredRemoteFiles.slice(start, end + 1));
    } else {
      setSelectedRemoteFiles([file]);
      setLastClickedRemoteIdx(index);
    }
  };

  const handleLocalRowClick = (e: React.MouseEvent, file: RemoteFileInfo, index: number) => {
    if (e.ctrlKey || e.metaKey) {
      setSelectedLocalFiles((prev) => {
        const exists = prev.some((f) => f.path === file.path);
        return exists ? prev.filter((f) => f.path !== file.path) : [...prev, file];
      });
      setLastClickedLocalIdx(index);
    } else if (e.shiftKey && lastClickedLocalIdx !== -1) {
      const start = Math.min(lastClickedLocalIdx, index);
      const end = Math.max(lastClickedLocalIdx, index);
      setSelectedLocalFiles(filteredLocalFiles.slice(start, end + 1));
    } else {
      setSelectedLocalFiles([file]);
      setLastClickedLocalIdx(index);
    }
  };

  const getColumnLabel = (colKey: ColumnKey): string => {
    switch (colKey) {
      case 'name':
        return t('file_name');
      case 'size':
        return t('file_size');
      case 'actions':
        return t('file_actions');
      case 'modified':
        return t('file_modified');
      case 'permissions':
        return t('file_permissions');
      case 'owner':
        return t('file_owner');
      case 'group':
        return t('file_group');
      default:
        return colKey;
    }
  };

  const tableMinWidth = useMemo(() => {
    return columnOrder.reduce((sum, key) => {
      const w = key === 'actions' ? 78 : (columnWidths[key] || DEFAULT_COLUMN_WIDTHS[key]);
      return sum + w;
    }, 0);
  }, [columnOrder, columnWidths]);

  const renderRemoteTableCell = (file: RemoteFileInfo, colKey: ColumnKey) => {
    switch (colKey) {
      case 'name':
        return (
          <td
            key="name"
            style={{ width: `${columnWidths.name}px` }}
            className="py-1.5 px-2.5 truncate overflow-hidden align-middle"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                data-native-drag="true"
                draggable={!file.is_dir}
                onMouseEnter={() => {
                  if (!file.is_dir && !stagedRemoteFilesRef.current.has(file.path)) {
                    invoke<string>('prepare_remote_file_for_drag', {
                      session: getBackendSession(),
                      remotePath: file.path,
                    }).then((staged) => {
                      stagedRemoteFilesRef.current.set(file.path, staged);
                    }).catch(() => {});
                  }
                }}
                onDragStart={(e) => handleNativeDragStart(e, file, false)}
                className="cursor-grab active:cursor-grabbing hover:scale-110 transition-transform flex-shrink-0"
                title={t('drag_to_desktop_tip')}
              >
                {getFileIcon(file)}
              </span>
              <span className="truncate">{file.name}</span>
              {file.is_symlink && file.target && (
                <span className="text-[10px] text-slate-500 truncate">→ {file.target}</span>
              )}
            </div>
          </td>
        );
      case 'size':
        return (
          <td
            key="size"
            style={{ width: `${columnWidths.size || DEFAULT_COLUMN_WIDTHS.size}px` }}
            className="py-1.5 px-1.5 text-right text-slate-400 font-mono text-[11px] whitespace-nowrap overflow-hidden align-middle"
          >
            {file.is_dir ? '-' : formatBytes(file.size)}
          </td>
        );
      case 'actions': {
        const actWidth = 78;
        return (
          <td
            key="actions"
            style={{ width: `${actWidth}px` }}
            className="py-1 px-1 text-left whitespace-nowrap overflow-visible align-middle"
          >
            <div className="flex items-center justify-start gap-0.5 opacity-70 group-hover:opacity-100 transition-opacity">
              {!file.is_dir ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleOpenWithLocalApp(file, false);
                  }}
                  className="p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer flex-shrink-0"
                  title={t('open_with_local_app')}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              ) : (
                <div className="w-[22px] h-[22px] flex-shrink-0 pointer-events-none" />
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  startDownloadTask(file);
                }}
                className="p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 hover:text-sky-300 transition-colors cursor-pointer flex-shrink-0"
                title={file.is_dir ? t('download_folder') : t('download_file')}
              >
                <DownloadCloud className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedRemoteFiles([file]);
                  setContextMenu({
                    x: e.clientX,
                    y: e.clientY,
                    file,
                    isLocal: false,
                  });
                }}
                className="p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer flex-shrink-0"
              >
                <MoreVertical className="w-3.5 h-3.5" />
              </button>
            </div>
          </td>
        );
      }
      case 'modified':
        return (
          <td
            key="modified"
            style={{ width: `${columnWidths.modified}px` }}
            className="py-1.5 px-2 text-slate-500 font-mono text-[11px] whitespace-nowrap overflow-hidden truncate"
          >
            {formatFileTime(file.modified, file.modified_str)}
          </td>
        );
      case 'permissions':
        return (
          <td
            key="permissions"
            style={{ width: `${columnWidths.permissions}px` }}
            className="py-1.5 px-2 text-slate-300 font-mono text-[11px] whitespace-nowrap overflow-hidden"
          >
            {formatPermissions(file.permissions, file.is_dir)}
          </td>
        );
      case 'owner':
        return (
          <td
            key="owner"
            style={{ width: `${columnWidths.owner}px` }}
            className="py-1.5 px-2 text-slate-400 font-mono text-[11px] truncate overflow-hidden"
          >
            {file.owner || '-'}
          </td>
        );
      case 'group':
        return (
          <td
            key="group"
            style={{ width: `${columnWidths.group}px` }}
            className="py-1.5 px-2 text-slate-400 font-mono text-[11px] truncate overflow-hidden"
          >
            {file.group || '-'}
          </td>
        );
    }
  };

  const localTableMinWidth = useMemo(() => {
    return localColumnOrder.reduce((sum, key) => {
      const w = key === 'actions' ? 78 : (localColumnWidths[key] || DEFAULT_COLUMN_WIDTHS[key]);
      return sum + w;
    }, 0);
  }, [localColumnOrder, localColumnWidths]);

  const renderLocalTableCell = (file: RemoteFileInfo, colKey: ColumnKey) => {
    switch (colKey) {
      case 'name':
        return (
          <td
            key="name"
            style={{ width: `${localColumnWidths.name}px` }}
            className="py-1.5 px-2.5 truncate overflow-hidden align-middle"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                data-native-drag="true"
                draggable={!file.is_dir}
                onDragStart={(e) => handleNativeDragStart(e, file, true)}
                className="cursor-grab active:cursor-grabbing hover:scale-110 transition-transform flex-shrink-0"
                title={t('drag_to_desktop_tip')}
              >
                {getFileIcon(file)}
              </span>
              <span className="truncate">{file.name}</span>
              {file.is_symlink && file.target && (
                <span className="text-[10px] text-slate-500 truncate">→ {file.target}</span>
              )}
            </div>
          </td>
        );
      case 'size':
        return (
          <td
            key="size"
            style={{ width: `${localColumnWidths.size || DEFAULT_COLUMN_WIDTHS.size}px` }}
            className="py-1.5 px-1.5 text-right text-slate-400 font-mono text-[11px] whitespace-nowrap overflow-hidden align-middle"
          >
            {file.is_dir ? '-' : formatBytes(file.size)}
          </td>
        );
      case 'actions': {
        const actWidth = 78;
        return (
          <td
            key="actions"
            style={{ width: `${actWidth}px` }}
            className="py-1 px-1 text-left whitespace-nowrap overflow-visible align-middle"
          >
            <div className="flex items-center justify-start gap-0.5 opacity-70 group-hover:opacity-100 transition-opacity">
              {!file.is_dir ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleOpenWithLocalApp(file, true);
                  }}
                  className="p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer flex-shrink-0"
                  title={t('open_with_local_app')}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              ) : (
                <div className="w-[22px] h-[22px] flex-shrink-0 pointer-events-none" />
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  startUploadTask(file);
                }}
                className="p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer flex-shrink-0"
                title={file.is_dir ? t('upload_folder') : t('upload_to_remote')}
              >
                <UploadCloud className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedLocalFiles([file]);
                  setContextMenu({
                    x: e.clientX,
                    y: e.clientY,
                    file,
                    isLocal: true,
                  });
                }}
                className="p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer flex-shrink-0"
              >
                <MoreVertical className="w-3.5 h-3.5" />
              </button>
            </div>
          </td>
        );
      }
      case 'modified':
        return (
          <td
            key="modified"
            style={{ width: `${localColumnWidths.modified}px` }}
            className="py-1.5 px-2 text-slate-500 font-mono text-[11px] whitespace-nowrap overflow-hidden truncate"
          >
            {formatFileTime(file.modified, file.modified_str)}
          </td>
        );
      case 'permissions':
        return (
          <td
            key="permissions"
            style={{ width: `${localColumnWidths.permissions}px` }}
            className="py-1.5 px-2 text-slate-300 font-mono text-[11px] whitespace-nowrap overflow-hidden"
          >
            {formatPermissions(file.permissions, file.is_dir)}
          </td>
        );
      case 'owner':
        return (
          <td
            key="owner"
            style={{ width: `${localColumnWidths.owner}px` }}
            className="py-1.5 px-2 text-slate-400 font-mono text-[11px] truncate overflow-hidden"
          >
            {file.owner || '-'}
          </td>
        );
      case 'group':
        return (
          <td
            key="group"
            style={{ width: `${localColumnWidths.group}px` }}
            className="py-1.5 px-2 text-slate-400 font-mono text-[11px] truncate overflow-hidden"
          >
            {file.group || '-'}
          </td>
        );
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className={`w-full flex flex-col overflow-hidden select-none transition-all duration-200 z-30 ${
        effectiveFullscreen ? 'h-full fixed inset-0 z-50 bg-[#0c1220]' : layoutMode === 'dock' ? 'h-80 border-t min-h-[180px]' : 'h-full'
      }`}
      style={{
        backgroundColor: theme.terminal.background || '#0c1220',
        borderColor: theme.ui.borderColor || 'rgba(255, 255, 255, 0.1)',
        color: theme.terminal.foreground || '#e2e8f0',
      }}
    >
      {/* Toast popup - Portal to body at bottom-8 right-6 with z-[99999] so never occludes header */}
      {toast &&
        createPortal(
          (() => {
            const isToastError = /fail|失败|error/i.test(toast);
            return (
              <div
                className={`fixed bottom-8 right-6 z-[99999] px-4 py-2.5 rounded-xl shadow-2xl backdrop-blur-md border animate-fade-in flex items-center gap-2.5 text-xs font-medium ${
                  isToastError
                    ? 'bg-[#0c1220]/95 border-rose-500/60 text-rose-200 shadow-rose-950/40'
                    : 'bg-[#0c1220]/95 border-emerald-500/60 text-emerald-200 shadow-emerald-950/40'
                }`}
              >
                {isToastError ? (
                  <AlertCircle className="w-4 h-4 text-rose-400 flex-shrink-0" />
                ) : (
                  <Check className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                )}
                <span>{toast}</span>
              </div>
            );
          })(),
          document.body
        )}

      {/* Top Header & Universal Controls */}
      <div className="h-10 px-2.5 border-b flex items-center justify-between gap-1 bg-slate-900/60 backdrop-blur-sm border-slate-800/80 text-xs flex-shrink-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <Server className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
          <span className="font-semibold text-slate-200 truncate" title={session ? session.name : t('file_manager')}>
            {session ? session.name : t('file_manager')}
          </span>

          {/* Interactive Protocol Switcher (SFTP / FTP) - rendered via Portal so backdrop-blur never traps fixed positioning */}
          <div className="relative flex-shrink-0">
            <button
              ref={protocolBtnRef}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                const rect = protocolBtnRef.current?.getBoundingClientRect();
                if (rect) {
                  const menuW = 196;
                  const menuH = 120;
                  const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - menuW - 8));
                  const top =
                    rect.bottom + 4 + menuH > window.innerHeight
                      ? Math.max(8, rect.top - menuH - 4)
                      : rect.bottom + 4;
                  setProtocolMenuPos({ top, left });
                }
                setIsProtocolMenuOpen((prev) => !prev);
              }}
              className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono bg-indigo-600/20 hover:bg-indigo-600/35 text-indigo-300 border border-indigo-500/30 transition-colors cursor-pointer"
              title={t('switch_protocol')}
            >
              <span>{protocol.toUpperCase()}</span>
              <ChevronDown className="w-2.5 h-2.5 opacity-70" />
            </button>

            {isProtocolMenuOpen &&
              createPortal(
                <div
                  className={`fixed py-1 w-48 rounded-xl border shadow-2xl z-[99999] text-xs font-sans animate-fade-in ${
                    theme.isLight
                      ? 'bg-white border-slate-200 text-slate-800'
                      : 'bg-[#0f172a] border-slate-700/90 text-slate-200'
                  }`}
                  style={{ top: protocolMenuPos.top, left: protocolMenuPos.left }}
                  onClick={(e) => e.stopPropagation()}
                >
                  {/* SFTP option + direct parameter edit button */}
                  <div className="flex items-center px-1">
                    <button
                      type="button"
                      onClick={() => {
                        setProtocol('sftp');
                        setIsProtocolMenuOpen(false);
                        if ((!session || session.type !== 'ssh') && !sftpConfig?.host) {
                          openSftpModal();
                        } else {
                          loadRemoteDirectory('~', true, { protocol: 'sftp' });
                        }
                      }}
                      className={`flex-1 px-2 py-1.5 rounded-lg text-left flex items-center justify-between hover:bg-slate-800/80 cursor-pointer ${
                        protocol === 'sftp' ? 'text-indigo-400 font-semibold' : 'text-slate-300'
                      }`}
                    >
                      <span className="truncate">SFTP (SSH)</span>
                      {protocol === 'sftp' && <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsProtocolMenuOpen(false);
                        openSftpModal();
                      }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-300 hover:bg-slate-800/80 cursor-pointer"
                      title={t('sftp_settings')}
                    >
                      <SlidersHorizontal className="w-3 h-3" />
                    </button>
                  </div>

                  {/* FTP option + direct parameter edit button */}
                  <div className="flex items-center px-1">
                    <button
                      type="button"
                      onClick={() => {
                        setProtocol('ftp');
                        setIsProtocolMenuOpen(false);
                        openFtpModal();
                      }}
                      className={`flex-1 px-2 py-1.5 rounded-lg text-left flex items-center justify-between hover:bg-slate-800/80 cursor-pointer ${
                        protocol === 'ftp' ? 'text-indigo-400 font-semibold' : 'text-slate-300'
                      }`}
                    >
                      <span className="truncate">FTP</span>
                      {protocol === 'ftp' && <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsProtocolMenuOpen(false);
                        openFtpModal();
                      }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-300 hover:bg-slate-800/80 cursor-pointer"
                      title={t('ftp_settings')}
                    >
                      <SlidersHorizontal className="w-3 h-3" />
                    </button>
                  </div>

                  <div className="my-1 border-t border-slate-800/80" />

                  {/* Re-edit active protocol parameters */}
                  <div className="px-1">
                    <button
                      type="button"
                      onClick={() => {
                        setIsProtocolMenuOpen(false);
                        if (protocol === 'ftp') {
                          openFtpModal();
                        } else {
                          openSftpModal();
                        }
                      }}
                      className="w-full px-2 py-1.5 rounded-lg text-left flex items-center gap-2 text-slate-300 hover:text-white hover:bg-slate-800/80 cursor-pointer"
                    >
                      <SlidersHorizontal className="w-3 h-3 text-cyan-400" />
                      <span className="truncate">{t('edit_connection_params')}</span>
                    </button>
                  </div>
                </div>,
                document.body
              )}
          </div>
        </div>

        <div className="flex items-center gap-1 flex-shrink-0">
          {/* Requirement 1: Follow Server CWD Toggle placed to the LEFT of the sidebar mode button */}
          {isDualPane && (
            <button
              type="button"
              onClick={toggleFollowCwd}
              className={`flex items-center gap-1 px-2 py-1 rounded text-xs whitespace-nowrap transition-all cursor-pointer ${
                followTerminalDir
                  ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/30'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
              title={t('follow_server_dir_tip')}
            >
              <LocateFixed className={`w-3.5 h-3.5 ${followTerminalDir ? 'text-indigo-400' : ''}`} />
              <span className="hidden xl:inline">{t('follow_server_dir')}</span>
              <span className={`px-1 py-0.2 text-[9px] rounded font-mono ${followTerminalDir ? 'bg-indigo-500/30 text-indigo-200' : 'bg-slate-800 text-slate-500'}`}>
                {followTerminalDir ? 'ON' : 'OFF'}
              </span>
            </button>
          )}

          {/* Dual Pane / Sidebar Mode button (icon only without text) */}
          {onToggleShowLocalFiles && (
            <button
              type="button"
              onClick={() => {
                if (effectiveFullscreen) {
                  setInternalFullscreen(false);
                  if (isFullscreen && onToggleFullscreen) {
                    onToggleFullscreen();
                  }
                }
                onToggleShowLocalFiles();
              }}
              className={`p-1.5 rounded transition-colors cursor-pointer ${
                showLocalFiles
                  ? 'bg-slate-800 text-indigo-300 border border-indigo-500/40 hover:bg-slate-700/80'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
              title={showLocalFiles ? t('sidebar_mode') : t('dual_pane')}
            >
              <ArrowLeftRight className="w-3.5 h-3.5" />
            </button>
          )}

          {/* Transfer Queue Button */}
          <button
            type="button"
            onClick={() => setIsTransferDrawerOpen((prev) => !prev)}
            className={`relative p-1.5 rounded hover:bg-slate-800/70 transition-colors ${
              isTransferDrawerOpen ? 'bg-slate-800 text-indigo-300' : 'text-slate-400 hover:text-slate-200'
            }`}
            title={t('transfer_queue')}
          >
            <ArrowUpDown className="w-3.5 h-3.5" />
            {transfers.filter((t) => t.status === 'transferring').length > 0 && (
              <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-indigo-400 animate-ping" />
            )}
            {transfers.length > 0 && (
              <span className="absolute -top-1 -right-1 px-1 min-w-[14px] h-[14px] text-[9px] font-mono rounded-full bg-indigo-600 text-white flex items-center justify-center">
                {transfers.length}
              </span>
            )}
          </button>

          {/* Requirement 4: Fullscreen Toggle */}
          <button
            type="button"
            onClick={toggleFullscreen}
            className={`p-1.5 rounded hover:bg-slate-800/70 transition-colors cursor-pointer ${
              effectiveFullscreen ? 'text-indigo-400 bg-indigo-500/20' : 'text-slate-400 hover:text-slate-200'
            }`}
            title={effectiveFullscreen ? t('collapse_panel') : t('full_screen_expand')}
          >
            {effectiveFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>

          {/* Close Panel */}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded hover:bg-slate-800/70 text-slate-400 hover:text-rose-400 transition-colors"
              title={t('close')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Main Content Area: Single Pane in Sidebar OR Dual Pane in Dock */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* LEFT PANE: Local Files (Shown in Dual Pane or Fullscreen mode) */}
        {isDualPane && (
          <div
            data-pane="local"
            className={`flex-1 min-w-0 flex flex-col border-r border-slate-800 bg-[#070b14]/50 relative transition-all ${
              activePointerDrag?.targetPane === 'local' ? 'ring-2 ring-indigo-500/80 bg-indigo-950/20' : isDragOverLocal ? 'ring-2 ring-indigo-500/80 bg-indigo-950/20' : ''
            }`}
            onDragEnter={(e) => {
              if (draggedCol || draggedLocalCol) return;
              e.preventDefault();
              localDragCounterRef.current += 1;
              setIsDragOverLocal(true);
            }}
            onDragOver={(e) => {
              if (draggedCol || draggedLocalCol) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              if (!isDragOverLocal) setIsDragOverLocal(true);
            }}
            onDragLeave={() => {
              localDragCounterRef.current = Math.max(0, localDragCounterRef.current - 1);
              if (localDragCounterRef.current === 0) {
                setIsDragOverLocal(false);
              }
            }}
            onDrop={(e) => {
              localDragCounterRef.current = 0;
              handleLocalDrop(e);
            }}
          >
            {/* Visual drop indicator overlay (pointer-events-none so it cannot block mouse events) */}
            {isDragOverLocal && !activePointerDrag && (
            <div className="pointer-events-none absolute inset-0 z-30 border-2 border-dashed border-indigo-400 bg-indigo-500/10 backdrop-blur-[1px] flex items-center justify-center animate-fade-in">
              <div className="px-4 py-2 rounded-xl bg-slate-900/90 border border-indigo-400/50 text-indigo-300 font-medium text-xs shadow-2xl flex items-center gap-2 whitespace-nowrap flex-shrink-0">
                <DownloadCloud className="w-4 h-4 text-indigo-400 animate-bounce" />
                <span>{t('drag_to_download')}</span>
              </div>
            </div>
          )}
            {/* Local Toolbar */}
            <div className="h-9 px-2.5 border-b border-slate-800 flex items-center justify-between gap-1.5 bg-slate-900/40 text-xs">
              <div className="flex items-center gap-1.5 flex-1 min-w-0">
                <HardDrive className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                <span className="font-semibold text-slate-300 flex-shrink-0">{t('local_files')}</span>
                

                <button
                  type="button"
                  onClick={handleLocalGoUp}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors"
                  title={t('parent_dir')}
                >
                  <CornerLeftUp className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={handleLocalRefresh}
                  className={`p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors ${
                    localLoading ? 'animate-spin text-indigo-400' : ''
                  }`}
                  title={t('refresh')}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>

                {/* Local Breadcrumb / Address Bar */}
                <div className="flex-1 min-w-0 flex items-center px-1.5 py-0.5 rounded bg-[#0c1220] border border-slate-800 font-mono text-[11px]">
                  {isEditingLocalPath ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        setIsEditingLocalPath(false);
                        loadLocalDirectory(localPathInput);
                      }}
                      className="w-full"
                    >
                      <input
                        type="text"
                        value={localPathInput}
                        onChange={(e) => setLocalPathInput(e.target.value)}
                        onBlur={() => setIsEditingLocalPath(false)}
                        autoFocus
                        className="w-full bg-transparent border-none outline-none text-slate-200 font-mono text-[11px]"
                      />
                    </form>
                  ) : (
                    <div
                      onClick={() => setIsEditingLocalPath(true)}
                      className="w-full flex items-center overflow-x-auto no-scrollbar cursor-text text-slate-300 gap-0.5"
                    >
                      {localBreadcrumbSegments.map((seg, idx) => (
                        <React.Fragment key={seg.path}>
                          {idx > 0 && <ChevronRight className="w-3 h-3 text-slate-600 flex-shrink-0" />}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              loadLocalDirectory(seg.path);
                            }}
                            className="px-1 py-0.2 rounded hover:bg-slate-800 hover:text-indigo-300 truncate max-w-[100px]"
                          >
                            {seg.name}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Local Search */}
              <div className="relative flex items-center">
                <Search className="w-3 h-3 absolute left-2 text-slate-500 pointer-events-none" />
                <input
                  type="text"
                  placeholder={t('search_files')}
                  value={localSearchQuery}
                  onChange={(e) => setLocalSearchQuery(e.target.value)}
                  className="pl-6 pr-1.5 py-0.5 w-24 focus:w-36 transition-all duration-200 bg-[#0c1220] border border-slate-800 rounded text-[11px] text-slate-300 placeholder-slate-600 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            {/* Local File Table (Requirement 3: Draggable & Resizable Columns) */}
            <div
              ref={localTableContainerRef}
              tabIndex={0}
              onKeyDown={handleLocalTableKeyDown}
              onContextMenu={(e) => {
                if ((e.target as HTMLElement).closest('tr') || (e.target as HTMLElement).closest('th')) return;
                e.preventDefault();
                setContextMenu({
                  x: e.clientX,
                  y: e.clientY,
                  file: null,
                  isLocal: true,
                });
              }}
              onDragOver={(e) => {
                if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                if (!isDragOverLocal) setIsDragOverLocal(true);
              }}
              onDrop={(e) => {
                if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
                localDragCounterRef.current = 0;
                handleLocalDrop(e);
              }}
              style={{ willChange: 'scroll-position', transform: 'translateZ(0)' }}
              className="flex-1 min-h-0 overflow-auto font-mono text-xs select-none relative focus:outline-none"
            >
              {localErrorMessage && (
                <div className="p-3 m-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 flex items-start gap-2 text-xs">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5 text-rose-400" />
                  <span className="whitespace-pre-wrap">{localErrorMessage}</span>
                </div>
              )}
              <table
                onDragOver={(e) => {
                  if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                  if (!isDragOverLocal) setIsDragOverLocal(true);
                }}
                onDrop={(e) => {
                  if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
                  localDragCounterRef.current = 0;
                  handleLocalDrop(e);
                }}
                className="text-left border-separate border-spacing-0 table-fixed select-none"
                style={{ width: `${localTableMinWidth}px`, minWidth: `${localTableMinWidth}px` }}
              >
                <colgroup>
                  {localColumnOrder.map((colKey) => {
                    const colW = colKey === 'actions' ? 78 : (localColumnWidths[colKey] || DEFAULT_COLUMN_WIDTHS[colKey]);
                    return <col key={colKey} style={{ width: `${colW}px` }} />;
                  })}
                </colgroup>
                <thead className="sticky top-0 bg-[#0c1220] z-10 text-[11px] text-slate-400 uppercase tracking-wider select-none">
                  <tr>
                    {localColumnOrder.map((colKey) => {
                      const colW = colKey === 'actions' ? 78 : (localColumnWidths[colKey] || DEFAULT_COLUMN_WIDTHS[colKey]);
                      const isOver = dragOverLocalCol === colKey;
                      const isDragging = draggedLocalCol === colKey;
                      return (
                        <th
                          key={colKey}
                          data-col-key={colKey}
                          onPointerDown={(e) => handleColHeaderPointerDown(e, colKey, 'local')}
                          style={{ width: `${colW}px` }}
                          className={`sticky top-0 bg-[#0c1220] z-10 py-1.5 font-medium relative select-none border-b border-slate-800 ${
                            colKey === 'actions' ? 'px-1 text-left' : colKey === 'size' ? 'px-1.5 text-right' : 'px-2 text-left'
                          } ${isOver ? 'bg-indigo-500/25 border-l-2 border-indigo-400' : ''} ${isDragging ? 'opacity-40' : ''}`}
                          title={`${getColumnLabel(colKey)} (${t('sidebar_drag_tip')})`}
                        >
                          <div
                            className={`w-full flex items-center cursor-grab active:cursor-grabbing select-none ${
                              colKey === 'size' ? 'justify-end' : 'justify-start'
                            }`}
                          >
                            <span className="truncate block pointer-events-none select-none">
                              {getColumnLabel(colKey)}
                            </span>
                          </div>
                          <div
                            onMouseDown={(e) => handleLocalResizeMouseDown(e, colKey)}
                            className="absolute right-0 top-0 bottom-0 w-2 cursor-col-resize hover:bg-indigo-500/60 z-20"
                          />
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'copy';
                    if (!isDragOverLocal) setIsDragOverLocal(true);
                  }}
                  onDrop={(e) => {
                    localDragCounterRef.current = 0;
                    handleLocalDrop(e);
                  }}
                  className="divide-y divide-slate-800/40"
                >
                  {filteredLocalFiles.map((file, idx) => {
                    const isSelected = selectedLocalFiles.some((f) => f.path === file.path);
                    return (
                      <tr
                        key={file.path}
                        id={`local-file-row-${idx}`}
                        data-folder-path={file.is_dir ? file.path : undefined}
                        onPointerDown={(e) => handleFileRowPointerDown(e, file, 'local')}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'copy';
                          if (!isDragOverLocal) setIsDragOverLocal(true);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          localDragCounterRef.current = 0;
                          handleLocalDrop(e, file.is_dir ? file.path : undefined);
                        }}
                        onClick={(e) => handleLocalRowClick(e, file, idx)}
                        onDoubleClick={() => {
                          if (file.is_dir) {
                            loadLocalDirectory(file.path);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (!isSelected) {
                            setSelectedLocalFiles([file]);
                          }
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            file,
                            isLocal: true,
                          });
                        }}
                        className={`cursor-pointer transition-colors group ${
                          isSelected
                            ? 'bg-indigo-600/20 border-l-2 border-indigo-500 text-white'
                            : 'hover:bg-slate-800/40 text-slate-300'
                        }`}
                      >
                        {localColumnOrder.map((colKey) => renderLocalTableCell(file, colKey))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* CENTER ACTION BUTTONS (Batch multi-file transfer) */}
        {isDualPane && (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
            }}
            className={`w-10 border-r border-slate-800/80 bg-slate-900/40 flex flex-col items-center justify-center gap-2 p-1 flex-shrink-0 transition-opacity ${
              activeDraggingPane ? 'pointer-events-none opacity-40' : ''
            }`}
          >
            <button
              type="button"
              onClick={() => {
                if (selectedLocalFiles.length === 0) return;
                selectedLocalFiles.forEach((f) => {
                  const dest = currentPath.endsWith('/')
                    ? `${currentPath}${f.name}`
                    : `${currentPath}/${f.name}`;
                  startUploadTask(f, dest);
                });
              }}
              disabled={selectedLocalFiles.length === 0}
              className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-indigo-300 disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
              title={`${t('upload_to_remote')}${
                selectedLocalFiles.length > 1
                  ? ` (${selectedLocalFiles.length})`
                  : ''
              }`}
            >
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                if (selectedRemoteFiles.length === 0) return;
                const sep = localCurrentPath.includes('/') ? '/' : '\\';
                selectedRemoteFiles.forEach((f) => {
                  const dest = localCurrentPath.endsWith(sep)
                    ? `${localCurrentPath}${f.name}`
                    : `${localCurrentPath}${sep}${f.name}`;
                  startDownloadTask(f, dest);
                });
              }}
              disabled={selectedRemoteFiles.length === 0}
              className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-sky-300 disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
              title={`${t('download_to_local')}${
                selectedRemoteFiles.length > 1
                  ? ` (${selectedRemoteFiles.length})`
                  : ''
              }`}
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* RIGHT PANE: Remote Server Files */}
        <div
          data-pane="remote"
          className={`flex-1 min-w-0 flex flex-col relative transition-all ${
            activePointerDrag?.targetPane === 'remote' ? 'ring-2 ring-indigo-500/80 bg-indigo-950/20' : isDragOverRemote ? 'ring-2 ring-indigo-500/80 bg-indigo-950/20' : ''
          }`}
          onDragEnter={(e) => {
            if (draggedCol || draggedLocalCol) return;
            e.preventDefault();
            remoteDragCounterRef.current += 1;
            setIsDragOverRemote(true);
          }}
          onDragOver={(e) => {
            if (draggedCol || draggedLocalCol) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            if (!isDragOverRemote) setIsDragOverRemote(true);
          }}
          onDragLeave={() => {
            remoteDragCounterRef.current = Math.max(0, remoteDragCounterRef.current - 1);
            if (remoteDragCounterRef.current === 0) {
              setIsDragOverRemote(false);
            }
          }}
          onDrop={(e) => {
            remoteDragCounterRef.current = 0;
            handleRemoteDrop(e);
          }}
        >
          {/* Visual drop indicator overlay (pointer-events-none so it cannot block mouse events) */}
          {isDragOverRemote && !activePointerDrag && (
            <div className="pointer-events-none absolute inset-0 z-30 border-2 border-dashed border-indigo-400 bg-indigo-500/10 backdrop-blur-[1px] flex items-center justify-center animate-fade-in">
              <div className="px-4 py-2 rounded-xl bg-slate-900/90 border border-indigo-400/50 text-indigo-300 font-medium text-xs shadow-2xl flex items-center gap-2 whitespace-nowrap flex-shrink-0">
                <UploadCloud className="w-4 h-4 text-indigo-400 animate-bounce" />
                <span>{t('drag_to_upload')}</span>
              </div>
            </div>
          )}
          {/* Remote Toolbar */}
          {!isDualPane ? (
            /* Sidebar Mode: Compact 2-row layout */
            <div className="border-b border-slate-800/80 bg-slate-900/40 text-xs flex flex-col flex-shrink-0">
              {/* Row 1: Parent Dir, Refresh, Address/Breadcrumb, Follow toggle */}
              <div className="h-8 px-2 flex items-center gap-1 border-b border-slate-800/40">
                <button
                  type="button"
                  onClick={handleRemoteGoUp}
                  disabled={currentPath === '/' || currentPath === ''}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 disabled:opacity-30 disabled:pointer-events-none transition-colors flex-shrink-0"
                  title={t('parent_dir')}
                >
                  <CornerLeftUp className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={handleRemoteRefresh}
                  className={`p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors flex-shrink-0 ${
                    loading ? 'animate-spin text-indigo-400' : ''
                  }`}
                  title={t('refresh')}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>

                {/* Remote Breadcrumb / Address Bar */}
                <div className="flex-1 min-w-0 flex items-center px-1.5 py-0.5 rounded bg-[#070b14] border border-slate-800 font-mono text-[11px] overflow-hidden">
                  {isEditingPath ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        setIsEditingPath(false);
                        loadRemoteDirectory(pathInput);
                      }}
                      className="w-full"
                    >
                      <input
                        type="text"
                        value={pathInput}
                        onChange={(e) => setPathInput(e.target.value)}
                        onBlur={() => setIsEditingPath(false)}
                        autoFocus
                        className="w-full bg-transparent border-none outline-none text-slate-200 font-mono text-[11px]"
                      />
                    </form>
                  ) : (
                    <div
                      onClick={() => setIsEditingPath(true)}
                      className="w-full flex items-center overflow-x-auto no-scrollbar cursor-text text-slate-300 gap-0.5"
                      title={currentPath}
                    >
                      {breadcrumbSegments.map((seg, idx) => (
                        <React.Fragment key={seg.path}>
                          {idx > 0 && <ChevronRight className="w-2.5 h-2.5 text-slate-600 flex-shrink-0" />}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              loadRemoteDirectory(seg.path);
                            }}
                            className="px-1 py-0.2 rounded hover:bg-slate-800 hover:text-indigo-300 truncate max-w-[80px]"
                          >
                            {seg.name}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}
                </div>

                {/* Follow terminal directory toggle */}
                <button
                  type="button"
                  onClick={toggleFollowCwd}
                  className={`p-1 rounded transition-colors flex-shrink-0 ${
                    followTerminalDir
                      ? 'text-indigo-400 bg-indigo-500/20'
                      : 'text-slate-500 hover:text-slate-300 hover:bg-slate-800'
                  }`}
                  title={t('follow_server_dir_tip')}
                >
                  <LocateFixed className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Row 2: Search input + Actions */}
              <div className="h-8 px-2 flex items-center justify-between gap-1.5">
                <div className="relative flex items-center flex-1 min-w-0">
                  <Search className="w-3 h-3 absolute left-2 text-slate-500 pointer-events-none" />
                  <input
                    type="text"
                    placeholder={t('search_files')}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="w-full pl-6 pr-2 py-0.5 bg-[#070b14] border border-slate-800 rounded text-[11px] text-slate-300 placeholder-slate-600 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div className="flex items-center gap-0.5 flex-shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      setPromptDialog({
                        type: 'new_folder',
                        title: t('new_folder'),
                        value: '',
                      })
                    }
                    className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors"
                    title={t('new_folder')}
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setPromptDialog({
                        type: 'new_file',
                        title: t('new_file'),
                        value: '',
                      })
                    }
                    className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors"
                    title={t('new_file')}
                  >
                    <FilePlus className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      const localFile = await invoke<string | null>('pick_local_file_to_upload');
                      if (localFile) {
                        const fileName = localFile.split(/[/\\]/).pop() || 'uploaded_file';
                        const target = currentPath.endsWith('/') ? `${currentPath}${fileName}` : `${currentPath}/${fileName}`;
                        const mockLocal: RemoteFileInfo = {
                          name: fileName,
                          path: localFile,
                          is_dir: false,
                          is_symlink: false,
                          size: 0,
                          modified: 0,
                          permissions: '-rw-r--r--',
                          owner: 'local',
                          group: 'local',
                        };
                        startUploadTask(mockLocal, target);
                      }
                    }}
                    className="p-1 rounded hover:bg-slate-800 text-indigo-400 hover:text-indigo-300 transition-colors"
                    title={t('upload_file')}
                  >
                    <UploadCloud className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      const localFolder = await invoke<string | null>('pick_local_folder_to_upload');
                      if (localFolder) {
                        const folderName = localFolder.split(/[/\\]/).filter(Boolean).pop() || 'uploaded_folder';
                        const target = currentPath.endsWith('/') ? `${currentPath}${folderName}` : `${currentPath}/${folderName}`;
                        const mockLocal: RemoteFileInfo = {
                          name: folderName,
                          path: localFolder,
                          is_dir: true,
                          is_symlink: false,
                          size: 0,
                          modified: 0,
                          permissions: 'drwxr-xr-x',
                          owner: 'local',
                          group: 'local',
                        };
                        startUploadTask(mockLocal, target);
                      }
                    }}
                    className="p-1 rounded hover:bg-slate-800 text-indigo-400 hover:text-indigo-300 transition-colors flex-shrink-0"
                    title={t('upload_folder')}
                  >
                    <FolderUp className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            /* Dock / Dual-pane Mode: Single wide toolbar */
            <div className="h-9 px-2.5 border-b border-slate-800 flex items-center justify-between gap-1.5 bg-slate-900/40 text-xs flex-shrink-0">
              <div className="flex items-center gap-1.5 flex-1 min-w-0">
                <Server className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                <span className="font-semibold text-slate-300 flex-shrink-0">{t('remote_files')}</span>
                

                <button
                  type="button"
                  onClick={handleRemoteGoUp}
                  disabled={currentPath === '/' || currentPath === ''}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                  title={t('parent_dir')}
                >
                  <CornerLeftUp className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={handleRemoteRefresh}
                  className={`p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors ${
                    loading ? 'animate-spin text-indigo-400' : ''
                  }`}
                  title={t('refresh')}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>

                <div className="flex-1 min-w-0 flex items-center px-1.5 py-0.5 rounded bg-[#070b14] border border-slate-800 font-mono text-[11px]">
                  {isEditingPath ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        setIsEditingPath(false);
                        loadRemoteDirectory(pathInput);
                      }}
                      className="w-full"
                    >
                      <input
                        type="text"
                        value={pathInput}
                        onChange={(e) => setPathInput(e.target.value)}
                        onBlur={() => setIsEditingPath(false)}
                        autoFocus
                        className="w-full bg-transparent border-none outline-none text-slate-200 font-mono text-[11px]"
                      />
                    </form>
                  ) : (
                    <div
                      onClick={() => setIsEditingPath(true)}
                      className="w-full flex items-center overflow-x-auto no-scrollbar cursor-text text-slate-300 gap-0.5"
                    >
                      {breadcrumbSegments.map((seg, idx) => (
                        <React.Fragment key={seg.path}>
                          {idx > 0 && <ChevronRight className="w-3 h-3 text-slate-600 flex-shrink-0" />}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              loadRemoteDirectory(seg.path);
                            }}
                            className="px-1 py-0.2 rounded hover:bg-slate-800 hover:text-indigo-300 truncate max-w-[110px]"
                          >
                            {seg.name}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1">
                <div className="relative flex items-center">
                  <Search className="w-3 h-3 absolute left-2 text-slate-500 pointer-events-none" />
                  <input
                    type="text"
                    placeholder={t('search_files')}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="pl-6 pr-1.5 py-0.5 w-24 sm:w-28 focus:w-36 transition-all duration-200 bg-[#070b14] border border-slate-800 rounded text-[11px] text-slate-300 placeholder-slate-600 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <button
                  type="button"
                  onClick={() =>
                    setPromptDialog({
                      type: 'new_folder',
                      title: t('new_folder'),
                      value: '',
                    })
                  }
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors"
                  title={t('new_folder')}
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() =>
                    setPromptDialog({
                      type: 'new_file',
                      title: t('new_file'),
                      value: '',
                    })
                  }
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors"
                  title={t('new_file')}
                >
                  <FilePlus className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={async () => {
                    const localFile = await invoke<string | null>('pick_local_file_to_upload');
                    if (localFile) {
                      const fileName = localFile.split(/[/\\]/).pop() || 'uploaded_file';
                      const target = currentPath.endsWith('/') ? `${currentPath}${fileName}` : `${currentPath}/${fileName}`;
                      const mockLocal: RemoteFileInfo = {
                        name: fileName,
                        path: localFile,
                        is_dir: false,
                        is_symlink: false,
                        size: 0,
                        modified: 0,
                        permissions: '-rw-r--r--',
                        owner: 'local',
                        group: 'local',
                      };
                      startUploadTask(mockLocal, target);
                    }
                  }}
                  className="p-1 rounded hover:bg-slate-800 text-indigo-400 hover:text-indigo-300 transition-colors"
                  title={t('upload_file')}
                >
                  <UploadCloud className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={async () => {
                    const localFolder = await invoke<string | null>('pick_local_folder_to_upload');
                    if (localFolder) {
                      const folderName = localFolder.split(/[/\\]/).filter(Boolean).pop() || 'uploaded_folder';
                      const target = currentPath.endsWith('/') ? `${currentPath}${folderName}` : `${currentPath}/${folderName}`;
                      const mockLocal: RemoteFileInfo = {
                        name: folderName,
                        path: localFolder,
                        is_dir: true,
                        is_symlink: false,
                        size: 0,
                        modified: 0,
                        permissions: 'drwxr-xr-x',
                        owner: 'local',
                        group: 'local',
                      };
                      startUploadTask(mockLocal, target);
                    }
                  }}
                  className="p-1 rounded hover:bg-slate-800 text-indigo-400 hover:text-indigo-300 transition-colors flex-shrink-0"
                  title={t('upload_folder')}
                >
                  <FolderUp className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Requirement 4: 显示修改日期，所属用户，组等信息，权限用符号显示 */}
          {/* Requirement 8: 侧栏模式支持横向滚动条显示完整属性 */}
          {/* Requirement 9: 键盘上下键移动选择 */}
          <div
            ref={tableContainerRef}
            tabIndex={0}
            onKeyDown={handleFileTableKeyDown}
            onContextMenu={(e) => {
              if ((e.target as HTMLElement).closest('tr') || (e.target as HTMLElement).closest('th')) return;
              e.preventDefault();
              setContextMenu({
                x: e.clientX,
                y: e.clientY,
                file: null,
                isLocal: false,
              });
            }}
            onDragOver={(e) => {
              if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              if (!isDragOverRemote) setIsDragOverRemote(true);
            }}
            onDrop={(e) => {
              if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
              remoteDragCounterRef.current = 0;
              handleRemoteDrop(e);
            }}
            style={{ willChange: 'scroll-position', transform: 'translateZ(0)' }}
            className="flex-1 min-h-0 overflow-auto font-mono text-xs select-none relative focus:outline-none"
          >
            {loading && (
              <div className="absolute inset-0 bg-slate-950/60 backdrop-blur-[2px] flex items-center justify-center z-10">
                <RefreshCw className="w-5 h-5 animate-spin text-indigo-400" />
              </div>
            )}

            {errorMessage && (
              <div className="p-3 m-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 flex flex-col gap-2 text-xs">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5 text-rose-400" />
                  <span className="whitespace-pre-wrap">{errorMessage}</span>
                </div>
                <div className="flex items-center flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleRemoteRefresh}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-medium transition-colors cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
                    <span>{t('refresh')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (protocol === 'ftp') {
                        openFtpModal();
                      } else {
                        openSftpModal();
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-medium transition-colors cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3 h-3 text-cyan-400" />
                    <span>{t('edit_connection_params')}</span>
                  </button>
                  {(!session || session.type !== 'ssh') && protocol === 'sftp' && (
                    <button
                      type="button"
                      onClick={() => {
                        setProtocol('ftp');
                        openFtpModal();
                      }}
                      className="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-medium transition-colors cursor-pointer"
                    >
                      {t('switch_to_ftp')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {!loading && !errorMessage && filteredRemoteFiles.length === 0 && (
              <div
                onDragOver={(e) => {
                  if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                  if (!isDragOverRemote) setIsDragOverRemote(true);
                }}
                onDrop={(e) => {
                  if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
                  remoteDragCounterRef.current = 0;
                  handleRemoteDrop(e);
                }}
                className="h-full flex flex-col items-center justify-center text-slate-500 gap-1.5 p-6"
              >
                <FolderOpen className="w-7 h-7 text-slate-600" />
                <span className="text-xs">{t('empty_directory')}</span>
                <button
                  type="button"
                  onClick={() => loadRemoteDirectory(currentPath || '~', true)}
                  className="mt-1 inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700/80 bg-slate-900/70 hover:bg-slate-800 text-slate-300 hover:text-white text-[11px] transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>{t('refresh')}</span>
                </button>
              </div>
            )}

            {filteredRemoteFiles.length > 0 && (
              <table
                onDragOver={(e) => {
                  if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                  if (!isDragOverRemote) setIsDragOverRemote(true);
                }}
                onDrop={(e) => {
                  if (draggedCol || draggedLocalCol || colPointerDragRef.current) return;
                  remoteDragCounterRef.current = 0;
                  handleRemoteDrop(e);
                }}
                className="text-left border-separate border-spacing-0 table-fixed select-none"
                style={{ width: `${tableMinWidth}px`, minWidth: `${tableMinWidth}px` }}
              >
                <colgroup>
                  {columnOrder.map((colKey) => {
                    const colW = colKey === 'actions' ? 78 : (columnWidths[colKey] || DEFAULT_COLUMN_WIDTHS[colKey]);
                    return <col key={colKey} style={{ width: `${colW}px` }} />;
                  })}
                </colgroup>
                <thead className="sticky top-0 bg-[#0c1220] z-10 text-[11px] text-slate-400 uppercase tracking-wider select-none">
                  <tr>
                    {columnOrder.map((colKey) => {
                      const colW = colKey === 'actions' ? 78 : (columnWidths[colKey] || DEFAULT_COLUMN_WIDTHS[colKey]);
                      const isOver = dragOverCol === colKey;
                      const isDragging = draggedCol === colKey;
                      return (
                        <th
                          key={colKey}
                          data-col-key={colKey}
                          onPointerDown={(e) => handleColHeaderPointerDown(e, colKey, 'remote')}
                          style={{ width: `${colW}px` }}
                          className={`sticky top-0 bg-[#0c1220] z-10 py-1.5 font-medium relative select-none border-b border-slate-800 ${
                            colKey === 'actions' ? 'px-1 text-left' : colKey === 'size' ? 'px-1.5 text-right' : 'px-2 text-left'
                          } ${isOver ? 'bg-indigo-500/25 border-l-2 border-indigo-400' : ''} ${isDragging ? 'opacity-40' : ''}`}
                          title={`${getColumnLabel(colKey)} (${t('sidebar_drag_tip')})`}
                        >
                          <div
                            className={`w-full flex items-center cursor-grab active:cursor-grabbing select-none ${
                              colKey === 'size' ? 'justify-end' : 'justify-start'
                            }`}
                          >
                            <span className="truncate block pointer-events-none select-none">
                              {getColumnLabel(colKey)}
                            </span>
                          </div>
                          <div
                            onMouseDown={(e) => handleResizeMouseDown(e, colKey)}
                            className="absolute right-0 top-0 bottom-0 w-2 cursor-col-resize hover:bg-indigo-500/60 z-20"
                          />
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'copy';
                    if (!isDragOverRemote) setIsDragOverRemote(true);
                  }}
                  onDrop={(e) => {
                    remoteDragCounterRef.current = 0;
                    handleRemoteDrop(e);
                  }}
                  className="divide-y divide-slate-800/40"
                >
                  {filteredRemoteFiles.map((file, idx) => {
                    const isSelected = selectedRemoteFiles.some((f) => f.path === file.path);
                    return (
                      <tr
                        key={file.path}
                        id={`remote-file-row-${idx}`}
                        data-folder-path={file.is_dir ? file.path : undefined}
                        onMouseEnter={() => {
                          if (!file.is_dir && !stagedRemoteFilesRef.current.has(file.path) && file.size < 50 * 1024 * 1024) {
                            invoke<string>('prepare_remote_file_for_drag', {
                              session: getBackendSession(),
                              remotePath: file.path,
                            }).then((staged) => {
                              stagedRemoteFilesRef.current.set(file.path, staged);
                            }).catch(() => {});
                          }
                        }}
                        onPointerDown={(e) => handleFileRowPointerDown(e, file, 'remote')}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'copy';
                          if (!isDragOverRemote) setIsDragOverRemote(true);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          remoteDragCounterRef.current = 0;
                          handleRemoteDrop(e, file.is_dir ? file.path : undefined);
                        }}
                        onClick={(e) => handleRemoteRowClick(e, file, idx)}
                        onDoubleClick={() => {
                          if (file.is_dir) {
                            loadRemoteDirectory(file.path);
                          } else {
                            handleOpenFileEditor(file);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (!isSelected) {
                            setSelectedRemoteFiles([file]);
                          }
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            file,
                            isLocal: false,
                          });
                        }}
                        className={`cursor-pointer transition-colors group ${
                          isSelected
                            ? 'bg-indigo-600/25 border-l-2 border-indigo-400 text-white'
                            : 'hover:bg-slate-800/40 text-slate-300'
                        }`}
                      >
                        {columnOrder.map((colKey) => renderRemoteTableCell(file, colKey))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Status Bar */}
      <div className="h-6 px-3 border-t border-slate-800/80 bg-slate-950/70 flex items-center justify-between text-[11px] text-slate-400 font-mono flex-shrink-0 select-none">
        <div className="flex items-center gap-3 truncate min-w-0">
          <span className="flex-shrink-0">
            {filteredRemoteFiles.length} {t('file_count')}
          </span>
          {selectedRemoteFiles.length > 1 ? (
            <span className="text-indigo-400 font-medium truncate">
              {t('selected_count')} {selectedRemoteFiles.length} {t('file_count')} (
              {formatBytes(selectedRemoteFiles.reduce((acc, f) => acc + (f.is_dir ? 0 : f.size), 0))})
            </span>
          ) : selectedRemoteFile ? (
            <span className="truncate text-slate-300">
              {selectedRemoteFile.name} &bull; {formatPermissions(selectedRemoteFile.permissions, selectedRemoteFile.is_dir)}
              {selectedRemoteFile.owner ? ` \u2022 ${selectedRemoteFile.owner}:${selectedRemoteFile.group || ''}` : ''}
              {selectedRemoteFile.modified ? ` \u2022 ${formatFileTime(selectedRemoteFile.modified, selectedRemoteFile.modified_str)}` : ''}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 truncate text-slate-500 flex-shrink-0">
          <span className="truncate max-w-[200px]">{currentPath}</span>
        </div>
      </div>

      {/* Context Menu (Portaled to document.body at z-[99999] so never clipped by sidebar overflow or split dividers) */}
      {contextMenu &&
        createPortal(
          <div
            className="fixed z-[99999] py-1.5 rounded-xl bg-slate-900/98 border border-slate-700/80 shadow-2xl backdrop-blur-md text-xs text-slate-200 min-w-[180px] max-h-[80vh] overflow-y-auto animate-fade-in"
            style={{
              top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 360)),
              left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 205)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
          {!contextMenu.file ? (
            <>
              {/* Background Context Menu: Refresh */}
              <button
                type="button"
                onClick={() => {
                  if (contextMenu.isLocal) loadLocalDirectory(localCurrentPath);
                  else loadRemoteDirectory(currentPath);
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5 text-slate-400" />
                <span>{t('refresh')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setPromptDialog({
                    type: 'new_folder',
                    title: t('new_folder'),
                    value: '',
                    isLocal: contextMenu.isLocal,
                  });
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
              >
                <FolderPlus className="w-3.5 h-3.5 text-amber-400" />
                <span>{t('new_folder')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setPromptDialog({
                    type: 'new_file',
                    title: t('new_file'),
                    value: '',
                    isLocal: contextMenu.isLocal,
                  });
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
              >
                <FilePlus className="w-3.5 h-3.5 text-indigo-400" />
                <span>{t('new_file')}</span>
              </button>
              {!contextMenu.isLocal && (
                <>
                  <div className="h-[1px] bg-slate-800 my-1" />
                  <button
                    type="button"
                    onClick={async () => {
                      setContextMenu(null);
                      const localFile = await invoke<string | null>('pick_local_file_to_upload');
                      if (localFile) {
                        const fileName = localFile.split(/[/\\]/).pop() || 'uploaded_file';
                        const target = currentPath.endsWith('/') ? `${currentPath}${fileName}` : `${currentPath}/${fileName}`;
                        startUploadTask({
                          name: fileName,
                          path: localFile,
                          is_dir: false,
                          is_symlink: false,
                          size: 0,
                          modified: 0,
                          permissions: '-rw-r--r--',
                          owner: 'local',
                          group: 'local',
                        }, target);
                      }
                    }}
                    className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
                  >
                    <UploadCloud className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('upload_file')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      setContextMenu(null);
                      const localFolder = await invoke<string | null>('pick_local_folder_to_upload');
                      if (localFolder) {
                        const folderName = localFolder.split(/[/\\]/).filter(Boolean).pop() || 'uploaded_folder';
                        const target = currentPath.endsWith('/') ? `${currentPath}${folderName}` : `${currentPath}/${folderName}`;
                        startUploadTask({
                          name: folderName,
                          path: localFolder,
                          is_dir: true,
                          is_symlink: false,
                          size: 0,
                          modified: 0,
                          permissions: 'drwxr-xr-x',
                          owner: 'local',
                          group: 'local',
                        }, target);
                      }
                    }}
                    className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
                  >
                    <FolderUp className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('upload_folder')}</span>
                  </button>
                </>
              )}
            </>
          ) : (
            <>
              {/* Open / View */}
              <button
                type="button"
                onClick={() => {
                  if (contextMenu.file!.is_dir) {
                    if (contextMenu.isLocal) {
                      loadLocalDirectory(contextMenu.file!.path);
                    } else {
                      loadRemoteDirectory(contextMenu.file!.path);
                    }
                  } else {
                    handleOpenFileEditor(contextMenu.file!);
                  }
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors"
              >
                {contextMenu.file.is_dir ? (
                  <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                ) : (
                  <Edit3 className="w-3.5 h-3.5 text-indigo-400" />
                )}
                <span>{contextMenu.file.is_dir ? t('open_folder') : t('edit_file')}</span>
              </button>

              {/* Requirement 4: Open with Local Application */}
              {!contextMenu.file.is_dir && (
                <button
                  type="button"
                  onClick={() => {
                    handleOpenWithLocalApp(contextMenu.file!, contextMenu.isLocal);
                    setContextMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
                >
                  <ExternalLink className="w-3.5 h-3.5 text-indigo-400" />
                  <span>{t('open_with_local_app')}</span>
                </button>
              )}

              {/* Requirement 2: Download to Desktop */}
              {!contextMenu.isLocal && !contextMenu.file.is_dir && (
                <button
                  type="button"
                  onClick={() => {
                    handleDownloadToDesktop(contextMenu.file!);
                    setContextMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-emerald-300"
                >
                  <MonitorDown className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{t('download_to_desktop')}</span>
                </button>
              )}

              {/* Download (Remote -> Local) - Batch or Single */}
              {!contextMenu.isLocal && selectedRemoteFiles.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    handleDownloadBatch();
                    setContextMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors font-medium text-sky-300"
                >
                  <DownloadCloud className="w-3.5 h-3.5 text-sky-400" />
                  <span>
                    {t('download_file')} ({selectedRemoteFiles.length})
                  </span>
                </button>
              )}
              {!contextMenu.isLocal && selectedRemoteFiles.length <= 1 && (
                <button
                  type="button"
                  onClick={() => {
                    startDownloadTask(contextMenu.file!);
                    setContextMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors"
                >
                  <DownloadCloud className="w-3.5 h-3.5 text-sky-400" />
                  <span>{contextMenu.file.is_dir ? t('download_folder') : t('download_file')}</span>
                </button>
              )}

              {/* Upload (Local -> Remote) - Batch or Single */}
              {contextMenu.isLocal && selectedLocalFiles.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    handleUploadBatch();
                    setContextMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors font-medium text-indigo-300"
                >
                  <UploadCloud className="w-3.5 h-3.5 text-indigo-400" />
                  <span>
                    {t('upload_to_remote')} ({selectedLocalFiles.length})
                  </span>
                </button>
              )}
              {contextMenu.isLocal && selectedLocalFiles.length <= 1 && (
                <button
                  type="button"
                  onClick={() => {
                    startUploadTask(contextMenu.file!);
                    setContextMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors"
                >
                  <UploadCloud className="w-3.5 h-3.5 text-indigo-400" />
                  <span>{contextMenu.file.is_dir ? t('upload_folder') : t('upload_to_remote')}</span>
                </button>
              )}

              {/* Upload to remote directory (File & Folder) */}
              {!contextMenu.isLocal && (
                <>
                  <button
                    type="button"
                    onClick={async () => {
                      const destDir = contextMenu.file!.is_dir ? contextMenu.file!.path : currentPath;
                      setContextMenu(null);
                      const localFile = await invoke<string | null>('pick_local_file_to_upload');
                      if (localFile) {
                        const fileName = localFile.split(/[/\\]/).pop() || 'uploaded_file';
                        const target = destDir.endsWith('/') ? `${destDir}${fileName}` : `${destDir}/${fileName}`;
                        startUploadTask({
                          name: fileName,
                          path: localFile,
                          is_dir: false,
                          is_symlink: false,
                          size: 0,
                          modified: 0,
                          permissions: '-rw-r--r--',
                          owner: 'local',
                          group: 'local',
                        }, target);
                      }
                    }}
                    className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
                  >
                    <UploadCloud className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('upload_file')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      const destDir = contextMenu.file!.is_dir ? contextMenu.file!.path : currentPath;
                      setContextMenu(null);
                      const localFolder = await invoke<string | null>('pick_local_folder_to_upload');
                      if (localFolder) {
                        const folderName = localFolder.split(/[/\\]/).filter(Boolean).pop() || 'uploaded_folder';
                        const target = destDir.endsWith('/') ? `${destDir}${folderName}` : `${destDir}/${folderName}`;
                        startUploadTask({
                          name: folderName,
                          path: localFolder,
                          is_dir: true,
                          is_symlink: false,
                          size: 0,
                          modified: 0,
                          permissions: 'drwxr-xr-x',
                          owner: 'local',
                          group: 'local',
                        }, target);
                      }
                    }}
                    className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
                  >
                    <FolderUp className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('upload_folder')}</span>
                  </button>
                </>
              )}

              {/* Open in Terminal */}
              {!contextMenu.isLocal && contextMenu.file.is_dir && onSendTerminalCommand && (
                <button
                  type="button"
                  onClick={() => {
                    onSendTerminalCommand(`cd "${contextMenu.file!.path}"\n`);
                    setContextMenu(null);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors"
                >
                  <Terminal className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{t('cd_in_terminal')}</span>
                </button>
              )}

              <div className="h-[1px] bg-slate-800 my-1" />

              {/* Copy Path */}
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(contextMenu.file!.path);
                  showToast(t('path_copied'));
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
              >
                <Copy className="w-3.5 h-3.5 text-slate-400" />
                <span>{t('copy_path')}</span>
              </button>

              {/* Rename */}
              <button
                type="button"
                onClick={() => {
                  setPromptDialog({
                    type: 'rename',
                    title: t('rename_item'),
                    value: contextMenu.file!.name,
                    targetPath: contextMenu.file!.path,
                    isLocal: contextMenu.isLocal,
                  });
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
              >
                <Edit3 className="w-3.5 h-3.5 text-slate-400" />
                <span>{t('rename_item')}</span>
              </button>

              {/* Delete */}
              <button
                type="button"
                onClick={() => {
                  const selectedList = contextMenu.isLocal ? selectedLocalFiles : selectedRemoteFiles;
                  const hasMultiple = selectedList.length > 1 && selectedList.some((f) => f.path === contextMenu.file!.path);
                  if (hasMultiple) {
                    setPromptDialog({
                      type: 'delete',
                      title: `${t('delete_selected_items')} (${selectedList.length} ${t('file_count')})`,
                      value: selectedList.map((f) => f.name).join(', '),
                      targetPaths: selectedList.map((f) => f.path),
                      isLocal: contextMenu.isLocal,
                    });
                  } else {
                    setPromptDialog({
                      type: 'delete',
                      title: t('delete_confirm'),
                      value: contextMenu.file!.name,
                      targetPath: contextMenu.file!.path,
                      isDir: contextMenu.file!.is_dir,
                      isLocal: contextMenu.isLocal,
                    });
                  }
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-rose-500/20 text-rose-400 text-left transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                <span>{t('delete')}</span>
              </button>
            </>
          )}
        </div>,
        document.body
      )}

      {/* Transfer Queue Drawer */}
      {isTransferDrawerOpen && (
        <div className="absolute inset-x-0 bottom-0 max-h-72 bg-slate-900/98 border-t border-slate-700/80 shadow-2xl backdrop-blur-md flex flex-col z-40 animate-slide-up">
          <div className="px-2.5 py-2 border-b border-slate-800 flex items-center justify-between gap-2 text-xs min-w-0">
            <div className="flex items-center gap-1.5 text-slate-200 font-semibold min-w-0">
              <ArrowUpDown className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
              <span className="truncate whitespace-nowrap">{t('transfer_queue')}</span>
              <span className="text-[11px] text-slate-400 font-normal shrink-0 tabular-nums">({transfers.length})</span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  const erroredToClean = transfers.filter((item) => item.status === 'error');
                  erroredToClean.forEach((item) => cleanupPartialTaskData(item));
                  updateGlobalTransfers((prev) =>
                    prev.filter(
                      (item) =>
                        item.status === 'transferring' ||
                        item.status === 'pending' ||
                        item.status === 'paused'
                    )
                  );
                }}
                className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700/60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                title={t('clear_finished_records')}
              >
                <Trash2 className="w-3 h-3 text-slate-400 shrink-0" />
                <span className="whitespace-nowrap">{t('clear_finished_records')}</span>
              </button>
              <button
                type="button"
                onClick={() => setIsTransferDrawerOpen(false)}
                className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors shrink-0 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-2 font-mono text-xs">
            {transfers.length === 0 ? (
              <div className="py-6 text-center text-slate-500">{t('none')}</div>
            ) : (
              transfers.map((task) => {
                const fileName = task.remotePath.split('/').pop() || task.remotePath;
                return (
                <div
                  key={task.taskId}
                  className="p-2.5 rounded-lg bg-[#070b14] border border-slate-800 flex flex-col gap-1.5 min-w-0"
                >
                  {/* Row 1: Direction badge + filename + non-wrapping status pill */}
                  <div className="flex items-center justify-between gap-2 text-[11px] min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase whitespace-nowrap shrink-0 ${
                          task.direction === 'download'
                            ? 'bg-sky-500/20 text-sky-300'
                            : 'bg-emerald-500/20 text-emerald-300'
                        }`}
                      >
                        {task.direction}
                      </span>
                      <span
                        className="text-slate-200 truncate font-medium min-w-0 flex-1"
                        title={task.remotePath}
                      >
                        {fileName}
                      </span>
                    </div>

                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] whitespace-nowrap shrink-0 ${
                        task.status === 'completed'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : task.status === 'paused'
                          ? 'bg-amber-500/20 text-amber-300'
                          : task.status === 'error'
                          ? 'bg-rose-500/20 text-rose-300 font-semibold'
                          : task.status === 'cancelled'
                          ? 'bg-slate-700 text-slate-400'
                          : task.status === 'pending'
                          ? 'bg-amber-500/10 text-amber-400/90 border border-amber-500/30'
                          : 'bg-indigo-500/20 text-indigo-300'
                      }`}
                    >
                      {task.status === 'completed'
                        ? t('transfer_completed')
                        : task.status === 'paused'
                        ? t('transfer_paused')
                        : task.status === 'error'
                        ? t('transfer_error')
                        : task.status === 'cancelled'
                        ? t('transfer_cancelled')
                        : task.status === 'pending'
                        ? t('transfer_pending')
                        : t('transfer_transferring')}
                    </span>
                  </div>

                  {/* Error details banner if transfer encountered error */}
                  {task.error && (
                    <div className="px-2 py-1 rounded bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px] flex items-start gap-1.5 break-all">
                      <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-rose-400" />
                      <span>{task.error}</span>
                    </div>
                  )}

                  {/* Row 2: Progress Bar */}
                  <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        task.status === 'completed'
                          ? 'bg-emerald-500'
                          : task.status === 'paused'
                          ? 'bg-amber-500'
                          : task.status === 'error'
                          ? 'bg-rose-500'
                          : 'bg-gradient-to-r from-indigo-500 to-sky-400'
                      }`}
                      style={{ width: `${task.percentage}%` }}
                    />
                  </div>

                  {/* Row 3: Byte metrics (left) & live speed / percent (right) — fixed single line, zero vertical jitter */}
                  <div className="h-4 flex items-center justify-between gap-2 text-[10px] text-slate-400 min-w-0">
                    <span className="whitespace-nowrap tabular-nums truncate">
                      {formatBytes(task.transferredBytes)} / {formatBytes(task.totalBytes)}
                    </span>
                    <span className="whitespace-nowrap tabular-nums shrink-0 flex items-center gap-1">
                      {task.status === 'transferring' && task.speedBps > 0 && (
                        <span className="text-sky-300">{formatSpeed(task.speedBps)}</span>
                      )}
                      {task.status === 'transferring' && task.speedBps > 0 && (
                        <span className="text-slate-600">·</span>
                      )}
                      <span className="text-slate-500">{Math.round(task.percentage)}%</span>
                    </span>
                  </div>

                  {/* Row 4: Truncated local path (left) & fixed-height action controls (right) — never wraps */}
                  <div className="h-6 flex items-center justify-between gap-2 min-w-0">
                    <div
                      className="text-[10px] text-slate-500 truncate min-w-0 flex-1"
                      title={task.localPath || task.remotePath}
                    >
                      {task.localPath || task.remotePath}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {task.status === 'transferring' && (
                        <button
                          type="button"
                          onClick={() => handlePauseTask(task.taskId)}
                          className="p-1 rounded hover:bg-slate-800 text-slate-300 hover:text-amber-300 transition-colors cursor-pointer"
                          title={t('pause_transfer')}
                        >
                          <Pause className="w-3 h-3" />
                        </button>
                      )}
                      {(task.status === 'paused' || task.status === 'error') && (
                        <button
                          type="button"
                          onClick={() => handleResumeOrRetryTask(task)}
                          className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] transition-colors cursor-pointer whitespace-nowrap ${
                            task.status === 'paused'
                              ? 'bg-emerald-600/25 hover:bg-emerald-600/45 text-emerald-300'
                              : 'bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-300'
                          }`}
                          title={task.status === 'paused' ? t('resume_transfer') : t('retry')}
                        >
                          {task.status === 'paused' ? (
                            <Play className="w-3 h-3 shrink-0" />
                          ) : (
                            <RotateCcw className="w-3 h-3 shrink-0" />
                          )}
                          <span>{task.status === 'paused' ? t('resume_transfer_btn') : t('retry')}</span>
                        </button>
                      )}
                      {task.status === 'transferring' || task.status === 'pending' || task.status === 'paused' ? (
                        <button
                          type="button"
                          onClick={() => handleCancelTask(task)}
                          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
                          title={t('cancel_transfer_and_cleanup_tip')}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleRemoveTask(task)}
                          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
                          title={
                            task.status === 'error'
                              ? t('remove_record_cleanup_tip')
                              : t('remove_record_only_tip')
                          }
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Built-in Remote File Editor Modal */}
      {editingFile &&
        createPortal(
          <div
            className="fixed inset-0 z-[99999] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
            onKeyDown={(e) => {
              if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
                e.preventDefault();
                setIsEditorSearchOpen((prev) => !prev);
              } else if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
                e.preventDefault();
                if (!editingFile.saving && editingFile.content !== editingFile.originalContent) {
                  handleSaveFileEditor();
                }
              } else if (e.key === 'Escape') {
                if (isEditorSearchOpen) {
                  e.preventDefault();
                  setIsEditorSearchOpen(false);
                } else if (!editingFile.saving && editingFile.content === editingFile.originalContent) {
                  e.preventDefault();
                  setEditingFile(null);
                }
              } else if (e.key === 'F3' && editorMatches.length > 0) {
                e.preventDefault();
                handleNavigateMatch(e.shiftKey ? editorCurrentMatchIdx - 1 : editorCurrentMatchIdx + 1);
              }
            }}
          >
            <div className="w-full max-w-5xl h-[85vh] rounded-2xl bg-slate-900 border border-slate-700/90 shadow-2xl flex flex-col overflow-hidden animate-scale-up">
              {/* Header */}
              <div className="px-4 py-2.5 border-b border-slate-800 flex items-center justify-between bg-slate-900/90 select-none">
                <div className="flex items-center gap-2 truncate min-w-0">
                  <FileCode className="w-4 h-4 text-indigo-400 flex-shrink-0" />
                  <span className="font-semibold text-slate-200 text-sm truncate">{editingFile.name}</span>
                  <span className="text-xs text-slate-500 font-mono truncate">({editingFile.path})</span>
                  <span className="text-[11px] px-2 py-0.5 rounded bg-slate-800 text-slate-400 font-mono flex-shrink-0">
                    {fileLines.length} {t('line_number')}
                  </span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 font-mono font-semibold flex-shrink-0">
                    {getLanguageBadgeLabel(editorDetectedLang)}
                  </span>
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                  {editorSavedSuccess && (
                    <span className="flex items-center gap-1 text-emerald-400 text-xs px-2.5 py-1 rounded-md bg-emerald-500/15 border border-emerald-500/30 animate-fade-in font-medium">
                      <Check className="w-3.5 h-3.5" />
                      <span>{t('saved')}</span>
                    </span>
                  )}
                  {/* Syntax highlight toggle */}
                  <button
                    type="button"
                    onClick={() => setEditorSyntaxEnabled((prev) => !prev)}
                    className={`flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                      editorSyntaxEnabled
                        ? 'bg-indigo-600/25 text-indigo-300 border border-indigo-500/40'
                        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800 border border-transparent'
                    }`}
                    title={t('editor_syntax_highlight')}
                  >
                    <Palette className="w-3.5 h-3.5" />
                  </button>
                  {/* Search toggle button */}
                  <button
                    type="button"
                    onClick={() => setIsEditorSearchOpen((prev) => !prev)}
                    className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                      isEditorSearchOpen
                        ? 'bg-indigo-600/30 text-indigo-300 border border-indigo-500/40'
                        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800 border border-transparent'
                    }`}
                    title="Ctrl + F"
                  >
                    <Search className="w-3.5 h-3.5" />
                    <span>{t('search')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSaveFileEditor}
                    disabled={editingFile.saving || editingFile.content === editingFile.originalContent}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40 transition-all shadow-md shadow-indigo-600/30 cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>{editingFile.saving ? t('loading') : t('save_file')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setIsEditorSearchOpen(false);
                      setEditingFile(null);
                    }}
                    className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Floating or docked Find / Search Bar */}
              {isEditorSearchOpen && (
                <div className="px-4 py-2 bg-slate-950/95 border-b border-slate-800 flex items-center gap-2 select-none animate-fade-in text-xs">
                  <div className="relative flex-1 max-w-sm flex items-center">
                    <Search className="w-3.5 h-3.5 absolute left-2.5 text-slate-400 pointer-events-none" />
                    <input
                      type="text"
                      value={editorSearchQuery}
                      onChange={(e) => {
                        setEditorSearchQuery(e.target.value);
                        setEditorCurrentMatchIdx(0);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleNavigateMatch(e.shiftKey ? editorCurrentMatchIdx - 1 : editorCurrentMatchIdx + 1);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setIsEditorSearchOpen(false);
                          editorTextareaRef.current?.focus();
                        }
                      }}
                      autoFocus
                      placeholder={t('find_in_file')}
                      className="w-full pl-8 pr-16 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                    />
                    <span className="absolute right-2 text-[11px] font-mono text-slate-400">
                      {editorSearchQuery ? (
                        editorMatches.length > 0 ? (
                          `${editorCurrentMatchIdx + 1}/${editorMatches.length}`
                        ) : (
                          <span className="text-rose-400">{t('no_matches')}</span>
                        )
                      ) : null}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => setEditorMatchCase((prev) => !prev)}
                    className={`px-2 py-1 rounded text-xs font-mono font-semibold transition-colors cursor-pointer ${
                      editorMatchCase
                        ? 'bg-indigo-600/30 text-indigo-300 border border-indigo-500/50'
                        : 'text-slate-400 hover:text-slate-200 bg-slate-900 border border-slate-800'
                    }`}
                    title={t('match_case')}
                  >
                    Aa
                  </button>

                  <button
                    type="button"
                    onClick={() => handleNavigateMatch(editorCurrentMatchIdx - 1)}
                    disabled={editorMatches.length === 0}
                    className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 disabled:opacity-30 border border-slate-800 transition-colors cursor-pointer"
                    title={t('find_prev')}
                  >
                    <ChevronUp className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => handleNavigateMatch(editorCurrentMatchIdx + 1)}
                    disabled={editorMatches.length === 0}
                    className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 disabled:opacity-30 border border-slate-800 transition-colors cursor-pointer"
                    title={t('find_next')}
                  >
                    <ChevronDown className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setIsEditorSearchOpen(false);
                      editorTextareaRef.current?.focus();
                    }}
                    className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {/* Editor body with Virtualized Line Numbers + Pixel-Locked Syntax Backdrop */}
              <div className="flex-1 flex min-h-0 bg-[#070b14] overflow-hidden">
                {/* Line Numbers Gutter (virtualized for 10,000+ line files) */}
                <div
                  ref={editorLineNumbersRef}
                  className={`${
                    fileLines.length >= 10000 ? 'w-14' : 'w-12'
                  } py-3 bg-[#060910] border-r border-slate-800/80 text-right pr-2 font-mono text-xs text-slate-600 select-none overflow-hidden shrink-0`}
                  style={{ lineHeight: `${EDITOR_LINE_HEIGHT}px` }}
                >
                  {editorRenderRange.startLine > 0 && (
                    <div style={{ height: `${editorRenderRange.startLine * EDITOR_LINE_HEIGHT}px` }} />
                  )}
                  {fileLines
                    .slice(editorRenderRange.startLine, editorRenderRange.endLine)
                    .map((_, idx) => {
                      const lineNum = editorRenderRange.startLine + idx + 1;
                      return (
                        <div key={lineNum} className="h-[18px]">
                          {lineNum}
                        </div>
                      );
                    })}
                  {editorRenderRange.endLine < fileLines.length && (
                    <div
                      style={{
                        height: `${(fileLines.length - editorRenderRange.endLine) * EDITOR_LINE_HEIGHT}px`,
                      }}
                    />
                  )}
                </div>

                {/* Syntax-highlighted code backdrop (viewport-virtualized) + pixel-aligned transparent textarea */}
                <div className="flex-1 relative h-full overflow-hidden">
                  {editorSyntaxEnabled && (
                    <pre
                      ref={editorHighlightRef}
                      aria-hidden="true"
                      className="absolute inset-0 m-0 p-3 font-mono text-xs leading-[18px] whitespace-pre overflow-hidden pointer-events-none select-none text-slate-200"
                      style={{
                        lineHeight: `${EDITOR_LINE_HEIGHT}px`,
                        tabSize: 4,
                        fontVariantLigatures: 'none',
                      }}
                    >
                      {editorRenderRange.startLine > 0 && (
                        <div
                          style={{ height: `${editorRenderRange.startLine * EDITOR_LINE_HEIGHT}px` }}
                        />
                      )}
                      <div
                        style={{
                          height: `${
                            Math.max(0, editorRenderRange.endLine - editorRenderRange.startLine) *
                            EDITOR_LINE_HEIGHT
                          }px`,
                        }}
                      >
                        {editorHighlightedContent}
                      </div>
                      {editorRenderRange.endLine < fileLines.length && (
                        <div
                          style={{
                            height: `${
                              (fileLines.length - editorRenderRange.endLine) * EDITOR_LINE_HEIGHT
                            }px`,
                          }}
                        />
                      )}
                      {'\n '}
                    </pre>
                  )}
                  <textarea
                    ref={editorTextareaRef}
                    value={editingFile.content}
                    onChange={(e) =>
                      setEditingFile((prev) => (prev ? { ...prev, content: e.target.value } : null))
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Tab') {
                        e.preventDefault();
                        const ta = e.currentTarget;
                        const start = ta.selectionStart;
                        const end = ta.selectionEnd;
                        const nextVal =
                          editingFile.content.slice(0, start) +
                          '  ' +
                          editingFile.content.slice(end);
                        setEditingFile((prev) => (prev ? { ...prev, content: nextVal } : null));
                        requestAnimationFrame(() => {
                          if (editorTextareaRef.current) {
                            editorTextareaRef.current.selectionStart = start + 2;
                            editorTextareaRef.current.selectionEnd = start + 2;
                          }
                        });
                      }
                    }}
                    onScroll={(e) => {
                      const top = e.currentTarget.scrollTop;
                      const left = e.currentTarget.scrollLeft;
                      const height = e.currentTarget.clientHeight;
                      updateEditorViewportForScroll(top, height);
                      if (editorLineNumbersRef.current) {
                        editorLineNumbersRef.current.scrollTop = top;
                      }
                      if (editorHighlightRef.current) {
                        editorHighlightRef.current.scrollTop = top;
                        editorHighlightRef.current.scrollLeft = left;
                      }
                    }}
                    spellCheck={false}
                    className={`relative z-10 w-full h-full p-3 bg-transparent font-mono text-xs leading-[18px] resize-none outline-none focus:ring-0 select-text whitespace-pre overflow-auto ${
                      editorSyntaxEnabled
                        ? 'text-transparent caret-indigo-400 selection:bg-indigo-500/35'
                        : 'text-slate-200 caret-indigo-400'
                    }`}
                    style={{
                      lineHeight: '18px',
                      tabSize: 4,
                      fontVariantLigatures: 'none',
                    }}
                  />
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Prompt / Confirmation Modal */}
      {promptDialog &&
        createPortal(
          <div
            className="fixed inset-0 z-[99999] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
            tabIndex={-1}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                const btn = document.getElementById('aiterminal-prompt-confirm-btn') as HTMLButtonElement | null;
                btn?.click();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setPromptDialog(null);
              }
            }}
          >
            <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl p-5 flex flex-col gap-4 animate-scale-up">
              <div className="font-semibold text-slate-100 text-sm">{promptDialog.title}</div>

              {promptDialog.type === 'delete' ? (
                <p className="text-xs text-slate-400">{t('delete_confirm_desc')}</p>
              ) : (
                <input
                  type="text"
                  value={promptDialog.value}
                  onChange={(e) =>
                    setPromptDialog((prev) => (prev ? { ...prev, value: e.target.value } : null))
                  }
                  autoFocus
                  placeholder={
                    promptDialog.type === 'new_folder'
                      ? t('folder_name_placeholder')
                      : promptDialog.type === 'new_file'
                      ? t('file_name_placeholder')
                      : t('new_name_placeholder')
                  }
                  className="w-full px-3 py-2 rounded-lg bg-[#070b14] border border-slate-700 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 font-mono"
                />
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPromptDialog(null)}
                  className="px-3 py-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 text-xs transition-colors"
                >
                  {t('cancel')}
                </button>
                <button
                  id="aiterminal-prompt-confirm-btn"
                  type="button"
                  autoFocus={promptDialog.type === 'delete'}
                  onClick={async () => {
                    const sess = getBackendSession();
                    try {
                      if (promptDialog.type === 'new_folder') {
                        const newDirPath = currentPath.endsWith('/')
                          ? `${currentPath}${promptDialog.value}`
                          : `${currentPath}/${promptDialog.value}`;
                        await invoke('create_remote_directory', {
                          session: sess,
                          ftpConfig: protocol === 'ftp' ? ftpConfig : null,
                          path: newDirPath,
                          protocol,
                        });
                      } else if (promptDialog.type === 'new_file') {
                        const newFilePath = currentPath.endsWith('/')
                          ? `${currentPath}${promptDialog.value}`
                          : `${currentPath}/${promptDialog.value}`;
                        await invoke('create_remote_file', {
                          session: sess,
                          path: newFilePath,
                        });
                      } else if (promptDialog.type === 'rename' && promptDialog.targetPath) {
                        if (promptDialog.isLocal) {
                          const normalized = promptDialog.targetPath.replace(/\\/g, '/');
                          const lastSlash = normalized.lastIndexOf('/');
                          const parent = lastSlash >= 0 ? normalized.substring(0, lastSlash) : '';
                          const sep = promptDialog.targetPath.includes('/') ? '/' : '\\';
                          const newTarget = parent ? `${parent}${sep}${promptDialog.value}` : promptDialog.value;
                          await invoke('rename_local_item', {
                            oldPath: promptDialog.targetPath,
                            newPath: newTarget,
                          });
                          loadLocalDirectory(localCurrentPath, true);
                        } else {
                          const parent = promptDialog.targetPath.substring(
                            0,
                            promptDialog.targetPath.lastIndexOf('/')
                          );
                          const newTarget = `${parent}/${promptDialog.value}`;
                          await invoke('rename_remote_item', {
                            session: sess,
                            ftpConfig: protocol === 'ftp' ? ftpConfig : null,
                            oldPath: promptDialog.targetPath,
                            newPath: newTarget,
                            protocol,
                          });
                          loadRemoteDirectory(currentPath, true);
                        }
                      } else if (promptDialog.type === 'delete') {
                        const pathsToDelete = promptDialog.targetPaths && promptDialog.targetPaths.length > 0
                          ? promptDialog.targetPaths
                          : promptDialog.targetPath
                          ? [promptDialog.targetPath]
                          : [];

                        if (promptDialog.isLocal) {
                          for (const p of pathsToDelete) {
                            const fileObj = localFiles.find((f) => f.path === p);
                            const isDir = fileObj ? fileObj.is_dir : !!promptDialog.isDir;
                            await invoke('delete_local_item', {
                              path: p,
                              isDir,
                            });
                          }
                          setSelectedLocalFiles([]);
                          loadLocalDirectory(localCurrentPath, true);
                        } else {
                          for (const p of pathsToDelete) {
                            const fileObj = files.find((f) => f.path === p);
                            const isDir = fileObj ? fileObj.is_dir : !!promptDialog.isDir;
                            await invoke('delete_remote_item', {
                              session: sess,
                              ftpConfig: protocol === 'ftp' ? ftpConfig : null,
                              path: p,
                              isDir,
                              protocol,
                            });
                          }
                          setSelectedRemoteFiles([]);
                          loadRemoteDirectory(currentPath, true);
                        }
                      }
                      showToast(t('success'));
                    } catch (err) {
                      showToast(`${t('failed')}: ${err}`);
                    }
                    setPromptDialog(null);
                  }}
                  className={`px-3 py-1.5 rounded-lg text-white text-xs font-medium transition-all ${
                    promptDialog.type === 'delete'
                      ? 'bg-rose-600 hover:bg-rose-500 shadow-md shadow-rose-600/30'
                      : 'bg-indigo-600 hover:bg-indigo-500 shadow-md shadow-indigo-600/30'
                  }`}
                >
                  {t('confirm')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* FTP Connection Settings Modal */}
      {isFtpModalOpen &&
        createPortal(
          <div className="fixed inset-0 z-[99999] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl p-5 flex flex-col gap-4 animate-scale-up">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div className="flex items-center gap-2 font-semibold text-slate-100 text-sm">
                  <Server className="w-4 h-4 text-indigo-400" />
                  <span>{t('ftp_settings')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setIsFtpModalOpen(false)}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-3 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1">{t('ftp_host')}</label>
                  <input
                    type="text"
                    value={ftpConfig.host}
                    onChange={(e) => setFtpConfig({ ...ftpConfig, host: e.target.value })}
                    placeholder="192.168.1.100"
                    className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">{t('ftp_port')}</label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={ftpPortInput}
                    placeholder="21"
                    onChange={(e) => {
                      const cleaned = e.target.value.replace(/[^\d]/g, '');
                      setFtpPortInput(cleaned);
                      const parsed = parseInt(cleaned, 10);
                      if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 65535) {
                        setFtpConfig((prev) => ({ ...prev, port: parsed }));
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseInt(ftpPortInput, 10);
                      const resolved = !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 21;
                      setFtpPortInput(String(resolved));
                      setFtpConfig((prev) => ({ ...prev, port: resolved }));
                    }}
                    className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">{t('ftp_user')}</label>
                  <input
                    type="text"
                    value={ftpConfig.user || ''}
                    onChange={(e) => setFtpConfig({ ...ftpConfig, user: e.target.value })}
                    placeholder="anonymous"
                    className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">{t('ftp_password')}</label>
                  <input
                    type="password"
                    value={ftpConfig.password || ''}
                    onChange={(e) => setFtpConfig({ ...ftpConfig, password: e.target.value })}
                    className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsFtpModalOpen(false)}
                  className="px-3 py-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 text-xs"
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const parsed = parseInt(ftpPortInput, 10);
                    const resolvedPort = !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 21;
                    const nextFtp = { ...ftpConfig, port: resolvedPort };
                    setFtpConfig(nextFtp);
                    setFtpPortInput(String(resolvedPort));
                    setProtocol('ftp');
                    setIsFtpModalOpen(false);
                    loadRemoteDirectory('/', true, { protocol: 'ftp', ftpConfig: nextFtp });
                  }}
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shadow-md shadow-indigo-600/30 cursor-pointer"
                >
                  {t('connect_ftp')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* SFTP Connection Settings Modal (Re-editable SFTP parameters) */}
      {isSftpModalOpen &&
        createPortal(
          <div className="fixed inset-0 z-[99999] bg-black/70 backdrop-blur-md flex items-center justify-center p-4">
            <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-800/90 shadow-2xl p-5 flex flex-col gap-4 animate-scale-up">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div className="flex items-center gap-2 font-semibold text-slate-100 text-sm">
                  <Server className="w-4 h-4 text-indigo-400" />
                  <span>{t('sftp_settings')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setIsSftpModalOpen(false)}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-3 text-xs">
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="col-span-2">
                    <label className="block text-slate-400 mb-1">{t('sftp_host')}</label>
                    <input
                      type="text"
                      value={sftpDraft.host}
                      onChange={(e) => setSftpDraft((prev) => ({ ...prev, host: e.target.value }))}
                      placeholder="192.168.1.100"
                      className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-400 mb-1">{t('sftp_port')}</label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={sftpDraft.port}
                      placeholder="22"
                      onChange={(e) =>
                        setSftpDraft((prev) => ({
                          ...prev,
                          port: e.target.value.replace(/[^\d]/g, ''),
                        }))
                      }
                      className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">{t('ftp_user')}</label>
                  <input
                    type="text"
                    value={sftpDraft.user}
                    onChange={(e) => setSftpDraft((prev) => ({ ...prev, user: e.target.value }))}
                    placeholder="root"
                    className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">{t('ftp_password')}</label>
                  <input
                    type="password"
                    value={sftpDraft.password}
                    onChange={(e) => setSftpDraft((prev) => ({ ...prev, password: e.target.value }))}
                    className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">{t('sftp_key_path')}</label>
                  <input
                    type="text"
                    value={sftpDraft.keyPath}
                    onChange={(e) => setSftpDraft((prev) => ({ ...prev, keyPath: e.target.value }))}
                    placeholder={t('sftp_key_path_placeholder')}
                    className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800">
                <div>
                  {session?.type === 'ssh' && sftpConfig && (
                    <button
                      type="button"
                      onClick={() => {
                        setSftpConfig(null);
                        setProtocol('sftp');
                        setIsSftpModalOpen(false);
                        loadRemoteDirectory('~', true, { protocol: 'sftp', sftpConfig: null });
                      }}
                      className="px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-cyan-300 text-xs cursor-pointer"
                    >
                      {t('reset_to_session_defaults')}
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsSftpModalOpen(false)}
                    className="px-3 py-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 text-xs cursor-pointer"
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const parsed = parseInt(sftpDraft.port, 10);
                      const resolvedPort = !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 22;
                      const nextSftp = {
                        host: sftpDraft.host.trim(),
                        port: resolvedPort,
                        user: sftpDraft.user.trim(),
                        password: sftpDraft.password,
                        keyPath: sftpDraft.keyPath.trim(),
                      };
                      setSftpConfig(nextSftp);
                      setProtocol('sftp');
                      setIsSftpModalOpen(false);
                      loadRemoteDirectory('~', true, { protocol: 'sftp', sftpConfig: nextSftp });
                    }}
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shadow-md shadow-indigo-600/30 cursor-pointer"
                  >
                    {t('connect_sftp')}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Floating Pointer Drag Badge with '+' Copy indicator */}
      {activePointerDrag &&
        createPortal(
          <div
            className="fixed pointer-events-none z-[99999] flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#0c1220]/95 border border-indigo-500/60 shadow-2xl backdrop-blur-md text-xs text-white select-none animate-in fade-in duration-75"
            style={{
              left: activePointerDrag.cursorX + 16,
              top: activePointerDrag.cursorY + 16,
            }}
          >
            {activePointerDrag.targetPane ? (
              <div className="w-4 h-4 rounded-full bg-emerald-500 flex items-center justify-center text-[11px] font-bold text-black shadow-sm flex-shrink-0">
                +
              </div>
            ) : (
              <Files className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
            )}
            <span className="font-medium truncate max-w-[160px]">
              {activePointerDrag.files.length > 1
                ? `${activePointerDrag.files.length} ${t('file_count')}`
                : activePointerDrag.files[0]?.name}
            </span>
            {activePointerDrag.targetPane && (
              <span className="text-emerald-400 font-medium flex items-center gap-1">
                &rarr; {activePointerDrag.targetFolder
                  ? activePointerDrag.targetFolder.replace(/\\/g, '/').split('/').pop()
                  : (activePointerDrag.targetPane === 'remote' ? t('remote_pane') : t('local_pane'))}
              </span>
            )}
          </div>,
          document.body
        )}
    </div>
  );
};
