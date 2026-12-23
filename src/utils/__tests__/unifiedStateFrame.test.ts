import { describe, expect, it } from 'vitest';
import { resolveAtomicCanvasFrame, type UnifiedAltScreenState } from '../unifiedStateFrame';
import type { UnifiedAtomicStateFrame } from '../unifiedPty';

function makeFrame(partial: Partial<UnifiedAtomicStateFrame>): UnifiedAtomicStateFrame {
  return {
    session_id: 'sess-1',
    seq: 1,
    state: null,
    canvas_transitions: [],
    repl: null,
    ...partial,
  };
}

describe('resolveAtomicCanvasFrame', () => {
  it('opens canvas with initial_data and matching state epoch in a single openId increment (zero double-mount)', () => {
    const initial: UnifiedAltScreenState = { active: false, openId: 0 };
    const frame = makeFrame({
      seq: 10,
      canvas_transitions: [
        {
          session_id: 'sess-1',
          active: true,
          mode: 'alt_screen',
          allow_hook_inject: false,
          is_fullscreen_tui: false,
          canvas_epoch: 5,
          initial_data: '\x1b[?1049hTMUX_HEADER',
        },
      ],
      state: {
        session_id: 'sess-1',
        phase: 'alt_screen',
        stack: [],
        active_depth: 0,
        session_chain: 'root@ks',
        is_fullscreen_tui: false,
        canvas_epoch: 5,
      },
    });

    const res = resolveAtomicCanvasFrame(initial, 0, frame);
    expect(res.changed).toBe(true);
    expect(res.nextCanvasEpoch).toBe(5);
    expect(res.nextCanvas.active).toBe(true);
    expect(res.nextCanvas.mode).toBe('alt_screen');
    expect(res.nextCanvas.initialData).toBe('\x1b[?1049hTMUX_HEADER');
    expect(res.nextCanvas.openId).toBe(1);
    expect(res.clearWaitingForInput).toBe(true);
  });

  it('closes canvas cleanly on tmux/screen detach and rejects stale earlier-epoch open frames', () => {
    const activeCanvas: UnifiedAltScreenState = {
      active: true,
      mode: 'alt_screen',
      openId: 3,
      initialData: 'prev',
    };
    const detachFrame = makeFrame({
      seq: 11,
      canvas_transitions: [
        {
          session_id: 'sess-1',
          active: false,
          mode: 'alt_screen',
          canvas_epoch: 6,
        },
      ],
      state: {
        session_id: 'sess-1',
        phase: 'idle',
        stack: [],
        active_depth: 0,
        session_chain: 'root@ks',
        canvas_epoch: 6,
      },
    });

    const closed = resolveAtomicCanvasFrame(activeCanvas, 5, detachFrame);
    expect(closed.changed).toBe(true);
    expect(closed.nextCanvas.active).toBe(false);
    expect(closed.nextCanvas.openId).toBe(3);
    expect(closed.nextCanvasEpoch).toBe(6);
    expect(closed.shouldFocusInput).toBe(true);
    expect(closed.clearEnablingBlocks).toBe(true);

    // Late stale transition from epoch 5 must be completely ignored
    const staleFrame = makeFrame({
      seq: 12,
      canvas_transitions: [
        {
          session_id: 'sess-1',
          active: true,
          mode: 'alt_screen',
          canvas_epoch: 5,
          initial_data: 'stale',
        },
      ],
      state: {
        session_id: 'sess-1',
        phase: 'alt_screen',
        stack: [],
        active_depth: 0,
        session_chain: 'root@ks',
        canvas_epoch: 5,
      },
    });
    const afterStale = resolveAtomicCanvasFrame(closed.nextCanvas, closed.nextCanvasEpoch, staleFrame);
    expect(afterStale.changed).toBe(false);
    expect(afterStale.nextCanvas.active).toBe(false);
    expect(afterStale.nextCanvasEpoch).toBe(6);
  });

  it('closes canvas authoritatively on manual leave_native_canvas even while command phase remains running', () => {
    const activeNative: UnifiedAltScreenState = {
      active: true,
      mode: 'native',
      isFullscreenTui: false,
      openId: 2,
    };
    const leaveFrame = makeFrame({
      seq: 13,
      canvas_transitions: [
        {
          session_id: 'sess-1',
          active: false,
          mode: 'native',
          canvas_epoch: 9,
        },
      ],
      state: {
        session_id: 'sess-1',
        phase: 'running',
        stack: [],
        active_depth: 0,
        session_chain: 'root@ks',
        canvas_epoch: 9,
      },
    });

    const res = resolveAtomicCanvasFrame(activeNative, 8, leaveFrame);
    expect(res.changed).toBe(true);
    expect(res.nextCanvas.active).toBe(false);
    expect(res.nextCanvasEpoch).toBe(9);
    expect(res.shouldFocusInput).toBe(true);
  });

  it('self-heals canvas visibility from state snapshot when state canvas_epoch strictly advances', () => {
    const idle: UnifiedAltScreenState = { active: false, openId: 1 };
    const healFrame = makeFrame({
      seq: 14,
      canvas_transitions: [],
      state: {
        session_id: 'sess-1',
        phase: 'native_canvas',
        stack: [],
        active_depth: 0,
        session_chain: 'root@ks',
        is_fullscreen_tui: true,
        canvas_epoch: 12,
      },
    });

    const res = resolveAtomicCanvasFrame(idle, 10, healFrame);
    expect(res.changed).toBe(true);
    expect(res.nextCanvas.active).toBe(true);
    expect(res.nextCanvas.mode).toBe('native');
    expect(res.nextCanvas.isFullscreenTui).toBe(true);
    expect(res.nextCanvas.openId).toBe(2);
    expect(res.nextCanvasEpoch).toBe(12);
  });
});
