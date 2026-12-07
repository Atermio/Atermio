import React, { useRef, useCallback, useEffect } from 'react';

export interface ScrollTransitionState {
  userScrolledUp: boolean;
  lastScrollTop: number;
  programmaticScrollUntil: number;
  expectedProgrammaticScrollTop: number | null;
  lastUserScrollUpAt: number;
}

export interface ScrollEventMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  now: number;
}

/**
 * Pure scroll-lock state transition evaluated on every scroll event.
 * Detects upward scrollbar thumb drag / PageUp immediately even during high-frequency
 * streaming (`now < programmaticScrollUntil`) whenever `scrollTop` drops strictly below
 * our programmatic target, while ignoring browser downward `scrollTop` clamping caused
 * by streaming content shrinkage (where `distanceFromBottom` remains at the bottom).
 */
export function evaluateScrollTransition(
  prev: ScrollTransitionState,
  metrics: ScrollEventMetrics
): ScrollTransitionState {
  const { scrollTop: curTop, scrollHeight, clientHeight, now } = metrics;
  const distanceFromBottom = scrollHeight - (curTop + clientHeight);

  if (now < prev.programmaticScrollUntil) {
    const expectedTop = prev.expectedProgrammaticScrollTop;
    if (
      expectedTop !== null &&
      curTop < Math.min(prev.lastScrollTop, expectedTop) - 4 &&
      distanceFromBottom > 12
    ) {
      return {
        ...prev,
        userScrolledUp: true,
        lastUserScrollUpAt: now,
        expectedProgrammaticScrollTop: null,
        lastScrollTop: curTop,
      };
    }
    return {
      ...prev,
      lastScrollTop: curTop,
    };
  }

  let nextScrolledUp = prev.userScrolledUp;
  let nextLastUserScrollUpAt = prev.lastUserScrollUpAt;
  // Browser clamping `scrollTop` down when `scrollHeight` shrinks (e.g. apt progress bar redraw,
  // wrapped-line removal, or tail truncation) still leaves `distanceFromBottom <= 8`. Only lock
  // `userScrolledUp` when the viewport actually leaves the bottom.
  if (curTop < prev.lastScrollTop - 1 && distanceFromBottom > 8) {
    nextScrolledUp = true;
    nextLastUserScrollUpAt = now;
  } else if (distanceFromBottom <= 8 && now - prev.lastUserScrollUpAt > 250) {
    nextScrolledUp = false;
  }

  return {
    ...prev,
    userScrolledUp: nextScrolledUp,
    lastUserScrollUpAt: nextLastUserScrollUpAt,
    expectedProgrammaticScrollTop: null,
    lastScrollTop: curTop,
  };
}

/**
 * Encapsulates auto-scroll & user scroll-lock behavior for the Block Stream container.
 * Keeps wheel scrolling, scrollbar thumb dragging, PageUp, and text selection smooth even
 * under continuous high-frequency `\r` progress bar or log streaming, and tracks both
 * viewport and content resizes synchronously before paint so the inline input bar stays visible.
 */
export function useStreamAutoScroll(
  scrollContainerRef: React.RefObject<HTMLDivElement | null>,
  scrollContentRef?: React.RefObject<HTMLDivElement | null>
) {
  const userScrolledUpRef = useRef<boolean>(false);
  const lastScrollTopRef = useRef<number>(0);
  const programmaticScrollUntilRef = useRef<number>(0);
  const expectedProgrammaticScrollTopRef = useRef<number | null>(null);
  const lastUserScrollUpAtRef = useRef<number>(0);
  const pendingRafRef = useRef<number | null>(null);
  const pendingForceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelPendingScrollTimers = useCallback(() => {
    if (pendingRafRef.current !== null) {
      cancelAnimationFrame(pendingRafRef.current);
      pendingRafRef.current = null;
    }
    if (pendingForceTimerRef.current !== null) {
      clearTimeout(pendingForceTimerRef.current);
      pendingForceTimerRef.current = null;
    }
  }, []);

  const snapToBottomNow = useCallback(
    (force: boolean = false) => {
      const el = scrollContainerRef.current;
      if (!el || (!force && userScrolledUpRef.current)) return;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (force || maxTop - el.scrollTop > 0.01) {
        el.scrollTop = el.scrollHeight;
      }
      const appliedTop = el.scrollTop;
      expectedProgrammaticScrollTopRef.current = appliedTop;
      programmaticScrollUntilRef.current = performance.now() + 80;
      lastScrollTopRef.current = appliedTop;
    },
    [scrollContainerRef]
  );

  const scrollToBottom = useCallback(
    (force: boolean = false) => {
      if (!force) {
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0) {
          return;
        }
        if (userScrolledUpRef.current) {
          return;
        }
      } else {
        userScrolledUpRef.current = false;
      }

      snapToBottomNow(force);

      if (force) {
        cancelPendingScrollTimers();
        pendingRafRef.current = requestAnimationFrame(() => {
          pendingRafRef.current = null;
          snapToBottomNow(true);
        });
        pendingForceTimerRef.current = setTimeout(() => {
          pendingForceTimerRef.current = null;
          snapToBottomNow(true);
        }, 35);
      }
    },
    [snapToBottomNow, cancelPendingScrollTimers]
  );

  // Keep viewport pinned to bottom before paint whenever container height or content height changes
  // (e.g. RunningCommandBadge mounting, RemoteStatusBar appearing, window/split resize, line wrap).
  useEffect(() => {
    const containerEl = scrollContainerRef.current;
    const contentEl = scrollContentRef?.current;
    if ((!containerEl && !contentEl) || typeof ResizeObserver === 'undefined') {
      return cancelPendingScrollTimers;
    }
    const ro = new ResizeObserver(() => {
      if (userScrolledUpRef.current) return;
      const sel = window.getSelection();
      if (sel && sel.toString().length > 0) return;
      snapToBottomNow(false);
    });
    if (containerEl) ro.observe(containerEl);
    if (contentEl) ro.observe(contentEl);
    return () => {
      ro.disconnect();
      cancelPendingScrollTimers();
    };
  }, [scrollContainerRef, scrollContentRef, snapToBottomNow, cancelPendingScrollTimers]);

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0) {
        cancelPendingScrollTimers();
        userScrolledUpRef.current = true;
        lastUserScrollUpAtRef.current = performance.now();
      } else if (e.deltaY > 0) {
        const el = scrollContainerRef.current;
        if (el) {
          const distanceFromBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
          if (distanceFromBottom <= 8) {
            userScrolledUpRef.current = false;
          }
        }
      }
    },
    [scrollContainerRef, cancelPendingScrollTimers]
  );

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const next = evaluateScrollTransition(
      {
        userScrolledUp: userScrolledUpRef.current,
        lastScrollTop: lastScrollTopRef.current,
        programmaticScrollUntil: programmaticScrollUntilRef.current,
        expectedProgrammaticScrollTop: expectedProgrammaticScrollTopRef.current,
        lastUserScrollUpAt: lastUserScrollUpAtRef.current,
      },
      {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        now: performance.now(),
      }
    );
    if (next.userScrolledUp && !userScrolledUpRef.current) {
      cancelPendingScrollTimers();
    }
    userScrolledUpRef.current = next.userScrolledUp;
    lastScrollTopRef.current = next.lastScrollTop;
    programmaticScrollUntilRef.current = next.programmaticScrollUntil;
    expectedProgrammaticScrollTopRef.current = next.expectedProgrammaticScrollTop;
    lastUserScrollUpAtRef.current = next.lastUserScrollUpAt;
  }, [scrollContainerRef, cancelPendingScrollTimers]);

  const resetScrollLock = useCallback(() => {
    userScrolledUpRef.current = false;
  }, []);

  const syncLastScrollTop = useCallback((top: number) => {
    lastScrollTopRef.current = top;
  }, []);

  return {
    userScrolledUpRef,
    scrollToBottom,
    handleWheel,
    handleScroll,
    resetScrollLock,
    syncLastScrollTop,
  };
}
