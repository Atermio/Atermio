import React, { useState, useCallback, useMemo } from 'react';
import { Copy, Check, ChevronDown, ChevronRight } from 'lucide-react';
import { renderTerminalColorizedOutput, stripTerminalEscapes } from '../utils/terminalColorizer';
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
}

export const TerminalFlowBlock: React.FC<TerminalFlowBlockProps> = ({
  command,
  output,
  status = 'success',
  isSwitch = false,
  executionTimeMs,
  className = '',
  promptPrefix,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const [copied, setCopied] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(false);

  const rawLines = output ? output.split(/\r?\n/) : [];
  const lineCount = rawLines.length;
  const isLongOutput = lineCount > 35;

  const renderedOutput = useMemo(
    () => renderTerminalColorizedOutput(output, isSwitch, promptPrefix, command, theme),
    [output, isSwitch, promptPrefix, command, theme]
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
      <div className="absolute top-0 right-2 z-10 flex items-center gap-1.5 opacity-0 group-hover/flowblock:opacity-100 transition-opacity bg-slate-900/90 backdrop-blur-sm border border-slate-800/80 rounded-md px-1.5 py-0.5 shadow-md pointer-events-auto">
        {executionTimeMs !== undefined && executionTimeMs > 0 && (
          <span className="text-[10px] text-slate-500 font-mono px-1 py-0.2">
            {executionTimeMs}ms
          </span>
        )}
        <button
          type="button"
          onClick={handleCopy}
          title={copied ? t('copied') : t('copy')}
          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
        </button>
        {isLongOutput && (
          <button
            type="button"
            onClick={() => setIsCollapsed((prev) => !prev)}
            title={isCollapsed ? t('expand_details') : t('collapse_details')}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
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
        <div
          onClick={() => setIsCollapsed(false)}
          className="py-1 text-xs text-slate-400 font-mono italic cursor-pointer hover:text-slate-200 flex items-center gap-1.5 select-none"
        >
          <ChevronRight className="w-3 h-3" />
          <span>
            {command ? `${command} — ` : ''}
            {t('expand_details')} ({t('output_lines_count').replace('{count}', String(lineCount))})
          </span>
        </div>
      )}
    </div>
  );
};
