import { useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Session, StreamBlock } from '../types';
import type { useI18n } from '../utils/i18n';
import { useTauriEvent } from './useTauriEvent';

interface UseDeviceEventListenersOptions {
  sessionId: string;
  sessionType: Session['type'];
  inputRef: React.RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  setSetupPromptLabel: React.Dispatch<React.SetStateAction<string>>;
  setLoginPromptStage: (
    stage: 'idle' | 'need_user' | 'need_password' | 'need_setup_input'
  ) => void;
  setRemoteHostname: React.Dispatch<React.SetStateAction<string>>;
  setIsInputFocused: React.Dispatch<React.SetStateAction<boolean>>;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  notifySessionTimeoutInTerminal: (reason: string, force?: boolean) => void;
  scrollToBottom: (force?: boolean) => void;
  t: ReturnType<typeof useI18n>['t'];
}

/**
 * Subscribes to asynchronous Serial / Telnet device backend events (`device-unsolicited-output`,
 * `device-need-input`, `device-ready`, and `device-disconnected`) via race-free `useTauriEvent`
 * without tearing down listeners when render callbacks change.
 */
export function useDeviceEventListeners(opts: UseDeviceEventListenersOptions) {
  const {
    sessionId,
    sessionType,
    inputRef,
    setBlocks,
    setSetupPromptLabel,
    setLoginPromptStage,
    setRemoteHostname,
    setIsInputFocused,
    onUpdateSessionStatus,
    notifySessionTimeoutInTerminal,
    scrollToBottom,
    t,
  } = opts;

  const callbacksRef = useRef({
    setBlocks,
    setSetupPromptLabel,
    setLoginPromptStage,
    setRemoteHostname,
    setIsInputFocused,
    onUpdateSessionStatus,
    notifySessionTimeoutInTerminal,
    scrollToBottom,
    t,
  });
  callbacksRef.current = {
    setBlocks,
    setSetupPromptLabel,
    setLoginPromptStage,
    setRemoteHostname,
    setIsInputFocused,
    onUpdateSessionStatus,
    notifySessionTimeoutInTerminal,
    scrollToBottom,
    t,
  };

  const isDeviceSession = sessionType === 'serial' || sessionType === 'telnet';

  useTauriEvent<{ session_id: string; lines: string[] }>(
    'device-unsolicited-output',
    (p) => {
      if (!p || p.session_id !== sessionId || !p.lines || p.lines.length === 0) return;
      const filteredLines = p.lines.filter((line) => line.trim().length > 0);
      if (filteredLines.length === 0) return;
      const text = filteredLines.join('\n');
      const { setBlocks: updateBlocks, scrollToBottom: scrollFn } = callbacksRef.current;
      updateBlocks((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.type === 'command_output' && last.id.startsWith('dev-async-')) {
          const prevOut = last.data.output || '';
          const merged = prevOut ? `${prevOut}\n${text}` : text;
          return [
            ...prev.slice(0, -1),
            {
              ...last,
              data: {
                ...last.data,
                output: merged,
              },
            },
          ];
        }
        return [
          ...prev,
          {
            id: `dev-async-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: text,
              status: 'info',
            },
          },
        ];
      });
      scrollFn(true);
    },
    { enabled: isDeviceSession, scope: 'useDeviceEventListeners' }
  );

  useTauriEvent<{ session_id: string; id: number; prompt: string; kind: string }>(
    'device-need-input',
    (p) => {
      if (!p || p.session_id !== sessionId) return;
      if (p.kind === 'anykey') {
        invoke('send_telnet_input', { sessionId, input: '\r' }).catch((err) =>
          console.warn('Failed sending auto-ENTER for device anykey prompt:', err)
        );
        return;
      }
      const {
        setSetupPromptLabel: updatePromptLabel,
        setLoginPromptStage: updateStage,
        setIsInputFocused: updateFocused,
        scrollToBottom: scrollFn,
      } = callbacksRef.current;
      updatePromptLabel(p.prompt);
      if (p.kind === 'password') {
        updateStage('need_password');
      } else if (p.kind === 'login') {
        updateStage('need_user');
      } else {
        updateStage('need_setup_input');
      }
      scrollFn(true);
      setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
        updateFocused(true);
      }, 40);
    },
    { enabled: isDeviceSession, scope: 'useDeviceEventListeners' }
  );

  useTauriEvent<{ session_id: string; prompt: string }>(
    'device-ready',
    (p) => {
      if (!p || p.session_id !== sessionId) return;
      const {
        setRemoteHostname: updateHostname,
        setLoginPromptStage: updateStage,
        setSetupPromptLabel: updatePromptLabel,
        onUpdateSessionStatus: updateStatus,
      } = callbacksRef.current;
      if (p.prompt) {
        updateHostname(p.prompt);
      }
      updateStage('idle');
      updatePromptLabel('');
      updateStatus?.('connected');
    },
    { enabled: isDeviceSession, scope: 'useDeviceEventListeners' }
  );

  useTauriEvent<{ session_id: string; reason?: string }>(
    'device-disconnected',
    (p) => {
      if (!p || p.session_id !== sessionId) return;
      const {
        setLoginPromptStage: updateStage,
        setSetupPromptLabel: updatePromptLabel,
        notifySessionTimeoutInTerminal: notifyTimeout,
        t: translate,
      } = callbacksRef.current;
      const fallbackReason =
        sessionType === 'serial' ? translate('serial_disconnected') : translate('telnet_closed_by_remote');
      const reason = (p.reason || '').trim() || fallbackReason;
      updateStage('idle');
      updatePromptLabel('');
      notifyTimeout(reason, true);
    },
    { enabled: isDeviceSession, scope: 'useDeviceEventListeners' }
  );
}
