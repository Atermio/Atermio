import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { Copy, Check, ChevronDown, ChevronRight, WrapText, Table2, Sparkles, X } from 'lucide-react';
import {
  detectTabularOutput,
  renderTerminalColorizedOutput,
  stripTerminalEscapes,
} from '../utils/terminalColorizer';
import {
  buildTerminalSearchRegex,
  highlightReactNodeWithSearch,
} from '../utils/terminalSearch';
import {
  parseStructuredCommandOutput,
  getStructuredCardPreference,
  setStructuredCardPreference,
  getStructuredCardTitleKey,
  isStructuredCardHintDismissed,
  dismissStructuredCardHint,
  STRUCTURED_CARD_HINT_DISMISSED_EVENT,
} from '../utils/structuredOutput';
import {
  StructuredOutputCard,
  type SqlBatchExecutionOptions,
  type SqlBatchExecutionResult,
  type SqlSilentProbeResult,
} from './StructuredOutputCard';
import {
  isModernProgressBarEnabled,
  TERMINAL_PREFS_UPDATED_EVENT,
} from '../utils/terminalProgressBar';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { reportNonFatalError } from '../utils/errorHandling';

interface TerminalFlowBlockProps {
  command?: string;
  output: string;
  status?: 'running' | 'success' | 'error' | 'info' | 'cancelled';
  isSwitch?: boolean;
  executionTimeMs?: number;
  className?: string;
  promptPrefix?: string;
  /** Stable block ID used with `onToggleCollapseById` so `React.memo` avoids inline closures */
  blockId?: string;
  /** Controlled collapsed state from parent (enables right-click Collapse/Expand All) */
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
  onToggleCollapseById?: (blockId: string) => void;
  /** Stable block-ID callback triggering one-click AI diagnostic analysis on this output block */
  onAnalyzeBlockById?: (blockId: string) => void;
  /** Stable callbacks allowing interactive structured cards to run read-only diagnostics or prefill commands */
  onRunCommand?: (cmd: string) => void;
  onFillCommand?: (cmd: string) => void;
  /** Optional SQL REPL metadata for `sql_table` inline editing */
  replDialect?: string;
  replPagerPartial?: boolean;
  activeReplDialect?: string;
  onExecuteSqlStatements?: (
    statements: string[],
    options?: SqlBatchExecutionOptions
  ) => Promise<SqlBatchExecutionResult>;
  onProbeReplSql?: (statement: string) => Promise<SqlSilentProbeResult>;
  onRefreshReplBlockInPlace?: (
    blockId: string,
    query: string
  ) => Promise<{ ok: boolean; error?: string }>;
  /**
   * Line wrapping policy: 'wrap' soft-wraps long lines, 'nowrap' keeps column alignment with
   * horizontal scrolling, 'auto' (default) picks nowrap for tabular output.
   */
  wrapMode?: 'wrap' | 'nowrap' | 'auto';
  /** Active terminal search highlighting (only passed for blocks that match the query) */
  searchQuery?: string;
  searchCaseSensitive?: boolean;
  searchUseRegex?: boolean;
  searchActiveOccurrence?: number | null;
}

export const TerminalFlowBlock: React.FC<TerminalFlowBlockProps> = React.memo(({
  command,
  output,
  status = 'success',
  isSwitch = false,
  executionTimeMs,
  className = '',
  promptPrefix,
  blockId,
  isCollapsed: controlledCollapsed,
  onToggleCollapse,
  onToggleCollapseById,
  onAnalyzeBlockById,
  onRunCommand,
  onFillCommand,
  replDialect,
  replPagerPartial,
  activeReplDialect,
  onExecuteSqlStatements,
  onProbeReplSql,
  onRefreshReplBlockInPlace,
  wrapMode = 'auto',
  searchQuery,
  searchCaseSensitive = false,
  searchUseRegex = false,
  searchActiveOccurrence = null,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const [copied, setCopied] = useState(false);
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = useState(false);
  const [viewAsCard, setViewAsCard] = useState(false);
  const userToggledCardRef = useRef(false);
  const [modernProgressBars, setModernProgressBars] = useState<boolean>(() =>
    isModernProgressBarEnabled()
  );

  useEffect(() => {
    const syncPrefs = () => setModernProgressBars(isModernProgressBarEnabled());
    window.addEventListener(TERMINAL_PREFS_UPDATED_EVENT, syncPrefs);
    return () => window.removeEventListener(TERMINAL_PREFS_UPDATED_EVENT, syncPrefs);
  }, []);

  const isCollapsed =
    controlledCollapsed !== undefined ? controlledCollapsed : uncontrolledCollapsed;
  const toggleCollapse = useCallback(() => {
    if (onToggleCollapseById && blockId) {
      onToggleCollapseById(blockId);
    } else if (onToggleCollapse) {
      onToggleCollapse();
    } else {
      setUncontrolledCollapsed((prev) => !prev);
    }
  }, [onToggleCollapseById, blockId, onToggleCollapse]);

  const { lineCount, firstLinePreview } = useMemo(() => {
    if (!output) return { lineCount: 0, firstLinePreview: '' };
    const clean = stripTerminalEscapes(output, false).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const trimmed = clean.trimEnd();
    if (!trimmed) return { lineCount: 0, firstLinePreview: '' };
    const splitLines = trimmed.split('\n');
    let preview = '';
    for (let i = 0; i < splitLines.length; i++) {
      const candidate = splitLines[i].trim();
      if (candidate) {
        preview = candidate.length > 90 ? `${candidate.slice(0, 90)}…` : candidate;
        break;
      }
    }
    return { lineCount: splitLines.length, firstLinePreview: preview };
  }, [output]);

  const canCollapse = status !== 'running' && lineCount > 0;

  // User override of the wrap policy (null = follow the prop / auto detection)
  const [wrapOverride, setWrapOverride] = useState<'wrap' | 'nowrap' | null>(null);
  useEffect(() => {
    setWrapOverride(null);
  }, [wrapMode]);

  const autoIsTabular = useMemo(
    () => (wrapMode === 'auto' && wrapOverride === null && !isCollapsed ? detectTabularOutput(output) : false),
    [wrapMode, wrapOverride, isCollapsed, output]
  );

  const effectiveWrapMode: 'wrap' | 'nowrap' =
    wrapOverride ?? (wrapMode === 'auto' ? (autoIsTabular ? 'nowrap' : 'wrap') : wrapMode);

  const toggleWrapMode = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      setWrapOverride(effectiveWrapMode === 'wrap' ? 'nowrap' : 'wrap');
    },
    [effectiveWrapMode]
  );

  const structuredData = useMemo(
    () => (status !== 'running' && !isCollapsed ? parseStructuredCommandOutput(command, output) : null),
    [status, isCollapsed, command, output]
  );

  // Restore saved card/raw preference automatically once structured output becomes available
  const structuredKind = structuredData?.kind ?? null;
  const [hintDismissed, setHintDismissed] = useState(false);

  useEffect(() => {
    if (structuredKind && !userToggledCardRef.current) {
      setViewAsCard(getStructuredCardPreference(structuredKind) === 'card');
    }
  }, [structuredKind]);

  // Sync per-kind hint dismissal state and hide sibling blocks immediately when dismissed
  useEffect(() => {
    if (!structuredKind) {
      setHintDismissed(false);
      return;
    }
    setHintDismissed(isStructuredCardHintDismissed(structuredKind));
    const onHintDismissed = (e: Event) => {
      const detail = (e as CustomEvent<{ kind?: string }>).detail;
      if (!detail?.kind || detail.kind === structuredKind) {
        setHintDismissed(isStructuredCardHintDismissed(structuredKind));
      }
    };
    window.addEventListener(STRUCTURED_CARD_HINT_DISMISSED_EVENT, onHintDismissed);
    return () => window.removeEventListener(STRUCTURED_CARD_HINT_DISMISSED_EVENT, onHintDismissed);
  }, [structuredKind]);

  const handleSetCardMode = useCallback(
    (nextCardMode: boolean) => {
      userToggledCardRef.current = true;
      setViewAsCard(nextCardMode);
      if (structuredKind) {
        setStructuredCardPreference(structuredKind, nextCardMode ? 'card' : 'raw');
      }
    },
    [structuredKind]
  );

  const handleDismissHint = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (structuredKind) {
        dismissStructuredCardHint(structuredKind);
      }
      setHintDismissed(true);
    },
    [structuredKind]
  );

  const isCardRendered = Boolean(
    !isCollapsed && viewAsCard && structuredData && !searchQuery
  );

  const isHintVisible = Boolean(
    !isCollapsed &&
      !isCardRendered &&
      status !== 'running' &&
      structuredData &&
      !searchQuery &&
      !hintDismissed
  );

  const renderedOutput = useMemo(
    () =>
      isCollapsed || isCardRendered
        ? null
        : renderTerminalColorizedOutput(
            output,
            isSwitch,
            promptPrefix,
            command,
            theme,
            modernProgressBars,
            effectiveWrapMode
          ),
    [isCollapsed, isCardRendered, output, isSwitch, promptPrefix, command, theme, modernProgressBars, effectiveWrapMode]
  );

  const displayRenderedOutput = useMemo(() => {
    if (!renderedOutput || !searchQuery) return renderedOutput;
    const { regex } = buildTerminalSearchRegex(searchQuery, {
      caseSensitive: searchCaseSensitive,
      useRegex: searchUseRegex,
    });
    if (!regex) return renderedOutput;
    return highlightReactNodeWithSearch(renderedOutput, regex, searchActiveOccurrence);
  }, [renderedOutput, searchQuery, searchCaseSensitive, searchUseRegex, searchActiveOccurrence]);

  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(stripTerminalEscapes(output, false));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (nonFatalErr) { reportNonFatalError('TerminalFlowBlock', nonFatalErr); }
  }, [output]);

  if (!output && status !== 'running') {
    return null;
  }

  return (
    <div className={`group/flowblock relative my-0.5 w-full bg-transparent border-none ${className}`}>
      {/* Floating top action bar — strictly hidden until hovered, non-selectable so dragging across output never copies duration or controls */}
      {!isCardRendered && (
        <div
          className={`absolute top-0 right-2 z-10 flex items-center gap-1 select-none opacity-0 pointer-events-none group-hover/flowblock:opacity-100 group-hover/flowblock:pointer-events-auto transition-opacity backdrop-blur-sm border rounded-md px-1.5 py-0.5 shadow-md ${
            theme.isLight
              ? 'bg-white/95 border-slate-300/90'
              : 'bg-slate-900/90 border-slate-800/80'
          }`}
        >
          {executionTimeMs !== undefined && executionTimeMs > 0 && (
            <span
              aria-label={`${executionTimeMs}ms`}
              data-duration={`${executionTimeMs}ms`}
              className="text-[10px] text-slate-500 font-mono px-1 py-0.2 select-none before:content-[attr(data-duration)]"
            />
          )}
          {structuredData && !isCollapsed && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleSetCardMode(true);
              }}
              title={t('structured_card_toggle_card')}
              className={`p-1 rounded transition-colors cursor-pointer ${
                theme.isLight
                  ? 'hover:bg-slate-100 text-indigo-600'
                  : 'hover:bg-slate-800 text-cyan-400 hover:text-cyan-300'
              }`}
            >
              <Table2 className="w-3 h-3" />
            </button>
          )}
          {onAnalyzeBlockById && blockId && status !== 'running' && lineCount > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onAnalyzeBlockById(blockId);
              }}
              title={t('terminal_analyze_block_ai')}
              className={`p-1 rounded transition-colors cursor-pointer ${
                theme.isLight
                  ? 'hover:bg-indigo-50 text-indigo-600 hover:text-indigo-700'
                  : 'hover:bg-indigo-500/20 text-indigo-400 hover:text-cyan-300'
              }`}
            >
              <Sparkles className="w-3 h-3" />
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            title={copied ? t('copied') : t('copy')}
            className={`p-1 rounded transition-colors cursor-pointer ${
              theme.isLight
                ? 'hover:bg-slate-100 text-slate-500 hover:text-slate-900'
                : 'hover:bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          </button>
          {lineCount > 0 && !isCollapsed && (
            <button
              type="button"
              onClick={toggleWrapMode}
              title={effectiveWrapMode === 'wrap' ? t('terminal_no_wrap_lines') : t('terminal_wrap_lines')}
              aria-pressed={effectiveWrapMode === 'wrap'}
              className={`p-1 rounded transition-colors cursor-pointer ${
                effectiveWrapMode === 'wrap'
                  ? theme.isLight
                    ? 'text-indigo-600 hover:bg-slate-100'
                    : 'text-indigo-400 hover:bg-slate-800'
                  : theme.isLight
                    ? 'hover:bg-slate-100 text-slate-500 hover:text-slate-900'
                    : 'hover:bg-slate-800 text-slate-400 hover:text-white'
              }`}
            >
              <WrapText className="w-3 h-3" />
            </button>
          )}
          {canCollapse && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleCollapse();
              }}
              title={isCollapsed ? t('terminal_expand_output') : t('terminal_collapse_output')}
              className={`p-1 rounded transition-colors cursor-pointer ${
                theme.isLight
                  ? 'hover:bg-slate-100 text-slate-500 hover:text-slate-900'
                  : 'hover:bg-slate-800 text-slate-400 hover:text-white'
              }`}
            >
              {isCollapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
          )}
        </div>
      )}

      {/* Terminal View Container - Seamless with terminal flow, 100% selectable across blocks */}
      {!isCollapsed ? (
        isCardRendered && structuredData ? (
          <StructuredOutputCard
            data={structuredData}
            command={command}
            executionTimeMs={executionTimeMs}
            replDialect={replDialect}
            replPagerPartial={replPagerPartial}
            activeReplDialect={activeReplDialect}
            onSwitchToRaw={() => handleSetCardMode(false)}
            onAnalyzeBlock={
              onAnalyzeBlockById && blockId && status !== 'running'
                ? () => onAnalyzeBlockById(blockId)
                : undefined
            }
            onToggleCollapse={canCollapse ? toggleCollapse : undefined}
            onRunCommand={onRunCommand}
            onFillCommand={onFillCommand}
            onExecuteSqlStatements={onExecuteSqlStatements}
            onProbeReplSql={onProbeReplSql}
            onRefreshInPlace={
              onRefreshReplBlockInPlace && blockId
                ? (q) => onRefreshReplBlockInPlace(blockId, q)
                : undefined
            }
          />
        ) : (
          <>
            <div className="w-full select-text">
              {displayRenderedOutput}
            </div>
            {isHintVisible && structuredData && (
              <div
                data-testid="structured-card-hint-bar"
                className={`mt-1 inline-flex flex-wrap items-center gap-1.5 max-w-full rounded-md border px-2 py-0.5 text-[11px] font-sans leading-tight select-none transition-colors ${
                  theme.isLight
                    ? 'bg-slate-50/90 border-slate-200/90 text-slate-600'
                    : 'bg-slate-900/65 border-slate-800/80 text-slate-400'
                }`}
              >
                <Table2
                  className={`w-3 h-3 flex-shrink-0 ${
                    theme.isLight ? 'text-indigo-600' : 'text-cyan-400'
                  }`}
                />
                <span className={theme.isLight ? 'text-slate-700 font-medium' : 'text-slate-300 font-medium'}>
                  {t(getStructuredCardTitleKey(structuredData.kind))}
                </span>
                <span className="opacity-70">
                  · {t('structured_card_hint_rows').replace('{count}', String(structuredData.rows.length))}
                </span>
                {structuredData.alertCount > 0 && (
                  <span
                    className={`px-1 py-0 rounded text-[10px] font-medium ${
                      theme.isLight
                        ? 'bg-amber-100 text-amber-800 border border-amber-200/80'
                        : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                    }`}
                  >
                    {t('structured_card_hint_alerts').replace('{count}', String(structuredData.alertCount))}
                  </span>
                )}
                <span className="opacity-35" aria-hidden="true">|</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSetCardMode(true);
                  }}
                  title={t('structured_card_toggle_card')}
                  className={`inline-flex items-center gap-1 font-medium cursor-pointer transition-colors whitespace-nowrap ${
                    theme.isLight
                      ? 'text-indigo-600 hover:text-indigo-700'
                      : 'text-cyan-400 hover:text-cyan-300'
                  }`}
                >
                  {t('structured_card_hint_switch_btn')}
                </button>
                <button
                  type="button"
                  onClick={handleDismissHint}
                  title={t('structured_card_hint_dismiss')}
                  aria-label={t('structured_card_hint_dismiss')}
                  className={`p-0.5 rounded cursor-pointer transition-colors ${
                    theme.isLight
                      ? 'text-slate-400 hover:text-slate-700 hover:bg-slate-200/70'
                      : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800'
                  }`}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )}
          </>
        )
      ) : (
        <button
          type="button"
          onClick={toggleCollapse}
          className={`w-full text-left py-1 px-2 my-0.5 rounded-md border text-[11px] font-mono cursor-pointer flex items-center gap-2 transition-colors select-none ${
            theme.isLight
              ? 'bg-slate-100/80 hover:bg-slate-200/70 border-slate-200 text-slate-600 hover:text-slate-900'
              : 'bg-slate-900/55 hover:bg-slate-800/70 border-slate-800/80 hover:border-indigo-500/40 text-slate-400 hover:text-slate-200'
          }`}
          title={t('terminal_expand_output')}
        >
          <ChevronRight className="w-3 h-3 text-indigo-400 flex-shrink-0" />
          <span className="font-medium text-indigo-400/90 flex-shrink-0">
            {t('terminal_output_collapsed_summary').replace('{count}', String(lineCount))}
          </span>
          {firstLinePreview && (
            <span className="truncate opacity-75">
              · {firstLinePreview}
            </span>
          )}
        </button>
      )}
    </div>
  );
});
