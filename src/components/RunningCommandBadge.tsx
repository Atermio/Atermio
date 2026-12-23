import React, { useState, useEffect, useMemo } from 'react';
import { Loader2, XCircle } from 'lucide-react';
import { useI18n } from '../utils/i18n';
import { extractProgressPercent } from '../utils/streamHelpers';

export interface RunningCommandBadgeProps {
  blockId?: string;
  command?: string;
  hasOutput: boolean;
  latestOutput?: string;
  onCancel?: () => void;
  onCancelById?: (blockId: string) => void;
}

/**
 * Isolated stopwatch + live progress bar badge rendered while a command streams,
 * preventing 100ms timer ticks from re-rendering the entire AgentStreamView viewport.
 */
export const RunningCommandBadge: React.FC<RunningCommandBadgeProps> = React.memo(({
  blockId,
  command,
  hasOutput,
  latestOutput,
  onCancel,
  onCancelById,
}) => {
  const { t } = useI18n();
  const [elapsed, setElapsed] = useState(0);
  const progressPct = useMemo(() => extractProgressPercent(latestOutput), [latestOutput]);

  useEffect(() => {
    const startTime = Date.now();
    const timer = setInterval(() => {
      setElapsed((Date.now() - startTime) / 1000);
    }, 100);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="flex items-center justify-between gap-2 py-1 px-2.5 my-1 rounded bg-[#101726]/90 border border-cyan-800/50 shadow-sm text-xs leading-4 font-mono select-none">
      <div className="flex items-center gap-2 text-cyan-400 min-w-0 flex-1">
        <Loader2 className="w-3 h-3 animate-spin flex-shrink-0" />
        <span className="text-slate-300 font-medium flex-shrink-0">
          {hasOutput ? t('streaming_output') : t('executing_cmd')}
        </span>
        {command && (
          <code className="px-1.5 py-0.2 rounded bg-slate-800 text-cyan-300 font-mono text-[11px] border border-slate-700 font-semibold truncate max-w-[340px]">
            {command}
          </code>
        )}
        {progressPct !== null && (
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <div className="w-24 h-1.5 rounded-full bg-slate-800 border border-slate-700/80 overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-indigo-500 to-cyan-400 transition-all duration-150"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <span className="text-cyan-300 text-[11px] font-semibold tabular-nums">
              {progressPct}%
            </span>
          </div>
        )}
        <span className="text-slate-400 text-[11px] font-mono flex-shrink-0">
          ({elapsed.toFixed(1)}s)
        </span>
      </div>
      <button
        type="button"
        onClick={() => {
          if (onCancelById && blockId) {
            onCancelById(blockId);
          } else {
            onCancel?.();
          }
        }}
        className="flex items-center gap-1 px-2 py-0.5 rounded bg-rose-950/80 hover:bg-rose-900 border border-rose-600/70 text-rose-300 hover:text-white text-[11px] font-medium cursor-pointer transition-colors shadow-xs ml-2 flex-shrink-0"
        title={t('stop_cmd_tip')}
      >
        <XCircle className="w-3 h-3 text-rose-400" />
        <span>{t('stop_cmd_btn')}</span>
      </button>
    </div>
  );
});
