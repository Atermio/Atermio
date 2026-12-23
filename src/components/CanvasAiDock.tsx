import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Sparkles, ChevronUp, ChevronDown, Send, Keyboard, Loader2, X, AlertTriangle, ShieldCheck } from 'lucide-react';
import { AiConfig, AiSuggestion, ApprovalMode, Session, StreamBlock } from '../types';
import { AiApprovalBlock } from './AiApprovalBlock';
import { MarkdownRenderer } from './MarkdownRenderer';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { PrivacyMasker, isPrivacyMaskingEnabled } from '../utils/privacyMasker';
import { UnifiedLiveSnapshot } from '../utils/unifiedPty';
import { keyTokensToBytes } from '../utils/replSession';
import { ignoreNonFatal } from '../utils/errorHandling';

interface CanvasAiDockProps {
  session: Session;
  aiConfig: AiConfig;
  isActive?: boolean;
  isAgentActive: boolean;
  approvalMode: ApprovalMode;
  /** Pending AI / Copilot approval cards created while the raw canvas covers the block stream */
  pendingApprovals: StreamBlock[];
  environment: string;
  notice: string | null;
  onDismissNotice: () => void;
  onApprove: (blockId: string, command: string, goal: string) => void;
  onReject: (blockId: string) => void;
}

/**
 * Canvas AI Dock: AI side-channel for full-screen TUIs and raw REPL canvases (vim / top / k9s / less /
 * mysql canvas). Floats above the canvas without resizing the PTY. Provides screen-aware questions,
 * surfaces pending approval cards (never silently dropped), and key-sequence suggestions that are only
 * ever sent after an explicit click (never automatically, even in Full-Auto mode).
 */
export const CanvasAiDock: React.FC<CanvasAiDockProps> = ({
  session,
  aiConfig,
  isActive = true,
  isAgentActive,
  approvalMode,
  pendingApprovals,
  environment,
  notice,
  onDismissNotice,
  onApprove,
  onReject,
}) => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const [expanded, setExpanded] = useState<boolean>(false);
  const [question, setQuestion] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [answer, setAnswer] = useState<{ prompt: string; explanation: string; keys: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Auto-expand when an approval card or a notice needs the user's attention
  useEffect(() => {
    if (pendingApprovals.length > 0 || notice) {
      setExpanded(true);
    }
  }, [pendingApprovals.length, notice]);

  // Ctrl+Alt+I toggles the dock (Ctrl+I is Tab inside terminals and must stay with the TUI)
  useEffect(() => {
    if (!isActive) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.ctrlKey && ev.altKey && (ev.key === 'i' || ev.key === 'I')) {
        ev.preventDefault();
        ev.stopPropagation();
        setExpanded((prev) => !prev);
        setTimeout(() => inputRef.current?.focus(), 30);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isActive]);

  const askAi = useCallback(async () => {
    const q = question.trim();
    if (!q || busy) return;
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      const snap = await invoke<UnifiedLiveSnapshot | null>('unified_pty_live_snapshot', { sessionId: session.id });
      const screen = snap?.recent_screen || snap?.live_output || '';
      const masker = isPrivacyMaskingEnabled() ? new PrivacyMasker(session) : null;
      const contextRaw = `${t('canvas_dock_ctx_program')}: ${snap?.active_command || ''}\n${t('canvas_dock_ctx_screen')}:\n${screen}`;
      const context = masker ? masker.mask(contextRaw) : contextRaw;
      const prompt = masker ? masker.mask(q) : q;
      const systemPrompt = t('canvas_dock_system_prompt');
      const raw: AiSuggestion = await invoke('ask_ai', {
        requestId: `dock-${session.id}-${Date.now()}`,
        prompt,
        context,
        apiKey: aiConfig.apiKey ? aiConfig.apiKey.trim() : null,
        baseUrl: aiConfig.baseUrl ? aiConfig.baseUrl.trim() : null,
        model: aiConfig.model ? aiConfig.model.trim() : null,
        systemPrompt,
        environment: `${environment} (full-screen terminal program in foreground)`,
        language: lang,
        attachments: null,
        toolsEnabled: false,
        matchedSkill: null,
        sessionContext: null,
        kbSources: [],
        kbEnabled: false,
        mcpServers: [],
      });
      const sug = masker ? masker.restoreSuggestion(raw) : raw;
      const rawKeys = (sug.command || '').trim();
      // Never offer raw malformed JSON wrappers or bare JSON delimiters as keystrokes to send into a TUI
      const looksLikeRawAiJson =
        /^[{}[\]`]+$/.test(rawKeys) ||
        (/^\s*\{/.test(rawKeys) && /"(?:command|explanation)"\s*:/.test(rawKeys));
      const safeKeys = looksLikeRawAiJson ? '' : rawKeys;
      setAnswer({ prompt: q, explanation: sug.explanation || '', keys: safeKeys });
      setQuestion('');
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }, [question, busy, session, aiConfig, environment, lang, t]);

  const sendKeys = useCallback(
    (spec: string) => {
      const trimmedSpec = spec.trim();
      if (!trimmedSpec || (/^\s*\{/.test(trimmedSpec) && /"(?:command|explanation)"\s*:/.test(trimmedSpec))) {
        return;
      }
      const bytes = keyTokensToBytes(trimmedSpec);
      if (!bytes) return;
      invoke('unified_pty_write_stdin', { sessionId: session.id, data: bytes }).catch(ignoreNonFatal('CanvasAiDock'));
      setAnswer(null);
    },
    [session.id]
  );

  const panelBg = theme.isLight
    ? 'bg-white/97 border-slate-300 text-slate-700'
    : 'bg-[#0c1220]/97 border-slate-800/90 text-slate-200';

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => {
          setExpanded(true);
          setTimeout(() => inputRef.current?.focus(), 30);
        }}
        title={t('canvas_dock_toggle_tip')}
        className={`absolute bottom-2 right-3 z-50 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border shadow-lg text-[11px] font-sans cursor-pointer transition-colors ${
          theme.isLight
            ? 'bg-white/95 border-indigo-200 text-indigo-700 hover:bg-indigo-50'
            : 'bg-[#0c1220]/95 border-indigo-500/40 text-indigo-300 hover:bg-indigo-950/80'
        }`}
      >
        <Sparkles className="w-3.5 h-3.5" />
        <span>{t('canvas_dock_title')}</span>
        {pendingApprovals.length > 0 && (
          <span className="ml-0.5 px-1.5 rounded-full bg-amber-500/90 text-slate-950 text-[10px] font-semibold">
            {pendingApprovals.length}
          </span>
        )}
        <ChevronUp className="w-3 h-3" />
      </button>
    );
  }

  return (
    <div
      className={`absolute bottom-2 right-3 z-50 w-[420px] max-w-[calc(100%-1.5rem)] max-h-[60%] flex flex-col rounded-2xl border shadow-2xl backdrop-blur-md font-sans text-xs ${panelBg}`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-slate-800/80">
        <div className="flex items-center gap-1.5 font-semibold text-indigo-300">
          <Sparkles className="w-3.5 h-3.5" />
          <span>{t('canvas_dock_title')}</span>
        </div>
        <button
          type="button"
          onClick={() => setExpanded(false)}
          title={t('canvas_dock_collapse')}
          className="p-1 rounded hover:bg-slate-800/70 text-slate-400 hover:text-slate-200 cursor-pointer"
        >
          <ChevronDown className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-3 py-2 space-y-2">
        {notice && (
          <div className="flex items-start gap-2 px-2 py-1.5 rounded-lg border border-amber-500/40 bg-amber-950/40 text-amber-200">
            <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
            <span className="flex-1">{notice}</span>
            <button type="button" onClick={onDismissNotice} className="p-0.5 rounded hover:bg-amber-900/50 cursor-pointer">
              <X className="w-3 h-3" />
            </button>
          </div>
        )}

        {pendingApprovals.map((block) => {
          if (!block.data.suggestion) return null;
          const approvalStatus: 'pending' | 'approved' | 'rejected' =
            block.data.status === 'approved' || block.data.status === 'rejected'
              ? block.data.status
              : 'pending';
          const blockGoal = block.data.goal || '';
          return (
            <AiApprovalBlock
              key={block.id}
              id={block.id}
              suggestion={block.data.suggestion}
              goal={blockGoal}
              status={approvalStatus}
              autoApprove={approvalMode === 'full'}
              approvalMode={approvalMode}
              targetHostBadge={block.data.targetHostBadge}
              onApprove={(cmd) => onApprove(block.id, cmd, blockGoal)}
              onCancel={() => onReject(block.id)}
            />
          );
        })}

        {isAgentActive ? (
          <>
            {answer && (
              <div className="space-y-1.5 px-2 py-1.5 rounded-lg border border-slate-800/80 bg-slate-900/50">
                {answer.prompt && (
                  <div className="text-[11px] text-slate-400 border-b border-slate-800/70 pb-1 truncate" title={answer.prompt}>
                    {answer.prompt}
                  </div>
                )}
                {answer.explanation && <MarkdownRenderer content={answer.explanation} />}
                {answer.keys && (
                  <div className="flex items-center flex-wrap gap-1.5">
                    <Keyboard className="w-3.5 h-3.5 text-cyan-400" />
                    <code className="px-1.5 py-0.5 rounded bg-slate-950/80 border border-slate-700/70 font-mono text-[11px] text-cyan-300">
                      {answer.keys}
                    </code>
                    <button
                      type="button"
                      onClick={() => sendKeys(answer.keys)}
                      title={t('canvas_dock_send_keys_tip')}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-indigo-500/50 bg-indigo-600/80 hover:bg-indigo-600 text-white cursor-pointer"
                    >
                      <ShieldCheck className="w-3 h-3" />
                      <span>{t('canvas_dock_send_keys')}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
            {error && <div className="px-2 py-1 rounded border border-rose-500/40 bg-rose-950/40 text-rose-300">{error}</div>}
          </>
        ) : (
          <div className="text-slate-500">{t('canvas_dock_agent_hint')}</div>
        )}
      </div>

      {isAgentActive && (
        <div className="flex items-center gap-1.5 px-3 py-2 border-t border-slate-800/80">
          <input
            ref={inputRef}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') {
                e.preventDefault();
                void askAi();
              } else if (e.key === 'Escape') {
                setExpanded(false);
              }
            }}
            placeholder={t('canvas_dock_placeholder')}
            className="flex-1 min-w-0 bg-transparent border border-slate-800/90 rounded-lg px-2 py-1 outline-none focus:border-indigo-500/50"
          />
          <button
            type="button"
            disabled={busy || !question.trim()}
            onClick={() => void askAi()}
            className="inline-flex items-center justify-center p-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white cursor-pointer"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
          </button>
        </div>
      )}
    </div>
  );
};
