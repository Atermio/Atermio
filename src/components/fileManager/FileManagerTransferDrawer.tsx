import React from 'react';
import {
  AlertCircle,
  ArrowUpDown,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../../utils/i18n';
import { formatBytes, formatSpeed } from '../../utils/fileManagerHelpers';
import type { TransferTask } from '../../types/fileManager';

export interface FileManagerTransferDrawerProps {
  transfers: TransferTask[];
  onClearFinished: () => void;
  onClose: () => void;
  onPauseTask: (taskId: string) => void;
  onResumeOrRetryTask: (task: TransferTask) => void;
  onCancelTask: (task: TransferTask) => void;
  onRemoveTask: (task: TransferTask) => void;
}

export const FileManagerTransferDrawer: React.FC<FileManagerTransferDrawerProps> = ({
  transfers,
  onClearFinished,
  onClose,
  onPauseTask,
  onResumeOrRetryTask,
  onCancelTask,
  onRemoveTask,
}) => {
  const { t } = useI18n();

  return (
    <div
      data-testid="file-manager-transfer-drawer"
      className="relative w-full max-h-56 shrink-0 bg-slate-900/98 border-t border-slate-700/80 shadow-2xl backdrop-blur-md flex flex-col z-20 animate-slide-up"
    >
      <div className="px-2.5 py-2 border-b border-slate-800 flex items-center justify-between gap-2 text-xs min-w-0">
        <div className="flex items-center gap-1.5 text-slate-200 font-semibold min-w-0">
          <ArrowUpDown className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
          <span className="truncate whitespace-nowrap">{t('transfer_queue')}</span>
          <span className="text-[11px] text-slate-400 font-normal shrink-0 tabular-nums">
            ({transfers.length})
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onClearFinished}
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700/60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            title={t('clear_finished_records')}
          >
            <Trash2 className="w-3 h-3 text-slate-400 shrink-0" />
            <span className="whitespace-nowrap">{t('clear_finished_records')}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-2 font-mono text-xs">
        {transfers.length === 0 ? (
          <div className="py-6 text-center text-slate-500">{t('none')}</div>
        ) : (
          transfers.map((task) => {
            const fileName = task.remotePath.split('/').pop() || task.remotePath;
            return (
              <div
                key={task.taskId}
                className="p-2.5 rounded-lg bg-[#070b14] border border-slate-800 flex flex-col gap-1.5 min-w-0"
              >
                {/* Row 1: Direction badge + filename + non-wrapping status pill */}
                <div className="flex items-center justify-between gap-2 text-[11px] min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase whitespace-nowrap shrink-0 ${
                        task.direction === 'download'
                          ? 'bg-sky-500/20 text-sky-300'
                          : 'bg-emerald-500/20 text-emerald-300'
                      }`}
                    >
                      {task.direction}
                    </span>
                    <span
                      data-testid={`transfer-protocol-${task.protocol}`}
                      title={task.protocol === 'scp' ? t('transfer_protocol_scp_tip') : undefined}
                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase whitespace-nowrap shrink-0 ${
                        task.protocol === 'scp'
                          ? 'bg-violet-500/20 text-violet-300 border border-violet-500/35'
                          : task.protocol === 'ftp'
                          ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                          : 'bg-slate-800 text-slate-400 border border-slate-700/60'
                      }`}
                    >
                      {task.protocol}
                    </span>
                    <span
                      className="text-slate-200 truncate font-medium min-w-0 flex-1"
                      title={task.remotePath}
                    >
                      {fileName}
                    </span>
                  </div>

                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] whitespace-nowrap shrink-0 ${
                      task.status === 'completed'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : task.status === 'paused'
                        ? 'bg-amber-500/20 text-amber-300'
                        : task.status === 'error'
                        ? 'bg-rose-500/20 text-rose-300 font-semibold'
                        : task.status === 'cancelled'
                        ? 'bg-slate-700 text-slate-400'
                        : task.status === 'pending'
                        ? 'bg-amber-500/10 text-amber-400/90 border border-amber-500/30'
                        : 'bg-indigo-500/20 text-indigo-300'
                    }`}
                  >
                    {task.status === 'completed'
                      ? t('transfer_completed')
                      : task.status === 'paused'
                      ? t('transfer_paused')
                      : task.status === 'error'
                      ? t('transfer_error')
                      : task.status === 'cancelled'
                      ? t('transfer_cancelled')
                      : task.status === 'pending'
                      ? t('transfer_pending')
                      : t('transfer_transferring')}
                  </span>
                </div>

                {/* Error details banner if transfer encountered error */}
                {task.error && (
                  <div className="px-2 py-1 rounded bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px] flex items-start gap-1.5 break-all">
                    <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-rose-400" />
                    <span>{task.error}</span>
                  </div>
                )}

                {/* Row 2: Progress Bar */}
                <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      task.status === 'completed'
                        ? 'bg-emerald-500'
                        : task.status === 'paused'
                        ? 'bg-amber-500'
                        : task.status === 'error'
                        ? 'bg-rose-500'
                        : 'bg-gradient-to-r from-indigo-500 to-sky-400'
                    }`}
                    style={{ width: `${task.percentage}%` }}
                  />
                </div>

                {/* Row 3: Byte metrics (left) & live speed / percent (right) — fixed single line, zero vertical jitter */}
                <div className="h-4 flex items-center justify-between gap-2 text-[10px] text-slate-400 min-w-0">
                  <span className="whitespace-nowrap tabular-nums truncate">
                    {formatBytes(task.transferredBytes)} / {formatBytes(task.totalBytes)}
                  </span>
                  <span className="whitespace-nowrap tabular-nums shrink-0 flex items-center gap-1">
                    {task.status === 'transferring' && task.speedBps > 0 && (
                      <span className="text-sky-300">{formatSpeed(task.speedBps)}</span>
                    )}
                    {task.status === 'transferring' && task.speedBps > 0 && (
                      <span className="text-slate-600">·</span>
                    )}
                    <span className="text-slate-500">{Math.round(task.percentage)}%</span>
                  </span>
                </div>

                {/* Row 4: Truncated local path (left) & fixed-height action controls (right) — never wraps */}
                <div className="h-6 flex items-center justify-between gap-2 min-w-0">
                  <div
                    className="text-[10px] text-slate-500 truncate min-w-0 flex-1"
                    title={task.localPath || task.remotePath}
                  >
                    {task.localPath || task.remotePath}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {task.status === 'transferring' && (
                      <button
                        type="button"
                        onClick={() => onPauseTask(task.taskId)}
                        className="p-1 rounded hover:bg-slate-800 text-slate-300 hover:text-amber-300 transition-colors cursor-pointer"
                        title={t('pause_transfer')}
                      >
                        <Pause className="w-3 h-3" />
                      </button>
                    )}
                    {(task.status === 'paused' || task.status === 'error') && (
                      <button
                        type="button"
                        onClick={() => onResumeOrRetryTask(task)}
                        className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] transition-colors cursor-pointer whitespace-nowrap ${
                          task.status === 'paused'
                            ? 'bg-emerald-600/25 hover:bg-emerald-600/45 text-emerald-300'
                            : 'bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-300'
                        }`}
                        title={task.status === 'paused' ? t('resume_transfer') : t('retry')}
                      >
                        {task.status === 'paused' ? (
                          <Play className="w-3 h-3 shrink-0" />
                        ) : (
                          <RotateCcw className="w-3 h-3 shrink-0" />
                        )}
                        <span>{task.status === 'paused' ? t('resume_transfer_btn') : t('retry')}</span>
                      </button>
                    )}
                    {task.status === 'transferring' || task.status === 'pending' || task.status === 'paused' ? (
                      <button
                        type="button"
                        onClick={() => onCancelTask(task)}
                        className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
                        title={t('cancel_transfer_and_cleanup_tip')}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onRemoveTask(task)}
                        className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
                        title={
                          task.status === 'error'
                            ? t('remove_record_cleanup_tip')
                            : t('remove_record_only_tip')
                        }
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
