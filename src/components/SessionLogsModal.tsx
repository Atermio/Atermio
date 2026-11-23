import React, { useState, useEffect, useMemo } from 'react';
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
} from 'lucide-react';
import { SavedSession, Session } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { renderTerminalColorizedOutput } from '../utils/terminalColorizer';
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
}

export const SessionLogsModal: React.FC<SessionLogsModalProps> = ({
  session,
  isOpen,
  onClose,
}) => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const [logs, setLogs] = useState<LogFileInfo[]>([]);
  const [selectedLog, setSelectedLog] = useState<LogFileInfo | null>(null);
  const [logContent, setLogContent] = useState<string>('');
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isCopied, setIsCopied] = useState(false);
  const [activeLogDir, setActiveLogDir] = useState<string>('');
  const [filterMode, setFilterMode] = useState<'current' | 'all'>('current');

  const renderedLogContent = useMemo(() => {
    if (!logContent) return null;
    // Cap rich colorization at 2500 lines to keep massive audit logs snappy
    if (logContent.length > 250_000) {
      return logContent;
    }
    return renderTerminalColorizedOutput(logContent, false, undefined, undefined, theme);
  }, [logContent, theme]);

  const autoLogging = isAutoLogEnabled();

  const loadLogs = async (mode: 'current' | 'all' = filterMode) => {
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
        if (!selectedLog || !list.some((l) => l.path === selectedLog.path)) {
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
  };

  const loadContent = async (path: string) => {
    try {
      const content = await readSessionLogContent(path);
      setLogContent(content);
    } catch {
      setLogContent(t('log_load_failed'));
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadLogs(filterMode);
      const custom = getCustomLogDir();
      if (custom) {
        setActiveLogDir(custom);
      } else {
        getDefaultLogDir().then(setActiveLogDir);
      }
    }
  }, [isOpen, session, filterMode]);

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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="w-[880px] max-w-[94vw] h-[84vh] bg-[#0c1220] border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header bar */}
        <div className="h-14 px-6 border-b border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <FileText className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-100">{t('session_logs_title')}</h2>
                {session && (
                  <span className="text-xs px-2 py-0.2 rounded bg-indigo-950/60 border border-indigo-500/30 text-indigo-300 font-mono">
                    {session.name}
                    {session.host ? ` (${session.host})` : ''}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-400">{t('session_logs_subtitle')}</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Current / All logs filter switcher */}
            <div className="bg-[#0b101d] p-0.5 rounded-lg border border-slate-700/80 flex items-center text-xs mr-1">
              <button
                type="button"
                onClick={() => setFilterMode('current')}
                className={`px-2.5 py-1 rounded text-xs transition-colors cursor-pointer ${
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
                className={`px-2.5 py-1 rounded text-xs transition-colors cursor-pointer ${
                  filterMode === 'all'
                    ? 'bg-indigo-600 text-white font-medium shadow-xs'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {t('all_log_filter')}
              </button>
            </div>

            <button
              onClick={() => openLogFolder()}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer"
              title={t('open_log_folder_tip')}
            >
              <FolderOpen className="w-3.5 h-3.5 text-cyan-400" />
              <span>{t('open_log_dir')}</span>
            </button>
            <button
              onClick={() => loadLogs(filterMode)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors cursor-pointer"
              title={t('refresh_logs_tip')}
            >
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors cursor-pointer"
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

        {/* Main split pane: Left file list, Right log viewer */}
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

                <div className="flex-1 overflow-y-auto p-4 font-mono text-xs text-slate-200 whitespace-pre-wrap break-all custom-scrollbar leading-relaxed selection:bg-indigo-500 selection:text-white">
                  {renderedLogContent || <span className="text-slate-600">{t('log_empty_content')}</span>}
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-slate-500 text-xs gap-3">
                <FileText className="w-8 h-8 text-slate-600" />
                <span>{t('select_log_to_preview')}</span>
              </div>
            )}
          </div>
        </div>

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
