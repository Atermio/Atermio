import { getCurrentWebview } from '@tauri-apps/api/webview';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { reportNonFatalError } from './errorHandling';

export type DropZoneKind = 'file-manager-remote' | 'terminal-ai' | 'copilot-ai';

export interface ResolvedDropZone {
  zone: DropZoneKind;
  zoneId: string;
}

export interface NativeDropZoneHandlers {
  onHoverChange: (active: boolean) => void;
  onDropPaths: (paths: string[]) => void;
}

const DEFAULT_ZONE_PRIORITY: Record<DropZoneKind, number> = {
  'terminal-ai': 10,
  'file-manager-remote': 20,
  'copilot-ai': 25,
};

function isDropZoneKind(value: string | undefined): value is DropZoneKind {
  return value === 'file-manager-remote' || value === 'terminal-ai' || value === 'copilot-ai';
}

function makeZoneKey(zone: DropZoneKind, zoneId: string): string {
  return `${zone}:${zoneId}`;
}

/**
 * Converts Tauri v2 `DragDropEvent.position` (physical pixels relative to webview top-left)
 * into CSS logical viewport coordinates for DOM hit-testing.
 */
export function physicalToCssPoint(
  pos: { x: number; y: number },
  devicePixelRatioOverride?: number
): { x: number; y: number } {
  const rawDpr =
    devicePixelRatioOverride ??
    (typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1);
  const dpr = rawDpr > 0 ? rawDpr : 1;
  return {
    x: pos.x / dpr,
    y: pos.y / dpr,
  };
}

function isElementVisiblyActive(el: HTMLElement): boolean {
  if (el.dataset.dropActive === 'false') return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let cur: HTMLElement | null = el;
    while (cur && cur !== document.documentElement) {
      const style = window.getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
      cur = cur.parentElement;
    }
  }
  return true;
}

/**
 * Resolves the highest-priority visible `[data-drop-zone]` element containing the given
 * CSS viewport coordinate `(cssX, cssY)`. Returns `null` when dropping over chrome/sidebar
 * or inactive regions so unrelated panels never hijack drops.
 */
export function resolveDropZoneAtCssPoint(
  cssX: number,
  cssY: number,
  root: ParentNode = document
): ResolvedDropZone | null {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>('[data-drop-zone]'));
  let best: {
    zone: DropZoneKind;
    zoneId: string;
    priority: number;
    area: number;
    domOrder: number;
  } | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    const kind = el.dataset.dropZone;
    if (!isDropZoneKind(kind)) continue;
    if (!isElementVisiblyActive(el)) continue;

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (cssX < rect.left || cssX > rect.right || cssY < rect.top || cssY > rect.bottom) {
      continue;
    }

    const parsedPriority = Number(el.dataset.dropPriority);
    const priority = Number.isFinite(parsedPriority) ? parsedPriority : DEFAULT_ZONE_PRIORITY[kind];
    const area = rect.width * rect.height;
    const zoneId = el.dataset.dropZoneId || 'default';

    if (
      !best ||
      priority > best.priority ||
      (priority === best.priority && (area < best.area || (area === best.area && i > best.domOrder)))
    ) {
      best = { zone: kind, zoneId, priority, area, domOrder: i };
    }
  }

  return best ? { zone: best.zone, zoneId: best.zoneId } : null;
}

/**
 * Resolves the target drop zone from a Tauri v2 physical-pixel `DragDropEvent.position`.
 */
export function resolveDropZoneAtPhysicalPoint(
  pos: { x: number; y: number } | null | undefined,
  devicePixelRatioOverride?: number,
  root: ParentNode = document
): ResolvedDropZone | null {
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
    return null;
  }
  const css = physicalToCssPoint(pos, devicePixelRatioOverride);
  return resolveDropZoneAtCssPoint(css.x, css.y, root);
}

const subscribers = new Map<string, NativeDropZoneHandlers>();
let activeHoverKey: string | null = null;
let sharedUnlisten: UnlistenFn | null = null;
let listenerInitSeq = 0;

function setActiveHoverKey(nextKey: string | null): void {
  if (activeHoverKey === nextKey) return;
  if (activeHoverKey) {
    subscribers.get(activeHoverKey)?.onHoverChange(false);
  }
  activeHoverKey = nextKey;
  if (activeHoverKey) {
    subscribers.get(activeHoverKey)?.onHoverChange(true);
  }
}

function handleNativeDragDropPayload(payload: {
  type: 'enter' | 'over' | 'drop' | 'leave';
  position?: { x: number; y: number };
  paths?: string[];
}): void {
  if (payload.type === 'enter' || payload.type === 'over') {
    const hit = resolveDropZoneAtPhysicalPoint(payload.position);
    const key = hit ? makeZoneKey(hit.zone, hit.zoneId) : null;
    setActiveHoverKey(key && subscribers.has(key) ? key : null);
    return;
  }

  if (payload.type === 'leave') {
    setActiveHoverKey(null);
    return;
  }

  if (payload.type === 'drop') {
    const hit = resolveDropZoneAtPhysicalPoint(payload.position);
    const resolvedKey = hit ? makeZoneKey(hit.zone, hit.zoneId) : null;
    const targetKey =
      resolvedKey && subscribers.has(resolvedKey)
        ? resolvedKey
        : !payload.position && activeHoverKey && subscribers.has(activeHoverKey)
        ? activeHoverKey
        : null;

    setActiveHoverKey(null);

    const paths = Array.isArray(payload.paths) ? payload.paths.filter(Boolean) : [];
    if (targetKey && paths.length > 0) {
      subscribers.get(targetKey)?.onDropPaths(paths);
    }
  }
}

function ensureSharedNativeListener(): void {
  if (sharedUnlisten || listenerInitSeq > 0) return;
  const seq = ++listenerInitSeq;
  try {
    const webview = getCurrentWebview();
    webview
      .onDragDropEvent((event) => {
        if (listenerInitSeq !== seq) return;
        handleNativeDragDropPayload(event.payload);
      })
      .then((unlisten) => {
        if (listenerInitSeq !== seq || subscribers.size === 0) {
          unlisten();
          return;
        }
        sharedUnlisten = unlisten;
      })
      .catch((err) => {
        if (listenerInitSeq === seq) {
          listenerInitSeq = 0;
        }
        reportNonFatalError('dragDropZones', err);
      });
  } catch (err) {
    if (listenerInitSeq === seq) {
      listenerInitSeq = 0;
    }
    reportNonFatalError('dragDropZones', err);
  }
}

function teardownSharedNativeListenerIfIdle(): void {
  if (subscribers.size > 0) return;
  setActiveHoverKey(null);
  listenerInitSeq++;
  if (sharedUnlisten) {
    const fn = sharedUnlisten;
    sharedUnlisten = null;
    try {
      fn();
    } catch (err) {
      reportNonFatalError('dragDropZones', err);
    }
  }
  listenerInitSeq = 0;
}

/**
 * Registers a UI drop zone with the shared single Tauri v2 `onDragDropEvent` coordinator.
 * Only the single visible drop zone physically under the pointer receives hover highlights
 * and dropped OS file paths.
 */
export function subscribeNativeDropZone(
  zone: DropZoneKind,
  zoneId: string,
  handlers: NativeDropZoneHandlers
): () => void {
  const key = makeZoneKey(zone, zoneId);
  subscribers.set(key, handlers);
  ensureSharedNativeListener();

  return () => {
    if (activeHoverKey === key) {
      activeHoverKey = null;
    }
    if (subscribers.get(key) === handlers) {
      subscribers.delete(key);
    }
    teardownSharedNativeListenerIfIdle();
  };
}
