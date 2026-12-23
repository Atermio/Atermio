import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import type { AiSkill } from '../types';
import {
  computeGhostSuggestions,
  computeInlineTypoHint,
  type GhostCandidate,
} from '../utils/commandCorrector';
import {
  getSharedGhostHistory,
  getSnippetGhostCommands,
  getEnabledPackCommands,
  GHOST_SOURCES_UPDATED_EVENT,
} from '../utils/ghostTemplates';
import { getLocalizedSkillText } from '../utils/aiSkills';
import { useI18n } from '../utils/i18n';
import { reportNonFatalError } from '../utils/errorHandling';

export interface FloatingPopoverPos {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
}

export interface SlashMenuItem {
  id: string;
  slash: string;
  name: string;
  desc: string;
  scope?: string;
  isBuiltinAi: boolean;
}

interface UseStreamAutocompleteOptions {
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setIsInputFocused: React.Dispatch<React.SetStateAction<boolean>>;
  setIsHistoryBrowsing: React.Dispatch<React.SetStateAction<boolean>>;
  inputRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  historyRef: React.MutableRefObject<string[]>;
  historyIndexRef: React.MutableRefObject<number>;
  isInputFocused: boolean;
  isAgentActive: boolean;
  isBusy: boolean;
  isInputDisabled: boolean;
  isRemoteNotConnected: boolean;
  isSwitch: boolean;
  liveWillUseAi: boolean;
  hasActiveInteractiveSession: boolean;
  hasActiveSubCli: boolean;
  hasReplSession: boolean;
  isImeComposing: boolean;
  isHistoryBrowsing: boolean;
  hasContextMenu: boolean;
  loginPromptStage: string;
  isInteractivePasswordPrompt: boolean;
  isSubshellPasswordPrompt: boolean;
  hasSubshellConfirmPrompt: boolean;
  isInteractivePromptWaiting: boolean;
  isPagerActive: boolean;
  skillsPopoverOpen: boolean;
  activeTabCandidateCount: number;
  savedSkills: AiSkill[];
  /** Monotonic invalidation token bumped when session or host command history changes. */
  historyRevision: number;
}

/**
 * Encapsulates multi-source Ghost Autocomplete, adaptive keystroke debouncing,
 * inline typo hints, the `/` AI skill palette, and collision-free floating popover positioning.
 */
export function useStreamAutocomplete(opts: UseStreamAutocompleteOptions) {
  const { t, lang } = useI18n();
  const {
    input,
    setInput,
    setIsInputFocused,
    setIsHistoryBrowsing,
    inputRef,
    scrollContainerRef,
    historyRef,
    historyIndexRef,
    isInputFocused,
    isAgentActive,
    isBusy,
    isInputDisabled,
    isRemoteNotConnected,
    isSwitch,
    liveWillUseAi,
    hasActiveInteractiveSession,
    hasActiveSubCli,
    hasReplSession,
    isImeComposing,
    isHistoryBrowsing,
    hasContextMenu,
    loginPromptStage,
    isInteractivePasswordPrompt,
    isSubshellPasswordPrompt,
    hasSubshellConfirmPrompt,
    isInteractivePromptWaiting,
    isPagerActive,
    skillsPopoverOpen,
    activeTabCandidateCount,
    savedSkills,
    historyRevision,
  } = opts;

  const [slashPaletteDismissed, setSlashPaletteDismissed] = useState<boolean>(false);
  const [slashMenuIdx, setSlashMenuIdx] = useState<number>(0);
  const [slashPopoverPos, setSlashPopoverPos] = useState<FloatingPopoverPos | null>(null);

  const [ghostListAutoShow, setGhostListAutoShow] = useState<boolean>(() => {
    try {
      return localStorage.getItem('atermio_ghost_list_auto') !== 'false';
    } catch {
      return true;
    }
  });
  const [ghostListDismissed, setGhostListDismissed] = useState<boolean>(false);
  const [ghostListManualOpen, setGhostListManualOpen] = useState<boolean>(false);
  const [ghostListIdx, setGhostListIdx] = useState<number>(-1);
  const [ghostPopoverPos, setGhostPopoverPos] = useState<FloatingPopoverPos | null>(null);
  const ghostListContainerRef = useRef<HTMLDivElement>(null);

  // Subscribe to Ghost Autocomplete source updates (shared history, custom snippets, imported packs)
  const [ghostExtraSources, setGhostExtraSources] = useState(() => ({
    sharedHistory: getSharedGhostHistory(isSwitch),
    snippetCommands: getSnippetGhostCommands(),
    packCommands: getEnabledPackCommands(isSwitch),
  }));

  useEffect(() => {
    const refresh = () => {
      setGhostExtraSources({
        sharedHistory: getSharedGhostHistory(isSwitch),
        snippetCommands: getSnippetGhostCommands(),
        packCommands: getEnabledPackCommands(isSwitch),
      });
    };
    refresh();
    window.addEventListener(GHOST_SOURCES_UPDATED_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(GHOST_SOURCES_UPDATED_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [isSwitch]);

  // Sync Ghost Candidate List auto-show preference across split panes
  useEffect(() => {
    const syncPref = () => {
      try {
        setGhostListAutoShow(localStorage.getItem('atermio_ghost_list_auto') !== 'false');
      } catch {
        setGhostListAutoShow(true);
      }
    };
    window.addEventListener('atermio_ghost_list_auto_changed', syncPref);
    window.addEventListener('storage', syncPref);
    return () => {
      window.removeEventListener('atermio_ghost_list_auto_changed', syncPref);
      window.removeEventListener('storage', syncPref);
    };
  }, []);

  const toggleGhostListAutoShow = useCallback(() => {
    setGhostListAutoShow((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('atermio_ghost_list_auto', next ? 'true' : 'false');
        window.dispatchEvent(new CustomEvent('atermio_ghost_list_auto_changed'));
      } catch (nonFatalErr) {
        reportNonFatalError('useStreamAutocomplete', nonFatalErr);
      }
      if (!next) {
        setGhostListManualOpen(false);
        setGhostListIdx(-1);
      }
      return next;
    });
  }, []);

  // Adaptive debounced query for Ghost Autocomplete so rapid typing or holding Backspace never stalls
  // the input textarea: 0ms on clear (<2 chars), 120ms while deleting, 35ms while typing forward.
  // Special case: instant 0ms activation for `@` / `@a` / `@ai` inline AI prefix ghost completion.
  const [ghostQueryInput, setGhostQueryInput] = useState<string>('');
  const prevGhostInputLenRef = useRef<number>(0);
  useEffect(() => {
    const prevLen = prevGhostInputLenRef.current;
    prevGhostInputLenRef.current = input.length;

    if (!input || input.includes('\n')) {
      setGhostQueryInput('');
      return;
    }

    if (isAgentActive && /^@(?:a|ai)?$/i.test(input)) {
      setGhostQueryInput(input);
      return;
    }

    if (input.length < 2) {
      setGhostQueryInput('');
      return;
    }

    const isDeleting = input.length < prevLen;
    const delayMs = isDeleting ? 120 : 35;
    const timer = setTimeout(() => {
      setGhostQueryInput(input);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [input, isAgentActive]);

  const isAtAiGhostPrefix = isAgentActive && /^@(?:a|ai)?$/i.test(input);

  const ghostCandidates = useMemo<GhostCandidate[]>(() => {
    if (
      !ghostQueryInput ||
      isBusy ||
      isInputDisabled ||
      isRemoteNotConnected ||
      hasActiveInteractiveSession ||
      hasActiveSubCli ||
      hasReplSession ||
      isImeComposing ||
      isHistoryBrowsing ||
      activeTabCandidateCount > 0 ||
      loginPromptStage !== 'idle' ||
      isInteractivePasswordPrompt ||
      isSubshellPasswordPrompt ||
      hasSubshellConfirmPrompt ||
      isInteractivePromptWaiting ||
      isPagerActive
    ) {
      return [];
    }
    // Instant `@` / `@a` / `@ai` -> `@ai ` Ghost-Text completion in Agent mode
    if (isAgentActive && /^@(?:a|ai)?$/i.test(ghostQueryInput)) {
      const fullText = '@ai ';
      return [
        {
          fullText,
          suffix: fullText.slice(ghostQueryInput.length),
          source: 'template',
          matchKind: 'prefix',
          matchRanges: [[0, ghostQueryInput.length]],
        },
      ];
    }
    if (liveWillUseAi) {
      return [];
    }
    const historySnapshot = historyRevision >= 0 ? historyRef.current : [];
    return computeGhostSuggestions(ghostQueryInput, historySnapshot, isSwitch, ghostExtraSources, 12);
  }, [
    ghostQueryInput,
    isAgentActive,
    liveWillUseAi,
    isBusy,
    isInputDisabled,
    isRemoteNotConnected,
    hasActiveInteractiveSession,
    hasActiveSubCli,
    hasReplSession,
    isImeComposing,
    isHistoryBrowsing,
    activeTabCandidateCount,
    loginPromptStage,
    isInteractivePasswordPrompt,
    isSubshellPasswordPrompt,
    hasSubshellConfirmPrompt,
    isInteractivePromptWaiting,
    isPagerActive,
    isSwitch,
    ghostExtraSources,
    historyRevision,
    historyRef,
  ]);

  const ghostSuggestion = useMemo<GhostCandidate | null>(() => {
    if (ghostCandidates.length === 0 || !input || (!isAtAiGhostPrefix && input.length < 2)) return null;
    const candidate =
      ghostListIdx >= 0 && ghostListIdx < ghostCandidates.length
        ? ghostCandidates[ghostListIdx].matchKind === 'prefix'
          ? ghostCandidates[ghostListIdx]
          : null
        : ghostCandidates.find((c) => c.matchKind === 'prefix') || null;
    if (!candidate) return null;
    // Always verify live alignment with current `input` during the adaptive debounce window
    if (
      candidate.fullText.length <= input.length ||
      !candidate.fullText.toLowerCase().startsWith(input.toLowerCase())
    ) {
      return null;
    }
    return {
      ...candidate,
      suffix: candidate.fullText.slice(input.length),
    };
  }, [ghostCandidates, ghostListIdx, input, isAtAiGhostPrefix]);

  const inlineTypoHint = useMemo(() => {
    if (
      !ghostQueryInput ||
      ghostQueryInput !== input ||
      liveWillUseAi ||
      ghostSuggestion ||
      isBusy ||
      isInputDisabled ||
      isRemoteNotConnected ||
      hasActiveInteractiveSession ||
      hasActiveSubCli ||
      hasReplSession ||
      isImeComposing ||
      loginPromptStage !== 'idle' ||
      isInteractivePasswordPrompt ||
      isSubshellPasswordPrompt ||
      hasSubshellConfirmPrompt ||
      isInteractivePromptWaiting ||
      isPagerActive
    ) {
      return null;
    }
    return computeInlineTypoHint(ghostQueryInput, isSwitch);
  }, [
    ghostQueryInput,
    input,
    liveWillUseAi,
    ghostSuggestion,
    isBusy,
    isInputDisabled,
    isRemoteNotConnected,
    hasActiveInteractiveSession,
    hasActiveSubCli,
    hasReplSession,
    isImeComposing,
    loginPromptStage,
    isInteractivePasswordPrompt,
    isSubshellPasswordPrompt,
    hasSubshellConfirmPrompt,
    isInteractivePromptWaiting,
    isPagerActive,
    isSwitch,
  ]);

  // Smart `/` inline directive & AI skill palette (Agent mode only; zero conflict with `/ai` or Linux `/usr/...` paths)
  const slashMenuItems = useMemo<SlashMenuItem[]>(() => {
    if (
      !isAgentActive ||
      isInputDisabled ||
      isBusy ||
      loginPromptStage !== 'idle' ||
      slashPaletteDismissed ||
      activeTabCandidateCount > 0
    ) {
      return [];
    }
    // Only trigger when input begins with `/` and has no whitespace and no second `/` (so `/etc/...` never triggers)
    if (!input.startsWith('/') || /\s/.test(input) || input.indexOf('/', 1) !== -1) {
      return [];
    }
    const query = input.slice(1).toLowerCase();
    const list: SlashMenuItem[] = [
      {
        id: '__builtin_ai__',
        slash: '/ai',
        name: 'AI Agent',
        desc: t('slash_ai_desc'),
        isBuiltinAi: true,
      },
      ...savedSkills
        .filter((s) => s.enabled && s.slashCommand?.startsWith('/'))
        .map((s) => {
          const loc = getLocalizedSkillText(s, lang);
          return {
            id: s.id,
            slash: s.slashCommand,
            name: loc.name,
            desc: loc.description,
            scope: s.scope,
            isBuiltinAi: false,
          };
        }),
    ];

    if (!query) return list;
    return list.filter(
      (item) =>
        item.slash.slice(1).toLowerCase().includes(query) ||
        item.name.toLowerCase().includes(query)
    );
  }, [
    isAgentActive,
    isInputDisabled,
    isBusy,
    loginPromptStage,
    slashPaletteDismissed,
    activeTabCandidateCount,
    input,
    savedSkills,
    lang,
    t,
  ]);

  useEffect(() => {
    if (slashMenuItems.length === 0) {
      setSlashMenuIdx(0);
      setSlashPopoverPos(null);
      return;
    }
    if (slashMenuIdx >= slashMenuItems.length) {
      setSlashMenuIdx(0);
    }

    const updatePosition = () => {
      const el = inputRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const popoverW = Math.min(460, window.innerWidth - 24);
      const estimatedH = Math.min(244, 38 + slashMenuItems.length * 32);
      const bottomSafeMargin = 62; // reserve space for pinned bar & status toolbar
      const spaceBelow = window.innerHeight - rect.bottom - bottomSafeMargin;
      const flipAbove = spaceBelow < estimatedH && rect.top > estimatedH + 40;
      const left = Math.min(
        Math.max(12, rect.left),
        Math.max(12, window.innerWidth - popoverW - 12)
      );
      setSlashPopoverPos(
        flipAbove
          ? { left, bottom: Math.max(12, window.innerHeight - rect.top + 6), width: popoverW }
          : { left, top: rect.bottom + 6, width: popoverW }
      );
    };

    updatePosition();
    const scrollEl = scrollContainerRef.current;
    scrollEl?.addEventListener('scroll', updatePosition, { passive: true });
    window.addEventListener('resize', updatePosition);
    return () => {
      scrollEl?.removeEventListener('scroll', updatePosition);
      window.removeEventListener('resize', updatePosition);
    };
  }, [slashMenuItems.length, slashMenuIdx, inputRef, scrollContainerRef]);

  const applySlashPaletteItem = useCallback(
    (slashCmd: string) => {
      const nextVal = `${slashCmd} `;
      setInput(nextVal);
      setSlashPaletteDismissed(false);
      setSlashMenuIdx(0);
      setTimeout(() => {
        if (inputRef.current) {
          inputRef.current.focus({ preventScroll: true });
          inputRef.current.setSelectionRange(nextVal.length, nextVal.length);
          setIsInputFocused(true);
        }
      }, 0);
    },
    [inputRef, setInput, setIsInputFocused]
  );

  // Multi-source Ghost Candidate Popover visibility, floating coordinates, and acceptance
  const showGhostList = useMemo(() => {
    if (
      !isInputFocused ||
      isBusy ||
      isInputDisabled ||
      isRemoteNotConnected ||
      hasActiveInteractiveSession ||
      hasActiveSubCli ||
      isImeComposing ||
      hasContextMenu ||
      isHistoryBrowsing ||
      ghostListDismissed ||
      loginPromptStage !== 'idle' ||
      isInteractivePasswordPrompt ||
      isSubshellPasswordPrompt ||
      hasSubshellConfirmPrompt ||
      isInteractivePromptWaiting ||
      isPagerActive ||
      slashMenuItems.length > 0 ||
      skillsPopoverOpen ||
      activeTabCandidateCount > 0
    ) {
      return false;
    }
    if (ghostListManualOpen) {
      return ghostCandidates.length >= 1;
    }
    return ghostListAutoShow && ghostCandidates.length >= 2;
  }, [
    isInputFocused,
    isBusy,
    isInputDisabled,
    isRemoteNotConnected,
    hasActiveInteractiveSession,
    hasActiveSubCli,
    isImeComposing,
    hasContextMenu,
    isHistoryBrowsing,
    ghostListDismissed,
    loginPromptStage,
    isInteractivePasswordPrompt,
    isSubshellPasswordPrompt,
    hasSubshellConfirmPrompt,
    isInteractivePromptWaiting,
    isPagerActive,
    slashMenuItems.length,
    skillsPopoverOpen,
    activeTabCandidateCount,
    ghostListManualOpen,
    ghostListAutoShow,
    ghostCandidates.length,
  ]);

  // Clamp or reset active keyboard selection when candidate count shrinks or popover closes
  useEffect(() => {
    if (!showGhostList) {
      setGhostListIdx(-1);
    } else if (ghostListIdx >= ghostCandidates.length) {
      setGhostListIdx(ghostCandidates.length - 1);
    }
  }, [showGhostList, ghostCandidates.length, ghostListIdx]);

  // Compute floating popover coordinates lazily via rAF with shallow deduplication (zero extra re-renders)
  useEffect(() => {
    if (!showGhostList) {
      setGhostPopoverPos((prev) => (prev === null ? prev : null));
      return;
    }

    let rafId: number | null = null;
    const updatePosition = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const el = inputRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const popoverW = Math.min(540, window.innerWidth - 24);
        const visibleRows = Math.min(ghostCandidates.length, 6.5);
        const estimatedH = Math.min(228, 28 + Math.ceil(visibleRows * 28));
        const bottomSafeMargin = 62; // reserve space for pinned bar & status toolbar
        const spaceBelow = window.innerHeight - rect.bottom - bottomSafeMargin;
        const flipAbove = spaceBelow < estimatedH && rect.top > estimatedH + 40;
        const left = Math.round(
          Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - popoverW - 12))
        );
        const nextPos = flipAbove
          ? {
              left,
              bottom: Math.round(Math.max(12, window.innerHeight - rect.top + 5)),
              width: popoverW,
            }
          : { left, top: Math.round(rect.bottom + 5), width: popoverW };
        setGhostPopoverPos((prev) =>
          prev &&
          prev.left === nextPos.left &&
          prev.top === nextPos.top &&
          prev.bottom === nextPos.bottom &&
          prev.width === nextPos.width
            ? prev
            : nextPos
        );
      });
    };

    updatePosition();
    const scrollEl = scrollContainerRef.current;
    scrollEl?.addEventListener('scroll', updatePosition, { passive: true });
    window.addEventListener('resize', updatePosition);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      scrollEl?.removeEventListener('scroll', updatePosition);
      window.removeEventListener('resize', updatePosition);
    };
  }, [showGhostList, ghostCandidates.length, inputRef, scrollContainerRef]);

  // Keep keyboard-selected ghost candidate scrolled into view
  useEffect(() => {
    if (showGhostList && ghostListIdx >= 0 && ghostListContainerRef.current) {
      const activeEl = ghostListContainerRef.current.querySelector(
        `[data-ghost-idx="${ghostListIdx}"]`
      ) as HTMLElement | null;
      activeEl?.scrollIntoView({ block: 'nearest' });
    }
  }, [showGhostList, ghostListIdx]);

  // Fill a chosen Ghost candidate into input without blind-executing; auto-selects first `<placeholder>` if present
  const applyGhostCandidate = useCallback(
    (candidate: GhostCandidate) => {
      const nextVal = candidate.fullText;
      setInput(nextVal);
      setGhostListIdx(-1);
      setGhostListDismissed(true);
      setGhostListManualOpen(false);
      setIsHistoryBrowsing(false);
      historyIndexRef.current = historyRef.current.length;
      setTimeout(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        setIsInputFocused(true);
        const placeholderMatch = nextVal.match(/<[a-zA-Z0-9_.\-/|]+>/);
        if (placeholderMatch && placeholderMatch.index !== undefined) {
          el.setSelectionRange(
            placeholderMatch.index,
            placeholderMatch.index + placeholderMatch[0].length
          );
        } else {
          const len = nextVal.length;
          el.setSelectionRange(len, len);
        }
        if (el.tagName === 'TEXTAREA') {
          el.style.height = 'auto';
          el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
        }
      }, 0);
    },
    [historyIndexRef, historyRef, inputRef, setInput, setIsHistoryBrowsing, setIsInputFocused]
  );

  return {
    slashPaletteDismissed,
    setSlashPaletteDismissed,
    slashMenuIdx,
    setSlashMenuIdx,
    slashPopoverPos,
    slashMenuItems,
    applySlashPaletteItem,
    ghostListAutoShow,
    toggleGhostListAutoShow,
    ghostListDismissed,
    setGhostListDismissed,
    ghostListManualOpen,
    setGhostListManualOpen,
    ghostListIdx,
    setGhostListIdx,
    ghostPopoverPos,
    ghostListContainerRef,
    ghostCandidates,
    ghostSuggestion,
    inlineTypoHint,
    showGhostList,
    applyGhostCandidate,
  };
}
