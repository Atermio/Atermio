/**
 * Centralized error normalization and non-fatal error reporting helpers.
 * Eliminates untyped catch clauses and silent empty catch blocks across the frontend.
 */

export interface NonFatalErrorRecord {
  scope: string;
  message: string;
  timestamp: number;
}

const MAX_NON_FATAL_HISTORY = 100;
const recentNonFatalErrors: NonFatalErrorRecord[] = [];

const isTestRuntime = (): boolean => {
  try {
    return (
      typeof import.meta !== 'undefined' &&
      Boolean((import.meta as { env?: { MODE?: string; VITEST?: unknown } }).env?.VITEST ||
        (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test')
    );
  } catch {
    return false;
  }
};

/**
 * Safely converts an `unknown` thrown value into a human-readable error message.
 */
export function getErrorMessage(err: unknown, fallback = 'Unknown error'): string {
  if (typeof err === 'string') {
    return err.trim().length > 0 ? err : fallback;
  }
  if (err instanceof Error) {
    return err.message || err.name || fallback;
  }
  if (err !== null && typeof err === 'object') {
    const maybeRecord = err as { message?: unknown; error?: unknown };
    if (typeof maybeRecord.message === 'string' && maybeRecord.message.trim().length > 0) {
      return maybeRecord.message;
    }
    if (typeof maybeRecord.error === 'string' && maybeRecord.error.trim().length > 0) {
      return maybeRecord.error;
    }
    try {
      const json = JSON.stringify(err);
      if (json && json !== '{}') {
        return json;
      }
    } catch {
      return Object.prototype.toString.call(err);
    }
  }
  if (err === null || err === undefined) {
    return fallback;
  }
  try {
    const text = String(err);
    return text.trim().length > 0 ? text : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Records a handled non-fatal failure in a bounded diagnostic ring buffer and emits
 * a structured debug log outside unit test runs so failures are never silently swallowed.
 */
export function reportNonFatalError(scope: string, err?: unknown): void {
  const message = err === undefined ? 'Non-fatal operation skipped' : getErrorMessage(err);
  recentNonFatalErrors.push({
    scope,
    message,
    timestamp: Date.now(),
  });
  if (recentNonFatalErrors.length > MAX_NON_FATAL_HISTORY) {
    recentNonFatalErrors.splice(0, recentNonFatalErrors.length - MAX_NON_FATAL_HISTORY);
  }
  if (!isTestRuntime() && typeof console !== 'undefined' && typeof console.debug === 'function') {
    console.debug(`[AITerminal:${scope}]`, message);
  }
}

/**
 * Returns a typed Promise rejection handler for fire-and-forget async calls,
 * replacing silent promise rejection swallowing with scoped non-fatal diagnostics.
 */
export function ignoreNonFatal(scope: string): (err: unknown) => void {
  return (err: unknown) => {
    reportNonFatalError(scope, err);
  };
}

/**
 * Returns a snapshot of recent non-fatal diagnostic error records (newest last).
 */
export function getRecentNonFatalErrors(): readonly NonFatalErrorRecord[] {
  return recentNonFatalErrors.slice();
}

/**
 * Clears the in-memory non-fatal diagnostic ring buffer (primarily for tests).
 */
export function clearRecentNonFatalErrors(): void {
  recentNonFatalErrors.length = 0;
}
