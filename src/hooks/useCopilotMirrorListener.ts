import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { RiskLevel, Session, StreamBlock } from '../types';
import { appendSessionLog, isAutoLogEnabled } from '../utils/logging';
import type { useI18n } from '../utils/i18n';
import { ignoreNonFatal } from '../utils/errorHandling';

interface CopilotMirrorPayload {
  step_id?: string;
  session_id: string;
  command: string;
  explanation: string;
  risk_level: RiskLevel;
  approval_state: string;
  exit_code: number;
  duration_ms: number;
  output: string;
}

interface UseCopilotMirrorListenerOptions {
  sessionId: string;
  sessionType: Session['type'];
  sessionName?: string;
  sessionHost?: string;
  isActiveViewRef: React.MutableRefObject<boolean>;
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  scrollToBottom: (force?: boolean) => void;
  t: ReturnType<typeof useI18n>['t'];
}

/**
 * Subscribes to `copilot-mirror-terminal-block` events from Rust AI Copilot & Inbound MCP,
 * idempotently mirroring executed commands into the active terminal block stream and session log.
 */
export function useCopilotMirrorListener(opts: UseCopilotMirrorListenerOptions) {
  const {
    sessionId,
    sessionType,
    sessionName,
    sessionHost,
    isActiveViewRef,
    setBlocks,
    scrollToBottom,
    t,
  } = opts;

  const seenStepsRef = useRef<Set<string>>(new Set());
  const latestRef = useRef({
    sessionName,
    sessionHost,
    scrollToBottom,
    setBlocks,
    t,
  });
  latestRef.current = {
    sessionName,
    sessionHost,
    scrollToBottom,
    setBlocks,
    t,
  };

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<CopilotMirrorPayload>('copilot-mirror-terminal-block', (ev) => {
      if (disposed) return;
      const payload = ev.payload;
      if (!payload) return;
      const matchesSession = payload.session_id
        ? payload.session_id === sessionId
        : sessionType === 'local' && isActiveViewRef.current;
      if (!matchesSession) return;

      // Idempotency guard: ensure each Copilot/MCP execution step is mirrored at most once
      if (payload.step_id) {
        if (seenStepsRef.current.has(payload.step_id)) {
          return;
        }
        seenStepsRef.current.add(payload.step_id);
      }

      const {
        sessionName: curName,
        sessionHost: curHost,
        scrollToBottom: scrollFn,
        setBlocks: updateBlocks,
        t: translate,
      } = latestRef.current;

      const isMcpOrigin = Boolean(payload.explanation?.startsWith('[MCP:'));
      if (isAutoLogEnabled()) {
        const originTag = isMcpOrigin ? '[MCP]' : '[Copilot]';
        const logText = `[${new Date().toLocaleTimeString()}] ${originTag} $ ${payload.command} (Exit: ${payload.exit_code}, ${payload.duration_ms}ms)\n${payload.output || ''}\n`;
        appendSessionLog(
          sessionId,
          curName || curHost || sessionType,
          curHost,
          logText
        ).catch(ignoreNonFatal('useCopilotMirrorListener'));
      }

      const blockId = `copilot-mirror-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      updateBlocks((prev) => [
        ...prev,
        {
          id: `${blockId}-prompt`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: payload.command,
            promptPrefix: `[${isMcpOrigin ? translate('repl_origin_mcp') : translate('copilot_cmd_mirror_tag')}] $ `,
            isAiIntent: false,
          },
        },
        {
          id: blockId,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: payload.command,
            output: payload.output || '',
            exitCode: payload.exit_code,
            durationMs: payload.duration_ms,
            status: payload.exit_code === 0 ? 'success' : 'error',
          },
        },
      ]);
      scrollFn(true);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(ignoreNonFatal('useCopilotMirrorListener'));

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [sessionId, sessionType, isActiveViewRef]);
}
