import React from 'react';
import { AlertTriangle, Lock, RefreshCw, Sparkles, Terminal, Unlock, Zap } from 'lucide-react';
import type { AiAttachment } from '../types';
import { AttachmentChip } from './AttachmentChip';
import { useI18n } from '../utils/i18n';

export interface InlineTypoHint {
  typoToken: string;
  suggestedToken: string;
  correctedInput: string;
}

export interface StreamPromptHelperBannersProps {
  isLightTheme?: boolean;
  inlineTypoHint: InlineTypoHint | null;
  onApplyTypoFix: (correctedInput: string) => void;
  showShellOffer: boolean;
  onAcceptShellOffer: () => void;
  isUnifiedStdinPassthrough: boolean;
  isUnifiedSecretInput: boolean;
  onTogglePasswordMask: () => void;
  onSendStdinEof: () => void;
  onEnterNativeCanvas: () => void;
  showIntentRoutePill: boolean;
  liveWillUseAi: boolean;
  intentRouteOverride: 'auto' | 'force_cli' | 'force_ai';
  onCycleIntentRoute: () => void;
}

/**
 * Inline command-line helper controls rendered on the right edge of the live input bar:
 * 1-tap typo correction, one-click smart block activation after telnet/bastion login,
 * compact running-command stdin controls (password mask, ^D EOF, native canvas escape),
 * and the live `[>_ CLI]` / `[AI]` intent route override pill.
 */
export const StreamPromptHelperBanners: React.FC<StreamPromptHelperBannersProps> = ({
  isLightTheme,
  inlineTypoHint,
  onApplyTypoFix,
  showShellOffer,
  onAcceptShellOffer,
  isUnifiedStdinPassthrough,
  isUnifiedSecretInput,
  onTogglePasswordMask,
  onSendStdinEof,
  onEnterNativeCanvas,
  showIntentRoutePill,
  liveWillUseAi,
  intentRouteOverride,
  onCycleIntentRoute,
}) => {
  const { t } = useI18n();
  const intentLabel =
    intentRouteOverride === 'force_ai'
      ? t('intent_pill_override_ai')
      : intentRouteOverride === 'force_cli'
      ? t('intent_pill_override_cli')
      : liveWillUseAi
      ? t('intent_pill_ai')
      : t('intent_pill_cli');

  return (
    <>
      {/* Pre-execution Inline Typo Correction Pill (e.g. `gti -> git`, clickable 1-tap fix) */}
      {inlineTypoHint && (
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={(ev) => {
            ev.stopPropagation();
            onApplyTypoFix(inlineTypoHint.correctedInput);
          }}
          title={`${t('typo_hint_tip')} ${inlineTypoHint.suggestedToken}`}
          className="flex-shrink-0 inline-flex items-center gap-1 h-5 leading-none px-1.5 py-0 rounded border border-amber-500/40 bg-amber-950/50 text-amber-300 hover:bg-amber-900/60 text-[10px] font-mono transition-colors cursor-pointer select-none"
        >
          <Zap className="w-2.5 h-2.5 text-amber-400" />
          <span>
            {inlineTypoHint.typoToken} → {inlineTypoHint.suggestedToken}
          </span>
        </button>
      )}

      {/* Unverified POSIX shell prompt (e.g. after telnet login): one-click smart blocks (never auto-typed) */}
      {showShellOffer && (
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={(ev) => {
            ev.stopPropagation();
            onAcceptShellOffer();
          }}
          title={t('shell_offer_tip')}
          className={`flex-shrink-0 inline-flex items-center gap-1 h-5 leading-none px-1.5 py-0 rounded border text-[10px] font-sans transition-colors cursor-pointer select-none ${
            isLightTheme
              ? 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
              : 'bg-indigo-950/60 border-indigo-500/40 text-indigo-300 hover:bg-indigo-900/60'
          }`}
        >
          <Sparkles className="w-3 h-3" />
          <span>{t('shell_offer_enable')}</span>
        </button>
      )}

      {/* Compact running command action controls (Password Mask toggle + Ctrl+D EOF + Native View escape hatch) */}
      {isUnifiedStdinPassthrough && (
        <div className="flex-shrink-0 inline-flex items-center gap-1 select-none">
          <button
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={(ev) => {
              ev.stopPropagation();
              onTogglePasswordMask();
            }}
            title={t('stdin_password_toggle_tip')}
            className={`inline-flex items-center justify-center h-5 w-5 rounded border text-[10px] transition-colors cursor-pointer ${
              isUnifiedSecretInput
                ? isLightTheme
                  ? 'bg-amber-50 border-amber-300 text-amber-700'
                  : 'bg-amber-950/60 border-amber-500/45 text-amber-300'
                : isLightTheme
                ? 'bg-slate-100 border-slate-300 text-slate-500 hover:text-slate-700'
                : 'bg-slate-900/80 border-slate-700/70 text-slate-400 hover:text-slate-200'
            }`}
          >
            {isUnifiedSecretInput ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
          </button>
          <button
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={(ev) => {
              ev.stopPropagation();
              onSendStdinEof();
            }}
            title={t('stdin_send_eof_tip')}
            className={`inline-flex items-center h-5 leading-none px-1.5 py-0 rounded border text-[10px] font-mono transition-colors cursor-pointer ${
              isLightTheme
                ? 'bg-slate-100 border-slate-300 text-slate-600 hover:bg-slate-200'
                : 'bg-slate-900/80 border-slate-700/70 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            ^D
          </button>
          <button
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={(ev) => {
              ev.stopPropagation();
              onEnterNativeCanvas();
            }}
            title={t('running_switch_native_tip')}
            className={`inline-flex items-center justify-center h-5 w-5 rounded border text-[10px] transition-colors cursor-pointer ${
              isLightTheme
                ? 'bg-slate-100 border-slate-300 text-slate-500 hover:text-indigo-700 hover:border-indigo-300'
                : 'bg-slate-900/80 border-slate-700/70 text-slate-400 hover:text-cyan-300 hover:border-cyan-500/45'
            }`}
          >
            <Terminal className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Live Intent Route Preview Pill ([>_ CLI] / [AI]) with 1-click & Alt+Enter override */}
      {showIntentRoutePill && (
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={(ev) => {
            ev.stopPropagation();
            onCycleIntentRoute();
          }}
          title={t('intent_pill_override_tip')}
          className={`flex-shrink-0 inline-flex items-center gap-1 h-5 leading-none px-1.5 py-0 rounded border text-[10px] font-sans font-medium transition-colors cursor-pointer select-none ${
            liveWillUseAi
              ? 'bg-indigo-500/20 border-indigo-400/50 text-cyan-300 hover:bg-indigo-500/30'
              : 'bg-slate-800/80 border-slate-700/80 text-emerald-300 hover:bg-slate-700/80'
          }`}
        >
          {liveWillUseAi ? <Sparkles className="w-2.5 h-2.5" /> : <Terminal className="w-2.5 h-2.5" />}
          <span>{intentLabel}</span>
        </button>
      )}
    </>
  );
};

export interface StreamPreInputBannersProps {
  showDisconnectBanner: boolean;
  disconnectReason: string | null;
  isReconnecting: boolean;
  onSwitchToNativeMode?: () => void;
  onManualReconnect: () => void;
  pendingAttachments: AiAttachment[];
  onRemoveAttachment: (id: string) => void;
  onClearAttachments: () => void;
}

/**
 * Status banners positioned directly above the live command line input inside the stream viewport:
 * remote session disconnect/reconnect bar and pending multimodal attachment chips.
 */
export const StreamPreInputBanners: React.FC<StreamPreInputBannersProps> = ({
  showDisconnectBanner,
  disconnectReason,
  isReconnecting,
  onSwitchToNativeMode,
  onManualReconnect,
  pendingAttachments,
  onRemoveAttachment,
  onClearAttachments,
}) => {
  const { t } = useI18n();
  return (
    <>
      {/* Session disconnected banner and manual reconnect action bar - only shown when established session drops */}
      {showDisconnectBanner && disconnectReason && (
        <div className="flex items-center justify-between gap-3 py-2 px-3 my-2 rounded-md bg-rose-950/40 border border-rose-600/60 text-xs font-mono select-none shadow-lg">
          <div className="flex items-center gap-2 text-rose-300 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0 animate-pulse" />
            <div className="truncate">
              <span className="font-semibold text-rose-200">{t('session_disconnected_hint')}</span>
              <span className="text-rose-400/90 ml-2 text-[11px]">({disconnectReason})</span>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {onSwitchToNativeMode && (
              <button
                type="button"
                onClick={onSwitchToNativeMode}
                className="flex items-center gap-1.5 px-3 py-1 rounded bg-emerald-600/80 hover:bg-emerald-600 text-white text-xs font-semibold cursor-pointer transition-colors shadow-sm"
                title={t('switch_to_native_mode')}
              >
                <Terminal className="w-3.5 h-3.5" />
                <span>{t('switch_to_native_mode')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onManualReconnect}
              disabled={isReconnecting}
              className="flex items-center gap-1.5 px-3 py-1 rounded bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer transition-colors shadow-sm"
              title={t('reconnect_btn_tip')}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isReconnecting ? 'animate-spin' : ''}`} />
              <span>{isReconnecting ? t('reconnecting') : t('manual_reconnect')}</span>
            </button>
          </div>
        </div>
      )}

      {/* Pending Multimodal Attachment Chips (Logs / Configs / Screenshots) */}
      {pendingAttachments.length > 0 && (
        <div className="flex items-center flex-wrap gap-1.5 py-1.5 px-2 my-1 rounded-lg bg-[#0d1424] border border-indigo-500/40 text-xs select-none">
          {pendingAttachments.map((att) => (
            <AttachmentChip
              key={att.id}
              attachment={att}
              compact
              showSize
              onRemove={() => onRemoveAttachment(att.id)}
            />
          ))}
          <button
            type="button"
            onClick={onClearAttachments}
            className="text-[10px] text-slate-400 hover:text-rose-300 px-1.5 cursor-pointer"
          >
            {t('ai_clear_attachments')}
          </button>
        </div>
      )}
    </>
  );
};
