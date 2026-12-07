declare module '@spice-project/spice-html5/src/enums.js' {
  export const Constants: {
    SPICE_CHANNEL_MAIN: number;
    SPICE_CHANNEL_DISPLAY: number;
    SPICE_CHANNEL_INPUTS: number;
    SPICE_CHANNEL_CURSOR: number;
    SPICE_CHANNEL_PLAYBACK: number;
    SPICE_CHANNEL_PORT: number;
    SPICE_MSG_MAIN_CHANNELS_LIST: number;
    SPICE_MSG_DISPLAY_SURFACE_CREATE: number;
    SPICE_MSG_DISPLAY_SURFACE_DESTROY: number;
    SPICE_SURFACE_FMT_32_xRGB: number;
    SPICE_SURFACE_FMT_32_ARGB: number;
    SPICE_SURFACE_FLAGS_PRIMARY: number;
    SPICE_MSGC_INPUTS_KEY_DOWN: number;
    SPICE_MSGC_INPUTS_KEY_UP: number;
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

declare module '@spice-project/spice-html5/src/spicemsg.js' {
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

  export class SpiceMsgcKeyDown {
    code: number;
    constructor(e?: KeyboardEvent);
  }

  export class SpiceMsgcKeyUp {
    code: number;
    constructor(e?: KeyboardEvent);
  }
}

declare module '@spice-project/spice-html5/src/spiceconn.js' {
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
    send_msg(msg: unknown): void;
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
    agent_connected?: boolean;
    stop(msg?: string): void;
    resize_window(flags: number, width: number, height: number, depth: number, x: number, y: number): void;
    process_channel_message(msg: { type: number; data: ArrayBuffer }): boolean;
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
    primary_surface?: number;
    hook_events(): void;
    unhook_events(): void;
    delete_surface(surfaceId: number): void;
    destroy_surfaces(): void;
    process_channel_message(msg: { type: number; data: ArrayBuffer }): boolean;
  }

  export interface SpiceInputsConn extends SpiceConn {
    mouse_mode?: number;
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
