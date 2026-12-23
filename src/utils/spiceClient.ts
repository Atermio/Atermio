import { Constants } from '@spice-project/spice-html5/src/enums.js';
import { KeyNames } from '@spice-project/spice-html5/src/atKeynames.js';
import * as Messages from '@spice-project/spice-html5/src/spicemsg.js';
import { SpiceMainConn } from '@spice-project/spice-html5/src/main.js';
import { SpiceDisplayConn } from '@spice-project/spice-html5/src/display.js';
import * as Inputs from '@spice-project/spice-html5/src/inputs.js';
import { SpiceCursorConn } from '@spice-project/spice-html5/src/cursor.js';
import { SpicePlaybackConn } from '@spice-project/spice-html5/src/playback.js';
import { SpiceWireReader } from '@spice-project/spice-html5/src/wire.js';
import { SpiceDataView } from '@spice-project/spice-html5/src/spicedataview.js';
import * as Quic from '@spice-project/spice-html5/src/quic.js';
import { SpiceImage, SpiceRect } from '@spice-project/spice-html5/src/spicetype.js';
import type {
  SpiceBitmapData,
  SpiceClip,
  SpiceCursor,
  SpiceImageDescriptor,
  SpiceLzData,
} from '@spice-project/spice-html5/src/spicetype.js';
import { decodeSpiceGlzToWeb, SpiceGlzDecoderWindow } from './spiceGlzDecoder';
import { encodeSpiceCursorToCss, readUint64CacheKey } from './spiceCursor';
import {
  buildClientAgentCapabilitiesMask,
  createRawAgentPayload,
  SpiceClipboardController,
  VDAgentMessageAssembler,
} from './spiceClipboard';
import { domExtendedKeyToSpiceScancode, encodeSpiceAtScancode } from './remoteKeyboard';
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

// Official spice-protocol constants absent from spice-html5@0.2.1 enums.js
const SPICE_MSGC_DISPLAY_PREFERRED_COMPRESSION = 103;
const SPICE_IMAGE_COMPRESSION_AUTO_GLZ = 2;
const SPICE_IMAGE_COMPRESSION_GLZ = 5;
const SPICE_IMAGE_COMPRESSION_LZ = 6;
const SPICE_PIXMAP_CACHE_PIXELS = 20 * 1024 * 1024;
const SPICE_GLZ_WINDOW_PIXELS = 4 * 1024 * 1024;
const WS_READY_STATE_OPEN = 1;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export type SpiceCompressionMode = 'auto' | 'glz' | 'lz';

export interface SpiceDiagnosticsSnapshot {
  mainState: string;
  displayState: string;
  inputsState: string;
  cursorState: string;
  mouseMode: 'client' | 'server' | 'unknown';
  supportedMouseModes: number;
  preferredCompression: 'AUTO_GLZ' | 'GLZ' | 'AUTO_LZ' | 'LZ' | 'default';
  mouseMoveTx: number;
  mouseClickTx: number;
  mouseAckRx: number;
  mouseInFlight: number;
  keyTx: number;
  lastMouseX: number | null;
  lastMouseY: number | null;
  framesTotal: number;
  framesQuic: number;
  framesGlz: number;
  framesLz: number;
  framesJpeg: number;
  framesBitmap: number;
  framesCopyBits: number;
  framesSurface: number;
  framesMjpeg: number;
  lastDecodeMs: number;
  avgDecodeMs: number;
  fps: number;
  ackRttLastMs: number | null;
  ackRttMaxMs: number | null;
  dispKbps: number;
  avgGlzKb: number;
  avgLzKb: number;
  avgJpgKb: number;
  pendingDraws: number;
  maxPendingDraws: number;
  lastWarning: string | null;
  inputsError: string | null;
  cursorError: string | null;
  agentConnected: boolean;
  clipboardSupported: boolean;
}

interface InternalSpiceDiagnostics {
  mouseMode: 'client' | 'server' | 'unknown';
  supportedMouseModes: number;
  preferredCompression: 'AUTO_GLZ' | 'GLZ' | 'AUTO_LZ' | 'LZ' | 'default';
  mouseMoveTx: number;
  mouseClickTx: number;
  mouseAckRx: number;
  keyTx: number;
  lastMouseX: number | null;
  lastMouseY: number | null;
  framesTotal: number;
  framesQuic: number;
  framesGlz: number;
  framesLz: number;
  framesJpeg: number;
  framesBitmap: number;
  framesCopyBits: number;
  framesSurface: number;
  framesMjpeg: number;
  totalDecodeMs: number;
  decodeSamples: number;
  lastDecodeMs: number;
  totalQuicDecodeMs: number;
  totalGlzBytes: number;
  totalLzBytes: number;
  totalJpgBytes: number;
  recentFrameTimestamps: number[];
  recentDispWireChunks: Array<{ ts: number; bytes: number }>;
  ackBunchSentAt: number[];
  ackRttLastMs: number | null;
  ackRttMaxMs: number | null;
  pendingDraws: number;
  maxPendingDraws: number;
  lastWarning: string | null;
  inputsError: string | null;
  cursorError: string | null;
}

function createInitialDiagnostics(): InternalSpiceDiagnostics {
  return {
    mouseMode: 'unknown',
    supportedMouseModes: 0,
    preferredCompression: 'default',
    mouseMoveTx: 0,
    mouseClickTx: 0,
    mouseAckRx: 0,
    keyTx: 0,
    lastMouseX: null,
    lastMouseY: null,
    framesTotal: 0,
    framesQuic: 0,
    framesGlz: 0,
    framesLz: 0,
    framesJpeg: 0,
    framesBitmap: 0,
    framesCopyBits: 0,
    framesSurface: 0,
    framesMjpeg: 0,
    totalDecodeMs: 0,
    decodeSamples: 0,
    lastDecodeMs: 0,
    totalQuicDecodeMs: 0,
    totalGlzBytes: 0,
    totalLzBytes: 0,
    totalJpgBytes: 0,
    recentFrameTimestamps: [],
    recentDispWireChunks: [],
    ackBunchSentAt: [],
    ackRttLastMs: null,
    ackRttMaxMs: null,
    pendingDraws: 0,
    maxPendingDraws: 0,
    lastWarning: null,
    inputsError: null,
    cursorError: null,
  };
}

function recordDisplayFrameMetric(
  diag: InternalSpiceDiagnostics | undefined,
  kind: 'quic' | 'glz' | 'lz' | 'jpeg' | 'bitmap' | 'copybits' | 'surface' | 'mjpeg',
  decodeMs: number,
  wireBytes?: number
): void {
  if (!diag) return;
  const clampedMs = Math.max(0, decodeMs);
  const clampedBytes = wireBytes !== undefined && wireBytes > 0 ? wireBytes : 0;
  diag.framesTotal++;
  if (kind === 'quic') {
    diag.framesQuic++;
    diag.totalQuicDecodeMs += clampedMs;
  } else if (kind === 'glz') {
    diag.framesGlz++;
    diag.totalGlzBytes += clampedBytes;
  } else if (kind === 'lz') {
    diag.framesLz++;
    diag.totalLzBytes += clampedBytes;
  } else if (kind === 'jpeg') {
    diag.framesJpeg++;
    diag.totalJpgBytes += clampedBytes;
  } else if (kind === 'bitmap') diag.framesBitmap++;
  else if (kind === 'copybits') diag.framesCopyBits++;
  else if (kind === 'surface') diag.framesSurface++;
  else if (kind === 'mjpeg') {
    diag.framesMjpeg++;
    diag.totalJpgBytes += clampedBytes;
  }

  diag.lastDecodeMs = clampedMs;
  diag.totalDecodeMs += clampedMs;
  diag.decodeSamples++;

  const now = performance.now();
  diag.recentFrameTimestamps.push(now);
  const cutoff = now - 1000;
  let drop = 0;
  while (drop < diag.recentFrameTimestamps.length && diag.recentFrameTimestamps[drop] < cutoff) {
    drop++;
  }
  if (drop > 0) {
    diag.recentFrameTimestamps.splice(0, drop);
  }
}

export interface EmbeddedSpiceOptions {
  wsUrl: string;
  screenId: string;
  password?: string;
  compressionMode?: SpiceCompressionMode;
  isViewOnly: () => boolean;
  onConnected?: () => void;
  onAgentReady?: () => void;
  onAgentStateChange?: (connected: boolean, clipboardReady: boolean) => void;
  onRemoteClipboardText?: (text: string) => void;
  onBeforePasteShortcut?: () => Promise<void> | void;
  onCanvasFocusOrRightClick?: () => void;
  onCanvasFocusChange?: (focused: boolean) => void;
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
    focus: () => void;
    blur: () => void;
    wheel: (e: WheelEvent) => void;
    mouseout: (e: MouseEvent) => void;
  };
};

interface PatchedDisplayConnInternal extends SpiceDisplayConnType {
  __aitSetCompression?: (mode: SpiceCompressionMode) => boolean;
}

interface PatchedCursorConnInternal extends SpiceCursorConnType {
  __aitSyncViewOnlyCursor?: () => void;
}

interface EmbeddedMainConnInternal extends SpiceMainConnType {
  __aitOpts: EmbeddedSpiceOptions;
  __aitPrimaryCanvas: HTMLCanvasElement | null;
  __aitStopped: boolean;
  __aitMouseController?: SpiceMouseInputController | null;
  __aitCursorRetryTimer?: ReturnType<typeof setTimeout> | null;
  __aitDiag: InternalSpiceDiagnostics;
  __aitCompressionMode: SpiceCompressionMode;
  __aitAgentAssembler?: VDAgentMessageAssembler;
  __aitClipboard?: SpiceClipboardController;
  display?: PatchedDisplayConnInternal;
  cursor?: PatchedCursorConnInternal;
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
 * Installs idempotent runtime patches on upstream `spice-html5` primitives:
 * 1. Fixes `SpiceDataView.prototype.{getUint32,getUint64,setUint64}` JS 32-bit shift bugs
 *    (upstream `setUint64` did `(w & 0xffffffffffffffff) >> 32 === w`, corrupting
 *    `SPICE_MSGC_DISPLAY_INIT.pixmap_cache_size` from 10M to 45 PB; `getUint64` did
 *    `(hi << 32) | lo === hi | lo`, corrupting 64-bit image cache IDs and cursor IDs).
 * 2. Upgrades `SpiceWireReader.prototype.inbound` to linear O(N) chunk-queue reassembly
 *    and tracks rolling 1-second Display channel wire throughput.
 */
function ensureFastSpiceWireReaderInstalled(): void {
  if (fastWireReaderInstalled) return;
  fastWireReaderInstalled = true;

  SpiceDataView.prototype.getUint32 = function (
    this: SpiceDataView,
    byteOffset: number,
    littleEndian?: boolean
  ): number {
    const low = littleEndian ? 0 : 2;
    const high = littleEndian ? 2 : 0;
    return (
      ((this.getUint16(byteOffset + high, littleEndian) << 16) |
        this.getUint16(byteOffset + low, littleEndian)) >>>
      0
    );
  };

  SpiceDataView.prototype.getUint64 = function (
    this: SpiceDataView,
    byteOffset: number,
    littleEndian?: boolean
  ): number {
    const low = littleEndian ? 0 : 4;
    const high = littleEndian ? 4 : 0;
    const hi = this.getUint32(byteOffset + high, littleEndian) >>> 0;
    const lo = this.getUint32(byteOffset + low, littleEndian) >>> 0;
    return hi * 0x100000000 + lo;
  };

  SpiceDataView.prototype.setUint64 = function (
    this: SpiceDataView,
    byteOffset: number,
    w: number,
    littleEndian?: boolean
  ): void {
    const low = littleEndian ? 0 : 4;
    const high = littleEndian ? 4 : 0;
    const num = Number(w) || 0;
    const hi = Math.floor(num / 0x100000000) >>> 0;
    const lo = num >>> 0;
    this.setUint32(byteOffset + high, hi, littleEndian);
    this.setUint32(byteOffset + low, lo, littleEndian);
  };

  const origSpiceImageFromDv = SpiceImage.prototype.from_dv;
  SpiceImage.prototype.from_dv = function (
    this: SpiceImage,
    dv: SpiceDataView,
    at: number,
    mb: ArrayBuffer
  ): number {
    const nextAt = origSpiceImageFromDv.call(this, dv, at, mb);
    if (this.descriptor?.type === Constants.SPICE_IMAGE_TYPE_GLZ_RGB) {
      const dataSize = dv.getUint32(nextAt, true);
      const dataStart = nextAt + 4;
      const dataEnd = Math.min(mb.byteLength, dataStart + dataSize);
      this.glz_rgb = {
        data_size: dataSize,
        data: mb.slice(dataStart, dataEnd),
      };
      return dataEnd;
    }
    if (this.descriptor?.type === Constants.SPICE_IMAGE_TYPE_ZLIB_GLZ_RGB) {
      const glzDataSize = dv.getUint32(nextAt, true);
      const dataSize = dv.getUint32(nextAt + 4, true);
      const dataStart = nextAt + 8;
      const dataEnd = Math.min(mb.byteLength, dataStart + dataSize);
      this.zlib_glz_rgb = {
        glz_data_size: glzDataSize,
        data_size: dataSize,
        data: mb.slice(dataStart, dataEnd),
      };
      return dataEnd;
    }
    return nextAt;
  };

  SpiceWireReader.prototype.inbound = function (this: PatchedWireReaderInstance, mb: ArrayBuffer): void {
    const state = this.sc?.state;
    if (state === 'closing' || state === 'error') {
      this.__aitQueue?.reset();
      return;
    }
    if (!(mb instanceof ArrayBuffer) || mb.byteLength === 0) return;

    if (this.sc?.type === Constants.SPICE_CHANNEL_DISPLAY) {
      const diag = (this.sc.parent as EmbeddedMainConnInternal | undefined)?.__aitDiag;
      if (diag) {
        const now = performance.now();
        diag.recentDispWireChunks.push({ ts: now, bytes: mb.byteLength });
        const cutoff = now - 1000;
        let drop = 0;
        while (drop < diag.recentDispWireChunks.length && diag.recentDispWireChunks[drop].ts < cutoff) {
          drop++;
        }
        if (drop > 0) {
          diag.recentDispWireChunks.splice(0, drop);
        }
      }
    }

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
  __aitDiag?: InternalSpiceDiagnostics;
}

/**
 * Builds an exact 10-byte `SPICE_MSGC_INPUTS_MOUSE_MOTION` payload matching `spice.proto`
 * (`int32 dx, int32 dy, uint16 buttons_state`) without upstream `spicemsg.js`'s extra trailing byte.
 */
function buildMouseMotionMiniMsg(dx: number, dy: number, buttonsState: number): Messages.SpiceMiniData {
  const buf = new ArrayBuffer(10);
  const dv = new DataView(buf);
  dv.setInt32(0, dx | 0, true);
  dv.setInt32(4, dy | 0, true);
  dv.setUint16(8, buttonsState & 0xffff, true);
  const msg = new Messages.SpiceMiniData();
  msg.type = Constants.SPICE_MSGC_INPUTS_MOUSE_MOTION;
  msg.size = 10;
  msg.data = buf;
  return msg;
}

/**
 * Credit-aware, rAF-coalesced, self-recovering, click-flushing SPICE mouse input controller.
 *
 * Fixes upstream `spice-html5/src/inputs.js` stalls and high-RTT credit deadlocks over
 * WAN / SSH bastion tunnels:
 * 1. Uses SPICE's full 8-credit window (`2 * SPICE_INPUT_MOTION_ACK_BUNCH`, matching `spice-gtk`)
 *    so routine motion can always deliver a full 4-packet bunch and trigger `MOUSE_MOTION_ACK`
 *    even if 1-4 credits are temporarily in flight (eliminating the `q=6` deadlock).
 * 2. Smoothly paces the second half of the credit window (`q >= 4`) to ~30 Hz while keeping
 *    `q < 4` at full 60 Hz (`rAF`), avoiding burst-then-stall jitter on 60-120 ms SSH tunnels.
 * 3. Runs a 350 ms stale-ACK watchdog that automatically reclaims leaked credits if a server
 *    drops pre-mode-switch packets without an ACK, keeping `q` from drifting permanently.
 * 4. Immediately flushes resting coordinates on `MOUSE_MOTION_ACK` and force-flushes exact
 *    `(x, y)` framebuffer coordinates with 0 ms delay BEFORE every `mousedown`, `mouseup`,
 *    and `wheel` packet.
 */
export class SpiceMouseInputController {
  private readonly canvas: HTMLCanvasElement;
  private readonly getMainConn: () => SpiceInputMainLike | undefined;
  private readonly allowInput: () => boolean;
  private readonly maxMotionInFlight = Math.max(
    Constants.SPICE_INPUT_MOTION_ACK_BUNCH,
    2 * Constants.SPICE_INPUT_MOTION_ACK_BUNCH
  );
  private readonly ackRecoveryDelayMs = 350;
  private readonly highRttPaceIntervalMs = 32;

  private buttonMask = 0;
  private lastSentX: number | null = null;
  private lastSentY: number | null = null;
  private pendingAbs: { x: number; y: number } | null = null;
  private lastRelAnchor: { x: number; y: number } | null = null;
  private pendingDeltaX = 0;
  private pendingDeltaY = 0;
  private rafId: number | null = null;
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private ackRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRoutineFlushMs = 0;
  private bunchSendCount = 0;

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
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
  }

  private clearAckRecoveryTimer(): void {
    if (this.ackRecoveryTimer !== null) {
      clearTimeout(this.ackRecoveryTimer);
      this.ackRecoveryTimer = null;
    }
  }

  private armAckRecoveryTimer(): void {
    this.clearAckRecoveryTimer();
    const inputs = this.getMainConn()?.inputs;
    if (!inputs || (inputs.waiting_for_ack ?? 0) < Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
      return;
    }
    this.ackRecoveryTimer = setTimeout(() => {
      this.ackRecoveryTimer = null;
      const curInputs = this.getMainConn()?.inputs;
      if (!curInputs || curInputs.state !== 'ready') return;
      const curWaiting = curInputs.waiting_for_ack ?? 0;
      if (curWaiting >= Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
        curInputs.waiting_for_ack = Math.max(
          0,
          curWaiting - Constants.SPICE_INPUT_MOTION_ACK_BUNCH
        );
        const diag = this.getMainConn()?.__aitDiag;
        if (diag && diag.ackBunchSentAt.length > 0) {
          diag.ackBunchSentAt.shift();
        }
        if (this.allowInput()) {
          this.flushMotion(false);
        }
        if ((curInputs.waiting_for_ack ?? 0) >= Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
          this.armAckRecoveryTimer();
        }
      }
    }, this.ackRecoveryDelayMs);
  }

  private scheduleMoveFlush(): void {
    if (this.rafId !== null || this.paceTimer !== null) return;
    const waiting = this.getMainConn()?.inputs?.waiting_for_ack ?? 0;
    if (waiting >= Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
      const elapsed = performance.now() - this.lastRoutineFlushMs;
      if (elapsed < this.highRttPaceIntervalMs) {
        const delay = Math.max(1, Math.ceil(this.highRttPaceIntervalMs - elapsed));
        this.paceTimer = setTimeout(() => {
          this.paceTimer = null;
          if (this.rafId !== null) return;
          this.rafId = requestAnimationFrame(() => {
            this.rafId = null;
            this.flushMotion(false);
          });
        }, delay);
        return;
      }
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.flushMotion(false);
    });
  }

  public resetTracking(): void {
    this.cancelPendingRaf();
    this.clearAckRecoveryTimer();
    this.lastSentX = null;
    this.lastSentY = null;
    this.pendingAbs = null;
    this.lastRelAnchor = null;
    this.pendingDeltaX = 0;
    this.pendingDeltaY = 0;
    this.lastRoutineFlushMs = 0;
    this.bunchSendCount = 0;
    const diag = this.getMainConn()?.__aitDiag;
    if (diag) {
      diag.ackBunchSentAt.length = 0;
    }
  }

  public handleMouseOut(): void {
    // Reset relative anchor so re-entering the canvas from another edge never teleports the pointer
    this.lastRelAnchor = null;
  }

  public flushMotion(force: boolean): boolean {
    const main = this.getMainConn();
    const inputs = main?.inputs;
    if (!main || !inputs || inputs.state !== 'ready') return false;
    if (!force && (inputs.waiting_for_ack ?? 0) >= this.maxMotionInFlight) {
      this.armAckRecoveryTimer();
      return false;
    }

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
      inputs.waiting_for_ack = Math.min(this.maxMotionInFlight, (inputs.waiting_for_ack ?? 0) + 1);
      this.lastSentX = x;
      this.lastSentY = y;
      this.lastRoutineFlushMs = performance.now();
      main.mousex = x;
      main.mousey = y;
      if (main.__aitDiag) {
        main.__aitDiag.mouseMoveTx++;
        main.__aitDiag.lastMouseX = x;
        main.__aitDiag.lastMouseY = y;
        this.bunchSendCount++;
        if (this.bunchSendCount >= Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
          this.bunchSendCount = 0;
          main.__aitDiag.ackBunchSentAt.push(this.lastRoutineFlushMs);
          if (main.__aitDiag.ackBunchSentAt.length > 16) {
            main.__aitDiag.ackBunchSentAt.shift();
          }
        }
      }
      if (inputs.waiting_for_ack >= Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
        this.armAckRecoveryTimer();
      }
      return true;
    }

    if (this.pendingDeltaX === 0 && this.pendingDeltaY === 0) return false;
    const dx = this.pendingDeltaX;
    const dy = this.pendingDeltaY;
    this.pendingDeltaX = 0;
    this.pendingDeltaY = 0;

    const msg = buildMouseMotionMiniMsg(dx, dy, this.buttonMask);
    inputs.send_msg(msg);
    inputs.waiting_for_ack = Math.min(this.maxMotionInFlight, (inputs.waiting_for_ack ?? 0) + 1);
    this.lastRoutineFlushMs = performance.now();
    if (main.__aitDiag) {
      main.__aitDiag.mouseMoveTx++;
      this.bunchSendCount++;
      if (this.bunchSendCount >= Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
        this.bunchSendCount = 0;
        main.__aitDiag.ackBunchSentAt.push(this.lastRoutineFlushMs);
        if (main.__aitDiag.ackBunchSentAt.length > 16) {
          main.__aitDiag.ackBunchSentAt.shift();
        }
      }
    }
    if (inputs.waiting_for_ack >= Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
      this.armAckRecoveryTimer();
    }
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

    if (main.__aitDiag) {
      main.__aitDiag.lastMouseX = coords.x;
      main.__aitDiag.lastMouseY = coords.y;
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

    if (main.__aitDiag) {
      main.__aitDiag.lastMouseX = coords.x;
      main.__aitDiag.lastMouseY = coords.y;
    }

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
    if (main.__aitDiag) {
      main.__aitDiag.mouseClickTx++;
    }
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
    this.clearAckRecoveryTimer();
    if (!this.allowInput()) return;
    this.cancelPendingRaf();
    this.flushMotion(false);
    const waiting = this.getMainConn()?.inputs?.waiting_for_ack ?? 0;
    if (waiting >= Constants.SPICE_INPUT_MOTION_ACK_BUNCH) {
      this.armAckRecoveryTimer();
    }
  }

  public dispose(): void {
    this.resetTracking();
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

function decodeBlobViaImageFallback(
  blob: Blob,
  onDecoded: (source: ImageBitmap | HTMLImageElement) => void,
  onFailed: () => void
): void {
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

function closeBitmapSource(source: ImageBitmap | HTMLImageElement | null | undefined): void {
  if (source && typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
    try {
      source.close();
    } catch {
      // Ignore already-closed ImageBitmap
    }
  }
}

/**
 * Stride-exact, Uint32Array-accelerated decoder for `SPICE_IMAGE_TYPE_BITMAP`.
 *
 * Replaces upstream `@spice-project/spice-html5/src/bitmap.js`, which ignores `stride`
 * padding (shearing narrow QXL boot/console dirty rects horizontally by `stride/4 - x`
 * pixels per scanline), breaks bottom-up bitmaps, overruns `ImageData`, and copies
 * the blue channel instead of alpha for `SPICE_BITMAP_FMT_RGBA`.
 */
export function convertSpiceBitmapToWeb(
  context: CanvasRenderingContext2D,
  spiceBitmap: SpiceBitmapData
): ImageData | undefined {
  const width = spiceBitmap.x;
  const height = spiceBitmap.y;
  const stride = spiceBitmap.stride;
  if (width <= 0 || height <= 0 || stride <= 0) return undefined;

  const fmt = spiceBitmap.format;
  if (
    fmt !== Constants.SPICE_BITMAP_FMT_32BIT &&
    fmt !== Constants.SPICE_BITMAP_FMT_RGBA &&
    fmt !== Constants.SPICE_BITMAP_FMT_24BIT &&
    fmt !== Constants.SPICE_BITMAP_FMT_16BIT
  ) {
    return undefined;
  }

  const u8 = new Uint8Array(spiceBitmap.data);
  const ret = context.createImageData(width, height);
  const out = ret.data;
  const out32 = IS_LITTLE_ENDIAN
    ? new Uint32Array(out.buffer, out.byteOffset, width * height)
    : null;
  const topDown = (spiceBitmap.flags & Constants.SPICE_BITMAP_FLAGS_TOP_DOWN) !== 0;

  if (fmt === Constants.SPICE_BITMAP_FMT_32BIT || fmt === Constants.SPICE_BITMAP_FMT_RGBA) {
    const isRgba = fmt === Constants.SPICE_BITMAP_FMT_RGBA;
    for (let row = 0; row < height; row++) {
      const srcRow = topDown ? row * stride : (height - 1 - row) * stride;
      if (srcRow < 0 || srcRow >= u8.byteLength) continue;
      const maxCols = Math.min(width, (u8.byteLength - srcRow) >>> 2);
      if (out32) {
        let src = srcRow;
        let dst = row * width;
        if (isRgba) {
          for (let x = 0; x < maxCols; x++, src += 4, dst++) {
            out32[dst] = (u8[src + 3] << 24) | (u8[src] << 16) | (u8[src + 1] << 8) | u8[src + 2];
          }
        } else {
          for (let x = 0; x < maxCols; x++, src += 4, dst++) {
            out32[dst] = 0xff000000 | (u8[src] << 16) | (u8[src + 1] << 8) | u8[src + 2];
          }
        }
      } else {
        let src = srcRow;
        let dst = row * width * 4;
        for (let x = 0; x < maxCols; x++, src += 4, dst += 4) {
          out[dst] = u8[src + 2];
          out[dst + 1] = u8[src + 1];
          out[dst + 2] = u8[src];
          out[dst + 3] = isRgba ? u8[src + 3] : 255;
        }
      }
    }
    return ret;
  }

  if (fmt === Constants.SPICE_BITMAP_FMT_24BIT) {
    for (let row = 0; row < height; row++) {
      const srcRow = topDown ? row * stride : (height - 1 - row) * stride;
      if (srcRow < 0 || srcRow >= u8.byteLength) continue;
      const maxCols = Math.min(width, Math.floor((u8.byteLength - srcRow) / 3));
      if (out32) {
        let src = srcRow;
        let dst = row * width;
        for (let x = 0; x < maxCols; x++, src += 3, dst++) {
          out32[dst] = 0xff000000 | (u8[src] << 16) | (u8[src + 1] << 8) | u8[src + 2];
        }
      } else {
        let src = srcRow;
        let dst = row * width * 4;
        for (let x = 0; x < maxCols; x++, src += 3, dst += 4) {
          out[dst] = u8[src + 2];
          out[dst + 1] = u8[src + 1];
          out[dst + 2] = u8[src];
          out[dst + 3] = 255;
        }
      }
    }
    return ret;
  }

  // SPICE_BITMAP_FMT_16BIT (little-endian RGB555)
  for (let row = 0; row < height; row++) {
    const srcRow = topDown ? row * stride : (height - 1 - row) * stride;
    if (srcRow < 0 || srcRow >= u8.byteLength) continue;
    const maxCols = Math.min(width, (u8.byteLength - srcRow) >>> 1);
    let src = srcRow;
    let dst = row * width * 4;
    for (let x = 0; x < maxCols; x++, src += 2, dst += 4) {
      const px = u8[src] | (u8[src + 1] << 8);
      const r5 = (px >> 10) & 31;
      const g5 = (px >> 5) & 31;
      const b5 = px & 31;
      out[dst] = (r5 << 3) | (r5 >> 2);
      out[dst + 1] = (g5 << 3) | (g5 >> 2);
      out[dst + 2] = (b5 << 3) | (b5 >> 2);
      out[dst + 3] = 255;
    }
  }
  return ret;
}

function flipImageDataRowsInPlace(img: ImageData): void {
  const w = img.width;
  const h = img.height;
  if (w <= 0 || h <= 1) return;
  const u32 = new Uint32Array(img.data.buffer, img.data.byteOffset, w * h);
  const tmp = new Uint32Array(w);
  const half = h >>> 1;
  for (let y = 0; y < half; y++) {
    const topOff = y * w;
    const botOff = (h - 1 - y) * w;
    tmp.set(u32.subarray(topOff, topOff + w));
    u32.copyWithin(topOff, botOff, botOff + w);
    u32.set(tmp, botOff);
  }
}

function lzDecompressRgb(
  inBuf: Uint8Array,
  startAt: number,
  outData: Uint8ClampedArray,
  defaultAlpha: boolean
): number {
  const totalPixels = outData.byteLength >>> 2;
  const inLen = inBuf.length;
  const out32 = IS_LITTLE_ENDIAN
    ? new Uint32Array(outData.buffer, outData.byteOffset, totalPixels)
    : null;
  const alphaMask = defaultAlpha ? 0xff000000 : 0;

  let encoder = startAt;
  let op = 0;

  while (op < totalPixels && encoder < inLen) {
    const ctrl = inBuf[encoder++];
    if (ctrl >= 32) {
      let len = (ctrl >> 5) - 1;
      let ofs = (ctrl & 31) << 8;

      if (len === 6) {
        let code = 255;
        while (code === 255 && encoder < inLen) {
          code = inBuf[encoder++];
          len += code;
        }
      }
      if (encoder >= inLen) break;
      const code = inBuf[encoder++];
      ofs += code;

      if (code === 255 && ofs - code === 31 << 8) {
        if (encoder + 1 >= inLen) break;
        ofs = (inBuf[encoder++] << 8) + inBuf[encoder++] + 8191;
      }

      len += 1;
      ofs += 1;

      const copyLen = Math.min(len, totalPixels - op);
      let ref = op - ofs;
      if (ref < 0 || copyLen <= 0) {
        op += Math.max(0, copyLen);
        continue;
      }

      if (out32) {
        if (ref === op - 1) {
          out32.fill(out32[ref], op, op + copyLen);
          op += copyLen;
        } else if (ref + copyLen <= op) {
          out32.copyWithin(op, ref, ref + copyLen);
          op += copyLen;
        } else {
          for (let k = 0; k < copyLen; k++) {
            out32[op++] = out32[ref++];
          }
        }
      } else {
        for (let k = 0; k < copyLen; k++) {
          const dstB = op * 4;
          const refB = ref * 4;
          outData[dstB] = outData[refB];
          outData[dstB + 1] = outData[refB + 1];
          outData[dstB + 2] = outData[refB + 2];
          outData[dstB + 3] = outData[refB + 3];
          op++;
          ref++;
        }
      }
    } else {
      let litCount = Math.min(ctrl + 1, totalPixels - op);
      if (out32) {
        while (litCount-- > 0 && encoder + 2 < inLen) {
          out32[op++] =
            alphaMask | (inBuf[encoder] << 16) | (inBuf[encoder + 1] << 8) | inBuf[encoder + 2];
          encoder += 3;
        }
      } else {
        while (litCount-- > 0 && encoder + 2 < inLen) {
          const dstB = op * 4;
          outData[dstB] = inBuf[encoder + 2];
          outData[dstB + 1] = inBuf[encoder + 1];
          outData[dstB + 2] = inBuf[encoder];
          if (defaultAlpha) {
            outData[dstB + 3] = 255;
          }
          encoder += 3;
          op++;
        }
      }
    }
  }

  return encoder;
}

function lzDecompressAlpha(
  inBuf: Uint8Array,
  startAt: number,
  outData: Uint8ClampedArray
): number {
  const totalPixels = outData.byteLength >>> 2;
  const inLen = inBuf.length;
  let encoder = startAt;
  let op = 0;

  while (op < totalPixels && encoder < inLen) {
    const ctrl = inBuf[encoder++];
    if (ctrl >= 32) {
      let len = (ctrl >> 5) - 1;
      let ofs = (ctrl & 31) << 8;

      if (len === 6) {
        let code = 255;
        while (code === 255 && encoder < inLen) {
          code = inBuf[encoder++];
          len += code;
        }
      }
      if (encoder >= inLen) break;
      const code = inBuf[encoder++];
      ofs += code;

      if (code === 255 && ofs - code === 31 << 8) {
        if (encoder + 1 >= inLen) break;
        ofs = (inBuf[encoder++] << 8) + inBuf[encoder++] + 8191;
      }

      len += 3;
      ofs += 1;

      const copyLen = Math.min(len, totalPixels - op);
      let ref = op - ofs;
      if (ref < 0 || copyLen <= 0) {
        op += Math.max(0, copyLen);
        continue;
      }

      if (ref === op - 1) {
        const val = outData[ref * 4 + 3];
        for (let k = 0; k < copyLen; k++) {
          outData[op * 4 + 3] = val;
          op++;
        }
      } else {
        for (let k = 0; k < copyLen; k++) {
          outData[op * 4 + 3] = outData[ref * 4 + 3];
          op++;
          ref++;
        }
      }
    } else {
      let litCount = Math.min(ctrl + 1, totalPixels - op);
      while (litCount-- > 0 && encoder < inLen) {
        outData[op * 4 + 3] = inBuf[encoder++];
        op++;
      }
    }
  }

  return encoder;
}

/**
 * Uint32Array-accelerated SPICE LZ decoder using V8 native `fill` (RLE) and `copyWithin`
 * (non-overlapping back-references). Supports RGB32, RGB24, RGBA, and XXXA, and fixes
 * upstream `lz.js`'s bottom-up RGBA flip ordering so the alpha channel stays aligned.
 */
export function convertSpiceLzToWeb(
  context: CanvasRenderingContext2D,
  lzImage: SpiceLzData
): ImageData | undefined {
  if (lzImage.width <= 0 || lzImage.height <= 0) return undefined;
  const u8 = new Uint8Array(lzImage.data);

  if (
    lzImage.type === Constants.LZ_IMAGE_TYPE_RGB32 ||
    lzImage.type === Constants.LZ_IMAGE_TYPE_RGB24 ||
    lzImage.type === Constants.LZ_IMAGE_TYPE_RGBA
  ) {
    const ret = context.createImageData(lzImage.width, lzImage.height);
    const isRgba = lzImage.type === Constants.LZ_IMAGE_TYPE_RGBA;
    const nextAt = lzDecompressRgb(u8, 0, ret.data, !isRgba);
    if (isRgba) {
      lzDecompressAlpha(u8, nextAt, ret.data);
    }
    if (!lzImage.top_down) {
      flipImageDataRowsInPlace(ret);
    }
    return ret;
  }

  if (lzImage.type === Constants.LZ_IMAGE_TYPE_XXXA) {
    const ret = context.createImageData(lzImage.width, lzImage.height);
    lzDecompressAlpha(u8, 0, ret.data);
    if (!lzImage.top_down) {
      flipImageDataRowsInPlace(ret);
    }
    return ret;
  }

  return undefined;
}

/**
 * Decodes raw JPEG / MJPEG binary bytes directly via `Blob` + off-thread `createImageBitmap`
 * (Chromium libjpeg-turbo SIMD) with automatic `URL.createObjectURL` fallback if
 * `createImageBitmap` is unavailable or rejects non-standard JPEG headers.
 * Ownership of any returned `ImageBitmap` is transferred to `onDecoded` (caller closes it).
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
        onDecoded(bitmap);
      },
      () => {
        decodeBlobViaImageFallback(blob, onDecoded, onFailed);
      }
    );
    return;
  }

  decodeBlobViaImageFallback(blob, onDecoded, onFailed);
}

async function inflateZlibStream(data: ArrayBuffer): Promise<ArrayBuffer> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream is unavailable in this runtime');
  }
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Response(stream).arrayBuffer();
}

function withOptionalClip(
  ctx: CanvasRenderingContext2D,
  clip: SpiceClip | undefined,
  draw: () => void
): void {
  if (clip?.type === Constants.SPICE_CLIP_TYPE_RECTS) {
    const rects = clip.rects?.rects;
    // Empty SPICE_CLIP_TYPE_RECTS means an empty clip region (draw nothing)
    if (!rects || rects.length === 0) {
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
    return;
  }
  draw();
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
 * Guarded keyboard check that blocks IME composition / unmapped keycodes before upstream
 * `utils.js:keycode_to_start_scan` can pop up a blocking `window.alert('no map for ...')`.
 */
function isSupportedSpiceKeyCode(code: number): boolean {
  if (!code || code === 229) return false;
  if (code >= 48 && code <= 57) return true; // 0-9
  if (code >= 65 && code <= 90) return true; // A-Z
  if (code >= 91 && code <= 93) return true; // Meta / Menu
  if (code >= 96 && code <= 111) return true; // Numpad
  if (code >= 112 && code <= 123) return true; // F1-F12
  if (
    code === 8 ||
    code === 9 ||
    code === 13 ||
    code === 16 ||
    code === 17 ||
    code === 18 ||
    code === 19 ||
    code === 20 ||
    code === 27 ||
    code === 32 ||
    (code >= 33 && code <= 46) ||
    code === 59 ||
    code === 61 ||
    code === 144 ||
    code === 145 ||
    code === 173 ||
    (code >= 186 && code <= 192) ||
    (code >= 219 && code <= 222)
  ) {
    return true;
  }
  return false;
}

/**
 * Creates a guarded SpiceInputsConn that clamps `waiting_for_ack`, immediately flushes
 * queued mouse motion upon `SPICE_MSG_INPUTS_MOUSE_MOTION_ACK`, tracks ACK telemetry,
 * and safely drops writes if the socket is already closing.
 */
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
      if (parent?.__aitDiag) {
        parent.__aitDiag.mouseAckRx++;
        const sentAt = parent.__aitDiag.ackBunchSentAt.shift();
        if (sentAt !== undefined) {
          const rttMs = Math.max(0, performance.now() - sentAt);
          parent.__aitDiag.ackRttLastMs = rttMs;
          parent.__aitDiag.ackRttMaxMs = Math.max(parent.__aitDiag.ackRttMaxMs ?? 0, rttMs);
        }
      }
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
 * - Advertises `SPICE_DISPLAY_CAP_PREF_COMPRESSION` and negotiates `AUTO_LZ` (3) by default
 *   to unlock server-side WAN JPEG compression (5-15x smaller frames + off-thread SIMD decode),
 *   with automatic QUIC fallback to `LZ` (6) if a server lacks JPEG WAN compression and sends slow QUIC,
 *   plus live mid-session switching via `setPreferredCompression('auto' | 'lz')`
 * - Omits `SPICE_DISPLAY_CAP_CODEC_VP8` so upstream `display.js` never overlays a
 *   pointer-blocking `<video>` element on top of our interactive primary `<canvas>`
 * - Uses stride-exact `convertSpiceBitmapToWeb` and `Uint32Array`-accelerated `convertSpiceLzToWeb`
 * - Preserves strict SPICE wire compositing order across parallel off-thread `createImageBitmap` JPEG decodes
 * - Avoids GPU-to-CPU `getImageData` readbacks for `COPY_BITS`, `SURFACE`, and JPEG `CACHE_ME` tiles
 * - Handles `DRAW_FILL`, `DRAW_BLACKNESS`, `DRAW_WHITENESS`, and `SPICE_CLIP_TYPE_RECTS` accurately
 * - Wires our credit-aware, click-flushing `SpiceMouseInputController`
 */
export function createPatchedDisplayConn(connOpts: SpiceConnOptions): PatchedDisplayConnInternal {
  ensureFastSpiceWireReaderInstalled();
  const display = Object.create(SpiceDisplayConn.prototype) as PatchedDisplayConnInternal;
  const origProcess = SpiceDisplayConn.prototype.process_channel_message;
  const origSendMsg = SpiceDisplayConn.prototype.send_msg;
  const origProcessInbound = SpiceDisplayConn.prototype.process_inbound;

  let scratchCanvas: HTMLCanvasElement | null = null;
  let scratchCtx: CanvasRenderingContext2D | null = null;
  let serverSupportsPrefCompression = false;
  let autoQuicGuardLocked = false;
  const glzWindow = new SpiceGlzDecoderWindow();
  let glzAsyncChain: Promise<void> | null = null;
  let glzGeneration = 0;

  interface PendingDrawSlot {
    ready: boolean;
    cancelled: boolean;
    run: () => void;
    cleanup?: () => void;
    timer?: ReturnType<typeof setTimeout>;
  }
  const pendingDraws: PendingDrawSlot[] = [];

  const syncPendingDrawDiag = (): void => {
    const diag = (display.parent as EmbeddedMainConnInternal | undefined)?.__aitDiag;
    if (!diag) return;
    diag.pendingDraws = pendingDraws.length;
    if (pendingDraws.length > diag.maxPendingDraws) {
      diag.maxPendingDraws = pendingDraws.length;
    }
  };

  const clearSlotTimer = (slot: PendingDrawSlot): void => {
    if (slot.timer !== undefined) {
      clearTimeout(slot.timer);
      slot.timer = undefined;
    }
  };

  const flushPendingDraws = (): void => {
    while (pendingDraws.length > 0 && pendingDraws[0].ready) {
      const slot = pendingDraws.shift()!;
      clearSlotTimer(slot);
      if (!slot.cancelled) {
        slot.run();
      } else {
        slot.cleanup?.();
      }
    }
    syncPendingDrawDiag();
  };

  const resetPendingDraws = (): void => {
    while (pendingDraws.length > 0) {
      const slot = pendingDraws.shift()!;
      clearSlotTimer(slot);
      slot.cancelled = true;
      slot.cleanup?.();
    }
    syncPendingDrawDiag();
  };

  const runOrderedDraw = (fn: () => void): void => {
    if (pendingDraws.length === 0) {
      fn();
      return;
    }
    pendingDraws.push({ ready: true, cancelled: false, run: fn });
    syncPendingDrawDiag();
  };

  const allocateAsyncDrawSlot = (onTimeout?: () => void): PendingDrawSlot => {
    const slot: PendingDrawSlot = {
      ready: false,
      cancelled: false,
      run: () => {},
    };
    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      if (slot.ready || slot.cancelled) return;
      slot.cancelled = true;
      slot.ready = true;
      onTimeout?.();
      flushPendingDraws();
    }, 1500);
    pendingDraws.push(slot);
    syncPendingDrawDiag();
    return slot;
  };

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

  const sendPreferredCompression = (
    conn: PatchedDisplayConnInternal,
    mode: SpiceCompressionMode,
    isAutoFallback = false
  ): boolean => {
    if (!serverSupportsPrefCompression || conn.state !== 'ready') return false;
    const wireVal =
      mode === 'glz'
        ? SPICE_IMAGE_COMPRESSION_GLZ
        : mode === 'lz'
        ? SPICE_IMAGE_COMPRESSION_LZ
        : SPICE_IMAGE_COMPRESSION_AUTO_GLZ;
    const prefPayload = new Uint8Array([wireVal]);
    const prefMsg = new Messages.SpiceMiniData();
    prefMsg.type = SPICE_MSGC_DISPLAY_PREFERRED_COMPRESSION;
    prefMsg.size = 1;
    prefMsg.data = prefPayload.buffer;
    conn.send_msg(prefMsg);

    const parent = conn.parent as EmbeddedMainConnInternal | undefined;
    if (parent) {
      if (!isAutoFallback) {
        parent.__aitCompressionMode = mode;
        autoQuicGuardLocked = mode === 'glz' || mode === 'lz';
      }
      if (parent.__aitDiag) {
        parent.__aitDiag.preferredCompression =
          mode === 'glz' ? 'GLZ' : mode === 'lz' ? 'LZ' : 'AUTO_GLZ';
      }
    }
    return true;
  };

  display.__aitSetCompression = (mode: SpiceCompressionMode): boolean =>
    sendPreferredCompression(display, mode, false);

  display.send_hdr = function (this: SpiceDisplayConnType): void {
    const hdr = new Messages.SpiceLinkHeader();
    const msg = new Messages.SpiceLinkMess();
    msg.connection_id = this.connection_id;
    msg.channel_type = this.type;
    msg.channel_id = this.chan_id;
    msg.common_caps.push(
      (1 << Constants.SPICE_COMMON_CAP_PROTOCOL_AUTH_SELECTION) |
        (1 << Constants.SPICE_COMMON_CAP_MINI_HEADER)
    );
    // Request PREF_COMPRESSION + MJPEG/SIZED_STREAM/STREAM_REPORT while deliberately
    // omitting CODEC_VP8 so upstream display.js never injects a click-blocking `<video>` overlay.
    const caps =
      (1 << Constants.SPICE_DISPLAY_CAP_SIZED_STREAM) |
      (1 << Constants.SPICE_DISPLAY_CAP_STREAM_REPORT) |
      (1 << Constants.SPICE_DISPLAY_CAP_PREF_COMPRESSION) |
      (1 << Constants.SPICE_DISPLAY_CAP_MULTI_CODEC) |
      (1 << Constants.SPICE_DISPLAY_CAP_CODEC_MJPEG);
    msg.channel_caps.push(caps);

    hdr.size = msg.buffer_size();
    const mb = new ArrayBuffer(hdr.buffer_size() + msg.buffer_size());
    hdr.to_buffer(mb);
    msg.to_buffer(mb, hdr.buffer_size());
    this.ws?.send(mb);
  };

  display.process_inbound = function (
    this: PatchedDisplayConnInternal,
    mb: ArrayBuffer,
    savedHeader?: unknown
  ): void {
    const prevState = this.state;
    origProcessInbound.call(this, mb, savedHeader);
    if (prevState === 'ticket' && this.state === 'ready') {
      const caps = this.reply_link?.channel_caps;
      // SpiceLinkReply.from_buffer uses `.unshift()`, placing word 0 at index length - 1
      const capWord0 = caps && caps.length > 0 ? caps[caps.length - 1] : 0;
      const prefBit = 1 << Constants.SPICE_DISPLAY_CAP_PREF_COMPRESSION;
      serverSupportsPrefCompression = (capWord0 & prefBit) !== 0;
      if (serverSupportsPrefCompression) {
        const parent = this.parent as EmbeddedMainConnInternal | undefined;
        const requestedMode = parent?.__aitCompressionMode ?? 'auto';
        sendPreferredCompression(this, requestedMode, false);
      }
    }
  };

  display.send_msg = function (this: SpiceDisplayConnType, msg: unknown): void {
    if (this.state === 'closing' || !this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) {
      return;
    }
    const mini = msg as Messages.SpiceMiniData | null | undefined;
    if (mini && mini.type === Constants.SPICE_MSGC_DISPLAY_INIT && mini.data instanceof ArrayBuffer) {
      // Enable SPICE cross-frame GLZ dictionary (id=1, 4M pixels = 16 MiB) and 20M-pixel pixmap cache
      const buf = new ArrayBuffer(14);
      const dv = new DataView(buf);
      dv.setUint8(0, 1);
      dv.setUint32(1, SPICE_PIXMAP_CACHE_PIXELS >>> 0, true);
      dv.setUint32(5, Math.floor(SPICE_PIXMAP_CACHE_PIXELS / 0x100000000) >>> 0, true);
      dv.setUint8(9, 1);
      dv.setUint32(10, SPICE_GLZ_WINDOW_PIXELS >>> 0, true);
      mini.size = 14;
      mini.data = buf;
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
    const dstW = o.base.box.right - dstX;
    const dstH = o.base.box.bottom - dstY;

    const clip = o.base.clip;
    const hasRectClip = clip?.type === Constants.SPICE_CLIP_TYPE_RECTS;
    const clipRects = hasRectClip ? clip?.rects?.rects : undefined;

    if (hasRectClip && (!clipRects || clipRects.length === 0)) {
      // Empty clip region: skip canvas paint, still honor CACHE_ME below
    } else if (
      (o.has_alpha && surface.format === Constants.SPICE_SURFACE_FMT_32_ARGB) ||
      (hasRectClip && clipRects && clipRects.length > 1) ||
      (dstW > 0 && dstH > 0 && (dstW !== srcW || dstH !== srcH))
    ) {
      const scratch = getScratch(o.image_data.width, o.image_data.height);
      if (scratch && dstW > 0 && dstH > 0) {
        scratch.ctx.putImageData(o.image_data, 0, 0);
        withOptionalClip(ctx, clip, () => {
          ctx.drawImage(scratch.canvas, srcLeft, srcTop, srcW, srcH, dstX, dstY, dstW, dstH);
        });
      }
    } else if (hasRectClip && clipRects && clipRects.length === 1) {
      const r = clipRects[0];
      const ix1 = Math.max(dstX, r.left);
      const iy1 = Math.max(dstY, r.top);
      const ix2 = Math.min(dstX + srcW, r.right);
      const iy2 = Math.min(dstY + srcH, r.bottom);
      if (ix2 > ix1 && iy2 > iy1) {
        ctx.putImageData(
          o.image_data,
          dstX - srcLeft,
          dstY - srcTop,
          srcLeft + (ix1 - dstX),
          srcTop + (iy1 - dstY),
          ix2 - ix1,
          iy2 - iy1
        );
      }
    } else if (srcLeft > 0 || srcTop > 0 || srcW !== o.image_data.width || srcH !== o.image_data.height) {
      ctx.putImageData(o.image_data, dstX - srcLeft, dstY - srcTop, srcLeft, srcTop, srcW, srcH);
    } else {
      ctx.putImageData(o.image_data, dstX, dstY);
    }

    if (o.descriptor && (o.descriptor.flags & Constants.SPICE_IMAGE_FLAGS_CACHE_ME)) {
      if (!this.cache) this.cache = {};
      if (this.cache[o.descriptor.id]) {
        releaseCachedEntry(this.cache[o.descriptor.id]);
      }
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

    let keyChain: Promise<void> = Promise.resolve();
    let pendingPasteCount = 0;

    const resolveEffectiveKeyEvent = (e: KeyboardEvent): KeyboardEvent | null => {
      if (isSupportedSpiceKeyCode(e.keyCode) && !e.isComposing) {
        return e;
      }
      // Recover Ctrl/Alt/Meta shortcuts (e.g. Ctrl+C / Ctrl+V) when Windows Chinese IME reports keyCode=229
      if ((e.ctrlKey || e.altKey || e.metaKey) && e.code) {
        let fallbackCode = 0;
        if (e.code.startsWith('Key') && e.code.length === 4) {
          const c = e.code.charCodeAt(3);
          if (c >= 65 && c <= 90) fallbackCode = c;
        } else if (e.code.startsWith('Digit') && e.code.length === 6) {
          const c = e.code.charCodeAt(5);
          if (c >= 48 && c <= 57) fallbackCode = c;
        }
        if (fallbackCode > 0 && isSupportedSpiceKeyCode(fallbackCode)) {
          return {
            keyCode: fallbackCode,
            shiftKey: e.shiftKey,
            ctrlKey: e.ctrlKey,
            altKey: e.altKey,
            metaKey: e.metaKey,
            preventDefault: () => e.preventDefault(),
          } as unknown as KeyboardEvent;
        }
      }
      return null;
    };

    const sendDomKeyDirect = (ev: KeyboardEvent, down: boolean): boolean => {
      const ext = domExtendedKeyToSpiceScancode(ev.keyCode);
      if (!ext) return false;
      const inputs = parent.inputs;
      if (!inputs || inputs.state !== 'ready') return true;
      const wireCode = encodeSpiceAtScancode(ext.scanCode, ext.extended, down);
      if (wireCode === 0) return true;
      const msg = new Messages.SpiceMiniData();
      if (down) {
        const key = new Messages.SpiceMsgcKeyDown();
        key.code = wireCode;
        msg.build_msg(Constants.SPICE_MSGC_INPUTS_KEY_DOWN, key);
        parent.__aitDiag.keyTx++;
      } else {
        const key = new Messages.SpiceMsgcKeyUp();
        key.code = wireCode;
        msg.build_msg(Constants.SPICE_MSGC_INPUTS_KEY_UP, key);
      }
      inputs.send_msg(msg);
      return true;
    };

    const handlers: NonNullable<SurfaceCanvas['__aitHandlers']> = {
      mousemove: (e: MouseEvent) => mouseCtrl.handleMouseMove(e),
      mousedown: (e: MouseEvent) => {
        if (e.button === 2 || e.button === 1) {
          parent.__aitOpts.onCanvasFocusOrRightClick?.();
        }
        mouseCtrl.handleMouseDown(e);
        if (document.activeElement === canvas) {
          parent.__aitOpts.onCanvasFocusChange?.(true);
        }
      },
      contextmenu: (e: MouseEvent) => {
        e.preventDefault();
        Inputs.handle_contextmenu.call(canvas, e);
      },
      mouseup: (e: MouseEvent) => mouseCtrl.handleMouseUp(e),
      windowMouseup: (e: MouseEvent) => mouseCtrl.handleWindowMouseUp(e),
      keydown: (e: KeyboardEvent) => {
        if (!allowInput()) return;
        const effective = resolveEffectiveKeyEvent(e);
        if (!effective) return;

        const isPasteShortcut =
          (e.ctrlKey && !e.altKey && (e.code === 'KeyV' || effective.keyCode === 86)) ||
          (e.shiftKey && !e.ctrlKey && !e.altKey && (e.key === 'Insert' || effective.keyCode === 45));

        if (isPasteShortcut && parent.__aitOpts.onBeforePasteShortcut) {
          e.preventDefault();
          const snapshot = {
            keyCode: effective.keyCode,
            shiftKey: effective.shiftKey,
            ctrlKey: effective.ctrlKey,
            altKey: effective.altKey,
            metaKey: effective.metaKey,
            preventDefault: () => {},
          } as unknown as KeyboardEvent;
          pendingPasteCount++;
          keyChain = keyChain.then(async () => {
            try {
              await parent.__aitOpts.onBeforePasteShortcut?.();
            } catch {
              // Ignore clipboard sync error and still deliver keydown
            } finally {
              pendingPasteCount = Math.max(0, pendingPasteCount - 1);
            }
            if (!allowInput()) return;
            if (!sendDomKeyDirect(snapshot, true)) {
              Inputs.handle_keydown.call(canvas, snapshot);
              if (parent.inputs?.state === 'ready') {
                parent.__aitDiag.keyTx++;
              }
            }
          });
          return;
        }

        if (pendingPasteCount > 0) {
          e.preventDefault();
          const snapshot = {
            keyCode: effective.keyCode,
            shiftKey: effective.shiftKey,
            ctrlKey: effective.ctrlKey,
            altKey: effective.altKey,
            metaKey: effective.metaKey,
            preventDefault: () => {},
          } as unknown as KeyboardEvent;
          keyChain = keyChain.then(() => {
            if (!allowInput()) return;
            if (!sendDomKeyDirect(snapshot, true)) {
              Inputs.handle_keydown.call(canvas, snapshot);
              if (parent.inputs?.state === 'ready') {
                parent.__aitDiag.keyTx++;
              }
            }
          });
          return;
        }

        if (sendDomKeyDirect(effective, true)) {
          e.preventDefault();
          return;
        }
        Inputs.handle_keydown.call(canvas, effective);
        if (parent.inputs?.state === 'ready') {
          parent.__aitDiag.keyTx++;
        }
      },
      keyup: (e: KeyboardEvent) => {
        if (!allowInput()) return;
        const effective = resolveEffectiveKeyEvent(e);
        if (!effective) return;
        if (pendingPasteCount > 0) {
          e.preventDefault();
          const snapshot = {
            keyCode: effective.keyCode,
            shiftKey: effective.shiftKey,
            ctrlKey: effective.ctrlKey,
            altKey: effective.altKey,
            metaKey: effective.metaKey,
            preventDefault: () => {},
          } as unknown as KeyboardEvent;
          keyChain = keyChain.then(() => {
            if (!allowInput()) return;
            if (!sendDomKeyDirect(snapshot, false)) {
              Inputs.handle_keyup.call(canvas, snapshot);
            }
          });
          return;
        }
        if (sendDomKeyDirect(effective, false)) {
          e.preventDefault();
          return;
        }
        Inputs.handle_keyup.call(canvas, effective);
      },
      focus: () => {
        parent.__aitOpts.onCanvasFocusOrRightClick?.();
        parent.__aitOpts.onCanvasFocusChange?.(true);
      },
      blur: () => {
        parent.__aitOpts.onCanvasFocusChange?.(false);
      },
      wheel: (e: WheelEvent) => mouseCtrl.handleWheel(e),
      mouseout: () => {
        mouseCtrl.handleMouseOut();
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
    canvas.addEventListener('focus', handlers.focus);
    canvas.addEventListener('blur', handlers.blur);
    canvas.addEventListener('wheel', handlers.wheel, { passive: false });
    canvas.addEventListener('mouseout', handlers.mouseout);

    // If the canvas was already focused before hook_events attached, report focus immediately
    if (document.activeElement === canvas) {
      parent.__aitOpts.onCanvasFocusChange?.(true);
    }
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
    canvas.removeEventListener('focus', handlers.focus);
    canvas.removeEventListener('blur', handlers.blur);
    canvas.removeEventListener('wheel', handlers.wheel);
    canvas.removeEventListener('mouseout', handlers.mouseout);
    canvas.__aitHandlers = undefined;
  };

  display.delete_surface = function (this: SpiceDisplayConnType, surfaceId: number) {
    resetPendingDraws();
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

  const releaseCachedEntry = (entry: ImageData | HTMLCanvasElement | undefined): void => {
    if (typeof HTMLCanvasElement !== 'undefined' && entry instanceof HTMLCanvasElement) {
      // Immediately release GPU backing texture memory without waiting for V8 GC sweeps
      entry.width = 0;
      entry.height = 0;
    }
  };

  const clearDisplayCache = (conn: SpiceDisplayConnType): void => {
    if (!conn.cache) return;
    const cacheMap = conn.cache as Record<string, ImageData | HTMLCanvasElement | undefined>;
    for (const key of Object.keys(cacheMap)) {
      releaseCachedEntry(cacheMap[key]);
    }
    conn.cache = {};
  };

  display.destroy_surfaces = function (this: SpiceDisplayConnType) {
    resetPendingDraws();
    glzGeneration++;
    glzAsyncChain = null;
    glzWindow.clear();
    if (this.surfaces) {
      for (const idStr of Object.keys(this.surfaces)) {
        this.delete_surface(Number(idStr));
      }
      this.surfaces = undefined;
    }
    if (scratchCanvas) {
      scratchCanvas.width = 0;
      scratchCanvas.height = 0;
    }
    scratchCanvas = null;
    scratchCtx = null;
    clearDisplayCache(this);
    this.cache = undefined;
  };

  const cacheSourceCanvas = (
    conn: SpiceDisplayConnType,
    id: number,
    source: CanvasImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dw: number,
    dh: number
  ): void => {
    if (dw <= 0 || dh <= 0 || sw <= 0 || sh <= 0) return;
    const tile = document.createElement('canvas');
    tile.width = dw;
    tile.height = dh;
    const tileCtx = tile.getContext('2d');
    if (!tileCtx) return;
    tileCtx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);
    if (!conn.cache) conn.cache = {};
    if (conn.cache[id]) {
      releaseCachedEntry(conn.cache[id]);
    }
    conn.cache[id] = tile;
  };

  const drawDecodedJpeg = (
    conn: SpiceDisplayConnType,
    surfaceId: number,
    box: SpiceRect,
    srcArea: SpiceRect | undefined,
    clip: SpiceClip | undefined,
    descriptor: SpiceImageDescriptor | null,
    alphaImg: ImageData | undefined,
    source: ImageBitmap | HTMLImageElement,
    decodeStartMs: number,
    isMjpeg: boolean,
    wireBytes: number,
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
    const srcTotalW = source.width || dw;
    const srcTotalH = source.height || dh;
    const sx = srcArea ? Math.max(0, Math.min(srcArea.left, srcTotalW)) : 0;
    const sy = srcArea ? Math.max(0, Math.min(srcArea.top, srcTotalH)) : 0;
    const sw = srcArea
      ? Math.max(0, Math.min(srcArea.right - sx, srcTotalW - sx))
      : srcTotalW;
    const sh = srcArea
      ? Math.max(0, Math.min(srcArea.bottom - sy, srcTotalH - sy))
      : srcTotalH;
    const wantsCache = Boolean(descriptor && (descriptor.flags & Constants.SPICE_IMAGE_FLAGS_CACHE_ME));

    if (alphaImg) {
      const scratch = getScratch(alphaImg.width, alphaImg.height);
      if (scratch) {
        scratch.ctx.putImageData(alphaImg, 0, 0);
        scratch.ctx.globalCompositeOperation = 'source-in';
        scratch.ctx.drawImage(source, 0, 0);
        scratch.ctx.globalCompositeOperation = 'source-over';
        if (ctx && dw > 0 && dh > 0 && sw > 0 && sh > 0) {
          withOptionalClip(ctx, clip, () => {
            ctx.drawImage(scratch.canvas, sx, sy, sw, sh, box.left, box.top, dw, dh);
          });
        }
        if (wantsCache && descriptor) {
          cacheSourceCanvas(
            conn,
            descriptor.id,
            scratch.canvas,
            0,
            0,
            alphaImg.width,
            alphaImg.height,
            alphaImg.width,
            alphaImg.height
          );
        }
      }
    } else if (dw > 0 && dh > 0 && sw > 0 && sh > 0) {
      if (ctx) {
        withOptionalClip(ctx, clip, () => {
          ctx.drawImage(source, sx, sy, sw, sh, box.left, box.top, dw, dh);
        });
      }
      if (wantsCache && descriptor) {
        // Pure GPU-to-GPU tile cache (avoids 20-60ms `ctx.getImageData` GPU pipeline stall)
        cacheSourceCanvas(conn, descriptor.id, source, 0, 0, srcTotalW, srcTotalH, srcTotalW, srcTotalH);
      }
    }

    if (surface) {
      surface.draw_count = (surface.draw_count ?? 0) + 1;
    }

    recordDisplayFrameMetric(
      parent?.__aitDiag,
      isMjpeg ? 'mjpeg' : 'jpeg',
      performance.now() - decodeStartMs,
      wireBytes
    );

    if (stream && stream.report && msgMmTime !== undefined && parent) {
      sendDisplayStreamReport(conn, stream, msgMmTime, msgMmTime - parent.relative_now());
    }
  };

  display.process_channel_message = function (
    this: PatchedDisplayConnInternal,
    msg: { type: number; data: ArrayBuffer }
  ): boolean {
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    const diag = parent?.__aitDiag;

    if (msg.type === Constants.SPICE_MSG_DISPLAY_COPY_BITS) {
      const t0 = performance.now();
      const copyBits = new Messages.SpiceMsgDisplayCopyBits(msg.data);
      runOrderedDraw(() => {
        const surface = this.surfaces?.[copyBits.base.surface_id];
        const canvas = surface?.canvas;
        const ctx = canvas?.context;
        if (!surface || !canvas || !ctx) return;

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
        recordDisplayFrameMetric(diag, 'copybits', performance.now() - t0);
      });
      return true;
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_DRAW_FILL) {
      const drawFill = new Messages.SpiceMsgDisplayDrawFill(msg.data);
      if (
        drawFill.data.brush.type === Constants.SPICE_BRUSH_TYPE_SOLID &&
        !drawFill.data.mask?.bitmap
      ) {
        const color = drawFill.data.brush.color & 0xffffff;
        const colorStr = `rgb(${color >> 16}, ${(color >> 8) & 0xff}, ${color & 0xff})`;
        runOrderedDraw(() => {
          const surface = this.surfaces?.[drawFill.base.surface_id];
          const ctx = surface?.canvas?.context;
          if (!surface || !ctx) return;
          const dw = drawFill.base.box.right - drawFill.base.box.left;
          const dh = drawFill.base.box.bottom - drawFill.base.box.top;
          if (dw > 0 && dh > 0) {
            withOptionalClip(ctx, drawFill.base.clip, () => {
              ctx.fillStyle = colorStr;
              ctx.fillRect(drawFill.base.box.left, drawFill.base.box.top, dw, dh);
            });
          }
          surface.draw_count = (surface.draw_count ?? 0) + 1;
        });
        return true;
      }
      return origProcess.call(this, msg);
    }

    if (
      msg.type === Constants.SPICE_MSG_DISPLAY_DRAW_BLACKNESS ||
      msg.type === Constants.SPICE_MSG_DISPLAY_DRAW_WHITENESS
    ) {
      const base = new Messages.SpiceMsgDisplayBase();
      base.from_dv(new DataView(msg.data), 0, msg.data);
      const fillColor =
        msg.type === Constants.SPICE_MSG_DISPLAY_DRAW_BLACKNESS ? '#000000' : '#ffffff';
      runOrderedDraw(() => {
        const surface = this.surfaces?.[base.surface_id];
        const ctx = surface?.canvas?.context;
        if (!surface || !ctx) return;
        const dw = base.box.right - base.box.left;
        const dh = base.box.bottom - base.box.top;
        if (dw > 0 && dh > 0) {
          withOptionalClip(ctx, base.clip, () => {
            ctx.fillStyle = fillColor;
            ctx.fillRect(base.box.left, base.box.top, dw, dh);
          });
        }
        surface.draw_count = (surface.draw_count ?? 0) + 1;
      });
      return true;
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_DRAW_COPY) {
      const t0 = performance.now();
      const drawCopy = new Messages.SpiceMsgDisplayDrawCopy(msg.data);
      const srcBitmap = drawCopy.data?.src_bitmap;
      if (!srcBitmap) {
        if (diag) diag.lastWarning = 'DrawCopy missing src_bitmap';
        return false;
      }

      const targetSurface = this.surfaces?.[drawCopy.base.surface_id];
      const targetCtx = targetSurface?.canvas?.context;
      if (!targetSurface || !targetCtx) return true;

      const imgType = srcBitmap.descriptor.type;

      if (imgType === Constants.SPICE_IMAGE_TYPE_SURFACE) {
        const srcArea = drawCopy.data.src_area;
        const sw = srcArea.right - srcArea.left;
        const sh = srcArea.bottom - srcArea.top;
        const box = drawCopy.base.box;
        const dw = box.right - box.left;
        const dh = box.bottom - box.top;
        const wantsCache = Boolean(
          srcBitmap.descriptor.flags & Constants.SPICE_IMAGE_FLAGS_CACHE_ME
        );
        const srcSurfaceId = srcBitmap.surface_id;

        if (sw > 0 && sh > 0 && dw > 0 && dh > 0 && srcSurfaceId !== undefined) {
          runOrderedDraw(() => {
            const dstSurf = this.surfaces?.[drawCopy.base.surface_id];
            const dstCtx = dstSurf?.canvas?.context;
            const srcSurf = this.surfaces?.[srcSurfaceId];
            const srcCanvas = srcSurf?.canvas;
            if (!dstSurf || !dstCtx || !srcSurf || !srcCanvas) return;

            withOptionalClip(dstCtx, drawCopy.base.clip, () => {
              dstCtx.drawImage(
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
            if (wantsCache) {
              cacheSourceCanvas(this, srcBitmap.descriptor.id, srcCanvas, srcArea.left, srcArea.top, sw, sh, sw, sh);
            }
            dstSurf.draw_count = (dstSurf.draw_count ?? 0) + 1;
            recordDisplayFrameMetric(diag, 'surface', performance.now() - t0);
          });
        }
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_JPEG) {
        if (!srcBitmap.jpeg?.data) {
          if (diag) diag.lastWarning = 'DrawCopy missing JPEG payload';
          return false;
        }
        const rawJpeg = srcBitmap.jpeg.data;
        const jpegSlice =
          srcBitmap.jpeg.data_size > 0 && srcBitmap.jpeg.data_size < rawJpeg.byteLength
            ? rawJpeg.slice(0, srcBitmap.jpeg.data_size)
            : rawJpeg;
        const slot = allocateAsyncDrawSlot();
        decodeJpegFast(
          jpegSlice,
          (source) => {
            clearSlotTimer(slot);
            if (slot.cancelled || parent?.__aitStopped || this.state === 'closing') {
              closeBitmapSource(source);
              slot.ready = true;
              flushPendingDraws();
              return;
            }
            slot.cleanup = () => closeBitmapSource(source);
            slot.run = () => {
              try {
                drawDecodedJpeg(
                  this,
                  drawCopy.base.surface_id,
                  drawCopy.base.box,
                  drawCopy.data.src_area,
                  drawCopy.base.clip,
                  srcBitmap.descriptor,
                  undefined,
                  source,
                  t0,
                  false,
                  jpegSlice.byteLength
                );
              } finally {
                closeBitmapSource(source);
              }
            };
            slot.ready = true;
            flushPendingDraws();
          },
          () => {
            clearSlotTimer(slot);
            if (diag) diag.lastWarning = 'JPEG frame decode failed';
            slot.ready = true;
            flushPendingDraws();
          }
        );
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_JPEG_ALPHA) {
        if (!srcBitmap.jpeg_alpha?.data) {
          if (diag) diag.lastWarning = 'DrawCopy missing JPEG_ALPHA payload';
          return false;
        }
        let alphaImg: ImageData | undefined;
        if (targetSurface.format === Constants.SPICE_SURFACE_FMT_32_ARGB) {
          alphaImg = convertSpiceLzToWeb(targetCtx, srcBitmap.jpeg_alpha.alpha);
        }
        const jpegAlphaWireBytes =
          srcBitmap.jpeg_alpha.data.byteLength + (srcBitmap.jpeg_alpha.alpha?.data?.byteLength ?? 0);
        const slot = allocateAsyncDrawSlot();
        decodeJpegFast(
          srcBitmap.jpeg_alpha.data,
          (source) => {
            clearSlotTimer(slot);
            if (slot.cancelled || parent?.__aitStopped || this.state === 'closing') {
              closeBitmapSource(source);
              slot.ready = true;
              flushPendingDraws();
              return;
            }
            slot.cleanup = () => closeBitmapSource(source);
            slot.run = () => {
              try {
                drawDecodedJpeg(
                  this,
                  drawCopy.base.surface_id,
                  drawCopy.base.box,
                  drawCopy.data.src_area,
                  drawCopy.base.clip,
                  srcBitmap.descriptor,
                  alphaImg,
                  source,
                  t0,
                  false,
                  jpegAlphaWireBytes
                );
              } finally {
                closeBitmapSource(source);
              }
            };
            slot.ready = true;
            flushPendingDraws();
          },
          () => {
            clearSlotTimer(slot);
            if (diag) diag.lastWarning = 'JPEG_ALPHA frame decode failed';
            slot.ready = true;
            flushPendingDraws();
          }
        );
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_GLZ_RGB) {
        if (!srcBitmap.glz_rgb?.data) {
          if (diag) diag.lastWarning = 'DrawCopy missing GLZ_RGB payload';
          return false;
        }
        const glzWireBytes = srcBitmap.glz_rgb.data.byteLength;
        const glzPayload = srcBitmap.glz_rgb.data;

        if (!glzAsyncChain) {
          const decoded = decodeSpiceGlzToWeb(targetCtx, glzWindow, glzPayload);
          if (!decoded) {
            if (diag) diag.lastWarning = 'GLZ_RGB frame decode failed';
            return false;
          }
          runOrderedDraw(() => {
            this.draw_copy_helper({
              base: drawCopy.base,
              src_area: drawCopy.data.src_area,
              image_data: decoded.imageData,
              tag: `glz_rgb.${decoded.header.type}`,
              has_alpha: decoded.hasAlpha,
              descriptor: srcBitmap.descriptor,
            });
            recordDisplayFrameMetric(diag, 'glz', performance.now() - t0, glzWireBytes);
          });
          return true;
        }

        const slot = allocateAsyncDrawSlot();
        const gen = glzGeneration;
        const prevChain = glzAsyncChain;
        const nextChain = prevChain.then(() => {
          clearSlotTimer(slot);
          if (slot.cancelled || gen !== glzGeneration || parent?.__aitStopped || this.state === 'closing') {
            slot.ready = true;
            flushPendingDraws();
            return;
          }
          const dstSurf = this.surfaces?.[drawCopy.base.surface_id];
          const dstCtx = dstSurf?.canvas?.context;
          const decoded = dstCtx ? decodeSpiceGlzToWeb(dstCtx, glzWindow, glzPayload) : null;
          if (!decoded) {
            if (diag) diag.lastWarning = 'GLZ_RGB frame decode failed';
            slot.ready = true;
            flushPendingDraws();
            return;
          }
          slot.run = () => {
            this.draw_copy_helper({
              base: drawCopy.base,
              src_area: drawCopy.data.src_area,
              image_data: decoded.imageData,
              tag: `glz_rgb.${decoded.header.type}`,
              has_alpha: decoded.hasAlpha,
              descriptor: srcBitmap.descriptor,
            });
            recordDisplayFrameMetric(diag, 'glz', performance.now() - t0, glzWireBytes);
          };
          slot.ready = true;
          flushPendingDraws();
        });
        glzAsyncChain = nextChain.finally(() => {
          if (glzAsyncChain === nextChain) {
            glzAsyncChain = null;
          }
        });
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_ZLIB_GLZ_RGB) {
        if (!srcBitmap.zlib_glz_rgb?.data) {
          if (diag) diag.lastWarning = 'DrawCopy missing ZLIB_GLZ_RGB payload';
          return false;
        }
        const zlibBytes = srcBitmap.zlib_glz_rgb.data;
        const wireBytes = zlibBytes.byteLength;
        const slot = allocateAsyncDrawSlot();
        const gen = glzGeneration;
        const prevChain = glzAsyncChain ?? Promise.resolve();
        const inflatePromise = inflateZlibStream(zlibBytes);
        const nextChain = prevChain
          .then(() => inflatePromise)
          .then((inflated) => {
            clearSlotTimer(slot);
            if (slot.cancelled || gen !== glzGeneration || parent?.__aitStopped || this.state === 'closing') {
              slot.ready = true;
              flushPendingDraws();
              return;
            }
            const dstSurf = this.surfaces?.[drawCopy.base.surface_id];
            const dstCtx = dstSurf?.canvas?.context;
            const decoded = dstCtx ? decodeSpiceGlzToWeb(dstCtx, glzWindow, inflated) : null;
            if (!decoded) {
              if (diag) diag.lastWarning = 'ZLIB_GLZ_RGB frame decode failed';
              slot.ready = true;
              flushPendingDraws();
              return;
            }
            slot.run = () => {
              this.draw_copy_helper({
                base: drawCopy.base,
                src_area: drawCopy.data.src_area,
                image_data: decoded.imageData,
                tag: `zlib_glz_rgb.${decoded.header.type}`,
                has_alpha: decoded.hasAlpha,
                descriptor: srcBitmap.descriptor,
              });
              recordDisplayFrameMetric(diag, 'glz', performance.now() - t0, wireBytes);
            };
            slot.ready = true;
            flushPendingDraws();
          })
          .catch(() => {
            clearSlotTimer(slot);
            if (diag) diag.lastWarning = 'ZLIB_GLZ_RGB inflate failed; switching to LZ';
            sendPreferredCompression(this, 'lz', true);
            slot.ready = true;
            flushPendingDraws();
          });
        glzAsyncChain = nextChain.finally(() => {
          if (glzAsyncChain === nextChain) {
            glzAsyncChain = null;
          }
        });
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_LZ_RGB) {
        if (!srcBitmap.lz_rgb) {
          if (diag) diag.lastWarning = 'DrawCopy missing LZ_RGB payload';
          return false;
        }
        const sourceImg = convertSpiceLzToWeb(targetCtx, srcBitmap.lz_rgb);
        if (!sourceImg) {
          if (diag) diag.lastWarning = `Unsupported LZ type ${srcBitmap.lz_rgb.type}`;
          return false;
        }
        const lzType = srcBitmap.lz_rgb.type;
        const lzWireBytes = srcBitmap.lz_rgb.data?.byteLength ?? srcBitmap.lz_rgb.length ?? 0;
        runOrderedDraw(() => {
          this.draw_copy_helper({
            base: drawCopy.base,
            src_area: drawCopy.data.src_area,
            image_data: sourceImg,
            tag: `lz_rgb.${lzType}`,
            has_alpha: lzType === Constants.LZ_IMAGE_TYPE_RGBA,
            descriptor: srcBitmap.descriptor,
          });
          recordDisplayFrameMetric(diag, 'lz', performance.now() - t0, lzWireBytes);
        });
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_QUIC) {
        if (!srcBitmap.quic) {
          if (diag) diag.lastWarning = 'DrawCopy missing QUIC payload';
          return false;
        }
        const sourceImg = Quic.convert_spice_quic_to_web(targetCtx, srcBitmap.quic);
        const quicType = srcBitmap.quic.type;
        const quicDecodeMs = performance.now() - t0;
        runOrderedDraw(() => {
          this.draw_copy_helper({
            base: drawCopy.base,
            src_area: drawCopy.data.src_area,
            image_data: sourceImg,
            tag: `copyquic.${quicType}`,
            has_alpha: quicType === Quic.Constants.QUIC_IMAGE_TYPE_RGBA,
            descriptor: srcBitmap.descriptor,
          });
          recordDisplayFrameMetric(diag, 'quic', quicDecodeMs);
        });
        // Smart QUIC Auto-Guard: if a server lacks JPEG WAN compression and sends slow strict-mode
        // JS QUIC frames while we are in `auto` mode, dynamically downgrade to fast lossless GLZ (5).
        if (
          !autoQuicGuardLocked &&
          parent?.__aitCompressionMode === 'auto' &&
          diag &&
          diag.framesQuic >= 4 &&
          diag.framesJpeg === 0 &&
          diag.totalQuicDecodeMs / diag.framesQuic > 18
        ) {
          autoQuicGuardLocked = true;
          sendPreferredCompression(this, 'glz', true);
        }
        return true;
      }

      if (imgType === Constants.SPICE_IMAGE_TYPE_BITMAP) {
        if (!srcBitmap.bitmap) {
          if (diag) diag.lastWarning = 'DrawCopy missing BITMAP payload';
          return false;
        }
        const sourceImg = convertSpiceBitmapToWeb(targetCtx, srcBitmap.bitmap);
        if (!sourceImg) {
          if (diag) diag.lastWarning = `Unsupported BITMAP format ${srcBitmap.bitmap.format}`;
          return false;
        }
        const bmpFmt = srcBitmap.bitmap.format;
        runOrderedDraw(() => {
          this.draw_copy_helper({
            base: drawCopy.base,
            src_area: drawCopy.data.src_area,
            image_data: sourceImg,
            tag: `bitmap.${bmpFmt}`,
            has_alpha: bmpFmt === Constants.SPICE_BITMAP_FMT_RGBA,
            descriptor: srcBitmap.descriptor,
          });
          recordDisplayFrameMetric(diag, 'bitmap', performance.now() - t0);
        });
        return true;
      }

      if (
        imgType === Constants.SPICE_IMAGE_TYPE_FROM_CACHE ||
        imgType === Constants.SPICE_IMAGE_TYPE_FROM_CACHE_LOSSLESS
      ) {
        runOrderedDraw(() => {
          const cached = this.cache?.[srcBitmap.descriptor.id];
          if (!cached) {
            if (diag) diag.lastWarning = `Image cache miss id=${srcBitmap.descriptor.id}`;
            return;
          }
          const dstSurf = this.surfaces?.[drawCopy.base.surface_id];
          const dstCtx = dstSurf?.canvas?.context;
          if (!dstSurf || !dstCtx) return;

          if (typeof HTMLCanvasElement !== 'undefined' && cached instanceof HTMLCanvasElement) {
            const srcArea = drawCopy.data.src_area;
            const sx = srcArea?.left ?? 0;
            const sy = srcArea?.top ?? 0;
            const sw = srcArea ? srcArea.right - sx : cached.width;
            const sh = srcArea ? srcArea.bottom - sy : cached.height;
            const box = drawCopy.base.box;
            const dw = box.right - box.left;
            const dh = box.bottom - box.top;
            if (sw > 0 && sh > 0 && dw > 0 && dh > 0) {
              withOptionalClip(dstCtx, drawCopy.base.clip, () => {
                dstCtx.drawImage(cached, sx, sy, sw, sh, box.left, box.top, dw, dh);
              });
            }
            dstSurf.draw_count = (dstSurf.draw_count ?? 0) + 1;
            recordDisplayFrameMetric(diag, 'surface', performance.now() - t0);
            return;
          }

          this.draw_copy_helper({
            base: drawCopy.base,
            src_area: drawCopy.data.src_area,
            image_data: cached as ImageData,
            tag: `copycache.${srcBitmap.descriptor.id}`,
            has_alpha: dstSurf.format === Constants.SPICE_SURFACE_FMT_32_ARGB,
            descriptor: srcBitmap.descriptor,
          });
          recordDisplayFrameMetric(diag, 'surface', performance.now() - t0);
        });
        return true;
      }

      if (diag) diag.lastWarning = `Unhandled DrawCopy image type=${imgType}`;
      return false;
    }

    if (
      msg.type === Constants.SPICE_MSG_DISPLAY_STREAM_DATA ||
      msg.type === Constants.SPICE_MSG_DISPLAY_STREAM_DATA_SIZED
    ) {
      const t0 = performance.now();
      const m =
        msg.type === Constants.SPICE_MSG_DISPLAY_STREAM_DATA_SIZED
          ? new Messages.SpiceMsgDisplayStreamDataSized(msg.data)
          : new Messages.SpiceMsgDisplayStreamData(msg.data);
      const stream = this.streams?.[m.base.id];
      if (!stream) {
        return false;
      }
      if (stream.codec_type === Constants.SPICE_VIDEO_CODEC_TYPE_MJPEG) {
        const timeUntilDue = parent ? m.base.multi_media_time - parent.relative_now() : 0;
        if (timeUntilDue < 0 && stream.frames_loading > 0) {
          if (stream.report) {
            stream.report.num_drops++;
          }
          return true;
        }
        stream.frames_loading = (stream.frames_loading ?? 0) + 1;
        const dest = m.dest || stream.dest;
        const slot = allocateAsyncDrawSlot(() => {
          stream.frames_loading = Math.max(0, (stream.frames_loading ?? 0) - 1);
        });
        decodeJpegFast(
          m.data,
          (source) => {
            clearSlotTimer(slot);
            if (slot.cancelled || parent?.__aitStopped || this.state === 'closing') {
              if (!slot.cancelled) {
                stream.frames_loading = Math.max(0, (stream.frames_loading ?? 0) - 1);
              }
              closeBitmapSource(source);
              slot.ready = true;
              flushPendingDraws();
              return;
            }
            slot.cleanup = () => {
              stream.frames_loading = Math.max(0, (stream.frames_loading ?? 0) - 1);
              closeBitmapSource(source);
            };
            slot.run = () => {
              try {
                drawDecodedJpeg(
                  this,
                  stream.surface_id,
                  dest,
                  undefined,
                  stream.clip,
                  null,
                  undefined,
                  source,
                  t0,
                  true,
                  m.data.byteLength,
                  m.base.id,
                  m.base.multi_media_time
                );
              } finally {
                closeBitmapSource(source);
              }
            };
            slot.ready = true;
            flushPendingDraws();
          },
          () => {
            clearSlotTimer(slot);
            if (!slot.cancelled) {
              stream.frames_loading = Math.max(0, (stream.frames_loading ?? 0) - 1);
            }
            slot.ready = true;
            flushPendingDraws();
          }
        );
        return true;
      }
      return origProcess.call(this, msg);
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_RESET) {
      runOrderedDraw(() => {
        glzGeneration++;
        glzAsyncChain = null;
        glzWindow.clear();
        clearDisplayCache(this);
      });
      return origProcess.call(this, msg);
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_INVAL_ALL_PIXMAPS) {
      runOrderedDraw(() => {
        clearDisplayCache(this);
      });
      return true;
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_INVAL_LIST) {
      const m = new Messages.SpiceMsgDisplayInvalList(msg.data);
      runOrderedDraw(() => {
        if (!this.cache) return;
        for (let i = 0; i < m.count; i++) {
          const id = m.resources[i]?.id;
          if (id !== undefined && this.cache[id] !== undefined) {
            releaseCachedEntry(this.cache[id]);
            delete this.cache[id];
          }
        }
      });
      return true;
    }

    if (msg.type === Constants.SPICE_MSG_DISPLAY_SURFACE_CREATE) {
      resetPendingDraws();
      if (!this.surfaces) {
        this.surfaces = {};
      }
      const m = new Messages.SpiceMsgSurfaceCreate(msg.data);
      if (
        m.surface.format !== Constants.SPICE_SURFACE_FMT_32_xRGB &&
        m.surface.format !== Constants.SPICE_SURFACE_FMT_32_ARGB
      ) {
        if (diag) diag.lastWarning = `Unsupported surface format ${m.surface.format}`;
        return false;
      }

      if (this.surfaces[m.surface.surface_id]) {
        this.delete_surface(m.surface.surface_id);
      }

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
          Array.from(screenEl.querySelectorAll('canvas, video')).forEach((oldNode) => {
            oldNode.remove();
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
 * Creates a standards-compliant SpiceCursorConn that replaces upstream `spice-html5`'s broken
 * `png.js` / `SpiceSimulateCursor` pipeline and matches `spice-gtk`'s full cursor state machine:
 * - Decodes ALPHA (BGRA -> RGBA + premultiplied alpha), MONO, COLOR32/24/16/4 via `spiceCursor.ts`
 *   with tight transparent-border cropping and RFC-valid Base64 PNG data URLs
 * - Handles all 8 SPICE cursor messages (`INIT`, `RESET`, `SET`, `MOVE`, `HIDE`, `TRAIL`,
 *   `INVAL_ONE`, `INVAL_ALL`) including restoring hidden cursors on `SPICE_MSG_CURSOR_MOVE`
 * - Uses lossless 64-bit string cache keys (`hi:lo`) and never caches `'auto'` or calls `alert()`
 * - Keeps protocol cache state in sync while honoring View-Only mode toggles cleanly
 */
function createPatchedCursorConn(connOpts: SpiceConnOptions): PatchedCursorConnInternal {
  const cursor = Object.create(SpiceCursorConn.prototype) as PatchedCursorConnInternal;
  const origProcess = SpiceCursorConn.prototype.process_channel_message;
  const origSendMsg = SpiceCursorConn.prototype.send_msg;
  const origProcessInbound = SpiceCursorConn.prototype.process_inbound;

  const MAX_CURSOR_CACHE_ENTRIES = 128;
  const cachedCursorCss = new Map<string, string>();
  let activeCursorCss = 'default';
  let activeCursorKey: string | null = null;
  let isHidden = false;
  let lastAppliedCss: string | null = null;
  let lastAppliedKey: string | null = null;

  const cachePut = (key: string, css: string): void => {
    if (cachedCursorCss.has(key)) {
      cachedCursorCss.delete(key);
    } else if (cachedCursorCss.size >= MAX_CURSOR_CACHE_ENTRIES) {
      const oldestKey = cachedCursorCss.keys().next().value;
      if (oldestKey !== undefined) {
        cachedCursorCss.delete(oldestKey);
      }
    }
    cachedCursorCss.set(key, css);
  };

  const syncDomCursor = (screen: HTMLElement, parent: EmbeddedMainConnInternal): void => {
    if (parent.__aitOpts.isViewOnly()) {
      if (screen.style.cursor !== 'default') {
        screen.style.cursor = 'default';
      }
      lastAppliedCss = 'default';
      lastAppliedKey = null;
      return;
    }

    const targetCss = isHidden ? 'none' : activeCursorCss || 'default';
    const targetKey = isHidden ? null : activeCursorKey;
    if (
      targetKey !== null &&
      lastAppliedKey === targetKey &&
      lastAppliedCss === targetCss &&
      screen.style.cursor === targetCss
    ) {
      return;
    }
    if (screen.style.cursor !== targetCss) {
      screen.style.cursor = targetCss;
    }
    lastAppliedCss = targetCss;
    lastAppliedKey = targetKey;
  };

  const resolveCursorShape = (
    cursorObj: SpiceCursor | undefined,
    cacheKey: string | null
  ): { css: string; key: string | null; hasShape: boolean } => {
    if (!cursorObj || !cursorObj.header || (cursorObj.flags & Constants.SPICE_CURSOR_FLAGS_NONE) !== 0) {
      return { css: 'default', key: null, hasShape: false };
    }

    const effectiveKey =
      cacheKey ??
      (typeof cursorObj.header.unique === 'number' && cursorObj.header.unique !== 0
        ? String(cursorObj.header.unique)
        : null);

    if ((cursorObj.flags & Constants.SPICE_CURSOR_FLAGS_FROM_CACHE) !== 0) {
      if (effectiveKey) {
        const cached = cachedCursorCss.get(effectiveKey);
        if (cached) {
          cachePut(effectiveKey, cached);
          return { css: cached, key: effectiveKey, hasShape: true };
        }
      }
      return { css: 'default', key: null, hasShape: true };
    }

    if (!cursorObj.data || cursorObj.data.byteLength === 0) {
      return { css: 'default', key: null, hasShape: true };
    }

    const rendered = encodeSpiceCursorToCss(cursorObj);
    if (!rendered) {
      return { css: 'default', key: null, hasShape: true };
    }

    if (effectiveKey) {
      cachePut(effectiveKey, rendered);
    }
    return { css: rendered, key: effectiveKey, hasShape: true };
  };

  cursor.__aitSyncViewOnlyCursor = function (this: PatchedCursorConnInternal): void {
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    const screen = parent?.screen_id ? document.getElementById(parent.screen_id) : null;
    if (!parent || !screen) return;
    syncDomCursor(screen, parent);
  };

  cursor.send_msg = function (this: SpiceCursorConnType, msg: unknown): void {
    if (this.state === 'closing' || !this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) {
      return;
    }
    origSendMsg.call(this, msg);
  };

  cursor.process_inbound = function (
    this: SpiceCursorConnType,
    mb: ArrayBuffer,
    savedHeader?: unknown
  ): void {
    const prevState = this.state;
    origProcessInbound.call(this, mb, savedHeader);
    if (prevState !== 'ready' && this.state === 'ready') {
      const parent = this.parent as EmbeddedMainConnInternal | undefined;
      if (parent?.__aitDiag) {
        parent.__aitDiag.cursorError = null;
      }
    }
  };

  cursor.process_channel_message = function (
    this: SpiceCursorConnType,
    msg: { type: number; data: ArrayBuffer }
  ): boolean {
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    if (parent?.__aitDiag && parent.__aitDiag.cursorError) {
      parent.__aitDiag.cursorError = null;
    }
    const screen = parent?.screen_id ? document.getElementById(parent.screen_id) : null;
    if (!parent || !screen) {
      return true;
    }

    switch (msg.type) {
      case Constants.SPICE_MSG_CURSOR_INIT: {
        const cursorInit = new Messages.SpiceMsgCursorInit(msg.data);
        if (
          parent.inputs &&
          parent.inputs.mouse_mode === Constants.SPICE_MOUSE_MODE_SERVER &&
          cursorInit.position
        ) {
          parent.inputs.mousex = cursorInit.position.x;
          parent.inputs.mousey = cursorInit.position.y;
        }
        cachedCursorCss.clear();
        lastAppliedCss = null;
        lastAppliedKey = null;

        // SpiceMsgCursorInit layout: position(4) + trail_length(2) + trail_frequency(2) + visible(1) + flags(2) = 11
        const cacheKey = readUint64CacheKey(msg.data, 11);
        const resolved = resolveCursorShape(cursorInit.cursor, cacheKey);
        activeCursorCss = resolved.css;
        activeCursorKey = resolved.key;
        isHidden = cursorInit.visible === 0;
        syncDomCursor(screen, parent);
        return true;
      }

      case Constants.SPICE_MSG_CURSOR_RESET: {
        cachedCursorCss.clear();
        activeCursorCss = 'default';
        activeCursorKey = null;
        isHidden = false;
        lastAppliedCss = null;
        lastAppliedKey = null;
        syncDomCursor(screen, parent);
        return true;
      }

      case Constants.SPICE_MSG_CURSOR_SET: {
        const cursorSet = new Messages.SpiceMsgCursorSet(msg.data);
        // SpiceMsgCursorSet layout: position(4) + visible(1) + flags(2) = 7
        const cacheKey = readUint64CacheKey(msg.data, 7);
        const resolved = resolveCursorShape(cursorSet.cursor, cacheKey);
        activeCursorCss = resolved.css;
        activeCursorKey = resolved.key;

        if (!resolved.hasShape) {
          // No cursor bitmap attached: keep visible default pointer when visible !== 0, hide when visible === 0
          isHidden = cursorSet.visible === 0;
        } else if (parent.mouse_mode === Constants.SPICE_MOUSE_MODE_SERVER) {
          // In server mouse mode, honor hidden state until a subsequent SPICE_MSG_CURSOR_MOVE unhides it
          isHidden = cursorSet.visible === 0;
        } else {
          // Match spice-gtk (`channel-cursor.c` + `spice-widget.c`): in client mouse mode a
          // valid cursor shape always unhides immediately so transient visible=0 updates never hide the pointer
          isHidden = false;
        }

        syncDomCursor(screen, parent);
        return true;
      }

      case Constants.SPICE_MSG_CURSOR_MOVE: {
        // Match spice-server `cursor_show = !cursor_visible` & spice-gtk `cursor_move`:
        // SPICE_MSG_CURSOR_MOVE unhides the previously hidden cursor shape
        if (isHidden) {
          isHidden = false;
          syncDomCursor(screen, parent);
        }
        return true;
      }

      case Constants.SPICE_MSG_CURSOR_HIDE: {
        isHidden = true;
        lastAppliedCss = null;
        lastAppliedKey = null;
        syncDomCursor(screen, parent);
        return true;
      }

      case Constants.SPICE_MSG_CURSOR_TRAIL: {
        return true;
      }

      case Constants.SPICE_MSG_CURSOR_INVAL_ONE: {
        const invalKey = readUint64CacheKey(msg.data, 0);
        if (invalKey) {
          cachedCursorCss.delete(invalKey);
          if (lastAppliedKey === invalKey) {
            lastAppliedKey = null;
          }
        }
        return true;
      }

      case Constants.SPICE_MSG_CURSOR_INVAL_ALL: {
        cachedCursorCss.clear();
        lastAppliedKey = null;
        return true;
      }

      default:
        return origProcess.call(this, msg);
    }
  };

  cursor.set_cursor = function (this: SpiceCursorConnType, cursorData: unknown) {
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    const screen = parent?.screen_id ? document.getElementById(parent.screen_id) : null;
    if (!parent || !screen) {
      return;
    }
    const resolved = resolveCursorShape(cursorData as SpiceCursor | undefined, null);
    activeCursorCss = resolved.css;
    activeCursorKey = resolved.key;
    isHidden = false;
    syncDomCursor(screen, parent);
  };

  SpiceCursorConn.apply(cursor, [connOpts]);
  return cursor;
}

/**
 * Self-contained embedded SPICE HTML5 Canvas session wrapper.
 * Fixes upstream `@spice-project/spice-html5` channel, input, wire, and rendering bottlenecks:
 * - O(N) `FastSpiceWireReader` replacing O(N^2) `combine_array_buffers` loops on every channel
 * - Credit-aware, rAF-coalesced, click-flushing `SpiceMouseInputController` with exact 10-byte
 *   `SPICE_MSGC_INPUTS_MOUSE_MOTION` and credit reservation inside SPICE's 8-packet ACK window
 * - `SPICE_MSGC_DISPLAY_PREFERRED_COMPRESSION` (`LZ`) negotiation bypassing 5x-slower strict-mode `QUIC`
 * - Omits `CODEC_VP8` so upstream never injects a click-blocking `<video>` element over `<canvas>`
 * - Zero-readback GPU `COPY_BITS` / `SURFACE` blits, `{ alpha: false }` opaque surfaces, and
 *   off-thread `Blob` + `createImageBitmap` JPEG/MJPEG decoding with automatic `Image` fallback
 * - Real-time protocol diagnostics (`getDiagnostics()`) for mouse mode, input counters, and codecs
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
    mainConn.__aitCursorRetryTimer = null;
    mainConn.__aitDiag = createInitialDiagnostics();
    mainConn.__aitCompressionMode = opts.compressionMode ?? 'auto';
    mainConn.__aitAgentAssembler = new VDAgentMessageAssembler();
    mainConn.__aitClipboard = new SpiceClipboardController({
      sendAgentMessage: (agentType, payload) => {
        if (mainConn.__aitStopped || !mainConn.agent_connected || mainConn.state === 'closing') {
          return;
        }
        mainConn.send_agent_message(agentType, createRawAgentPayload(payload));
      },
      sendCapabilitiesReply: () => {
        if (mainConn.__aitStopped || !mainConn.agent_connected || mainConn.state === 'closing') {
          return;
        }
        mainConn.announce_agent_capabilities(0);
      },
      onRemoteClipboardText: (text) => {
        if (!this.disposed) {
          opts.onRemoteClipboardText?.(text);
        }
      },
      onCapabilitiesUpdated: () => {
        if (!this.disposed) {
          opts.onAgentStateChange?.(
            Boolean(mainConn.agent_connected),
            Boolean(mainConn.__aitClipboard?.hasClipboardCapability())
          );
        }
      },
    });

    mainConn.announce_agent_capabilities = function (this: EmbeddedMainConnInternal, request: number): void {
      const caps = new Messages.VDAgentAnnounceCapabilities(
        request,
        buildClientAgentCapabilitiesMask()
      );
      this.send_agent_message(Constants.VD_AGENT_ANNOUNCE_CAPABILITIES, caps);
    };

    const origProcess = SpiceMainConn.prototype.process_channel_message;
    const origHandleMouseMode = SpiceMainConn.prototype.handle_mouse_mode;

    mainConn.handle_mouse_mode = function (
      this: EmbeddedMainConnInternal,
      current: number,
      supported: number
    ): void {
      const prevMode = this.mouse_mode;
      origHandleMouseMode.call(this, current, supported);
      this.__aitDiag.supportedMouseModes = supported;
      this.__aitDiag.mouseMode =
        current === Constants.SPICE_MOUSE_MODE_CLIENT
          ? 'client'
          : current === Constants.SPICE_MOUSE_MODE_SERVER
          ? 'server'
          : 'unknown';
      if (prevMode !== current) {
        if (this.inputs) {
          this.inputs.waiting_for_ack = 0;
        }
        this.__aitMouseController?.resetTracking();
      }
    };

    // Override channel list dispatch to fix upstream `this.cursor = new SpicePlaybackConn(...)`
    // overwrite, isolate Display/Cursor/Inputs channels per session, and skip unimplemented channels.
    mainConn.process_channel_message = function (
      this: EmbeddedMainConnInternal,
      msg: { type: number; data: ArrayBuffer }
    ): boolean {
      if (msg.type === Constants.SPICE_MSG_MAIN_MULTI_MEDIA_TIME) {
        if (msg.data && msg.data.byteLength >= 4) {
          this.mm_time = new DataView(msg.data).getUint32(0, true);
          this.our_mm_time = Date.now();
        }
        return true;
      }

      if (msg.type === Constants.SPICE_MSG_MAIN_CHANNELS_LIST) {
        const chans = new Messages.SpiceMsgChannels(msg.data);
        const wsUrl = this.ws?.url || opts.wsUrl;
        const openCursorChannel = (chanId: number, allowRetry: boolean): void => {
          const cursorOpts: SpiceConnOptions = {
            uri: wsUrl,
            parent: this,
            connection_id: this.connection_id,
            type: Constants.SPICE_CHANNEL_CURSOR,
            chan_id: chanId,
            password: opts.password ?? '',
            onerror: (err) => {
              if (this.__aitStopped) return;
              this.__aitDiag.cursorError = extractErrorText(err);
              if (allowRetry && !this.__aitCursorRetryTimer) {
                this.__aitCursorRetryTimer = setTimeout(() => {
                  this.__aitCursorRetryTimer = null;
                  if (this.__aitStopped || this.state === 'closing') return;
                  if (this.cursor && this.cursor.state !== 'ready') {
                    const prev = this.cursor;
                    prev.state = 'closing';
                    try {
                      prev.cleanup();
                    } catch {
                      // Ignore cleanup error before single cursor retry
                    }
                    openCursorChannel(chanId, false);
                  }
                }, 400);
              }
            },
          };
          this.cursor = createPatchedCursorConn(cursorOpts);
        };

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
                : ch.type === Constants.SPICE_CHANNEL_INPUTS
                ? (err) => {
                    this.__aitDiag.inputsError = extractErrorText(err);
                  }
                : () => {
                    // Auxiliary playback channel fails softly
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
            openCursorChannel(ch.id, true);
          } else if (ch.type === Constants.SPICE_CHANNEL_PLAYBACK) {
            this.playback = new SpicePlaybackConn(childOpts);
          }
          // Skip unimplemented SPICE channels (USBREDIR / RECORD / SMARTCARD / WEBDAV / PORT)
          // to avoid opening idle sockets across the SSH tunnel or emitting noisy errors.
        }
        return true;
      }

      if (msg.type === Constants.SPICE_MSG_MAIN_AGENT_DATA) {
        const assembler = this.__aitAgentAssembler;
        const clipboard = this.__aitClipboard;
        if (assembler && clipboard && msg.data) {
          const assembledList = assembler.pushChunk(msg.data);
          for (const assembled of assembledList) {
            if (clipboard.handleAgentMessage(assembled)) {
              continue;
            }
            if (assembled.type === Constants.VD_AGENT_FILE_XFER_STATUS) {
              const copy = new Uint8Array(assembled.payload.byteLength);
              copy.set(assembled.payload);
              this.handle_file_xfer_status(new Messages.VDAgentFileXferStatusMessage(copy.buffer));
            }
          }
          return true;
        }
      }

      if (msg.type === Constants.SPICE_MSG_MAIN_AGENT_DISCONNECTED) {
        this.__aitAgentAssembler?.reset();
        this.__aitClipboard?.reset();
        const handled = origProcess.call(this, msg);
        if (!this.__aitStopped) {
          opts.onAgentStateChange?.(false, false);
        }
        return handled;
      }

      return origProcess.call(this, msg);
    };

    mainConn.stop = function (this: EmbeddedMainConnInternal) {
      this.__aitStopped = true;
      this.state = 'closing';

      if (this.__aitCursorRetryTimer) {
        clearTimeout(this.__aitCursorRetryTimer);
        this.__aitCursorRetryTimer = null;
      }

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

      this.__aitAgentAssembler?.reset();
      this.__aitClipboard?.reset();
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
            opts.onAgentStateChange?.(
              true,
              Boolean(mainConn.__aitClipboard?.hasClipboardCapability())
            );
          }
        },
        onerror: (err: unknown) => {
          emitError(err);
        },
      },
    ]);

    this.conn = mainConn;
  }

  public getDiagnostics(): SpiceDiagnosticsSnapshot {
    const conn = this.conn;
    const d = conn?.__aitDiag;
    const now = performance.now();
    let fps = 0;
    let dispKbps = 0;
    if (d) {
      const cutoff = now - 1000;
      let drop = 0;
      while (drop < d.recentFrameTimestamps.length && d.recentFrameTimestamps[drop] < cutoff) {
        drop++;
      }
      if (drop > 0) {
        d.recentFrameTimestamps.splice(0, drop);
      }
      fps = d.recentFrameTimestamps.length;

      let wireDrop = 0;
      while (wireDrop < d.recentDispWireChunks.length && d.recentDispWireChunks[wireDrop].ts < cutoff) {
        wireDrop++;
      }
      if (wireDrop > 0) {
        d.recentDispWireChunks.splice(0, wireDrop);
      }
      let wireBytes = 0;
      for (let i = 0; i < d.recentDispWireChunks.length; i++) {
        wireBytes += d.recentDispWireChunks[i].bytes;
      }
      dispKbps = Math.round(wireBytes / 1024);
    }

    const totalJpgFrames = (d?.framesJpeg ?? 0) + (d?.framesMjpeg ?? 0);

    return {
      mainState: conn?.state ?? 'closed',
      displayState: conn?.display?.state ?? 'none',
      inputsState: conn?.inputs?.state ?? 'none',
      cursorState: conn?.cursor?.state ?? 'none',
      mouseMode: d?.mouseMode ?? 'unknown',
      supportedMouseModes: d?.supportedMouseModes ?? 0,
      preferredCompression: d?.preferredCompression ?? 'default',
      mouseMoveTx: d?.mouseMoveTx ?? 0,
      mouseClickTx: d?.mouseClickTx ?? 0,
      mouseAckRx: d?.mouseAckRx ?? 0,
      mouseInFlight: conn?.inputs?.waiting_for_ack ?? 0,
      keyTx: d?.keyTx ?? 0,
      lastMouseX: d?.lastMouseX ?? null,
      lastMouseY: d?.lastMouseY ?? null,
      framesTotal: d?.framesTotal ?? 0,
      framesQuic: d?.framesQuic ?? 0,
      framesGlz: d?.framesGlz ?? 0,
      framesLz: d?.framesLz ?? 0,
      framesJpeg: d?.framesJpeg ?? 0,
      framesBitmap: d?.framesBitmap ?? 0,
      framesCopyBits: d?.framesCopyBits ?? 0,
      framesSurface: d?.framesSurface ?? 0,
      framesMjpeg: d?.framesMjpeg ?? 0,
      lastDecodeMs: d?.lastDecodeMs ?? 0,
      avgDecodeMs: d && d.decodeSamples > 0 ? d.totalDecodeMs / d.decodeSamples : 0,
      fps,
      ackRttLastMs: d?.ackRttLastMs ?? null,
      ackRttMaxMs: d?.ackRttMaxMs ?? null,
      dispKbps,
      avgGlzKb: d && d.framesGlz > 0 ? d.totalGlzBytes / d.framesGlz / 1024 : 0,
      avgLzKb: d && d.framesLz > 0 ? d.totalLzBytes / d.framesLz / 1024 : 0,
      avgJpgKb: d && totalJpgFrames > 0 ? d.totalJpgBytes / totalJpgFrames / 1024 : 0,
      pendingDraws: d?.pendingDraws ?? 0,
      maxPendingDraws: d?.maxPendingDraws ?? 0,
      lastWarning: d?.lastWarning ?? null,
      inputsError: d?.inputsError ?? null,
      cursorError: d?.cursorError ?? null,
      agentConnected: Boolean(conn?.agent_connected),
      clipboardSupported: Boolean(conn?.__aitClipboard?.hasClipboardCapability()),
    };
  }

  public isAgentConnected(): boolean {
    return Boolean(this.conn?.agent_connected);
  }

  public hasClipboardSupport(): boolean {
    return Boolean(this.conn?.agent_connected && this.conn?.__aitClipboard?.hasClipboardCapability());
  }

  public syncHostClipboard(text: string): boolean {
    if (!this.conn || !this.conn.agent_connected || this.conn.state !== 'ready') {
      return false;
    }
    return this.conn.__aitClipboard?.setHostClipboardText(text) ?? false;
  }

  public setPreferredCompression(mode: SpiceCompressionMode): boolean {
    if (!this.conn) return false;
    this.conn.__aitCompressionMode = mode;
    return this.conn.display?.__aitSetCompression?.(mode) ?? false;
  }

  public syncCursorForViewOnly(): void {
    this.conn?.cursor?.__aitSyncViewOnlyCursor?.();
  }

  public focusCanvas(): void {
    this.conn?.__aitPrimaryCanvas?.focus();
  }

  public sendAtScancode(scanCode: number, extended: boolean, down: boolean): boolean {
    const inputs = this.conn?.inputs;
    if (!inputs || inputs.state !== 'ready') return false;
    const wireCode = encodeSpiceAtScancode(scanCode, extended, down);
    if (wireCode === 0) return false;
    const msg = new Messages.SpiceMiniData();
    if (down) {
      const key = new Messages.SpiceMsgcKeyDown();
      key.code = wireCode;
      msg.build_msg(Constants.SPICE_MSGC_INPUTS_KEY_DOWN, key);
      if (this.conn?.__aitDiag) {
        this.conn.__aitDiag.keyTx++;
      }
    } else {
      const key = new Messages.SpiceMsgcKeyUp();
      key.code = wireCode;
      msg.build_msg(Constants.SPICE_MSGC_INPUTS_KEY_UP, key);
    }
    inputs.send_msg(msg);
    return true;
  }

  public sendLockScreen(): boolean {
    const inputs = this.conn?.inputs;
    if (!inputs || inputs.state !== 'ready') return false;
    // Win+L: Left Win (AT Set-1 extended 0xE0 0x5B) + L (0x26)
    this.sendAtScancode(0x5b, true, true);
    this.sendAtScancode(KeyNames.KEY_L, false, true);
    this.sendAtScancode(KeyNames.KEY_L, false, false);
    this.sendAtScancode(0x5b, true, false);
    return true;
  }

  public sendCtrlAltDel(): boolean {
    const inputs = this.conn?.inputs;
    if (!inputs || inputs.state !== 'ready') return false;

    this.sendAtScancode(KeyNames.KEY_LCtrl, false, true);
    this.sendAtScancode(KeyNames.KEY_Alt, false, true);
    this.sendAtScancode(KeyNames.KEY_KP_Decimal, true, true);
    this.sendAtScancode(KeyNames.KEY_KP_Decimal, true, false);
    this.sendAtScancode(KeyNames.KEY_Alt, false, false);
    this.sendAtScancode(KeyNames.KEY_LCtrl, false, false);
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
