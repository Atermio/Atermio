import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BACKGROUND_ERROR_RETRY_MS,
  BACKGROUND_POLL_TICK_MS,
  STARTUP_CHECK_DELAY_MS,
  UPDATE_PREFS_UPDATED_EVENT,
  checkForUpdates,
  getLastUpdateCheckedAt,
  getSkippedUpdateVersion,
  getUpdateAutoCheck,
  getUpdateCheckIntervalHours,
  isUpdateVersionSkipped,
  setSkippedUpdateVersion,
  shouldRunPeriodicUpdateCheck,
  shouldRunStartupUpdateCheck,
  type UpdateInfo,
} from '../utils/updater';

export interface BackgroundUpdaterState {
  /** Non-null only when a strictly newer, non-skipped release is available. */
  availableUpdate: UpdateInfo | null;
  /** True when the one-time soft corner notification card should be shown. */
  showToast: boolean;
  /** Hides the corner card for the current session while keeping the top-bar pill visible. */
  dismissToast: () => void;
  /** Persists the current latest version as skipped, hiding both card and top-bar pill. */
  skipCurrentUpdate: () => void;
  /** Synchronizes manual check results from `UpdateModal` into global indicator state. */
  syncCheckResult: (info: UpdateInfo) => void;
}

type IdleHandle = number;

function scheduleIdle(cb: () => void): { cancel: () => void } {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    const id: IdleHandle = window.requestIdleCallback(cb, { timeout: 2000 });
    return {
      cancel: () => {
        if (typeof window.cancelIdleCallback === 'function') {
          window.cancelIdleCallback(id);
        }
      },
    };
  }
  const timer = window.setTimeout(cb, 50);
  return { cancel: () => window.clearTimeout(timer) };
}

/**
 * Non-blocking startup & periodic background update checker.
 * - Never delays first paint, window visibility, PTY spawn, or SSH auto-reconnect.
 * - Silently ignores network/firewall/rate-limit errors during background checks.
 * - Respects user auto-check toggle, interval (sleep/wake resilient), and skipped version.
 */
export function useBackgroundUpdater(): BackgroundUpdaterState {
  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo | null>(null);
  const [showToast, setShowToast] = useState<boolean>(false);

  const mountedRef = useRef<boolean>(true);
  const lastErrorAtRef = useRef<number>(0);
  const toastDismissedVersionRef = useRef<string | null>(null);
  const availableUpdateRef = useRef<UpdateInfo | null>(null);
  availableUpdateRef.current = availableUpdate;

  const applyCheckResult = useCallback((info: UpdateInfo, allowToast: boolean) => {
    if (!mountedRef.current || info.isSimulated) return;
    if (info.error) return;

    if (!info.hasUpdate) {
      setAvailableUpdate(null);
      setShowToast(false);
      return;
    }

    const skipped = getSkippedUpdateVersion();
    if (isUpdateVersionSkipped(info.latestVersion, skipped)) {
      setAvailableUpdate(null);
      setShowToast(false);
      return;
    }

    setAvailableUpdate(info);
    if (allowToast && toastDismissedVersionRef.current !== info.latestVersion) {
      setShowToast(true);
    }
  }, []);

  const runSilentCheck = useCallback(
    async (mode: 'startup' | 'periodic') => {
      const now = Date.now();
      const autoCheck = getUpdateAutoCheck();
      const intervalHours = getUpdateCheckIntervalHours();
      const lastCheckedAt = getLastUpdateCheckedAt();

      const due =
        mode === 'startup'
          ? shouldRunStartupUpdateCheck(now, lastCheckedAt, autoCheck)
          : shouldRunPeriodicUpdateCheck(now, lastCheckedAt, autoCheck, intervalHours);
      if (!due) return;

      if (lastErrorAtRef.current > 0 && now - lastErrorAtRef.current < BACKGROUND_ERROR_RETRY_MS) {
        return;
      }

      try {
        const info = await checkForUpdates(undefined, false);
        if (!mountedRef.current) return;
        if (info.error) {
          lastErrorAtRef.current = Date.now();
          return;
        }
        lastErrorAtRef.current = 0;
        applyCheckResult(info, true);
      } catch {
        lastErrorAtRef.current = Date.now();
      }
    },
    [applyCheckResult]
  );

  const dismissToast = useCallback(() => {
    if (availableUpdateRef.current?.latestVersion) {
      toastDismissedVersionRef.current = availableUpdateRef.current.latestVersion;
    }
    setShowToast(false);
  }, []);

  const skipCurrentUpdate = useCallback(() => {
    const version = availableUpdateRef.current?.latestVersion;
    if (version) {
      toastDismissedVersionRef.current = version;
      setSkippedUpdateVersion(version);
    }
    setShowToast(false);
    setAvailableUpdate(null);
  }, []);

  const syncCheckResult = useCallback(
    (info: UpdateInfo) => {
      applyCheckResult(info, false);
    },
    [applyCheckResult]
  );

  useEffect(() => {
    mountedRef.current = true;
    let cancelIdle: (() => void) | null = null;

    // Defer startup check well past initial paint / PTY spawn / vault hydration
    const startupTimer = window.setTimeout(() => {
      if (!mountedRef.current) return;
      const idle = scheduleIdle(() => {
        if (mountedRef.current) {
          void runSilentCheck('startup');
        }
      });
      cancelIdle = idle.cancel;
    }, STARTUP_CHECK_DELAY_MS);

    // Sleep/wake-resilient periodic tick: inspects elapsed wall-clock time every 30 min
    const periodicTimer = window.setInterval(() => {
      void runSilentCheck('periodic');
    }, BACKGROUND_POLL_TICK_MS);

    // Gentle catch-up check when returning to the window after long sleep/idle
    const handleWakeCheck = () => {
      if (document.visibilityState === 'visible') {
        void runSilentCheck('periodic');
      }
    };
    window.addEventListener('focus', handleWakeCheck);
    document.addEventListener('visibilitychange', handleWakeCheck);

    // Keep indicator synchronized when settings or skip state change
    const handlePrefsChange = () => {
      const current = availableUpdateRef.current;
      if (current && isUpdateVersionSkipped(current.latestVersion, getSkippedUpdateVersion())) {
        setAvailableUpdate(null);
        setShowToast(false);
      }
    };
    window.addEventListener(UPDATE_PREFS_UPDATED_EVENT, handlePrefsChange);

    return () => {
      mountedRef.current = false;
      window.clearTimeout(startupTimer);
      if (cancelIdle) cancelIdle();
      window.clearInterval(periodicTimer);
      window.removeEventListener('focus', handleWakeCheck);
      document.removeEventListener('visibilitychange', handleWakeCheck);
      window.removeEventListener(UPDATE_PREFS_UPDATED_EVENT, handlePrefsChange);
    };
  }, [runSilentCheck]);

  return {
    availableUpdate,
    showToast,
    dismissToast,
    skipCurrentUpdate,
    syncCheckResult,
  };
}
