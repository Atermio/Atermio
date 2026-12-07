import { Constants } from '@spice-project/spice-html5/src/enums.js';
import { KeyNames } from '@spice-project/spice-html5/src/atKeynames.js';
import * as Messages from '@spice-project/spice-html5/src/spicemsg.js';
import { SpiceMainConn } from '@spice-project/spice-html5/src/main.js';
import { SpiceDisplayConn } from '@spice-project/spice-html5/src/display.js';
import * as Inputs from '@spice-project/spice-html5/src/inputs.js';
import { SpiceCursorConn } from '@spice-project/spice-html5/src/cursor.js';
import { SpicePlaybackConn } from '@spice-project/spice-html5/src/playback.js';
import type {
  SpiceConn,
  SpiceConnOptions,
  SpiceCursorConn as SpiceCursorConnType,
  SpiceDisplayConn as SpiceDisplayConnType,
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

/**
 * Creates a session-isolated SpiceDisplayConn that avoids global `spice_surface_0` ID collisions,
 * honors `viewOnly`, focuses on click (never stealing focus on passive hover), and notifies React
 * whenever the guest primary framebuffer resizes.
 */
function createPatchedDisplayConn(connOpts: SpiceConnOptions): SpiceDisplayConnType {
  const display = Object.create(SpiceDisplayConn.prototype) as SpiceDisplayConnType;
  const origProcess = SpiceDisplayConn.prototype.process_channel_message;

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

    const handlers: NonNullable<SurfaceCanvas['__aitHandlers']> = {
      mousemove: (e: MouseEvent) => {
        if (!allowInput()) return;
        Inputs.handle_mousemove.call(canvas, e);
      },
      mousedown: (e: MouseEvent) => {
        canvas.focus();
        if (!allowInput()) {
          e.preventDefault();
          return;
        }
        Inputs.handle_mousedown.call(canvas, e);
      },
      contextmenu: (e: MouseEvent) => {
        e.preventDefault();
        Inputs.handle_contextmenu.call(canvas, e);
      },
      mouseup: (e: MouseEvent) => {
        if (!allowInput()) {
          e.preventDefault();
          return;
        }
        Inputs.handle_mouseup.call(canvas, e);
      },
      keydown: (e: KeyboardEvent) => {
        if (!allowInput()) return;
        Inputs.handle_keydown.call(canvas, e);
      },
      keyup: (e: KeyboardEvent) => {
        if (!allowInput()) return;
        Inputs.handle_keyup.call(canvas, e);
      },
      wheel: (e: WheelEvent) => {
        if (!allowInput()) return;
        Inputs.handle_mousewheel.call(canvas, e);
      },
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
    canvas.addEventListener('keydown', handlers.keydown);
    canvas.addEventListener('keyup', handlers.keyup);
    canvas.addEventListener('wheel', handlers.wheel, { passive: false });
    canvas.addEventListener('mouseout', handlers.mouseout);
  };

  display.unhook_events = function (this: SpiceDisplayConnType) {
    if (this.primary_surface === undefined || !this.surfaces) return;
    const canvas = this.surfaces[this.primary_surface]?.canvas as SurfaceCanvas | undefined;
    const handlers = canvas?.__aitHandlers;
    if (!canvas || !handlers) return;
    canvas.removeEventListener('mousemove', handlers.mousemove);
    canvas.removeEventListener('mousedown', handlers.mousedown);
    canvas.removeEventListener('contextmenu', handlers.contextmenu);
    canvas.removeEventListener('mouseup', handlers.mouseup);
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
    if (!this.surfaces) return;
    for (const idStr of Object.keys(this.surfaces)) {
      this.delete_surface(Number(idStr));
    }
    this.surfaces = undefined;
  };

  display.process_channel_message = function (
    this: SpiceDisplayConnType,
    msg: { type: number; data: ArrayBuffer }
  ): boolean {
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

      // Clean up any prior surface reusing the same id cleanly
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
      canvas.context = canvas.getContext('2d');

      m.surface.canvas = canvas;
      m.surface.draw_count = 0;
      this.surfaces[m.surface.surface_id] = m.surface as NonNullable<SpiceDisplayConnType['surfaces']>[number];

      if (m.surface.flags & Constants.SPICE_SURFACE_FLAGS_PRIMARY) {
        this.primary_surface = m.surface.surface_id;
        canvas.context?.save();
        const screenEl = document.getElementById(screenId);
        if (screenEl) {
          // Keep a single primary canvas mounted in the screen container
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
 * Creates a null-safe SpiceCursorConn that guards unmounted DOM nodes and honors view-only mode.
 */
function createPatchedCursorConn(connOpts: SpiceConnOptions): SpiceCursorConnType {
  const cursor = Object.create(SpiceCursorConn.prototype) as SpiceCursorConnType;
  const origProcess = SpiceCursorConn.prototype.process_channel_message;
  const origSetCursor = SpiceCursorConn.prototype.set_cursor;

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
      return true;
    }
    return origProcess.call(this, msg);
  };

  cursor.set_cursor = function (this: SpiceCursorConnType, cursorData: unknown) {
    const parent = this.parent as EmbeddedMainConnInternal | undefined;
    if (!parent?.screen_id || !document.getElementById(parent.screen_id)) {
      return;
    }
    if (parent.__aitOpts.isViewOnly()) {
      const screen = document.getElementById(parent.screen_id);
      if (screen) screen.style.cursor = 'default';
      return;
    }
    origSetCursor.call(this, cursorData);
  };

  SpiceCursorConn.apply(cursor, [connOpts]);
  return cursor;
}

/**
 * Self-contained embedded SPICE HTML5 Canvas session wrapper.
 * Fixes upstream `@spice-project/spice-html5` channel bugs (cursor/playback overwrite,
 * global `spice_surface_0` collisions, broken `sendCtrlAltDel`, passive focus-stealing,
 * and unguarded unmount callbacks) while streaming over AITerminal's local WS<->TCP bridge.
 */
export class EmbeddedSpiceSession {
  private conn: EmbeddedMainConnInternal | null = null;
  private readonly opts: EmbeddedSpiceOptions;
  private disposed = false;

  constructor(opts: EmbeddedSpiceOptions) {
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

    const origProcess = SpiceMainConn.prototype.process_channel_message;

    // Override channel list dispatch to fix upstream `this.cursor = new SpicePlaybackConn(...)`
    // overwrite, isolate Display/Cursor canvases per session, and skip unimplemented channels.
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
            this.inputs = new Inputs.SpiceInputsConn(childOpts);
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
