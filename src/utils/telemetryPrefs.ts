import { reportNonFatalError } from './errorHandling';

export const TELEMETRY_ENABLED_KEY = 'atermio_telemetry_enabled';
export const TELEMETRY_PREFS_UPDATED_EVENT = 'atermio-telemetry-prefs-updated';

/**
 * Reads the global bottom-status-bar telemetry toggle (enabled by default).
 * Uses safe storage access so Node/Vitest and restricted webviews never throw.
 */
export function isTelemetryEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const raw = localStorage.getItem(TELEMETRY_ENABLED_KEY);
    return raw === null ? true : raw !== 'false';
  } catch {
    return true;
  }
}

/**
 * Persists the global bottom-status-bar telemetry toggle and broadcasts a live event
 * so already-open terminal panes enable or tear down background metrics immediately.
 */
export function setTelemetryEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(TELEMETRY_ENABLED_KEY, enabled ? 'true' : 'false');
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(TELEMETRY_PREFS_UPDATED_EVENT, { detail: { enabled } })
      );
    }
  } catch (nonFatalErr) {
    reportNonFatalError('telemetryPrefs', nonFatalErr);
  }
}
