// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useBackgroundUpdater } from '../useBackgroundUpdater';
import {
  BACKGROUND_POLL_TICK_MS,
  STARTUP_CHECK_DELAY_MS,
  checkForUpdates,
  getSkippedUpdateVersion,
  recordUpdateCheckedAt,
  setSkippedUpdateVersion,
  setUpdateAutoCheck,
  setUpdateCheckIntervalHours,
  type UpdateInfo,
} from '../../utils/updater';

vi.mock('../../utils/updater', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/updater')>();
  return {
    ...actual,
    checkForUpdates: vi.fn(),
  };
});

const checkForUpdatesMock = vi.mocked(checkForUpdates);

function makeUpdateInfo(latestVersion: string, hasUpdate = true): UpdateInfo {
  return {
    hasUpdate,
    currentVersion: '0.1.0',
    latestVersion,
    releaseNotes: `Notes for ${latestVersion}`,
    downloadUrl: `https://example.com/Atermio_${latestVersion}_x64-setup.exe`,
    assetName: `Atermio_${latestVersion}_x64-setup.exe`,
    releasePageUrl: `https://github.com/Atermio/Atermio/releases/tag/v${latestVersion}`,
    isSimulated: false,
  };
}

describe('useBackgroundUpdater', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    checkForUpdatesMock.mockReset();
    setUpdateAutoCheck(true);
    setUpdateCheckIntervalHours(6);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defers startup check without blocking mount, shows pill + toast, and keeps pill after Later', async () => {
    checkForUpdatesMock.mockResolvedValueOnce(makeUpdateInfo('0.2.0'));

    const { result } = renderHook(() => useBackgroundUpdater());

    // Immediately on mount, no network check fires
    expect(checkForUpdatesMock).not.toHaveBeenCalled();
    expect(result.current.availableUpdate).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(STARTUP_CHECK_DELAY_MS + 100);
    });

    expect(checkForUpdatesMock).toHaveBeenCalledTimes(1);
    expect(result.current.availableUpdate?.latestVersion).toBe('0.2.0');
    expect(result.current.showToast).toBe(true);

    // Dismissing toast ("Later") hides toast while keeping the top-bar pill active
    act(() => {
      result.current.dismissToast();
    });
    expect(result.current.showToast).toBe(false);
    expect(result.current.availableUpdate?.latestVersion).toBe('0.2.0');
  });

  it('respects skipped versions and re-surfaces when a strictly newer release appears', async () => {
    setSkippedUpdateVersion('0.2.0');
    checkForUpdatesMock.mockResolvedValueOnce(makeUpdateInfo('0.2.0'));

    const { result } = renderHook(() => useBackgroundUpdater());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STARTUP_CHECK_DELAY_MS + 100);
    });

    expect(result.current.availableUpdate).toBeNull();
    expect(result.current.showToast).toBe(false);

    // Advance past periodic interval; a newer 0.2.1 release breaks through skip
    recordUpdateCheckedAt(Date.now() - 7 * 3_600_000);
    checkForUpdatesMock.mockResolvedValueOnce(makeUpdateInfo('0.2.1'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_TICK_MS);
    });

    expect(result.current.availableUpdate?.latestVersion).toBe('0.2.1');
    expect(result.current.showToast).toBe(true);

    // Skip 0.2.1 persists and hides both toast & pill
    act(() => {
      result.current.skipCurrentUpdate();
    });
    expect(getSkippedUpdateVersion()).toBe('0.2.1');
    expect(result.current.availableUpdate).toBeNull();
    expect(result.current.showToast).toBe(false);
  });

  it('silently ignores network failures and respects auto-check disabled toggle', async () => {
    checkForUpdatesMock.mockResolvedValueOnce({
      hasUpdate: false,
      currentVersion: '0.1.0',
      latestVersion: '0.1.0',
      releaseNotes: '',
      error: 'Network offline',
    });

    const { result, unmount } = renderHook(() => useBackgroundUpdater());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STARTUP_CHECK_DELAY_MS + 100);
    });
    expect(result.current.availableUpdate).toBeNull();
    expect(result.current.showToast).toBe(false);
    unmount();

    checkForUpdatesMock.mockReset();
    setUpdateAutoCheck(false);
    renderHook(() => useBackgroundUpdater());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STARTUP_CHECK_DELAY_MS + 100);
    });
    expect(checkForUpdatesMock).not.toHaveBeenCalled();
  });
});
