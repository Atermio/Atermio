import React, { useState, useMemo, useRef } from 'react';
import { Session } from '../types';
import {
  Send,
  Sparkles,
  CheckSquare,
  Square,
  Variable,
  Layers,
  Terminal as TermIcon,
  Server,
  ChevronDown,
  ChevronUp,
  X,
  Sliders,
} from 'lucide-react';
import { useI18n } from '../utils/i18n';

interface UnifiedCommandBarProps {
  isOpen: boolean;
  onClose: () => void;
  activeSessions: Session[];
  visibleSessionIds: string[];
  activeSessionId: string;
}

const BUILTIN_VARS = ['HOST', 'USER', 'NAME'];

export const UnifiedCommandBar: React.FC<UnifiedCommandBarProps> = ({
  isOpen,
  onClose,
  activeSessions,
  visibleSessionIds,
  activeSessionId,
}) => {
  const { t } = useI18n();
  const [commandTemplate, setCommandTemplate] = useState<string>('');
  const [targetScope, setTargetScope] = useState<'visible' | 'all' | 'custom'>('visible');
  const [customSelectedIds, setCustomSelectedIds] = useState<string[]>(() => visibleSessionIds);
  const [perSessionVarMode, setPerSessionVarMode] = useState<boolean>(false);
  const [unifiedVarValues, setUnifiedVarValues] = useState<Record<string, string>>({});
  const [sessionVarValues, setSessionVarValues] = useState<Record<string, Record<string, string>>>({});
  const [showPreview, setShowPreview] = useState<boolean>(false);
  const [broadcastHistory, setBroadcastHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(0);

  const inputRef = useRef<HTMLInputElement>(null);

  // Calculate target session list
  const targetSessions = useMemo(() => {
    if (targetScope === 'all') {
      return activeSessions;
    }
    if (targetScope === 'visible') {
      const vis = activeSessions.filter((s) => visibleSessionIds.includes(s.id));
      return vis.length > 0 ? vis : activeSessions.filter((s) => s.id === activeSessionId);
    }
    const custom = activeSessions.filter((s) => customSelectedIds.includes(s.id));
    return custom.length > 0 ? custom : activeSessions.filter((s) => visibleSessionIds.includes(s.id));
  }, [activeSessions, visibleSessionIds, activeSessionId, targetScope, customSelectedIds]);

  // Parse variables {{var}} or ${var} from template (excluding built-in variables HOST / USER / NAME)
  const extractedVars = useMemo(() => {
    const vars: string[] = [];
    const regex = /\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}|\$\{\s*([a-zA-Z0-9_-]+)\s*\}/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(commandTemplate)) !== null) {
      const varName = (match[1] || match[2] || '').trim();
      if (varName && !BUILTIN_VARS.includes(varName.toUpperCase()) && !vars.includes(varName)) {
        vars.push(varName);
      }
    }
    return vars;
  }, [commandTemplate]);

  // Render resolved command for specific session
  const resolveCommandForSession = (sess: Session): string => {
    return commandTemplate.replace(
      /\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}|\$\{\s*([a-zA-Z0-9_-]+)\s*\}/g,
      (fullMatch, g1, g2) => {
        const varName = (g1 || g2 || '').trim();
        const upper = varName.toUpperCase();
        if (upper === 'HOST') {
          return sess.host || (sess.type === 'local' ? '127.0.0.1' : '');
        }
        if (upper === 'USER') {
          return sess.user || (sess.type === 'local' ? 'local' : 'root');
        }
        if (upper === 'NAME') {
          return sess.name || sess.id;
        }
        if (perSessionVarMode) {
          const perVal = sessionVarValues[sess.id]?.[varName];
          if (perVal !== undefined && perVal !== '') {
            return perVal;
          }
        }
        const uniVal = unifiedVarValues[varName];
        return uniVal !== undefined ? uniVal : fullMatch;
      }
    );
  };

  // Insert variable placeholder at current cursor
  const handleInsertVariable = (varToken: string) => {
    const el = inputRef.current;
    const tokenText = `{{${varToken}}}`;
    if (!el) {
      setCommandTemplate((prev) => `${prev}${tokenText}`);
      return;
    }
    const start = el.selectionStart ?? commandTemplate.length;
    const end = el.selectionEnd ?? commandTemplate.length;
    const next = commandTemplate.slice(0, start) + tokenText + commandTemplate.slice(end);
    setCommandTemplate(next);
    setTimeout(() => {
      el.focus();
      const pos = start + tokenText.length;
      el.setSelectionRange(pos, pos);
    }, 10);
  };

  const toggleCustomSession = (id: string) => {
    setTargetScope('custom');
    setCustomSelectedIds((prev) => {
      const base = targetScope === 'custom' ? prev : targetSessions.map((s) => s.id);
      if (base.includes(id)) {
        return base.length > 1 ? base.filter((item) => item !== id) : base;
      }
      return [...base, id];
    });
  };

  // Dispatch broadcast command to multiple sessions
  const handleBroadcastExecute = () => {
    const trimmed = commandTemplate.trim();
    if (!trimmed || targetSessions.length === 0) return;

    const commandsBySessionId: Record<string, string> = {};
    for (const sess of targetSessions) {
      commandsBySessionId[sess.id] = resolveCommandForSession(sess);
    }

    window.dispatchEvent(
      new CustomEvent('aiterminal-broadcast-command', {
        detail: {
          commandsBySessionId,
        },
      })
    );

    setBroadcastHistory((prev) => {
      const next = prev[prev.length - 1] === trimmed ? prev : [...prev, trimmed];
      setHistoryIdx(next.length);
      return next;
    });
    setCommandTemplate('');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleBroadcastExecute();
    } else if (e.key === 'ArrowUp') {
      if (broadcastHistory.length === 0) return;
      e.preventDefault();
      const nextIdx = Math.max(0, historyIdx - 1);
      setHistoryIdx(nextIdx);
      setCommandTemplate(broadcastHistory[nextIdx] || '');
    } else if (e.key === 'ArrowDown') {
      if (broadcastHistory.length === 0) return;
      e.preventDefault();
      if (historyIdx < broadcastHistory.length - 1) {
        const nextIdx = historyIdx + 1;
        setHistoryIdx(nextIdx);
        setCommandTemplate(broadcastHistory[nextIdx] || '');
      } else {
        setHistoryIdx(broadcastHistory.length);
        setCommandTemplate('');
      }
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  if (!isOpen) return null;

  return (
    <div className="bg-[#0d1322] border-b border-indigo-500/30 px-3 py-2.5 shadow-lg select-none z-20">
      {/* Top control row: scope selection + variable insertion */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-300 bg-indigo-500/15 border border-indigo-500/30 px-2 py-1 rounded-md">
            <Layers className="w-3.5 h-3.5 text-indigo-400" />
            <span>{t('broadcast_title')}</span>
          </div>

          {/* Scope buttons */}
          <div className="flex items-center bg-[#090d16] p-0.5 rounded-md border border-slate-800 text-[11px]">
            <button
              type="button"
              onClick={() => setTargetScope('visible')}
              className={`px-2 py-0.5 rounded transition-all ${
                targetScope === 'visible'
                  ? 'bg-indigo-600 text-white font-medium'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t('broadcast_visible')} ({visibleSessionIds.length})
            </button>
            <button
              type="button"
              onClick={() => setTargetScope('all')}
              className={`px-2 py-0.5 rounded transition-all ${
                targetScope === 'all'
                  ? 'bg-indigo-600 text-white font-medium'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t('broadcast_all')} ({activeSessions.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setTargetScope('custom');
                if (customSelectedIds.length === 0) {
                  setCustomSelectedIds(visibleSessionIds);
                }
              }}
              className={`px-2 py-0.5 rounded transition-all ${
                targetScope === 'custom'
                  ? 'bg-indigo-600 text-white font-medium'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t('broadcast_custom')}
            </button>
          </div>

          {/* Session selection capsules */}
          <div className="flex items-center gap-1 flex-wrap">
            {activeSessions.map((sess) => {
              const isSelected = targetSessions.some((t) => t.id === sess.id);
              return (
                <button
                  key={sess.id}
                  type="button"
                  onClick={() => toggleCustomSession(sess.id)}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border transition-all ${
                    isSelected
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : 'bg-slate-900/60 border-slate-800 text-slate-500 hover:text-slate-300'
                  }`}
                  title={t('broadcast_toggle_session')}
                >
                  {isSelected ? (
                    <CheckSquare className="w-3 h-3 text-emerald-400" />
                  ) : (
                    <Square className="w-3 h-3 text-slate-600" />
                  )}
                  {sess.type === 'local' ? (
                    <TermIcon className="w-3 h-3 text-emerald-400" />
                  ) : (
                    <Server className="w-3 h-3 text-indigo-400" />
                  )}
                  <span className="max-w-[110px] truncate">{sess.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: shortcut variable insertion & close */}
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-slate-400 flex items-center gap-1">
            <Variable className="w-3.5 h-3.5 text-amber-400" />
            {t('broadcast_variables')} <code className="text-amber-300 bg-amber-500/10 px-1 rounded">{'{{var}}'}</code>:
          </span>
          <button
            type="button"
            onClick={() => handleInsertVariable(`var${extractedVars.length + 1}`)}
            className="px-2 py-0.5 text-[11px] rounded bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 transition-colors"
            title={t('broadcast_insert_variable')}
          >
            + {t('broadcast_custom_variable')}
          </button>
          <button
            type="button"
            onClick={() => handleInsertVariable('HOST')}
            className="px-1.5 py-0.5 text-[11px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors"
            title={t('broadcast_host_tip')}
          >
            {'{{HOST}}'}
          </button>
          <button
            type="button"
            onClick={() => handleInsertVariable('USER')}
            className="px-1.5 py-0.5 text-[11px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors"
            title={t('broadcast_user_tip')}
          >
            {'{{USER}}'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors ml-1"
            title={t('broadcast_close')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main command input row */}
      <div className="flex items-center gap-2">
        <div className="flex-1 flex items-center bg-[#070a12] border border-slate-700/80 focus-within:border-indigo-500 rounded-lg px-3 py-1.5">
          <Sparkles className="w-3.5 h-3.5 text-indigo-400 mr-2 flex-shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={commandTemplate}
            onChange={(e) => setCommandTemplate(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t('broadcast_placeholder')}
            className="w-full bg-transparent text-xs font-mono text-slate-100 placeholder-slate-500 focus:outline-none"
          />
        </div>

        {extractedVars.length > 0 && (
          <button
            type="button"
            onClick={() => setShowPreview((p) => !p)}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-slate-800/80 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors"
          >
            <span>{t('broadcast_preview')}</span>
            {showPreview ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        )}

        <button
          type="button"
          onClick={handleBroadcastExecute}
          disabled={!commandTemplate.trim() || targetSessions.length === 0}
          className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white shadow-sm transition-all cursor-pointer"
        >
          <Send className="w-3.5 h-3.5" />
          <span>{t('broadcast_execute')} ({targetSessions.length})</span>
        </button>
      </div>

      {/* Dynamic variable input panel */}
      {extractedVars.length > 0 && (
        <div className="mt-2 pt-2 border-t border-slate-800/80">
          <div className="flex items-center justify-between mb-1.5">
            <div className="flex items-center gap-2 text-[11px] text-amber-300">
              <Sliders className="w-3.5 h-3.5 text-amber-400" />
              <span className="font-medium">{t('broadcast_vars_detected')} ({extractedVars.length})</span>
            </div>
            {targetSessions.length > 1 && (
              <button
                type="button"
                onClick={() => setPerSessionVarMode((p) => !p)}
                className={`px-2 py-0.5 rounded text-[11px] border transition-colors ${
                  perSessionVarMode
                    ? 'bg-amber-500/20 border-amber-500/40 text-amber-300 font-medium'
                    : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                }`}
              >
                {perSessionVarMode ? t('broadcast_per_session_on') : t('broadcast_per_session_off')}
              </button>
            )}
          </div>

          {!perSessionVarMode ? (
            /* Unified variable mode */
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
              {extractedVars.map((varName) => (
                <div
                  key={varName}
                  className="flex items-center bg-[#070a12] border border-amber-500/30 rounded-md px-2.5 py-1"
                >
                  <span className="text-[11px] font-mono text-amber-300 mr-2 flex-shrink-0">
                    {`{{${varName}}}`} =
                  </span>
                  <input
                    type="text"
                    value={unifiedVarValues[varName] || ''}
                    onChange={(e) =>
                      setUnifiedVarValues((prev) => ({
                        ...prev,
                        [varName]: e.target.value,
                      }))
                    }
                    onKeyDown={handleKeyDown}
                    placeholder={`${t('broadcast_value_prefix')} ${varName} ${t('broadcast_value_suffix')}`}
                    className="w-full bg-transparent text-xs font-mono text-slate-100 placeholder-slate-600 focus:outline-none"
                  />
                </div>
              ))}
            </div>
          ) : (
            /* Per-session variable mode */
            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {targetSessions.map((sess) => (
                <div
                  key={sess.id}
                  className="flex flex-wrap items-center gap-2 bg-[#070a12]/90 border border-slate-800 rounded-md px-2.5 py-1.5"
                >
                  <div className="flex items-center gap-1.5 min-w-[140px] text-xs text-slate-300 font-medium">
                    {sess.type === 'local' ? (
                      <TermIcon className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Server className="w-3 h-3 text-indigo-400" />
                    )}
                    <span className="truncate max-w-[120px]">{sess.name}</span>
                  </div>
                  <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                    {extractedVars.map((varName) => (
                      <div
                        key={`${sess.id}-${varName}`}
                        className="flex items-center bg-[#0d1322] border border-amber-500/30 rounded px-2 py-0.5"
                      >
                        <span className="text-[11px] font-mono text-amber-300 mr-1.5 flex-shrink-0">
                          {varName}:
                        </span>
                        <input
                          type="text"
                          value={sessionVarValues[sess.id]?.[varName] ?? unifiedVarValues[varName] ?? ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSessionVarValues((prev) => ({
                              ...prev,
                              [sess.id]: {
                                ...(prev[sess.id] || {}),
                                [varName]: val,
                              },
                            }));
                          }}
                          onKeyDown={handleKeyDown}
                          placeholder={`${t('broadcast_for_session')} ${sess.name}: ${varName}...`}
                          className="w-full bg-transparent text-xs font-mono text-slate-100 placeholder-slate-600 focus:outline-none"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Real-time resolve preview */}
          {showPreview && (
            <div className="mt-2 bg-[#070a12] border border-slate-800 rounded-md p-2 space-y-1 max-h-32 overflow-y-auto">
              <div className="text-[10px] text-slate-400 mb-1">{t('broadcast_actual_preview')}</div>
              {targetSessions.map((sess) => (
                <div key={`prev-${sess.id}`} className="flex items-center gap-2 text-[11px] font-mono">
                  <span className="text-indigo-400 min-w-[120px] truncate">[{sess.name}]</span>
                  <span className="text-emerald-300 break-all">{resolveCommandForSession(sess)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
