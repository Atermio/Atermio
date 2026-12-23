import { useCallback, useEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import {
  jumpToXtermMatch,
  searchXtermBuffer,
  type XtermSearchMatch,
} from '../utils/terminalSearch';

interface UseXtermSearchOptions {
  termRef: React.RefObject<Terminal | null>;
  isActive: boolean;
}

/**
 * Shared `Ctrl+F` / `F3` / `Shift+F3` / `Esc` search state & keyboard controller for
 * `xterm.js` terminals (`NativeTerminal` and `UnifiedAltScreenCanvas`).
 */
export function useXtermSearch({ termRef, isActive }: UseXtermSearchOptions) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [matches, setMatches] = useState<XtermSearchMatch[]>([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [truncated, setTruncated] = useState(false);
  const [regexError, setRegexError] = useState<string | null>(null);
  const [focusTrigger, setFocusTrigger] = useState(0);

  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const queryRef = useRef(query);
  queryRef.current = query;
  const caseSensitiveRef = useRef(caseSensitive);
  caseSensitiveRef.current = caseSensitive;
  const useRegexRef = useRef(useRegex);
  useRegexRef.current = useRegex;
  const matchesRef = useRef(matches);
  matchesRef.current = matches;
  const currentIndexRef = useRef(currentIndex);
  currentIndexRef.current = currentIndex;

  const executeSearch = useCallback(
    (q: string, cs: boolean, re: boolean, jumpToMatch: boolean = true) => {
      const term = termRef.current;
      if (!term || !q) {
        setMatches([]);
        setCurrentIndex(-1);
        setTruncated(false);
        setRegexError(null);
        return [];
      }
      const res = searchXtermBuffer(term, q, { caseSensitive: cs, useRegex: re });
      setMatches(res.matches);
      setTruncated(res.truncated);
      setRegexError(res.error);
      if (res.matches.length === 0) {
        setCurrentIndex(-1);
        return res.matches;
      }
      // Prefer the first match currently inside the visible viewport; otherwise jump to the newest match
      const vpStart = term.buffer.active.viewportY;
      const vpEnd = vpStart + term.rows;
      let targetIdx = res.matches.findIndex((m) => m.row >= vpStart && m.row < vpEnd);
      if (targetIdx === -1) {
        targetIdx = res.matches.length - 1;
      }
      setCurrentIndex(targetIdx);
      if (jumpToMatch) {
        jumpToXtermMatch(term, res.matches[targetIdx]);
      }
      return res.matches;
    },
    [termRef]
  );

  useEffect(() => {
    if (!isOpen) return;
    executeSearch(query, caseSensitive, useRegex, true);
  }, [isOpen, query, caseSensitive, useRegex, executeSearch]);

  const openSearch = useCallback(() => {
    const term = termRef.current;
    const rawSelection = term?.getSelection?.() || '';
    const trimmed = rawSelection.trim();
    if (trimmed && trimmed.length <= 80 && !trimmed.includes('\n') && !trimmed.includes('\r')) {
      setQuery(trimmed);
    }
    setIsOpen(true);
    setFocusTrigger((n) => n + 1);
  }, [termRef]);

  const closeSearch = useCallback(() => {
    setIsOpen(false);
    const term = termRef.current;
    if (term) {
      term.clearSelection();
      term.focus();
    }
  }, [termRef]);

  const navigate = useCallback(
    (delta: 1 | -1) => {
      const term = termRef.current;
      if (!term || !queryRef.current) return;
      // Re-scan live buffer so newly streamed output is always included
      const fresh = searchXtermBuffer(term, queryRef.current, {
        caseSensitive: caseSensitiveRef.current,
        useRegex: useRegexRef.current,
      });
      setMatches(fresh.matches);
      setTruncated(fresh.truncated);
      setRegexError(fresh.error);
      if (fresh.matches.length === 0) {
        setCurrentIndex(-1);
        return;
      }
      const prevIdx =
        currentIndexRef.current >= 0 && currentIndexRef.current < fresh.matches.length
          ? currentIndexRef.current
          : delta > 0
          ? -1
          : 0;
      const nextIdx = (prevIdx + delta + fresh.matches.length) % fresh.matches.length;
      setCurrentIndex(nextIdx);
      jumpToXtermMatch(term, fresh.matches[nextIdx]);
    },
    [termRef]
  );

  const goNext = useCallback(() => navigate(1), [navigate]);
  const goPrev = useCallback(() => navigate(-1), [navigate]);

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
    truncated,
    regexError,
    focusTrigger,
    openSearch,
    closeSearch,
    goNext,
    goPrev,
  };
}
