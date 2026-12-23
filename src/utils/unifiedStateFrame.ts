import type {
  UnifiedAltScreenEvent,
  UnifiedAtomicStateFrame,
  UnifiedSessionStateEvent,
} from './unifiedPty';

export interface UnifiedAltScreenState {
  active: boolean;
  mode?: 'alt_screen' | 'native';
  allowHookInject?: boolean;
  isFullscreenTui?: boolean;
  initialData?: string;
  openId?: number;
}

export interface AtomicCanvasResolution {
  nextCanvas: UnifiedAltScreenState;
  changed: boolean;
  nextCanvasEpoch: number;
  clearWaitingForInput: boolean;
  clearEnablingBlocks: boolean;
  shouldFocusInput: boolean;
}

function applyCanvasTransition(
  prev: UnifiedAltScreenState,
  lastCanvasEpoch: number,
  payload: UnifiedAltScreenEvent
): AtomicCanvasResolution {
  const evEpoch = typeof payload.canvas_epoch === 'number' ? payload.canvas_epoch : 0;
  if (evEpoch > 0 && evEpoch < lastCanvasEpoch) {
    return {
      nextCanvas: prev,
      changed: false,
      nextCanvasEpoch: lastCanvasEpoch,
      clearWaitingForInput: false,
      clearEnablingBlocks: false,
      shouldFocusInput: false,
    };
  }
  const nextCanvasEpoch = Math.max(lastCanvasEpoch, evEpoch);
  if (payload.active) {
    const nextMode: 'alt_screen' | 'native' = payload.mode || 'alt_screen';
    const nextAllowHook = Boolean(payload.allow_hook_inject);
    const nextFullscreenTui = Boolean(payload.is_fullscreen_tui);
    const nextInitialData = payload.initial_data || undefined;
    const isRedundantOpen =
      prev.active &&
      prev.mode === nextMode &&
      Boolean(prev.allowHookInject) === nextAllowHook &&
      Boolean(prev.isFullscreenTui) === nextFullscreenTui &&
      !nextInitialData;
    if (isRedundantOpen) {
      return {
        nextCanvas: prev,
        changed: false,
        nextCanvasEpoch,
        clearWaitingForInput: true,
        clearEnablingBlocks: false,
        shouldFocusInput: false,
      };
    }
    return {
      nextCanvas: {
        active: true,
        mode: nextMode,
        allowHookInject: nextAllowHook,
        isFullscreenTui: nextFullscreenTui,
        initialData: nextInitialData,
        openId: (prev.openId || 0) + 1,
      },
      changed: true,
      nextCanvasEpoch,
      clearWaitingForInput: true,
      clearEnablingBlocks: false,
      shouldFocusInput: false,
    };
  }
  return {
    nextCanvas: { active: false, openId: prev.openId || 0 },
    changed: prev.active,
    nextCanvasEpoch,
    clearWaitingForInput: false,
    clearEnablingBlocks: true,
    shouldFocusInput: true,
  };
}

function reconcileStateCanvas(
  prev: UnifiedAltScreenState,
  lastCanvasEpoch: number,
  st: UnifiedSessionStateEvent
): AtomicCanvasResolution {
  const stEpoch = typeof st.canvas_epoch === 'number' ? st.canvas_epoch : 0;
  // Strictly ignore state snapshots whose canvas_epoch was already handled by an explicit transition
  // (or an earlier newer epoch), eliminating duplicate `openId` increments and xterm remount flicker.
  const isNewerStateEpoch = stEpoch === 0 || stEpoch > lastCanvasEpoch;
  if (!isNewerStateEpoch) {
    return {
      nextCanvas: prev,
      changed: false,
      nextCanvasEpoch: lastCanvasEpoch,
      clearWaitingForInput: false,
      clearEnablingBlocks: false,
      shouldFocusInput: false,
    };
  }
  if (st.phase === 'native_canvas' || st.phase === 'alt_screen') {
    const nextCanvasEpoch = Math.max(lastCanvasEpoch, stEpoch);
    const expectedMode: 'native' | 'alt_screen' =
      st.phase === 'native_canvas' ? 'native' : 'alt_screen';
    const expectedFullscreen = Boolean(st.is_fullscreen_tui);
    if (prev.active) {
      const same =
        prev.mode === expectedMode && Boolean(prev.isFullscreenTui) === expectedFullscreen;
      return {
        nextCanvas: same
          ? prev
          : { ...prev, mode: expectedMode, isFullscreenTui: expectedFullscreen },
        changed: !same,
        nextCanvasEpoch,
        clearWaitingForInput: false,
        clearEnablingBlocks: false,
        shouldFocusInput: false,
      };
    }
    return {
      nextCanvas: {
        active: true,
        mode: expectedMode,
        allowHookInject: false,
        isFullscreenTui: expectedFullscreen,
        openId: (prev.openId || 0) + 1,
      },
      changed: true,
      nextCanvasEpoch,
      clearWaitingForInput: false,
      clearEnablingBlocks: false,
      shouldFocusInput: false,
    };
  }
  if (st.phase === 'idle' && prev.active) {
    const nextCanvasEpoch = Math.max(lastCanvasEpoch, stEpoch);
    return {
      nextCanvas: { active: false, openId: prev.openId || 0 },
      changed: true,
      nextCanvasEpoch,
      clearWaitingForInput: false,
      clearEnablingBlocks: false,
      shouldFocusInput: true,
    };
  }
  return {
    nextCanvas: prev,
    changed: false,
    nextCanvasEpoch: lastCanvasEpoch,
    clearWaitingForInput: false,
    clearEnablingBlocks: false,
    shouldFocusInput: false,
  };
}

/**
 * Resolves all ordered `canvas_transitions` and the optional `state` snapshot inside one atomic
 * `UnifiedAtomicStateFrame`, guaranteeing at most one canvas mount per transition epoch.
 */
export function resolveAtomicCanvasFrame(
  prev: UnifiedAltScreenState,
  lastCanvasEpoch: number,
  frame: Pick<UnifiedAtomicStateFrame, 'canvas_transitions' | 'state'>
): AtomicCanvasResolution {
  let current = prev;
  let epoch = lastCanvasEpoch;
  let changed = false;
  let clearWaitingForInput = false;
  let clearEnablingBlocks = false;
  let shouldFocusInput = false;

  const transitions = frame.canvas_transitions || [];
  for (const tr of transitions) {
    const step = applyCanvasTransition(current, epoch, tr);
    current = step.nextCanvas;
    epoch = step.nextCanvasEpoch;
    changed = changed || step.changed;
    clearWaitingForInput = clearWaitingForInput || step.clearWaitingForInput;
    clearEnablingBlocks = clearEnablingBlocks || step.clearEnablingBlocks;
    shouldFocusInput = shouldFocusInput || step.shouldFocusInput;
  }

  if (frame.state) {
    const step = reconcileStateCanvas(current, epoch, frame.state);
    current = step.nextCanvas;
    epoch = step.nextCanvasEpoch;
    changed = changed || step.changed;
    clearWaitingForInput = clearWaitingForInput || step.clearWaitingForInput;
    clearEnablingBlocks = clearEnablingBlocks || step.clearEnablingBlocks;
    shouldFocusInput = shouldFocusInput || step.shouldFocusInput;
  }

  return {
    nextCanvas: current,
    changed,
    nextCanvasEpoch: epoch,
    clearWaitingForInput,
    clearEnablingBlocks,
    shouldFocusInput,
  };
}
