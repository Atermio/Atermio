import React from 'react';
import { Bot, Database, Play, ShieldAlert, Sparkles, Terminal, Zap } from 'lucide-react';
import type { CommandFixSuggestion } from '../utils/commandCorrector';
import { replDialectLabel } from '../utils/unifiedPty';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';

export interface StreamCommandPrefixBadgesProps {
  replHeader?: { dialect: string; version?: string | null };
  status?: string;
  isArchive?: boolean;
  isAsyncOutput?: boolean;
  tuiSummary?: {
    program?: string;
    durationMs?: number;
    exitCode?: number;
    lastFrame?: string;
  };
  isAgentActive: boolean;
  onAskAiAboutTuiSummary: (prompt: string) => void;
}

/** Collapse whitespace/newlines and truncate long multiline commands for compact inline display. */
function formatCompactCommandPreview(command: string, maxChars = 72): string {
  const normalized = command.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Prefix badges & TUI exit summary cards rendered above a `command_output` block
 * (REPL header pill, canvas archive pill, async detached-job badge, and TUI exit card).
 */
export const StreamCommandPrefixBadges: React.FC<StreamCommandPrefixBadgesProps> = ({
  replHeader,
  status,
  isArchive,
  isAsyncOutput,
  tuiSummary,
  isAgentActive,
  onAskAiAboutTuiSummary,
}) => {
  const { t } = useI18n();

  return (
    <>
      {replHeader && (
        <div className="mb-0.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-indigo-500/35 bg-indigo-950/40 text-[10px] text-indigo-300 font-sans select-none">
          <Database className="w-3 h-3" />
          <span className="font-medium">{replDialectLabel(replHeader.dialect)}</span>
          {replHeader.version && (
            <span className="text-indigo-400/80">{replHeader.version}</span>
          )}
          <span className="text-slate-500">·</span>
          <span>
            {status === 'running' ? t('repl_session_active') : t('repl_session_ended')}
          </span>
        </div>
      )}
      {isArchive && (
        <div className="mb-0.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-slate-700/70 bg-slate-900/60 text-[10px] text-slate-400 font-sans select-none">
          <Terminal className="w-3 h-3" />
          <span>{t('repl_canvas_archive_label')}</span>
        </div>
      )}
      {isAsyncOutput && (
        <div className="mb-0.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-amber-500/35 bg-amber-950/35 text-[10px] text-amber-300 font-sans select-none">
          <Terminal className="w-3 h-3" />
          <span>{t('async_output_label')}</span>
        </div>
      )}
      {tuiSummary && (
        <div className="my-0.5 inline-flex flex-col max-w-full rounded-md border border-slate-700/70 bg-slate-900/50 px-2.5 py-1.5 text-[11px] font-sans select-text">
          <div className="flex flex-wrap items-center gap-2 text-slate-300">
            <Terminal className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            <span className="font-medium">
              {t('tui_summary_title').replace('{program}', tuiSummary.program || '')}
            </span>
            <span className="text-slate-500">
              {t('tui_summary_meta')
                .replace('{duration}', String(Math.max(0, Math.round((tuiSummary.durationMs || 0) / 1000))))
                .replace('{code}', String(tuiSummary.exitCode ?? 0))}
            </span>
            {isAgentActive && tuiSummary.lastFrame && (
              <button
                type="button"
                onClick={() =>
                  onAskAiAboutTuiSummary(
                    `@ai ${t('tui_summary_ask_ai_prompt').replace('{program}', tuiSummary.program || '')}\n${tuiSummary.lastFrame!.slice(-3000)}`
                  )
                }
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-indigo-500/40 bg-indigo-950/50 text-indigo-300 hover:bg-indigo-900/60 hover:text-white transition-colors cursor-pointer shrink-0 whitespace-nowrap"
              >
                <Sparkles className="w-3 h-3 shrink-0" />
                <span>{t('tui_summary_ask_ai')}</span>
              </button>
            )}
          </div>
          {tuiSummary.lastFrame && (
            <details className="mt-1">
              <summary className="cursor-pointer text-slate-500 hover:text-slate-300 select-none">
                {t('tui_summary_last_frame')}
              </summary>
              <pre className="mt-1 max-h-64 overflow-auto whitespace-pre font-mono text-[11px] text-slate-300">
                {tuiSummary.lastFrame}
              </pre>
            </details>
          )}
        </div>
      )}
    </>
  );
};

export interface StreamSessionBannerCardProps {
  bannerInfo: {
    protocol: string;
    isReconnect?: boolean;
    target: string;
    hostname: string;
    osInfo?: string;
  };
}

/**
 * Compact connection-established / session-restored banner rendered inside the Block Stream,
 * featuring the Atermio brand icon and connection metadata.
 */
export const StreamSessionBannerCard: React.FC<StreamSessionBannerCardProps> = ({ bannerInfo }) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const isLight = Boolean(theme.isLight);

  return (
    <div
      className={`my-0.5 inline-flex items-center gap-3 min-w-[440px] max-w-full rounded-lg border px-3 py-2 font-mono text-xs shadow-sm select-text ${
        isLight
          ? 'border-emerald-300/80 bg-gradient-to-r from-slate-50 via-white to-emerald-50/40 text-slate-800'
          : 'border-emerald-500/35 bg-gradient-to-r from-[#0a1324] via-[#0c1528] to-[#0a1824] text-slate-200'
      }`}
    >
      {/* Software Brand Icon + Atermio Wordmark */}
      <div
        className={`flex items-center gap-2 pr-3 border-r shrink-0 select-none ${
          isLight ? 'border-slate-200' : 'border-slate-800/90'
        }`}
      >
        <div
          className={`w-9 h-9 rounded-lg flex items-center justify-center p-0.5 border shrink-0 ${
            isLight
              ? 'bg-slate-900 border-sky-400/40 shadow-xs'
              : 'bg-[#070c17] border-sky-500/30 shadow-[0_0_12px_rgba(56,189,248,0.18)]'
          }`}
        >
          <img
            src="/icon.png"
            alt="Atermio"
            className="w-7 h-7 object-contain rounded-md"
          />
        </div>
        <div className="flex flex-col leading-none">
          <span className="text-[12px] font-bold tracking-tight bg-gradient-to-r from-sky-400 via-cyan-300 to-emerald-400 bg-clip-text text-transparent">
            Atermio
          </span>
          <span
            className={`text-[9px] font-semibold tracking-widest uppercase mt-1 ${
              isLight ? 'text-slate-500' : 'text-slate-500'
            }`}
          >
            {bannerInfo.protocol}
          </span>
        </div>
      </div>

      {/* Connection Status & Target Details */}
      <div className="flex flex-col min-w-0 flex-1">
        <div className="flex items-center justify-between gap-4 leading-snug">
          <div className="flex items-center gap-2 text-emerald-400 font-semibold min-w-0">
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)] shrink-0" />
            <span className="whitespace-nowrap">
              [{bannerInfo.protocol} SESSION {bannerInfo.isReconnect ? 'RESTORED' : 'ESTABLISHED'}]
            </span>
            <span className={`font-medium truncate ${isLight ? 'text-slate-700' : 'text-slate-200'}`}>
              {bannerInfo.isReconnect ? t('session_reconnected') : t('session_ready')}
            </span>
          </div>
          <span
            className={`text-[10px] border px-1.5 py-0.2 rounded font-medium shrink-0 ${
              isLight
                ? 'text-emerald-700 bg-emerald-50 border-emerald-300'
                : 'text-emerald-300/90 bg-emerald-500/10 border-emerald-500/25'
            }`}
          >
            {t('connected')}
          </span>
        </div>
        <div
          className={`flex items-center flex-wrap gap-x-2.5 gap-y-0.5 mt-1 pt-1 border-t text-[11px] leading-snug ${
            isLight ? 'border-slate-200 text-slate-600' : 'border-slate-800/80 text-slate-300'
          }`}
        >
          <span>
            <span className="text-slate-500">Target: </span>
            <span className={`font-medium ${isLight ? 'text-sky-700' : 'text-cyan-300'}`}>
              {bannerInfo.target}
            </span>
          </span>
          <span className={isLight ? 'text-slate-300' : 'text-slate-700'}>│</span>
          <span>
            <span className="text-slate-500">Host: </span>
            <span className={`font-medium ${isLight ? 'text-slate-800' : 'text-slate-200'}`}>
              {bannerInfo.hostname}
            </span>
          </span>
          {bannerInfo.osInfo && (
            <>
              <span className={isLight ? 'text-slate-300' : 'text-slate-700'}>│</span>
              <span>
                <span className="text-slate-500">System: </span>
                <span className={isLight ? 'text-slate-700' : 'text-slate-300'}>
                  {bannerInfo.osInfo}
                </span>
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export interface StreamCommandPostFixCardsProps {
  command: string;
  output: string;
  status?: string;
  exitCode?: number;
  replMeta?: {
    rows?: number | null;
    elapsed?: string | null;
    pagerPartial?: boolean;
    continuation?: boolean;
    errorLine?: string | null;
    dialect?: string;
  };
  quickFix?: CommandFixSuggestion;
  quickFixApplied?: boolean;
  isAgentActive: boolean;
  isReplIdle: boolean;
  isExecuting: boolean;
  aiEnabled: boolean;
  isCommandNotFound: boolean;
  formatFixReason: (fix: CommandFixSuggestion) => string;
  onRunQuickFix: (fix: CommandFixSuggestion) => void;
  onFillQuickFix: (correctedCommand: string) => void;
  onAskAiPrompt: (prompt: string) => void;
}

/**
 * Post-output smart cards rendered below a completed `TerminalFlowBlock`:
 * REPL execution metadata pills, one-click typo/error QuickFix bar, and Ask-AI fallback bar.
 */
export const StreamCommandPostFixCards: React.FC<StreamCommandPostFixCardsProps> = ({
  command,
  output,
  status,
  exitCode,
  replMeta,
  quickFix,
  quickFixApplied,
  isAgentActive,
  isReplIdle,
  isExecuting,
  aiEnabled,
  isCommandNotFound,
  formatFixReason,
  onRunQuickFix,
  onFillQuickFix,
  onAskAiPrompt,
}) => {
  const { t } = useI18n();
  const isRisky = quickFix ? quickFix.riskLevel === 'warning' || quickFix.riskLevel === 'critical' : false;
  const applied = Boolean(quickFixApplied);

  return (
    <>
      {replMeta && (
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] font-sans select-none">
          {typeof replMeta.rows === 'number' && (
            <span className="px-1.5 py-0 rounded border border-slate-700/70 bg-slate-900/60 text-slate-400">
              {t('repl_rows_badge').replace('{rows}', String(replMeta.rows))}
            </span>
          )}
          {replMeta.elapsed && (
            <span className="px-1.5 py-0 rounded border border-slate-700/70 bg-slate-900/60 text-slate-400">
              {replMeta.elapsed}
            </span>
          )}
          {replMeta.pagerPartial && (
            <span
              className="px-1.5 py-0 rounded border border-amber-500/40 bg-amber-950/40 text-amber-300"
              title={t('repl_pager_partial_tip')}
            >
              {t('repl_pager_partial')}
            </span>
          )}
          {replMeta.continuation && (
            <span className="px-1.5 py-0 rounded border border-amber-500/40 bg-amber-950/40 text-amber-300">
              {t('repl_statement_incomplete')}
            </span>
          )}
          {replMeta.errorLine && isAgentActive && (
            <button
              type="button"
              disabled={!isReplIdle}
              onClick={() =>
                onAskAiPrompt(`@ai ${t('repl_ai_fix_prompt')}\n${command}\n${replMeta.errorLine}`)
              }
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-indigo-500/40 bg-indigo-950/50 text-indigo-300 hover:bg-indigo-900/60 hover:text-white disabled:opacity-50 transition-colors cursor-pointer shrink-0 whitespace-nowrap"
            >
              <Sparkles className="w-3 h-3 shrink-0" />
              <span>{t('repl_ai_fix')}</span>
            </button>
          )}
        </div>
      )}

      {quickFix && (
        <div
          className={`mt-1.5 mb-1 inline-flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-lg border text-xs ${
            quickFix.riskLevel === 'critical'
              ? 'bg-rose-950/40 border-rose-500/40'
              : quickFix.riskLevel === 'warning'
              ? 'bg-amber-950/40 border-amber-500/35'
              : 'bg-emerald-950/35 border-emerald-500/30'
          }`}
        >
          {isRisky ? (
            <ShieldAlert
              className={`w-3.5 h-3.5 flex-shrink-0 ${
                quickFix.riskLevel === 'critical' ? 'text-rose-400' : 'text-amber-400'
              }`}
            />
          ) : (
            <Zap className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" />
          )}
          <span className="text-slate-300 font-sans">
            <span
              className={`font-medium mr-1.5 ${
                quickFix.riskLevel === 'critical'
                  ? 'text-rose-300'
                  : quickFix.riskLevel === 'warning'
                  ? 'text-amber-300'
                  : 'text-emerald-300'
              }`}
            >
              {t('fix_bar_title')}:
            </span>
            {formatFixReason(quickFix)}
          </span>
          {isRisky && (
            <span
              className={`px-1.5 py-0.2 rounded text-[10px] font-sans font-medium border ${
                quickFix.riskLevel === 'critical'
                  ? 'bg-rose-500/20 border-rose-400/40 text-rose-200'
                  : 'bg-amber-500/20 border-amber-400/40 text-amber-200'
              }`}
            >
              {t('fix_high_risk_badge')}
            </span>
          )}
          <code className="px-1.5 py-0.5 rounded bg-slate-950/80 border border-slate-700/70 font-mono text-[11px] text-cyan-300">
            {quickFix.correctedCommand}
          </code>
          <button
            type="button"
            disabled={applied || isExecuting}
            onClick={() => onRunQuickFix(quickFix)}
            className={`px-2.5 py-1 rounded-md font-sans font-medium text-[11px] leading-none transition-colors inline-flex items-center gap-1 cursor-pointer shadow-xs disabled:opacity-50 disabled:cursor-not-allowed shrink-0 whitespace-nowrap ${
              quickFix.riskLevel === 'critical'
                ? 'bg-rose-600 hover:bg-rose-500 text-white'
                : quickFix.riskLevel === 'warning'
                ? 'bg-amber-600 hover:bg-amber-500 text-white'
                : 'bg-emerald-600 hover:bg-emerald-500 text-white'
            }`}
          >
            <Play className="w-3 h-3 shrink-0" />
            <span>{applied ? t('fix_applied') : t('fix_run_now')}</span>
          </button>
          <button
            type="button"
            onClick={() => onFillQuickFix(quickFix.correctedCommand)}
            className="px-2.5 py-1 rounded-md bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-700/80 font-sans text-[11px] leading-none transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          >
            {t('fix_fill_input')}
          </button>
          {aiEnabled && (
            <button
              type="button"
              onClick={() =>
                onAskAiPrompt(t('ask_ai_diagnose_command_error').replace('{cmd}', command))
              }
              className="px-2.5 py-1 rounded-md bg-gradient-to-r from-indigo-600/90 to-sky-600/90 hover:from-indigo-500 hover:to-sky-500 text-white border border-sky-400/25 font-sans font-medium text-[11px] leading-none transition-all inline-flex items-center gap-1.5 cursor-pointer shadow-xs shrink-0 whitespace-nowrap"
            >
              <Sparkles className="w-3 h-3 shrink-0 text-sky-100" />
              <span>{t('fix_ask_ai_fallback')}</span>
            </button>
          )}
          <span className="text-[10px] text-slate-400/90 font-sans ml-0.5 select-none">
            {t('fix_shortcut_tip')}
          </span>
        </div>
      )}

      {aiEnabled && !quickFix && status === 'error' && exitCode !== 130 && Boolean(command.trim()) && Boolean(output.trim()) && (
        <div className="mt-2 mb-1 inline-flex max-w-full flex-wrap sm:flex-nowrap items-center gap-2.5 pl-2.5 pr-2 py-1.5 rounded-xl bg-gradient-to-r from-[#0e172a]/95 via-[#101c33]/90 to-[#0e1b30]/95 border border-indigo-500/35 hover:border-indigo-400/50 shadow-sm shadow-black/30 text-xs font-sans transition-colors">
          <div className="w-6 h-6 rounded-lg bg-indigo-500/15 border border-indigo-400/30 flex items-center justify-center shrink-0">
            <Bot className="w-3.5 h-3.5 text-sky-400 shrink-0" />
          </div>
          <span
            className="text-slate-200/95 min-w-0 flex-1 truncate leading-snug"
            title={command}
          >
            {(isCommandNotFound ? t('cmd_unrecognized_ask_ai') : t('cmd_error_ask_ai')).replace(
              '{cmd}',
              formatCompactCommandPreview(command)
            )}
          </span>
          <button
            type="button"
            onClick={() =>
              onAskAiPrompt(t('ask_ai_diagnose_command_error').replace('{cmd}', command))
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-500 hover:from-indigo-500 hover:to-sky-400 text-white font-medium text-[11px] leading-none border border-sky-300/25 shadow-sm shadow-indigo-950/60 transition-all active:scale-[0.98] cursor-pointer shrink-0 whitespace-nowrap"
          >
            <Sparkles className="w-3.5 h-3.5 shrink-0 text-sky-100" />
            <span>{t('ask_ai_to_solve')}</span>
          </button>
        </div>
      )}
    </>
  );
};
