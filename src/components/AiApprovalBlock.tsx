import React, { useEffect, useState } from 'react';
import { AiSuggestion, ApprovalMode } from '../types';
import { Bot, Check, Copy, Edit3, X, RotateCw, AlertTriangle, ShieldAlert, Wrench, Sparkles, BookOpen, Settings } from 'lucide-react';
import { useI18n, type I18nKey } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { highlightShellCommand } from '../utils/codeHighlighter';

export interface AiApprovalBlockProps {
  id: string;
  suggestion: AiSuggestion;
  goal?: string;
  status: 'pending' | 'approved' | 'rejected';
  isAgentMode?: boolean;
  autoApprove?: boolean;
  approvalMode?: ApprovalMode;
  targetHostBadge?: string;
  onApprove: (command: string) => void;
  onFillIn?: (command: string) => void;
  onCancel?: () => void;
  onReExecute?: (command: string) => void;
  onOpenSettings?: () => void;
}

export const AiApprovalBlock: React.FC<AiApprovalBlockProps> = ({
  suggestion,
  status = 'pending',
  autoApprove = false,
  approvalMode = 'manual',
  targetHostBadge,
  onApprove,
  onFillIn,
  onCancel,
  onReExecute,
  onOpenSettings,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const [copied, setCopied] = useState<boolean>(false);

  // Auto-dispatch based on approval mode ('full' | 'safe' | 'manual')
  useEffect(() => {
    if (status !== 'pending' || !suggestion.command.trim()) return;

    // 1. Full auto: auto-approve unless critical risk
    const isFullAuto = (approvalMode === 'full' || (autoApprove && approvalMode === 'manual')) && suggestion.risk_level !== 'critical';

    // 2. Safe auto: auto-approve only if risk_level is 'safe'
    const isSafeAuto = approvalMode === 'safe' && suggestion.risk_level === 'safe';

    if (isFullAuto) {
      const t = setTimeout(() => {
        onApprove(suggestion.command);
      }, 300);
      return () => clearTimeout(t);
    } else if (isSafeAuto) {
      const t = setTimeout(() => {
        onApprove(suggestion.command);
      }, 600);
      return () => clearTimeout(t);
    }
  }, [status, autoApprove, approvalMode, suggestion, onApprove]);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!suggestion.command) return;
    navigator.clipboard.writeText(suggestion.command);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const handleReRun = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onReExecute && suggestion.command) {
      onReExecute(suggestion.command);
    }
  };

  const hasCommand = Boolean(suggestion.command && suggestion.command.trim().length > 0);

  if (!hasCommand) {
    return (
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-full my-2 border rounded-lg shadow-md overflow-hidden text-xs select-text pointer-events-auto transition-all ${
          theme.isLight
            ? 'bg-amber-50/70 border-amber-200 text-slate-800'
            : 'bg-[#121927] border-amber-500/40 text-slate-100 shadow-xl'
        }`}
      >
        <div
          className={`flex items-center justify-between px-3 py-2 border-b select-none ${
            theme.isLight
              ? 'bg-amber-100/70 border-amber-200 text-amber-900'
              : 'bg-amber-950/35 border-amber-500/25 text-amber-200'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <span className="font-semibold">{t('ai_notice_title')}</span>
          </div>
          {status === 'rejected' && (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-400 bg-slate-800 border border-slate-700 px-2 py-0.5 rounded">
              <X className="w-3 h-3" />
              {t('close')}
            </span>
          )}
        </div>
        <div className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div
            className={`text-xs leading-relaxed select-text min-w-0 ${
              theme.isLight ? 'text-amber-950' : 'text-amber-200/95'
            }`}
          >
            {suggestion.explanation || t('no_command_generated')}
          </div>
          <div className="flex items-center gap-2 flex-shrink-0 select-none">
            {onOpenSettings && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSettings();
                }}
                className="flex items-center gap-1.5 px-3 py-1 bg-indigo-600 hover:bg-indigo-500 text-white font-medium rounded shadow transition-all cursor-pointer text-xs whitespace-nowrap"
              >
                <Settings className="w-3.5 h-3.5" />
                <span>{t('config_api_key')}</span>
              </button>
            )}
            {status === 'pending' && onCancel && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCancel();
                }}
                className={`flex items-center gap-1 px-2.5 py-1 rounded border transition-all cursor-pointer text-xs whitespace-nowrap ${
                  theme.isLight
                    ? 'bg-white hover:bg-slate-100 text-slate-600 border-slate-300'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                }`}
              >
                <X className="w-3 h-3" />
                <span>{t('close')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className={`w-full my-2 border rounded-lg shadow-md overflow-hidden text-xs select-text pointer-events-auto transition-all ${
        theme.isLight
          ? 'bg-white border-blue-200 text-slate-800'
          : 'bg-[#121927] border-slate-700/80 text-slate-100 shadow-xl'
      }`}
    >
      {/* Header bar aligned with Alibaba Cloud Workbench */}
      <div
        className={`flex items-center justify-between px-3 py-2 border-b select-none ${
          theme.isLight ? 'bg-blue-50/70 border-blue-100 text-slate-800' : 'bg-[#162032] border-slate-700/60 text-slate-200'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0 mr-2">
          <Bot className="w-4 h-4 text-[#02adf1] flex-shrink-0" />
          <span className="font-semibold flex-shrink-0">
            {t('exec_approval')}
            {status === 'approved'
              ? ` (${t('status_approved_badge')})`
              : status === 'rejected'
              ? ` (${t('status_rejected_badge')})`
              : ` (${t('status_waiting_badge')})`}
          </span>
          {targetHostBadge && (
            <span
              className={`px-1.5 py-0.2 rounded border font-mono text-[10px] truncate max-w-[200px] ${
                theme.isLight
                  ? 'bg-cyan-50 border-cyan-200 text-cyan-700'
                  : 'bg-cyan-950/60 border-cyan-500/35 text-cyan-300'
              }`}
              title={t('approval_target_host_tip')}
            >
              {targetHostBadge}
            </span>
          )}
        </div>

        {/* Status Badge */}
        <div className="flex items-center gap-2 flex-shrink-0">
          {status === 'approved' ? (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-emerald-400 bg-emerald-950/80 border border-emerald-600/50 px-2 py-0.5 rounded">
              <Check className="w-3 h-3 stroke-[3]" />
              {t('status_approved_badge')}
            </span>
          ) : status === 'rejected' ? (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-400 bg-slate-800 border border-slate-700 px-2 py-0.5 rounded">
              <X className="w-3 h-3" />
              {t('status_rejected_badge')}
            </span>
          ) : (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-amber-300 bg-amber-950/80 border border-amber-600/50 px-2 py-0.5 rounded">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              {approvalMode === 'full' && suggestion.risk_level !== 'critical'
                ? t('auto_exec_full')
                : approvalMode === 'safe' && suggestion.risk_level === 'safe'
                ? t('auto_exec_safe')
                : approvalMode === 'safe' && suggestion.risk_level !== 'safe'
                ? t('manual_need_unsafe')
                : autoApprove && suggestion.risk_level !== 'critical'
                ? t('auto_exec_full')
                : t('manual_need_approval')}
            </span>
          )}

          {/* Risk Level Badge */}
          {suggestion.risk_level === 'critical' && (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-rose-400 bg-rose-950/80 border border-rose-600/50 px-2 py-0.5 rounded">
              <ShieldAlert className="w-3 h-3" />
              {t('risk_critical_badge')}
            </span>
          )}
          {suggestion.risk_level === 'warning' && (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-amber-400 bg-amber-950/80 border border-amber-600/50 px-2 py-0.5 rounded">
              <AlertTriangle className="w-3 h-3" />
              {t('risk_warning_badge')}
            </span>
          )}
        </div>
      </div>

      {/* Card Content Body */}
      <div className="p-3 flex flex-col gap-2">
        {/* Code Snippet Box with Copy and Re-execute */}
        <div
          className={`relative border rounded p-2.5 flex items-start justify-between gap-3 group ${
            theme.isLight ? 'bg-slate-50 border-slate-200 text-blue-900' : 'bg-[#090d18] border-slate-800 text-amber-300'
          }`}
        >
          <div className="flex-1 font-mono text-xs select-text leading-relaxed whitespace-pre-wrap break-all min-w-0">
            <code>{highlightShellCommand(suggestion.command)}</code>
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            {status === 'approved' && onReExecute && (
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
              onClick={handleCopy}
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer text-[11px]"
              title={t('copy')}
            >
              {copied ? (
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

        {/* Explanation text */}
        {suggestion.explanation && (
          <div className="text-slate-400 text-xs leading-relaxed pl-0.5 select-text">
            <span className="text-slate-500 font-medium">{t('explanation_label')}</span>
            {suggestion.explanation}
          </div>
        )}

        {/* Structured AI Tool Execution Trace (e.g. local LAN IP lookup, built-in TFTP server startup) */}
        {suggestion.tool_steps && suggestion.tool_steps.length > 0 && (
          <div className="rounded-lg bg-slate-950/75 border border-cyan-800/35 px-2.5 py-2 space-y-1.5 select-text">
            <div className="flex items-center gap-1.5 text-[10px] font-medium text-cyan-300/90 select-none">
              <Wrench className="w-3 h-3 text-cyan-400" />
              <span>{t('ai_tool_trace_title')}</span>
            </div>
            <div className="space-y-1">
              {suggestion.tool_steps.map((step, idx) => {
                const i18nKey = `ai_tool_name_${step.tool_name}` as I18nKey;
                const translated = t(i18nKey);
                const label =
                  translated && translated !== i18nKey ? translated : step.tool_name;
                const isErr = step.status === 'error';
                return (
                  <div
                    key={`${step.tool_name}-${idx}`}
                    className="flex items-center justify-between gap-2 text-[11px] font-mono bg-slate-900/70 border border-slate-800/80 rounded px-2 py-1"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      {isErr ? (
                        <AlertTriangle className="w-3 h-3 text-amber-400 flex-shrink-0" />
                      ) : (
                        <Check className="w-3 h-3 text-emerald-400 flex-shrink-0" />
                      )}
                      <span className="text-slate-200 font-sans font-medium flex-shrink-0">
                        {label}
                      </span>
                      {step.action && (
                        <span className="px-1.5 py-0.2 rounded bg-indigo-500/20 border border-indigo-500/30 text-indigo-300 text-[10px]">
                          {step.action}
                        </span>
                      )}
                      {step.summary && (
                        <span className="text-cyan-300/90 truncate" title={step.summary}>
                          {step.summary}
                        </span>
                      )}
                    </div>
                    <span className="text-[10px] text-slate-500 flex-shrink-0 select-none">
                      {step.duration_ms}ms
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Active Skill, Knowledge Base & Invoked Read-Only Tools Badges */}
        {(suggestion.matched_skill ||
          (suggestion.kb_hits && suggestion.kb_hits.length > 0) ||
          ((!suggestion.tool_steps || suggestion.tool_steps.length === 0) &&
            suggestion.used_tools &&
            suggestion.used_tools.length > 0)) && (
          <div className="flex items-center flex-wrap gap-1.5 pt-0.5 select-none">
            {suggestion.matched_skill && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-950/70 border border-indigo-600/40 text-indigo-300 text-[10px] font-mono">
                <Sparkles className="w-3 h-3 text-indigo-400" />
                <span>{t('ai_skill_matched_badge')}: {suggestion.matched_skill}</span>
              </span>
            )}
            {suggestion.kb_hits && suggestion.kb_hits.length > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-950/70 border border-emerald-700/40 text-emerald-300 text-[10px] font-mono">
                <BookOpen className="w-3 h-3 text-emerald-400" />
                <span>{t('kb_hits_badge')}: {suggestion.kb_hits.join(', ')}</span>
              </span>
            )}
            {(!suggestion.tool_steps || suggestion.tool_steps.length === 0) &&
              suggestion.used_tools &&
              suggestion.used_tools.length > 0 && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-cyan-950/70 border border-cyan-700/40 text-cyan-300 text-[10px] font-mono">
                  <Wrench className="w-3 h-3 text-cyan-400" />
                  <span>{t('ai_tools_used_badge')}: {suggestion.used_tools.join(', ')}</span>
                </span>
              )}
          </div>
        )}

        {/* Risk Warning Details */}
        {suggestion.risk_reason && (
          <div className="text-[11px] text-rose-300/90 flex items-center gap-1.5 bg-rose-950/30 border border-rose-800/40 rounded px-2 py-1 select-text">
            <AlertTriangle className="w-3.5 h-3.5 text-rose-400 flex-shrink-0 select-none" />
            <span>{t('risk_tip_label')}{suggestion.risk_reason}</span>
          </div>
        )}

        {/* Interactive Action Footer - Only shown when pending */}
        {status === 'pending' && (
          <div className="flex items-center justify-between pt-1 border-t border-slate-800/80 mt-1 select-none">
            <span className="text-slate-400 text-xs">
              {t('confirm_exec_question')}
            </span>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onApprove(suggestion.command);
                }}
                className="flex items-center gap-1.5 px-3 py-1 bg-blue-600 hover:bg-blue-500 text-white font-medium rounded shadow transition-all cursor-pointer text-xs"
              >
                <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                <span>{t('exec_now')}</span>
                <span className="text-[10px] text-blue-200/80 font-normal">↵</span>
              </button>

              {onFillIn && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onFillIn(suggestion.command);
                  }}
                  className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded transition-all cursor-pointer text-xs"
                  title={t('modify_cmd')}
                >
                  <Edit3 className="w-3 h-3 text-slate-400" />
                  <span>{t('modify_cmd')}</span>
                  <span className="text-[10px] text-slate-400 font-normal">Ctrl+E</span>
                </button>
              )}

              {onCancel && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCancel();
                  }}
                  className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-400 border border-slate-700 rounded transition-all cursor-pointer text-xs"
                  title={t('reject_cmd')}
                >
                  <X className="w-3 h-3" />
                  <span>{t('reject_cmd')}</span>
                  <span className="text-[10px] text-slate-500 font-normal">Esc</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
