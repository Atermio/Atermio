import React, { useEffect, useRef, useState } from 'react';
import { AiSuggestion } from '../types';
import { Check, Edit3, X, Copy, ShieldAlert, AlertTriangle, Loader2, Settings } from 'lucide-react';
import { useI18n } from '../utils/i18n';

interface AiApprovalCardProps {
  suggestion: AiSuggestion;
  loading?: boolean;
  isAgentMode?: boolean;
  isActive?: boolean;
  onApprove: (command: string) => void;
  onFillIn: (command: string) => void;
  onCancel: () => void;
  onOpenSettings?: () => void;
}

export const AiApprovalCard: React.FC<AiApprovalCardProps> = ({
  suggestion,
  loading = false,
  isAgentMode = false,
  isActive = true,
  onApprove,
  onFillIn,
  onCancel,
  onOpenSettings,
}) => {
  const { t } = useI18n();
  const [approved, setApproved] = useState(false);
  const [agentCountdown, setAgentCountdown] = useState<number>(2);
  const [copied, setCopied] = useState<boolean>(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // In Agent mode, auto-approve safe commands after countdown
  useEffect(() => {
    if (!isAgentMode || approved || loading || !suggestion.command || suggestion.risk_level !== 'safe') {
      return;
    }

    setAgentCountdown(2);
    const timer = setInterval(() => {
      setAgentCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          setApproved(true);
          onApprove(suggestion.command);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [isAgentMode, approved, loading, suggestion, onApprove]);

  // Keyboard shortcut listener:
  // Ctrl+Enter or Enter -> Approve
  // Ctrl+E or Tab -> Fill-in / Edit
  // Ctrl+Backspace or Esc -> Reject / Cancel
  useEffect(() => {
    if (!isActive || approved || loading || !suggestion.command) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey && e.key === 'Enter') || e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        setApproved(true);
        onApprove(suggestion.command);
      } else if ((e.ctrlKey && (e.key === 'e' || e.key === 'E')) || e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        onFillIn(suggestion.command);
      } else if ((e.ctrlKey && e.key === 'Backspace') || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isActive, suggestion, approved, loading, onApprove, onFillIn, onCancel]);

  const handleCopy = () => {
    if (!suggestion.command) return;
    navigator.clipboard.writeText(suggestion.command);
    setCopied(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="w-full bg-[#0d1424] border-t border-indigo-500/30 px-3 py-2 text-slate-100 flex-shrink-0 select-none animate-in fade-in duration-150">
      {loading ? (
        /* Loading state */
        <div className="flex items-center justify-between gap-3 text-xs py-1">
          <div className="flex items-center gap-2 text-indigo-300">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
            <span>{t('ai_thinking_cmd')}</span>
          </div>
          <button
            onClick={onCancel}
            className="px-2.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-xs transition-colors cursor-pointer"
          >
            {t('cancel')}
          </button>
        </div>
      ) : !suggestion.command ? (
        /* Notice or unconfigured API state */
        <div className="flex items-center justify-between gap-3 text-xs py-1">
          <div className="flex items-center gap-2 text-amber-300 min-w-0">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 text-amber-400" />
            <span className="truncate">{suggestion.explanation || t('no_command_generated')}</span>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {onOpenSettings && (
              <button
                onClick={onOpenSettings}
                className="flex items-center gap-1 px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-xs font-medium transition-colors cursor-pointer"
              >
                <Settings className="w-3.5 h-3.5" />
                {t('config_api_key')}
              </button>
            )}
            <button
              onClick={onCancel}
              className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-xs transition-colors cursor-pointer"
            >
              {t('close')}
            </button>
          </div>
        </div>
      ) : (
        /* Streamlined Command Approval Bar - Aligned with Alibaba Cloud Workbench */
        <div className="flex flex-col gap-2 py-0.5">
          {/* Top Explanation Line */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full bg-cyan-400 flex-shrink-0 animate-pulse" />
              <span className="text-xs font-medium text-slate-200 leading-relaxed break-words">
                {suggestion.explanation ? suggestion.explanation : `${suggestion.command}`}
              </span>
            </div>

            {/* Risk Badge if any */}
            <div className="flex items-center gap-1.5 flex-shrink-0">
              {suggestion.risk_level === 'critical' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-400 bg-rose-500/10 px-2 py-0.5 rounded border border-rose-500/30">
                  <ShieldAlert className="w-3 h-3" />
                  {t('risk_critical')}
                </span>
              )}
              {suggestion.risk_level === 'warning' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/30">
                  <AlertTriangle className="w-3 h-3" />
                  {t('risk_warning')}
                </span>
              )}
            </div>
          </div>

          {/* Subtitle Question & Action Buttons */}
          <div className="flex items-center justify-between gap-3">
            <div className="text-xs text-slate-400 flex items-center gap-1.5">
              <span>{t('confirm_exec_question')}</span>
              {isAgentMode && suggestion.risk_level === 'safe' && !approved && (
                <span className="text-indigo-400 text-[11px] font-medium ml-1">
                  ({t('agent_auto_exec_sec')}{agentCountdown}s)
                </span>
              )}
            </div>

            {/* Action Buttons */}
            {!approved ? (
              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setApproved(true);
                    onApprove(suggestion.command);
                  }}
                  className="flex items-center gap-1 px-3 py-1 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded shadow transition-all cursor-pointer"
                >
                  <span>{t('execute')}</span>
                  <span className="text-[10px] text-blue-200/80 font-normal">Ctrl+↵</span>
                </button>

                <button
                  type="button"
                  onClick={() => onFillIn(suggestion.command)}
                  className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs rounded transition-all cursor-pointer"
                  title={t('fill_in_tip')}
                >
                  <Edit3 className="w-3 h-3 text-slate-400" />
                  <span>{t('modify')}</span>
                  <span className="text-[10px] text-slate-400 font-normal">Ctrl+E</span>
                </button>

                <button
                  type="button"
                  onClick={onCancel}
                  className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs rounded transition-all cursor-pointer"
                  title={t('cancel_exec_tip')}
                >
                  <X className="w-3 h-3 text-slate-400" />
                  <span>{t('reject')}</span>
                  <span className="text-[10px] text-slate-400 font-normal">Esc</span>
                </button>
              </div>
            ) : (
              <span className="flex items-center gap-1 text-emerald-400 font-semibold text-xs px-2.5 py-1 bg-emerald-950/60 border border-emerald-700/50 rounded">
                <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                {t('approved_executing')}
              </span>
            )}
          </div>

          {/* Full-width Command Box with copy button */}
          <div className="w-full bg-[#080d19] border border-slate-700/80 hover:border-slate-600 rounded px-2.5 py-1.5 flex items-center justify-between gap-2 shadow-inner group">
            <code className="font-mono text-xs text-amber-300 select-text overflow-x-auto whitespace-pre truncate group-hover:whitespace-normal group-hover:overflow-x-visible">
              {suggestion.command}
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

          {/* Risk Warning Details if any */}
          {suggestion.risk_reason && (
            <div className="text-[11px] text-rose-400 flex items-center gap-1.5 pl-0.5">
              <AlertTriangle className="w-3 h-3 flex-shrink-0" />
              <span>{t('risk_hint_prefix')}: {suggestion.risk_reason}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
