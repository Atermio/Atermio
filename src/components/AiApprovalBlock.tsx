import React, { useEffect, useState } from 'react';
import { AiSuggestion, ApprovalMode } from '../types';
import { Bot, Check, Copy, Edit3, X, RotateCw, AlertTriangle, ShieldAlert } from 'lucide-react';

export interface AiApprovalBlockProps {
  id: string;
  suggestion: AiSuggestion;
  goal?: string;
  status: 'pending' | 'approved' | 'rejected';
  isAgentMode?: boolean;
  autoApprove?: boolean;
  approvalMode?: ApprovalMode;
  onApprove: (command: string) => void;
  onFillIn?: (command: string) => void;
  onCancel?: () => void;
  onReExecute?: (command: string) => void;
}

export const AiApprovalBlock: React.FC<AiApprovalBlockProps> = ({
  suggestion,
  status = 'pending',
  autoApprove = false,
  approvalMode = 'manual',
  onApprove,
  onFillIn,
  onCancel,
  onReExecute,
}) => {
  const [copied, setCopied] = useState<boolean>(false);

  // 依据审批模式 (全免审批 / 安全免审批 / 手动审批) 执行自动流转
  useEffect(() => {
    if (status !== 'pending') return;

    // 1. 全免审批模式：只要不是 critical 高风险命令，自动执行
    const isFullAuto = (approvalMode === 'full' || (autoApprove && approvalMode === 'manual')) && suggestion.risk_level !== 'critical';

    // 2. 安全免审批模式：严格仅当 risk_level === 'safe' 时才自动执行；中高危必须人工确认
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

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="w-full my-2 bg-[#121927] border border-slate-700/80 rounded-lg shadow-xl overflow-hidden text-slate-100 text-xs select-text pointer-events-auto transition-all"
    >
      {/* Header bar aligned with Alibaba Cloud Workbench */}
      <div className="flex items-center justify-between px-3 py-2 bg-[#162032] border-b border-slate-700/60 select-none">
        <div className="flex items-center gap-2 min-w-0 mr-2">
          <Bot className="w-4 h-4 text-[#02adf1] flex-shrink-0" />
          <span className="font-semibold text-slate-200 flex-shrink-0">
            执行审批
            {status === 'approved'
              ? '（已授权执行）'
              : status === 'rejected'
              ? '（已取消）'
              : '（等待授权）'}
          </span>
        </div>

        {/* Status Badge */}
        <div className="flex items-center gap-2 flex-shrink-0">
          {status === 'approved' ? (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-emerald-400 bg-emerald-950/80 border border-emerald-600/50 px-2 py-0.5 rounded">
              <Check className="w-3 h-3 stroke-[3]" />
              已授权执行
            </span>
          ) : status === 'rejected' ? (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-400 bg-slate-800 border border-slate-700 px-2 py-0.5 rounded">
              <X className="w-3 h-3" />
              已取消
            </span>
          ) : (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-amber-300 bg-amber-950/80 border border-amber-600/50 px-2 py-0.5 rounded">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              {approvalMode === 'full' && suggestion.risk_level !== 'critical'
                ? '全免审批自动执行中...'
                : approvalMode === 'safe' && suggestion.risk_level === 'safe'
                ? '安全命令自动执行中...'
                : approvalMode === 'safe' && suggestion.risk_level !== 'safe'
                ? '待手动审批 (非安全命令)'
                : autoApprove && suggestion.risk_level !== 'critical'
                ? '免审批自动执行中...'
                : '待手动审批'}
            </span>
          )}

          {/* Risk Level Badge */}
          {suggestion.risk_level === 'critical' && (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-rose-400 bg-rose-950/80 border border-rose-600/50 px-2 py-0.5 rounded">
              <ShieldAlert className="w-3 h-3" />
              高风险
            </span>
          )}
          {suggestion.risk_level === 'warning' && (
            <span className="flex items-center gap-1 text-[11px] font-semibold text-amber-400 bg-amber-950/80 border border-amber-600/50 px-2 py-0.5 rounded">
              <AlertTriangle className="w-3 h-3" />
              中风险
            </span>
          )}
        </div>
      </div>

      {/* Card Content Body */}
      <div className="p-3 flex flex-col gap-2">
        {/* Code Snippet Box with Copy and Re-execute */}
        <div className="relative bg-[#090d18] border border-slate-800 rounded p-2.5 flex items-start justify-between gap-3 group">
          <div className="flex-1 font-mono text-xs text-amber-300 select-text leading-relaxed whitespace-pre-wrap break-all min-w-0">
            <code>{suggestion.command}</code>
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            {status === 'approved' && onReExecute && (
              <button
                type="button"
                onClick={handleReRun}
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer text-[11px]"
                title="重新执行此命令"
              >
                <RotateCw className="w-3 h-3" />
                <span>重新执行</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleCopy}
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer text-[11px]"
              title="复制命令"
            >
              {copied ? (
                <>
                  <Check className="w-3 h-3 text-emerald-400" />
                  <span className="text-emerald-400">已复制</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" />
                  <span>复制</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Explanation text */}
        {suggestion.explanation && (
          <div className="text-slate-400 text-xs leading-relaxed pl-0.5 select-text">
            <span className="text-slate-500 font-medium">说明：</span>
            {suggestion.explanation}
          </div>
        )}

        {/* Risk Warning Details */}
        {suggestion.risk_reason && (
          <div className="text-[11px] text-rose-300/90 flex items-center gap-1.5 bg-rose-950/30 border border-rose-800/40 rounded px-2 py-1 select-text">
            <AlertTriangle className="w-3.5 h-3.5 text-rose-400 flex-shrink-0 select-none" />
            <span>风险提示：{suggestion.risk_reason}</span>
          </div>
        )}

        {/* Interactive Action Footer - Only shown when pending */}
        {status === 'pending' && (
          <div className="flex items-center justify-between pt-1 border-t border-slate-800/80 mt-1 select-none">
            <span className="text-slate-400 text-xs">
              是否同意执行以上命令并查看输出？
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
                <span>立即执行</span>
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
                  title="填入命令行手动修改"
                >
                  <Edit3 className="w-3 h-3 text-slate-400" />
                  <span>修改</span>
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
                  title="取消执行"
                >
                  <X className="w-3 h-3" />
                  <span>拒绝</span>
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
