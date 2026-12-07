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

    const full = new Uint8Array(6 + 10 + 6 + 4);
    const dv = new DataView(full.buffer);
    dv.setUint16(0, 304, true);
    dv.setUint32(2, 10, true);
    for (let i = 0; i < 10; i++) full[6 + i] = i;
    dv.setUint16(16, 104, true);
    dv.setUint32(18, 4, true);
    full.set([200, 201, 202, 203], 22);

    for (let off = 0; off < full.length; off += 3) {
      reader.inbound(full.slice(off, Math.min(off + 3, full.length)).buffer);
    }

    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({ header: { type: 304, size: 10 }, bytes: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });
    expect(received[1]).toEqual({ header: { type: 104, size: 4 }, bytes: [200, 201, 202, 203] });
    expect(reader.bufferedByteLength()).toBe(0);

    sc.state = 'closing';
    reader.inbound(full.buffer);
    expect(received).toHaveLength(2);
    expect(reader.bufferedByteLength()).toBe(0);
  });

  it('SpiceMouseInputController reserves click credits, flushes on MOTION_ACK, and force-flushes exact click coords before MousePress', () => {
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
    expect(sentMsgs[0].data.getUint32(0, true)).toBe(200);
    expect(sentMsgs[0].data.getUint32(4, true)).toBe(100);
    expect(main.inputs!.waiting_for_ack).toBe(1);

    // 2. Routine mousemove stops at reserved soft limit (6 of 8 credits), then flushes on MOTION_ACK
    main.inputs!.waiting_for_ack = 6;
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 300, clientY: 150 }));
    rafQueue.shift()!(32);
    expect(sentMsgs).toHaveLength(1);

    main.inputs!.waiting_for_ack -= Constants.SPICE_INPUT_MOTION_ACK_BUNCH;
    ctrl.onMotionAck();
    expect(sentMsgs).toHaveLength(2);
    expect(sentMsgs[1].data.getUint32(0, true)).toBe(400);
    expect(sentMsgs[1].data.getUint32(4, true)).toBe(200);

    // 3. Click-flush uses reserved credits: mousedown sends exact (x, y) BEFORE MousePress while staying <= 8
    main.inputs!.waiting_for_ack = 6;
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 580, clientY: 320 }));
    ctrl.handleMouseDown(new MouseEvent('mousedown', { clientX: 580, clientY: 320, button: 0 }));

    expect(sentMsgs).toHaveLength(4);
    expect(sentMsgs[2].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_POSITION);
    expect(sentMsgs[2].data.getUint32(0, true)).toBe(960);
    expect(sentMsgs[2].data.getUint32(4, true)).toBe(540);
    expect(main.inputs!.waiting_for_ack).toBe(7);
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

  it('SpiceMouseInputController sends exact 10-byte SPICE_MSGC_INPUTS_MOUSE_MOTION and resets anchor on mouseout in Server mode', () => {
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

    const sentMsgs: Array<{ type: number; byteLength: number; data: DataView }> = [];
    const main: SpiceInputMainLike = {
      mouse_mode: Constants.SPICE_MOUSE_MODE_SERVER,
      buttons_state: 0,
      inputs: {
        state: 'ready',
        waiting_for_ack: 6, // Soft cap reached initially
        send_msg: (msg: unknown) => {
          const mini = msg as SpiceMiniData;
          sentMsgs.push({
            type: mini.type,
            byteLength: mini.data.byteLength,
            data: new DataView(mini.data),
          });
        },
      },
    };

    const ctrl = new SpiceMouseInputController(canvas, () => main, () => true);
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 100, clientY: 100 })); // anchor
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 130, clientY: 115 })); // +30, +15
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 110, clientY: 140 })); // -20, +25 => total +10, +40

    while (rafQueue.length > 0) rafQueue.shift()!(16);
    expect(sentMsgs).toHaveLength(0);

    main.inputs!.waiting_for_ack = 2;
    ctrl.onMotionAck();
    expect(sentMsgs).toHaveLength(1);
    expect(sentMsgs[0].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_MOTION);
    expect(sentMsgs[0].byteLength).toBe(10); // Exact spice.proto size: int32 dx + int32 dy + uint16 buttons
    expect(sentMsgs[0].data.getInt32(0, true)).toBe(10);
    expect(sentMsgs[0].data.getInt32(4, true)).toBe(40);

    // Leaving and re-entering at opposite edge must NOT teleport cursor with a giant jump
    ctrl.handleMouseOut();
    ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 700, clientY: 500 }));
    while (rafQueue.length > 0) rafQueue.shift()!(32);
    expect(sentMsgs).toHaveLength(1);

    ctrl.dispose();
  });

  it('negotiates LZ preferred compression, omits VP8 overlay cap, preserves visible cursor on FLAGS_NONE, and populates live diagnostics', () => {
    const screen = document.createElement('div');
    screen.id = 'spice-screen-diag';
    document.body.append(screen);

    const session = new EmbeddedSpiceSession({
      wsUrl: 'ws://127.0.0.1:40010',
      screenId: screen.id,
      password: '',
      isViewOnly: () => false,
    });

    const conn = (session as unknown as { conn: Record<string, unknown> }).conn as {
      handle_mouse_mode: (current: number, supported: number) => void;
      process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
      display?: {
        ws: MockWebSocket;
        state: string;
        reply_link?: { error: number; common_caps: number[]; channel_caps: number[] };
        process_inbound: (mb: ArrayBuffer, savedHeader?: unknown) => void;
      };
      cursor?: {
        process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
      };
    };

    // Simulate Main mouse mode negotiation
    conn.handle_mouse_mode(Constants.SPICE_MOUSE_MODE_CLIENT, 3);

    // Dispatch CHANNELS_LIST with DISPLAY + INPUTS + CURSOR
    const chanBuf = new ArrayBuffer(4 + 3 * 2);
    const cdv = new DataView(chanBuf);
    cdv.setUint32(0, 3, true);
    cdv.setUint8(4, Constants.SPICE_CHANNEL_DISPLAY);
    cdv.setUint8(5, 0);
    cdv.setUint8(6, Constants.SPICE_CHANNEL_INPUTS);
    cdv.setUint8(7, 0);
    cdv.setUint8(8, Constants.SPICE_CHANNEL_CURSOR);
    cdv.setUint8(9, 0);
    conn.process_channel_message({ type: Constants.SPICE_MSG_MAIN_CHANNELS_LIST, data: chanBuf });

    // Trigger Display ws 'open' and inspect sent SpiceLinkMess channel_caps
    const dispWs = conn.display!.ws;
    dispWs.emit('open', {});
    expect(dispWs.sent).toHaveLength(1);
    const linkDv = new DataView(dispWs.sent[0]);
    // 16B SpiceLinkHeader + 18B SpiceLinkMess fixed fields + 4B common_caps[0] = offset 38 for channel_caps[0]
    const dispCaps = linkDv.getUint32(38, true);
    expect(dispCaps & (1 << Constants.SPICE_DISPLAY_CAP_PREF_COMPRESSION)).not.toBe(0);
    expect(dispCaps & (1 << Constants.SPICE_DISPLAY_CAP_CODEC_MJPEG)).not.toBe(0);
    // VP8 deliberately omitted so upstream display.js never injects a click-blocking <video> element
    expect(dispCaps & (1 << Constants.SPICE_DISPLAY_CAP_CODEC_VP8)).toBe(0);

    // Complete ticket auth reply with server advertising SPICE_DISPLAY_CAP_PREF_COMPRESSION
    conn.display!.state = 'ticket';
    conn.display!.reply_link = {
      error: 0,
      common_caps: [0],
      channel_caps: [1 << Constants.SPICE_DISPLAY_CAP_PREF_COMPRESSION],
    };
    const authOk = new ArrayBuffer(4);
    new DataView(authOk).setUint32(0, 0, true); // SPICE_LINK_ERR_OK
    conn.display!.process_inbound(authOk);

    // Expect Display sent: [0] LinkHdr, [1] SPICE_MSGC_DISPLAY_INIT (101), [2] SPICE_MSGC_DISPLAY_PREFERRED_COMPRESSION (103, LZ=6)
    expect(dispWs.sent).toHaveLength(3);
    const initDv = new DataView(dispWs.sent[1]);
    expect(initDv.getUint16(0, true)).toBe(101);
    const prefDv = new DataView(dispWs.sent[2]);
    expect(prefDv.getUint16(0, true)).toBe(103);
    expect(prefDv.getUint32(2, true)).toBe(1);
    expect(prefDv.getUint8(6)).toBe(6); // SPICE_IMAGE_COMPRESSION_LZ

    // Cursor visibility protection: visible=1 + FLAGS_NONE must keep cursor 'default' (NOT 'none')
    const curVisibleNone = new ArrayBuffer(7);
    const cvdv = new DataView(curVisibleNone);
    cvdv.setUint16(0, 0, true); // x
    cvdv.setUint16(2, 0, true); // y
    cvdv.setUint8(4, 1); // visible = 1
    cvdv.setUint16(5, Constants.SPICE_CURSOR_FLAGS_NONE, true);
    conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_SET, data: curVisibleNone });
    expect(screen.style.cursor).toBe('default');

    // visible=0 hides cursor cleanly
    cvdv.setUint8(4, 0);
    conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_SET, data: curVisibleNone });
    expect(screen.style.cursor).toBe('none');

    const diag = session.getDiagnostics();
    expect(diag.mouseMode).toBe('client');
    expect(diag.preferredCompression).toBe('LZ');
    expect(diag.displayState).toBe('ready');

    session.stop();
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
        [9, 0],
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

    expect(conn1.cursor).toBeDefined();
    expect(conn1.playback).toBeDefined();
    expect(conn1.cursor).not.toBe(conn1.playback);

    const buildSurfaceCreate = (w: number, h: number) => {
      const buf = new ArrayBuffer(20);
      const dv = new DataView(buf);
      dv.setUint32(0, 0, true);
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

    const drawImageSpy = vi.fn();
    const getImageDataSpy = vi.fn();
    conn1.display!.surfaces![0].canvas.context = {
      drawImage: drawImageSpy,
      getImageData: getImageDataSpy,
      save: vi.fn(),
      restore: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    const copyBuf = new ArrayBuffer(29);
    const cdv = new DataView(copyBuf);
    cdv.setUint32(0, 0, true);
    cdv.setUint32(4, 40, true);
    cdv.setUint32(8, 20, true);
    cdv.setUint32(12, 240, true);
    cdv.setUint32(16, 320, true);
    cdv.setUint8(20, Constants.SPICE_CLIP_TYPE_NONE);
    cdv.setUint32(21, 10, true);
    cdv.setUint32(25, 15, true);

    expect(
      conn1.display!.process_channel_message({
        type: Constants.SPICE_MSG_DISPLAY_COPY_BITS,
        data: copyBuf,
      })
    ).toBe(true);
    expect(getImageDataSpy).not.toHaveBeenCalled();
    expect(drawImageSpy).toHaveBeenCalledWith(c1, 10, 15, 300, 200, 20, 40, 300, 200);
    expect(s1.getDiagnostics().framesCopyBits).toBe(1);

    conn1.inputs!.state = 'ready';
    const beforeSent = conn1.inputs!.ws.sent.length;
    expect(s1.sendCtrlAltDel()).toBe(true);
    expect(conn1.inputs!.ws.sent.length).toBe(beforeSent + 6);

    viewOnly1 = true;
    const beforeKey = conn1.inputs!.ws.sent.length;
    c1!.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 65, bubbles: true }));
    expect(conn1.inputs!.ws.sent.length).toBe(beforeKey);

    s1.stop();
    expect(screen1.querySelector('canvas')).toBeNull();
    expect(screen2.querySelector('canvas')).toBe(c2);

    s2.stop();
    expect(screen2.querySelector('canvas')).toBeNull();
  });
});
