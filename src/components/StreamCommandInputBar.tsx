import React from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Database, RefreshCw, Terminal, XCircle } from 'lucide-react';
import type { Session } from '../types';
import type { GhostCandidate, InlineTypoHint } from '../utils/commandCorrector';
import {
  formatGitProviderLabel,
  type LocalGitStatus,
} from '../utils/streamPromptFormatter';
import { replDialectLabel } from '../utils/unifiedPty';
import { useI18n } from '../utils/i18n';
import { useTheme, type ThemeId } from '../utils/theme';
import { useAppearance } from '../utils/appearance';
import { isLightBackgroundHex } from '../utils/terminalColorSchemes';
import { usePromptStyle } from '../utils/promptStyle';
import { TerminalPromptBadge } from './TerminalPromptBadge';
import { StreamPromptHelperBanners } from './StreamPromptHelperBanners';
import { ignoreNonFatal } from '../utils/errorHandling';
import { extractClipboardFiles } from '../utils/aiAttachmentLoader';

interface ActiveReplInfo {
  dialect: string;
  mode: 'blocks' | 'canvas';
  launchCommand: string;
  bannerVersion?: string | null;
  inContinuation?: boolean;
  runningExecId?: string | null;
}

interface InteractivePromptInfo {
  type: 'confirm' | 'password' | 'username' | 'text';
  prompt: string;
}

interface StreamCommandInputBarProps {
  session: Session;
  isSwitch?: boolean;
  isLightTheme?: boolean;
  localGitStatus?: LocalGitStatus | null;
  input: string;
  inputRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  isInputDisabled: boolean;
  isInputFocused: boolean;
  isAgentActive: boolean;
  isExecuting: boolean;
  isAiThinking: boolean;
  isAiReviewing: boolean;
  isRemoteNotConnected: boolean;
  isLoginPrompt: boolean;
  loginPromptStage: string;
  isInteractivePasswordPrompt: boolean;
  isSubshellPasswordPrompt: boolean;
  subshellPasswordPromptLabel: string;
  subshellConfirmPrompt: string | null;
  interactivePromptInfo: InteractivePromptInfo | null;
  isInteractivePromptWaiting: boolean;
  isPagerActive: boolean;
  isUnifiedStdinPassthrough: boolean;
  isUnifiedSecretInput: boolean;
  isReplIdle: boolean;
  replSession: ActiveReplInfo | null;
  promptLabel: string;
  ghostSuggestion: GhostCandidate | null;
  ghostCandidatesCount: number;
  showGhostList: boolean;
  inlineTypoHint: InlineTypoHint | null;
  showShellOffer: boolean;
  liveWillUseAi: boolean;
  intentRouteOverride: 'auto' | 'force_ai' | 'force_cli';
  onFocusInput: () => void;
  onBlurInput: () => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onPasswordChange: (value: string) => void;
  onTextChange: (value: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  onPasteFiles: (files: File[]) => void;
  onSwitchReplToCanvas: () => void;
  onApplyTypoFix: (correctedInput: string) => void;
  onAcceptShellOffer: () => void;
  onTogglePasswordMask: () => void;
  onSendStdinEof: () => void;
  onEnterNativeCanvas: () => void;
  onCycleIntentRoute: () => void;
}

/**
 * Unified native terminal command-line input row supporting Smart REPL controls,
 * password masking, mirrored Ghost-Text autocomplete, IME composition, image paste,
 * and inline prompt helper banners.
 */
export const StreamCommandInputBar: React.FC<StreamCommandInputBarProps> = ({
  session,
  isSwitch = false,
  isLightTheme,
  localGitStatus,
  input,
  inputRef,
  isInputDisabled,
  isInputFocused,
  isAgentActive,
  isExecuting,
  isAiThinking,
  isAiReviewing,
  isRemoteNotConnected,
  isLoginPrompt,
  loginPromptStage,
  isInteractivePasswordPrompt,
  isSubshellPasswordPrompt,
  subshellPasswordPromptLabel,
  subshellConfirmPrompt,
  interactivePromptInfo,
  isInteractivePromptWaiting,
  isPagerActive,
  isUnifiedStdinPassthrough,
  isUnifiedSecretInput,
  isReplIdle,
  replSession,
  promptLabel,
  ghostSuggestion,
  ghostCandidatesCount,
  showGhostList,
  inlineTypoHint,
  showShellOffer,
  liveWillUseAi,
  intentRouteOverride,
  onFocusInput,
  onBlurInput,
  onCompositionStart,
  onCompositionEnd,
  onPasswordChange,
  onTextChange,
  onKeyDown,
  onPasteFiles,
  onSwitchReplToCanvas,
  onApplyTypoFix,
  onAcceptShellOffer,
  onTogglePasswordMask,
  onSendStdinEof,
  onEnterNativeCanvas,
  onCycleIntentRoute,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const { appearance } = useAppearance();
  const { promptStyle } = usePromptStyle();
  const isLightTerminalSurface = isLightBackgroundHex(theme.terminal.background);
  const promptThemeId: ThemeId = isLightTerminalSurface
    ? 'light'
    : theme.id === 'light'
      ? 'default'
      : theme.id;

  const isPasswordMode =
    loginPromptStage === 'need_password' ||
    isInteractivePasswordPrompt ||
    isSubshellPasswordPrompt ||
    interactivePromptInfo?.type === 'password' ||
    isUnifiedSecretInput;

  const [caretRange, setCaretRange] = React.useState<{ start: number; end: number }>({
    start: input.length,
    end: input.length,
  });
  const [textareaScrollTop, setTextareaScrollTop] = React.useState(0);
  const [isComposing, setIsComposing] = React.useState(false);

  const syncCaretFromDom = React.useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const start = el.selectionStart ?? input.length;
    const end = el.selectionEnd ?? start;
    setCaretRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    const st = el.scrollTop || 0;
    setTextareaScrollTop((prev) => (prev === st ? prev : st));
  }, [inputRef, input.length]);

  React.useLayoutEffect(() => {
    syncCaretFromDom();
  }, [input, isInputFocused, syncCaretFromDom]);

  React.useEffect(() => {
    if (!isInputFocused || isPasswordMode) return;
    const handleSelectionChange = () => {
      if (document.activeElement === inputRef.current) {
        syncCaretFromDom();
      }
    };
    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, [isInputFocused, isPasswordMode, inputRef, syncCaretFromDom]);

  const clampedCaretStart = Math.max(0, Math.min(caretRange.start, input.length));
  const clampedCaretEnd = Math.max(clampedCaretStart, Math.min(caretRange.end, input.length));
  const hasCollapsedSelection = clampedCaretStart === clampedCaretEnd;
  const canShowCustomCursor =
    !isPasswordMode &&
    !isInputDisabled &&
    isInputFocused &&
    !isSubshellPasswordPrompt &&
    !isComposing &&
    hasCollapsedSelection &&
    (loginPromptStage === 'idle' ||
      loginPromptStage === 'need_setup_input' ||
      loginPromptStage === 'need_user' ||
      loginPromptStage === 'need_totp');
  // Render custom terminal cursor overlay whenever input is empty, cursor style is block/underline,
  // or steady (non-blinking) bar is selected; yield to native caret for IME or range selection.
  const useCustomCursorOverlay =
    canShowCustomCursor &&
    (input === '' || appearance.cursorStyle !== 'bar' || !appearance.cursorBlink);
  const charAtCaret = input.slice(clampedCaretStart, clampedCaretStart + 1);
  const isCaretAtLineEnd = !charAtCaret || charAtCaret === '\n';
  const cursorCellWidth = `${Math.max(7, Math.round(appearance.terminalFontSize * 0.6))}px`;
  const cursorBlinkClass = appearance.cursorBlink ? 'terminal-cursor-blink' : '';

  const placeholderText =
    loginPromptStage === 'authenticating' || loginPromptStage === 'need_setup_input'
      ? ''
      : loginPromptStage === 'need_user'
      ? t('input_placeholder_user')
      : loginPromptStage === 'need_totp'
      ? t('ssh_2fa_code_placeholder')
      : isSubshellPasswordPrompt
      ? ''
      : subshellConfirmPrompt
      ? t('input_placeholder_subshell_confirm')
      : isInteractivePromptWaiting
      ? interactivePromptInfo?.type === 'confirm'
        ? t('input_placeholder_interactive_confirm')
        : interactivePromptInfo?.type === 'username'
        ? t('input_placeholder_user')
        : t('input_placeholder_interactive_input')
      : isRemoteNotConnected && !isLoginPrompt
      ? session.connectionStatus === 'connecting'
        ? t('input_placeholder_connecting')
        : t('input_placeholder_disconnected')
      : isAiThinking
      ? t('input_placeholder_ai_thinking')
      : isPagerActive
      ? t('pager_placeholder')
      : isUnifiedStdinPassthrough
      ? t('stdin_passthrough_placeholder')
      : isReplIdle
      ? replSession?.inContinuation
        ? t('repl_placeholder_continuation')
        : isAgentActive
        ? t('repl_placeholder_agent')
        : t('repl_placeholder')
      : isExecuting
      ? t('input_placeholder_executing')
      : isAiReviewing
      ? t('input_placeholder_ai_reviewing')
      : isAgentActive
      ? t('input_placeholder_agent')
      : t('input_placeholder_shell');

  const showInlineGitPrompt = Boolean(
    localGitStatus &&
      session.type === 'local' &&
      !isPasswordMode &&
      !isSubshellPasswordPrompt &&
      !subshellConfirmPrompt &&
      !isUnifiedStdinPassthrough &&
      !interactivePromptInfo &&
      !replSession &&
      loginPromptStage === 'idle'
  );

  const gitTooltip = React.useMemo(() => {
    if (!localGitStatus) return '';
    const providerLabel = formatGitProviderLabel(localGitStatus.provider);
    const repoTarget = localGitStatus.repo_slug || localGitStatus.repo_name;
    const parts: string[] = [
      `${providerLabel} · ${repoTarget}`,
      `${t('git_prompt_branch')}: ${localGitStatus.branch}`,
    ];
    if (!localGitStatus.dirty) {
      parts.push(t('git_prompt_clean'));
    } else {
      const changes: string[] = [];
      if (localGitStatus.staged > 0) {
        changes.push(`${t('git_prompt_staged')} ${localGitStatus.staged}`);
      }
      if (localGitStatus.modified > 0) {
        changes.push(`${t('git_prompt_modified')} ${localGitStatus.modified}`);
      }
      if (localGitStatus.untracked > 0) {
        changes.push(`${t('git_prompt_untracked')} ${localGitStatus.untracked}`);
      }
      if (changes.length > 0) {
        parts.push(changes.join(' · '));
      }
    }
    if (localGitStatus.ahead > 0 || localGitStatus.behind > 0) {
      const syncParts: string[] = [];
      if (localGitStatus.ahead > 0) syncParts.push(`${t('git_prompt_ahead')} ${localGitStatus.ahead}`);
      if (localGitStatus.behind > 0) syncParts.push(`${t('git_prompt_behind')} ${localGitStatus.behind}`);
      parts.push(syncParts.join(' / '));
    }
    return parts.join(' | ');
  }, [localGitStatus, t]);

  const isPlainInteractivePrompt = Boolean(
    isSubshellPasswordPrompt ||
      subshellConfirmPrompt ||
      isUnifiedStdinPassthrough ||
      interactivePromptInfo ||
      isPasswordMode ||
      loginPromptStage !== 'idle' ||
      (isRemoteNotConnected && !isLoginPrompt)
  );

  const effectivePromptText = isSubshellPasswordPrompt
    ? subshellPasswordPromptLabel || t('interactive_pwd_prompt')
    : subshellConfirmPrompt
    ? subshellConfirmPrompt
    : isUnifiedStdinPassthrough
    ? '›'
    : interactivePromptInfo
    ? interactivePromptInfo.prompt
      ? interactivePromptInfo.prompt.trim()
      : interactivePromptInfo.type === 'confirm'
      ? '[Y/N] >'
      : interactivePromptInfo.type === 'password'
      ? t('interactive_pwd_prompt')
      : interactivePromptInfo.type === 'username'
      ? t('interactive_user_prompt')
      : '>'
    : promptLabel;

  const promptToneOverride: 'default' | 'muted' | 'cyan' =
    isRemoteNotConnected && !isLoginPrompt
      ? 'muted'
      : isUnifiedStdinPassthrough
      ? 'cyan'
      : 'default';

  return (
    <div
      className={`flex flex-col pt-0.5 pb-0.5 min-w-0 ${
        isInputDisabled ? 'cursor-not-allowed opacity-60' : ''
      }`}
      onClick={(e) => {
        e.stopPropagation();
        const selectionText =
          typeof window !== 'undefined' ? window.getSelection()?.toString() || '' : '';
        if (!selectionText && !isInputDisabled) {
          inputRef.current?.focus({ preventScroll: true });
          onFocusInput();
        }
      }}
    >
      {/* Dedicated slim Smart REPL status bar placed right above the input row (REPL mode only) */}
      {replSession && replSession.mode === 'blocks' && (
        <div className="flex flex-wrap items-center gap-1.5 mb-1.5 select-none">
          <span
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-sans ${
              isLightTheme
                ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                : 'bg-indigo-950/50 border-indigo-500/40 text-indigo-300'
            }`}
            title={replSession.launchCommand}
          >
            <Database className="w-3 h-3" />
            <span>
              {replDialectLabel(replSession.dialect)}
              {replSession.bannerVersion ? ` · ${replSession.bannerVersion}` : ''}
            </span>
          </span>
          {replSession.inContinuation && !replSession.runningExecId && (
            <button
              type="button"
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={(ev) => {
                ev.stopPropagation();
                invoke('unified_pty_repl_cancel', { sessionId: session.id }).catch(ignoreNonFatal('StreamCommandInputBar'));
              }}
              title={t('repl_cancel_buffer_tip')}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer ${
                isLightTheme
                  ? 'bg-amber-50 border-amber-300 text-amber-700 hover:bg-amber-100'
                  : 'bg-amber-950/50 border-amber-500/40 text-amber-300 hover:bg-amber-900/60'
              }`}
            >
              <XCircle className="w-3 h-3" />
              <span>{t('repl_cancel_buffer')}</span>
            </button>
          )}
          <button
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={(ev) => {
              ev.stopPropagation();
              onSwitchReplToCanvas();
            }}
            title={t('repl_switch_canvas_tip')}
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer ${
              isLightTheme
                ? 'bg-slate-100 border-slate-300 text-slate-600 hover:text-indigo-700 hover:border-indigo-300'
                : 'bg-slate-900/80 border-slate-700/70 text-slate-400 hover:text-cyan-300 hover:border-cyan-500/45'
            }`}
          >
            <Terminal className="w-3 h-3" />
            <span>{t('repl_switch_canvas')}</span>
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-start gap-x-1.5 gap-y-0.5 min-w-0">
        <div
          className="inline-block max-w-full min-h-5 font-mono select-text"
          style={{
            fontSize: 'var(--terminal-font-size, 12px)',
            lineHeight: 'var(--terminal-line-height, 1.4)',
          }}
        >
          <TerminalPromptBadge
            promptText={effectivePromptText}
            styleMode={promptStyle}
            themeId={promptThemeId}
            gitStatus={showInlineGitPrompt ? localGitStatus : null}
            gitTooltip={gitTooltip}
            isSwitch={isSwitch}
            isRemote={session.type === 'ssh'}
            isRepl={Boolean(replSession)}
            isPlainInteractive={isPlainInteractivePrompt}
            toneOverride={promptToneOverride}
          />
          {isPasswordMode && (
            <span className="w-1.5 h-3.5 bg-emerald-400 inline-block animate-pulse ml-0.5 flex-shrink-0" />
          )}
          {loginPromptStage === 'authenticating' && (
            <div className="inline-flex items-center gap-1.5 text-[11px] text-cyan-300 font-mono ml-2 py-0.5">
              <RefreshCw className="w-3 h-3 animate-spin text-cyan-400 flex-shrink-0" />
              <span className="opacity-90">{t('input_placeholder_auth')}</span>
            </div>
          )}
        </div>

        <div className="flex-1 min-w-[140px] min-h-5 relative flex items-start">
          {isPasswordMode ? (
            <input
              ref={inputRef as React.RefObject<HTMLInputElement>}
              type="password"
              value={input}
              disabled={isInputDisabled}
              onChange={(e) => {
                if (isInputDisabled) return;
                onPasswordChange(e.target.value);
              }}
              onKeyDown={onKeyDown}
              readOnly={isInputDisabled}
              className="w-full bg-transparent border-none outline-none font-mono text-xs opacity-0 caret-transparent selection:bg-transparent p-0 m-0 pointer-events-auto"
              placeholder=""
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              autoFocus
            />
          ) : (
            <>
              {/* Mirrored inline Ghost-Text autocomplete layer (strictly CLI-only, hidden in AI mode) */}
              {ghostSuggestion && (
                <div
                  aria-hidden="true"
                  className="absolute inset-0 pointer-events-none select-none font-mono whitespace-pre-wrap break-all overflow-hidden"
                  style={{
                    fontSize: 'var(--terminal-font-size, 12px)',
                    lineHeight: 'var(--terminal-line-height, 1.4)',
                  }}
                >
                  <span className="invisible">{input}</span>
                  <span style={{ color: theme.terminal.brightBlack, opacity: 0.8 }}>
                    {ghostSuggestion.suffix}
                  </span>
                  <span
                    className={`ml-1.5 inline-flex items-center px-1 py-0 rounded border text-[9px] font-sans align-middle ${
                      isLightTheme
                        ? 'bg-slate-100 border-slate-300/80 text-slate-500'
                        : 'bg-slate-800/70 border-slate-700/60 text-slate-400'
                    }`}
                  >
                    →
                  </span>
                  {!showGhostList && ghostCandidatesCount >= 2 && (
                    <span
                      className={`ml-1 inline-flex items-center px-1 py-0 rounded border text-[9px] font-sans align-middle ${
                        isLightTheme
                          ? 'bg-slate-100 border-slate-300/80 text-slate-400'
                          : 'bg-slate-800/50 border-slate-700/50 text-slate-500'
                      }`}
                      title={t('ghost_list_expand_tip')}
                    >
                      ↓ {ghostCandidatesCount}
                    </span>
                  )}
                </div>
              )}
              <textarea
                ref={inputRef as React.RefObject<HTMLTextAreaElement>}
                data-terminal-input="true"
                rows={1}
                value={input}
                disabled={isInputDisabled}
                readOnly={isInputDisabled}
                onFocus={() => {
                  onFocusInput();
                  syncCaretFromDom();
                }}
                onBlur={onBlurInput}
                onCompositionStart={() => {
                  setIsComposing(true);
                  onCompositionStart();
                }}
                onCompositionEnd={() => {
                  setIsComposing(false);
                  onCompositionEnd();
                  requestAnimationFrame(syncCaretFromDom);
                }}
                onSelect={syncCaretFromDom}
                onKeyUp={syncCaretFromDom}
                onClick={syncCaretFromDom}
                onScroll={syncCaretFromDom}
                onPaste={(e) => {
                  if (isInputDisabled) return;
                  const pastedFiles = extractClipboardFiles(e.clipboardData);
                  if (pastedFiles.length > 0) {
                    e.preventDefault();
                    onPasteFiles(pastedFiles);
                  }
                }}
                onChange={(e) => {
                  if (isInputDisabled) return;
                  const nextStart = e.currentTarget.selectionStart ?? e.target.value.length;
                  const nextEnd = e.currentTarget.selectionEnd ?? nextStart;
                  setCaretRange({ start: nextStart, end: nextEnd });
                  onTextChange(e.target.value);
                }}
                onKeyDown={onKeyDown}
                style={{
                  color: theme.terminal.foreground,
                  caretColor: useCustomCursorOverlay ? 'transparent' : theme.terminal.cursor,
                  fontSize: 'var(--terminal-font-size, 12px)',
                  lineHeight: 'var(--terminal-line-height, 1.4)',
                }}
                className={`relative z-10 w-full bg-transparent border-none outline-none font-mono p-0 m-0 ${
                  isLightTerminalSurface ? 'selection:bg-sky-200/80' : 'selection:bg-cyan-900/60'
                } resize-none min-h-5 max-h-48 overflow-y-auto whitespace-pre-wrap break-all ${
                  isInputDisabled ? 'cursor-not-allowed opacity-50' : ''
                }`}
                placeholder={placeholderText}
                autoFocus={!isInputDisabled}
                spellCheck={false}
              />
              {/* Mirrored custom terminal cursor overlay supporting block / underline / bar across empty and non-empty text */}
              {useCustomCursorOverlay && (
                <div
                  aria-hidden="true"
                  className="absolute inset-0 pointer-events-none select-none font-mono whitespace-pre-wrap break-all overflow-hidden z-20"
                  style={{
                    fontSize: 'var(--terminal-font-size, 12px)',
                    lineHeight: 'var(--terminal-line-height, 1.4)',
                  }}
                >
                  <div
                    style={
                      textareaScrollTop
                        ? { transform: `translateY(-${textareaScrollTop}px)` }
                        : undefined
                    }
                  >
                    <span className="invisible">{input.slice(0, clampedCaretStart)}</span>
                    {appearance.cursorStyle === 'block' ? (
                      isCaretAtLineEnd ? (
                        <span className="relative inline">
                          <span
                            className="inline-block invisible"
                            style={{ width: cursorCellWidth }}
                          >
                            {'\u00A0'}
                          </span>
                          <span
                            key={`block-end-${clampedCaretStart}-${input.length}`}
                            data-testid="terminal-custom-cursor"
                            data-cursor-style="block"
                            className={`absolute inset-0 ${cursorBlinkClass}`}
                            style={{
                              backgroundColor: theme.terminal.cursor,
                              opacity: 0.8,
                            }}
                          />
                        </span>
                      ) : (
                        <span
                          key={`block-char-${clampedCaretStart}-${input.length}`}
                          data-testid="terminal-custom-cursor"
                          data-cursor-style="block"
                          className={`relative inline ${cursorBlinkClass}`}
                          style={{
                            backgroundColor: theme.terminal.cursor,
                            color: theme.terminal.background,
                          }}
                        >
                          {charAtCaret}
                        </span>
                      )
                    ) : appearance.cursorStyle === 'underline' ? (
                      <span className="relative inline">
                        {isCaretAtLineEnd ? (
                          <span
                            className="inline-block invisible"
                            style={{ width: cursorCellWidth }}
                          >
                            {'\u00A0'}
                          </span>
                        ) : (
                          <span className="invisible">{charAtCaret}</span>
                        )}
                        <span
                          key={`underline-${clampedCaretStart}-${input.length}`}
                          data-testid="terminal-custom-cursor"
                          data-cursor-style="underline"
                          className={`absolute left-0 right-0 bottom-0 h-[2px] ${cursorBlinkClass}`}
                          style={{ backgroundColor: theme.terminal.cursor }}
                        />
                      </span>
                    ) : (
                      <span className="relative inline">
                        <span className="invisible">
                          {isCaretAtLineEnd ? '\u200B' : charAtCaret}
                        </span>
                        <span
                          key={`bar-${clampedCaretStart}-${input.length}`}
                          data-testid="terminal-custom-cursor"
                          data-cursor-style="bar"
                          className={`absolute left-0 top-0 bottom-0 w-[2px] ${cursorBlinkClass}`}
                          style={{ backgroundColor: theme.terminal.cursor }}
                        />
                      </span>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <StreamPromptHelperBanners
          isLightTheme={isLightTheme}
          inlineTypoHint={inlineTypoHint}
          onApplyTypoFix={onApplyTypoFix}
          showShellOffer={showShellOffer}
          onAcceptShellOffer={onAcceptShellOffer}
          isUnifiedStdinPassthrough={isUnifiedStdinPassthrough}
          isUnifiedSecretInput={isUnifiedSecretInput}
          onTogglePasswordMask={onTogglePasswordMask}
          onSendStdinEof={onSendStdinEof}
          onEnterNativeCanvas={onEnterNativeCanvas}
          showIntentRoutePill={
            isAgentActive &&
            input.trim().length > 0 &&
            (!isExecuting || isReplIdle) &&
            loginPromptStage === 'idle' &&
            !isSubshellPasswordPrompt &&
            !subshellConfirmPrompt &&
            !isInteractivePromptWaiting &&
            !isPagerActive
          }
          liveWillUseAi={liveWillUseAi}
          intentRouteOverride={intentRouteOverride}
          onCycleIntentRoute={onCycleIntentRoute}
        />
      </div>
    </div>
  );
};
