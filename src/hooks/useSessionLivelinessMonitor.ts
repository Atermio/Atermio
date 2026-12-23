import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Session } from '../types';
import type { useI18n } from '../utils/i18n';
import { ignoreNonFatal } from '../utils/errorHandling';

interface UseSessionLivelinessMonitorOptions {
  isActive: boolean;
  sessionId: string;
  sessionType: Session['type'];
  connectionStatus: Session['connectionStatus'];
  isExecuting: boolean;
  loginPromptStage: string;
  isPasswordConfiguredRef: React.MutableRefObject<boolean>;
  setRuntimePassword: React.Dispatch<React.SetStateAction<string>>;
  setDisconnectReason: React.Dispatch<React.SetStateAction<string | null>>;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  notifySessionTimeoutInTerminal: (reason: string) => void;
  t: ReturnType<typeof useI18n>['t'];
}

/**
 * Periodically verifies backend transport liveliness for active idle SSH, Telnet, and Serial
 * sessions, marking the tab as disconnected and logging an explanatory notice if the remote drops.
 */
export function useSessionLivelinessMonitor(opts: UseSessionLivelinessMonitorOptions) {
  const {
    isActive,
    sessionId,
    sessionType,
    connectionStatus,
    isExecuting,
    loginPromptStage,
    isPasswordConfiguredRef,
    setRuntimePassword,
    setDisconnectReason,
    onUpdateSessionStatus,
    notifySessionTimeoutInTerminal,
    t,
  } = opts;

  const callbacksRef = useRef({
    setRuntimePassword,
    setDisconnectReason,
    onUpdateSessionStatus,
    notifySessionTimeoutInTerminal,
    t,
  });
  callbacksRef.current = {
    setRuntimePassword,
    setDisconnectReason,
    onUpdateSessionStatus,
    notifySessionTimeoutInTerminal,
    t,
  };

  useEffect(() => {
    if (
      !isActive ||
      (sessionType !== 'telnet' && sessionType !== 'ssh' && sessionType !== 'serial') ||
      connectionStatus !== 'connected' ||
      isExecuting ||
      loginPromptStage !== 'idle'
    ) {
      return;
    }

    let cancelled = false;
    const timer = setInterval(() => {
      invoke<boolean>('check_session_alive', { sessionId, sessionType })
        .then((alive) => {
          if (cancelled || alive) return;
          const {
            setRuntimePassword: clearRuntimePwd,
            setDisconnectReason: updateDisconnectReason,
            onUpdateSessionStatus: updateStatus,
            notifySessionTimeoutInTerminal: notifyTimeout,
            t: translate,
          } = callbacksRef.current;
          if (!isPasswordConfiguredRef.current) {
            clearRuntimePwd('');
          }
          updateStatus?.('error');
          const reason =
            sessionType === 'telnet'
              ? translate('telnet_closed_by_remote')
              : sessionType === 'serial'
                ? translate('serial_disconnected')
                : translate('ssh_session_timed_out_reconnect');
          updateDisconnectReason(reason);
          notifyTimeout(reason);
        })
        .catch(ignoreNonFatal('useSessionLivelinessMonitor'));
    }, 3000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    isActive,
    sessionId,
    sessionType,
    connectionStatus,
    isExecuting,
    loginPromptStage,
    isPasswordConfiguredRef,
  ]);
}
