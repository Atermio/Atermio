import React, { useState, useEffect, useRef } from 'react';
import { Session, SessionGroup, SavedSession } from '../types';
import {
  Terminal,
  Server,
  Network,
  Monitor,
  Cpu,
  Plus,
  Settings,
  Sparkles,
  Folder,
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
} from 'lucide-react';

interface SidebarProps {
  // 活跃会话标签
  activeSessions: Session[];
  activeSessionId: string;
  onSelectActiveSession: (id: string) => void;
  onCloseActiveSession: (id: string) => void;

  // 持久化分组与会话
  groups: SessionGroup[];
  savedSessions: SavedSession[];
  onOpenSavedSession: (session: SavedSession) => void;
  onOpenSessionInNewTab?: (session: SavedSession) => void;
  onOpenAllGroupSessions?: (groupId: string) => void;
  onDuplicateSession?: (session: SavedSession) => void;
  onNewSessionInGroup: (groupId: string) => void;
  onEditSavedSession: (session: SavedSession) => void;
  onDeleteSavedSession: (id: string) => void;
  onAddGroup: (name: string) => void;
  onRenameGroup: (id: string, newName: string) => void;
  onDeleteGroup: (id: string) => void;
  onToggleGroupCollapse: (id: string) => void;

  onOpenSettings: () => void;
  isAiEnabled: boolean;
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
  onAddGroup,
  onRenameGroup,
  onDeleteGroup,
  onToggleGroupCollapse,
  onOpenSettings,
  isAiEnabled,
}) => {
  const [newGroupPromptOpen, setNewGroupPromptOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editGroupName, setEditGroupName] = useState('');

  // 专用右键上下文菜单状态
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    type: 'group' | 'session' | 'empty';
    group?: SessionGroup;
    session?: SavedSession;
  } | null>(null);

  // 需求 1: 会话导航宽度横向拖动调整状态与持久化
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_sidebar_width');
      if (saved) {
        const val = parseInt(saved, 10);
        if (!isNaN(val) && val >= 180 && val <= 600) return val;
      }
    } catch {}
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
      localStorage.setItem('aiterminal_sidebar_width', String(sidebarWidth));
    } catch {}
  }, [sidebarWidth]);

  // 全局点击或 ESC 关闭右键菜单
  useEffect(() => {
    const handleCloseMenu = () => setContextMenu(null);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('click', handleCloseMenu);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('click', handleCloseMenu);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const getIcon = (type: Session['type'], className: string = 'w-3.5 h-3.5') => {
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
    }
  };

  const handleCreateGroup = (e: React.FormEvent) => {
    e.preventDefault();
    if (newGroupName.trim()) {
      onAddGroup(newGroupName.trim());
      setNewGroupName('');
      setNewGroupPromptOpen(false);
    }
  };

  const handleSaveRenameGroup = (id: string) => {
    if (editGroupName.trim()) {
      onRenameGroup(id, editGroupName.trim());
    }
    setEditingGroupId(null);
  };

  // 获取当前在主工作区聚焦激活的会话对象
  const currentActiveSession = activeSessions.find((s) => s.id === activeSessionId);

  // 检查已保存会话是否为当前激活的会话
  const checkIsSessionActive = (saved: SavedSession) => {
    if (!currentActiveSession) return false;
    return Boolean(
      currentActiveSession.savedId === saved.id ||
      currentActiveSession.id === saved.id ||
      (
        currentActiveSession.name === saved.name &&
        currentActiveSession.type === saved.type &&
        currentActiveSession.host === saved.host &&
        currentActiveSession.port === saved.port &&
        currentActiveSession.serialPort === saved.serialPort
      )
    );
  };

  // 检查已保存会话是否已在标签页中打开
  const checkIsSessionOpen = (saved: SavedSession) => {
    return activeSessions.some(
      (s) =>
        s.savedId === saved.id ||
        s.id === saved.id ||
        (
          s.name === saved.name &&
          s.type === saved.type &&
          s.host === saved.host &&
          s.port === saved.port &&
          s.serialPort === saved.serialPort
        )
    );
  };

  return (
    <div
      style={{ width: `${sidebarWidth}px` }}
      className="h-full bg-[#0b0f1a] border-r border-slate-800 flex flex-col justify-between select-none relative flex-shrink-0"
    >
      {/* 顶部标题与快速动作 */}
      <div className="flex-shrink-0">
        <div className="h-11 px-3 border-b border-slate-800/80 flex items-center justify-between">
          <div className="flex items-center gap-2 text-slate-300">
            <FolderOpen className="w-4 h-4 text-indigo-400" />
            <span className="font-semibold text-xs tracking-wide">会话导航</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setNewGroupPromptOpen(true)}
              className="p-1 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
              title="新建会话分组 (New Group)"
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onNewSessionInGroup('default')}
              className="p-1 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
              title="新建会话 (New Session)"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 新建分组浮动小输入栏 */}
        {newGroupPromptOpen && (
          <form onSubmit={handleCreateGroup} className="p-2 bg-slate-900 border-b border-slate-800 flex items-center gap-1.5 animate-in fade-in">
            <input
              type="text"
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              placeholder="输入分组名称..."
              autoFocus
              className="flex-1 px-2 py-1 bg-slate-950 border border-slate-700 rounded text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            />
            <button
              type="submit"
              className="px-2 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-xs font-medium"
            >
              确定
            </button>
            <button
              type="button"
              onClick={() => setNewGroupPromptOpen(false)}
              className="p-1 text-slate-400 hover:text-slate-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </form>
        )}
      </div>

      {/* 中间主要滚动区 */}
      <div className="flex-1 overflow-y-auto px-2 py-2 space-y-3">
        {/* 区域 1: 活跃工作区会话标签 */}
        <div>
          <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider px-1.5 py-0.5 flex items-center justify-between">
            <span>活跃会话 ({activeSessions.length})</span>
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
                      ? 'bg-slate-800 text-slate-100 font-medium border border-slate-700/60 shadow-xs'
                      : 'text-slate-400 hover:bg-slate-850 hover:text-slate-200'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate flex-1 mr-1">
                    {getIcon(session.type)}
                    <span className="truncate text-left text-xs">{session.name}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {isActive && <div className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
                    {activeSessions.length > 1 && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseActiveSession(session.id);
                        }}
                        className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-slate-700 text-slate-400 hover:text-slate-100 transition-opacity"
                        title="关闭此会话"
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

        {/* 区域 2: 持久化会话树与分组管理 (Session Tree & Groups) */}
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
            <span>会话管理器 (已保存)</span>
            <button
              type="button"
              onClick={() => setNewGroupPromptOpen(true)}
              className="flex items-center gap-1 text-[11px] text-indigo-400 hover:text-indigo-300 font-normal normal-case px-1.5 py-0.5 rounded hover:bg-slate-800 transition-colors cursor-pointer"
              title="手动添加新会话分组"
            >
              <FolderPlus className="w-3 h-3" />
              <span>+ 添加分组</span>
            </button>
          </div>

          <div className="space-y-1.5 mt-1.5">
            {groups.map((group) => {
              const groupSessions = savedSessions.filter((s) => s.groupId === group.id);
              const isCollapsed = group.collapsed ?? false;
              const isEditing = editingGroupId === group.id;
              const hasActiveInGroup = groupSessions.some(checkIsSessionActive);

              return (
                <div key={group.id} className="rounded-lg bg-slate-900/40 border border-slate-800/60 overflow-hidden">
                  {/* 分组头部 */}
                  <div
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setContextMenu({
                        x: e.clientX,
                        y: e.clientY,
                        type: 'group',
                        group,
                      });
                    }}
                    className="group flex items-center justify-between px-2 py-1.5 bg-slate-900/80 hover:bg-slate-850 transition-colors cursor-pointer"
                  >
                    {isEditing ? (
                      <div className="flex items-center gap-1 flex-1">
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
                        onClick={() => onToggleGroupCollapse(group.id)}
                        className="flex items-center gap-1.5 flex-1 cursor-pointer truncate"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                        )}
                        {isCollapsed ? (
                          <Folder className="w-3.5 h-3.5 text-indigo-400/80" />
                        ) : (
                          <FolderOpen className="w-3.5 h-3.5 text-indigo-400" />
                        )}
                        <span className="text-xs font-medium text-slate-300 truncate">{group.name}</span>
                        <span className="text-[10px] text-slate-500 ml-0.5">({groupSessions.length})</span>
                        {hasActiveInGroup && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-xs shadow-emerald-400/50 ml-1.5 flex-shrink-0 animate-pulse"
                            title="当前激活的会话在此分组下"
                          />
                        )}
                      </div>
                    )}

                    {/* 分组悬浮工具 */}
                    <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1 transition-opacity">
                      <button
                        onClick={() => onNewSessionInGroup(group.id)}
                        className="p-0.5 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-750"
                        title="在此分组下新建会话"
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                      {!group.isDefault && (
                        <>
                          <button
                            onClick={() => {
                              setEditingGroupId(group.id);
                              setEditGroupName(group.name);
                            }}
                            className="p-0.5 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-750"
                            title="重命名分组"
                          >
                            <Edit2 className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() => onDeleteGroup(group.id)}
                            className="p-0.5 text-slate-400 hover:text-rose-400 rounded hover:bg-slate-750"
                            title="删除分组"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* 分组下的会话列表 */}
                  {!isCollapsed && (
                    <div className="p-1 space-y-0.5 border-t border-slate-800/40">
                      {groupSessions.length === 0 ? (
                        <div className="text-[10px] text-slate-600 px-3 py-1.5 italic">暂无会话，点击 + 添加</div>
                      ) : (
                        groupSessions.map((session) => {
                          const isCurrentActive = checkIsSessionActive(session);
                          const isOpen = checkIsSessionOpen(session);

                          return (
                            <div
                              key={session.id}
                              className={`group relative flex items-center justify-between px-2.5 py-1.5 rounded-md text-xs transition-all cursor-pointer ${
                                isCurrentActive
                                  ? 'bg-indigo-950/70 text-slate-100 font-medium border border-indigo-500/70 shadow-xs shadow-indigo-950/60 before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-1 before:bg-indigo-400 before:rounded-r'
                                  : isOpen
                                  ? 'text-slate-200 bg-slate-850/50 hover:bg-slate-800 hover:text-white border border-slate-750/60'
                                  : 'text-slate-400 hover:bg-slate-800/80 hover:text-slate-200 border border-transparent'
                              }`}
                              onClick={() => onOpenSavedSession(session)}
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
                              title={isCurrentActive ? "当前激活的会话 (右键展开菜单)" : "单击或双击打开并连接此会话 (右键展开菜单)"}
                            >
                              <div className="flex items-center gap-2 truncate flex-1 mr-1">
                                {getIcon(session.type, isCurrentActive ? 'w-3.5 h-3.5' : 'w-3 h-3')}
                                <div className="truncate flex flex-col text-left">
                                  <span className={`truncate text-xs ${isCurrentActive ? 'font-semibold text-white' : 'font-medium'}`}>
                                    {session.name}
                                  </span>
                                  <span className={`truncate text-[10px] font-mono ${isCurrentActive ? 'text-indigo-300/80' : 'text-slate-500'}`}>
                                    {session.type === 'serial'
                                      ? `${session.serialPort || 'COM1'}:${session.baudRate || 9600}`
                                      : session.type === 'local'
                                      ? '本地控制台'
                                      : `${session.user ? `${session.user}@` : ''}${session.host || '127.0.0.1'}:${session.port || 22}`}
                                  </span>
                                </div>
                              </div>

                              {/* 状态指示器与悬浮操作按钮 */}
                              <div className="flex items-center gap-1.5 flex-shrink-0">
                                {isCurrentActive ? (
                                  <div className="flex items-center gap-1 mr-0.5">
                                    <span className="px-1.5 py-0.2 text-[9px] rounded font-medium bg-indigo-500/25 text-indigo-300 border border-indigo-500/40">
                                      激活
                                    </span>
                                    <div className="w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-xs shadow-emerald-400/60 animate-pulse" title="已连接并激活" />
                                  </div>
                                ) : isOpen ? (
                                  <div className="w-1.5 h-1.5 rounded-full bg-slate-500 mr-0.5" title="已在后台标签页打开" />
                                ) : null}

                                {/* 悬浮操作按钮 */}
                                <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1 transition-opacity">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenSavedSession(session);
                                    }}
                                    className="p-1 text-slate-400 hover:text-emerald-400 rounded hover:bg-slate-700/60"
                                    title="打开并连接"
                                  >
                                    <Play className="w-2.5 h-2.5 fill-current" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onEditSavedSession(session);
                                    }}
                                    className="p-1 text-slate-400 hover:text-indigo-300 rounded hover:bg-slate-700/60"
                                    title="编辑会话与账号密码"
                                  >
                                    <Edit2 className="w-2.5 h-2.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onDeleteSavedSession(session.id);
                                    }}
                                    className="p-1 text-slate-400 hover:text-rose-400 rounded hover:bg-slate-700/60"
                                    title="删除会话"
                                  >
                                    <Trash2 className="w-2.5 h-2.5" />
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {/* 手动添加分组底部入口 */}
            <button
              type="button"
              onClick={() => setNewGroupPromptOpen(true)}
              className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg border border-dashed border-slate-800 hover:border-indigo-500/50 hover:bg-indigo-950/20 text-slate-400 hover:text-indigo-300 text-xs transition-all mt-2 cursor-pointer"
            >
              <FolderPlus className="w-3.5 h-3.5 text-indigo-400" />
              <span>+ 手动添加会话分组</span>
            </button>
          </div>
        </div>
      </div>

      {/* 底部 AI 状态指示与设置 */}
      <div className="p-2 border-t border-slate-800/80 space-y-1 flex-shrink-0">
        <button
          onClick={onOpenSettings}
          className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-300 hover:border-slate-700 transition-colors"
        >
          <div className="flex items-center gap-1.5">
            <Sparkles className={`w-3.5 h-3.5 ${isAiEnabled ? 'text-indigo-400' : 'text-slate-500'}`} />
            <span className="text-[11px]">{isAiEnabled ? 'AI Agent: 就绪' : 'AI 未启用'}</span>
          </div>
          <div className={`w-2 h-2 rounded-full ${isAiEnabled ? 'bg-indigo-400 animate-pulse' : 'bg-slate-600'}`} />
        </button>

        <button
          onClick={onOpenSettings}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors"
        >
          <Settings className="w-4 h-4" />
          <span>系统与大模型设置</span>
        </button>
      </div>

      {/* 专用右键上下文菜单 (Dedicated Context Menu) */}
      {contextMenu && (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/10"
            onClick={() => setContextMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setContextMenu(null);
            }}
          />
          <div
            className="fixed z-50 min-w-[180px] bg-[#0c1220]/95 backdrop-blur-md border border-slate-700/80 rounded-xl shadow-2xl py-1.5 px-1 text-xs text-slate-200 select-none animate-in fade-in zoom-in-95 duration-100"
            style={{
              left: Math.min(contextMenu.x, window.innerWidth - 190),
              top: Math.min(contextMenu.y, window.innerHeight - 230),
            }}
          >
            {/* 分组右键菜单项 */}
            {contextMenu.type === 'group' && contextMenu.group && (
              <>
                <div className="px-2.5 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider border-b border-slate-800/80 mb-1 flex items-center gap-1.5">
                  <Folder className="w-3 h-3 text-indigo-400" />
                  <span className="truncate">{contextMenu.group.name}</span>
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
                  <span>在此分组新建会话</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenAllGroupSessions) {
                      onOpenAllGroupSessions(contextMenu.group!.id);
                    } else {
                      const groupSessions = savedSessions.filter((s) => s.groupId === contextMenu.group!.id);
                      groupSessions.forEach((s) => onOpenSavedSession(s));
                    }
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-xs transition-colors cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 text-emerald-400" />
                  <span>打开该分组所有会话</span>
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
                  <span>重命名分组</span>
                </button>
                {!contextMenu.group.isDefault && (
                  <>
                    <div className="h-px bg-slate-800 my-1" />
                    <button
                      type="button"
                      onClick={() => {
                        onDeleteGroup(contextMenu.group!.id);
                        setContextMenu(null);
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-rose-500/20 text-rose-300 text-left text-xs transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                      <span>删除分组</span>
                    </button>
                  </>
                )}
              </>
            )}

            {/* 会话项右键菜单项 */}
            {contextMenu.type === 'session' && contextMenu.session && (
              <>
                <div className="px-2.5 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider border-b border-slate-800/80 mb-1 flex items-center gap-1.5">
                  {getIcon(contextMenu.session.type, 'w-3 h-3')}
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
                  <span>打开并连接</span>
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
                  <span>在新标签页打开</span>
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
                  <span>编辑会话属性</span>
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
                  <span>复制此会话</span>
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
                  <span>删除会话</span>
                </button>
              </>
            )}

            {/* 空白区域右键菜单项 */}
            {contextMenu.type === 'empty' && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setNewGroupPromptOpen(true);
                    setContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-indigo-600/30 hover:text-indigo-200 text-left text-xs transition-colors cursor-pointer"
                >
                  <FolderPlus className="w-3.5 h-3.5 text-indigo-400" />
                  <span>新建会话分组</span>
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
                  <span>新建快速会话</span>
                </button>
              </>
            )}
          </div>
        </>
      )}

      {/* 需求 1: 侧边栏右侧横向拖动手柄（支持鼠标左右拖动调整宽度，双击快速重置） */}
      <div
        onMouseDown={(e) => {
          e.preventDefault();
          dragStartXRef.current = e.clientX;
          dragStartWidthRef.current = sidebarWidth;
          setIsDragging(true);
        }}
        onDoubleClick={() => {
          setSidebarWidth(256);
        }}
        className={`absolute top-0 -right-1 w-2.5 h-full cursor-col-resize z-30 flex items-center justify-center transition-colors group ${
          isDragging ? 'bg-indigo-500/80 shadow-[0_0_8px_rgba(99,102,241,0.6)]' : 'hover:bg-indigo-500/35'
        }`}
        title="按住左右拖动调整导航栏宽度，双击恢复默认"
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
