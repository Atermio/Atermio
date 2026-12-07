// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  EmbeddedSpiceSession,
  isSpiceAuthError,
  isSpiceTlsMismatchError,
} from '../spiceClient';
import { Constants } from '@spice-project/spice-html5/src/enums.js';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  public url: string;
  public protocol: string;
  public binaryType: BinaryType = 'arraybuffer';
  public readyState = 1;
  public sent: ArrayBuffer[] = [];
  public closed = false;
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string, protocol = '') {
    this.url = url;
    this.protocol = protocol;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  send(data: ArrayBuffer) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }

  emit(type: string, ev: unknown) {
    for (const cb of this.listeners.get(type) ?? []) {
      cb.call(this, ev);
    }
  }
}

describe('spiceClient helpers & EmbeddedSpiceSession', () => {
  const origWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
    document.body.innerHTML = '';
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWebSocket;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('classifies SPICE authentication and TLS-only protocol errors accurately', () => {
    expect(isSpiceAuthError('Permission denied.')).toBe(true);
    expect(isSpiceAuthError('Bad password.')).toBe(true);
    expect(isSpiceAuthError('Error: reply link error 7')).toBe(true);
    expect(isSpiceAuthError('Connection refused.')).toBe(false);

    expect(isSpiceTlsMismatchError('Error: magic mismatch: \x16\x03\x03\x00')).toBe(true);
    expect(isSpiceTlsMismatchError('Unexpected protocol mismatch.')).toBe(true);
    expect(isSpiceTlsMismatchError('Permission denied.')).toBe(false);
  });

  it('isolates multi-tab SPICE canvases, preserves cursor vs playback channels, and sends Ctrl+Alt+Del cleanly', () => {
    const screen1 = document.createElement('div');
    screen1.id = 'spice-screen-tab-1';
    const screen2 = document.createElement('div');
    screen2.id = 'spice-screen-tab-2';
    document.body.append(screen1, screen2);

    const resize1 = vi.fn();
    const resize2 = vi.fn();
    let viewOnly1 = false;

    const s1 = new EmbeddedSpiceSession({
      wsUrl: 'ws://127.0.0.1:40001',
      screenId: screen1.id,
      password: '',
      isViewOnly: () => viewOnly1,
      onSurfaceResize: resize1,
    });
    const s2 = new EmbeddedSpiceSession({
      wsUrl: 'ws://127.0.0.1:40002',
      screenId: screen2.id,
      password: '',
      isViewOnly: () => false,
      onSurfaceResize: resize2,
    });

    // Access internal patched connection for deterministic channel dispatch verification
    const conn1 = (s1 as unknown as { conn: Record<string, unknown> }).conn as {
      process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
      display?: {
        process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        delete_surface: (id: number) => void;
      };
      inputs?: { state: string; ws: MockWebSocket };
      cursor?: { ws: MockWebSocket };
      playback?: { ws: MockWebSocket };
    };
    const conn2 = (s2 as unknown as { conn: Record<string, unknown> }).conn as typeof conn1;

    // Dispatch CHANNELS_LIST containing DISPLAY(0), INPUTS(0), CURSOR(0), PLAYBACK(0), and USBREDIR(9)
    const buildChannelsList = () => {
      const buf = new ArrayBuffer(4 + 5 * 2);
      const dv = new DataView(buf);
      dv.setUint32(0, 5, true);
      const pairs: Array<[number, number]> = [
        [Constants.SPICE_CHANNEL_DISPLAY, 0],
        [Constants.SPICE_CHANNEL_INPUTS, 0],
        [Constants.SPICE_CHANNEL_CURSOR, 0],
        [Constants.SPICE_CHANNEL_PLAYBACK, 0],
        [9, 0], // USBREDIR (unimplemented — must be skipped cleanly)
      ];
      pairs.forEach(([type, id], idx) => {
        dv.setUint8(4 + idx * 2, type);
        dv.setUint8(4 + idx * 2 + 1, id);
      });
      return buf;
    };

    conn1.process_channel_message({
      type: Constants.SPICE_MSG_MAIN_CHANNELS_LIST,
      data: buildChannelsList(),
    });
    conn2.process_channel_message({
      type: Constants.SPICE_MSG_MAIN_CHANNELS_LIST,
      data: buildChannelsList(),
    });

    // Upstream bug regression: PLAYBACK must NOT overwrite CURSOR
    expect(conn1.cursor).toBeDefined();
    expect(conn1.playback).toBeDefined();
    expect(conn1.cursor).not.toBe(conn1.playback);

    // Create primary surface_id=0 in BOTH sessions simultaneously
    const buildSurfaceCreate = (w: number, h: number) => {
      const buf = new ArrayBuffer(20);
      const dv = new DataView(buf);
      dv.setUint32(0, 0, true); // surface_id = 0
      dv.setUint32(4, w, true);
      dv.setUint32(8, h, true);
      dv.setUint32(12, Constants.SPICE_SURFACE_FMT_32_xRGB, true);
      dv.setUint32(16, Constants.SPICE_SURFACE_FLAGS_PRIMARY, true);
      return buf;
    };

    conn1.display!.process_channel_message({
      type: Constants.SPICE_MSG_DISPLAY_SURFACE_CREATE,
      data: buildSurfaceCreate(1280, 720),
    });
    conn2.display!.process_channel_message({
      type: Constants.SPICE_MSG_DISPLAY_SURFACE_CREATE,
      data: buildSurfaceCreate(1024, 768),
    });

    const c1 = screen1.querySelector('canvas');
    const c2 = screen2.querySelector('canvas');
    expect(c1).not.toBeNull();
    expect(c2).not.toBeNull();
    expect(c1!.id).toBe('spice-screen-tab-1_surface_0');
    expect(c2!.id).toBe('spice-screen-tab-2_surface_0');
    expect(resize1).toHaveBeenCalledWith(1280, 720, c1);
    expect(resize2).toHaveBeenCalledWith(1024, 768, c2);

    // Send Ctrl+Alt+Del cleanly (upstream sendCtrlAltDel crashed with ReferenceError: sc is not defined)
    conn1.inputs!.state = 'ready';
    const beforeSent = conn1.inputs!.ws.sent.length;
    expect(s1.sendCtrlAltDel()).toBe(true);
    expect(conn1.inputs!.ws.sent.length).toBe(beforeSent + 6);

    // View-only mode must block key forwarding
    viewOnly1 = true;
    const beforeKey = conn1.inputs!.ws.sent.length;
    c1!.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 65, bubbles: true }));
    expect(conn1.inputs!.ws.sent.length).toBe(beforeKey);

    // Stopping session 1 must NOT delete session 2's surface canvas
    s1.stop();
    expect(screen1.querySelector('canvas')).toBeNull();
    expect(screen2.querySelector('canvas')).toBe(c2);

    s2.stop();
    expect(screen2.querySelector('canvas')).toBeNull();
  });
});
