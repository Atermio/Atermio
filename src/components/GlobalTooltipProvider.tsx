import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTheme } from '../utils/theme';
import { Z_INDEX } from '../utils/zIndex';

export interface TooltipCoords {
  left: number;
  top: number;
  placement: 'bottom' | 'top';
}

interface ActiveTooltipState {
  text: string;
  target: HTMLElement;
}

const INITIAL_SHOW_DELAY_MS = 260;
const WARM_SWITCH_DELAY_MS = 40;
const WARM_WINDOW_MS = 450;

/**
 * Computes viewport-clamped tooltip coordinates centered relative to `targetRect`.
 * Prefers placing the tooltip below the trigger and flips above automatically near the bottom edge.
 */
export function computeTooltipPosition(
  targetRect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  },
  tipWidth: number,
  tipHeight: number,
  viewportW: number,
  viewportH: number,
  gap = 8,
  edgePadding = 8
): TooltipCoords {
  const spaceBelow = viewportH - targetRect.bottom - gap - edgePadding;
  const spaceAbove = targetRect.top - gap - edgePadding;

  let placement: 'bottom' | 'top' = 'bottom';
  if (spaceBelow < tipHeight && spaceAbove >= spaceBelow) {
    placement = 'top';
  }

  let top =
    placement === 'bottom'
      ? targetRect.bottom + gap
      : targetRect.top - tipHeight - gap;
  top = Math.max(edgePadding, Math.min(viewportH - tipHeight - edgePadding, top));

  const centerX = targetRect.left + targetRect.width / 2;
  let left = centerX - tipWidth / 2;
  left = Math.max(edgePadding, Math.min(viewportW - tipWidth - edgePadding, left));

  return {
    left: Math.round(left),
    top: Math.round(top),
    placement,
  };
}

function resolveElement(node: EventTarget | null): HTMLElement | null {
  if (!node) return null;
  if (node instanceof HTMLElement) return node;
  if (node instanceof Element) return node.parentElement;
  if (typeof Node !== 'undefined' && node instanceof Node) return node.parentElement;
  return null;
}

function hasCustomTooltipOptOut(el: HTMLElement | null): boolean {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.dataset?.noCustomTooltip === 'true') return true;
    cur = cur.parentElement;
  }
  return false;
}

function findTooltipTarget(
  startEl: HTMLElement | null,
  activeTarget: HTMLElement | null
): { el: HTMLElement; text: string } | null {
  if (!startEl || hasCustomTooltipOptOut(startEl)) return null;
  let cur: HTMLElement | null = startEl;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const tag = cur.tagName;
    if (tag === 'OPTION' || tag === 'OPTGROUP') {
      return null;
    }
    const nativeTitle = cur.getAttribute('title');
    if (nativeTitle && nativeTitle.trim().length > 0) {
      return { el: cur, text: nativeTitle.trim() };
    }
    if (cur === activeTarget) {
      const saved = cur.dataset?.atermioNativeTitle;
      if (saved && saved.trim().length > 0) {
        return { el: cur, text: saved.trim() };
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Global custom tooltip interceptor replacing sluggish, easily-cancelled WebView2 native `title`
 * popups across all buttons and controls without mutating non-hovered DOM nodes.
 */
export const GlobalTooltipProvider: React.FC = () => {
  const { theme } = useTheme();
  const [tooltip, setTooltip] = useState<ActiveTooltipState | null>(null);
  const [coords, setCoords] = useState<TooltipCoords | null>(null);
  const tooltipElRef = useRef<HTMLDivElement>(null);

  const activeTargetRef = useRef<HTMLElement | null>(null);
  const suppressedTitlesRef = useRef<Array<{ el: HTMLElement; title: string }>>([]);
  const titleObserverRef = useRef<MutationObserver | null>(null);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastShownAtRef = useRef<number>(0);
  const isVisibleRef = useRef<boolean>(false);
  const dismissedAfterClickElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const clearShowTimer = () => {
      if (showTimerRef.current !== null) {
        clearTimeout(showTimerRef.current);
        showTimerRef.current = null;
      }
    };

    const disconnectObserver = () => {
      if (titleObserverRef.current) {
        titleObserverRef.current.disconnect();
        titleObserverRef.current = null;
      }
    };

    const restoreSuppressedTitles = () => {
      disconnectObserver();
      const entries = suppressedTitlesRef.current;
      suppressedTitlesRef.current = [];
      for (const { el, title } of entries) {
        delete el.dataset.atermioNativeTitle;
        if (el.isConnected && !el.hasAttribute('title')) {
          el.setAttribute('title', title);
        }
      }
    };

    const hideTooltip = (markWarm: boolean) => {
      clearShowTimer();
      if (isVisibleRef.current && markWarm) {
        lastShownAtRef.current = Date.now();
      }
      isVisibleRef.current = false;
      activeTargetRef.current = null;
      restoreSuppressedTitles();
      setTooltip(null);
      setCoords(null);
    };

    const suppressTargetAndAncestorTitles = (target: HTMLElement, initialText: string) => {
      restoreSuppressedTitles();
      const suppressed: Array<{ el: HTMLElement; title: string }> = [];

      // Suppress native `title` on the hovered element AND every ancestor with a `title` so
      // Chromium/WebView2 never falls back to popping up a parent container's native tooltip.
      let cur: HTMLElement | null = target;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const attr = cur.getAttribute('title');
        if (attr !== null && attr.trim().length > 0) {
          suppressed.push({ el: cur, title: attr });
          if (cur === target) {
            cur.dataset.atermioNativeTitle = attr;
          }
          cur.removeAttribute('title');
        }
        cur = cur.parentElement;
      }
      if (!target.dataset.atermioNativeTitle) {
        target.dataset.atermioNativeTitle = initialText;
      }
      suppressedTitlesRef.current = suppressed;

      // Keep tooltip text live if React updates `title` while the user is hovering this element
      if (typeof MutationObserver !== 'undefined') {
        const observer = new MutationObserver(() => {
          const fresh = target.getAttribute('title');
          if (fresh === null) return;
          const trimmed = fresh.trim();
          const existing = suppressedTitlesRef.current.find((entry) => entry.el === target);
          if (existing) {
            existing.title = fresh;
          } else if (trimmed) {
            suppressedTitlesRef.current.push({ el: target, title: fresh });
          }
          if (trimmed) {
            target.dataset.atermioNativeTitle = fresh;
            target.removeAttribute('title');
            if (isVisibleRef.current && activeTargetRef.current === target) {
              setTooltip({ text: trimmed, target });
            }
          } else {
            hideTooltip(false);
          }
        });
        observer.observe(target, { attributes: true, attributeFilter: ['title'] });
        titleObserverRef.current = observer;
      }
    };

    const onMouseOver = (e: MouseEvent) => {
      // Ignore hover while a mouse button is held down (e.g. resizing split panes or dragging tabs)
      if (e.buttons !== 0) return;

      const startEl = resolveElement(e.target);
      const found = findTooltipTarget(startEl, activeTargetRef.current);

      if (!found) {
        if (activeTargetRef.current) {
          hideTooltip(true);
        }
        dismissedAfterClickElRef.current = null;
        return;
      }

      if (dismissedAfterClickElRef.current && dismissedAfterClickElRef.current !== found.el) {
        dismissedAfterClickElRef.current = null;
      }
      if (dismissedAfterClickElRef.current === found.el) {
        return;
      }

      // Moving across child SVG/span nodes inside the exact same button must NEVER reset the timer
      if (activeTargetRef.current === found.el) {
        return;
      }

      const wasVisibleOrWarm =
        isVisibleRef.current || Date.now() - lastShownAtRef.current <= WARM_WINDOW_MS;

      clearShowTimer();
      activeTargetRef.current = found.el;
      suppressTargetAndAncestorTitles(found.el, found.text);

      const delay = wasVisibleOrWarm ? WARM_SWITCH_DELAY_MS : INITIAL_SHOW_DELAY_MS;
      const targetEl = found.el;

      showTimerRef.current = setTimeout(() => {
        showTimerRef.current = null;
        if (activeTargetRef.current !== targetEl || !targetEl.isConnected) {
          return;
        }
        const liveText = (
          targetEl.dataset.atermioNativeTitle ||
          targetEl.getAttribute('title') ||
          found.text
        ).trim();
        if (!liveText) {
          hideTooltip(false);
          return;
        }
        isVisibleRef.current = true;
        lastShownAtRef.current = Date.now();
        setTooltip({ text: liveText, target: targetEl });
      }, delay);
    };

    const onMouseOut = (e: MouseEvent) => {
      const related = resolveElement(e.relatedTarget);
      if (
        dismissedAfterClickElRef.current &&
        (!related || !dismissedAfterClickElRef.current.contains(related))
      ) {
        dismissedAfterClickElRef.current = null;
      }
      const active = activeTargetRef.current;
      if (!active) return;
      if (related && active.contains(related)) {
        return;
      }
      const nextTarget = findTooltipTarget(related, null);
      if (nextTarget && nextTarget.el === active) {
        return;
      }
      hideTooltip(true);
    };

    const onPointerDown = () => {
      if (activeTargetRef.current) {
        dismissedAfterClickElRef.current = activeTargetRef.current;
        hideTooltip(false);
      }
    };

    const onDismissImmediately = () => {
      if (activeTargetRef.current || isVisibleRef.current) {
        hideTooltip(false);
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        onDismissImmediately();
      }
    };

    const onDocMouseLeave = (e: MouseEvent) => {
      if (!e.relatedTarget) {
        hideTooltip(false);
      }
    };

    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mouseout', onMouseOut, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onDismissImmediately, true);
    document.addEventListener('wheel', onDismissImmediately, { capture: true, passive: true });
    document.addEventListener('scroll', onDismissImmediately, { capture: true, passive: true });
    document.addEventListener('dragstart', onDismissImmediately, true);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.documentElement.addEventListener('mouseleave', onDocMouseLeave);
    window.addEventListener('blur', onDismissImmediately);

    return () => {
      document.removeEventListener('mouseover', onMouseOver, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onDismissImmediately, true);
      document.removeEventListener('wheel', onDismissImmediately, true);
      document.removeEventListener('scroll', onDismissImmediately, true);
      document.removeEventListener('dragstart', onDismissImmediately, true);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.documentElement.removeEventListener('mouseleave', onDocMouseLeave);
      window.removeEventListener('blur', onDismissImmediately);
      clearShowTimer();
      restoreSuppressedTitles();
    };
  }, []);

  useLayoutEffect(() => {
    if (!tooltip || !tooltip.target.isConnected) {
      setCoords(null);
      return;
    }
    const tipEl = tooltipElRef.current;
    if (!tipEl) return;

    const targetRect = tooltip.target.getBoundingClientRect();
    const tipRect = tipEl.getBoundingClientRect();
    const nextCoords = computeTooltipPosition(
      targetRect,
      tipRect.width || 160,
      tipRect.height || 28,
      window.innerWidth,
      window.innerHeight
    );
    setCoords(nextCoords);
  }, [tooltip]);

  if (!tooltip || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      ref={tooltipElRef}
      role="tooltip"
      data-atermio-global-tooltip="true"
      data-placement={coords?.placement || 'bottom'}
      style={{
        position: 'fixed',
        left: coords ? `${coords.left}px` : '-9999px',
        top: coords ? `${coords.top}px` : '-9999px',
        zIndex: Z_INDEX.tooltip,
        opacity: coords ? 1 : 0,
      }}
      className={`pointer-events-none select-none max-w-[320px] px-2.5 py-1.5 rounded-md text-[11px] leading-snug font-medium whitespace-pre-line break-words border shadow-xl transition-opacity duration-100 ${
        theme.isLight
          ? 'bg-[#1f2328]/95 text-slate-50 border-slate-700/80 shadow-slate-900/20'
          : 'bg-[#0f172a]/95 text-slate-100 border-slate-600/75 shadow-black/50 backdrop-blur-md'
      }`}
    >
      {tooltip.text}
    </div>,
    document.body
  );
};
