// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { SpiceEmbeddedView } from '../SpiceEmbeddedView';
import type { AiConfig, Session } from '../../types';

const mockInvoke = vi.fn();
const mockListen = vi.fn((..._args: unknown[]) => Promise.resolve(() => {}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => mockListen(...args),
}));

const mockStop = vi.fn();
const mockSendCad = vi.fn(() => true);
const mockSendLock = vi.fn(() => true);
const mockSendScancode = vi.fn(() => true);
let capturedSpiceOpts: {
  wsUrl: string;
  screenId: string;
  password?: string;
  onConnected?: () => void;
  onCanvasFocusChange?: (focused: boolean) => void;
  onSurfaceResize?: (w: number, h: number, canvas: HTMLCanvasElement) => void;
  onError?: (msg: string, kind: 'auth' | 'tls' | 'network' | 'protocol') => void;
} | null = null;

vi.mock('../../utils/spiceClient', () => ({
  EmbeddedSpiceSession: class MockEmbeddedSpiceSession {
    constructor(opts: NonNullable<typeof capturedSpiceOpts>) {
      capturedSpiceOpts = opts;
    }
    stop = mockStop;
    sendCtrlAltDel = mockSendCad;
    sendLockScreen = mockSendLock;
    sendAtScancode = mockSendScancode;
    isAgentConnected = () => false;
    hasClipboardSupport = () => false;
    syncHostClipboard = () => false;
    resizeGuest = () => false;
    capturePngDataUrl = () => null;
    focusCanvas = () => {};
  },
}));

const baseAiConfig: AiConfig = {
  enabled: false,
  providerId: 'openai',
  apiKey: '',
  baseUrl: '',
  model: '',
};

const baseSession: Session = {
  id: 'spice-test-1',
  name: 'SPICE: VM-201',
  type: 'spice',
  host: '127.0.0.1',
  port: 5900,
  jumpHost: 'root@10.0.2.201:22',
  active: true,
};

describe('SpiceEmbeddedView', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockInvoke.mockResolvedValue(null);
    mockListen.mockClear();
    mockStop.mockReset();
    mockSendCad.mockClear();
    mockSendLock.mockClear();
    mockSendScancode.mockClear();
    capturedSpiceOpts = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('auto-connects built-in SPICE canvas via local WS bridge without showing a setup form', async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === 'start_ws_tcp_bridge') {
        return Promise.resolve({
          ws_url: 'ws://127.0.0.1:41234',
          local_port: 41234,
          via_tunnel: true,
        });
      }
      return Promise.resolve(null);
    });

    const onStatus = vi.fn();
    const { container } = render(
      <SpiceEmbeddedView
        session={baseSession}
        aiConfig={baseAiConfig}
        onUpdateSessionStatus={onStatus}
      />
    );

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith(
        'start_ws_tcp_bridge',
        expect.objectContaining({
          sessionId: 'spice-test-1',
          host: '127.0.0.1',
          port: 5900,
          jumpHost: 'root@10.0.2.201:22',
        })
      );
    });

    await waitFor(() => {
      expect(capturedSpiceOpts).not.toBeNull();
    });
    expect(capturedSpiceOpts!.wsUrl).toBe('ws://127.0.0.1:41234');
    // Persistent SPICE screen mount node exists in DOM with NO intermediate host/port config inputs
    expect(document.getElementById(capturedSpiceOpts!.screenId)).not.toBeNull();
    expect(container.querySelectorAll('input').length).toBe(0);

    // Simulate SPICE server delivering primary surface
    const fakeCanvas = document.createElement('canvas');
    capturedSpiceOpts!.onConnected?.();
    capturedSpiceOpts!.onSurfaceResize?.(1280, 720, fakeCanvas);

    await waitFor(() => {
      expect(onStatus).toHaveBeenCalledWith('connected');
      expect(screen.getByText(/1280×720/)).toBeTruthy();
    });
  });

  it('prompts inline for SPICE password on authentication error and retries on submit', async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === 'start_ws_tcp_bridge') {
        return Promise.resolve({
          ws_url: 'ws://127.0.0.1:41235',
          local_port: 41235,
          via_tunnel: false,
        });
      }
      return Promise.resolve(null);
    });

    render(<SpiceEmbeddedView session={{ ...baseSession, jumpHost: undefined }} aiConfig={baseAiConfig} />);

    await waitFor(() => {
      expect(capturedSpiceOpts).not.toBeNull();
    });

    capturedSpiceOpts!.onError?.('Permission denied.', 'auth');

    const pwInput = await waitFor(() => {
      const el = document.querySelector('input[type="password"]') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(pwInput, { target: { value: 'spice-secret' } });
    fireEvent.submit(pwInput.closest('form')!);

    await waitFor(() => {
      expect(capturedSpiceOpts?.password).toBe('spice-secret');
    });
  });

  it('enforces uniform button height (h-6) and icon sizing (w-3.5 h-3.5) across the SPICE toolbar', async () => {
    mockInvoke.mockResolvedValue({
      ws_url: 'ws://127.0.0.1:41236',
      local_port: 41236,
      via_tunnel: true,
    });

    const onToggleFullscreen = vi.fn();
    const { container } = render(
      <SpiceEmbeddedView
        session={baseSession}
        aiConfig={baseAiConfig}
        onToggleTabFullscreen={onToggleFullscreen}
      />
    );

    await waitFor(() => {
      expect(capturedSpiceOpts).not.toBeNull();
    });
    capturedSpiceOpts!.onConnected?.();

    const actionBar = await waitFor(() => {
      const el = container.querySelector('[data-spice-toolbar-actions]');
      expect(el).not.toBeNull();
      return el!;
    });

    const buttons = Array.from(actionBar.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThanOrEqual(12);
    for (const btn of buttons) {
      expect(btn.className).toContain('h-6');
      const icon = btn.querySelector('svg');
      expect(icon).not.toBeNull();
      const cls = icon!.getAttribute('class') || '';
      expect(cls).toContain('w-3.5');
      expect(cls).toContain('h-3.5');
    }

    // Verify Lock Screen and Fullscreen toolbar actions invoke their respective handlers
    const lockBtn = buttons.find((b) => (b.getAttribute('title') || '').includes('Win+L'));
    expect(lockBtn).toBeDefined();
    fireEvent.click(lockBtn!);
    expect(mockSendLock).toHaveBeenCalledTimes(1);

    const fsBtn = buttons[buttons.length - 2];
    fireEvent.click(fsBtn);
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
  });
});
