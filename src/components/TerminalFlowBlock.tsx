import React, { useState, useCallback, useMemo, useEffect } from 'react';
import { Copy, Check, ChevronDown, ChevronRight, WrapText } from 'lucide-react';
import {
  detectTabularOutput,
  renderTerminalColorizedOutput,
  stripTerminalEscapes,
} from '../utils/terminalColorizer';
import {
  isModernProgressBarEnabled,
  TERMINAL_PREFS_UPDATED_EVENT,
} from '../utils/terminalProgressBar';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';

interface TerminalFlowBlockProps {
  command?: string;
  output: string;
  status?: 'running' | 'success' | 'error' | 'info' | 'cancelled';
  isSwitch?: boolean;
  executionTimeMs?: number;
  className?: string;
  promptPrefix?: string;
  /** Controlled collapsed state from parent (enables right-click Collapse/Expand All) */
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
  /**
   * Line wrapping policy: 'wrap' soft-wraps long lines, 'nowrap' keeps column alignment with
   * horizontal scrolling, 'auto' (default) picks nowrap for tabular output.
   */
  wrapMode?: 'wrap' | 'nowrap' | 'auto';
}

export const TerminalFlowBlock: React.FC<TerminalFlowBlockProps> = React.memo(({
  command,
  output,
  status = 'success',
  isSwitch = false,
  executionTimeMs,
  className = '',
  promptPrefix,
  isCollapsed: controlledCollapsed,
  onToggleCollapse,
  wrapMode = 'auto',
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const [copied, setCopied] = useState(false);
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = useState(false);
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
    if (onToggleCollapse) {
      onToggleCollapse();
    } else {
      setUncontrolledCollapsed((prev) => !prev);
    }
  }, [onToggleCollapse]);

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

  const renderedOutput = useMemo(
    () =>
      isCollapsed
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
    [isCollapsed, output, isSwitch, promptPrefix, command, theme, modernProgressBars, effectiveWrapMode]
  );

  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(stripTerminalEscapes(output, false));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }, [output]);

  if (!output && status !== 'running') {
    return null;
  }

  return (
    <div className={`group/flowblock relative my-0.5 w-full bg-transparent border-none ${className}`}>
      {/* Floating top action bar on hover */}
      <div
        className={`absolute top-0 right-2 z-10 flex items-center gap-1 opacity-0 group-hover/flowblock:opacity-100 transition-opacity backdrop-blur-sm border rounded-md px-1.5 py-0.5 shadow-md pointer-events-auto ${
          theme.isLight
            ? 'bg-white/95 border-slate-300/90'
            : 'bg-slate-900/90 border-slate-800/80'
        }`}
      >
        {executionTimeMs !== undefined && executionTimeMs > 0 && (
          <span className="text-[10px] text-slate-500 font-mono px-1 py-0.2">
            {executionTimeMs}ms
          </span>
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

      {/* Terminal View Container - Seamless with terminal flow, 100% selectable across blocks */}
      {!isCollapsed ? (
        <div className="w-full select-text">
          {renderedOutput}
        </div>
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
