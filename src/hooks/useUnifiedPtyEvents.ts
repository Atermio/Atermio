import { useEffect } from 'react';
import type { Session, StreamBlock } from '../types';
import type {
  UnifiedAltScreenEvent,
  UnifiedAsyncOutputEvent,
  UnifiedReplEvent,
  UnifiedReplStmtEvent,
  UnifiedSessionExitEvent,
  UnifiedSessionStateEvent,
  UnifiedShellFrameInfo,
  UnifiedShellOfferEvent,
  UnifiedStreamUpdate,
} from '../utils/unifiedPty';
import { ignoreNonFatal } from '../utils/errorHandling';
import { appendSessionLog, isAutoLogEnabled } from '../utils/logging';
import { loadReplHistory } from '../utils/replSession';
import { stripTerminalEscapes } from '../utils/terminalColorizer';
import type { useI18n } from '../utils/i18n';
import { createSafeTauriListenerBag } from './useTauriEvent';

export interface UnifiedAltScreenState {
  active: boolean;
  mode?: 'alt_screen' | 'native';
  allowHookInject?: boolean;
  isFullscreenTui?: boolean;
  initialData?: string;
  openId?: number;
}

export interface ReplSessionState {
  dialect: string;
  prompt: string;
  launchCommand: string;
  programKey: string;
  mode: 'blocks' | 'canvas';
  bannerVersion?: string | null;
  outerExecId: string;
  isShellFallback: boolean;
  inContinuation: boolean;
  /** Prompt currently shown by the REPL (primary prompt or continuation prompt such as `->`) */
  activePrompt: string;
  runningExecId: string | null;
}

export interface PendingAiOuterExec {
  execId: string;
  command: string;
  goal: string;
  reviewedOnReplEntry: boolean;
}

export interface UnifiedEventsRefState {
  sessionType: Session['type'];
  sessionName?: string;
  sessionHost?: string;
  t: ReturnType<typeof useI18n>['t'];
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  scrollToBottom: (force?: boolean) => void;
  getFormattedPrompt: (cwdOverride?: string, hostOverride?: string) => string;
}

export interface UseUnifiedPtyEventsOptions {
  sessionId: string;
  unifiedEventsRef: React.MutableRefObject<UnifiedEventsRefState>;
  finalizedUnifiedExecIdsRef: React.MutableRefObject<Set<string>>;
  currentCwdRef: React.MutableRefObject<string>;
  rootCwdRef: React.MutableRefObject<string>;
  unifiedPromptRef: React.MutableRefObject<string>;
  lastCanvasEpochRef: React.MutableRefObject<number>;
  unifiedAltScreenRef: React.MutableRefObject<boolean>;
  isEffectivelyActiveRef: React.MutableRefObject<boolean>;
  inputRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  replSessionRef: React.MutableRefObject<ReplSessionState | null>;
  replHistoryRef: React.MutableRefObject<string[]>;
  replHistoryIndexRef: React.MutableRefObject<number>;
  pendingAiOuterExecRef: React.MutableRefObject<PendingAiOuterExec | null>;
  activeCopilotExecReqRef: React.MutableRefObject<string | null>;
  runningExecutionIdRef: React.MutableRefObject<string | null>;
  triggerAiReviewRef: React.MutableRefObject<
    (cleanOutput: string, cmd: string, goal?: string, dialect?: string) => Promise<void>
  >;
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  setUnifiedActive: (val: boolean) => void;
  setUnifiedPasswordHint: React.Dispatch<React.SetStateAction<boolean>>;
  setUnifiedWaitingForInput: React.Dispatch<React.SetStateAction<boolean>>;
  setManualPasswordMask: React.Dispatch<React.SetStateAction<boolean>>;
  setUnifiedShellStack: React.Dispatch<React.SetStateAction<UnifiedShellFrameInfo[]>>;
  setUnifiedNestingDepth: React.Dispatch<React.SetStateAction<number>>;
  setUnifiedSessionChain: React.Dispatch<React.SetStateAction<string>>;
  setUnifiedOsName: React.Dispatch<React.SetStateAction<string>>;
  setCurrentCwd: React.Dispatch<React.SetStateAction<string>>;
  setRemoteHostname: React.Dispatch<React.SetStateAction<string>>;
  setRuntimeUser: React.Dispatch<React.SetStateAction<string>>;
  setUnifiedPrompt: React.Dispatch<React.SetStateAction<string>>;
  setUnifiedAltScreen: React.Dispatch<React.SetStateAction<UnifiedAltScreenState>>;
  setIsInputFocused: React.Dispatch<React.SetStateAction<boolean>>;
  setIsEnablingBlocks: React.Dispatch<React.SetStateAction<boolean>>;
  setReplSession: React.Dispatch<React.SetStateAction<ReplSessionState | null>>;
  setShellOfferPrompt: React.Dispatch<React.SetStateAction<string | null>>;
  setDisconnectReason: React.Dispatch<React.SetStateAction<string | null>>;
  syncRootCwdToSftp: (cwd: string | undefined, depth: number) => void;
  switchActiveHostHistory: (hostKey: string, depth: number) => void;
  markUnifiedExecFinalized: (execId: string) => void;
}

/**
 * Unified Real PTY event subscription engine for `AgentStreamView`.
 * Subscribes via race-free `createSafeTauriListenerBag` to all 8 Unified PTY channels:
 *   - `unified-pty-stream` (rAF-throttled live block output)
 *   - `unified-pty-state` (shell stack, CWD/host/user/prompt, epoch-guarded canvas sync)
 *   - `unified-pty-alt-screen` (fullscreen TUI / native canvas open & close)
 *   - `unified-pty-repl` & `unified-pty-repl-stmt` (Smart REPL lifecycle & Copilot/MCP mirroring)
 *   - `unified-pty-shell-offer`, `unified-pty-async-output`, `unified-pty-exit`
 */
export function useUnifiedPtyEvents(opts: UseUnifiedPtyEventsOptions): void {
  const {
    sessionId,
    unifiedEventsRef,
    finalizedUnifiedExecIdsRef,
    currentCwdRef,
    rootCwdRef,
    unifiedPromptRef,
    lastCanvasEpochRef,
    unifiedAltScreenRef,
    isEffectivelyActiveRef,
    inputRef,
    replSessionRef,
    replHistoryRef,
    replHistoryIndexRef,
    pendingAiOuterExecRef,
    activeCopilotExecReqRef,
    runningExecutionIdRef,
    triggerAiReviewRef,
    setBlocks,
    setUnifiedActive,
    setUnifiedPasswordHint,
    setUnifiedWaitingForInput,
    setManualPasswordMask,
    setUnifiedShellStack,
    setUnifiedNestingDepth,
    setUnifiedSessionChain,
    setUnifiedOsName,
    setCurrentCwd,
    setRemoteHostname,
    setRuntimeUser,
    setUnifiedPrompt,
    setUnifiedAltScreen,
    setIsInputFocused,
    setIsEnablingBlocks,
    setReplSession,
    setShellOfferPrompt,
    setDisconnectReason,
    syncRootCwdToSftp,
    switchActiveHostHistory,
    markUnifiedExecFinalized,
  } = opts;

  useEffect(() => {
    let rafId: number | null = null;
    let pendingUpdate: UnifiedStreamUpdate | null = null;
    const bag = createSafeTauriListenerBag('useUnifiedPtyEvents');

    const flushUnifiedStream = () => {
      rafId = null;
      const upd = pendingUpdate;
      pendingUpdate = null;
      if (bag.isDisposed() || !upd) return;
      if (finalizedUnifiedExecIdsRef.current.has(upd.execution_id)) return;
      setUnifiedPasswordHint(Boolean(upd.is_password_hint));
      setUnifiedWaitingForInput(Boolean(upd.waiting_for_input));
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === upd.execution_id &&
          b.type === 'command_output' &&
          b.data.status === 'running' &&
          !b.data.replHeader
            ? {
                ...b,
                data: {
                  ...b.data,
                  output: upd.output,
                },
              }
            : b
        )
      );
    };

    void bag.add<UnifiedStreamUpdate>('unified-pty-stream', (payload) => {
      if (payload?.session_id !== sessionId) return;
      if (finalizedUnifiedExecIdsRef.current.has(payload.execution_id)) return;
      pendingUpdate = payload;
      if (rafId === null) {
        rafId = requestAnimationFrame(flushUnifiedStream);
      }
    });

    void bag.add<UnifiedSessionStateEvent>('unified-pty-state', (st) => {
      if (st?.session_id !== sessionId) return;
      setUnifiedShellStack(st.stack || []);
      setUnifiedNestingDepth(st.active_depth || 0);
      setUnifiedSessionChain(st.session_chain || '');
      const top = st.stack && st.stack.length > 0 ? st.stack[st.stack.length - 1] : null;
      if (top) {
        if (top.os_name) setUnifiedOsName(top.os_name);
        if (top.cwd) {
          currentCwdRef.current = top.cwd;
          setCurrentCwd(top.cwd);
          syncRootCwdToSftp(top.cwd, st.active_depth || 0);
        }
        if (top.hostname) setRemoteHostname(top.hostname);
        if (top.user) setRuntimeUser(top.user);
        if (typeof top.prompt === 'string') {
          const nextP = top.prompt.trim();
          unifiedPromptRef.current = nextP;
          setUnifiedPrompt(nextP);
        }
        if (st.phase === 'idle' && top.host_key) {
          switchActiveHostHistory(top.host_key, st.active_depth || 0);
        }
      }
      // Self-heal interactive canvas visibility only when `canvas_epoch` advances past the latest
      // processed transition, preventing dual-event races between `unified-pty-state` and `unified-pty-alt-screen`.
      const stEpoch = typeof st.canvas_epoch === 'number' ? st.canvas_epoch : 0;
      const isNewerStateEpoch = stEpoch === 0 || stEpoch > lastCanvasEpochRef.current;
      if (isNewerStateEpoch && (st.phase === 'native_canvas' || st.phase === 'alt_screen')) {
        if (stEpoch > lastCanvasEpochRef.current) {
          lastCanvasEpochRef.current = stEpoch;
        }
        const expectedMode: 'native' | 'alt_screen' =
          st.phase === 'native_canvas' ? 'native' : 'alt_screen';
        const expectedFullscreen = Boolean(st.is_fullscreen_tui);
        setUnifiedAltScreen((prev) => {
          if (prev.active) {
            return prev.mode === expectedMode && Boolean(prev.isFullscreenTui) === expectedFullscreen
              ? prev
              : { ...prev, mode: expectedMode, isFullscreenTui: expectedFullscreen };
          }
          return {
            active: true,
            mode: expectedMode,
            allowHookInject: false,
            isFullscreenTui: expectedFullscreen,
            openId: (prev.openId || 0) + 1,
          };
        });
      } else if (isNewerStateEpoch && st.phase === 'idle' && unifiedAltScreenRef.current) {
        if (stEpoch > lastCanvasEpochRef.current) {
          lastCanvasEpochRef.current = stEpoch;
        }
        setUnifiedAltScreen((prev) => (prev.active ? { active: false, openId: prev.openId || 0 } : prev));
        setTimeout(() => {
          if (!isEffectivelyActiveRef.current) return;
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 30);
      }
    });

    void bag.add<UnifiedAltScreenEvent>('unified-pty-alt-screen', (payload) => {
      if (payload?.session_id !== sessionId) return;
      const evEpoch = typeof payload.canvas_epoch === 'number' ? payload.canvas_epoch : 0;
      if (evEpoch > 0 && evEpoch < lastCanvasEpochRef.current) {
        return;
      }
      if (evEpoch > lastCanvasEpochRef.current) {
        lastCanvasEpochRef.current = evEpoch;
      }
      if (payload.active) {
        setUnifiedWaitingForInput(false);
        const nextMode = payload.mode || 'alt_screen';
        const nextAllowHook = Boolean(payload.allow_hook_inject);
        const nextFullscreenTui = Boolean(payload.is_fullscreen_tui);
        const nextInitialData = payload.initial_data || undefined;
        setUnifiedAltScreen((prev) => {
          const isRedundantOpen =
            prev.active &&
            prev.mode === nextMode &&
            prev.allowHookInject === nextAllowHook &&
            Boolean(prev.isFullscreenTui) === nextFullscreenTui &&
            !nextInitialData;
          if (isRedundantOpen) {
            return prev;
          }
          return {
            active: true,
            mode: nextMode,
            allowHookInject: nextAllowHook,
            isFullscreenTui: nextFullscreenTui,
            initialData: nextInitialData,
            openId: (prev.openId || 0) + 1,
          };
        });
      } else {
        setIsEnablingBlocks(false);
        setUnifiedAltScreen((prev) => ({ active: false, openId: prev.openId || 0 }));
        setTimeout(() => {
          if (!isEffectivelyActiveRef.current) return;
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 30);
      }
    });

    // Smart REPL session lifecycle (entered / exited / view mode switched / canvas transcript archived)
    void bag.add<UnifiedReplEvent>('unified-pty-repl', (p) => {
      if (p?.session_id !== sessionId) return;
      if (!p.active) {
        setReplSession(null);
        return;
      }
      const isEntry = !replSessionRef.current;
      if (isEntry) {
        replHistoryRef.current = loadReplHistory(p.dialect);
        replHistoryIndexRef.current = replHistoryRef.current.length;
      }
      setShellOfferPrompt(null);
      setUnifiedWaitingForInput(false);
      const nextReplState: ReplSessionState = {
        dialect: p.dialect,
        prompt: p.prompt || replSessionRef.current?.prompt || '',
        activePrompt: p.prompt || replSessionRef.current?.activePrompt || '',
        launchCommand: p.launch_command,
        programKey: p.program_key,
        mode: p.mode,
        bannerVersion: p.banner_version,
        outerExecId: p.outer_exec_id,
        isShellFallback: p.is_shell_fallback,
        inContinuation: replSessionRef.current?.inContinuation ?? false,
        runningExecId: replSessionRef.current?.runningExecId ?? null,
      };
      replSessionRef.current = nextReplState;
      setReplSession(nextReplState);
      if (isEntry && p.outer_exec_id) {
        markUnifiedExecFinalized(p.outer_exec_id);
        setBlocks((prev) => {
          const hasOuter = prev.some(
            (b) => b.id === p.outer_exec_id && b.type === 'command_output'
          );
          if (hasOuter) {
            return prev.map((b) =>
              b.id === p.outer_exec_id && b.type === 'command_output'
                ? {
                    ...b,
                    data: {
                      ...b.data,
                      output: p.banner || '',
                      replHeader: {
                        dialect: p.dialect,
                        version: p.banner_version || null,
                        program: p.program_key,
                      },
                    },
                  }
                : b
            );
          }
          const added: typeof prev = [];
          if (p.launch_command) {
            added.push({
              id: `${p.outer_exec_id}-prompt`,
              type: 'user_prompt',
              timestamp: Date.now(),
              data: {
                promptText: p.launch_command,
                promptPrefix: unifiedEventsRef.current.getFormattedPrompt(),
                isAiIntent: false,
              },
            });
          }
          added.push({
            id: p.outer_exec_id,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: p.launch_command || p.program_key,
              output: p.banner || '',
              status: 'running',
              replHeader: {
                dialect: p.dialect,
                version: p.banner_version || null,
                program: p.program_key,
              },
            },
          });
          return [...prev, ...added];
        });

        const pendingAi = pendingAiOuterExecRef.current;
        if (pendingAi && pendingAi.execId === p.outer_exec_id && !pendingAi.reviewedOnReplEntry) {
          pendingAi.reviewedOnReplEntry = true;
          const bannerClean = stripTerminalEscapes(p.banner || '', false).trim();
          const replEntryOut = [
            bannerClean,
            p.prompt ? `[Active Interactive REPL: ${p.dialect} | Prompt: ${p.prompt}]` : '',
          ]
            .filter(Boolean)
            .join('\n');

          if (activeCopilotExecReqRef.current) {
            const reqId = activeCopilotExecReqRef.current;
            activeCopilotExecReqRef.current = null;
            window.dispatchEvent(
              new CustomEvent('aiterminal-copilot-exec-state', {
                detail: {
                  executionReqId: reqId,
                  phase: 'completed',
                  exitCode: 0,
                  durationMs: 0,
                  outputPreview: replEntryOut.slice(0, 800),
                },
              })
            );
          }

          triggerAiReviewRef.current(
            replEntryOut || `Entered ${p.dialect} interactive REPL (${p.prompt || '>'})`,
            pendingAi.command,
            pendingAi.goal,
            p.dialect
          );
        }
      }
      if (p.archived_transcript) {
        setBlocks((prev) => [
          ...prev,
          {
            id: `repl-canvas-archive-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              output: p.archived_transcript,
              status: 'info',
              replArchive: true,
              replDialect: p.dialect,
            },
          },
        ]);
      }
      if (p.mode === 'blocks') {
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 30);
      }
      unifiedEventsRef.current.scrollToBottom(true);
    });

    // Smart REPL statement lifecycle: mirrors Copilot / MCP statements as blocks and finalizes every block
    void bag.add<UnifiedReplStmtEvent>('unified-pty-repl-stmt', (p) => {
      if (p?.session_id !== sessionId) return;
      if (p.phase === 'started') {
        setReplSession((prev) => (prev ? { ...prev, runningExecId: p.exec_id } : prev));
        if (p.origin !== 'user' && p.origin !== 'ai') {
          setBlocks((prev) => {
            if (prev.some((b) => b.id === p.exec_id)) return prev;
            return [
              ...prev,
              {
                id: `${p.exec_id}-prompt`,
                type: 'user_prompt',
                timestamp: Date.now(),
                data: {
                  promptText: p.statement,
                  promptPrefix: p.prompt,
                  isAiIntent: false,
                  isAiExecutedCmd: true,
                  replStatement: true,
                  replDialect: replSessionRef.current?.dialect,
                  replOrigin: p.origin,
                },
              },
              {
                id: p.exec_id,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  output: '',
                  status: 'running',
                  command: p.statement,
                  replStatement: true,
                },
              },
            ];
          });
          unifiedEventsRef.current.scrollToBottom(true);
        }
        return;
      }
      const r = p.result;
      markUnifiedExecFinalized(p.exec_id);
      setReplSession((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          runningExecId: prev.runningExecId === p.exec_id ? null : prev.runningExecId,
          inContinuation: Boolean(r?.continuation),
          activePrompt: r?.prompt_after || prev.activePrompt,
          prompt: r && !r.continuation && r.prompt_after ? r.prompt_after : prev.prompt,
        };
      });
      if (r) {
        if (p.origin !== 'user' && p.origin !== 'ai' && isAutoLogEnabled()) {
          const originTag = p.origin === 'mcp' ? '[MCP]' : '[Copilot]';
          const statusNote = r.cancelled ? ' (Cancelled)' : r.error_line ? ' (Error)' : '';
          const promptPrefix = (p.prompt || '').trim();
          const logText = `[${new Date().toLocaleTimeString()}] ${originTag} ${promptPrefix ? `${promptPrefix} ` : ''}${p.statement}${statusNote} (${r.duration_ms}ms)\n${r.stdout_plain || ''}\n`;
          const { sessionName, sessionHost, sessionType } = unifiedEventsRef.current;
          appendSessionLog(
            sessionId,
            sessionName || sessionHost || sessionType,
            sessionHost,
            logText
          ).catch(ignoreNonFatal('useUnifiedPtyEvents'));
        }
        setBlocks((prev) =>
          prev.map((b) =>
            b.id === p.exec_id && b.type === 'command_output'
              ? {
                  ...b,
                  data: {
                    ...b.data,
                    output: r.stdout,
                    status: r.cancelled ? 'cancelled' : r.error_line ? 'error' : 'success',
                    executionTimeMs: r.duration_ms,
                    replMeta: {
                      rows: r.rows ?? null,
                      elapsed: r.elapsed ?? null,
                      errorLine: r.error_line ?? null,
                      pagerPartial: r.pager_partial,
                      continuation: r.continuation,
                      dialect: r.dialect,
                    },
                  },
                }
              : b
          )
        );
      }
    });

    // Unverified POSIX shell prompt (e.g. after `telnet` login): offer one-click smart blocks
    void bag.add<UnifiedShellOfferEvent>('unified-pty-shell-offer', (payload) => {
      if (payload?.session_id !== sessionId) return;
      setShellOfferPrompt(payload.prompt || '');
    });

    // Unsolicited background/detached PTY output while idle or archived raw-shell transcript
    void bag.add<UnifiedAsyncOutputEvent>('unified-pty-async-output', (payload) => {
      if (payload?.session_id !== sessionId) return;
      const { block_id, output, is_archive } = payload;
      if (!block_id || !output || !output.trim()) return;
      setBlocks((prev) => {
        const idx = prev.findIndex((b) => b && b.id === block_id);
        if (idx >= 0) {
          const updated = [...prev];
          updated[idx] = {
            ...updated[idx],
            data: {
              ...updated[idx].data,
              output,
            },
          };
          return updated;
        }
        return [
          ...prev,
          {
            id: block_id,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              output,
              status: 'info',
              isAsyncOutput: !is_archive,
              rawShellArchive: Boolean(is_archive),
            },
          },
        ];
      });
    });

    void bag.add<UnifiedSessionExitEvent>('unified-pty-exit', (payload) => {
      if (payload?.session_id !== sessionId) return;
      setUnifiedActive(false);
      setUnifiedAltScreen({ active: false });
      setReplSession(null);
      setShellOfferPrompt(null);
      setUnifiedPasswordHint(false);
      setUnifiedWaitingForInput(false);
      setManualPasswordMask(false);
      setUnifiedNestingDepth(0);
      setUnifiedShellStack([]);
      setUnifiedSessionChain('');
      if (unifiedEventsRef.current.sessionType === 'ssh' && !runningExecutionIdRef.current) {
        unifiedEventsRef.current.onUpdateSessionStatus?.('disconnected');
        setDisconnectReason(unifiedEventsRef.current.t('ssh_session_timed_out_reconnect'));
      }
    });

    return () => {
      rootCwdRef.current = '~';
      if (rafId !== null) cancelAnimationFrame(rafId);
      bag.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, setUnifiedActive, switchActiveHostHistory, syncRootCwdToSftp, markUnifiedExecFinalized]);
}
