// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  EmbeddedSpiceSession,
  FastSpiceWireReader,
  SpiceMouseInputController,
  convertSpiceBitmapToWeb,
  convertSpiceLzToWeb,
  isSpiceAuthError,
  isSpiceTlsMismatchError,
} from '../spiceClient';
import type { SpiceInputMainLike } from '../spiceClient';
import { Constants } from '@spice-project/spice-html5/src/enums.js';
import { SpiceDataView } from '@spice-project/spice-html5/src/spicedataview.js';
import type { SpiceMiniData } from '@spice-project/spice-html5/src/spicemsg.js';
import {
  SpiceGlzDecoderWindow,
  decodeSpiceGlzToWeb,
  parseSpiceGlzHeader,
} from '../spiceGlzDecoder';
import {
  decodeSpiceCursorToRgba,
  encodeRgbaToPngBytes,
  encodeSpiceCursorToCss,
  readUint64CacheKey,
} from '../spiceCursor';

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

  it('SpiceMouseInputController uses full 8-credit window without q=6 deadlock, recovers stale ACKs after 350ms, and force-flushes exact click coords before MousePress', () => {
    vi.useFakeTimers();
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

    try {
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

      // 2. At q=6 (previously deadlocked!), routine motion STILL delivers packets up to full 8-credit window
      main.inputs!.waiting_for_ack = 6;
      vi.advanceTimersByTime(40);
      ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 250, clientY: 125 }));
      while (rafQueue.length > 0) rafQueue.shift()!(56);
      expect(sentMsgs).toHaveLength(2);
      expect(main.inputs!.waiting_for_ack).toBe(7);

      // 3. At full 8-credit cap, routine mousemove queues until ACK OR 350ms stale-ACK watchdog reclaims 4 credits
      main.inputs!.waiting_for_ack = 8;
      vi.advanceTimersByTime(40);
      ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 300, clientY: 150 }));
      while (rafQueue.length > 0) rafQueue.shift()!(96);
      expect(sentMsgs).toHaveLength(2);

      // Advance 360ms with no server ACK -> stale-ACK watchdog reclaims 4 credits and flushes queued coords
      vi.advanceTimersByTime(360);
      expect(sentMsgs).toHaveLength(3);
      expect(sentMsgs[2].data.getUint32(0, true)).toBe(400);
      expect(sentMsgs[2].data.getUint32(4, true)).toBe(200);
      expect(main.inputs!.waiting_for_ack).toBe(5);

      // 4. Click-flush sends exact (x, y) immediately BEFORE MousePress and clamps waiting_for_ack <= 8
      main.inputs!.waiting_for_ack = 8;
      ctrl.handleMouseMove(new MouseEvent('mousemove', { clientX: 580, clientY: 320 }));
      ctrl.handleMouseDown(new MouseEvent('mousedown', { clientX: 580, clientY: 320, button: 0 }));

      expect(sentMsgs).toHaveLength(5);
      expect(sentMsgs[3].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_POSITION);
      expect(sentMsgs[3].data.getUint32(0, true)).toBe(960);
      expect(sentMsgs[3].data.getUint32(4, true)).toBe(540);
      expect(main.inputs!.waiting_for_ack).toBe(8);
      expect(sentMsgs[4].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_PRESS);
      expect(sentMsgs[4].data.getUint8(0)).toBe(Constants.SPICE_MOUSE_BUTTON_LEFT);
      expect(sentMsgs[4].data.getUint16(1, true)).toBe(1);

      // 5. Releasing button outside canvas cleanly releases held button on guest
      ctrl.handleWindowMouseUp(new MouseEvent('mouseup', { button: 0 }));
      expect(sentMsgs).toHaveLength(6);
      expect(sentMsgs[5].type).toBe(Constants.SPICE_MSGC_INPUTS_MOUSE_RELEASE);
      expect(sentMsgs[5].data.getUint8(0)).toBe(Constants.SPICE_MOUSE_BUTTON_LEFT);
      expect(sentMsgs[5].data.getUint16(1, true)).toBe(0);
    } finally {
      ctrl.dispose();
      vi.useRealTimers();
    }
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
        waiting_for_ack: 8, // Full 8-credit window reached initially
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

    main.inputs!.waiting_for_ack = 4;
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

  it('negotiates AUTO_LZ by default, supports live LZ switching, syncs MULTI_MEDIA_TIME, omits VP8 overlay cap, and preserves visible cursor on FLAGS_NONE', () => {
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
      mm_time?: number;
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

    // Simulate Main mouse mode negotiation & MULTI_MEDIA_TIME sync
    conn.handle_mouse_mode(Constants.SPICE_MOUSE_MODE_CLIENT, 3);
    const mmBuf = new ArrayBuffer(4);
    new DataView(mmBuf).setUint32(0, 987654, true);
    expect(
      conn.process_channel_message({ type: Constants.SPICE_MSG_MAIN_MULTI_MEDIA_TIME, data: mmBuf })
    ).toBe(true);
    expect(conn.mm_time).toBe(987654);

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

    // Expect Display sent: [0] LinkHdr, [1] SPICE_MSGC_DISPLAY_INIT (101), [2] PREFERRED_COMPRESSION (103, AUTO_GLZ=2)
    expect(dispWs.sent).toHaveLength(3);
    const initDv = new DataView(dispWs.sent[1]);
    expect(initDv.getUint16(0, true)).toBe(101);
    // Verify SPICE_MSGC_DISPLAY_INIT enables 20M-pixel pixmap cache + GLZ dictionary (id=1, 4M pixels = 16 MiB)
    expect(initDv.getUint8(6)).toBe(1); // pixmap_cache_id
    expect(initDv.getUint32(7, true)).toBe(20 * 1024 * 1024);
    expect(initDv.getUint32(11, true)).toBe(0);
    expect(initDv.getUint8(15)).toBe(1); // glz_dictionary_id
    expect(initDv.getUint32(16, true)).toBe(4 * 1024 * 1024); // glz_dictionary_window_size
    const prefDv = new DataView(dispWs.sent[2]);
    expect(prefDv.getUint16(0, true)).toBe(103);
    expect(prefDv.getUint32(2, true)).toBe(1);
    expect(prefDv.getUint8(6)).toBe(2); // SPICE_IMAGE_COMPRESSION_AUTO_GLZ

    expect(session.getDiagnostics().preferredCompression).toBe('AUTO_GLZ');

    // Live mid-session toggle to lossless cross-frame GLZ (5), single-frame LZ (6), and back to AUTO_GLZ (2)
    expect(session.setPreferredCompression('glz')).toBe(true);
    expect(dispWs.sent).toHaveLength(4);
    expect(new DataView(dispWs.sent[3]).getUint8(6)).toBe(5);
    expect(session.getDiagnostics().preferredCompression).toBe('GLZ');

    expect(session.setPreferredCompression('lz')).toBe(true);
    expect(dispWs.sent).toHaveLength(5);
    expect(new DataView(dispWs.sent[4]).getUint8(6)).toBe(6);
    expect(session.getDiagnostics().preferredCompression).toBe('LZ');

    expect(session.setPreferredCompression('auto')).toBe(true);
    expect(dispWs.sent).toHaveLength(6);
    expect(new DataView(dispWs.sent[5]).getUint8(6)).toBe(2);
    expect(session.getDiagnostics().preferredCompression).toBe('AUTO_GLZ');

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
    expect(diag.displayState).toBe('ready');

    session.stop();
  });

  it('convertSpiceBitmapToWeb honors padded row strides for top-down 32BIT, bottom-up RGBA (true alpha), and 24BIT bitmaps', () => {
    const fakeCtx = {
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
    } as unknown as CanvasRenderingContext2D;

    // 1. Top-down 3x2 SPICE_BITMAP_FMT_32BIT with stride=20 (8 padding bytes per row filled with 0xEE garbage)
    const raw32 = new Uint8Array(2 * 20).fill(0xee);
    // Row 0 pixels (BGRX): (10, 20, 30), (40, 50, 60), (70, 80, 90)
    raw32.set([30, 20, 10, 0, 60, 50, 40, 0, 90, 80, 70, 0], 0);
    // Row 1 pixels (BGRX) starting at byte offset 20: (0, 255, 0), (1, 2, 3), (4, 5, 6)
    raw32.set([0, 255, 0, 0, 3, 2, 1, 0, 6, 5, 4, 0], 20);

    const img32 = convertSpiceBitmapToWeb(fakeCtx, {
      format: Constants.SPICE_BITMAP_FMT_32BIT,
      flags: Constants.SPICE_BITMAP_FLAGS_TOP_DOWN,
      x: 3,
      y: 2,
      stride: 20,
      data: raw32.buffer,
    });
    expect(img32).toBeDefined();
    expect(Array.from(img32!.data.slice(0, 12))).toEqual([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255]);
    // Row 1 must start cleanly with green (0, 255, 0, 255) — NOT sheared padding bytes!
    expect(Array.from(img32!.data.slice(12, 24))).toEqual([0, 255, 0, 255, 1, 2, 3, 255, 4, 5, 6, 255]);

    // 2. Bottom-up 2x2 SPICE_BITMAP_FMT_RGBA with stride=16 (verifies vertical flip AND alpha=src+3, not blue=src+0)
    const rawRgba = new Uint8Array(2 * 16).fill(0xaa);
    // Stored row 0 (becomes visual bottom row 1): BGR=[10, 20, 30], A=128 ; BGR=[40, 50, 60], A=200
    rawRgba.set([10, 20, 30, 128, 40, 50, 60, 200], 0);
    // Stored row 1 (becomes visual top row 0) at byte 16: BGR=[5, 15, 25], A=64 ; BGR=[7, 17, 27], A=99
    rawRgba.set([5, 15, 25, 64, 7, 17, 27, 99], 16);

    const imgRgba = convertSpiceBitmapToWeb(fakeCtx, {
      format: Constants.SPICE_BITMAP_FMT_RGBA,
      flags: 0,
      x: 2,
      y: 2,
      stride: 16,
      data: rawRgba.buffer,
    });
    expect(imgRgba).toBeDefined();
    expect(Array.from(imgRgba!.data)).toEqual([
      25, 15, 5, 64, 27, 17, 7, 99,
      30, 20, 10, 128, 60, 50, 40, 200,
    ]);

    // 3. Top-down 2x1 SPICE_BITMAP_FMT_24BIT with stride=8 (2 padding bytes)
    const raw24 = new Uint8Array([3, 2, 1, 6, 5, 4, 0xff, 0xff]);
    const img24 = convertSpiceBitmapToWeb(fakeCtx, {
      format: Constants.SPICE_BITMAP_FMT_24BIT,
      flags: Constants.SPICE_BITMAP_FLAGS_TOP_DOWN,
      x: 2,
      y: 1,
      stride: 8,
      data: raw24.buffer,
    });
    expect(img24).toBeDefined();
    expect(Array.from(img24!.data)).toEqual([1, 2, 3, 255, 4, 5, 6, 255]);
  });

  it('convertSpiceLzToWeb accelerates RGB32 RLE/backrefs via Uint32Array and aligns bottom-up RGBA alpha rows', () => {
    const fakeCtx = {
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
    } as unknown as CanvasRenderingContext2D;

    // RGB32 5x1:
    // - 2 literal pixels (ctrl=1): [B=30,G=20,R=10], [B=60,G=50,R=40]
    // - RLE match of length 2 from ofs=1 (ctrl=(2<<5)|0 = 64, code=0 -> len=2, ofs=1 -> repeats pixel 1 twice)
    // - Non-overlapping match of length 1 from ofs=4 (ctrl=(1<<5)|0 = 32, code=3 -> len=1, ofs=4 -> copies pixel 0)
    const lzRgb32 = new Uint8Array([
      1, 30, 20, 10, 60, 50, 40,
      64, 0,
      32, 3,
    ]);
    const outRgb32 = convertSpiceLzToWeb(fakeCtx, {
      type: Constants.LZ_IMAGE_TYPE_RGB32,
      width: 5,
      height: 1,
      stride: 20,
      top_down: 1,
      length: lzRgb32.length,
      data: lzRgb32.buffer,
    });
    expect(outRgb32).toBeDefined();
    expect(Array.from(outRgb32!.data)).toEqual([
      10, 20, 30, 255,
      40, 50, 60, 255,
      40, 50, 60, 255,
      40, 50, 60, 255,
      10, 20, 30, 255,
    ]);

    // Bottom-up (top_down=0) 1x2 RGBA:
    // RGB stream: 2 literals -> stored row 0: RGB=(10,20,30), stored row 1: RGB=(40,50,60)
    // Alpha stream: 2 literals -> stored row 0: A=111, stored row 1: A=222
    // After flipping both RGB+alpha together: visual row 0=(40,50,60,222), visual row 1=(10,20,30,111)
    const lzRgba = new Uint8Array([
      1, 30, 20, 10, 60, 50, 40,
      1, 111, 222,
    ]);
    const outRgba = convertSpiceLzToWeb(fakeCtx, {
      type: Constants.LZ_IMAGE_TYPE_RGBA,
      width: 1,
      height: 2,
      stride: 4,
      top_down: 0,
      length: lzRgba.length,
      data: lzRgba.buffer,
    });
    expect(outRgba).toBeDefined();
    expect(Array.from(outRgba!.data)).toEqual([40, 50, 60, 222, 10, 20, 30, 111]);
  });

  it('preserves strict SPICE wire draw order when synchronous DRAW_FILL arrives behind a pending off-thread JPEG decode', async () => {
    const screen = document.createElement('div');
    screen.id = 'spice-screen-order';
    document.body.append(screen);

    let resolveBitmap!: (bmp: ImageBitmap) => void;
    const closeSpy = vi.fn();
    const fakeBitmap = { width: 100, height: 100, close: closeSpy } as unknown as ImageBitmap;
    const origCreateImageBitmap = globalThis.createImageBitmap;
    const origImageBitmap = globalThis.ImageBitmap;
    (globalThis as unknown as { ImageBitmap: unknown }).ImageBitmap = function FakeImageBitmap() {};
    Object.setPrototypeOf(fakeBitmap, (globalThis as unknown as { ImageBitmap: { prototype: object } }).ImageBitmap.prototype);
    (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = vi.fn(
      () =>
        new Promise<ImageBitmap>((resolve) => {
          resolveBitmap = resolve;
        })
    );

    try {
      const session = new EmbeddedSpiceSession({
        wsUrl: 'ws://127.0.0.1:40012',
        screenId: screen.id,
        password: '',
        isViewOnly: () => false,
      });

      const conn = (session as unknown as { conn: Record<string, unknown> }).conn as {
        process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        display?: {
          surfaces?: Record<number, { canvas: HTMLCanvasElement & { context?: CanvasRenderingContext2D | null } }>;
          process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        };
      };

      const chanBuf = new ArrayBuffer(4 + 2);
      const cdv = new DataView(chanBuf);
      cdv.setUint32(0, 1, true);
      cdv.setUint8(4, Constants.SPICE_CHANNEL_DISPLAY);
      cdv.setUint8(5, 0);
      conn.process_channel_message({ type: Constants.SPICE_MSG_MAIN_CHANNELS_LIST, data: chanBuf });

      const surfBuf = new ArrayBuffer(20);
      const sdv = new DataView(surfBuf);
      sdv.setUint32(0, 0, true);
      sdv.setUint32(4, 200, true);
      sdv.setUint32(8, 200, true);
      sdv.setUint32(12, Constants.SPICE_SURFACE_FMT_32_xRGB, true);
      sdv.setUint32(16, Constants.SPICE_SURFACE_FLAGS_PRIMARY, true);
      conn.display!.process_channel_message({
        type: Constants.SPICE_MSG_DISPLAY_SURFACE_CREATE,
        data: surfBuf,
      });

      const ops: string[] = [];
      conn.display!.surfaces![0].canvas.context = {
        drawImage: vi.fn(() => ops.push('jpeg')),
        fillRect: vi.fn(() => ops.push('fill')),
        fillStyle: '',
        save: vi.fn(),
        restore: vi.fn(),
      } as unknown as CanvasRenderingContext2D;

      // 1. Build SPICE_MSG_DISPLAY_DRAW_COPY with SPICE_IMAGE_TYPE_JPEG
      // SpiceMsgDisplayBase(21B) + SpiceCopy(offset:4 + src_area:16 + rop:2 + scale:1 + mask:13 = 36B) = 57B
      // SpiceImage at offset 57: Descriptor(18B) + data_size(4B) + payload(4B) = 26B => total 83B
      const jpegMsg = new ArrayBuffer(83);
      const jdv = new DataView(jpegMsg);
      jdv.setUint32(0, 0, true); // surface_id
      jdv.setUint32(4, 0, true); // box.top
      jdv.setUint32(8, 0, true); // box.left
      jdv.setUint32(12, 100, true); // box.bottom
      jdv.setUint32(16, 100, true); // box.right
      jdv.setUint8(20, Constants.SPICE_CLIP_TYPE_NONE);
      jdv.setUint32(21, 57, true); // src_bitmap offset
      jdv.setUint32(25, 0, true); // src_area.top
      jdv.setUint32(29, 0, true); // src_area.left
      jdv.setUint32(33, 100, true); // src_area.bottom
      jdv.setUint32(37, 100, true); // src_area.right
      jdv.setUint16(41, 8, true); // rop PUT
      jdv.setUint8(43, 0); // scale_mode
      jdv.setUint8(44, 0); // mask.flags
      jdv.setUint32(45, 0, true); // mask.pos.x
      jdv.setUint32(49, 0, true); // mask.pos.y
      jdv.setUint32(53, 0, true); // mask.bitmap offset=0
      // SpiceImageDescriptor at 57
      jdv.setUint32(57, 1, true); // id lo
      jdv.setUint32(61, 0, true); // id hi
      jdv.setUint8(65, Constants.SPICE_IMAGE_TYPE_JPEG);
      jdv.setUint8(66, 0); // flags
      jdv.setUint32(67, 100, true); // width
      jdv.setUint32(71, 100, true); // height
      jdv.setUint32(75, 4, true); // jpeg.data_size
      jdv.setUint32(79, 0xd8ffd9ff, true);

      expect(
        conn.display!.process_channel_message({
          type: Constants.SPICE_MSG_DISPLAY_DRAW_COPY,
          data: jpegMsg,
        })
      ).toBe(true);

      // 2. Immediately send synchronous SPICE_MSG_DISPLAY_DRAW_FILL while JPEG decode is still in flight
      // Base(21B) + SpiceBrush(type:1 + color:4 = 5B) + rop(2B) + mask(13B) = 41B
      const fillMsg = new ArrayBuffer(41);
      const fdv = new DataView(fillMsg);
      fdv.setUint32(0, 0, true); // surface_id
      fdv.setUint32(4, 10, true); // box.top
      fdv.setUint32(8, 10, true); // box.left
      fdv.setUint32(12, 50, true); // box.bottom
      fdv.setUint32(16, 50, true); // box.right
      fdv.setUint8(20, Constants.SPICE_CLIP_TYPE_NONE);
      fdv.setUint8(21, Constants.SPICE_BRUSH_TYPE_SOLID);
      fdv.setUint32(22, 0x00112233, true);
      fdv.setUint16(26, 8, true); // rop PUT

      expect(
        conn.display!.process_channel_message({
          type: Constants.SPICE_MSG_DISPLAY_DRAW_FILL,
          data: fillMsg,
        })
      ).toBe(true);

      // Fill MUST wait behind the earlier JPEG rather than being overwritten later!
      expect(ops).toEqual([]);

      resolveBitmap(fakeBitmap);
      await Promise.resolve();
      await Promise.resolve();

      expect(ops).toEqual(['jpeg', 'fill']);
      expect(closeSpy).toHaveBeenCalledTimes(1);

      session.stop();
    } finally {
      (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap;
      (globalThis as unknown as { ImageBitmap: unknown }).ImageBitmap = origImageBitmap;
    }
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

  it('patches SpiceDataView 64-bit/unsigned-32-bit wire codecs, tracks RTT/wire-KBps/pendingDraws telemetry, and auto-retries Cursor once on handshake error', () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

    const screen = document.createElement('div');
    screen.id = 'spice-screen-r69';
    document.body.append(screen);

    const session = new EmbeddedSpiceSession({
      wsUrl: 'ws://127.0.0.1:40069',
      screenId: screen.id,
      password: '',
      isViewOnly: () => false,
    });

    try {
      // 1. Verify patched SpiceDataView getUint32 / getUint64 / setUint64
      const buf = new ArrayBuffer(16);
      const sdv = new SpiceDataView(buf);
      const nativeDv = new DataView(buf);
      nativeDv.setUint32(0, 0x80000001, true);
      expect(sdv.getUint32(0, true)).toBe(0x80000001);

      sdv.setUint64(0, 10 * 1024 * 1024, true);
      expect(nativeDv.getUint32(0, true)).toBe(10 * 1024 * 1024);
      expect(nativeDv.getUint32(4, true)).toBe(0);
      expect(sdv.getUint64(0, true)).toBe(10 * 1024 * 1024);

      // Two 64-bit image IDs sharing low 32 bits must NOT collide
      nativeDv.setUint32(0, 42, true);
      nativeDv.setUint32(4, 1, true);
      nativeDv.setUint32(8, 42, true);
      nativeDv.setUint32(12, 2, true);
      expect(sdv.getUint64(0, true)).toBe(0x100000000 + 42);
      expect(sdv.getUint64(8, true)).toBe(0x200000000 + 42);
      expect(sdv.getUint64(0, true)).not.toBe(sdv.getUint64(8, true));

      const conn = (session as unknown as { conn: Record<string, unknown> }).conn as {
        handle_mouse_mode: (current: number, supported: number) => void;
        process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        display?: {
          state: string;
          wire_reader?: { inbound: (mb: ArrayBuffer) => void; request: (n: number) => void };
          surfaces?: Record<number, { canvas: HTMLCanvasElement & { context?: CanvasRenderingContext2D | null } }>;
          process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        };
        inputs?: {
          state: string;
          waiting_for_ack: number;
          process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        };
        cursor?: {
          state: string;
          ws: MockWebSocket;
          onerror?: (err: unknown) => void;
          process_inbound: (mb: ArrayBuffer) => void;
        };
      };

      conn.handle_mouse_mode(Constants.SPICE_MOUSE_MODE_CLIENT, 3);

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

      // 2. Display wire throughput metric (dispKbps) via patched SpiceWireReader.inbound
      conn.display!.state = 'ready';
      conn.display!.wire_reader!.request(999999);
      conn.display!.wire_reader!.inbound(new ArrayBuffer(8192));
      expect(session.getDiagnostics().dispKbps).toBeGreaterThanOrEqual(8);

      // 3. Create primary surface & verify Inputs ACK RTT telemetry over 4-packet mouse bunch
      const surfBuf = new ArrayBuffer(20);
      const sfdv = new DataView(surfBuf);
      sfdv.setUint32(0, 0, true);
      sfdv.setUint32(4, 1000, true);
      sfdv.setUint32(8, 500, true);
      sfdv.setUint32(12, Constants.SPICE_SURFACE_FMT_32_xRGB, true);
      sfdv.setUint32(16, Constants.SPICE_SURFACE_FLAGS_PRIMARY, true);
      conn.display!.process_channel_message({
        type: Constants.SPICE_MSG_DISPLAY_SURFACE_CREATE,
        data: surfBuf,
      });

      const canvas = conn.display!.surfaces![0].canvas;
      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        right: 1000,
        bottom: 500,
        width: 1000,
        height: 500,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      conn.inputs!.state = 'ready';

      for (let i = 1; i <= Constants.SPICE_INPUT_MOTION_ACK_BUNCH; i++) {
        canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: i * 10, clientY: i * 5 }));
        while (rafQueue.length > 0) rafQueue.shift()!(i * 16);
      }

      vi.advanceTimersByTime(75);
      conn.inputs!.process_channel_message({
        type: Constants.SPICE_MSG_INPUTS_MOUSE_MOTION_ACK,
        data: new ArrayBuffer(0),
      });

      const rttDiag = session.getDiagnostics();
      expect(rttDiag.ackRttLastMs).not.toBeNull();
      expect(rttDiag.ackRttLastMs!).toBeGreaterThanOrEqual(70);
      expect(rttDiag.ackRttMaxMs!).toBeGreaterThanOrEqual(70);

      // 4. Cursor error capture + single 400ms self-healing retry + clear on ready
      const firstCursor = conn.cursor!;
      firstCursor.state = 'error';
      firstCursor.onerror?.(new Error('Error: reply link error 10'));
      expect(session.getDiagnostics().cursorError).toBe('Error: reply link error 10');

      const wsCountBeforeRetry = MockWebSocket.instances.length;
      vi.advanceTimersByTime(410);
      expect(MockWebSocket.instances.length).toBe(wsCountBeforeRetry + 1);
      expect(conn.cursor).not.toBe(firstCursor);

      // Simulate retry cursor completing ticket auth -> ready clears cursorError
      conn.cursor!.state = 'ticket';
      const authOk = new ArrayBuffer(4);
      new DataView(authOk).setUint32(0, 0, true);
      conn.cursor!.process_inbound(authOk);
      expect(conn.cursor!.state).toBe('ready');
      expect(session.getDiagnostics().cursorError).toBeNull();

      // A second error does NOT trigger an infinite retry loop
      const wsCountAfterFirstRetry = MockWebSocket.instances.length;
      conn.cursor!.state = 'error';
      conn.cursor!.onerror?.(new Error('Cursor closed'));
      vi.advanceTimersByTime(1000);
      expect(MockWebSocket.instances.length).toBe(wsCountAfterFirstRetry);
      expect(session.getDiagnostics().cursorError).toBe('Cursor closed');
    } finally {
      session.stop();
      vi.useRealTimers();
    }
  });

  it('decodes cross-frame SPICE GLZ_RGB (including bottom-up unflipped refs, RGBA->RGB32 alpha safety, window eviction, and DRAW_COPY dispatch)', () => {
    const fakeCtx = {
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
    } as unknown as CanvasRenderingContext2D;

    const buildGlzPacket = (opts: {
      lzType: number;
      topDown: boolean;
      width: number;
      height: number;
      imageId: number;
      winHeadDist: number;
      body: number[];
    }): ArrayBuffer => {
      const total = 33 + opts.body.length;
      const out = new Uint8Array(total);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 0x20205a4c, false); // "  ZL" big-endian magic
      dv.setUint32(4, 0x00010001, false); // version 1.1
      dv.setUint8(8, (opts.topDown ? 0x10 : 0x00) | (opts.lzType & 0x0f));
      dv.setUint32(9, opts.width, false);
      dv.setUint32(13, opts.height, false);
      dv.setUint32(17, opts.width * 4, false);
      dv.setUint32(21, Math.floor(opts.imageId / 0x100000000), false);
      dv.setUint32(25, opts.imageId >>> 0, false);
      dv.setUint32(29, opts.winHeadDist, false);
      out.set(opts.body, 33);
      return out.buffer;
    };

    const win = new SpiceGlzDecoderWindow();

    // Frame 1 (id=10, bottom-up 2x2 RGBA):
    // Wire-order pixels:
    //   wire[0]=(R=10,G=20,B=30,A=100), wire[1]=(R=40,G=50,B=60,A=150)
    //   wire[2]=(R=70,G=80,B=90,A=0),   wire[3]=(R=11,G=22,B=33,A=255)
    const frame1Buf = buildGlzPacket({
      lzType: Constants.LZ_IMAGE_TYPE_RGBA,
      topDown: false,
      width: 2,
      height: 2,
      imageId: 10,
      winHeadDist: 0,
      body: [
        3, // 4 literal RGB pixels [B,G,R]
        30, 20, 10,
        60, 50, 40,
        90, 80, 70,
        33, 22, 11,
        3, // 4 literal alpha bytes
        100, 150, 0, 255,
      ],
    });
    const hdr1 = parseSpiceGlzHeader(new Uint8Array(frame1Buf));
    expect(hdr1?.imageId).toBe(10);
    expect(hdr1?.topDown).toBe(false);

    const dec1 = decodeSpiceGlzToWeb(fakeCtx, win, frame1Buf);
    expect(dec1).not.toBeNull();
    expect(dec1!.hasAlpha).toBe(true);
    // Visual output is vertically flipped because topDown=false
    expect(Array.from(dec1!.imageData.data)).toEqual([
      70, 80, 90, 0, 11, 22, 33, 255,
      10, 20, 30, 100, 40, 50, 60, 150,
    ]);
    expect(win.size()).toBe(1);

    // Frame 2 (id=11, top-down 2x1 RGB32):
    // Cross-frame match copying 2 pixels from Frame 1 (imageDist=1) at UNFLIPPED wire pixelOfs=2:
    //   ctrl = (len=2 << 5) | (pixelFlag=0 << 4) | (pixelOfsLo=2) = 0x42
    //   code1 (pixelOfs>>4) = 0x00
    //   code2 (imageFlag=0 << 6 | imageDist=1) = 0x01
    // Note: wire[2] in Frame 1 had A=0, yet RGB32 output MUST force A=255!
    const frame2Buf = buildGlzPacket({
      lzType: Constants.LZ_IMAGE_TYPE_RGB32,
      topDown: true,
      width: 2,
      height: 1,
      imageId: 11,
      winHeadDist: 1,
      body: [0x42, 0x00, 0x01],
    });
    const dec2 = decodeSpiceGlzToWeb(fakeCtx, win, frame2Buf);
    expect(dec2).not.toBeNull();
    expect(dec2!.hasAlpha).toBe(false);
    expect(Array.from(dec2!.imageData.data)).toEqual([
      70, 80, 90, 255,
      11, 22, 33, 255,
    ]);
    expect(win.size()).toBe(2);

    // Frame 3 (id=12, winHeadDist=0) evicts Frames 10 & 11 (oldestAllowed = 12)
    const frame3Buf = buildGlzPacket({
      lzType: Constants.LZ_IMAGE_TYPE_RGB32,
      topDown: true,
      width: 1,
      height: 1,
      imageId: 12,
      winHeadDist: 0,
      body: [0, 5, 6, 7],
    });
    const dec3 = decodeSpiceGlzToWeb(fakeCtx, win, frame3Buf);
    expect(dec3).not.toBeNull();
    expect(Array.from(dec3!.imageData.data)).toEqual([7, 6, 5, 255]);
    expect(win.size()).toBe(1);
    expect(win.get(10)).toBeUndefined();
    expect(win.get(11)).toBeUndefined();
    expect(win.get(12)).toBeDefined();

    // Verify end-to-end DRAW_COPY with SPICE_IMAGE_TYPE_GLZ_RGB (102) parses & records framesGlz / avgGlzKb
    const screen = document.createElement('div');
    screen.id = 'spice-screen-glz-e2e';
    document.body.append(screen);
    const session = new EmbeddedSpiceSession({
      wsUrl: 'ws://127.0.0.1:40070',
      screenId: screen.id,
      password: '',
      isViewOnly: () => false,
    });
    try {
      const conn = (session as unknown as { conn: Record<string, unknown> }).conn as {
        process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        display?: {
          surfaces?: Record<number, { canvas: HTMLCanvasElement & { context?: CanvasRenderingContext2D | null } }>;
          process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        };
      };
      const chanBuf = new ArrayBuffer(6);
      const cdv = new DataView(chanBuf);
      cdv.setUint32(0, 1, true);
      cdv.setUint8(4, Constants.SPICE_CHANNEL_DISPLAY);
      cdv.setUint8(5, 0);
      conn.process_channel_message({ type: Constants.SPICE_MSG_MAIN_CHANNELS_LIST, data: chanBuf });

      const surfBuf = new ArrayBuffer(20);
      const sdv = new DataView(surfBuf);
      sdv.setUint32(0, 0, true);
      sdv.setUint32(4, 64, true);
      sdv.setUint32(8, 64, true);
      sdv.setUint32(12, Constants.SPICE_SURFACE_FMT_32_xRGB, true);
      sdv.setUint32(16, Constants.SPICE_SURFACE_FLAGS_PRIMARY, true);
      conn.display!.process_channel_message({
        type: Constants.SPICE_MSG_DISPLAY_SURFACE_CREATE,
        data: surfBuf,
      });

      const putImageDataSpy = vi.fn();
      conn.display!.surfaces![0].canvas.context = {
        createImageData: fakeCtx.createImageData,
        putImageData: putImageDataSpy,
        save: vi.fn(),
        restore: vi.fn(),
      } as unknown as CanvasRenderingContext2D;

      const glzBytes = new Uint8Array(frame3Buf);
      // Base(21B) + SpiceCopy(36B) = 57B; Descriptor(18B) + data_size(4B) + glzBytes
      const drawMsg = new ArrayBuffer(57 + 18 + 4 + glzBytes.byteLength);
      const ddv = new DataView(drawMsg);
      ddv.setUint32(0, 0, true); // surface_id
      ddv.setUint32(4, 0, true); // box.top
      ddv.setUint32(8, 0, true); // box.left
      ddv.setUint32(12, 1, true); // box.bottom
      ddv.setUint32(16, 1, true); // box.right
      ddv.setUint8(20, Constants.SPICE_CLIP_TYPE_NONE);
      ddv.setUint32(21, 57, true); // src_bitmap offset
      ddv.setUint32(25, 0, true);
      ddv.setUint32(29, 0, true);
      ddv.setUint32(33, 1, true);
      ddv.setUint32(37, 1, true);
      ddv.setUint16(41, 8, true);
      // SpiceImageDescriptor at 57
      ddv.setUint32(57, 12, true);
      ddv.setUint32(61, 0, true);
      ddv.setUint8(65, Constants.SPICE_IMAGE_TYPE_GLZ_RGB);
      ddv.setUint8(66, 0);
      ddv.setUint32(67, 1, true);
      ddv.setUint32(71, 1, true);
      ddv.setUint32(75, glzBytes.byteLength, true);
      new Uint8Array(drawMsg, 79).set(glzBytes);

      expect(
        conn.display!.process_channel_message({
          type: Constants.SPICE_MSG_DISPLAY_DRAW_COPY,
          data: drawMsg,
        })
      ).toBe(true);
      expect(putImageDataSpy).toHaveBeenCalledTimes(1);
      expect(session.getDiagnostics().framesGlz).toBe(1);
      expect(session.getDiagnostics().avgGlzKb).toBeGreaterThan(0);
    } finally {
      session.stop();
    }
  });

  it('decodes ALPHA (BGRA->RGBA + premultiplied + QXL 64x64 tight crop), MONO, COLOR32, COLOR24, COLOR16, and COLOR4 cursors into RFC-valid PNG data URLs', async () => {
    // 1. QXL 64x64 padded ALPHA cursor with visible 3x2 glyph at (10..12, 5..6) and hotspot (11, 5)
    const alpha64 = new Uint8Array(64 * 64 * 4);
    const putBgra = (x: number, y: number, b: number, g: number, r: number, a: number) => {
      const off = (y * 64 + x) * 4;
      alpha64[off] = b;
      alpha64[off + 1] = g;
      alpha64[off + 2] = r;
      alpha64[off + 3] = a;
    };
    // Premultiplied red (R=128, G=0, B=0, A=128 -> unpremultiplies to R=255, G=0, B=0, A=128)
    putBgra(10, 5, 0, 0, 128, 128);
    // Opaque blue (BGRA = 255, 0, 0, 255 -> RGBA = 0, 0, 255, 255)
    putBgra(12, 6, 255, 0, 0, 255);

    const decodedAlpha = decodeSpiceCursorToRgba({
      flags: 0,
      header: {
        unique: 42,
        type: Constants.SPICE_CURSOR_TYPE_ALPHA,
        width: 64,
        height: 64,
        hot_spot_x: 11,
        hot_spot_y: 5,
      },
      data: alpha64.buffer,
    });
    expect(decodedAlpha).not.toBeNull();
    expect(decodedAlpha!.isBlank).toBe(false);
    expect(decodedAlpha!.width).toBe(3);
    expect(decodedAlpha!.height).toBe(2);
    expect(decodedAlpha!.hotX).toBe(1);
    expect(decodedAlpha!.hotY).toBe(0);
    // Top-left (10, 5) -> unpremultiplied red (255, 0, 0, 128)
    expect(Array.from(decodedAlpha!.rgba.slice(0, 4))).toEqual([255, 0, 0, 128]);
    // Bottom-right (12, 6) -> opaque blue (0, 0, 255, 255)
    expect(Array.from(decodedAlpha!.rgba.slice(5 * 4, 6 * 4))).toEqual([0, 0, 255, 255]);

    // Verify RFC 2083 / RFC 1951 PNG output via standard zlib DecompressionStream('deflate')
    const pngBytes = encodeRgbaToPngBytes(decodedAlpha!.width, decodedAlpha!.height, decodedAlpha!.rgba);
    expect(Array.from(pngBytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngDv = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
    // IHDR chunk width/height
    expect(pngDv.getUint32(16, false)).toBe(3);
    expect(pngDv.getUint32(20, false)).toBe(2);
    // IDAT chunk starts at offset 8 + 25 = 33
    const idatLen = pngDv.getUint32(33, false);
    expect(String.fromCharCode(...pngBytes.slice(37, 41))).toBe('IDAT');
    const idatPayload = pngBytes.slice(41, 41 + idatLen);
    // Verify valid final stored DEFLATE header (0x01) + little-endian LEN/NLEN
    expect(idatPayload[0]).toBe(0x78);
    expect(idatPayload[1]).toBe(0x01);
    expect(idatPayload[2]).toBe(0x01);
    if (typeof DecompressionStream === 'function') {
      const ds = new DecompressionStream('deflate');
      const writer = ds.writable.getWriter();
      writer.write(idatPayload);
      writer.close();
      const inflated = new Uint8Array(await new Response(ds.readable).arrayBuffer());
      // 2 rows * (1 filter byte + 3*4 RGBA bytes) = 26 bytes
      expect(inflated.length).toBe(26);
      expect(inflated[0]).toBe(0); // row 0 filter None
      expect(Array.from(inflated.slice(1, 5))).toEqual([255, 0, 0, 128]);
      expect(inflated[13]).toBe(0); // row 1 filter None
      expect(Array.from(inflated.slice(22, 26))).toEqual([0, 0, 255, 255]);
    }

    const css = encodeSpiceCursorToCss({
      flags: 0,
      header: {
        unique: 42,
        type: Constants.SPICE_CURSOR_TYPE_ALPHA,
        width: 64,
        height: 64,
        hot_spot_x: 11,
        hot_spot_y: 5,
      },
      data: alpha64.buffer,
    });
    expect(css).toMatch(/^url\("data:image\/png;base64,[A-Za-z0-9+/=]+"\) 1 0, default$/);

    // 2. Defensive BGRX recovery: ALPHA cursor with non-zero RGB but zero alpha must stay visible
    const bgrxMistagged = new Uint8Array([0, 255, 0, 0]);
    const recovered = decodeSpiceCursorToRgba({
      flags: 0,
      header: { unique: 43, type: Constants.SPICE_CURSOR_TYPE_ALPHA, width: 1, height: 1, hot_spot_x: 0, hot_spot_y: 0 },
      data: bgrxMistagged.buffer,
    });
    expect(recovered!.isBlank).toBe(false);
    expect(Array.from(recovered!.rgba)).toEqual([0, 255, 0, 255]);

    // 3. SPICE_CURSOR_TYPE_MONO (4x1):
    // pixel 0: AND=0, XOR=0 (black); pixel 1: AND=0, XOR=1 (white);
    // pixel 2: AND=1, XOR=1 (XOR black); pixel 3: AND=1, XOR=0 (adjacent transparent -> white edge highlight)
    const monoBuf = new Uint8Array([0b00110000, 0b01100000]);
    const decodedMono = decodeSpiceCursorToRgba({
      flags: 0,
      header: { unique: 44, type: Constants.SPICE_CURSOR_TYPE_MONO, width: 4, height: 1, hot_spot_x: 0, hot_spot_y: 0 },
      data: monoBuf.buffer,
    });
    expect(decodedMono!.width).toBe(4);
    expect(Array.from(decodedMono!.rgba)).toEqual([
      0, 0, 0, 255,
      255, 255, 255, 255,
      0, 0, 0, 255,
      255, 255, 255, 255,
    ]);

    // 4. SPICE_CURSOR_TYPE_COLOR32 (2x1): pixel 0 opaque green (mask=0), pixel 1 transparent (mask=1)
    const col32 = new Uint8Array([0, 200, 10, 0, 0, 0, 0, 0, 0b01000000]);
    const decodedCol32 = decodeSpiceCursorToRgba({
      flags: 0,
      header: { unique: 45, type: Constants.SPICE_CURSOR_TYPE_COLOR32, width: 2, height: 1, hot_spot_x: 0, hot_spot_y: 0 },
      data: col32.buffer,
    });
    expect(decodedCol32!.width).toBe(1);
    expect(Array.from(decodedCol32!.rgba)).toEqual([10, 200, 0, 255]);

    // 5. SPICE_CURSOR_TYPE_COLOR16 (1x1 pure red RGB555=0x7c00, mask=0)
    const col16 = new Uint8Array([0x00, 0x7c, 0x00]);
    const decodedCol16 = decodeSpiceCursorToRgba({
      flags: 0,
      header: { unique: 46, type: Constants.SPICE_CURSOR_TYPE_COLOR16, width: 1, height: 1, hot_spot_x: 0, hot_spot_y: 0 },
      data: col16.buffer,
    });
    expect(Array.from(decodedCol16!.rgba)).toEqual([255, 0, 0, 255]);

    // 6. SPICE_CURSOR_TYPE_COLOR4 (2x1 with 16-entry BGRX palette + mask)
    const col4 = new Uint8Array(1 + 64 + 1);
    col4[0] = 0x10; // pixel 0 = idx 1, pixel 1 = idx 0
    const col4Dv = new DataView(col4.buffer);
    col4Dv.setUint32(1 + 1 * 4, 0x00112233, true); // idx 1: R=0x11, G=0x22, B=0x33
    col4[65] = 0b01000000; // pixel 0 visible, pixel 1 masked transparent
    const decodedCol4 = decodeSpiceCursorToRgba({
      flags: 0,
      header: { unique: 47, type: Constants.SPICE_CURSOR_TYPE_COLOR4, width: 2, height: 1, hot_spot_x: 0, hot_spot_y: 0 },
      data: col4.buffer,
    });
    expect(decodedCol4!.width).toBe(1);
    expect(Array.from(decodedCol4!.rgba)).toEqual([0x11, 0x22, 0x33, 255]);

    // 7. Lossless 64-bit cache key avoids JS 53-bit number collisions
    const idBufA = new ArrayBuffer(8);
    new DataView(idBufA).setUint32(0, 1, true);
    new DataView(idBufA).setUint32(4, 0xffff8880, true);
    const idBufB = new ArrayBuffer(8);
    new DataView(idBufB).setUint32(0, 2, true);
    new DataView(idBufB).setUint32(4, 0xffff8880, true);
    expect(readUint64CacheKey(idBufA, 0)).not.toBe(readUint64CacheKey(idBufB, 0));
  });

  it('handles full SPICE cursor state machine (INIT cache, HIDE->MOVE unhide, HIDE->SET same unique, client-mode visible=0 shape, INVAL_ONE/ALL/RESET, View-Only sync)', () => {
    const screen = document.createElement('div');
    screen.id = 'spice-screen-cursor-fsm';
    document.body.append(screen);

    let viewOnlyFlag = false;
    const session = new EmbeddedSpiceSession({
      wsUrl: 'ws://127.0.0.1:40014',
      screenId: screen.id,
      password: '',
      isViewOnly: () => viewOnlyFlag,
    });

    const buildAlphaCursorSet = (
      idLo: number,
      idHi: number,
      flags: number,
      visible: number,
      rgbaColor?: [number, number, number, number]
    ): ArrayBuffer => {
      const hasData = rgbaColor !== undefined && (flags & Constants.SPICE_CURSOR_FLAGS_FROM_CACHE) === 0;
      const buf = new ArrayBuffer(7 + 17 + (hasData ? 4 : 0));
      const dv = new DataView(buf);
      dv.setUint16(0, 10, true); // x
      dv.setUint16(2, 20, true); // y
      dv.setUint8(4, visible);
      dv.setUint16(5, flags, true);
      dv.setUint32(7, idLo, true);
      dv.setUint32(11, idHi, true);
      dv.setUint8(15, Constants.SPICE_CURSOR_TYPE_ALPHA);
      dv.setUint16(16, 1, true); // width
      dv.setUint16(18, 1, true); // height
      dv.setUint16(20, 0, true); // hot_spot_x
      dv.setUint16(22, 0, true); // hot_spot_y
      if (hasData && rgbaColor) {
        // SPICE wire order is BGRA
        dv.setUint8(24, rgbaColor[2]);
        dv.setUint8(25, rgbaColor[1]);
        dv.setUint8(26, rgbaColor[0]);
        dv.setUint8(27, rgbaColor[3]);
      }
      return buf;
    };

    try {
      const conn = (session as unknown as { conn: Record<string, unknown> }).conn as {
        mouse_mode?: number;
        process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        cursor?: {
          process_channel_message: (msg: { type: number; data: ArrayBuffer }) => boolean;
        };
      };

      // Register Cursor channel and switch to CLIENT mouse mode
      const chanBuf = new ArrayBuffer(6);
      const cdv = new DataView(chanBuf);
      cdv.setUint32(0, 1, true);
      cdv.setUint8(4, Constants.SPICE_CHANNEL_CURSOR);
      cdv.setUint8(5, 0);
      conn.process_channel_message({ type: Constants.SPICE_MSG_MAIN_CHANNELS_LIST, data: chanBuf });
      conn.mouse_mode = Constants.SPICE_MOUSE_MODE_CLIENT;

      // 1. SPICE_MSG_CURSOR_INIT caches and applies the initial left_ptr cursor (64-bit ID > 2^53)
      const initBuf = new ArrayBuffer(11 + 17 + 4);
      const idv = new DataView(initBuf);
      idv.setUint16(0, 0, true); // x
      idv.setUint16(2, 0, true); // y
      idv.setUint16(4, 0, true); // trail_length
      idv.setUint16(6, 0, true); // trail_frequency
      idv.setUint8(8, 1); // visible
      idv.setUint16(9, Constants.SPICE_CURSOR_FLAGS_CACHE_ME, true);
      idv.setUint32(11, 1, true); // unique lo
      idv.setUint32(15, 0xffff8880, true); // unique hi
      idv.setUint8(19, Constants.SPICE_CURSOR_TYPE_ALPHA);
      idv.setUint16(20, 1, true);
      idv.setUint16(22, 1, true);
      idv.setUint16(24, 0, true);
      idv.setUint16(26, 0, true);
      idv.setUint8(28, 255); // B
      idv.setUint8(29, 255); // G
      idv.setUint8(30, 255); // R
      idv.setUint8(31, 255); // A

      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_INIT, data: initBuf });
      const leftPtrCss = screen.style.cursor;
      expect(leftPtrCss).toMatch(/^url\("data:image\/png;base64,/);

      // 2. SPICE_MSG_CURSOR_SET with a new hand2 cursor (even if visible=0 in CLIENT mode) caches and shows it
      const handSet = buildAlphaCursorSet(
        2,
        0xffff8880,
        Constants.SPICE_CURSOR_FLAGS_CACHE_ME,
        0,
        [255, 0, 0, 255]
      );
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_SET, data: handSet });
      const handCss = screen.style.cursor;
      expect(handCss).toMatch(/^url\("data:image\/png;base64,/);
      expect(handCss).not.toBe(leftPtrCss);

      // 3. SPICE_MSG_CURSOR_HIDE hides cursor, then SPICE_MSG_CURSOR_MOVE (`cursor_show`) immediately restores hand2
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_HIDE, data: new ArrayBuffer(0) });
      expect(screen.style.cursor).toBe('none');

      const moveBuf = new ArrayBuffer(4);
      new DataView(moveBuf).setUint16(0, 50, true);
      new DataView(moveBuf).setUint16(2, 60, true);
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_MOVE, data: moveBuf });
      expect(screen.style.cursor).toBe(handCss);

      // 4. SPICE_MSG_CURSOR_HIDE followed by FROM_CACHE referencing the SAME hand2 unique ID restores it cleanly
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_HIDE, data: new ArrayBuffer(0) });
      expect(screen.style.cursor).toBe('none');
      const handFromCache = buildAlphaCursorSet(2, 0xffff8880, Constants.SPICE_CURSOR_FLAGS_FROM_CACHE, 1);
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_SET, data: handFromCache });
      expect(screen.style.cursor).toBe(handCss);

      // 5. FROM_CACHE referencing the initial CURSOR_INIT cursor (ID lo=1, hi=0xffff8880) hits without collision
      const leftFromCache = buildAlphaCursorSet(1, 0xffff8880, Constants.SPICE_CURSOR_FLAGS_FROM_CACHE, 1);
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_SET, data: leftFromCache });
      expect(screen.style.cursor).toBe(leftPtrCss);

      // 6. View-Only mode forces 'default' without losing the active guest cursor when toggled back off
      viewOnlyFlag = true;
      session.syncCursorForViewOnly();
      expect(screen.style.cursor).toBe('default');
      viewOnlyFlag = false;
      session.syncCursorForViewOnly();
      expect(screen.style.cursor).toBe(leftPtrCss);

      // 7. SPICE_MSG_CURSOR_INVAL_ONE evicts only ID lo=2 (keeping ID lo=1 cached)
      const invalOneBuf = new ArrayBuffer(8);
      new DataView(invalOneBuf).setUint32(0, 2, true);
      new DataView(invalOneBuf).setUint32(4, 0xffff8880, true);
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_INVAL_ONE, data: invalOneBuf });

      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_SET, data: handFromCache });
      expect(screen.style.cursor).toBe('default'); // evicted -> safe 'default' fallback
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_SET, data: leftFromCache });
      expect(screen.style.cursor).toBe(leftPtrCss); // still cached!

      // 8. SPICE_MSG_CURSOR_INVAL_ALL clears remaining cache, and SPICE_MSG_CURSOR_RESET resets to 'default'
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_INVAL_ALL, data: new ArrayBuffer(0) });
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_SET, data: leftFromCache });
      expect(screen.style.cursor).toBe('default');

      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_HIDE, data: new ArrayBuffer(0) });
      expect(screen.style.cursor).toBe('none');
      conn.cursor!.process_channel_message({ type: Constants.SPICE_MSG_CURSOR_RESET, data: new ArrayBuffer(0) });
      expect(screen.style.cursor).toBe('default');
    } finally {
      session.stop();
    }
  });
});
