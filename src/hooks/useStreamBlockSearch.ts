import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StreamBlock } from '../types';
import {
  searchStreamBlocks,
  type StreamBlockSearchMatch,
} from '../utils/terminalSearch';

export interface StreamSearchHighlight {
  query: string;
  caseSensitive: boolean;
  useRegex: boolean;
  activeBlockId: string | null;
  activeOccurrenceInBlock: number | null;
  blockMatchCounts: Record<string, number>;
}

interface UseStreamBlockSearchOptions {
  blocks: StreamBlock[];
  isActive: boolean;
  showAiProcess: boolean;
  visibleStartIdx: number;
  collapsedOutputBlocks: Record<string, boolean>;
  expandVisibleBlocks: (amount: number | 'all') => void;
  onExpandCollapsedBlock: (blockId: string) => void;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  onReturnFocus: () => void;
}

/**
 * Full-history `Ctrl+F` / `F3` / `Shift+F3` / `Esc` search controller for Smart & Modern Block Stream.
 * Automatically un-hides earlier history windows, expands collapsed matched output blocks,
 * scrolls virtualized lists to bring off-screen blocks into view, and centers the active `<mark>`.
 */
export function useStreamBlockSearch({
  blocks,
  isActive,
  showAiProcess,
  visibleStartIdx,
  collapsedOutputBlocks,
  expandVisibleBlocks,
  onExpandCollapsedBlock,
  scrollContainerRef,
  onReturnFocus,
}: UseStreamBlockSearchOptions) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [focusTrigger, setFocusTrigger] = useState(0);
  const [jumpSeq, setJumpSeq] = useState(0);

  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const searchResult = useMemo(() => {
    if (!isOpen || !query) {
      return {
        matches: [] as StreamBlockSearchMatch[],
        blockMatchCounts: {} as Record<string, number>,
        error: null as string | null,
        truncated: false,
      };
    }
    return searchStreamBlocks(blocks, query, { caseSensitive, useRegex }, showAiProcess);
  }, [isOpen, query, caseSensitive, useRegex, blocks, showAiProcess]);

  const matches = searchResult.matches;
  const matchesLenRef = useRef(matches.length);
  matchesLenRef.current = matches.length;

  // Reset active match to the newest match whenever query / flags change
  useEffect(() => {
    if (!isOpen || !query || matches.length === 0) {
      setCurrentIndex(-1);
      return;
    }
    setCurrentIndex((prev) => {
      if (prev >= 0 && prev < matches.length) return prev;
      return matches.length - 1;
    });
  }, [isOpen, query, caseSensitive, useRegex, matches.length]);

  const activeMatch: StreamBlockSearchMatch | null =
    isOpen && currentIndex >= 0 && currentIndex < matches.length ? matches[currentIndex] : null;

  // Reveal & scroll smoothly to the active match whenever it changes or user clicks Prev/Next
  useEffect(() => {
    if (!activeMatch) return;

    if (activeMatch.blockIndex < visibleStartIdx) {
      expandVisibleBlocks('all');
    }
    if (collapsedOutputBlocks[activeMatch.blockId]) {
      onExpandCollapsedBlock(activeMatch.blockId);
    }

    let cancelled = false;
    let timerId: number | null = null;

    const scrollToTarget = (attempt: number) => {
      if (cancelled) return;
      const container = scrollContainerRef.current;
      if (!container) return;

      const activeMark = container.querySelector<HTMLElement>('[data-terminal-search-active="true"]');
      if (activeMark) {
        activeMark.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }

      const blockEl = container.querySelector<HTMLElement>(
        `[data-search-block-id="${CSS.escape(activeMatch.blockId)}"]`
      );
      if (blockEl) {
        blockEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        if (attempt < 2) {
          timerId = window.setTimeout(() => scrollToTarget(attempt + 1), 80);
        }
        return;
      }

      // Block is currently outside the virtualized viewport: jump scroll position proportionally
      // so `useVirtualBlockWindow` mounts the target slice, then re-center on the next frame.
      if (attempt === 0 && blocks.length > 0 && container.scrollHeight > container.clientHeight) {
        const ratio = activeMatch.blockIndex / Math.max(1, blocks.length - 1);
        const estTop = Math.max(
          0,
          Math.round(ratio * (container.scrollHeight - container.clientHeight))
        );
        container.scrollTop = estTop;
      }
      if (attempt < 4) {
        timerId = window.setTimeout(() => scrollToTarget(attempt + 1), 60);
      }
    };

    const rafId = requestAnimationFrame(() => scrollToTarget(0));
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [
    activeMatch,
    jumpSeq,
    visibleStartIdx,
    collapsedOutputBlocks,
    expandVisibleBlocks,
    onExpandCollapsedBlock,
    scrollContainerRef,
    blocks.length,
  ]);

  const openSearch = useCallback(() => {
    const rawSel = window.getSelection?.()?.toString() || '';
    const trimmed = rawSel.trim();
    if (trimmed && trimmed.length <= 80 && !trimmed.includes('\n') && !trimmed.includes('\r')) {
      setQuery(trimmed);
    }
    setIsOpen(true);
    setFocusTrigger((n) => n + 1);
  }, []);

  const closeSearch = useCallback(() => {
    setIsOpen(false);
    onReturnFocus();
  }, [onReturnFocus]);

  const goNext = useCallback(() => {
    const len = matchesLenRef.current;
    if (len <= 0) return;
    setCurrentIndex((prev) => (prev + 1) % len);
    setJumpSeq((n) => n + 1);
  }, []);

  const goPrev = useCallback(() => {
    const len = matchesLenRef.current;
    if (len <= 0) return;
    setCurrentIndex((prev) => (prev <= 0 ? len - 1 : prev - 1));
    setJumpSeq((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('[role="dialog"], .fixed.inset-0')) return;

      const key = (e.key || '').toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (key === 'f' || e.code === 'KeyF')) {
        e.preventDefault();
        openSearch();
        return;
      }
      if (isOpenRef.current && (e.key === 'F3' || e.code === 'F3')) {
        e.preventDefault();
        if (e.shiftKey) {
          goPrev();
        } else {
          goNext();
        }
      }
    };
    // Attach on `document` (bubble phase) so React component handlers (e.g. FileManager editor)
    // run first, while still executing strictly BEFORE `window`'s `browserShortcutGuard`!
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isActive, openSearch, goNext, goPrev]);

  const highlight: StreamSearchHighlight | null = useMemo(() => {
    if (!isOpen || !query || searchResult.error) return null;
    return {
      query,
      caseSensitive,
      useRegex,
      activeBlockId: activeMatch?.blockId ?? null,
      activeOccurrenceInBlock: activeMatch?.occurrenceInBlock ?? null,
      blockMatchCounts: searchResult.blockMatchCounts,
    };
  }, [isOpen, query, caseSensitive, useRegex, searchResult.error, searchResult.blockMatchCounts, activeMatch]);

  return {
    isOpen,
    query,
    setQuery,
    caseSensitive,
    toggleCaseSensitive: () => setCaseSensitive((v) => !v),
    useRegex,
    toggleUseRegex: () => setUseRegex((v) => !v),
    matchCount: matches.length,
    currentIndex,
    truncated: searchResult.truncated,
    regexError: searchResult.error,
    focusTrigger,
    highlight,
    openSearch,
    closeSearch,
    goNext,
    goPrev,
  };
}
