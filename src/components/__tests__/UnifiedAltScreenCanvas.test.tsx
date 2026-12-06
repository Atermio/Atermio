// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, act } from '@testing-library/react';
import { UnifiedAltScreenCanvas } from '../UnifiedAltScreenCanvas';
import { setLanguage } from '../../utils/i18n';

const invokeMock = vi.fn();
const fitSpy = vi.fn();
const proposeDimensionsMock = vi.fn(() => ({ cols: 110, rows: 32 }));
const termWriteSpy = vi.fn();
const termFocusSpy = vi.fn();

let resizeObserverCallback: ((entries: unknown[]) => void) | null = null;

class MockResizeObserver {
  constructor(cb: (entries: unknown[]) => void) {
    resizeObserverCallback = cb;
  }
  observe() {}
  disconnect() {}
  unobserve() {}
}

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

vi.mock('../../utils/xtermLinks', () => ({
  createXtermLinkHandler: () => ({}),
  registerXtermUrlLinkProvider: () => ({ dispose: () => {} }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    proposeDimensions() {
      return proposeDimensionsMock();
    }
    fit() {
      fitSpy();
    }
  },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 110;
    rows = 32;
    options: Record<string, unknown> = {};
    modes = { bracketedPasteMode: false };
    buffer = {
      active: {
        baseY: 0,
        viewportY: 0,
        length: 32,
        cursorY: 0,
        getLine: () => ({ translateToString: () => '' }),
      },
    };
    loadAddon() {}
    open() {}
    write(data: string, cb?: () => void) {
      termWriteSpy(data);
      cb?.();
    }
    writeln(data: string) {
      termWriteSpy(data);
    }
    focus() {
      termFocusSpy();
    }
    scrollToBottom() {}
    scrollLines() {}
    hasSelection() {
      return false;
    }
    getSelection() {
      return '';
    }
    clearSelection() {}
    selectAll() {}
    clear() {}
    paste() {}
    attachCustomKeyEventHandler() {}
    onData() {
      return { dispose: () => {} };
    }
    dispose() {}
  },
}));

describe('UnifiedAltScreenCanvas hidden-tab & fullscreen TUI resync guards', () => {
  let hostWidth = 960;
  let hostHeight = 540;

  beforeEach(() => {
    vi.useFakeTimers();
    setLanguage('en-US');
    hostWidth = 960;
    hostHeight = 540;
    resizeObserverCallback = null;
    fitSpy.mockReset();
    termWriteSpy.mockReset();
    termFocusSpy.mockReset();
    proposeDimensionsMock.mockReset();
    proposeDimensionsMock.mockImplementation(() => ({ cols: 110, rows: 32 }));
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'unified_pty_get_alt_buffer') {
        return Promise.resolve({ data: '\x1b[?2026h\x1b[1;1Htop - 12:00:00\x1b[K\x1b[?2026l', seq: 2 });
      }
      return Promise.resolve(null);
    });

    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(performance.now()), 16)
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));

    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return hostWidth;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return hostHeight;
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('never shrinks xterm.js on 0x0 hidden tab ResizeObserver and resyncs top cleanly on tab return', async () => {
    const { rerender } = render(
      <UnifiedAltScreenCanvas
        sessionId="ssh-201"
        mode="native"
        isFullscreenTui={true}
        isActive={true}
      />
    );

    // Initial mount fit + resize settle
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(fitSpy).toHaveBeenCalled();

    // Simulate switching away to another tab: container collapses to display:none (0x0)
    fitSpy.mockClear();
    invokeMock.mockClear();
    hostWidth = 0;
    hostHeight = 0;
    proposeDimensionsMock.mockReturnValue({ cols: 12, rows: 4 });

    rerender(
      <UnifiedAltScreenCanvas
        sessionId="ssh-201"
        mode="native"
        isFullscreenTui={true}
        isActive={false}
      />
    );

    await act(async () => {
      resizeObserverCallback?.([]);
      await vi.advanceTimersByTimeAsync(300);
    });

    // Critical invariant: hidden tab MUST NOT fit() or push 12-col resize to backend PTY
    expect(fitSpy).not.toHaveBeenCalled();
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === 'unified_pty_resize')
    ).toBe(false);

    // Simulate switching back to this tab: real geometry restored
    hostWidth = 960;
    hostHeight = 540;
    proposeDimensionsMock.mockReturnValue({ cols: 110, rows: 32 });

    rerender(
      <UnifiedAltScreenCanvas
        sessionId="ssh-201"
        mode="native"
        isFullscreenTui={true}
        isActive={true}
      />
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    // Returning to active tab fits cleanly at full width and triggers authoritative top viewport resync
    expect(fitSpy).toHaveBeenCalled();
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === 'unified_pty_get_alt_buffer')
    ).toBe(true);
  });
});
