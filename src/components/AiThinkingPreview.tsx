import React from 'react';
import { Loader2, AlertTriangle, ShieldCheck } from 'lucide-react';
import type { AgentToolStepSummary } from '../types';
import { useI18n, type I18nKey } from '../utils/i18n';

export interface LivePlanPreview {
  command: string;
  explanation: string;
}

export interface LiveReviewPreview {
  summary: string;
  analysis: string[];
  recommendation: string;
}

export interface AiThinkingPreviewProps {
  isAiThinking: boolean;
  liveAgentToolSteps: Array<AgentToolStepSummary & { step_id: string }>;
  livePlanPreview: LivePlanPreview | null;
  isAiReviewing: boolean;
  liveReviewPreview: LiveReviewPreview | null;
}

/**
 * Renders real-time AI planning status (thinking indicator, diagnostic tool trace,
 * incremental SSE plan preview) and post-execution AI review streaming preview.
 */
export const AiThinkingPreview: React.FC<AiThinkingPreviewProps> = React.memo(({
  isAiThinking,
  liveAgentToolSteps,
  livePlanPreview,
  isAiReviewing,
  liveReviewPreview,
}) => {
  const { t } = useI18n();

  if (!isAiThinking && !isAiReviewing) return null;

  return (
    <>
      {isAiThinking && (
        <div className="py-1.5 space-y-1.5 select-none">
          <div className="flex items-center gap-2 text-cyan-400 text-xs">
            <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
            <span className="font-mono text-slate-300">
              {livePlanPreview ? t('rec_ai_streaming') : t('ai_thinking_prompt')}
            </span>
          </div>
          {liveAgentToolSteps.length > 0 && (
            <div className="ml-5 max-w-2xl rounded-lg bg-slate-950/80 border border-cyan-800/40 px-2.5 py-1.5 space-y-1">
              {liveAgentToolSteps.map((step) => {
                const i18nKey = `ai_tool_name_${step.tool_name}` as I18nKey;
                const translated = t(i18nKey);
                const label =
                  translated && translated !== i18nKey ? translated : step.tool_name;
                const isRunning = step.status === 'running';
                const isErr = step.status === 'error';
                return (
                  <div
                    key={step.step_id}
                    className="flex items-center justify-between gap-2 text-[11px] font-mono"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      {isRunning ? (
                        <Loader2 className="w-3 h-3 text-cyan-400 animate-spin flex-shrink-0" />
                      ) : isErr ? (
                        <AlertTriangle className="w-3 h-3 text-amber-400 flex-shrink-0" />
                      ) : (
                        <ShieldCheck className="w-3 h-3 text-emerald-400 flex-shrink-0" />
                      )}
                      <span className="text-slate-200 font-sans font-medium flex-shrink-0">
                        {label}
                      </span>
                      {step.action && (
                        <span className="px-1.5 py-0.2 rounded bg-indigo-500/20 border border-indigo-500/30 text-indigo-300 text-[10px]">
                          {step.action}
                        </span>
                      )}
                      <span className="text-cyan-300/90 truncate">
                        {isRunning ? t('ai_tool_running') : step.summary}
                      </span>
                    </div>
                    {!isRunning && (
                      <span className="text-[10px] text-slate-500 flex-shrink-0">
                        {step.duration_ms}ms
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {livePlanPreview && (livePlanPreview.command || livePlanPreview.explanation) && (
            <div className="ml-5 max-w-3xl rounded-lg bg-[#0b1324]/95 border border-indigo-500/40 px-3 py-2 space-y-1.5 text-xs select-text shadow-md">
              {livePlanPreview.command && (
                <div className="space-y-0.5">
                  <div className="text-[10px] text-indigo-300/80 font-medium">
                    {t('ai_stream_planned_cmd')}
                  </div>
                  <div className="font-mono text-xs text-emerald-300 bg-[#060a14] border border-slate-800/80 rounded px-2.5 py-1.5 whitespace-pre-wrap break-all">
                    $ {livePlanPreview.command}
                  </div>
                </div>
              )}
              {livePlanPreview.explanation && (
                <div className="text-[11px] text-slate-300 leading-relaxed whitespace-pre-wrap">
                  <span className="text-slate-400 mr-1.5">{t('ai_stream_explanation')}:</span>
                  {livePlanPreview.explanation}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {isAiReviewing && (
        <div className="py-2 px-3 my-1.5 rounded-lg bg-[#10192e] border border-cyan-800/60 shadow-lg text-xs space-y-2">
          <div className="flex items-center justify-between font-mono select-none">
            <div className="flex items-center gap-2 text-cyan-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
              <span className="text-cyan-300 font-semibold">
                {t('ai_reviewing_prompt')}
              </span>
            </div>
            <span className="text-slate-400 text-[11px]">
              {liveReviewPreview ? t('rec_ai_streaming') : t('ai_waiting_prompt')}
            </span>
          </div>
          {liveReviewPreview && (
            <div className="space-y-1.5 pt-1 border-t border-slate-800/80 text-[11px] select-text">
              {liveReviewPreview.summary && (
                <div className="text-slate-100 leading-relaxed">
                  <span className="text-cyan-400 font-semibold mr-1.5">
                    {t('ai_stream_summary')}:
                  </span>
                  {liveReviewPreview.summary}
                </div>
              )}
              {liveReviewPreview.analysis.length > 0 && (
                <ul className="space-y-0.5 pl-4 list-disc text-slate-300 leading-relaxed">
                  {liveReviewPreview.analysis.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
              {liveReviewPreview.recommendation && (
                <div className="text-emerald-300/95 leading-relaxed">
                  <span className="text-emerald-400 font-semibold mr-1.5">
                    {t('ai_stream_recommendation')}:
                  </span>
                  {liveReviewPreview.recommendation}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
});
