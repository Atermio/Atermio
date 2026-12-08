declare module '@spice-project/spice-html5/src/enums.js' {
  export const Constants: {
    SPICE_COMMON_CAP_PROTOCOL_AUTH_SELECTION: number;
    SPICE_COMMON_CAP_MINI_HEADER: number;
    SPICE_DISPLAY_CAP_SIZED_STREAM: number;
    SPICE_DISPLAY_CAP_STREAM_REPORT: number;
    SPICE_DISPLAY_CAP_PREF_COMPRESSION: number;
    SPICE_DISPLAY_CAP_MULTI_CODEC: number;
    SPICE_DISPLAY_CAP_CODEC_MJPEG: number;
    SPICE_DISPLAY_CAP_CODEC_VP8: number;
    SPICE_CHANNEL_MAIN: number;
    SPICE_CHANNEL_DISPLAY: number;
    SPICE_CHANNEL_INPUTS: number;
    SPICE_CHANNEL_CURSOR: number;
    SPICE_CHANNEL_PLAYBACK: number;
    SPICE_CHANNEL_PORT: number;
    SPICE_MSG_MAIN_CHANNELS_LIST: number;
    SPICE_MSG_MAIN_MULTI_MEDIA_TIME: number;
    SPICE_MSG_MAIN_AGENT_DATA: number;
    SPICE_MSG_MAIN_AGENT_DISCONNECTED: number;
    VD_AGENT_FILE_XFER_STATUS: number;
    SPICE_MSG_DISPLAY_RESET: number;
    SPICE_MSG_DISPLAY_COPY_BITS: number;
    SPICE_MSG_DISPLAY_INVAL_LIST: number;
    SPICE_MSG_DISPLAY_INVAL_ALL_PIXMAPS: number;
    SPICE_MSG_DISPLAY_DRAW_FILL: number;
    SPICE_MSG_DISPLAY_DRAW_COPY: number;
    SPICE_MSG_DISPLAY_DRAW_BLACKNESS: number;
    SPICE_MSG_DISPLAY_DRAW_WHITENESS: number;
    SPICE_MSG_DISPLAY_SURFACE_CREATE: number;
    SPICE_MSG_DISPLAY_SURFACE_DESTROY: number;
    SPICE_MSG_DISPLAY_STREAM_DATA: number;
    SPICE_MSG_DISPLAY_STREAM_DATA_SIZED: number;
    SPICE_MSGC_DISPLAY_INIT: number;
    SPICE_MSGC_DISPLAY_STREAM_REPORT: number;
    SPICE_SURFACE_FMT_32_xRGB: number;
    SPICE_SURFACE_FMT_32_ARGB: number;
    SPICE_SURFACE_FLAGS_PRIMARY: number;
    SPICE_CLIP_TYPE_NONE: number;
    SPICE_CLIP_TYPE_RECTS: number;
    SPICE_BRUSH_TYPE_NONE: number;
    SPICE_BRUSH_TYPE_SOLID: number;
    SPICE_BRUSH_TYPE_PATTERN: number;
    SPICE_IMAGE_TYPE_BITMAP: number;
    SPICE_IMAGE_TYPE_QUIC: number;
    SPICE_IMAGE_TYPE_LZ_RGB: number;
    SPICE_IMAGE_TYPE_GLZ_RGB: number;
    SPICE_IMAGE_TYPE_FROM_CACHE: number;
    SPICE_IMAGE_TYPE_SURFACE: number;
    SPICE_IMAGE_TYPE_JPEG: number;
    SPICE_IMAGE_TYPE_FROM_CACHE_LOSSLESS: number;
    SPICE_IMAGE_TYPE_ZLIB_GLZ_RGB: number;
    SPICE_IMAGE_TYPE_JPEG_ALPHA: number;
    SPICE_IMAGE_FLAGS_CACHE_ME: number;
    SPICE_BITMAP_FLAGS_TOP_DOWN: number;
    SPICE_BITMAP_FMT_16BIT: number;
    SPICE_BITMAP_FMT_24BIT: number;
    SPICE_BITMAP_FMT_32BIT: number;
    SPICE_BITMAP_FMT_RGBA: number;
    LZ_IMAGE_TYPE_PLT1_LE: number;
    LZ_IMAGE_TYPE_PLT1_BE: number;
    LZ_IMAGE_TYPE_PLT4_LE: number;
    LZ_IMAGE_TYPE_PLT4_BE: number;
    LZ_IMAGE_TYPE_PLT8: number;
    LZ_IMAGE_TYPE_RGB16: number;
    LZ_IMAGE_TYPE_RGB24: number;
    LZ_IMAGE_TYPE_RGB32: number;
    LZ_IMAGE_TYPE_RGBA: number;
    LZ_IMAGE_TYPE_XXXA: number;
    SPICE_VIDEO_CODEC_TYPE_MJPEG: number;
    SPICE_VIDEO_CODEC_TYPE_VP8: number;
    SPICE_MOUSE_MODE_SERVER: number;
    SPICE_MOUSE_MODE_CLIENT: number;
    SPICE_MOUSE_BUTTON_LEFT: number;
    SPICE_MOUSE_BUTTON_MIDDLE: number;
    SPICE_MOUSE_BUTTON_RIGHT: number;
    SPICE_MOUSE_BUTTON_UP: number;
    SPICE_MOUSE_BUTTON_DOWN: number;
    SPICE_INPUT_MOTION_ACK_BUNCH: number;
    SPICE_MSG_INPUTS_MOUSE_MOTION_ACK: number;
    SPICE_MSGC_INPUTS_KEY_DOWN: number;
    SPICE_MSGC_INPUTS_KEY_UP: number;
    SPICE_MSGC_INPUTS_MOUSE_MOTION: number;
    SPICE_MSGC_INPUTS_MOUSE_POSITION: number;
    SPICE_MSGC_INPUTS_MOUSE_PRESS: number;
    SPICE_MSGC_INPUTS_MOUSE_RELEASE: number;
    SPICE_MSG_CURSOR_INIT: number;
    SPICE_MSG_CURSOR_RESET: number;
    SPICE_MSG_CURSOR_SET: number;
    SPICE_MSG_CURSOR_MOVE: number;
    SPICE_MSG_CURSOR_HIDE: number;
    SPICE_MSG_CURSOR_TRAIL: number;
    SPICE_MSG_CURSOR_INVAL_ONE: number;
    SPICE_MSG_CURSOR_INVAL_ALL: number;
    SPICE_CURSOR_FLAGS_NONE: number;
    SPICE_CURSOR_FLAGS_CACHE_ME: number;
    SPICE_CURSOR_FLAGS_FROM_CACHE: number;
    SPICE_CURSOR_TYPE_ALPHA: number;
    SPICE_CURSOR_TYPE_MONO: number;
    SPICE_CURSOR_TYPE_COLOR4: number;
    SPICE_CURSOR_TYPE_COLOR8: number;
    SPICE_CURSOR_TYPE_COLOR16: number;
    SPICE_CURSOR_TYPE_COLOR24: number;
    SPICE_CURSOR_TYPE_COLOR32: number;
    [key: string]: number;
  };
}

declare module '@spice-project/spice-html5/src/atKeynames.js' {
  export const KeyNames: {
    KEY_LCtrl: number;
    KEY_Alt: number;
    KEY_KP_Decimal: number;
    [key: string]: number;
  };
}

declare module '@spice-project/spice-html5/src/spicetype.js' {
  export class SpiceRect {
    top: number;
    left: number;
    bottom: number;
    right: number;
    is_same_size(r: SpiceRect): boolean;
  }

  export class SpicePoint {
    x: number;
    y: number;
  }

  export class SpiceClipRects {
    num_rects: number;
    rects?: SpiceRect[];
  }

  export class SpiceClip {
    type: number;
    rects?: SpiceClipRects;
  }

  export class SpiceImageDescriptor {
    id: number;
    type: number;
    flags: number;
    width: number;
    height: number;
  }

  export interface SpiceBitmapData {
    format: number;
    flags: number;
    x: number;
    y: number;
    stride: number;
    data: ArrayBuffer;
  }

  export interface SpiceQuicData {
    type: number;
    width: number;
    height: number;
  }

  export interface SpiceLzData {
    type: number;
    width: number;
    height: number;
    stride: number;
    top_down: number;
    length: number;
    data: ArrayBuffer;
  }

  export interface SpiceJpegData {
    data_size: number;
    data: ArrayBuffer;
  }

  export interface SpiceJpegAlphaData {
    flags: number;
    jpeg_size: number;
    data_size: number;
    data: ArrayBuffer;
    alpha: SpiceLzData;
  }

  export interface SpicePalette {
    unique: number;
    num_ents: number;
    ents: number[];
  }

  export interface SpiceGlzData {
    data_size: number;
    data: ArrayBuffer;
  }

  export interface SpiceZlibGlzData {
    glz_data_size: number;
    data_size: number;
    data: ArrayBuffer;
  }

  export class SpiceImage {
    descriptor: SpiceImageDescriptor;
    surface_id?: number;
    bitmap?: SpiceBitmapData;
    quic?: SpiceQuicData;
    lz_rgb?: SpiceLzData;
    glz_rgb?: SpiceGlzData;
    zlib_glz_rgb?: SpiceZlibGlzData;
    jpeg?: SpiceJpegData;
    jpeg_alpha?: SpiceJpegAlphaData;
    from_dv(
      dv: import('@spice-project/spice-html5/src/spicedataview.js').SpiceDataView,
      at: number,
      mb: ArrayBuffer
    ): number;
  }

  export interface SpiceCursorHeader {
    unique: number;
    type: number;
    width: number;
    height: number;
    hot_spot_x: number;
    hot_spot_y: number;
  }

  export interface SpiceCursor {
    flags: number;
    header: SpiceCursorHeader | null;
    data?: ArrayBuffer;
  }
}

declare module '@spice-project/spice-html5/src/spicemsg.js' {
  import type { SpiceClip, SpiceImage, SpicePoint, SpiceRect } from '@spice-project/spice-html5/src/spicetype.js';

  export class SpiceLinkHeader {
    magic: string;
    major_version: number;
    minor_version: number;
    size: number;
    constructor(data?: ArrayBuffer, at?: number);
    to_buffer(a: ArrayBuffer, at?: number): void;
    buffer_size(): number;
  }

  export class SpiceLinkMess {
    connection_id: number;
    channel_type: number;
    channel_id: number;
    common_caps: number[];
    channel_caps: number[];
    constructor(data?: ArrayBuffer, at?: number);
    to_buffer(a: ArrayBuffer, at?: number): void;
    buffer_size(): number;
  }

  export class SpiceLinkReply {
    error: number;
    common_caps: number[];
    channel_caps: number[];
    constructor(data?: ArrayBuffer, at?: number);
  }

  export class SpiceMiniData {
    type: number;
    size: number;
    data: ArrayBuffer;
    build_msg(type: number, msg: unknown): void;
    buffer_size(): number;
  }

  export class SpiceMsgChannels {
    channels: Array<{ type: number; id: number }>;
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgDisplayBase {
    surface_id: number;
    box: SpiceRect;
    clip: SpiceClip;
    from_dv(dv: DataView, at: number, mb: ArrayBuffer): number;
  }

  export class SpiceMsgDisplayDrawFill {
    base: SpiceMsgDisplayBase;
    data: {
      brush: { type: number; color: number };
      rop_descriptor: number;
      mask: { flags: number; bitmap: SpiceImage | null };
    };
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgDisplayDrawCopy {
    base: SpiceMsgDisplayBase;
    data: {
      src_bitmap: SpiceImage | null;
      src_area: SpiceRect;
      rop_descriptor: number;
      scale_mode: number;
      mask: { flags: number; bitmap: SpiceImage | null };
    };
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgDisplayCopyBits {
    base: SpiceMsgDisplayBase;
    src_pos: SpicePoint;
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgDisplayInvalList {
    count: number;
    resources: Array<{ type: number; id: number }>;
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgDisplayStreamData {
    base: { id: number; multi_media_time: number };
    data_size: number;
    data: Uint8Array;
    dest?: SpiceRect;
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgDisplayStreamDataSized {
    base: { id: number; multi_media_time: number };
    width: number;
    height: number;
    dest: SpiceRect;
    data_size: number;
    data: Uint8Array;
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgcDisplayStreamReport {
    stream_id: number;
    unique_id: number;
    start_frame_mm_time: number;
    end_frame_mm_time: number;
    num_frames: number;
    num_drops: number;
    last_frame_delay: number;
    audio_delay: number;
    constructor(stream_id: number, unique_id: number);
  }

  export class SpiceMsgSurfaceCreate {
    surface: {
      surface_id: number;
      width: number;
      height: number;
      format: number;
      flags: number;
      canvas?: HTMLCanvasElement & { context?: CanvasRenderingContext2D | null; sc?: unknown };
      draw_count?: number;
    };
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgcMousePosition {
    display_id: number;
    buttons_state: number;
    x: number;
    y: number;
    constructor(sc: { buttons_state?: number; mousex?: number; mousey?: number }, e?: MouseEvent);
  }

  export class SpiceMsgcMouseMotion {
    display_id: number;
    buttons_state: number;
    x: number;
    y: number;
    constructor(sc: { buttons_state?: number; mousex?: number; mousey?: number }, e?: MouseEvent);
  }

  export class SpiceMsgcMousePress {
    button: number;
    buttons_state: number;
    constructor(sc?: { buttons_state?: number }, e?: MouseEvent);
  }

  export class SpiceMsgcMouseRelease {
    button: number;
    buttons_state: number;
    constructor(sc?: { buttons_state?: number }, e?: MouseEvent);
  }

  export class SpiceMsgCursorInit {
    position: SpicePoint;
    trail_length: number;
    trail_frequency: number;
    visible: number;
    cursor: import('@spice-project/spice-html5/src/spicetype.js').SpiceCursor;
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgCursorSet {
    position: SpicePoint;
    visible: number;
    cursor: import('@spice-project/spice-html5/src/spicetype.js').SpiceCursor;
    constructor(data: ArrayBuffer);
  }

  export class SpiceMsgcKeyDown {
    code: number;
    constructor(e?: KeyboardEvent);
  }

  export class SpiceMsgcKeyUp {
    code: number;
    constructor(e?: KeyboardEvent);
  }

  export class VDAgentAnnounceCapabilities {
    request: number;
    caps: number;
    constructor(request: number | ArrayBuffer, caps?: number);
    buffer_size(): number;
    to_buffer(a: ArrayBuffer, at?: number): void;
  }

  export class VDAgentFileXferStatusMessage {
    id: number;
    result: number;
    constructor(data: ArrayBuffer);
  }
}

declare module '@spice-project/spice-html5/src/spicedataview.js' {
  export class SpiceDataView {
    u8: Uint8Array;
    constructor(buffer: ArrayBuffer, byteOffset?: number, byteLength?: number);
    getUint8(byteOffset: number): number;
    getUint16(byteOffset: number, littleEndian?: boolean): number;
    getUint32(byteOffset: number, littleEndian?: boolean): number;
    getUint64(byteOffset: number, littleEndian?: boolean): number;
    setUint8(byteOffset: number, b: number): void;
    setUint16(byteOffset: number, i: number, littleEndian?: boolean): void;
    setUint32(byteOffset: number, w: number, littleEndian?: boolean): void;
    setUint64(byteOffset: number, w: number, littleEndian?: boolean): void;
  }
}

declare module '@spice-project/spice-html5/src/wire.js' {
  import type { SpiceConn } from '@spice-project/spice-html5/src/spiceconn.js';

  export class SpiceWireReader {
    sc: SpiceConn;
    callback: (mb: ArrayBuffer, savedHeader?: unknown) => void;
    needed: number;
    buffers: ArrayBuffer[];
    saved_msg_header?: unknown;
    constructor(sc: SpiceConn, callback: (mb: ArrayBuffer, savedHeader?: unknown) => void);
    inbound(mb: ArrayBuffer): void;
    request(n: number): void;
    save_header(h: unknown): void;
    clear_header(): void;
  }
}

declare module '@spice-project/spice-html5/src/quic.js' {
  import type { SpiceQuicData } from '@spice-project/spice-html5/src/spicetype.js';

  export const Constants: {
    QUIC_IMAGE_TYPE_RGBA: number;
    [key: string]: number;
  };
  export function convert_spice_quic_to_web(
    context: CanvasRenderingContext2D,
    quic: SpiceQuicData
  ): ImageData;
}

declare module '@spice-project/spice-html5/src/lz.js' {
  import type { SpiceLzData } from '@spice-project/spice-html5/src/spicetype.js';

  export function convert_spice_lz_to_web(
    context: CanvasRenderingContext2D,
    lz: SpiceLzData
  ): ImageData | undefined;
}

declare module '@spice-project/spice-html5/src/bitmap.js' {
  import type { SpiceBitmapData } from '@spice-project/spice-html5/src/spicetype.js';

  export function convert_spice_bitmap_to_web(
    context: CanvasRenderingContext2D,
    bitmap: SpiceBitmapData
  ): ImageData | undefined;
}

declare module '@spice-project/spice-html5/src/png.js' {
  export function create_rgba_png(height: number, width: number, data: ArrayBuffer): string;
}

declare module '@spice-project/spice-html5/src/spiceconn.js' {
  import type { SpiceClip, SpiceImageDescriptor, SpiceRect } from '@spice-project/spice-html5/src/spicetype.js';
  import type { SpiceMsgcDisplayStreamReport } from '@spice-project/spice-html5/src/spicemsg.js';
  import type { SpiceWireReader } from '@spice-project/spice-html5/src/wire.js';

  export interface SpiceConnOptions {
    uri: string;
    password?: string;
    screen_id?: string;
    message_id?: string;
    dump_id?: string;
    connection_id?: number;
    type?: number;
    chan_id?: number;
    parent?: SpiceMainConn;
    onerror?: (err: unknown) => void;
    onsuccess?: (msg: string) => void;
    onagent?: (conn: SpiceMainConn) => void;
  }

  export class SpiceConn {
    ws?: WebSocket;
    wire_reader?: SpiceWireReader;
    reply_link?: { error: number; common_caps: number[]; channel_caps: number[] };
    state: string;
    connection_id: number;
    type: number;
    chan_id: number;
    parent?: SpiceMainConn;
    screen_id?: string;
    dump_id?: string;
    message_id?: string;
    password?: string;
    onerror?: (err: unknown) => void;
    onsuccess?: (msg: string) => void;
    onagent?: (conn: SpiceMainConn) => void;
    constructor(opts: SpiceConnOptions);
    send_hdr(): void;
    send_msg(msg: unknown): void;
    process_inbound(mb: ArrayBuffer, savedHeader?: unknown): void;
    cleanup(): void;
    log_info(...args: unknown[]): void;
    log_warn(...args: unknown[]): void;
    log_err(...args: unknown[]): void;
  }

  export interface SpiceMainConn extends SpiceConn {
    display?: SpiceDisplayConn;
    inputs?: SpiceInputsConn;
    cursor?: SpiceCursorConn;
    playback?: SpicePlaybackConn;
    ports?: SpicePortConn[];
    extra_channels?: SpiceConn[];
    mouse_mode?: number;
    buttons_state?: number;
    mousex?: number;
    mousey?: number;
    agent_connected?: boolean;
    mm_time?: number;
    our_mm_time?: number;
    relative_now(): number;
    handle_mouse_mode(current: number, supported: number): void;
    stop(msg?: string): void;
    resize_window(flags: number, width: number, height: number, depth: number, x: number, y: number): void;
    announce_agent_capabilities(request: number): void;
    send_agent_message(type: number, message: { buffer_size(): number; to_buffer(a: ArrayBuffer, at?: number): void }): void;
    handle_file_xfer_status(status: unknown): void;
    process_channel_message(msg: { type: number; data: ArrayBuffer }): boolean;
  }

  export interface SpiceDisplayStream {
    id: number;
    surface_id: number;
    codec_type: number;
    stream_width: number;
    stream_height: number;
    dest: SpiceRect;
    clip: SpiceClip;
    frames_loading: number;
    report?: SpiceMsgcDisplayStreamReport;
    max_window_size?: number;
    timeout_ms?: number;
  }

  export interface SpiceDrawCopyHelperArgs {
    base: { surface_id: number; box: SpiceRect; clip: SpiceClip };
    src_area: SpiceRect;
    image_data: ImageData;
    tag: string;
    has_alpha: boolean;
    descriptor?: SpiceImageDescriptor;
  }

  export interface SpiceDisplayConn extends SpiceConn {
    surfaces?: Record<
      number,
      {
        surface_id: number;
        width: number;
        height: number;
        format: number;
        flags: number;
        canvas: HTMLCanvasElement & { context?: CanvasRenderingContext2D | null; sc?: unknown };
        draw_count?: number;
      }
    >;
    streams?: Record<number, SpiceDisplayStream | undefined>;
    cache?: Record<number, ImageData | HTMLCanvasElement>;
    primary_surface?: number;
    hook_events(): void;
    unhook_events(): void;
    delete_surface(surfaceId: number): void;
    destroy_surfaces(): void;
    draw_copy_helper(o: SpiceDrawCopyHelperArgs): boolean;
    process_channel_message(msg: { type: number; data: ArrayBuffer }): boolean;
  }

  export interface SpiceInputsConn extends SpiceConn {
    mouse_mode?: number;
    mousex?: number;
    mousey?: number;
    button_state?: number;
    waiting_for_ack: number;
    process_channel_message(msg: { type: number; data: ArrayBuffer }): boolean;
  }

  export interface SpiceCursorConn extends SpiceConn {
    spice_simulated_cursor?: HTMLImageElement & { spice_hot_x?: number; spice_hot_y?: number };
    set_cursor(cursor: unknown): void;
    process_channel_message(msg: { type: number; data: ArrayBuffer }): boolean;
  }

  export interface SpicePlaybackConn extends SpiceConn {
    audio?: HTMLAudioElement;
  }

  export type SpicePortConn = SpiceConn;
}

declare module '@spice-project/spice-html5/src/main.js' {
  import type { SpiceMainConn as SpiceMainConnType, SpiceConnOptions } from '@spice-project/spice-html5/src/spiceconn.js';
  export const SpiceMainConn: {
    new (opts: SpiceConnOptions): SpiceMainConnType;
    prototype: SpiceMainConnType;
  };
}

declare module '@spice-project/spice-html5/src/display.js' {
  import type { SpiceDisplayConn as SpiceDisplayConnType, SpiceConnOptions } from '@spice-project/spice-html5/src/spiceconn.js';
  export const SpiceDisplayConn: {
    new (opts: SpiceConnOptions): SpiceDisplayConnType;
    prototype: SpiceDisplayConnType;
  };
}

declare module '@spice-project/spice-html5/src/inputs.js' {
  import type { SpiceInputsConn as SpiceInputsConnType, SpiceConnOptions } from '@spice-project/spice-html5/src/spiceconn.js';
  export const SpiceInputsConn: {
    new (opts: SpiceConnOptions): SpiceInputsConnType;
    prototype: SpiceInputsConnType;
  };
  export function handle_mousemove(this: HTMLCanvasElement & { sc?: unknown }, e: MouseEvent): void;
  export function handle_mousedown(this: HTMLCanvasElement & { sc?: unknown }, e: MouseEvent): void;
  export function handle_contextmenu(this: HTMLCanvasElement & { sc?: unknown }, e: MouseEvent): boolean;
  export function handle_mouseup(this: HTMLCanvasElement & { sc?: unknown }, e: MouseEvent): void;
  export function handle_mousewheel(this: HTMLCanvasElement & { sc?: unknown }, e: WheelEvent): void;
  export function handle_keydown(this: HTMLCanvasElement & { sc?: unknown }, e: KeyboardEvent): void;
  export function handle_keyup(this: HTMLCanvasElement & { sc?: unknown }, e: KeyboardEvent): void;
}

declare module '@spice-project/spice-html5/src/cursor.js' {
  import type { SpiceCursorConn as SpiceCursorConnType, SpiceConnOptions } from '@spice-project/spice-html5/src/spiceconn.js';
  export const SpiceCursorConn: {
    new (opts: SpiceConnOptions): SpiceCursorConnType;
    prototype: SpiceCursorConnType;
  };
}

declare module '@spice-project/spice-html5/src/playback.js' {
  import type { SpicePlaybackConn as SpicePlaybackConnType, SpiceConnOptions } from '@spice-project/spice-html5/src/spiceconn.js';
  export const SpicePlaybackConn: {
    new (opts: SpiceConnOptions): SpicePlaybackConnType;
    prototype: SpicePlaybackConnType;
  };
}

declare module '@spice-project/spice-html5/src/port.js' {
  import type { SpicePortConn as SpicePortConnType, SpiceConnOptions } from '@spice-project/spice-html5/src/spiceconn.js';
  export const SpicePortConn: {
    new (opts: SpiceConnOptions): SpicePortConnType;
    prototype: SpicePortConnType;
  };
}

declare module '@spice-project/spice-html5/src/utils.js' {
  export const DEBUG: number;
  export const DUMP_CANVASES: boolean;
}
