import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Undo2,
  XCircle,
} from 'lucide-react';
import {
  splitSqlStatements,
  type SqlEditTargetInfo,
  type SqlMutationPlan,
  type SqlUpdateWarning,
} from '../utils/structuredOutput';
import { exportTextFileWithDialog } from '../utils/exportTextFile';
import { useI18n, type I18nKey } from '../utils/i18n';
import { reportNonFatalError } from '../utils/errorHandling';

export interface SqlExecutionFeedback {
  status: 'success' | 'error';
  kind?: 'mutate' | 'rollback';
  executedCount: number;
  refreshedInPlace?: boolean;
  rolledBack?: boolean;
  error?: string;
  rollbackStatements?: string[];
  rollbackSqlText?: string;
}

interface SqlTableEditFooterProps {
  isLight: boolean;
  target: SqlEditTargetInfo;
  plan: SqlMutationPlan;
  includeLimitOne: boolean;
  onToggleLimitOne: (next: boolean) => void;
  wrapTransaction: boolean;
  onToggleWrapTransaction: (next: boolean) => void;
  autoRefreshInPlace: boolean;
  onToggleAutoRefreshInPlace: (next: boolean) => void;
  canExecuteInRepl: boolean;
  canRefreshInPlace: boolean;
  isExecutingSql: boolean;
  execFeedback: SqlExecutionFeedback | null;
  originalQuery?: string;
  onExecutePlan: (
    statements: string[],
    wrapTransaction: boolean,
    rollbackStatements: string[],
    rollbackSqlText: string
  ) => Promise<void>;
  onExecuteRollback?: (rollbackStatements: string[]) => Promise<void>;
  onRefreshQuery?: () => Promise<void>;
  onFillCommand?: (cmd: string) => void;
  onDiscardAll: () => void;
}

const WARNING_KEY_MAP: Record<SqlUpdateWarning, I18nKey> = {
  non_unique_key: 'sql_edit_warn_non_unique_key',
  null_in_key: 'sql_edit_warn_null_in_key',
  ambiguous_empty_key: 'sql_edit_warn_ambiguous_empty_key',
  partial_delete_backup: 'sql_edit_warn_partial_delete_backup',
};

/**
 * Sticky bottom SQL review, safety-backup, transaction & confirmation bar for `sql_table` editing.
 * Displays reviewable `UPDATE`/`DELETE`/`INSERT` statements, automatic pre-execution rollback SQL
 * snapshots, transaction controls, automatic in-place refresh, and 1-click post-execution rollback.
 */
export const SqlTableEditFooter: React.FC<SqlTableEditFooterProps> = ({
  isLight,
  target,
  plan,
  includeLimitOne,
  onToggleLimitOne,
  wrapTransaction,
  onToggleWrapTransaction,
  autoRefreshInPlace,
  onToggleAutoRefreshInPlace,
  canExecuteInRepl,
  canRefreshInPlace,
  isExecutingSql,
  execFeedback,
  originalQuery,
  onExecutePlan,
  onExecuteRollback,
  onRefreshQuery,
  onFillCommand,
  onDiscardAll,
}) => {
  const { t } = useI18n();
  const [customSql, setCustomSql] = useState<string | null>(null);
  const [sqlExpanded, setSqlExpanded] = useState(true);
  const [copiedSql, setCopiedSql] = useState(false);
  const [copiedRollback, setCopiedRollback] = useState(false);
  const [confirmRollbackArmed, setConfirmRollbackArmed] = useState(false);

  // Reset custom SQL override whenever the generated plan changes
  const [lastGeneratedSql, setLastGeneratedSql] = useState(plan.sqlText);
  if (plan.sqlText !== lastGeneratedSql) {
    setLastGeneratedSql(plan.sqlText);
    if (customSql !== null) {
      setCustomSql(null);
    }
  }

  // Disarm rollback confirmation when feedback changes
  const [lastFeedbackRef, setLastFeedbackRef] = useState(execFeedback);
  if (execFeedback !== lastFeedbackRef) {
    setLastFeedbackRef(execFeedback);
    if (confirmRollbackArmed) setConfirmRollbackArmed(false);
  }

  const effectiveSql = customSql !== null ? customSql : plan.sqlText;
  const effectiveStatements = useMemo(
    () => (effectiveSql.trim() ? splitSqlStatements(effectiveSql) : []),
    [effectiveSql]
  );

  const hasChanges = plan.totalChangeCount > 0;
  const isBlocked = Boolean(plan.blockedReason && customSql === null);
  const canSubmit =
    canExecuteInRepl &&
    !isExecutingSql &&
    !isBlocked &&
    effectiveStatements.length > 0;

  const summarySegments = useMemo(() => {
    const parts: string[] = [];
    if (plan.updatedRowCount > 0) {
      parts.push(
        t('sql_edit_summary_updates')
          .replace('{rows}', String(plan.updatedRowCount))
          .replace('{cells}', String(plan.updatedCellCount))
      );
    }
    if (plan.deletedRowCount > 0) {
      parts.push(
        t('sql_edit_summary_deletes').replace('{rows}', String(plan.deletedRowCount))
      );
    }
    if (plan.insertedRowCount > 0) {
      parts.push(
        t('sql_edit_summary_inserts').replace('{rows}', String(plan.insertedRowCount))
      );
    }
    return parts.join(' · ');
  }, [plan.updatedRowCount, plan.updatedCellCount, plan.deletedRowCount, plan.insertedRowCount, t]);

  const handleCopyText = async (
    e: React.MouseEvent,
    text: string,
    setFlag: React.Dispatch<React.SetStateAction<boolean>>
  ) => {
    e.stopPropagation();
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      setFlag(true);
      setTimeout(() => setFlag(false), 1500);
    } catch (nonFatalErr) {
      reportNonFatalError('SqlTableEditFooter', nonFatalErr);
    }
  };

  const handleExportRollbackBackup = async (e: React.MouseEvent, rollbackSql: string) => {
    e.stopPropagation();
    if (!rollbackSql.trim()) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const tableBase = (target.tableDisplay || 'table').replace(/[^a-zA-Z0-9_.-]/g, '_');
    try {
      await exportTextFileWithDialog({
        content: `${rollbackSql}\n`,
        defaultName: `rollback_${tableBase}_${stamp}.sql`,
        extension: 'sql',
        title: t('sql_edit_export_backup_title'),
        filter: 'SQL',
        mimeType: 'application/sql;charset=utf-8',
      });
    } catch (nonFatalErr) {
      reportNonFatalError('SqlTableEditFooter', nonFatalErr);
    }
  };

  if (!hasChanges && !execFeedback) {
    return null;
  }

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className={`border-t px-3 py-2 text-[11px] font-sans space-y-2 ${
        isLight
          ? 'bg-slate-50/95 border-slate-200 text-slate-800'
          : 'bg-[#0c1220] border-slate-800/90 text-slate-200'
      }`}
    >
      {/* Post-execution feedback banner (with in-place refresh & 1-click Rollback) */}
      {execFeedback && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] ${
            execFeedback.status === 'success'
              ? isLight
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300'
              : isLight
              ? 'bg-rose-50 border-rose-200 text-rose-800'
              : 'bg-rose-500/10 border-rose-500/35 text-rose-300'
          }`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {execFeedback.status === 'success' ? (
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <XCircle className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="truncate">
              {execFeedback.status === 'success'
                ? execFeedback.kind === 'rollback'
                  ? execFeedback.refreshedInPlace
                    ? t('sql_edit_rollback_success_refreshed').replace(
                        '{count}',
                        String(execFeedback.executedCount)
                      )
                    : t('sql_edit_rollback_success').replace(
                        '{count}',
                        String(execFeedback.executedCount)
                      )
                  : execFeedback.refreshedInPlace
                  ? t('sql_edit_exec_success_refreshed').replace(
                      '{count}',
                      String(execFeedback.executedCount)
                    )
                  : t('sql_edit_exec_success').replace(
                      '{count}',
                      String(execFeedback.executedCount)
                    )
                : execFeedback.rolledBack
                ? t('sql_edit_exec_failed_rolled_back').replace(
                    '{error}',
                    execFeedback.error || t('sql_edit_exec_unknown_error')
                  )
                : t('sql_edit_exec_failed').replace(
                    '{error}',
                    execFeedback.error || t('sql_edit_exec_unknown_error')
                  )}
            </span>
          </div>

          {execFeedback.status === 'success' && (
            <div className="flex flex-wrap items-center gap-1.5">
              {execFeedback.rollbackSqlText && (
                <>
                  <button
                    type="button"
                    onClick={(e) =>
                      void handleCopyText(e, execFeedback.rollbackSqlText || '', setCopiedRollback)
                    }
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] transition-colors cursor-pointer ${
                      isLight
                        ? 'bg-white border-emerald-300 text-emerald-700 hover:bg-emerald-100'
                        : 'bg-slate-900/70 border-emerald-500/35 text-emerald-200 hover:bg-emerald-500/20'
                    }`}
                  >
                    {copiedRollback ? (
                      <Check className="w-3 h-3" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>
                      {copiedRollback ? t('copied') : t('sql_edit_copy_rollback_btn')}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={(e) =>
                      void handleExportRollbackBackup(e, execFeedback.rollbackSqlText || '')
                    }
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] transition-colors cursor-pointer ${
                      isLight
                        ? 'bg-white border-emerald-300 text-emerald-700 hover:bg-emerald-100'
                        : 'bg-slate-900/70 border-emerald-500/35 text-emerald-200 hover:bg-emerald-500/20'
                    }`}
                  >
                    <Download className="w-3 h-3" />
                    <span>{t('sql_edit_export_backup_btn')}</span>
                  </button>
                </>
              )}

              {execFeedback.kind !== 'rollback' &&
                execFeedback.rollbackStatements &&
                execFeedback.rollbackStatements.length > 0 &&
                canExecuteInRepl &&
                onExecuteRollback && (
                  <button
                    type="button"
                    disabled={isExecutingSql}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!confirmRollbackArmed) {
                        setConfirmRollbackArmed(true);
                        return;
                      }
                      setConfirmRollbackArmed(false);
                      void onExecuteRollback(execFeedback.rollbackStatements || []);
                    }}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                      confirmRollbackArmed
                        ? 'bg-amber-500/25 border-amber-400 text-amber-200'
                        : isLight
                        ? 'bg-white border-amber-300 text-amber-800 hover:bg-amber-50'
                        : 'bg-amber-500/15 border-amber-500/40 text-amber-300 hover:bg-amber-500/25'
                    }`}
                  >
                    <Undo2 className="w-3 h-3" />
                    <span>
                      {confirmRollbackArmed
                        ? t('sql_edit_rollback_confirm_btn')
                        : t('sql_edit_rollback_now_btn')}
                    </span>
                  </button>
                )}

              {canExecuteInRepl && originalQuery && onRefreshQuery && (
                <button
                  type="button"
                  disabled={isExecutingSql}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onRefreshQuery();
                  }}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                    isLight
                      ? 'bg-white border-emerald-300 text-emerald-700 hover:bg-emerald-100'
                      : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/25'
                  }`}
                >
                  <RefreshCw className={`w-3 h-3 ${isExecutingSql ? 'animate-spin' : ''}`} />
                  <span>{t('sql_edit_refresh_query_btn')}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {hasChanges && (
        <>
          {/* Summary & safety options row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`font-semibold ${
                  plan.hasHighRiskDelete ? 'text-rose-400' : 'text-indigo-400'
                }`}
              >
                {summarySegments}
              </span>

              {plan.hasHighRiskDelete && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-rose-500/45 bg-rose-500/15 text-rose-300 text-[10px] font-medium">
                  <AlertTriangle className="w-2.5 h-2.5" />
                  <span>{t('sql_edit_high_risk_delete_badge')}</span>
                </span>
              )}

              {target.dialect === 'mysql' &&
                (plan.updatedRowCount > 0 || plan.deletedRowCount > 0) && (
                  <label className="inline-flex items-center gap-1 text-[10px] text-slate-400 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={includeLimitOne}
                      onChange={(e) => onToggleLimitOne(e.target.checked)}
                      className="rounded border-slate-600 accent-indigo-500 cursor-pointer"
                    />
                    <span>{t('sql_edit_limit_one_label')}</span>
                  </label>
                )}

              {plan.supportsTransaction && (
                <label className="inline-flex items-center gap-1 text-[10px] text-slate-400 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={wrapTransaction}
                    onChange={(e) => onToggleWrapTransaction(e.target.checked)}
                    className="rounded border-slate-600 accent-indigo-500 cursor-pointer"
                  />
                  <span>{t('sql_edit_tx_wrap_label')}</span>
                </label>
              )}

              {canRefreshInPlace && (
                <label className="inline-flex items-center gap-1 text-[10px] text-slate-400 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={autoRefreshInPlace}
                    onChange={(e) => onToggleAutoRefreshInPlace(e.target.checked)}
                    className="rounded border-slate-600 accent-indigo-500 cursor-pointer"
                  />
                  <span>{t('sql_edit_auto_refresh_label')}</span>
                </label>
              )}

              {customSql !== null && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setCustomSql(null);
                  }}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-indigo-500/35 bg-indigo-500/10 text-indigo-300 hover:bg-indigo-500/20 text-[10px] cursor-pointer"
                >
                  <RotateCcw className="w-2.5 h-2.5" />
                  <span>{t('sql_edit_reset_sql_btn')}</span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {plan.rollbackStatements.length > 0 && (
                <button
                  type="button"
                  onClick={(e) => void handleExportRollbackBackup(e, plan.rollbackSqlText)}
                  title={t('sql_edit_backup_ready_tip')}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer ${
                    isLight
                      ? 'border-teal-300 bg-teal-50 hover:bg-teal-100 text-teal-800'
                      : 'border-teal-500/35 bg-teal-500/10 hover:bg-teal-500/20 text-teal-300'
                  }`}
                >
                  <ShieldCheck className="w-3 h-3 shrink-0" />
                  <span>{t('sql_edit_backup_ready_btn')}</span>
                </button>
              )}

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSqlExpanded((prev) => !prev);
                }}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer ${
                  isLight
                    ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-600'
                    : 'border-slate-700/80 bg-slate-900 hover:bg-slate-800 text-slate-300'
                }`}
              >
                {sqlExpanded ? (
                  <ChevronDown className="w-3 h-3" />
                ) : (
                  <ChevronUp className="w-3 h-3" />
                )}
                <span>{t('sql_edit_preview_toggle')}</span>
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setCustomSql(null);
                  onDiscardAll();
                }}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer ${
                  isLight
                    ? 'border-slate-300 bg-white hover:bg-rose-50 text-slate-600 hover:text-rose-700'
                    : 'border-slate-700/80 bg-slate-900 hover:bg-rose-500/15 text-slate-400 hover:text-rose-300'
                }`}
              >
                <RotateCcw className="w-3 h-3" />
                <span>{t('sql_edit_discard_all')}</span>
              </button>
            </div>
          </div>

          {/* Blocking errors */}
          {plan.blockedReason === 'no_key_columns' && (
            <div
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] ${
                isLight
                  ? 'bg-rose-50 border-rose-200 text-rose-800'
                  : 'bg-rose-500/10 border-rose-500/35 text-rose-300'
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{t('sql_edit_no_key_warning')}</span>
            </div>
          )}

          {plan.blockedReason === 'missing_required_columns' && (
            <div
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] ${
                isLight
                  ? 'bg-rose-50 border-rose-200 text-rose-800'
                  : 'bg-rose-500/10 border-rose-500/35 text-rose-300'
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>
                {t('sql_edit_missing_required_warning').replace(
                  '{cols}',
                  (plan.missingRequiredColumns || []).join(', ')
                )}
              </span>
            </div>
          )}

          {plan.blockedReason === 'empty_insert_row' && (
            <div
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] ${
                isLight
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-amber-500/10 border-amber-500/35 text-amber-300'
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{t('sql_edit_empty_insert_warning')}</span>
            </div>
          )}

          {/* Safety warnings */}
          {plan.warnings.length > 0 && (
            <div
              className={`flex flex-col gap-1 px-2.5 py-1.5 rounded-lg border text-[10px] ${
                isLight
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-amber-500/10 border-amber-500/35 text-amber-300'
              }`}
            >
              {plan.warnings.map((w) => (
                <div key={w} className="flex items-center gap-1.5">
                  <AlertTriangle className="w-3 h-3 shrink-0" />
                  <span>{t(WARNING_KEY_MAP[w])}</span>
                </div>
              ))}
            </div>
          )}

          {/* Reviewable & tweakable SQL preview */}
          {sqlExpanded && !isBlocked && (
            <div className="space-y-1">
              <textarea
                value={effectiveSql}
                onChange={(e) => setCustomSql(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                rows={Math.min(7, Math.max(2, effectiveSql.split('\n').length))}
                spellCheck={false}
                aria-label={t('sql_edit_preview_aria')}
                className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-[11px] leading-relaxed outline-none resize-y transition-colors ${
                  isLight
                    ? 'bg-white border-slate-300 text-slate-900 focus:border-indigo-500'
                    : 'bg-slate-950/90 border-slate-800 text-cyan-200 focus:border-indigo-500/70'
                }`}
              />
            </div>
          )}

          {/* Action bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <span className="text-[10px] text-slate-400">
              {canExecuteInRepl
                ? t('sql_edit_confirm_hint')
                : t('sql_edit_repl_inactive_hint')}
            </span>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={!effectiveSql.trim()}
                onClick={(e) => void handleCopyText(e, effectiveSql, setCopiedSql)}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] transition-colors cursor-pointer disabled:opacity-40 ${
                  isLight
                    ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-700'
                    : 'border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-200'
                }`}
              >
                {copiedSql ? (
                  <Check className="w-3 h-3 text-emerald-400" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                <span>{copiedSql ? t('copied') : t('sql_edit_copy_sql_btn')}</span>
              </button>

              {onFillCommand && (
                <button
                  type="button"
                  disabled={!effectiveSql.trim()}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (effectiveSql.trim()) {
                      onFillCommand(effectiveSql.trim());
                    }
                  }}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] transition-colors cursor-pointer disabled:opacity-40 ${
                    isLight
                      ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-700'
                      : 'border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-200'
                  }`}
                >
                  <Terminal className="w-3 h-3" />
                  <span>{t('sql_edit_fill_input_btn')}</span>
                </button>
              )}

              <button
                type="button"
                disabled={!canSubmit}
                title={
                  canExecuteInRepl
                    ? t('sql_edit_execute_tip')
                    : t('sql_edit_repl_inactive_hint')
                }
                onClick={(e) => {
                  e.stopPropagation();
                  if (canSubmit) {
                    const useTx = customSql === null ? wrapTransaction : false;
                    void onExecutePlan(
                      effectiveStatements,
                      useTx,
                      customSql === null ? plan.rollbackStatements : [],
                      customSql === null ? plan.rollbackSqlText : ''
                    );
                  }
                }}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium text-white transition-all shadow-sm cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  plan.hasHighRiskDelete
                    ? 'bg-gradient-to-r from-rose-600 to-amber-600 hover:from-rose-500 hover:to-amber-500'
                    : 'bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400'
                }`}
              >
                {isExecutingSql ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Play className="w-3 h-3" />
                )}
                <span>
                  {isExecutingSql
                    ? t('sql_edit_executing_btn')
                    : plan.hasHighRiskDelete
                    ? t('sql_edit_execute_delete_btn')
                    : t('sql_edit_execute_btn')}
                </span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
