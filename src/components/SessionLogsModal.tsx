import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  X,
  FileText,
  FolderOpen,
  RefreshCw,
  Copy,
  Check,
  Trash2,
  Search,
  ListFilter,
  Video,
  PanelLeftClose,
  PanelLeftOpen,
  BookOpen,
  Terminal,
} from 'lucide-react';
import { AiConfig, RecordingMeta, SavedSession, Session } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { renderTerminalColorizedOutput } from '../utils/terminalColorizer';
import { formatSessionLogForMarkdown } from '../utils/aiLogFormatter';
import { MarkdownRenderer } from './MarkdownRenderer';
import { SessionReplayPlayer } from './SessionReplayPlayer';
import { formatDurationHms } from '../utils/domRecorder';
import {
  LogFileInfo,
  listSessionLogs,
  listAllSessionLogs,
  readSessionLogContent,
  deleteSessionLog,
  openLogFolder,
  isAutoLogEnabled,
  getCustomLogDir,
  getDefaultLogDir,
} from '../utils/logging';

interface SessionLogsModalProps {
  session: SavedSession | Session | null;
  isOpen: boolean;
  onClose: () => void;
  aiConfig?: AiConfig;
  initialView?: 'logs' | 'recordings';
}

export const SessionLogsModal: React.FC<SessionLogsModalProps> = ({
  session,
  isOpen,
  onClose,
  aiConfig,
  initialView = 'logs',
}) => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const [viewTab, setViewTab] = useState<'logs' | 'recordings'>(initialView);
  const [logs, setLogs] = useState<LogFileInfo[]>([]);
  const [selectedLog, setSelectedLog] = useState<LogFileInfo | null>(null);
  const [logContent, setLogContent] = useState<string>('');
  const [recordings, setRecordings] = useState<RecordingMeta[]>([]);
  const [selectedRec, setSelectedRec] = useState<RecordingMeta | null>(null);
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isCopied, setIsCopied] = useState(false);
  const [activeLogDir, setActiveLogDir] = useState<string>('');
  const [filterMode, setFilterMode] = useState<'current' | 'all'>('current');
  const [showRecList, setShowRecList] = useState<boolean>(true);
  const [logRenderMode, setLogRenderMode] = useState<'markdown' | 'raw'>(() => {
    try {
      const saved = localStorage.getItem('atermio_session_log_view_mode');
      return saved === 'raw' ? 'raw' : 'markdown';
    } catch {
      return 'markdown';
    }
  });

  const handleSetLogRenderMode = (mode: 'markdown' | 'raw') => {
    setLogRenderMode(mode);
    try {
      localStorage.setItem('atermio_session_log_view_mode', mode);
    } catch {
      // Ignore storage errors in restricted environments
    }
  };

  const renderedLogContent = useMemo(() => {
    if (!logContent || logRenderMode !== 'raw') return null;
    // Cap rich colorization at 2500 lines to keep massive audit logs snappy
    if (logContent.length > 250_000) {
      return logContent;
    }
    return renderTerminalColorizedOutput(logContent, false, undefined, undefined, theme);
  }, [logContent, logRenderMode, theme]);

  const markdownLogContent = useMemo(() => {
    if (!logContent || logRenderMode !== 'markdown') return '';
    // Cap Markdown rendering for ultra-large logs to preserve smooth scrolling
    const slice =
      logContent.length > 180_000
        ? `${logContent.slice(0, 180_000)}\n\n...`
        : logContent;
    return formatSessionLogForMarkdown(slice);
  }, [logContent, logRenderMode]);

  const autoLogging = isAutoLogEnabled();

  const selectedLogRef = useRef(selectedLog);
  selectedLogRef.current = selectedLog;
  const selectedRecRef = useRef(selectedRec);
  selectedRecRef.current = selectedRec;

  const loadContent = useCallback(
    async (path: string) => {
      try {
        const content = await readSessionLogContent(path);
        setLogContent(content);
      } catch {
        setLogContent(t('log_load_failed'));
      }
    },
    [t]
  );

  const loadLogs = useCallback(
    async (mode: 'current' | 'all') => {
      setIsLoading(true);
      try {
        let list: LogFileInfo[] = [];
        if (mode === 'current' && session) {
          list = await listSessionLogs(session.id, session.name, session.host);
        } else {
          list = await listAllSessionLogs();
        }
        setLogs(list);
        if (list.length > 0) {
          const curSel = selectedLogRef.current;
          if (!curSel || !list.some((l) => l.path === curSel.path)) {
            setSelectedLog(list[0]);
            loadContent(list[0].path);
          }
        } else {
          setSelectedLog(null);
          setLogContent('');
        }
      } catch (e) {
        console.error(e);
      } finally {
        setIsLoading(false);
      }
    },
    [session, loadContent]
  );

  const loadRecordings = useCallback(async () => {
    setIsLoading(true);
    try {
      const custom = getCustomLogDir() || null;
      const list = await invoke<RecordingMeta[]>('list_recordings', { customLogDir: custom });
      setRecordings(list);
      if (list.length > 0) {
        const curSel = selectedRecRef.current;
        if (!curSel || !list.some((r) => r.path === curSel.path)) {
          setSelectedRec(list[0]);
        }
      } else {
        setSelectedRec(null);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setViewTab(initialView);
      loadLogs(filterMode);
      loadRecordings();
      const custom = getCustomLogDir();
      if (custom) {
        setActiveLogDir(custom);
      } else {
        getDefaultLogDir().then(setActiveLogDir);
      }
    }
  }, [isOpen, session, filterMode, initialView, loadLogs, loadRecordings]);

  if (!isOpen) return null;

  const handleSelect = (item: LogFileInfo) => {
    setSelectedLog(item);
    loadContent(item.path);
  };

  const handleDelete = async (item: LogFileInfo) => {
    if (!window.confirm(t('delete_log_confirm'))) return;
    try {
      await deleteSessionLog(item.path);
      await loadLogs(filterMode);
    } catch (e) {
      alert(String(e));
    }
  };

  const handleCopy = () => {
    if (!logContent) return;
    navigator.clipboard.writeText(logContent).then(() => {
      setIsCopied(true);
      setTimeout(() => setIsCopied(false), 2000);
    });
  };

  const formatBytes = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const formatDate = (ts: number) => {
    if (!ts) return '';
    return new Date(ts * 1000).toLocaleString(lang === 'zh-CN' ? 'zh-CN' : 'en-US', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  };

  const filteredLogs = logs.filter((l) =>
    l.name.toLowerCase().includes(search.toLowerCase())
  );

  const filteredRecordings = recordings.filter((r) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      r.title.toLowerCase().includes(q) ||
      r.host.toLowerCase().includes(q) ||
      r.filename.toLowerCase().includes(q)
    );
  });

  const handleDeleteRecording = async (item: RecordingMeta) => {
    if (!window.confirm(t('rec_delete_confirm'))) return;
    try {
      await invoke('delete_recording', { path: item.path });
      await loadRecordings();
    } catch (e) {
      alert(String(e));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div
        className={`bg-[#0c1220] border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden transition-all duration-150 ${
          viewTab === 'recordings'
            ? 'w-[95vw] max-w-[1680px] h-[92vh]'
            : 'w-[92vw] max-w-[1260px] h-[88vh]'
        }`}
      >
        {/* Header bar */}
        <div className="min-h-14 py-2 px-5 border-b border-slate-800/80 flex items-center justify-between gap-3 bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
              <FileText className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-sm font-semibold text-slate-100 whitespace-nowrap shrink-0">
                  {t('session_logs_title')}
                </h2>
                {session && (
                  <span
                    className="text-xs px-2 py-0.5 rounded bg-indigo-950/60 border border-indigo-500/30 text-indigo-300 font-mono truncate max-w-[220px]"
                    title={
                      session.host && !session.name.includes(session.host)
                        ? `${session.name} (${session.host})`
                        : session.name
                    }
                  >
                    {session.host && !session.name.includes(session.host)
                      ? `${session.name} (${session.host})`
                      : session.name}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-400 truncate">{t('session_logs_subtitle')}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 whitespace-nowrap">
            {/* Text Logs vs Vector Recordings Switcher */}
            <div className="bg-[#0b101d] p-0.5 rounded-lg border border-slate-700/80 flex items-center text-xs shrink-0">
              <button
                type="button"
                onClick={() => setViewTab('logs')}
                className={`px-2.5 py-1 rounded text-xs transition-colors flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0 ${
                  viewTab === 'logs'
                    ? 'bg-indigo-600 text-white font-medium shadow-xs'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileText className="w-3 h-3 shrink-0" />
                <span>{t('rec_tab_text_logs')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setViewTab('recordings');
                  void loadRecordings();
                }}
                className={`px-2.5 py-1 rounded text-xs transition-colors flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0 ${
                  viewTab === 'recordings'
                    ? 'bg-indigo-600 text-white font-medium shadow-xs'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Video className="w-3 h-3 shrink-0" />
                <span>
                  {t('rec_tab_recordings')} ({recordings.length})
                </span>
              </button>
            </div>

            {viewTab === 'logs' && (
            <div className="bg-[#0b101d] p-0.5 rounded-lg border border-slate-700/80 flex items-center text-xs shrink-0">
              <button
                type="button"
                onClick={() => setFilterMode('current')}
                className={`px-2.5 py-1 rounded text-xs transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  filterMode === 'current'
                    ? 'bg-indigo-600 text-white font-medium shadow-xs'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {t('current_log_filter')}
              </button>
              <button
                type="button"
                onClick={() => setFilterMode('all')}
                className={`px-2.5 py-1 rounded text-xs transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  filterMode === 'all'
                    ? 'bg-indigo-600 text-white font-medium shadow-xs'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {t('all_log_filter')}
              </button>
            </div>
            )}

            {viewTab === 'recordings' && (
              <button
                type="button"
                onClick={() => setShowRecList((v) => !v)}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                title={showRecList ? t('rec_hide_list_tip') : t('rec_show_list_tip')}
              >
                {showRecList ? (
                  <PanelLeftClose className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                ) : (
                  <PanelLeftOpen className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                )}
                <span>{showRecList ? t('rec_hide_list') : t('rec_show_list')}</span>
              </button>
            )}

            <button
              onClick={() => openLogFolder()}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              title={t('open_log_folder_tip')}
            >
              <FolderOpen className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <span>{t('open_log_dir')}</span>
            </button>
            <button
              onClick={() => (viewTab === 'logs' ? loadLogs(filterMode) : loadRecordings())}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors cursor-pointer shrink-0"
              title={t('refresh_logs_tip')}
            >
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Auto logging status and path */}
        <div className="px-6 py-2 bg-[#080e1b] border-b border-slate-800/80 flex items-center justify-between text-[11px] select-none flex-shrink-0">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                autoLogging ? 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]' : 'bg-slate-500'
              }`}
            />
            <span className={autoLogging ? 'text-emerald-400 font-medium' : 'text-slate-400'}>
              {autoLogging ? t('auto_log_enabled_tip') : t('auto_log_disabled_tip')}
            </span>
          </div>
          <div className="text-slate-400 font-mono text-[10px] truncate max-w-[420px]" title={activeLogDir}>
            {t('log_dir_label')}: {activeLogDir}
          </div>
        </div>

        {/* Main split pane: Left file list, Right log viewer or Replay player */}
        {viewTab === 'recordings' ? (
          <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">
            {showRecList && (
            <div className="w-full md:w-60 border-b md:border-b-0 md:border-r border-slate-800/80 bg-[#090f1d] flex flex-col flex-shrink-0 max-h-48 md:max-h-none">
              <div className="p-2.5 border-b border-slate-800/80">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-500" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t('search_log_placeholder')}
                    className="w-full bg-[#060a14] border border-slate-700/80 rounded px-2 pl-7 py-1 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-2 space-y-1 custom-scrollbar">
                {filteredRecordings.length === 0 ? (
                  <div className="text-center py-10 text-slate-500 text-xs px-3 flex flex-col items-center gap-2">
                    <Video className="w-6 h-6 text-slate-600 mb-1" />
                    <span>{t('rec_empty_list')}</span>
                  </div>
                ) : (
                  filteredRecordings.map((rec) => (
                    <div
                      key={rec.path}
                      onClick={() => setSelectedRec(rec)}
                      className={`p-2.5 rounded-lg cursor-pointer transition-colors flex flex-col gap-1 border ${
                        selectedRec?.path === rec.path
                          ? 'bg-indigo-950/40 border-indigo-500/40 text-indigo-200'
                          : 'bg-[#0f172a]/40 border-transparent hover:border-slate-800 hover:bg-[#0f172a]/80 text-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-medium truncate">{rec.title}</span>
                          <span
                            className={`text-[9px] px-1 py-0.2 rounded font-mono shrink-0 border ${
                              rec.hasDomReplay
                                ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-300'
                                : 'bg-slate-800/80 border-slate-700 text-slate-400'
                            }`}
                          >
                            {rec.hasDomReplay ? t('rec_badge_ui') : t('rec_badge_cast')}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteRecording(rec);
                          }}
                          className="p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                      <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono">
                        <span>{rec.host || rec.protocol.toUpperCase()}</span>
                        <span>{formatDurationHms(rec.durationSecs, true)} · {formatBytes(rec.sizeBytes)}</span>
                      </div>
                      <div className="text-[10px] text-slate-500">{formatDate(rec.startedAt)}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
            )}
            <div className="flex-1 flex flex-col min-w-0 min-h-0">
              {selectedRec ? (
                <SessionReplayPlayer recording={selectedRec} aiConfig={aiConfig} />
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center text-slate-500 text-xs gap-3">
                  <Video className="w-8 h-8 text-slate-600" />
                  <span>{t('rec_select_to_play')}</span>
                </div>
              )}
            </div>
          </div>
        ) : (
        <div className="flex-1 flex min-h-0 overflow-hidden">
          {/* Left log list */}
          <div className="w-72 border-r border-slate-800/80 bg-[#090f1d] flex flex-col flex-shrink-0">
            <div className="p-2.5 border-b border-slate-800/80">
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-500" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('search_log_placeholder')}
                  className="w-full bg-[#060a14] border border-slate-700/80 rounded px-2 pl-7 py-1 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1 custom-scrollbar">
              {filteredLogs.length === 0 ? (
                <div className="text-center py-10 text-slate-500 text-xs px-3 flex flex-col items-center gap-2">
                  <ListFilter className="w-6 h-6 text-slate-600 mb-1" />
                  <span>{t('no_logs_found')}</span>
                  {filterMode === 'current' && (
                    <button
                      type="button"
                      onClick={() => setFilterMode('all')}
                      className="mt-2 text-xs text-indigo-400 hover:text-indigo-300 underline cursor-pointer"
                    >
                      {t('view_all_logs')}
                    </button>
                  )}
                </div>
              ) : (
                filteredLogs.map((item) => (
                  <div
                    key={item.path}
                    onClick={() => handleSelect(item)}
                    className={`p-2 rounded-lg cursor-pointer transition-colors flex flex-col gap-1 border ${
                      selectedLog?.path === item.path
                        ? 'bg-indigo-950/40 border-indigo-500/40 text-indigo-200'
                        : 'bg-[#0f172a]/40 border-transparent hover:border-slate-800 hover:bg-[#0f172a]/80 text-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-mono font-medium truncate">{item.name}</span>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDelete(item);
                        }}
                        className="p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                        title={t('delete_log_file_tip')}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-slate-500">
                      <span>{formatBytes(item.size_bytes)}</span>
                      <span>{formatDate(item.modified_ts)}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Right content viewer */}
          <div className="flex-1 flex flex-col min-w-0 bg-[#070b14]">
            {selectedLog ? (
              <>
                <div className="h-10 px-4 border-b border-slate-800/80 bg-[#090e1a] flex items-center justify-between select-none flex-shrink-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-xs font-mono text-slate-300 truncate">
                      {selectedLog.name}
                    </span>
                    <span className="text-[10px] text-slate-500">
                      ({formatBytes(selectedLog.size_bytes)})
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <div className="bg-[#060a14] p-0.5 rounded-lg border border-slate-700/80 inline-flex items-center text-[11px]">
                      <button
                        type="button"
                        onClick={() => handleSetLogRenderMode('markdown')}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded transition-colors cursor-pointer ${
                          logRenderMode === 'markdown'
                            ? 'bg-indigo-600 text-white font-medium'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                        title={t('log_view_markdown_tip')}
                      >
                        <BookOpen className="w-3 h-3 shrink-0" />
                        <span>{t('log_view_markdown')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSetLogRenderMode('raw')}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded transition-colors cursor-pointer ${
                          logRenderMode === 'raw'
                            ? 'bg-indigo-600 text-white font-medium'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                        title={t('log_view_raw_tip')}
                      >
                        <Terminal className="w-3 h-3 shrink-0" />
                        <span>{t('log_view_raw')}</span>
                      </button>
                    </div>
                    <button
                      onClick={handleCopy}
                      className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer"
                    >
                      {isCopied ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-400" />
                          <span className="text-emerald-400">{t('copied')}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3 text-slate-400" />
                          <span>{t('copy')}</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {logRenderMode === 'markdown' ? (
                  <div className="flex-1 overflow-y-auto p-5 text-xs text-slate-200 custom-scrollbar leading-relaxed selection:bg-indigo-500 selection:text-white">
                    {markdownLogContent ? (
                      <MarkdownRenderer
                        content={markdownLogContent}
                        renderCodeBlock={(codeBody, langTag, blockIdx) => {
                          if (langTag === 'text' || langTag === 'log') {
                            return (
                              <div
                                key={`log-term-${blockIdx}`}
                                className="my-2 rounded-lg border border-slate-800/90 bg-[#050912] px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all overflow-x-auto"
                              >
                                {renderTerminalColorizedOutput(
                                  codeBody,
                                  false,
                                  undefined,
                                  undefined,
                                  theme
                                )}
                              </div>
                            );
                          }
                          return (
                            <pre
                              key={`log-code-${blockIdx}`}
                              className="my-2 rounded-lg border border-slate-800/90 bg-[#050912] px-3 py-2 font-mono text-[11px] text-cyan-200 overflow-x-auto"
                            >
                              <code>{codeBody}</code>
                            </pre>
                          );
                        }}
                      />
                    ) : (
                      <span className="text-slate-600 font-mono">{t('log_empty_content')}</span>
                    )}
                  </div>
                ) : (
                  <div className="flex-1 overflow-y-auto p-4 font-mono text-xs text-slate-200 whitespace-pre-wrap break-all custom-scrollbar leading-relaxed selection:bg-indigo-500 selection:text-white">
                    {renderedLogContent || <span className="text-slate-600">{t('log_empty_content')}</span>}
                  </div>
                )}
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-slate-500 text-xs gap-3">
                <FileText className="w-8 h-8 text-slate-600" />
                <span>{t('select_log_to_preview')}</span>
              </div>
            )}
          </div>
        </div>
        )}

        {/* Footer close */}
        <div className="h-12 px-6 border-t border-slate-800/80 flex items-center justify-end bg-[#080d18] select-none flex-shrink-0">
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors shadow-sm cursor-pointer"
          >
            {t('close')}
          </button>
        </div>
      </div>
    </div>
  );
};
