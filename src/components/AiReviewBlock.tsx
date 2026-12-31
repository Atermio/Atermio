import React, { useState, useEffect } from 'react';
import { ExecutionReview, ApprovalMode } from '../types';
import { Bot, Check, Copy, RotateCw, Play, Edit3, Lightbulb, Pause, AlertTriangle } from 'lucide-react';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { highlightShellCommand } from '../utils/codeHighlighter';
import { formatAiReviewCopyText } from '../utils/aiLogFormatter';

/**
 * Determine whether recommended command is safe read-only (non-destructive)
 */
function isCommandSafe(cmd: string): boolean {
  const lower = cmd.toLowerCase().trim();
  const dangerousPatterns = [
    /(?:^|[;&|\s])rm\s+(-[a-z0-9]*[rf]|[a-z0-9_\-\.\/\*]+)/i,
    /(?:^|[;&|\s])(del|erase|remove-item)\s+[a-z0-9_\-\.\/\*\\]+/i,
    /(?:^|[;&|\s])format\s+[a-z]:/i,
    /\bmkfs(\.[a-z0-9]+)?\b/i,
    /\bdiskpart\b/i,
    /\bfdisk\b/i,
    /\bparted\b/i,
    /\b(kill\s+-9|killall|pkill|taskkill|stop-process)\b/i,
    /\b(shutdown|reboot|poweroff|init\s+[06])\b/i,
    /\bchmod\s+(-[a-z0-9]*r|777)\b/i,
    /\bchown\s+-[a-z0-9]*r\b/i,
    /(?:^|[;&|\s])mv\s+/i,
    /(?:^|[;&|\s])move-item\s+/i,
    /\btruncate\s+(table\s+)?\w+/i,
    /\bdrop\s+(database|table|index|view|schema)\b/i,
    /\bdd\s+if=/i,
    /(?:^|[^&|=>\-])>\s*[^&|>\s]/, // Direct file overwrite redirect (excluding 2>&1, ->, =>, >>)
  ];

  for (const pattern of dangerousPatterns) {
    if (pattern.test(lower)) {
      return false;
    }
  }
  return true;
}

export interface AiReviewBlockProps {
  id: string;
  review: ExecutionReview;
  goal?: string;
  isAgentMode?: boolean;
  agentStep?: number;
  maxAgentSteps?: number;
  autoApprove?: boolean;
  approvalMode?: ApprovalMode;
  isLatest?: boolean;
  onReExecute?: (command: string) => void;
  onApproveNext?: (command: string) => void;
  onFillInNext?: (command: string) => void;
}

export const AiReviewBlock: React.FC<AiReviewBlockProps> = ({
  review,
  isAgentMode = false,
  agentStep = 1,
  maxAgentSteps = 30,
  autoApprove = false,
  approvalMode = 'manual',
  isLatest = true,
  onReExecute,
  onApproveNext,
  onFillInNext,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const [copiedCmd, setCopiedCmd] = useState<boolean>(false);
  const [copiedReview, setCopiedReview] = useState<boolean>(false);
  const [isNextExecuted, setIsNextExecuted] = useState<boolean>(false);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [countdown, setCountdown] = useState<number>(2);

  const isNextSafe = review.next_command ? isCommandSafe(review.next_command) : false;
  const isStepLimitReached =
    isLatest &&
    !isNextExecuted &&
    !review.is_goal_met &&
    Boolean(review.next_command) &&
    agentStep >= maxAgentSteps;
  const isAutoAllowed =
    isLatest &&
    !isNextExecuted &&
    !isPaused &&
    !review.is_goal_met &&
    agentStep < maxAgentSteps &&
    Boolean(review.next_command) &&
    (approvalMode === 'full' || (approvalMode === 'safe' && isNextSafe) || (autoApprove && approvalMode === 'manual'));

  // Auto-execute next command when in active card and passes safety checks
  useEffect(() => {
    if (!isAutoAllowed || !review.next_command || !onApproveNext) {
      return;
    }

    setCountdown(2);
    const timer = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          setIsNextExecuted(true);
          onApproveNext(review.next_command!);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [isAutoAllowed, review.next_command, onApproveNext]);

  const handleCopyCommand = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!review.next_command) return;
    navigator.clipboard.writeText(review.next_command);
    setCopiedCmd(true);
    setTimeout(() => setCopiedCmd(false), 1500);
  };

  const handleCopyReview = (e: React.MouseEvent) => {
    e.stopPropagation();
    const text = formatAiReviewCopyText(review, {
      title: t('ai_review_title'),
      analysisTitle: t('diagnostic_analysis_title'),
      recommendationPrefix: t('recommendation_prefix'),
      nextCmdPrefix: t('recommended_next_cmd'),
    });

    navigator.clipboard.writeText(text);
    setCopiedReview(true);
    setTimeout(() => setCopiedReview(false), 1500);
  };

  const handleReRun = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onReExecute && review.executed_command) {
      onReExecute(review.executed_command);
    }
  };

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className={`w-full my-2 border rounded-lg shadow-md overflow-hidden text-xs select-text pointer-events-auto transition-all ${
        theme.isLight
          ? 'bg-white border-blue-200 text-slate-800'
          : 'bg-[#101726] border-blue-900/60 text-slate-100 shadow-xl'
      }`}
    >
      {/* Header aligned with Alibaba Cloud Workbench */}
      <div
        className={`flex items-center justify-between px-3 py-2 border-b select-none ${
          theme.isLight ? 'bg-blue-50/70 border-blue-100 text-slate-800' : 'bg-[#142034] border-blue-800/40 text-slate-200'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Bot className="w-4 h-4 text-[#02adf1] flex-shrink-0" />
          <span className="font-semibold">
            {t('review_conclusion_title')}
          </span>
          {review.is_goal_met ? (
            <span className="text-emerald-500 font-semibold text-xs flex items-center gap-1">
              {t('goal_achieved_badge')}
            </span>
          ) : (
            <span className="text-amber-500 font-semibold text-xs flex items-center gap-1">
              {t('anomaly_troubleshooting')}
            </span>
          )}
        </div>

        {isAgentMode && (
          <span className="text-[11px] font-medium text-indigo-300 bg-indigo-950/80 border border-indigo-700/50 px-2 py-0.5 rounded font-mono">
            {t('agent_step_badge', { step: agentStep })} / {maxAgentSteps}
          </span>
        )}
      </div>

      <div className="p-3 flex flex-col gap-2.5 select-text">
        {/* Summary text */}
        <div className="text-slate-200 text-xs font-medium leading-relaxed pl-0.5 select-text selection:bg-cyan-950/80">
          {review.summary}
        </div>

        {/* Structured HTML Table (Navy themed, identical to Alibaba Cloud Workbench screenshot) */}
        {review.table_headers && review.table_headers.length > 0 && review.table_rows && review.table_rows.length > 0 && (
          <div className="overflow-x-auto rounded border border-slate-700/80 bg-[#0c1422] shadow-sm my-1 select-text">
            <table className="w-full text-left text-xs border-collapse select-text">
              <thead>
                <tr className="bg-[#162742] text-slate-200 font-semibold border-b border-slate-700/80 select-text">
                  {review.table_headers.map((header, idx) => (
                    <th
                      key={idx}
                      className="px-3 py-1.5 border-r border-slate-700/50 last:border-r-0 whitespace-nowrap select-text"
                    >
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="select-text">
                {review.table_rows.map((row, rowIdx) => (
                  <tr
                    key={rowIdx}
                    className="border-b border-slate-800/80 hover:bg-slate-800/40 transition-colors last:border-b-0 select-text"
                  >
                    {row.map((cell, cellIdx) => (
                      <td
                        key={cellIdx}
                        className={`px-3 py-1.5 border-r border-slate-800/60 last:border-r-0 font-mono whitespace-nowrap select-text ${
                          cellIdx === 0
                            ? 'font-medium text-slate-200'
                            : 'text-slate-300'
                        }`}
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Diagnostic Analysis Bullet Points */}
        {review.analysis && review.analysis.length > 0 && (
          <div className="flex flex-col gap-1 pl-1 select-text">
            {review.analysis.map((bullet, idx) => (
              <div key={idx} className="flex items-start gap-1.5 text-slate-300 text-xs leading-relaxed select-text">
                <span className="text-cyan-400 font-bold select-none">•</span>
                <span className="select-text">{bullet}</span>
              </div>
            ))}
          </div>
        )}

        {/* Recommendation Box - Cyan/Emerald alert theme */}
        {review.recommendation && (
          <div
            className={`border rounded p-2.5 text-xs leading-relaxed flex items-start gap-2 select-text ${
              theme.isLight
                ? 'bg-cyan-50/80 border-cyan-200 text-cyan-950'
                : 'bg-cyan-950/30 border-cyan-800/40 text-cyan-200'
            }`}
          >
            <Lightbulb className="w-4 h-4 text-cyan-500 flex-shrink-0 mt-0.5 select-none" />
            <div className="flex-1 select-text">
              <span className="font-semibold text-cyan-600 select-text">{t('explanation_label')}</span>
              <span className="select-text">{review.recommendation}</span>
            </div>
          </div>
        )}

        {/* Next Recommended Command Block (if goal not met and next_command exists) */}
        {!review.is_goal_met && review.next_command && (
          <div
            className={`mt-1 pt-2 border-t flex flex-col gap-2 select-text ${
              theme.isLight ? 'border-slate-200' : 'border-slate-800/80'
            }`}
          >
            <div className="flex items-center justify-between select-none">
              <span className="text-xs font-medium flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
                {t('next_recommended_cmd')}：
              </span>

              <div className="flex items-center gap-2">
                {isAutoAllowed && (
                  <span className="text-[11px] text-cyan-300 bg-cyan-950/80 border border-cyan-700/60 px-2 py-0.5 rounded flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-ping" />
                    <span>
                      {t('auto_approve_countdown_prefix')}
                      <strong>{countdown}</strong>
                      {t('auto_approve_countdown_suffix')}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsPaused(true);
                      }}
                      className="ml-1 px-1.5 py-0.2 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-600 rounded text-[10px] cursor-pointer flex items-center gap-0.5"
                    >
                      <Pause className="w-2.5 h-2.5" />
                      <span>{t('pause_btn')}</span>
                    </button>
                  </span>
                )}

                {isNextExecuted ? (
                  <span className="flex items-center gap-1 text-[11px] font-semibold text-emerald-400 bg-emerald-950/80 border border-emerald-600/50 px-2 py-0.5 rounded">
                    <Check className="w-3 h-3 stroke-[3]" />
                    {t('next_step_done')}
                  </span>
                ) : (
                  onApproveNext && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsNextExecuted(true);
                        onApproveNext(review.next_command!);
                      }}
                      className="flex items-center gap-1 px-3 py-1 bg-blue-600 hover:bg-blue-500 text-white font-medium rounded shadow transition-all cursor-pointer text-xs"
                      title={t('execute_next_step')}
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>{t('execute_next_step')}</span>
                      <span className="text-[10px] text-blue-200/80 font-normal">↵</span>
                    </button>
                  )
                )}

                {!isNextExecuted && onFillInNext && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsPaused(true);
                      onFillInNext(review.next_command!);
                    }}
                    className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded transition-all cursor-pointer text-xs"
                    title={t('modify_cmd')}
                  >
                    <Edit3 className="w-3 h-3 text-slate-400" />
                    <span>{t('modify_cmd')}</span>
                  </button>
                )}
              </div>
            </div>

            {isStepLimitReached && (
              <div className="flex items-start gap-2 px-2.5 py-2 rounded-lg bg-amber-950/50 border border-amber-500/40 text-[11px] text-amber-200 leading-relaxed">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 flex-shrink-0 mt-0.5" />
                <span>
                  {t('agent_step_limit_reached')
                    .replace('{step}', String(agentStep))
                    .replace('{max}', String(maxAgentSteps))}
                </span>
              </div>
            )}

            {isLatest && !isNextExecuted && !isAutoAllowed && !isStepLimitReached && (
              <div
                className={`flex items-start gap-2 px-2.5 py-2 rounded-lg border text-[11px] leading-relaxed ${
                  theme.isLight
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-amber-950/40 border-amber-500/35 text-amber-200'
                }`}
              >
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 flex-shrink-0 mt-0.5" />
                <span>
                  {isPaused
                    ? t('agent_paused_by_user')
                    : approvalMode === 'safe' && !isNextSafe
                    ? t('agent_paused_unsafe_cmd')
                    : t('agent_paused_manual_mode')}
                </span>
              </div>
            )}

            {/* Monospace Code Box */}
            <div
              className={`border rounded p-2.5 flex items-start justify-between gap-3 ${
                theme.isLight ? 'bg-slate-50 border-slate-200 text-blue-900' : 'bg-[#090d18] border-slate-800 text-amber-300'
              }`}
            >
              <code className="font-mono text-xs select-text leading-relaxed whitespace-pre-wrap break-all flex-1 min-w-0">
                {highlightShellCommand(review.next_command)}
              </code>

              <button
                type="button"
                onClick={handleCopyCommand}
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer text-[11px] flex-shrink-0"
                title={t('copy')}
              >
                {copiedCmd ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span className="text-emerald-400">{t('copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span>{t('copy')}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {/* Footer toolbar: Re-execute & Copy diagnostics */}
        <div
          className={`flex items-center justify-between pt-1 border-t mt-0.5 ${
            theme.isLight ? 'border-slate-200 text-slate-500' : 'border-slate-800/60 text-slate-500'
          }`}
        >
          <div className="flex items-center gap-2">
            {onReExecute && review.executed_command && (
              <button
                type="button"
                onClick={handleReRun}
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer text-[11px]"
                title={t('rerun_cmd')}
              >
                <RotateCw className="w-3 h-3" />
                <span>{t('rerun_cmd')}</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleCopyReview}
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer text-[11px]"
              title={t('copy_review_btn')}
            >
              {copiedReview ? (
                <>
                  <Check className="w-3 h-3 text-emerald-400" />
                  <span className="text-emerald-400">{t('copied_review_btn')}</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" />
                  <span>{t('copy_review_btn')}</span>
                </>
              )}
            </button>
          </div>

          <span className="text-[10px]">
            {t('ai_assistant_done')}
          </span>
        </div>
      </div>
    </div>
  );
};
