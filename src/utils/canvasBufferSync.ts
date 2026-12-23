import { UnifiedAltDataChunk } from './unifiedPty';

interface QueuedCanvasChunk {
  data: string;
  /** Real backend sequence number, or `null` for legacy unsequenced string payloads */
  seq: number | null;
}

/**
 * Pure, deterministic stream-hydration state machine for `UnifiedAltScreenCanvas`.
 *
 * Guarantees:
 * - Unsequenced legacy string chunks arriving before hydration preserve FIFO order and are NEVER
 *   collapsed onto `seq = 1` (preventing silent drops of chunks 2..N).
 * - Sequenced chunks strictly older than or equal to the hydrated backend snapshot `seq` are
 *   deduplicated so switching Smart Blocks <-> Raw Terminal never replays duplicate banners/history.
 * - If hydration fails or returns an empty snapshot while `initialData` already contains the first
 *   frame, queued chunks whose exact payload equals `initialData` are not written twice.
 */
export class CanvasBufferSync {
  private hydrated = false;
  private lastAppliedSeq = 0;
  private queued: QueuedCanvasChunk[] = [];

  public isHydrated(): boolean {
    return this.hydrated;
  }

  public getLastAppliedSeq(): number {
    return this.lastAppliedSeq;
  }

  /**
   * Accepts a live PTY canvas event payload. Returns the chunk string to write immediately if
   * hydration has completed and the chunk is newer than `lastAppliedSeq`, or `null` if buffered
   * or deduplicated.
   */
  public pushLive(payload: UnifiedAltDataChunk | string | null | undefined): string | null {
    if (!payload) return null;
    const item: QueuedCanvasChunk =
      typeof payload === 'string'
        ? { data: payload, seq: null }
        : {
            data: payload.data || '',
            seq: typeof payload.seq === 'number' ? payload.seq : null,
          };
    if (!item.data) return null;

    if (!this.hydrated) {
      this.queued.push(item);
      return null;
    }

    if (item.seq === null) {
      return item.data;
    }
    if (item.seq > this.lastAppliedSeq) {
      this.lastAppliedSeq = item.seq;
      return item.data;
    }
    return null;
  }

  /**
   * Completes hydration using the backend rolling buffer snapshot (or `initialData` fallback) and
   * returns the initial seed plus strictly newer queued chunks to replay in order.
   */
  public hydrate(
    snap: UnifiedAltDataChunk | null | undefined,
    initialData?: string
  ): { seed: string; replayChunks: string[] } {
    if (this.hydrated) {
      return { seed: '', replayChunks: [] };
    }
    const hasSnapData = Boolean(snap && snap.data);
    const seed = hasSnapData ? snap!.data : initialData || '';
    this.lastAppliedSeq = typeof snap?.seq === 'number' ? snap.seq : 0;
    this.hydrated = true;

    const replayChunks: string[] = [];
    for (const c of this.queued) {
      if (c.seq === null) {
        // Guard against duplicating an identical opening frame when falling back to `initialData`
        if (!hasSnapData && seed && replayChunks.length === 0 && c.data === seed) {
          continue;
        }
        replayChunks.push(c.data);
      } else if (c.seq > this.lastAppliedSeq) {
        if (!hasSnapData && seed && replayChunks.length === 0 && c.data === seed) {
          this.lastAppliedSeq = c.seq;
          continue;
        }
        this.lastAppliedSeq = c.seq;
        replayChunks.push(c.data);
      }
    }
    this.queued = [];
    return { seed, replayChunks };
  }

  /**
   * Re-synchronizes an already-hydrated canvas directly to an authoritative backend viewport
   * snapshot (e.g. `VtGrid::render_viewport_ansi()` after a full-screen TUI resize or scroll spill).
   * Advances `lastAppliedSeq` so older or already-incorporated chunks are never replayed twice.
   */
  public resyncToSnapshot(snap: UnifiedAltDataChunk | null | undefined): string | null {
    if (!snap || !snap.data) return null;
    if (typeof snap.seq === 'number' && snap.seq > this.lastAppliedSeq) {
      this.lastAppliedSeq = snap.seq;
    }
    this.hydrated = true;
    return snap.data;
  }
}

/**
 * Guards `@xterm/addon-fit` against running while a tab/pane is hidden (`display: none`, 0x0) or
 * mid-transition, which would otherwise shrink `xterm.js` to ~12 columns and wrap full-screen TUIs
 * like `top` into unreadable vertical strips when switching tabs.
 */
export function canSafelyFitTerminal(
  widthPx: number,
  heightPx: number,
  proposed?: { cols: number; rows: number } | null
): boolean {
  if (!Number.isFinite(widthPx) || !Number.isFinite(heightPx)) return false;
  if (widthPx < 80 || heightPx < 60) return false;
  if (proposed) {
    if (!Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return false;
    if (proposed.cols < 20 || proposed.rows < 5) return false;
  }
  return true;
}

// Match ONLY genuine full-screen clear sequences (`CSI 2J` / `CSI H CSI J`), NEVER bare `CSI H`
// or `CSI 1;1H`: `procps-ng top` emits bare `CSI H` on 3-second delta refreshes that omit static
// unchanged rows (such as the inverted `PID USER ...` column header), so wiping the viewport on
// bare `CSI H` would erase the header row.
const FULLSCREEN_REDRAW_MARKERS = [
  '\x1b[H\x1b[2J',
  '\x1b[1;1H\x1b[2J',
  '\x1b[2J\x1b[H',
  '\x1b[2J\x1b[1;1H',
  '\x1b[H\x1b[J',
  '\x1b[1;1H\x1b[J',
  '\x1b[H\x1b[0J',
  '\x1b[1;1H\x1b[0J',
  '\x1b[2J',
];

/**
 * Locates the byte index of the earliest full-screen home/clear redraw escape sequence inside
 * `chunk` (e.g. `procps-ng top` / `watch` frame refreshes). Returns `-1` when the chunk does
 * not start/contain a full-screen cursor-home redraw.
 */
export function findFullscreenRedrawStart(chunk: string): number {
  if (!chunk) return -1;
  let best = -1;
  for (const marker of FULLSCREEN_REDRAW_MARKERS) {
    const idx = chunk.indexOf(marker);
    if (idx !== -1 && (best === -1 || idx < best)) {
      best = idx;
    }
  }
  return best;
}

export interface FullscreenReanchorParams {
  isFullscreenTui: boolean;
  historyBaseY: number | null;
  currentBaseY: number;
  currentViewportY: number;
  forceReanchor?: boolean;
  chunk: string;
}

/**
 * Pure decision helper for primary-buffer full-screen TUIs (`top`, `watch`) running in scrollable
 * `native` canvas mode (`scrollback: 5000` + prior block history):
 *
 * - Keeps prior block-stream scrollback history 100% accessible on mouse-wheel scroll up.
 * - If an oversized initial frame (before mount-time resize finishes) or a window shrink ever
 *   pushes live TUI rows into scrollback (`currentBaseY > historyBaseY`), detects the spill and
 *   requests a clean history re-anchor on the very next full-screen redraw while the user is at
 *   the bottom — purging leaked partial frames so stacked duplicate `top` headers never occur.
 * - Never interrupts the user while scrolled up reading prior history (`currentViewportY < currentBaseY - 2`).
 */
export function shouldReanchorFullscreenHistory(params: FullscreenReanchorParams): {
  shouldReanchor: boolean;
  redrawSlice: string;
} {
  const {
    isFullscreenTui,
    historyBaseY,
    currentBaseY,
    currentViewportY,
    forceReanchor = false,
    chunk,
  } = params;
  if (!isFullscreenTui || !chunk) {
    return { shouldReanchor: false, redrawSlice: chunk };
  }
  const hasOverflow =
    forceReanchor || (historyBaseY !== null && currentBaseY > historyBaseY);
  if (!hasOverflow) {
    return { shouldReanchor: false, redrawSlice: chunk };
  }
  const atBottom = currentViewportY >= Math.max(0, currentBaseY - 2);
  if (!atBottom) {
    return { shouldReanchor: false, redrawSlice: chunk };
  }
  const redrawIdx = findFullscreenRedrawStart(chunk);
  if (redrawIdx === -1) {
    return { shouldReanchor: false, redrawSlice: chunk };
  }
  return {
    shouldReanchor: true,
    redrawSlice: chunk.slice(redrawIdx),
  };
}
