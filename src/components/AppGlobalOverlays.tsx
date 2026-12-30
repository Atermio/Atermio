import React from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Columns,
  Copy,
  Edit2,
  FileText,
  Maximize,
  Minimize,
  Rows,
  Server,
  ShieldCheck,
  Terminal as TermIcon,
  X,
} from 'lucide-react';
import type { McpInboundApprovalRequest, SavedSession, Session } from '../types';
import { ignoreNonFatal } from '../utils/errorHandling';
import { useI18n } from '../utils/i18n';
import { Z_LAYER } from '../utils/zIndex';

export interface McpBackgroundToastItem {
  id: string;
  sessionId: string;
  sessionName: string;
  clientHint: string;
  command: string;
  exitCode: number;
  durationMs: number;
  outputPreview: string;
  savedTarget: SavedSession;
}

export interface TabContextMenuState {
  x: number;
  y: number;
  session: Session;
}

export interface AppGlobalOverlaysProps {
  tabContextMenu: TabContextMenuState | null;
  activeSessions: Session[];
  fullscreenTabSessionId?: string | null;
  tabWidthMode: 'auto' | 'compact' | 'standard' | 'wide';
  isLightTheme: boolean;
  borderColor: string;
  mcpInboundApprovals: McpInboundApprovalRequest[];
  mcpBackgroundToasts: McpBackgroundToastItem[];
  getSessionDisplayName: (name: string, type: Session['type']) => string;
  onCloseTabMenu: () => void;
  onStartRenameTab: (session: Session) => void;
  onDuplicateTab: (session: Session) => void;
  onOpenTabInRightSplit: (sessionId: string) => void;
  onOpenTabInDownSplit: (sessionId: string) => void;
  onToggleTabFullscreen?: (sessionId: string) => void;
  onViewSessionLogs: (session: Session) => void;
  onChangeTabWidthMode: (mode: 'auto' | 'compact' | 'standard' | 'wide') => void;
  onCloseActiveSession: (sessionId: string) => void;
  onCloseOtherSessions: (sessionId: string) => void;
  onCloseTabsToRight: (sessionId: string) => void;
  onOpenSavedSession: (saved: SavedSession) => void;
  onDismissBackgroundToast: (toastId: string) => void;
  onRemoveInboundApproval: (requestId: string) => void;
}

/**
 * Renders top-level workspace overlays outside `App.tsx`:
 *   - Tab right-click context menu (rename, clone, split, logs, width presets, close)
 *   - Global floating Inbound MCP approval gates & background execution transparency toasts
 */
export const AppGlobalOverlays: React.FC<AppGlobalOverlaysProps> = ({
  tabContextMenu,
  activeSessions,
  fullscreenTabSessionId,
  tabWidthMode,
  isLightTheme,
  borderColor,
  mcpInboundApprovals,
  mcpBackgroundToasts,
  getSessionDisplayName,
  onCloseTabMenu,
  onStartRenameTab,
  onDuplicateTab,
  onOpenTabInRightSplit,
  onOpenTabInDownSplit,
  onToggleTabFullscreen,
  onViewSessionLogs,
  onChangeTabWidthMode,
  onCloseActiveSession,
  onCloseOtherSessions,
  onCloseTabsToRight,
  onOpenSavedSession,
  onDismissBackgroundToast,
  onRemoveInboundApproval,
}) => {
  const { t } = useI18n();

  return (
    <>
      {tabContextMenu && (
        <div
          className={`fixed inset-0 ${Z_LAYER.MODAL}`}
          onClick={onCloseTabMenu}
          onContextMenu={(e) => {
            e.preventDefault();
            onCloseTabMenu();
          }}
        >
          <div
            className={`absolute rounded-xl shadow-2xl py-1.5 ${Z_LAYER.POPOVER} text-xs border backdrop-blur-md w-56 animate-in fade-in-50 zoom-in-95`}
            style={{
              left: Math.min(tabContextMenu.x, window.innerWidth - 240),
              top: Math.min(tabContextMenu.y, window.innerHeight - 340),
              backgroundColor: isLightTheme ? '#ffffff' : '#0f1523',
              borderColor,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 border-b border-slate-700/50 mb-1 flex items-center justify-between">
              <span className="font-semibold text-slate-300 truncate max-w-[170px]">
                {getSessionDisplayName(tabContextMenu.session.name, tabContextMenu.session.type)}
              </span>
              <span className="text-[10px] text-slate-500 uppercase">
                {tabContextMenu.session.type}
              </span>
            </div>

            <button
              type="button"
              onClick={() => {
                onStartRenameTab(tabContextMenu.session);
                onCloseTabMenu();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Edit2 className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('tab_menu_rename')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onDuplicateTab(tabContextMenu.session);
                onCloseTabMenu();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5 text-emerald-400" />
              <span>{t('tab_menu_duplicate')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onOpenTabInRightSplit(tabContextMenu.session.id);
                onCloseTabMenu();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Columns className="w-3.5 h-3.5 text-cyan-400" />
              <span>{t('tab_menu_split_right')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onOpenTabInDownSplit(tabContextMenu.session.id);
                onCloseTabMenu();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Rows className="w-3.5 h-3.5 text-cyan-400" />
              <span>{t('tab_menu_split_down')}</span>
            </button>

            {onToggleTabFullscreen && (
              <button
                type="button"
                onClick={() => {
                  onToggleTabFullscreen(tabContextMenu.session.id);
                  onCloseTabMenu();
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
              >
                {fullscreenTabSessionId === tabContextMenu.session.id ? (
                  <>
                    <Minimize className="w-3.5 h-3.5 text-sky-400" />
                    <span>{t('tab_exit_fullscreen')}</span>
                  </>
                ) : (
                  <>
                    <Maximize className="w-3.5 h-3.5 text-sky-400" />
                    <span>{t('tab_fullscreen')}</span>
                  </>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                onViewSessionLogs(tabContextMenu.session);
                onCloseTabMenu();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <FileText className="w-3.5 h-3.5 text-amber-400" />
              <span>{t('tab_menu_logs')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const info =
                  tabContextMenu.session.type === 'local'
                    ? 'Local Terminal'
                    : `${tabContextMenu.session.user || 'root'}@${tabContextMenu.session.host || '127.0.0.1'}:${tabContextMenu.session.port || 22}`;
                navigator.clipboard.writeText(info).catch(ignoreNonFatal('AppGlobalOverlays'));
                onCloseTabMenu();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
            >
              <Server className="w-3.5 h-3.5 text-sky-400" />
              <span>{t('tab_menu_copy_info')}</span>
            </button>

            <div className="h-px bg-slate-700/60 my-1" />

            <div className="px-3 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
              {t('tab_menu_width_adjust')}
            </div>
            <div className="grid grid-cols-2 gap-1 px-2.5 py-1">
              {[
                { mode: 'auto' as const, label: t('tab_width_auto') },
                { mode: 'compact' as const, label: t('tab_width_compact') },
                { mode: 'standard' as const, label: t('tab_width_standard') },
                { mode: 'wide' as const, label: t('tab_width_wide') },
              ].map((w) => (
                <button
                  key={w.mode}
                  type="button"
                  onClick={() => {
                    onChangeTabWidthMode(w.mode);
                    onCloseTabMenu();
                  }}
                  className={`px-2 py-1 rounded text-[10px] text-center border transition-colors cursor-pointer ${
                    tabWidthMode === w.mode
                      ? 'bg-indigo-600/30 border-indigo-500 text-indigo-300 font-semibold'
                      : 'border-slate-800 hover:bg-slate-800 text-slate-400'
                  }`}
                >
                  {w.label.split(' ')[0]}
                </button>
              ))}
            </div>

            <div className="h-px bg-slate-700/60 my-1" />

            <button
              type="button"
              onClick={() => {
                onCloseActiveSession(tabContextMenu.session.id);
                onCloseTabMenu();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-rose-300 hover:bg-rose-950/40 hover:text-rose-200 transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5 text-rose-400" />
              <span>{t('tab_menu_close')}</span>
            </button>

            {activeSessions.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  onCloseOtherSessions(tabContextMenu.session.id);
                  onCloseTabMenu();
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5 text-slate-400" />
                <span>{t('tab_menu_close_others')}</span>
              </button>
            )}

            {activeSessions.findIndex((s) => s.id === tabContextMenu.session.id) <
              activeSessions.length - 1 && (
              <button
                type="button"
                onClick={() => {
                  onCloseTabsToRight(tabContextMenu.session.id);
                  onCloseTabMenu();
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2.5 text-left text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5 text-slate-400" />
                <span>{t('tab_menu_close_right')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {(mcpInboundApprovals.length > 0 || mcpBackgroundToasts.length > 0) && (
        <div
          data-rdp-obscure="true"
          className={`fixed bottom-4 right-4 ${Z_LAYER.TOAST} flex flex-col gap-2.5 w-[420px] max-w-[92vw]`}
        >
          {mcpBackgroundToasts.map((toast) => (
            <div
              key={toast.id}
              className="rounded-xl bg-[#0c1220]/95 border border-indigo-500/45 shadow-2xl backdrop-blur-md p-3 space-y-2 animate-in fade-in slide-in-from-bottom-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <TermIcon className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                  <span className="text-xs font-semibold text-indigo-200 truncate">
                    {t('mcp_bg_exec_title')}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded font-mono border ${
                      toast.exitCode === 0
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                        : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                    }`}
                  >
                    {t('mcp_bg_exec_exit')} {toast.exitCode} · {toast.durationMs}ms
                  </span>
                  <button
                    type="button"
                    onClick={() => onDismissBackgroundToast(toast.id)}
                    className="p-0.5 rounded text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                    aria-label={t('close')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-400 gap-2">
                <span className="truncate">
                  {t('mcp_inbound_approval_target')}:{' '}
                  <span className="text-cyan-300 font-mono">{toast.sessionName}</span>
                </span>
                <span className="truncate max-w-[160px]" title={toast.clientHint}>
                  {t('mcp_inbound_approval_source')}: {toast.clientHint}
                </span>
              </div>
              <pre className="text-[11px] font-mono text-emerald-300 bg-[#070b14] border border-slate-800 rounded-lg px-2.5 py-1.5 overflow-x-auto whitespace-pre-wrap max-h-20">
                $ {toast.command}
              </pre>
              {toast.outputPreview && (
                <pre className="text-[10.5px] font-mono text-slate-300/90 bg-slate-950/70 border border-slate-800/80 rounded-lg px-2.5 py-1.5 overflow-hidden whitespace-pre-wrap max-h-16 leading-relaxed">
                  {toast.outputPreview}
                </pre>
              )}
              <div className="flex items-center justify-end">
                <button
                  type="button"
                  onClick={() => {
                    onOpenSavedSession(toast.savedTarget);
                    onDismissBackgroundToast(toast.id);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-indigo-600/90 hover:bg-indigo-500 text-[11px] text-white font-medium cursor-pointer transition-colors"
                >
                  {t('mcp_bg_exec_open_tab')}
                </button>
              </div>
            </div>
          ))}
          {mcpInboundApprovals.map((req) => (
            <div
              key={req.request_id}
              className="rounded-xl bg-[#0c1220]/95 border border-amber-500/60 shadow-2xl backdrop-blur-md p-3.5 space-y-2.5 animate-in fade-in slide-in-from-bottom-2"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <ShieldCheck className="w-4 h-4 text-amber-400 shrink-0" />
                  <span className="text-xs font-semibold text-amber-200 truncate">
                    {t('mcp_inbound_approval_title')}
                  </span>
                </div>
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded font-mono uppercase shrink-0 border ${
                    req.risk_level === 'critical'
                      ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                      : req.risk_level === 'warning'
                      ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                      : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  }`}
                >
                  {req.risk_level}
                </span>
              </div>

              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  {t('mcp_inbound_approval_target')}:{' '}
                  <span className="text-cyan-300 font-mono">{req.session_name}</span>
                </span>
                <span className="truncate max-w-[160px]" title={req.client_hint}>
                  {t('mcp_inbound_approval_source')}: {req.client_hint}
                </span>
              </div>

              {req.explanation && (
                <p className="text-[11px] text-slate-300 leading-relaxed">{req.explanation}</p>
              )}

              {req.risk_reason && (
                <p className="text-[11px] text-rose-300 bg-rose-950/40 border border-rose-500/30 rounded px-2 py-1">
                  {req.risk_reason}
                </p>
              )}

              <pre className="text-[11px] font-mono text-emerald-300 bg-[#070b14] border border-slate-800 rounded-lg px-2.5 py-2 overflow-x-auto whitespace-pre-wrap max-h-36">
                {req.command}
              </pre>

              <div className="flex items-center justify-end gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => {
                    invoke('resolve_mcp_inbound_approval', {
                      requestId: req.request_id,
                      approved: false,
                    }).catch(ignoreNonFatal('AppGlobalOverlays'));
                    onRemoveInboundApproval(req.request_id);
                  }}
                  className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-rose-950/60 border border-slate-700 hover:border-rose-500/50 text-xs text-slate-300 hover:text-rose-200 cursor-pointer transition-colors"
                >
                  {t('mcp_inbound_reject_btn')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    invoke('resolve_mcp_inbound_approval', {
                      requestId: req.request_id,
                      approved: true,
                    }).catch(ignoreNonFatal('AppGlobalOverlays'));
                    onRemoveInboundApproval(req.request_id);
                  }}
                  className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs text-white font-medium cursor-pointer transition-colors shadow-sm"
                >
                  {t('mcp_inbound_approve_btn')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
};
