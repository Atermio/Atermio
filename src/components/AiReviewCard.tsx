import React, { useEffect, useRef, useState } from 'react';
import { ExecutionReview } from '../types';
import { CheckCircle2, AlertCircle, Play, Edit3, X, Copy, Check, Sparkles, ChevronDown, ChevronUp } from 'lucide-react';
import { useI18n } from '../utils/i18n';

interface AiReviewCardProps {
  review: ExecutionReview;
  isAgentMode?: boolean;
  isActive?: boolean;
  agentStep?: number;
  onApproveNext?: (command: string) => void;
  onFillInNext?: (command: string) => void;
  onDismiss: () => void;
}

export const AiReviewCard: React.FC<AiReviewCardProps> = ({
  review,
  isAgentMode = false,
  isActive = true,
  agentStep = 1,
  onApproveNext,
  onFillInNext,
  onDismiss,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<boolean>(true);
  const [copied, setCopied] = useState<boolean>(false);
  const [agentCountdown, setAgentCountdown] = useState<number>(3);
  const [autoExecuting, setAutoExecuting] = useState<boolean>(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const hasNextCmd = !!review.next_command && !review.is_goal_met;

  // In Agent mode, if there is a next command and goal is not met, auto-execute after countdown
  useEffect(() => {
    if (!isAgentMode || !hasNextCmd || !review.next_command || autoExecuting) {
      return;
    }

    setAgentCountdown(3);
    const timer = setInterval(() => {
      setAgentCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          setAutoExecuting(true);
          onApproveNext?.(review.next_command!);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [isAgentMode, hasNextCmd, review.next_command, autoExecuting, onApproveNext]);

  // Keyboard shortcut listener:
  // Ctrl+Enter or Enter -> Approve next command (if present)
  // Ctrl+E or Tab -> Fill in next command
  // Esc -> Dismiss
  useEffect(() => {
    if (!isActive) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey && e.key === 'Enter') || (e.key === 'Enter' && hasNextCmd && review.next_command)) {
        if (hasNextCmd && review.next_command) {
          e.preventDefault();
          e.stopPropagation();
          setAutoExecuting(true);
          onApproveNext?.(review.next_command);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onDismiss();
      } else if ((e.ctrlKey && (e.key === 'e' || e.key === 'E')) && hasNextCmd && review.next_command) {
        e.preventDefault();
        e.stopPropagation();
        onFillInNext?.(review.next_command);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isActive, hasNextCmd, review.next_command, onApproveNext, onFillInNext, onDismiss]);

  const handleCopy = () => {
    if (!review.next_command) return;
    navigator.clipboard.writeText(review.next_command);
    setCopied(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="w-full bg-[#0b1120] border-t border-indigo-500/40 px-3.5 py-2.5 text-slate-100 flex-shrink-0 select-none shadow-2xl animate-in fade-in duration-150">
      {/* Header bar: Status + Title + Actions */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-800/80">
        <div className="flex items-center gap-2 min-w-0">
          {review.is_goal_met ? (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 flex-shrink-0">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 stroke-[2.5]" />
              {t('goal_achieved')}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-500/15 text-amber-400 border border-amber-500/30 flex-shrink-0">
              <AlertCircle className="w-3.5 h-3.5 text-amber-400 stroke-[2.5]" />
              {t('diagnostic_conclusion')}
            </span>
          )}

          {isAgentMode && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-indigo-950/80 text-indigo-300 border border-indigo-700/50 flex-shrink-0">
              <Sparkles className="w-3 h-3 text-indigo-400" />
              {t('agent_step_badge', { step: agentStep })}
            </span>
          )}

          <span className="text-xs font-semibold text-slate-200 truncate">
            {review.goal ? review.goal : t('ai_review_title')}
          </span>
        </div>

        <div className="flex items-center gap-1.5 flex-shrink-0">
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded transition-colors cursor-pointer"
            title={expanded ? t('collapse_details') : t('expand_details')}
          >
            {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="p-1 text-slate-400 hover:text-rose-400 hover:bg-slate-800 rounded transition-colors cursor-pointer"
            title={t('close_review_panel')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main Review Body */}
      {expanded && (
        <div className="pt-2 flex flex-col gap-2 text-xs">
          {/* Summary text */}
          <div className="text-slate-200 leading-relaxed font-medium">
            {review.summary}
          </div>

          {/* Analysis bullet points (if any) */}
          {review.analysis && review.analysis.length > 0 && (
            <div className="bg-slate-900/60 rounded-md p-2 border border-slate-800/80 flex flex-col gap-1 text-[11px] text-slate-300">
              <div className="font-semibold text-slate-400 flex items-center gap-1">
                <span>{t('diagnostic_analysis_title')}</span>
              </div>
              <ul className="list-disc list-inside space-y-0.5 text-slate-300/90 pl-1">
                {review.analysis.map((item, idx) => (
                  <li key={idx} className="leading-relaxed">
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Recommendation */}
          {review.recommendation && (
            <div className="text-[11px] text-cyan-300/90 leading-relaxed">
              <span className="font-semibold text-cyan-400">{t('recommendation_prefix')}</span>
              {review.recommendation}
            </div>
          )}

          {/* Next Command Recommendation & Approval Action (if not met) */}
          {hasNextCmd && review.next_command && (
            <div className="mt-1 pt-2 border-t border-slate-800/80 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[11px] font-medium text-slate-300 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
                  <span>{t('recommended_next_cmd')}</span>
                  {isAgentMode && !autoExecuting && (
                    <span className="text-indigo-400 text-[10px] font-medium ml-1">
                      ({t('agent_auto_exec_sec')}{agentCountdown}s)
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setAutoExecuting(true);
                      onApproveNext?.(review.next_command!);
                    }}
                    className="flex items-center gap-1 px-3 py-1 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded shadow transition-all cursor-pointer"
                  >
                    <Play className="w-3 h-3 fill-current" />
                    <span>{t('execute')}</span>
                    <span className="text-[10px] text-blue-200/80 font-normal">Ctrl+↵</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onFillInNext?.(review.next_command!)}
                    className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs rounded transition-all cursor-pointer"
                    title={t('fill_in_tip')}
                  >
                    <Edit3 className="w-3 h-3 text-slate-400" />
                    <span>{t('modify')}</span>
                    <span className="text-[10px] text-slate-400 font-normal">Ctrl+E</span>
                  </button>

                  <button
                    type="button"
                    onClick={onDismiss}
                    className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs rounded transition-all cursor-pointer"
                    title={t('cancel')}
                  >
                    <X className="w-3 h-3 text-slate-400" />
                    <span>{t('ignore')}</span>
                    <span className="text-[10px] text-slate-400 font-normal">Esc</span>
                  </button>
                </div>
              </div>

              {/* Command box with copy */}
              <div className="w-full bg-[#060a14] border border-slate-700/80 hover:border-slate-600 rounded px-2.5 py-1.5 flex items-center justify-between gap-2 shadow-inner group">
                <code className="font-mono text-xs text-amber-300 select-text overflow-x-auto whitespace-pre truncate group-hover:whitespace-normal group-hover:overflow-x-visible">
                  {review.next_command}
                </code>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="flex-shrink-0 text-slate-400 hover:text-slate-200 p-0.5 rounded transition-colors"
                  title={t('copy_command')}
                >
                  {copied ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            </div>
          )}

          {/* Goal met footer notice */}
          {review.is_goal_met && (
            <div className="mt-1 flex items-center justify-between text-[11px] text-emerald-400/90 pt-1">
              <span>{t('goal_met_footer_tip')}</span>
              <button
                type="button"
                onClick={onDismiss}
                className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] cursor-pointer"
              >
                {t('confirm')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
