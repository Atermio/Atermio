// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { useTauriEvent, createSafeTauriListenerBag } from '../useTauriEvent';

type ListenerCallback = (event: { payload: unknown }) => void;

let pendingResolvers: Array<{
  eventName: string;
  cb: ListenerCallback;
  resolve: (unlisten: () => void) => void;
}> = [];

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn((eventName: string, cb: ListenerCallback) => {
    return new Promise<() => void>((resolve) => {
      pendingResolvers.push({ eventName, cb, resolve });
    });
  }),
}));

describe('useTauriEvent & createSafeTauriListenerBag', () => {
  beforeEach(() => {
    pendingResolvers = [];
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('invokes unlisten immediately when unmounted before listen() resolves (zero listener leak)', async () => {
    const received: string[] = [];
    function Harness() {
      useTauriEvent<string>('test-evt', (payload) => received.push(payload));
      return null;
    }

    const { unmount } = render(<Harness />);
    expect(pendingResolvers).toHaveLength(1);

    // Unmount BEFORE Tauri's async listen() promise finishes resolving
    unmount();

    const unlistenSpy = vi.fn();
    await act(async () => {
      pendingResolvers[0].resolve(unlistenSpy);
      await Promise.resolve();
    });

    expect(unlistenSpy).toHaveBeenCalledTimes(1);

    // Even if a stray event fires after unmount, handler must NOT execute
    pendingResolvers[0].cb({ payload: 'stale-event' });
    expect(received).toEqual([]);
  });

  it('delivers payloads while mounted and cleans up on unmount', async () => {
    const received: number[] = [];
    function Harness({ enabled }: { enabled: boolean }) {
      useTauriEvent<number>('counter-evt', (n) => received.push(n), { enabled });
      return null;
    }

    const { rerender } = render(<Harness enabled={true} />);
    expect(pendingResolvers).toHaveLength(1);
    const unlistenSpy = vi.fn();

    await act(async () => {
      pendingResolvers[0].resolve(unlistenSpy);
      await Promise.resolve();
    });

    pendingResolvers[0].cb({ payload: 42 });
    expect(received).toEqual([42]);

    // Toggling enabled to false must clean up active listener
    rerender(<Harness enabled={false} />);
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it('createSafeTauriListenerBag disposes both active and in-flight listeners cleanly', async () => {
    const bag = createSafeTauriListenerBag('test-bag');
    const seen: string[] = [];

    const p1 = bag.add<string>('evt-1', (v) => seen.push(v));
    const p2 = bag.add<string>('evt-2', (v) => seen.push(v));
    expect(pendingResolvers).toHaveLength(2);

    const unlisten1 = vi.fn();
    const unlisten2 = vi.fn();

    // Resolve first before dispose
    pendingResolvers[0].resolve(unlisten1);
    await p1;
    pendingResolvers[0].cb({ payload: 'ok-1' });
    expect(seen).toEqual(['ok-1']);

    // Dispose while second is still pending
    bag.dispose();
    expect(bag.isDisposed()).toBe(true);
    expect(unlisten1).toHaveBeenCalledTimes(1);

    // Second resolves late -> must immediately unlisten and ignore payloads
    pendingResolvers[1].resolve(unlisten2);
    await p2;
    expect(unlisten2).toHaveBeenCalledTimes(1);
    pendingResolvers[1].cb({ payload: 'late-2' });
    expect(seen).toEqual(['ok-1']);
  });
});
