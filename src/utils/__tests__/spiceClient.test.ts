// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  EmbeddedSpiceSession,
  FastSpiceWireReader,
  SpiceMouseInputController,
  isSpiceAuthError,
  isSpiceTlsMismatchError,
} from '../spiceClient';
import type { SpiceInputMainLike } from '../spiceClient';
import { Constants } from '@spice-project/spice-html5/src/enums.js';
import type { SpiceMiniData } from '@spice-project/spice-html5/src/spicemsg.js';

class MockWebSocket {
  static OPEN = 1;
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

  it('FastSpiceWireReader reassembles fragmented frames and multi-frame packets in linear O(N) order', () => {
    const sc = { state: 'ready' };
    const received: Array<{ header: unknown; bytes: number[] }> = [];
    let expectingBody = false;

    const reader = new FastSpiceWireReader(sc, (mb, savedHeader) => {
      const u8 = new Uint8Array(mb);
      if (!expectingBody) {
        const dv = new DataView(mb);
        const type = dv.getUint16(0, true);
        const size = dv.getUint32(2, true);
        expectingBody = true;
        // Mirrors SpiceConn.process_inbound: request(size) BEFORE save_header(hdr)
        reader.request(size);
        reader.save_header({ type, size });
      } else {
        received.push({ header: savedHeader, bytes: Array.from(u8) });
        expectingBody = false;
        reader.request(6);
        reader.save_header(undefined);
      }
    });
    reader.request(6);

    // Build two SPICE mini-header frames back-to-back:
    // Frame 1: type=304, len=10, bytes=[0..9]
    // Frame 2: type=104, len=4,  bytes=[200..203]
    const full = new Uint8Array(6 + 10 + 6 + 4);
    const dv = new DataView(full.buffer);
    dv.setUint16(0, 304, true);
    dv.setUint32(2, 10, true);
    for (let i = 0; i < 10; i++) full[6 + i] = i;
    dv.setUint16(16, 104, true);
    dv.setUint32(18, 4, true);
    full.set([200, 201, 202, 203], 22);

    // Feed in awkward 3-byte fragments across header and payload boundaries
    for (let off = 0; off < full.length; off += 3) {
      reader.inbound(full.slice(off, Math.min(off + 3, full.length)).buffer);
    }

    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({ header: { type: 304, size: 10 }, bytes: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });
    expect(received[1]).toEqual({ header: { type: 104, size: 4 }, bytes: [200, 201, 202, 203] });
    expect(reader.bufferedByteLength()).toBe(0);

    // Closing connection must drop incoming frames cleanly
    sc.state = 'closing';
    reader.inbound(full.buffer);
    expect(received).toHaveLength(2);
    expect(reader.bufferedByteLength()).toBe(0);
  });

  it('SpiceMouseInputController coalesces moves, flushes on MOTION_ACK, and force-flushes exact click coords before MousePress', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    // Simulate 0.5x CSS transform scale (640x360 visual box at left=100, top=50)
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 50,
      right: 740,
      bottom: 410,
      width: 640,
      height: 360,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    const sentMsgs: Array<{ type: number; data: DataView }> = [];
    const main: SpiceInputMainLike = {
      mouse_mode: Constants.SPICE_MOUSE_MODE_CLIENT,
      buttons_state: 0,
      inputs: {
        state: 'ready',
        waiting_for_ack: 0,
        send_msg: (msg: unknown) => {
          const mini = msg as SpiceMiniData;
          sentMsgs.push({ type: mini.type, data: new DataView(mini.data) });
        },
      },
    };

    const ctrl = new SpiceMouseInputController(canvas, () => main, () => true);

    // 1. Burst 5 rapid mousemoves in a single animation frame -> coalesced into 1 packet at final coords
    for (let i = 1; i <= 5; i++) {
      ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 100 + i * 20, clientY: 50 + i * 10 }));
    }
    expect(sentMsgs).toHaveLength(0);
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(16);

    expect(sentMsgs).toHaveLength(1);
    expect(sentMsgs[0].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_POSITION);
    // clientX = 200 -> (200-100)/640 * 1280 = 200; clientY = 100 -> (100-50)/360 * 720 = 100
    expect(sentMsgs[0].data.getUint32(0, true)).toBe(200);
    expect(sentMsgs[0].data.getUint32(4, true)).toBe(100);
    expect(main.inputs!.waiting_for_ack).toBe(1);

    // 2. Exhaust credit window (waiting_for_ack = 8): mousemove queues without sending,
    //    then SPICE_MSG_INPUTS_MOUSE_MOTION_ACK immediately flushes the resting position!
    main.inputs!.waiting_for_ack = 2 * Constants.SPICE_INPUT_MOTION_ACK_BUNCH;
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 300, clientY: 150 }));
    rafQueue.shift()!(32);
    expect(sentMsgs).toHaveLength(1); // Still held while credit window is full

    main.inputs!.waiting_for_ack -= Constants.SPICE_INPUT_MOTION_ACK_BUNCH;
    ctrl.onMotionAck();
    expect(sentMsgs).toHaveLength(2);
    expect(sentMsgs[1].data.getUint32(0, true)).toBe(400);
    expect(sentMsgs[1].data.getUint32(4, true)).toBe(200);

    // 3. Click-flush even when credit window is FULL: mousedown MUST send exact (x, y) BEFORE MousePress!
    main.inputs!.waiting_for_ack = 2 * Constants.SPICE_INPUT_MOTION_ACK_BUNCH;
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 580, clientY: 320 }));
    ctrl.handleMouseDown(new MouseEvent('mousedown', { clientX: 580, clientY: 320, button: 0 }));

    expect(sentMsgs).toHaveLength(4);
    expect(sentMsgs[2].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_POSITION);
    expect(sentMsgs[2].data.getUint32(0, true)).toBe(960);
    expect(sentMsgs[2].data.getUint32(4, true)).toBe(540);
    expect(sentMsgs[3].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_PRESS);
    expect(sentMsgs[3].data.getUint8(0)).toBe(Constants.SPICE_MOUSE_BUTTON_LEFT);
    expect(sentMsgs[3].data.getUint16(1, true)).toBe(1);

    // 4. Releasing button outside canvas cleanly releases held button on guest
    ctrl.handleWindowMouseUp(new MouseEvent('mouseup', { button: 0 }));
    expect(sentMsgs).toHaveLength(5);
    expect(sentMsgs[4].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_RELEASE);
    expect(sentMsgs[4].data.getUint8(0)).toBe(Constants.SPICE_MOUSE_BUTTON_LEFT);
    expect(sentMsgs[4].data.getUint16(1, true)).toBe(0);

    ctrl.dispose();
  });

  it('SpiceMouseInputController accumulates relative deltas without loss in SPICE_MOUSE_MODE_SERVER', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const sentMsgs: Array<{ type: number; data: DataView }> = [];
    const main: SpiceInputMainLike = {
      mouse_mode: Constants.SPICE_MOUSE_MODE_SERVER,
      buttons_state: 0,
      inputs: {
        state: 'ready',
        waiting_for_ack: 8, // Full window initially
        send_msg: (msg: unknown) => {
          const mini = msg as SpiceMiniData;
          sentMsgs.push({ type: mini.type, data: new DataView(mini.data) });
        },
      },
    };

    const ctrl = new SpiceMouseInputController(canvas, () => main, () => true);
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 100, clientY: 100 })); // anchor
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 130, clientY: 115 })); // +30, +15
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 110, clientY: 140 })); // -20, +25 => total +10, +40

    // Drain rAF while window full (held, not lost), then ACK arrives
    while (rafQueue.length > 0) rafQueue.shift()!(16);
    expect(sentMsgs).toHaveLength(0);

    main.inputs!.waiting_for_ack = 4;
    ctrl.onMotionAck();
    expect(sentMsgs).toHaveLength(1);
    expect(sentMsgs[0].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_MOTION);
    expect(sentMsgs[0].data.getInt32(0, true)).toBe(10);
    expect(sentMsgs[0].data.getInt32(4, true)).toBe(40);

    ctrl.dispose();
  });

  it('isolates multi-tab SPICE canvases, uses GPU drawImage for COPY_BITS without getImageData, preserves cursor vs playback, and sends Ctrl+Alt+Del cleanly', () => {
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

    const conn1 = (s1 as unknown as { conn: Record<string, unknown> }).conn as {
      process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
      display?: {
        surfaces?: Record<number, { canvas: HTMLCanvasElement & { context?: CanvasRenderingContext2D | null } }>;
        process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        delete_surface: (id: number) => void;
      };
      inputs?: { state: string; ws: MockWebSocket };
      cursor?: { ws: MockWebSocket };
      playback?: { ws: MockWebSocket };
    };
    const conn2 = (s2 as unknown as { conn: Record<string, unknown> }).conn as typeof conn1;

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

    // Verify GPU COPY_BITS calls drawImage directly without synchronous getImageData readback
    const drawImageSpy = vi.fn();
    const getImageDataSpy = vi.fn();
    conn1.display!.surfaces![0].canvas.context = {
      drawImage: drawImageSpy,
      getImageData: getImageDataSpy,
      save: vi.fn(),
      restore: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    // Build SpiceMsgDisplayCopyBits: surface_id(4) + box(top,left,bottom,right:16) + clip(type=0:1) + src_pos(x,y:8)
    const copyBuf = new ArrayBuffer(29);
    const cdv = new DataView(copyBuf);
    cdv.setUint32(0, 0, true); // surface_id
    cdv.setUint32(4, 40, true); // top
    cdv.setUint32(8, 20, true); // left
    cdv.setUint32(12, 240, true); // bottom (h=200)
    cdv.setUint32(16, 320, true); // right (w=300)
    cdv.setUint8(20, Constants.SPICE_CLIP_TYPE_NONE);
    cdv.setUint32(21, 10, true); // src_pos.x
    cdv.setUint32(25, 15, true); // src_pos.y

    expect(
      conn1.display!.process_channel_message({
        type: Constants.SPICE_MSG_DISPLAY_COPY_BITS,
        data: copyBuf,
      })
    ).toBe(true);
    expect(getImageDataSpy).not.toHaveBeenCalled();
    expect(drawImageSpy).toHaveBeenCalledWith(c1, 10, 15, 300, 200, 20, 40, 300, 200);

    // Send Ctrl+Alt+Del cleanly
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
