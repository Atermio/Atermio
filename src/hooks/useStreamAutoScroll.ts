import React, { useRef, useCallback } from 'react';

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
 * our programmatic target, preventing viewport yanking/jitter while progress bars draw.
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
  if (curTop < prev.lastScrollTop - 1) {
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
 * under continuous high-frequency `\r` progress bar or log streaming.
 */
export function useStreamAutoScroll(
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
) {
  const userScrolledUpRef = useRef<boolean>(false);
  const lastScrollTopRef = useRef<number>(0);
  const programmaticScrollUntilRef = useRef<number>(0);
  const expectedProgrammaticScrollTopRef = useRef<number | null>(null);
  const lastUserScrollUpAtRef = useRef<number>(0);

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

      const snapToBottom = () => {
        const el = scrollContainerRef.current;
        if (!el || (!force && userScrolledUpRef.current)) return;
        el.scrollTop = el.scrollHeight;
        const appliedTop = el.scrollTop;
        expectedProgrammaticScrollTopRef.current = appliedTop;
        programmaticScrollUntilRef.current = performance.now() + 80;
        lastScrollTopRef.current = appliedTop;
      };

      snapToBottom();
      requestAnimationFrame(() => {
        snapToBottom();
      });
      if (force) {
        setTimeout(() => {
          snapToBottom();
        }, 35);
      }
    },
    [scrollContainerRef]
  );

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0) {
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
    [scrollContainerRef]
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
    userScrolledUpRef.current = next.userScrolledUp;
    lastScrollTopRef.current = next.lastScrollTop;
    programmaticScrollUntilRef.current = next.programmaticScrollUntil;
    expectedProgrammaticScrollTopRef.current = next.expectedProgrammaticScrollTop;
    lastUserScrollUpAtRef.current = next.lastUserScrollUpAt;
  }, [scrollContainerRef]);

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
