import { Constants } from '@spice-project/spice-html5/src/enums.js';
import { KeyNames } from '@spice-project/spice-html5/src/atKeynames.js';
import * as Messages from '@spice-project/spice-html5/src/spicemsg.js';
import { SpiceMainConn } from '@spice-project/spice-html5/src/main.js';
import { SpiceDisplayConn } from '@spice-project/spice-html5/src/display.js';
import * as Inputs from '@spice-project/spice-html5/src/inputs.js';
import { SpiceCursorConn } from '@spice-project/spice-html5/src/cursor.js';
import { SpicePlaybackConn } from '@spice-project/spice-html5/src/playback.js';
import { SpiceWireReader } from '@spice-project/spice-html5/src/wire.js';
import * as Quic from '@spice-project/spice-html5/src/quic.js';
import { convert_spice_lz_to_web } from '@spice-project/spice-html5/src/lz.js';
import { convert_spice_bitmap_to_web } from '@spice-project/spice-html5/src/bitmap.js';
import { SpiceRect } from '@spice-project/spice-html5/src/spicetype.js';
import type {
  SpiceClip,
  SpiceCursor,
  SpiceImageDescriptor,
} from '@spice-project/spice-html5/src/spicetype.js';
import type {
  SpiceConn,
  SpiceConnOptions,
  SpiceCursorConn as SpiceCursorConnType,
  SpiceDisplayConn as SpiceDisplayConnType,
  SpiceDisplayStream,
  SpiceDrawCopyHelperArgs,
  SpiceInputsConn as SpiceInputsConnType,
  SpiceMainConn as SpiceMainConnType,
} from '@spice-project/spice-html5/src/spiceconn.js';

export interface EmbeddedSpiceOptions {
  wsUrl: string;
  screenId: string;
  password?: string;
  isViewOnly: () => boolean;
  onConnected?: () => void;
  onAgentReady?: () => void;
  onSurfaceResize?: (width: number, height: number, canvas: HTMLCanvasElement) => void;
  onError?: (message: string, kind: 'auth' | 'tls' | 'network' | 'protocol') => void;
}

type SurfaceCanvas = HTMLCanvasElement & {
  context?: CanvasRenderingContext2D | null;
  sc?: EmbeddedMainConnInternal;
  __aitHandlers?: {
    mousemove: (e: MouseEvent) => void;
    mousedown: (e: MouseEvent) => void;
    contextmenu: (e: MouseEvent) => void;
    mouseup: (e: MouseEvent) => void;
    windowMouseup: (e: MouseEvent) => void;
    keydown: (e: KeyboardEvent) => void;
    keyup: (e: KeyboardEvent) => void;
    wheel: (e: WheelEvent) => void;
    mouseout: (e: MouseEvent) => void;
  };
};

interface EmbeddedMainConnInternal extends SpiceMainConnType {
  __aitOpts: EmbeddedSpiceOptions;
  __aitPrimaryCanvas: HTMLCanvasElement | null;
  __aitStopped: boolean;
  __aitMouseController?: SpiceMouseInputController | null;
}

/**
 * O(N) chunked binary byte queue that replaces upstream `spice-html5/src/wire.js`'s
 * quadratic O(N^2) `combine_array_buffers` + full-tail `mb.slice(needed)` reassembly.
 */
class FastWireQueue {
  private chunks: Uint8Array[] = [];
  private headIdx = 0;
  private headOffset = 0;
  public bufferedBytes = 0;

  public push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.byteLength;
  }

  public consume(needed: number): ArrayBuffer {
    const head = this.chunks[this.headIdx];
    const headRemaining = head.byteLength - this.headOffset;

    // Fast path 1: exact single-chunk match (zero copy)
    if (
      this.headOffset === 0 &&
      head.byteLength === needed &&
      head.byteOffset === 0 &&
      head.buffer instanceof ArrayBuffer &&
      head.buffer.byteLength === needed
    ) {
      this.headIdx++;
      this.bufferedBytes -= needed;
      this.compactIfNeeded();
      return head.buffer;
    }

    // Fast path 2: requested slice fits within the current head chunk (zero tail-slicing)
    if (needed <= headRemaining) {
      const start = head.byteOffset + this.headOffset;
      const out = head.buffer.slice(start, start + needed) as ArrayBuffer;
      this.headOffset += needed;
      this.bufferedBytes -= needed;
      if (this.headOffset === head.byteLength) {
        this.headIdx++;
        this.headOffset = 0;
        this.compactIfNeeded();
      }
      return out;
    }

    // Multi-chunk path: single exact allocation and linear O(N) copy
    const out = new Uint8Array(needed);
    let written = 0;
    while (written < needed) {
      const cur = this.chunks[this.headIdx];
      const avail = cur.byteLength - this.headOffset;
      const take = Math.min(avail, needed - written);
      out.set(cur.subarray(this.headOffset, this.headOffset + take), written);
      written += take;
      this.headOffset += take;
      this.bufferedBytes -= take;
      if (this.headOffset === cur.byteLength) {
        this.headIdx++;
        this.headOffset = 0;
      }
    }
    this.compactIfNeeded();
    return out.buffer;
  }

  public reset(): void {
    this.chunks = [];
    this.headIdx = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
  }

  private compactIfNeeded(): void {
    if (this.headIdx >= this.chunks.length) {
      this.chunks = [];
      this.headIdx = 0;
      this.headOffset = 0;
    } else if (this.headIdx >= 64) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }
}

type PatchedWireReaderInstance = SpiceWireReader & {
  __aitQueue?: FastWireQueue;
};

let fastWireReaderInstalled = false;

/**
 * Upgrades `SpiceWireReader.prototype.inbound` in place (idempotently) so every SPICE
 * WebSocket channel (Main, Display, Inputs, Cursor, Playback) uses linear O(N) chunk-queue
 * reassembly instead of O(N^2) `combine_array_buffers` loops.
 */
function ensureFastSpiceWireReaderInstalled(): void {
  if (fastWireReaderInstalled) return;
  fastWireReaderInstalled = true;

  SpiceWireReader.prototype.inbound = function (this: PatchedWireReaderInstance, mb: ArrayBuffer): void {
    const state = this.sc?.state;
    if (state === 'closing' || state === 'error') {
      this.__aitQueue?.reset();
      return;
    }
    if (!(mb instanceof ArrayBuffer) || mb.byteLength === 0) return;

    let queue = this.__aitQueue;
    if (!queue) {
      queue = new FastWireQueue();
      this.__aitQueue = queue;
    }

    queue.push(new Uint8Array(mb));

    while (this.needed > 0 && queue.bufferedBytes >= this.needed) {
      const curState = this.sc?.state;
      if (curState === 'closing' || curState === 'error') {
        queue.reset();
        return;
      }
      const frame = queue.consume(this.needed);
      this.callback.call(this.sc, frame, this.saved_msg_header || undefined);
    }
  };
}

/**
 * Standalone O(N) SPICE wire reader mirroring `SpiceWireReader`'s exact state machine,
 * exported for direct unit testing and diagnostics.
 */
export class FastSpiceWireReader {
  public sc: { state?: string };
  public callback: (mb: ArrayBuffer, savedHeader?: unknown) => void;
  public needed = 0;
  public saved_msg_header: unknown = undefined;
  private readonly queue = new FastWireQueue();

  constructor(sc: { state?: string }, callback: (mb: ArrayBuffer, savedHeader?: unknown) => void) {
    this.sc = sc;
    this.callback = callback;
  }

  public inbound(mb: ArrayBuffer): void {
    if (this.sc.state === 'closing' || this.sc.state === 'error') {
      this.queue.reset();
      return;
    }
    if (!(mb instanceof ArrayBuffer) || mb.byteLength === 0) return;

    this.queue.push(new Uint8Array(mb));
    while (this.needed > 0 && this.queue.bufferedBytes >= this.needed) {
      if (this.sc.state === 'closing' || this.sc.state === 'error') {
        this.queue.reset();
        return;
      }
      const frame = this.queue.consume(this.needed);
      this.callback.call(this.sc, frame, this.saved_msg_header || undefined);
    }
  }

  public request(n: number): void {
    this.needed = n;
  }

  public save_header(h: unknown): void {
    this.saved_msg_header = h;
  }

  public clear_header(): void {
    this.saved_msg_header = undefined;
  }

  public bufferedByteLength(): number {
    return this.queue.bufferedBytes;
  }
}

export interface SpiceInputChannelLike {
  state: string;
  waiting_for_ack: number;
  send_msg(msg: unknown): void;
}

export interface SpiceInputMainLike {
  mouse_mode?: number;
  buttons_state?: number;
  mousex?: number;
  mousey?: number;
  inputs?: SpiceInputChannelLike;
  cursor?: {
    spice_simulated_cursor?: HTMLImageElement & { spice_hot_x?: number; spice_hot_y?: number };
  };
}

/**
 * Credit-aware, rAF-coalesced, click-flushing SPICE mouse input controller.
 *
 * Fixes three upstream `spice-html5/src/inputs.js` stalls that make remote clicks feel
 * unresponsive over WAN / SSH bastion tunnels:
 * 1. Coalesces high-frequency `mousemove` events to at most 1 packet per animation frame
 *    while preserving the latest coordinates whenever SPICE's `waiting_for_ack` window (8)
 *    fills up (and accumulating relative deltas in Server mouse mode with zero lost motion).
 * 2. Immediately flushes the latest resting coordinates as soon as `SPICE_MSG_INPUTS_MOUSE_MOTION_ACK`
 *    frees credits instead of leaving the guest cursor stranded until the next mouse move.
 * 3. Force-flushes the exact `(x, y)` framebuffer coordinates immediately BEFORE every
 *    `mousedown`, `mouseup`, and `wheel` packet so clicks ALWAYS land on the clicked pixel
 *    on the very first click.
 */
export class SpiceMouseInputController {
  private readonly canvas: HTMLCanvasElement;
  private readonly getMainConn: () => SpiceInputMainLike | undefined;
  private readonly allowInput: () => boolean;
  private readonly maxMotionInFlight = 2 * Constants.SPICE_INPUT_MOTION_ACK_BUNCH;

  private buttonMask = 0;
  private lastSentX: number | null = null;
  private lastSentY: number | null = null;
  private pendingAbs: { x: number; y: number } | null = null;
  private lastRelAnchor: { x: number; y: number } | null = null;
  private pendingDeltaX = 0;
  private pendingDeltaY = 0;
  private rafId: number | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    getMainConn: () => SpiceInputMainLike | undefined,
    allowInput: () => boolean
  ) {
    this.canvas = canvas;
    this.getMainConn = getMainConn;
    this.allowInput = allowInput;
  }

  public mapCanvasCoords(e: { clientX: number; clientY: number }): { x: number; y: number } | null {
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (!w || !h) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.max(0, Math.min(w - 1, Math.floor(((e.clientX - rect.left) / rect.width) * w)));
    const y = Math.max(0, Math.min(h - 1, Math.floor(((e.clientY - rect.top) / rect.height) * h)));
    return { x, y };
  }

  private isClientMode(main: SpiceInputMainLike): boolean {
    return main.mouse_mode === Constants.SPICE_MOUSE_MODE_CLIENT;
  }

  private cancelPendingRaf(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private scheduleMoveFlush(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.flushMotion(false);
    });
  }

  public flushMotion(force: boolean): boolean {
    const main = this.getMainConn();
    const inputs = main?.inputs;
    if (!main || !inputs || inputs.state !== 'ready') return false;
    if (!force && (inputs.waiting_for_ack ?? 0) >= this.maxMotionInFlight) return false;

    if (this.isClientMode(main)) {
      if (!this.pendingAbs) return false;
      const { x, y } = this.pendingAbs;
      this.pendingAbs = null;
      if (x === this.lastSentX && y === this.lastSentY) return false;

      const move = new Messages.SpiceMsgcMousePosition(main);
      move.x = x;
      move.y = y;
      move.buttons_state = this.buttonMask;
      move.display_id = 0;

      const msg = new Messages.SpiceMiniData();
      msg.build_msg(Constants.SPICE_MSGC_INPUTS_MOUSE_POSITION, move);
      inputs.send_msg(msg);
      inputs.waiting_for_ack = (inputs.waiting_for_ack ?? 0) + 1;
      this.lastSentX = x;
      this.lastSentY = y;
      main.mousex = x;
      main.mousey = y;
      return true;
    }

    if (this.pendingDeltaX === 0 && this.pendingDeltaY === 0) return false;
    const dx = this.pendingDeltaX;
    const dy = this.pendingDeltaY;
    this.pendingDeltaX = 0;
    this.pendingDeltaY = 0;

    const move = new Messages.SpiceMsgcMouseMotion(main);
    move.x = dx;
    move.y = dy;
    move.buttons_state = this.buttonMask;
    move.display_id = 0;

    const msg = new Messages.SpiceMiniData();
    msg.build_msg(Constants.SPICE_MSGC_INPUTS_MOUSE_MOTION, move);
    inputs.send_msg(msg);
    inputs.waiting_for_ack = (inputs.waiting_for_ack ?? 0) + 1;
    return true;
  }

  private flushPositionForAction(e: { clientX: number; clientY: number }): void {
    this.cancelPendingRaf();
    const main = this.getMainConn();
    if (!main) return;
    const coords = this.mapCanvasCoords(e);
    if (!coords) {
      this.flushMotion(true);
      return;
    }

    if (this.isClientMode(main)) {
      this.pendingAbs = coords;
      this.flushMotion(true);
    } else {
      if (this.lastRelAnchor !== null) {
        this.pendingDeltaX += coords.x - this.lastRelAnchor.x;
        this.pendingDeltaY += coords.y - this.lastRelAnchor.y;
      }
      this.lastRelAnchor = coords;
      this.flushMotion(true);
    }
  }

  public handleMouseMove(e: MouseEvent): void {
    if (!this.allowInput()) return;
    const coords = this.mapCanvasCoords(e);
    if (!coords) return;

    const main = this.getMainConn();
    if (!main) return;

    const simCursor = main.cursor?.spice_simulated_cursor;
    if (simCursor) {
      simCursor.style.display = 'block';
      simCursor.style.left = `${coords.x - (simCursor.spice_hot_x ?? 0)}px`;
      simCursor.style.top = `${coords.y - (simCursor.spice_hot_y ?? 0)}px`;
    }

    if (this.isClientMode(main)) {
      this.lastRelAnchor = null;
      this.pendingDeltaX = 0;
      this.pendingDeltaY = 0;
      if (this.pendingAbs && this.pendingAbs.x === coords.x && this.pendingAbs.y === coords.y) {
        return;
      }
      if (!this.pendingAbs && this.lastSentX === coords.x && this.lastSentY === coords.y) {
        return;
      }
      this.pendingAbs = coords;
    } else {
      this.pendingAbs = null;
      if (this.lastRelAnchor === null) {
        this.lastRelAnchor = coords;
        return;
      }
      const dx = coords.x - this.lastRelAnchor.x;
      const dy = coords.y - this.lastRelAnchor.y;
      this.lastRelAnchor = coords;
      if (dx === 0 && dy === 0) return;
      this.pendingDeltaX += dx;
      this.pendingDeltaY += dy;
    }

    this.scheduleMoveFlush();
  }

  public handleMouseDown(e: MouseEvent): void {
    this.canvas.focus();
    e.preventDefault();
    if (!this.allowInput()) return;
    if (e.button < 0 || e.button > 2) return;

    const main = this.getMainConn();
    const inputs = main?.inputs;
    if (!main || !inputs || inputs.state !== 'ready') return;

    // Guarantee the guest cursor is at the exact clicked pixel before MousePress fires
    this.flushPositionForAction(e);

    const bit = 1 << e.button;
    this.buttonMask |= bit;
    main.buttons_state = this.buttonMask;

    const press = new Messages.SpiceMsgcMousePress();
    press.button = e.button + 1;
    press.buttons_state = this.buttonMask;

    const msg = new Messages.SpiceMiniData();
    msg.build_msg(Constants.SPICE_MSGC_INPUTS_MOUSE_PRESS, press);
    inputs.send_msg(msg);
  }

  public handleMouseUp(e: MouseEvent): void {
    e.preventDefault();
    if (!this.allowInput()) return;
    if (e.button < 0 || e.button > 2) return;

    const main = this.getMainConn();
    const inputs = main?.inputs;
    if (!main || !inputs || inputs.state !== 'ready') return;

    this.flushPositionForAction(e);

    const bit = 1 << e.button;
    this.buttonMask &= ~bit;
    main.buttons_state = this.buttonMask;

    const release = new Messages.SpiceMsgcMouseRelease();
    release.button = e.button + 1;
    release.buttons_state = this.buttonMask;

    const msg = new Messages.SpiceMiniData();
    msg.build_msg(Constants.SPICE_MSGC_INPUTS_MOUSE_RELEASE, release);
    inputs.send_msg(msg);
  }

  public handleWindowMouseUp(e: MouseEvent): void {
    if (this.buttonMask === 0 || e.target === this.canvas) return;
    const main = this.getMainConn();
    const inputs = main?.inputs;
    const heldMask = this.buttonMask;
    this.buttonMask = 0;
    if (main) {
      main.buttons_state = 0;
    }
    if (!main || !inputs || inputs.state !== 'ready' || !this.allowInput()) return;

    for (let btn = 0; btn <= 2; btn++) {
      if ((heldMask & (1 << btn)) !== 0) {
        const release = new Messages.SpiceMsgcMouseRelease();
        release.button = btn + 1;
        release.buttons_state = 0;
        const msg = new Messages.SpiceMiniData();
        msg.build_msg(Constants.SPICE_MSGC_INPUTS_MOUSE_RELEASE, release);
        inputs.send_msg(msg);
      }
    }
  }

  public handleWheel(e: WheelEvent): void {
    if (!this.allowInput()) return;
    e.preventDefault();
    const main = this.getMainConn();
    const inputs = main?.inputs;
    if (!main || !inputs || inputs.state !== 'ready') return;

    this.flushPositionForAction(e);

    const wheelBtn = e.deltaY < 0 ? Constants.SPICE_MOUSE_BUTTON_UP : Constants.SPICE_MOUSE_BUTTON_DOWN;
    const press = new Messages.SpiceMsgcMousePress();
    press.button = wheelBtn;
    press.buttons_state = this.buttonMask;

    const release = new Messages.SpiceMsgcMouseRelease();
    release.button = wheelBtn;
    release.buttons_state = this.buttonMask;

    const msgPress = new Messages.SpiceMiniData();
    msgPress.build_msg(Constants.SPICE_MSGC_INPUTS_MOUSE_PRESS, press);
    inputs.send_msg(msgPress);

    const msgRelease = new Messages.SpiceMiniData();
    msgRelease.build_msg(Constants.SPICE_MSGC_INPUTS_MOUSE_RELEASE, release);
    inputs.send_msg(msgRelease);
  }

  public onMotionAck(): void {
    if (!this.allowInput()) return;
    this.cancelPendingRaf();
    this.flushMotion(false);
  }

  public dispose(): void {
    this.cancelPendingRaf();
    this.pendingAbs = null;
    this.lastRelAnchor = null;
    this.pendingDeltaX = 0;
    this.pendingDeltaY = 0;
    this.buttonMask = 0;
  }
}

/**
 * Classifies whether a SPICE client error indicates rejected/missing password or ticket.
 */
export function isSpiceAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('permission denied') ||
    lower.includes('bad password') ||
    lower.includes('invalid password') ||
    lower.includes('link error 7')
  );
}

/**
 * Classifies whether a SPICE protocol mismatch likely indicates a TLS-only SPICE port
 * (e.g. TLS ServerHello 0x16 received instead of plaintext `REDQ` header).
 */
export function isSpiceTlsMismatchError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('magic mismatch') ||
    lower.includes('unexpected protocol mismatch') ||
    lower.includes('tls-encrypted')
  );
}

function classifySpiceError(message: string): 'auth' | 'tls' | 'network' | 'protocol' {
  if (isSpiceAuthError(message)) return 'auth';
  if (isSpiceTlsMismatchError(message)) return 'tls';
  const lower = message.toLowerCase();
  if (
    lower.includes('connection refused') ||
    lower.includes('timed out') ||
    lower.includes('websocket') ||
    lower.includes('unexpected close')
  ) {
    return 'network';
  }
  return 'protocol';
}

function extractErrorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'type' in err && (err as { type?: unknown }).type === 'error') {
    return 'WebSocket connection to local SPICE bridge failed.';
  }
  try {
    return String(err);
  } catch {
    return 'SPICE connection error';
  }
}

function toArrayBufferBlobPart(data: ArrayBuffer | Uint8Array): BlobPart {
  if (data instanceof ArrayBuffer) {
    return data;
  }
  if (data.buffer instanceof ArrayBuffer) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy;
}

/**
 * Decodes raw JPEG / MJPEG binary bytes directly via `Blob` + off-thread `createImageBitmap`
 * (Chromium libjpeg-turbo SIMD) with clean `URL.createObjectURL` fallback, eliminating
 * upstream `spice-html5`'s byte-by-byte `%xx` percent-encoding main-thread stall.
 */
function decodeJpegFast(
  data: ArrayBuffer | Uint8Array,
  onDecoded: (source: ImageBitmap | HTMLImageElement) => void,
  onFailed: () => void
): void {
  const blob = new Blob([toArrayBufferBlobPart(data)], { type: 'image/jpeg' });
  if (typeof createImageBitmap === 'function') {
    createImageBitmap(blob).then(
      (bitmap) => {
        try {
          onDecoded(bitmap);
        } finally {
          bitmap.close();
        }
      },
      () => {
        onFailed();
      }
    );
    return;
  }

  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    onDecoded(img);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    onFailed();
  };
  img.src = url;
}

function withOptionalClip(
  ctx: CanvasRenderingContext2D,
  clip: SpiceClip | undefined,
  draw: () => void
): void {
  const rects = clip?.type === Constants.SPICE_CLIP_TYPE_RECTS ? clip.rects?.rects : undefined;
  if (!rects || rects.length === 0) {
    draw();
    return;
  }
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    ctx.rect(r.left, r.top, r.right - r.left, r.bottom - r.top);
  }
  ctx.clip();
  draw();
  ctx.restore();
}

function sendDisplayStreamReport(
  display: SpiceDisplayConnType,
  stream: SpiceDisplayStream,
  msgMmTime: number,
  timeUntilDue: number
): void {
  const report = stream.report;
  if (!report) return;
  report.num_frames++;
  if (report.start_frame_mm_time === 0) {
    report.start_frame_mm_time = msgMmTime;
  }
  const maxWin = stream.max_window_size ?? 0;
  const timeoutMs = stream.timeout_ms ?? 0;
  if (report.num_frames > maxWin || msgMmTime - report.start_frame_mm_time > timeoutMs) {
    report.end_frame_mm_time = msgMmTime;
    report.last_frame_delay = timeUntilDue;

    const msg = new Messages.SpiceMiniData();
    msg.build_msg(Constants.SPICE_MSGC_DISPLAY_STREAM_REPORT, report);
    display.send_msg(msg);

    report.start_frame_mm_time = 0;
    report.num_frames = 0;
    report.num_drops = 0;
  }
}

/**
 * Creates a guarded SpiceInputsConn that clamps `waiting_for_ack`, immediately flushes
 * queued mouse motion upon `SPICE_MSG_INPUTS_MOUSE_MOTION_ACK`, and safely drops writes
 * if the socket is already closing.
 */
const WS_READY_STATE_OPEN = 1;

function createPatchedInputsConn(connOpts: SpiceConnOptions): SpiceInputsConnType {
  const inputs = Object.create(Inputs.SpiceInputsConn.prototype) as SpiceInputsConnType;
  const origProcess = Inputs.SpiceInputsConn.prototype.process_channel_message;
  const origSendMsg = Inputs.SpiceInputsConn.prototype.send_msg;

  inputs.send_msg = function (this: SpiceInputsConnType, msg: unknown): void {
    if (this.state === 'closing' || !this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) {
      return;
    }
    origSendMsg.call(this, msg);
  };

  inputs.process_channel_message = function (
    this: SpiceInputsConnType,
    msg: { type: number; data: ArrayBuffer }
  ): boolean {
    if (msg.type === Constants.SPICE_MSG_INPUTS_MOUSE_MOTION_ACK) {
      this.waiting_for_ack = Math.max(
        0,
        (this.waiting_for_ack ?? 0) - Constants.SPICE_INPUT_MOTION_ACK_BUNCH
      );
      const parent = this.parent as EmbeddedMainConnInternal | undefined;
      parent?.__aitMouseController?.onMotionAck();
      return true;
    }
    return origProcess.call(this, msg);
  };

  Inputs.SpiceInputsConn.apply(inputs, [connOpts]);
  return inputs;
}

/**
 * Creates a GPU-accelerated, session-isolated SpiceDisplayConn that:
 * - Avoids global `spice_surface_0` ID collisions and uses `{ alpha: false }` on opaque xRGB surfaces
 * - Performs zero-readback GPU `drawImage` blits for `COPY_BITS` and `SURFACE` draws
 * - Decodes `JPEG`, `JPEG_ALPHA`, and `MJPEG` streams off-thread via `Blob` + `createImageBitmap`
 * - Reuses a single scratch canvas for alpha compositing instead of creating DOM nodes per draw
 * - Wires our credit-aware, click-flushing `SpiceMouseInputController`
 */
export function createPatchedDisplayConn(connOpts: SpiceConnOptions): SpiceDisplayConnType {
  const display = Object.create(SpiceDisplayConn.prototype) as SpiceDisplayConnType;
  const origProcess = SpiceDisplayConn.prototype.process_channel_message;
  const origSendMsg = SpiceDisplayConn.prototype.send_msg;

  let scratchCanvas: HTMLCanvasElement | null = null;
  let scratchCtx: CanvasRenderingContext2D | null = null;

  const getScratch = (
    w: number,
    h: number
  ): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null => {
    if (w <= 0 || h <= 0) return null;
    if (!scratchCanvas) {
      scratchCanvas = document.createElement('canvas');
      scratchCtx = scratchCanvas.getContext('2d');
    }
    if (!scratchCtx) return null;
    if (scratchCanvas.width !== w || scratchCanvas.height !== h) {
      scratchCanvas.width = w;
      scratchCanvas.height = h;
    } else {
      scratchCtx.clearRect(0, 0, w, h);
    }
    scratchCtx.globalCompositeOperation = 'source-over';
    return { canvas: scratchCanvas, ctx: scratchCtx };
  };

  display.send_msg = function (this: SpiceDisplayConnType, msg: unknown): void {
    if (this.state === 'closing' || !this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) {
      return;
    }
    origSendMsg.call(this, msg);
  };

  display.draw_copy_helper = function (this: SpiceDisplayConnType, o: SpiceDrawCopyHelperArgs): boolean {
    const surface = this.surfaces?.[o.base.surface_id];
    const ctx = surface?.canvas?.context;
    if (!surface || !ctx) return true;

    const srcLeft = o.src_area?.left ?? 0;
    const srcTop = o.src_area?.top ?? 0;
    const srcW = o.src_area ? o.src_area.right - srcLeft : o.image_data.width;
    const srcH = o.src_area ? o.src_area.bottom - srcTop : o.image_data.height;
    const dstX = o.base.box.left;
    const dstY = o.base.box.top;

    // For opaque 32_xRGB surfaces created with `{ alpha: false }`, `putImageData` already
    // ignores alpha in hardware — no CPU `stripAlpha` loop or scratch canvas is needed.
    if (o.has_alpha && surface.format === Constants.SPICE_SURFACE_FMT_32_ARGB) {
      const scratch = getScratch(o.image_data.width, o.image_data.height);
      if (scratch) {
        scratch.ctx.putImageData(o.image_data, 0, 0);
        withOptionalClip(ctx, o.base.clip, () => {
          ctx.drawImage(
            scratch.canvas,
            srcLeft,
            srcTop,
            srcW,
            srcH,
            dstX,
            dstY,
            o.base.box.right - dstX,
            o.base.box.bottom - dstY
          );
        });
      }
    } else if (srcLeft > 0 || srcTop > 0 || srcW !== o.image_data.width || srcH !== o.image_data.height) {
      ctx.putImageData(o.image_data, dstX - srcLeft, dstY - srcTop, srcLeft, srcTop, srcW, srcH);
    } else {
      ctx.putImageData(o.image_data, dstX, dstY);
    }

    if (o.descriptor && (o.descriptor.flags & Constants.SPICE_IMAGE_FLAGS_CACHE_ME)) {
      if (!this.cache) this.cache = {};
      this.cache[o.descriptor.id] = o.image_data;
    }

    surface.draw_count = (surface.draw_count ?? 0) + 1;
    return true;
  };

  display.hook_events = function (this: SpiceDisplayConnType) {
    if (this.primary_surface === undefined || !this.surfaces) return;
    const surface = this.surfaces[this.primary_surface];
    if (!surface?.canvas) return;
    const canvas = surface.canvas as SurfaceCanvas;
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    if (!parent) return;

    this.unhook_events();
    canvas.sc = parent;

    const allowInput = () => !parent.__aitStopped && !parent.__aitOpts.isViewOnly();
    const mouseCtrl = new SpiceMouseInputController(canvas, () => parent, allowInput);
    parent.__aitMouseController = mouseCtrl;

    const handlers: NonNullable<SurfaceCanvas['__aitHandlers']> = {
      mousemove: (e: MouseEvent) => mouseCtrl.handleMouseMove(e),
      mousedown: (e: MouseEvent) => mouseCtrl.handleMouseDown(e),
      contextmenu: (e: MouseEvent) => {
        e.preventDefault();
        Inputs.handle_contextmenu.call(canvas, e);
      },
      mouseup: (e: MouseEvent) => mouseCtrl.handleMouseUp(e),
      windowMouseup: (e: MouseEvent) => mouseCtrl.handleWindowMouseUp(e),
      keydown: (e: KeyboardEvent) => {
        if (!allowInput()) return;
        Inputs.handle_keydown.call(canvas, e);
      },
      keyup: (e: KeyboardEvent) => {
        if (!allowInput()) return;
        Inputs.handle_keyup.call(canvas, e);
      },
      wheel: (e: WheelEvent) => mouseCtrl.handleWheel(e),
      mouseout: () => {
        if (parent.cursor?.spice_simulated_cursor) {
          parent.cursor.spice_simulated_cursor.style.display = 'none';
        }
      },
    };

    canvas.__aitHandlers = handlers;
    canvas.addEventListener('mousemove', handlers.mousemove);
    canvas.addEventListener('mousedown', handlers.mousedown);
    canvas.addEventListener('contextmenu', handlers.contextmenu);
    canvas.addEventListener('mouseup', handlers.mouseup);
    window.addEventListener('mouseup', handlers.windowMouseup);
    canvas.addEventListener('keydown', handlers.keydown);
    canvas.addEventListener('keyup', handlers.keyup);
    canvas.addEventListener('wheel', handlers.wheel, { passive: false });
    canvas.addEventListener('mouseout', handlers.mouseout);
  };

  display.unhook_events = function (this: SpiceDisplayConnType) {
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    if (parent?.__aitMouseController) {
      parent.__aitMouseController.dispose();
      parent.__aitMouseController = null;
    }
    if (this.primary_surface === undefined || !this.surfaces) return;
    const canvas = this.surfaces[this.primary_surface]?.canvas as SurfaceCanvas | undefined;
    const handlers = canvas?.__aitHandlers;
    if (!canvas || !handlers) return;
    canvas.removeEventListener('mousemove', handlers.mousemove);
    canvas.removeEventListener('mousedown', handlers.mousedown);
    canvas.removeEventListener('contextmenu', handlers.contextmenu);
    canvas.removeEventListener('mouseup', handlers.mouseup);
    window.removeEventListener('mouseup', handlers.windowMouseup);
    canvas.removeEventListener('keydown', handlers.keydown);
    canvas.removeEventListener('keyup', handlers.keyup);
    canvas.removeEventListener('wheel', handlers.wheel);
    canvas.removeEventListener('mouseout', handlers.mouseout);
    canvas.__aitHandlers = undefined;
  };

  display.delete_surface = function (this: SpiceDisplayConnType, surfaceId: number) {
    const surface = this.surfaces?.[surfaceId];
    const canvas = surface?.canvas;
    if (this.primary_surface === surfaceId) {
      this.unhook_events();
      this.primary_surface = undefined;
      const parent = this.parent as EmbeddedMainConnInternal | undefined;
      if (parent && parent.__aitPrimaryCanvas === canvas) {
        parent.__aitPrimaryCanvas = null;
      }
    }
    if (canvas && canvas.parentNode) {
      canvas.parentNode.removeChild(canvas);
    }
    if (this.surfaces) {
      delete this.surfaces[surfaceId];
    }
  };

  display.destroy_surfaces = function (this: SpiceDisplayConnType) {
    if (this.surfaces) {
      for (const idStr of Object.keys(this.surfaces)) {
        this.delete_surface(Number(idStr));
      }
      this.surfaces = undefined;
    }
    scratchCanvas = null;
    scratchCtx = null;
    this.cache = undefined;
  };

  const drawDecodedJpeg = (
    conn: SpiceDisplayConnType,
    surfaceId: number,
    box: SpiceRect,
    clip: SpiceClip | undefined,
    descriptor: SpiceImageDescriptor | null,
    alphaImg: ImageData | undefined,
    source: ImageBitmap | HTMLImageElement,
    streamId?: number,
    msgMmTime?: number
  ) => {
    const parent = conn.parent as EmbeddedMainConnInternal | undefined;
    if (parent?.__aitStopped || conn.state === 'closing') return;

    const stream = streamId !== undefined ? conn.streams?.[streamId] : undefined;
    if (stream) {
      stream.frames_loading = Math.max(0, (stream.frames_loading ?? 0) - 1);
    }

    const surface = conn.surfaces?.[surfaceId];
    const ctx = surface?.canvas?.context;
    const dw = box.right - box.left;
    const dh = box.bottom - box.top;
    const wantsCache = Boolean(descriptor && (descriptor.flags & Constants.SPICE_IMAGE_FLAGS_CACHE_ME));

    if (alphaImg) {
      const scratch = getScratch(alphaImg.width, alphaImg.height);
      if (scratch) {
        scratch.ctx.putImageData(alphaImg, 0, 0);
        scratch.ctx.globalCompositeOperation = 'source-in';
        scratch.ctx.drawImage(source, 0, 0);
        scratch.ctx.globalCompositeOperation = 'source-over';
        if (ctx) {
          withOptionalClip(ctx, clip, () => {
            ctx.drawImage(scratch.canvas, box.left, box.top);
          });
        }
        if (wantsCache && descriptor) {
          if (!conn.cache) conn.cache = {};
          conn.cache[descriptor.id] = scratch.ctx.getImageData(0, 0, alphaImg.width, alphaImg.height);
        }
      }
    } else if (ctx && dw > 0 && dh > 0) {
      withOptionalClip(ctx, clip, () => {
        ctx.drawImage(source, box.left, box.top, dw, dh);
      });
      if (wantsCache && descriptor) {
        if (!conn.cache) conn.cache = {};
        conn.cache[descriptor.id] = ctx.getImageData(box.left, box.top, dw, dh);
      }
    } else if (wantsCache && descriptor && dw > 0 && dh > 0) {
      const scratch = getScratch(dw, dh);
      if (scratch) {
        scratch.ctx.drawImage(source, 0, 0, dw, dh);
        if (!conn.cache) conn.cache = {};
        conn.cache[descriptor.id] = scratch.ctx.getImageData(0, 0, dw, dh);
      }
    }

    if (surface) {
      surface.draw_count = (surface.draw_count ?? 0) + 1;
    }

    if (stream && stream.report && msgMmTime !== undefined && parent) {
      sendDisplayStreamReport(conn, stream, msgMmTime, msgMmTime - parent.relative_now());
    }
  };

  display.process_channel_message = function (
    this: SpiceDisplayConnType,
    msg: { type: number; data: ArrayBuffer }
  ): boolean {
    if (msg.type === Constants.SPICE_MSG_DISPLAY_COPY_BITS) {
      const copyBits = new Messages.SpiceMsgDisplayCopyBits(msg.data);
      const surface = this.surfaces?.[copyBits.base.surface_id];
      const canvas = surface?.canvas;
      const ctx = canvas?.context;
      if (!surface || !canvas || !ctx) return true;

      const sx = copyBits.src_pos.x;
      const sy = copyBits.src_pos.y;
      const dx = copyBits.base.box.left;
      const dy = copyBits.base.box.top;
      const w = Math.min(canvas.width - sx, copyBits.base.box.right - dx);
      const h = Math.min(canvas.height - sy, copyBits.base.box.bottom - dy);
      if (w > 0 && h > 0) {
        // Direct GPU-to-GPU self-blit: avoids 20-60ms synchronous `getImageData` stalls
        withOptionalClip(ctx, copyBits.base.clip, () => {
          ctx.drawImage(canvas, sx, sy, w, h, dx, dy, w, h);
        });
      }
      surface.draw_count = (surface.draw_count ?? 0) + 1;
      return true;
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_DRAW_COPY) {
      const drawCopy = new Messages.SpiceMsgDisplayDrawCopy(msg.data);
      const srcBitmap = drawCopy.data?.src_bitmap;
      if (!srcBitmap) {
        this.log_warn('DrawCopy missing src_bitmap');
        return false;
      }

      const targetSurface = this.surfaces?.[drawCopy.base.surface_id];
      const targetCtx = targetSurface?.canvas?.context;
      if (!targetSurface || !targetCtx) return true;

      const imgType = srcBitmap.descriptor.type;

      if (imgType === Constants.SPICE_IMAGE_TYPE_SURFACE) {
        const srcSurface =
          srcBitmap.surface_id !== undefined ? this.surfaces?.[srcBitmap.surface_id] : undefined;
        const srcCanvas = srcSurface?.canvas;
        if (!srcSurface || !srcCanvas) return true;

        const srcArea = drawCopy.data.src_area;
        const sw = srcArea.right - srcArea.left;
        const sh = srcArea.bottom - srcArea.top;
        const box = drawCopy.base.box;
        const dw = box.right - box.left;
        const dh = box.bottom - box.top;
        const wantsCache = Boolean(
          srcBitmap.descriptor.flags & Constants.SPICE_IMAGE_FLAGS_CACHE_ME
        );

        if (sw > 0 && sh > 0 && dw > 0 && dh > 0) {
          if (!wantsCache) {
            withOptionalClip(targetCtx, drawCopy.base.clip, () => {
              targetCtx.drawImage(
                srcCanvas,
                srcArea.left,
                srcArea.top,
                sw,
                sh,
                box.left,
                box.top,
                dw,
                dh
              );
            });
            targetSurface.draw_count = (targetSurface.draw_count ?? 0) + 1;
            return true;
          }

          if (srcCanvas.context) {
            const imgData = srcCanvas.context.getImageData(srcArea.left, srcArea.top, sw, sh);
            const computedSrcArea = new SpiceRect();
            computedSrcArea.top = 0;
            computedSrcArea.left = 0;
            computedSrcArea.right = imgData.width;
            computedSrcArea.bottom = imgData.height;
            return this.draw_copy_helper({
              base: drawCopy.base,
              src_area: computedSrcArea,
              image_data: imgData,
              tag: `copysurf.${srcBitmap.surface_id}`,
              has_alpha: srcSurface.format !== Constants.SPICE_SURFACE_FMT_32_xRGB,
              descriptor: srcBitmap.descriptor,
            });
          }
        }
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_JPEG) {
        if (!srcBitmap.jpeg?.data) {
          this.log_warn('DrawCopy missing JPEG payload');
          return false;
        }
        decodeJpegFast(
          srcBitmap.jpeg.data,
          (source) =>
            drawDecodedJpeg(
              this,
              drawCopy.base.surface_id,
              drawCopy.base.box,
              drawCopy.base.clip,
              srcBitmap.descriptor,
              undefined,
              source
            ),
          () => {
            // Ignore malformed or aborted JPEG decode
          }
        );
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_JPEG_ALPHA) {
        if (!srcBitmap.jpeg_alpha?.data) {
          this.log_warn('DrawCopy missing JPEG_ALPHA payload');
          return false;
        }
        let alphaImg: ImageData | undefined;
        if (targetSurface.format === Constants.SPICE_SURFACE_FMT_32_ARGB) {
          alphaImg = convert_spice_lz_to_web(targetCtx, srcBitmap.jpeg_alpha.alpha);
        }
        decodeJpegFast(
          srcBitmap.jpeg_alpha.data,
          (source) =>
            drawDecodedJpeg(
              this,
              drawCopy.base.surface_id,
              drawCopy.base.box,
              drawCopy.base.clip,
              srcBitmap.descriptor,
              alphaImg,
              source
            ),
          () => {
            // Ignore malformed or aborted JPEG_ALPHA decode
          }
        );
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_LZ_RGB) {
        if (!srcBitmap.lz_rgb) {
          this.log_err('null lz_rgb');
          return false;
        }
        const sourceImg = convert_spice_lz_to_web(targetCtx, srcBitmap.lz_rgb);
        if (!sourceImg) {
          this.log_warn(`Unable to interpret LZ bitmap of type ${srcBitmap.lz_rgb.type}`);
          return false;
        }
        return this.draw_copy_helper({
          base: drawCopy.base,
          src_area: drawCopy.data.src_area,
          image_data: sourceImg,
          tag: `lz_rgb.${srcBitmap.lz_rgb.type}`,
          has_alpha: srcBitmap.lz_rgb.type === Constants.LZ_IMAGE_TYPE_RGBA,
          descriptor: srcBitmap.descriptor,
        });
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_QUIC) {
        if (!srcBitmap.quic) {
          this.log_warn('DrawCopy missing QUIC payload');
          return false;
        }
        const sourceImg = Quic.convert_spice_quic_to_web(targetCtx, srcBitmap.quic);
        return this.draw_copy_helper({
          base: drawCopy.base,
          src_area: drawCopy.data.src_area,
          image_data: sourceImg,
          tag: `copyquic.${srcBitmap.quic.type}`,
          has_alpha: srcBitmap.quic.type === Quic.Constants.QUIC_IMAGE_TYPE_RGBA,
          descriptor: srcBitmap.descriptor,
        });
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_BITMAP) {
        if (!srcBitmap.bitmap) {
          this.log_err('null bitmap');
          return false;
        }
        const sourceImg = convert_spice_bitmap_to_web(targetCtx, srcBitmap.bitmap);
        if (!sourceImg) {
          this.log_warn(`Unable to interpret bitmap format ${srcBitmap.bitmap.format}`);
          return false;
        }
        return this.draw_copy_helper({
          base: drawCopy.base,
          src_area: drawCopy.data.src_area,
          image_data: sourceImg,
          tag: `bitmap.${srcBitmap.bitmap.format}`,
          has_alpha: srcBitmap.bitmap.format !== Constants.SPICE_BITMAP_FMT_32BIT,
          descriptor: srcBitmap.descriptor,
        });
      }

      if (
        imgType === Constants.SPICE_IMAGE_TYPE_FROM_CACHE ||
        imgType === Constants.SPICE_IMAGE_TYPE_FROM_CACHE_LOSSLESS
      ) {
        const cached = this.cache?.[srcBitmap.descriptor.id];
        if (!cached) {
          this.log_warn(`DrawCopy did not find image id ${srcBitmap.descriptor.id} in cache`);
          return false;
        }
        return this.draw_copy_helper({
          base: drawCopy.base,
          src_area: drawCopy.data.src_area,
          image_data: cached,
          tag: `copycache.${srcBitmap.descriptor.id}`,
          has_alpha: targetSurface.format === Constants.SPICE_SURFACE_FMT_32_ARGB,
          descriptor: srcBitmap.descriptor,
        });
      }

      this.log_warn(`DrawCopy unhandled image type: ${imgType}`);
      return false;
    }

    if (
      msg.type === Constants.SPICE_MSG_DISPLAY_STREAM_DATA ||
      msg.type === Constants.SPICE_MSG_DISPLAY_STREAM_DATA_SIZED
    ) {
      const m =
        msg.type === Constants.SPICE_MSG_DISPLAY_STREAM_DATA_SIZED
          ? new Messages.SpiceMsgDisplayStreamDataSized(msg.data)
          : new Messages.SpiceMsgDisplayStreamData(msg.data);
      const stream = this.streams?.[m.base.id];
      if (!stream) {
        return false;
      }
      if (stream.codec_type === Constants.SPICE_VIDEO_CODEC_TYPE_MJPEG) {
        const parent = this.parent as EmbeddedMainConnInternal | undefined;
        const timeUntilDue = parent ? m.base.multi_media_time - parent.relative_now() : 0;
        if (timeUntilDue < 0 && stream.frames_loading > 0) {
          if (stream.report) {
            stream.report.num_drops++;
          }
          return true;
        }
        stream.frames_loading = (stream.frames_loading ?? 0) + 1;
        const dest = m.dest || stream.dest;
        decodeJpegFast(
          m.data,
          (source) =>
            drawDecodedJpeg(
              this,
              stream.surface_id,
              dest,
              stream.clip,
              null,
              undefined,
              source,
              m.base.id,
              m.base.multi_media_time
            ),
          () => {
            stream.frames_loading = Math.max(0, (stream.frames_loading ?? 0) - 1);
          }
        );
        return true;
      }
      return origProcess.call(this, msg);
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_INVAL_ALL_PIXMAPS) {
      this.cache = {};
      return true;
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_SURFACE_CREATE) {
      if (!this.surfaces) {
        this.surfaces = {};
      }
      const m = new Messages.SpiceMsgSurfaceCreate(msg.data);
      if (
        m.surface.format !== Constants.SPICE_SURFACE_FMT_32_xRGB &&
        m.surface.format !== Constants.SPICE_SURFACE_FMT_32_ARGB
      ) {
        this.log_warn(`Unsupported SPICE surface format ${m.surface.format}`);
        return false;
      }

      if (this.surfaces[m.surface.surface_id]) {
        this.delete_surface(m.surface.surface_id);
      }

      const parent = this.parent as EmbeddedMainConnInternal | undefined;
      const screenId = parent?.screen_id || 'spice-screen';
      const canvas = document.createElement('canvas') as SurfaceCanvas;
      canvas.width = m.surface.width;
      canvas.height = m.surface.height;
      canvas.id = `${screenId}_surface_${m.surface.surface_id}`;
      canvas.tabIndex = 0;
      canvas.style.display = 'block';
      canvas.style.outline = 'none';
      const isOpaqueSurface = m.surface.format === Constants.SPICE_SURFACE_FMT_32_xRGB;
      canvas.context = isOpaqueSurface
        ? canvas.getContext('2d', { alpha: false })
        : canvas.getContext('2d');

      m.surface.canvas = canvas;
      m.surface.draw_count = 0;
      this.surfaces[m.surface.surface_id] = m.surface as NonNullable<SpiceDisplayConnType['surfaces']>[number];

      if (m.surface.flags & Constants.SPICE_SURFACE_FLAGS_PRIMARY) {
        this.primary_surface = m.surface.surface_id;
        canvas.context?.save();
        const screenEl = document.getElementById(screenId);
        if (screenEl) {
          Array.from(screenEl.querySelectorAll('canvas')).forEach((oldCanvas) => {
            oldCanvas.remove();
          });
          screenEl.appendChild(canvas);
        }
        this.hook_events();
        if (parent) {
          parent.__aitPrimaryCanvas = canvas;
          parent.__aitOpts.onSurfaceResize?.(m.surface.width, m.surface.height, canvas);
        }
      }
      return true;
    }

    return origProcess.call(this, msg);
  };

  SpiceDisplayConn.apply(display, [connOpts]);
  return display;
}

/**
 * Creates a null-safe SpiceCursorConn that guards unmounted DOM nodes, honors view-only mode,
 * and deduplicates repeated cursor IDs to avoid forced `getComputedStyle` layout reflows.
 */
function createPatchedCursorConn(connOpts: SpiceConnOptions): SpiceCursorConnType {
  const cursor = Object.create(SpiceCursorConn.prototype) as SpiceCursorConnType;
  const origProcess = SpiceCursorConn.prototype.process_channel_message;
  const origSetCursor = SpiceCursorConn.prototype.set_cursor;

  let lastAppliedUnique: number | null = null;
  const cachedCursorCss = new Map<number, string>();

  cursor.process_channel_message = function (
    this: SpiceCursorConnType,
    msg: { type: number; data: ArrayBuffer }
  ): boolean {
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    if (!parent?.screen_id || !document.getElementById(parent.screen_id)) {
      return true;
    }
    if (parent.__aitOpts.isViewOnly()) {
      const screen = document.getElementById(parent.screen_id);
      if (screen) screen.style.cursor = 'default';
      lastAppliedUnique = null;
      return true;
    }
    if (msg.type === Constants.SPICE_MSG_CURSOR_SET) {
      const cursorSet = new Messages.SpiceMsgCursorSet(msg.data);
      const screen = document.getElementById(parent.screen_id);
      if (!cursorSet.cursor.header || (cursorSet.cursor.flags & Constants.SPICE_CURSOR_FLAGS_NONE)) {
        if (screen) screen.style.cursor = 'none';
        lastAppliedUnique = null;
        return true;
      }
      if (cursorSet.cursor.header.type !== Constants.SPICE_CURSOR_TYPE_ALPHA) {
        return false;
      }
      this.set_cursor(cursorSet.cursor);
      return true;
    }
    return origProcess.call(this, msg);
  };

  cursor.set_cursor = function (this: SpiceCursorConnType, cursorData: unknown) {
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    const screen = parent?.screen_id ? document.getElementById(parent.screen_id) : null;
    if (!parent || !screen) {
      return;
    }
    if (parent.__aitOpts.isViewOnly()) {
      screen.style.cursor = 'default';
      lastAppliedUnique = null;
      return;
    }

    const typed = cursorData as SpiceCursor | undefined;
    const unique = typed?.header?.unique;
    if (typeof unique === 'number' && unique !== 0) {
      if (lastAppliedUnique === unique) {
        return;
      }
      const cached = cachedCursorCss.get(unique);
      if (cached) {
        screen.style.cursor = cached;
        lastAppliedUnique = unique;
        return;
      }
    }

    origSetCursor.call(this, cursorData);

    if (typeof unique === 'number' && unique !== 0 && screen.style.cursor && screen.style.cursor !== 'auto') {
      if (cachedCursorCss.size >= 64) {
        const oldestKey = cachedCursorCss.keys().next().value;
        if (oldestKey !== undefined) {
          cachedCursorCss.delete(oldestKey);
        }
      }
      cachedCursorCss.set(unique, screen.style.cursor);
      lastAppliedUnique = unique;
    }
  };

  SpiceCursorConn.apply(cursor, [connOpts]);
  return cursor;
}

/**
 * Self-contained embedded SPICE HTML5 Canvas session wrapper.
 * Fixes upstream `@spice-project/spice-html5` channel, input, wire, and rendering bottlenecks:
 * - O(N) `FastSpiceWireReader` replacing O(N^2) `combine_array_buffers` loops on every channel
 * - Credit-aware, rAF-coalesced, click-flushing `SpiceMouseInputController`
 * - Zero-readback GPU `COPY_BITS` / `SURFACE` blits, `{ alpha: false }` opaque surfaces, and
 *   off-thread `Blob` + `createImageBitmap` JPEG/MJPEG decoding
 * - Isolated per-session canvases, separate `cursor` vs `playback` channels, working
 *   `sendCtrlAltDel`, view-only mode, `vdagent` guest resize, and auth/TLS error classification
 */
export class EmbeddedSpiceSession {
  private conn: EmbeddedMainConnInternal | null = null;
  private readonly opts: EmbeddedSpiceOptions;
  private disposed = false;

  constructor(opts: EmbeddedSpiceOptions) {
    ensureFastSpiceWireReaderInstalled();
    this.opts = opts;
    this.start();
  }

  private start(): void {
    const opts = this.opts;
    let reportedError = false;
    const emitError = (err: unknown) => {
      if (this.disposed || reportedError) return;
      reportedError = true;
      const msg = extractErrorText(err);
      opts.onError?.(msg, classifySpiceError(msg));
    };

    const mainConn = Object.create(SpiceMainConn.prototype) as EmbeddedMainConnInternal;
    mainConn.__aitOpts = opts;
    mainConn.__aitPrimaryCanvas = null;
    mainConn.__aitStopped = false;
    mainConn.__aitMouseController = null;

    const origProcess = SpiceMainConn.prototype.process_channel_message;

    // Override channel list dispatch to fix upstream `this.cursor = new SpicePlaybackConn(...)`
    // overwrite, isolate Display/Cursor/Inputs channels per session, and skip unimplemented channels.
    mainConn.process_channel_message = function (
      this: EmbeddedMainConnInternal,
      msg: { type: number; data: ArrayBuffer }
    ): boolean {
      if (msg.type === Constants.SPICE_MSG_MAIN_CHANNELS_LIST) {
        const chans = new Messages.SpiceMsgChannels(msg.data);
        const wsUrl = this.ws?.url || opts.wsUrl;
        for (let i = 0; i < chans.channels.length; i++) {
          const ch = chans.channels[i];
          const childOpts: SpiceConnOptions = {
            uri: wsUrl,
            parent: this,
            connection_id: this.connection_id,
            type: ch.type,
            chan_id: ch.id,
            password: opts.password ?? '',
            onerror:
              ch.type === Constants.SPICE_CHANNEL_DISPLAY
                ? (err) => emitError(err)
                : () => {
                    // Non-display auxiliary channels (cursor/playback/inputs) fail softly
                  },
          };

          if (ch.type === Constants.SPICE_CHANNEL_DISPLAY) {
            if (ch.id === 0) {
              this.display = createPatchedDisplayConn(childOpts);
            }
          } else if (ch.type === Constants.SPICE_CHANNEL_INPUTS) {
            this.inputs = createPatchedInputsConn(childOpts);
            this.inputs.mouse_mode = this.mouse_mode;
          } else if (ch.type === Constants.SPICE_CHANNEL_CURSOR) {
            this.cursor = createPatchedCursorConn(childOpts);
          } else if (ch.type === Constants.SPICE_CHANNEL_PLAYBACK) {
            this.playback = new SpicePlaybackConn(childOpts);
          }
          // Skip unimplemented SPICE channels (USBREDIR / RECORD / SMARTCARD / WEBDAV / PORT)
          // to avoid opening idle sockets across the SSH tunnel or emitting noisy errors.
        }
        return true;
      }

      return origProcess.call(this, msg);
    };

    mainConn.stop = function (this: EmbeddedMainConnInternal) {
      this.__aitStopped = true;
      this.state = 'closing';

      if (this.__aitMouseController) {
        this.__aitMouseController.dispose();
        this.__aitMouseController = null;
      }

      const closeChild = (child: SpiceConn | undefined) => {
        if (!child) return;
        child.state = 'closing';
        try {
          child.cleanup();
        } catch {
          // Ignore teardown errors during close
        }
      };

      closeChild(this.inputs);
      this.inputs = undefined;

      closeChild(this.cursor);
      this.cursor = undefined;

      if (this.playback) {
        closeChild(this.playback);
        if (this.playback.audio?.parentNode) {
          this.playback.audio.parentNode.removeChild(this.playback.audio);
        }
        this.playback = undefined;
      }

      if (this.display) {
        this.display.state = 'closing';
        try {
          this.display.cleanup();
          this.display.destroy_surfaces();
        } catch {
          // Ignore teardown errors during close
        }
        this.display = undefined;
      }

      if (this.ports) {
        for (const p of this.ports) {
          closeChild(p);
        }
        this.ports = [];
      }

      if (this.extra_channels) {
        for (const extra of this.extra_channels) {
          closeChild(extra);
        }
        this.extra_channels = undefined;
      }

      this.__aitPrimaryCanvas = null;
      try {
        this.cleanup();
      } catch {
        // Ignore teardown errors during close
      }
    };

    SpiceMainConn.apply(mainConn, [
      {
        uri: opts.wsUrl,
        screen_id: opts.screenId,
        password: opts.password ?? '',
        onsuccess: () => {
          if (!this.disposed) {
            opts.onConnected?.();
          }
        },
        onagent: () => {
          if (!this.disposed) {
            opts.onAgentReady?.();
          }
        },
        onerror: (err: unknown) => {
          emitError(err);
        },
      },
    ]);

    this.conn = mainConn;
  }

  public isAgentConnected(): boolean {
    return Boolean(this.conn?.agent_connected);
  }

  public focusCanvas(): void {
    this.conn?.__aitPrimaryCanvas?.focus();
  }

  public sendCtrlAltDel(): boolean {
    const inputs = this.conn?.inputs;
    if (!inputs || inputs.state !== 'ready') return false;

    const sendKey = (down: boolean, code: number) => {
      const msg = new Messages.SpiceMiniData();
      if (down) {
        const key = new Messages.SpiceMsgcKeyDown();
        key.code = code;
        msg.build_msg(Constants.SPICE_MSGC_INPUTS_KEY_DOWN, key);
      } else {
        const key = new Messages.SpiceMsgcKeyUp();
        key.code = 0x80 | code;
        msg.build_msg(Constants.SPICE_MSGC_INPUTS_KEY_UP, key);
      }
      inputs.send_msg(msg);
    };

    sendKey(true, KeyNames.KEY_LCtrl);
    sendKey(true, KeyNames.KEY_Alt);
    sendKey(true, KeyNames.KEY_KP_Decimal);
    sendKey(false, KeyNames.KEY_KP_Decimal);
    sendKey(false, KeyNames.KEY_Alt);
    sendKey(false, KeyNames.KEY_LCtrl);
    return true;
  }

  public resizeGuest(width: number, height: number): boolean {
    if (!this.conn || !this.conn.agent_connected || this.conn.state !== 'ready') {
      return false;
    }
    const w = Math.max(640, Math.min(3840, Math.floor(width / 2) * 2));
    const h = Math.max(480, Math.min(2160, Math.floor(height / 2) * 2));
    try {
      this.conn.resize_window(0, w, h, 32, 0, 0);
      return true;
    } catch {
      return false;
    }
  }

  public capturePngDataUrl(): string | null {
    const canvas = this.conn?.__aitPrimaryCanvas;
    if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
    try {
      return canvas.toDataURL('image/png');
    } catch {
      return null;
    }
  }

  public stop(): void {
    this.disposed = true;
    if (this.conn) {
      this.conn.stop();
      this.conn = null;
    }
    const screenEl = document.getElementById(this.opts.screenId);
    if (screenEl) {
      screenEl.style.cursor = 'auto';
      while (screenEl.firstChild) {
        screenEl.removeChild(screenEl.firstChild);
      }
    }
  }
}
