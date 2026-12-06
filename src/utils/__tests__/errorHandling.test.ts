import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearRecentNonFatalErrors,
  getErrorMessage,
  getRecentNonFatalErrors,
  ignoreNonFatal,
  reportNonFatalError,
} from '../errorHandling';

describe('errorHandling', () => {
  beforeEach(() => {
    clearRecentNonFatalErrors();
  });

  it('extracts readable messages from Error, string, object, circular, and nullish values', () => {
    expect(getErrorMessage(new Error('SSH timeout'))).toBe('SSH timeout');
    expect(getErrorMessage('Permission denied')).toBe('Permission denied');
    expect(getErrorMessage({ message: 'Vault locked' })).toBe('Vault locked');
    expect(getErrorMessage({ error: 'Invalid token' })).toBe('Invalid token');
    expect(getErrorMessage({ code: 500 })).toBe('{"code":500}');
    expect(getErrorMessage(null, 'Fallback')).toBe('Fallback');
    expect(getErrorMessage(undefined, 'Fallback')).toBe('Fallback');

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(getErrorMessage(circular)).toBe('[object Object]');
  });

  it('records scoped non-fatal errors in a bounded ring buffer and handles rejected promises', async () => {
    reportNonFatalError('storage.write', new Error('QuotaExceededError'));
    await Promise.reject(new Error('IPC channel closed')).catch(ignoreNonFatal('ipc.notify'));

    const entries = getRecentNonFatalErrors();
    expect(entries).toHaveLength(2);
    expect(entries[0].scope).toBe('storage.write');
    expect(entries[0].message).toBe('QuotaExceededError');
    expect(entries[1].scope).toBe('ipc.notify');
    expect(entries[1].message).toBe('IPC channel closed');

    for (let i = 0; i < 120; i++) {
      reportNonFatalError(`loop.${i}`, `err-${i}`);
    }
    const capped = getRecentNonFatalErrors();
    expect(capped).toHaveLength(100);
    expect(capped[capped.length - 1].scope).toBe('loop.119');
  });
});
