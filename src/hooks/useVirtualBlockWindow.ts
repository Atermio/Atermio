import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StreamBlock } from '../types';

/** Below this count, rendering directly avoids spacer overhead while staying < 1ms per frame. */
export const VIRTUALIZE_BLOCK_THRESHOLD = 60;
/** Extra vertical buffer above and below the scroll viewport (px) to avoid blank flashes during fast wheel scroll. */
export const VIRTUALIZE_OVERSCAN_PX = 600;
/** Always keep the newest N blocks mounted so active streaming output and auto-scroll stay anchored. */
export const PINNED_TAIL_BLOCKS = 4;

export interface VirtualRangeResult {
  virtualized: boolean;
  renderStart: number;
  renderEnd: number; // exclusive
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
}

export function estimateBlockHeight(
  block: StreamBlock | undefined,
  isCollapsed: boolean
): number {
  if (!block) return 40;
  if (block.type === 'user_prompt') {
    const lines = (block.data?.promptText || '').split('\n').length;
    return Math.max(24, lines * 18 + 8);
  }
  if (block.type === 'ai_approval' || block.type === 'ai_review') {
    return 180;
  }
  if (block.type === 'command_output') {
    if (block.data?.bannerInfo) return 110;
    if (isCollapsed) return 38;
    const out = block.data?.output || '';
    if (!out) return 32;
    const lineCount = Math.min(40, out.split('\n').length);
    return Math.max(40, lineCount * 18 + 28);
  }
  return 64;
}

/**
 * Pure prefix-sum + binary-search range calculator for dynamic-height virtual scrolling.
 * Guarantees O(log N) viewport slicing and pins the trailing `pinnedTail` blocks.
 */
export function computeVirtualRange(params: {
  count: number;
  getHeight: (index: number) => number;
  scrollTop: number;
  viewportHeight: number;
  overscanPx?: number;
  threshold?: number;
  pinnedTail?: number;
}): VirtualRangeResult {
  const {
    count,
    getHeight,
    scrollTop,
    viewportHeight,
    overscanPx = VIRTUALIZE_OVERSCAN_PX,
    threshold = VIRTUALIZE_BLOCK_THRESHOLD,
    pinnedTail = PINNED_TAIL_BLOCKS,
  } = params;

  if (count <= threshold || viewportHeight <= 0) {
    return {
      virtualized: false,
      renderStart: 0,
      renderEnd: count,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 0,
    };
  }

  // Prefix sums: offsets[i] = top y of item i; offsets[count] = totalHeight
  const offsets = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) {
    offsets[i + 1] = offsets[i] + Math.max(1, getHeight(i));
  }
  const totalHeightPx = offsets[count];
  const minY = Math.max(0, scrollTop - overscanPx);
  const maxY = Math.min(totalHeightPx, scrollTop + viewportHeight + overscanPx);

  // Binary search first index whose bottom (offsets[i + 1]) > minY
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= minY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const start = lo;

  // Binary search first index whose top (offsets[i]) >= maxY
  lo = start;
  hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] < maxY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  let end = Math.min(count, Math.max(start + 1, lo));

  // If viewport is near the bottom (within pinned tail), include tail seamlessly
  const tailStart = Math.max(0, count - pinnedTail);
  if (end >= tailStart) {
    end = count;
  }

  const topSpacerPx = Math.round(offsets[start]);
  const bottomSpacerPx = Math.max(0, Math.round(totalHeightPx - offsets[end]));

  return {
    virtualized: true,
    renderStart: start,
    renderEnd: end,
    topSpacerPx,
    bottomSpacerPx,
    totalHeightPx: Math.round(totalHeightPx),
  };
}

/**
 * Dynamic-height viewport virtualizer for long terminal block lists.
 * Activates automatically once visible blocks exceed `VIRTUALIZE_BLOCK_THRESHOLD`,
 * measuring real rendered block heights and updating on passive rAF-throttled scroll events.
 */
export function useVirtualBlockWindow(
  blocks: StreamBlock[],
  scrollContainerRef: React.RefObject<HTMLDivElement | null>,
  collapsedOutputBlocks: Record<string, boolean>
) {
  const heightCacheRef = useRef<Map<string, number>>(new Map());
  const refCallbacksRef = useRef<Map<string, (node: HTMLDivElement | null) => void>>(new Map());
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0 });
  const [measureVersion, setMeasureVersion] = useState(0);

  const shouldVirtualize = blocks.length > VIRTUALIZE_BLOCK_THRESHOLD;

  useEffect(() => {
    if (!shouldVirtualize) return;
    const el = scrollContainerRef.current;
    if (!el) return;

    let rafId: number | null = null;
    const syncViewport = () => {
      rafId = null;
      const nextTop = el.scrollTop;
      const nextHeight = el.clientHeight;
      setViewport((prev) =>
        Math.abs(prev.scrollTop - nextTop) < 24 && Math.abs(prev.height - nextHeight) < 8
          ? prev
          : { scrollTop: nextTop, height: nextHeight }
      );
    };

    const scheduleSync = () => {
      if (rafId === null) {
        rafId = requestAnimationFrame(syncViewport);
      }
    };

    syncViewport();
    el.addEventListener('scroll', scheduleSync, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(el);
    }

    return () => {
      el.removeEventListener('scroll', scheduleSync);
      ro?.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [shouldVirtualize, scrollContainerRef]);

  // Prune stale height entries and cached ref callbacks when blocks are cleared
  useEffect(() => {
    if (blocks.length === 0) {
      if (heightCacheRef.current.size > 0) heightCacheRef.current.clear();
      if (refCallbacksRef.current.size > 0) refCallbacksRef.current.clear();
    }
  }, [blocks.length]);

  const measureBlockRef = useCallback((blockId: string, node: HTMLDivElement | null) => {
    if (!node) return;
    const rect = node.getBoundingClientRect();
    if (rect.height <= 0) return;
    const rounded = Math.round(rect.height);
    const prev = heightCacheRef.current.get(blockId);
    if (prev === undefined || Math.abs(prev - rounded) >= 6) {
      heightCacheRef.current.set(blockId, rounded);
      setMeasureVersion((v) => v + 1);
    }
  }, []);

  const getBlockRef = useCallback(
    (blockId: string) => {
      let cb = refCallbacksRef.current.get(blockId);
      if (!cb) {
        cb = (node: HTMLDivElement | null) => measureBlockRef(blockId, node);
        refCallbacksRef.current.set(blockId, cb);
      }
      return cb;
    },
    [measureBlockRef]
  );

  const range = useMemo<VirtualRangeResult>(() => {
    void measureVersion;
    return computeVirtualRange({
      count: blocks.length,
      getHeight: (idx) => {
        const b = blocks[idx];
        if (!b) return 40;
        const cached = heightCacheRef.current.get(b.id);
        if (cached !== undefined) return cached;
        return estimateBlockHeight(b, Boolean(collapsedOutputBlocks[b.id]));
      },
      scrollTop: viewport.scrollTop,
      viewportHeight: viewport.height,
    });
  }, [blocks, collapsedOutputBlocks, viewport.scrollTop, viewport.height, measureVersion]);

  return {
    range,
    measureBlockRef,
    getBlockRef,
  };
}
