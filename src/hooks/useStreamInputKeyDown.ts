import type React from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Session, StreamBlock } from '../types';
import {
  resolveEffectiveAiIntent,
  recordLearnedIntentRoute,
  detectSubCliKind,
} from '../utils/aiIntent';
import { replDialectToSubCli } from '../utils/unifiedPty';
import type { GhostCandidate } from '../utils/commandCorrector';
import { ignoreNonFatal } from '../utils/errorHandling';
import { replCompletionCandidates } from '../utils/replSession';
import type { SlashMenuItem } from './useStreamAutocomplete';
import type { ReplSessionState } from './useUnifiedPtyEvents';

export type StreamLoginPromptStage = 'idle' | 'need_user' | 'need_password' | 'need_totp' | 'need_setup_input' | 'authenticating';

export interface UseStreamInputKeyDownOptions {
  session: Session;
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  inputRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  isInputDisabled: boolean;
  isAgentActive: boolean;
  isSwitch: boolean;
  isExecuting: boolean;
  isPagerActive: boolean;
  isInteractivePromptWaiting: boolean;
  isUnifiedStdinPassthrough: boolean;
  isSubshellPasswordPrompt: boolean;
  subshellConfirmPrompt: string | null;
  isReplIdle: boolean;
  loginPromptStage: StreamLoginPromptStage;
  setLoginPromptStage: React.Dispatch<React.SetStateAction<StreamLoginPromptStage>>;
  setupPromptLabel: string;
  setSetupPromptLabel: React.Dispatch<React.SetStateAction<string>>;
  intentRouteOverride: 'auto' | 'force_cli' | 'force_ai';
  setIntentRouteOverride: React.Dispatch<React.SetStateAction<'auto' | 'force_cli' | 'force_ai'>>;
  activeTabCandidates: string[];
  setActiveTabCandidates: React.Dispatch<React.SetStateAction<string[]>>;
  selectedCandidateIndex: number;
  applyCandidateSelection: (idx: number) => void;
  findVerticalCandidateIndex: (curIdx: number, dir: 1 | -1) => number;
  lastTabTimeRef: React.MutableRefObject<number>;
  lastTabCandidatesRef: React.MutableRefObject<string[]>;
  slashMenuItems: SlashMenuItem[];
  slashMenuIdx: number;
  setSlashMenuIdx: React.Dispatch<React.SetStateAction<number>>;
  setSlashPaletteDismissed: React.Dispatch<React.SetStateAction<boolean>>;
  applySlashPaletteItem: (slash: string) => void;
  showGhostList: boolean;
  ghostListIdx: number;
  setGhostListIdx: React.Dispatch<React.SetStateAction<number>>;
  ghostCandidates: GhostCandidate[];
  ghostSuggestion: GhostCandidate | null;
  ghostListAutoShow: boolean;
  ghostListDismissed: boolean;
  setGhostListDismissed: React.Dispatch<React.SetStateAction<boolean>>;
  setGhostListManualOpen: React.Dispatch<React.SetStateAction<boolean>>;
  applyGhostCandidate: (cand: GhostCandidate) => void;
  isHistoryBrowsing: boolean;
  setIsHistoryBrowsing: React.Dispatch<React.SetStateAction<boolean>>;
  historyRef: React.MutableRefObject<string[]>;
  historyIndexRef: React.MutableRefObject<number>;
  draftInputRef: React.MutableRefObject<string>;
  replSessionRef: React.MutableRefObject<ReplSessionState | null>;
  replHistoryRef: React.MutableRefObject<string[]>;
  replHistoryIndexRef: React.MutableRefObject<number>;
  isAutoPagingAllRef: React.MutableRefObject<boolean>;
  authAbortedRef: React.MutableRefObject<boolean>;
  runningExecutionIdRef: React.MutableRefObject<string | null>;
  unifiedPtyActiveRef: React.MutableRefObject<boolean>;
  activeSubshellRef: React.MutableRefObject<{ id: string } | null>;
  currentSubshellCmdRef: React.MutableRefObject<unknown>;
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  getFormattedPrompt: () => string;
  scrollToBottom: (force?: boolean) => void;
  extendSelectionToEnd: (container: HTMLElement, toBufferEnd: boolean) => void;
  handlePagerAdvance: (key: ' ' | '\r') => void;
  handleStopSwitchPager: () => void;
  handleStopAutoPage: () => void;
  handleAutoPageAll: () => void;
  handleSwitchHelpPress: () => void;
  handleTabPress: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  handleSubmit: () => void;
  handleReplCtrlC: () => void;
  handleCancelExecution: (blockId: string) => void;
  handleClearHistory: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onToggleAgent?: () => void;
}

/**
 * Builds the `AgentStreamView` composer `onKeyDown` handler covering pager navigation,
 * switch `?` CLI help, Tab/Slash/Ghost completion palettes, shell & REPL history recall,
 * Ctrl+C/D/L/E/Shift+End/Shift+I shortcuts, and Shift+Enter multiline editing.
 */
export function useStreamInputKeyDown(
  opts: UseStreamInputKeyDownOptions
): (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void {
  const {
    session,
    input,
    setInput,
    inputRef,
    scrollContainerRef,
    isInputDisabled,
    isAgentActive,
    isSwitch,
    isExecuting,
    isPagerActive,
    isInteractivePromptWaiting,
    isUnifiedStdinPassthrough,
    isSubshellPasswordPrompt,
    subshellConfirmPrompt,
    isReplIdle,
    loginPromptStage,
    setLoginPromptStage,
    setupPromptLabel,
    setSetupPromptLabel,
    intentRouteOverride,
    setIntentRouteOverride,
    activeTabCandidates,
    setActiveTabCandidates,
    selectedCandidateIndex,
    applyCandidateSelection,
    findVerticalCandidateIndex,
    lastTabTimeRef,
    lastTabCandidatesRef,
    slashMenuItems,
    slashMenuIdx,
    setSlashMenuIdx,
    setSlashPaletteDismissed,
    applySlashPaletteItem,
    showGhostList,
    ghostListIdx,
    setGhostListIdx,
    ghostCandidates,
    ghostSuggestion,
    ghostListAutoShow,
    ghostListDismissed,
    setGhostListDismissed,
    setGhostListManualOpen,
    applyGhostCandidate,
    isHistoryBrowsing,
    setIsHistoryBrowsing,
    historyRef,
    historyIndexRef,
    draftInputRef,
    replSessionRef,
    replHistoryRef,
    replHistoryIndexRef,
    isAutoPagingAllRef,
    authAbortedRef,
    runningExecutionIdRef,
    unifiedPtyActiveRef,
    activeSubshellRef,
    currentSubshellCmdRef,
    setBlocks,
    getFormattedPrompt,
    scrollToBottom,
    extendSelectionToEnd,
    handlePagerAdvance,
    handleStopSwitchPager,
    handleStopAutoPage,
    handleAutoPageAll,
    handleSwitchHelpPress,
    handleTabPress,
    handleSubmit,
    handleReplCtrlC,
    handleCancelExecution,
    handleClearHistory,
    onUpdateSessionStatus,
    onToggleAgent,
  } = opts;

  return (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (isInputDisabled) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')) {
        return;
      }
      e.preventDefault();
      return;
    }

    // Direct key navigation during active pagination
    if (isPagerActive && !isInteractivePromptWaiting) {
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        handlePagerAdvance(' ');
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        handlePagerAdvance('\r');
        return;
      }
      if (e.key === 'q' || e.key === 'Q' || e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        handleStopSwitchPager();
        return;
      }
      if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        if (isAutoPagingAllRef.current) {
          handleStopAutoPage();
        } else {
          handleAutoPageAll();
        }
        return;
      }
    }

    // Network Switch (Telnet / Serial / Switch SSH) instant CLI help on '?' or '？' key press
    if (
      isSwitch &&
      (e.key === '?' || e.key === '？') &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      loginPromptStage === 'idle'
    ) {
      const isAi =
        intentRouteOverride === 'force_ai' ||
        (intentRouteOverride !== 'force_cli' &&
          resolveEffectiveAiIntent(input, session.type, isSwitch));
      if (!isAi) {
        e.preventDefault();
        handleSwitchHelpPress();
        return;
      }
    }
    // When candidate popover is open: Left/Right cycles items, Up/Down moves across visual rows
    if (activeTabCandidates.length > 1) {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const nextIdx = selectedCandidateIndex < 0 ? 0 : (selectedCandidateIndex + 1) % activeTabCandidates.length;
        applyCandidateSelection(nextIdx);
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const prevIdx =
          selectedCandidateIndex <= 0
            ? activeTabCandidates.length - 1
            : (selectedCandidateIndex - 1 + activeTabCandidates.length) % activeTabCandidates.length;
        applyCandidateSelection(prevIdx);
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const downIdx = findVerticalCandidateIndex(selectedCandidateIndex, 1);
        applyCandidateSelection(downIdx);
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        const upIdx = findVerticalCandidateIndex(selectedCandidateIndex, -1);
        applyCandidateSelection(upIdx);
        return;
      }
    }

    // Smart `/` directive & AI skill palette keyboard navigation
    if (slashMenuItems.length > 0 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashMenuIdx((prev) => (prev + 1) % slashMenuItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashMenuIdx((prev) => (prev - 1 + slashMenuItems.length) % slashMenuItems.length);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashPaletteDismissed(true);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const picked = slashMenuItems[Math.min(slashMenuIdx, slashMenuItems.length - 1)];
        if (picked) applySlashPaletteItem(picked.slash);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        const picked = slashMenuItems[Math.min(slashMenuIdx, slashMenuItems.length - 1)];
        if (picked) {
          // If user typed an exact skill slash command (not `/ai`), allow Enter to execute directly;
          // otherwise fill `/cmd ` so user can continue typing arguments/prompt without accidental submit.
          if (picked.isBuiltinAi || input.toLowerCase() !== picked.slash.toLowerCase()) {
            e.preventDefault();
            applySlashPaletteItem(picked.slash);
            return;
          }
        }
      }
    }

    // Multi-source Ghost Candidate List navigation (active selection vs passive non-intrusive mode)
    if (
      activeTabCandidates.length === 0 &&
      slashMenuItems.length === 0 &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      // Active selection state (user explicitly entered candidate list via ArrowDown)
      if (showGhostList && ghostListIdx >= 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setGhostListIdx((prev) => (prev + 1) % ghostCandidates.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (ghostListIdx === 0) {
            // Exit active selection cleanly so a subsequent ArrowUp recalls shell history
            setGhostListIdx(-1);
          } else {
            setGhostListIdx((prev) => prev - 1);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setGhostListIdx(-1);
          setGhostListDismissed(true);
          setGhostListManualOpen(false);
          return;
        }
        if (
          e.key === 'Tab' ||
          e.key === 'ArrowRight' ||
          (e.key === 'Enter' && !e.shiftKey)
        ) {
          const picked = ghostCandidates[ghostListIdx];
          if (picked) {
            e.preventDefault();
            applyGhostCandidate(picked);
            return;
          }
        }
      } else if (!isHistoryBrowsing) {
        // Passive preview state: Enter, ArrowUp, and Tab remain 100% unhijacked.
        // Only ArrowDown (normally a no-op on fresh input) enters the candidate list.
        if (
          e.key === 'ArrowDown' &&
          !e.shiftKey &&
          ghostCandidates.length >= 1 &&
          historyIndexRef.current >= historyRef.current.length &&
          (showGhostList || ghostCandidates.length >= 2 || !ghostListAutoShow || ghostListDismissed)
        ) {
          e.preventDefault();
          setGhostListDismissed(false);
          setGhostListManualOpen(true);
          setGhostListIdx(0);
          return;
        }
        if (e.key === 'Escape' && showGhostList) {
          e.preventDefault();
          setGhostListDismissed(true);
          setGhostListManualOpen(false);
          setGhostListIdx(-1);
          return;
        }
      }
    }

    // Accept Fish/Zsh-style Ghost-Text inline autocomplete when pressing ArrowRight at end of input
    if (
      e.key === 'ArrowRight' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      activeTabCandidates.length <= 1 &&
      ghostSuggestion
    ) {
      const target = e.currentTarget as HTMLTextAreaElement;
      const selStart = target.selectionStart ?? input.length;
      const selEnd = target.selectionEnd ?? input.length;
      if (selStart === input.length && selEnd === input.length) {
        e.preventDefault();
        applyGhostCandidate(ghostSuggestion);
        return;
      }
    }

    if (e.key === 'Tab') {
      if (isUnifiedStdinPassthrough) {
        e.preventDefault();
        return;
      }
      // Accept `@` / `@a` / `@ai` -> `@ai ` ghost completion on Tab as well as ArrowRight
      if (
        isAgentActive &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        ghostSuggestion &&
        /^@(?:a|ai)?$/i.test(input)
      ) {
        e.preventDefault();
        applyGhostCandidate(ghostSuggestion);
        return;
      }
      if (isReplIdle && replSessionRef.current) {
        // Smart REPL: dialect keyword / identifier completion (never host-shell file completion)
        e.preventDefault();
        const cands = replCompletionCandidates(input, replSessionRef.current.dialect, replHistoryRef.current);
        if (cands.length > 0) {
          const m = input.match(/([\\.\w$@-]*)$/);
          const token = m ? m[1] : '';
          let fill = cands[0];
          if (cands.length > 1) {
            let prefix = cands[0];
            for (const c of cands) {
              let i = 0;
              while (i < prefix.length && i < c.length && prefix[i].toLowerCase() === c[i].toLowerCase()) i++;
              prefix = prefix.slice(0, i);
            }
            fill = prefix.length > token.length ? prefix : token;
          }
          setInput(input.slice(0, input.length - token.length) + fill);
        }
        return;
      }
      handleTabPress(e);
      return;
    }

    if (e.key === 'Escape') {
      if (activeTabCandidates.length > 0) {
        setActiveTabCandidates([]);
        lastTabCandidatesRef.current = [];
        e.preventDefault();
        return;
      }
    }

    if (e.key === 'Enter') {
      if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && isAgentActive) {
        // Alt+Enter: Toggle deterministic CLI Direct / AI Parse route & persist preference for this input
        e.preventDefault();
        const trimmed = input.trim();
        const subCli = replSessionRef.current
          ? replDialectToSubCli(replSessionRef.current.dialect)
          : detectSubCliKind(undefined, undefined);
        const currentlyAi =
          intentRouteOverride === 'force_ai'
            ? true
            : intentRouteOverride === 'force_cli'
            ? false
            : resolveEffectiveAiIntent(trimmed, session.type, isSwitch, subCli);
        const nextOverride: 'force_cli' | 'force_ai' = currentlyAi ? 'force_cli' : 'force_ai';
        if (trimmed) {
          recordLearnedIntentRoute(
            trimmed,
            nextOverride === 'force_ai' ? 'ai' : 'cli',
            isSwitch,
            subCli
          );
        }
        setIntentRouteOverride(nextOverride);
        return;
      }
      if (e.shiftKey) {
        // Shift+Enter: Insert newline for multiline natural language queries or scripts
        e.preventDefault();
        const target = e.currentTarget as HTMLTextAreaElement;
        const start = target.selectionStart ?? input.length;
        const end = target.selectionEnd ?? input.length;
        const nextVal = input.slice(0, start) + '\n' + input.slice(end);
        setInput(nextVal);
        setIsHistoryBrowsing(false);
        setGhostListIdx(-1);
        setGhostListManualOpen(false);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.selectionStart = start + 1;
            inputRef.current.selectionEnd = start + 1;
          }
        }, 0);
        return;
      }
      e.preventDefault();
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      setActiveTabCandidates([]);
      setGhostListIdx(-1);
      setGhostListDismissed(false);
      setGhostListManualOpen(false);
      setIsHistoryBrowsing(false);
      handleSubmit();
      return;
    } else if (e.key === 'ArrowUp') {
      if (isUnifiedStdinPassthrough) {
        return;
      }
      if (isReplIdle) {
        // Smart REPL: per-dialect statement history (allow normal multiline cursor movement if not on first line)
        const el = inputRef.current;
        if (el && input.includes('\n')) {
          const caret = el.selectionStart ?? 0;
          if (input.slice(0, caret).includes('\n')) {
            return;
          }
        }
        e.preventDefault();
        const hist = replHistoryRef.current;
        if (hist.length === 0) return;
        if (replHistoryIndexRef.current < 0 || replHistoryIndexRef.current > hist.length) {
          replHistoryIndexRef.current = hist.length;
        }
        if (replHistoryIndexRef.current === hist.length) {
          draftInputRef.current = input;
        }
        replHistoryIndexRef.current = Math.max(0, replHistoryIndexRef.current - 1);
        const nextStmt = hist[replHistoryIndexRef.current] || '';
        setInput(nextStmt);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.setSelectionRange(nextStmt.length, nextStmt.length);
          }
        }, 0);
        return;
      }
      e.preventDefault();
      setActiveTabCandidates([]);
      const total = historyRef.current.length;
      if (total === 0) return;
      setIsHistoryBrowsing(true);
      setGhostListIdx(-1);
      setGhostListManualOpen(false);
      if (historyIndexRef.current < 0 || historyIndexRef.current > total) {
        historyIndexRef.current = total;
      }
      if (historyIndexRef.current === total) {
        draftInputRef.current = input;
      }
      const nextIdx = Math.max(0, historyIndexRef.current - 1);
      historyIndexRef.current = nextIdx;
      const nextCmd = historyRef.current[nextIdx] || '';
      setInput(nextCmd);
      setTimeout(() => {
        if (inputRef.current) {
          inputRef.current.setSelectionRange(nextCmd.length, nextCmd.length);
        }
      }, 0);
    } else if (e.key === 'ArrowDown') {
      if (isUnifiedStdinPassthrough) {
        return;
      }
      if (isReplIdle) {
        const el = inputRef.current;
        if (el && input.includes('\n')) {
          const caret = el.selectionEnd ?? input.length;
          if (input.slice(caret).includes('\n')) {
            return;
          }
        }
        e.preventDefault();
        const hist = replHistoryRef.current;
        let nextStmt = '';
        if (replHistoryIndexRef.current >= 0 && replHistoryIndexRef.current < hist.length - 1) {
          replHistoryIndexRef.current += 1;
          nextStmt = hist[replHistoryIndexRef.current] || '';
        } else {
          replHistoryIndexRef.current = hist.length;
          nextStmt = draftInputRef.current || '';
        }
        setInput(nextStmt);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.setSelectionRange(nextStmt.length, nextStmt.length);
          }
        }, 0);
        return;
      }
      e.preventDefault();
      setActiveTabCandidates([]);
      const total = historyRef.current.length;
      if (total === 0) return;
      if (historyIndexRef.current < total - 1) {
        historyIndexRef.current += 1;
        const nextCmd = historyRef.current[historyIndexRef.current] || '';
        setInput(nextCmd);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.setSelectionRange(nextCmd.length, nextCmd.length);
            if (inputRef.current.tagName === 'TEXTAREA') {
              inputRef.current.style.height = 'auto';
              inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 192)}px`;
            }
          }
        }, 0);
      } else if (isHistoryBrowsing && historyIndexRef.current < total) {
        historyIndexRef.current = total;
        const restored = draftInputRef.current || '';
        setInput(restored);
        setTimeout(() => {
          inputRef.current?.setSelectionRange(restored.length, restored.length);
        }, 0);
      }
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')) {
      // If there is any active text selection in terminal window or in input textarea,
      // allow native clipboard copy to take effect without sending SIGINT or clearing input!
      const winSel = window.getSelection()?.toString() || '';
      const inputEl = inputRef.current;
      const hasInputSel = inputEl && inputEl.selectionStart !== inputEl.selectionEnd;
      if (winSel || hasInputSel) {
        return;
      }
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      setActiveTabCandidates([]);
      setGhostListIdx(-1);
      setGhostListDismissed(false);
      setGhostListManualOpen(false);
      setIsHistoryBrowsing(false);
      if (
        loginPromptStage === 'need_user' ||
        loginPromptStage === 'need_password' ||
        loginPromptStage === 'need_totp' ||
        loginPromptStage === 'need_setup_input'
      ) {
        e.preventDefault();
        e.stopPropagation();
        setInput('');
        setBlocks((prev) => [
          ...prev,
          {
            id: `cancelled-login-${Date.now()}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: '^C',
              promptPrefix:
                loginPromptStage === 'need_setup_input' || loginPromptStage === 'need_totp'
                  ? (setupPromptLabel || getFormattedPrompt())
                  : getFormattedPrompt(),
              isAiIntent: false,
            },
          },
        ]);
        // Exit login/password prompt stage cleanly on Ctrl+C (matching OpenSSH behavior):
        // if already connected, immediately return to the active shell prompt;
        // if not yet connected, abort the login handshake so the user is never trapped.
        setLoginPromptStage('idle');
        setSetupPromptLabel('');
        if (session.connectionStatus !== 'connected') {
          authAbortedRef.current = true;
          onUpdateSessionStatus?.('disconnected');
        }
        scrollToBottom(true);
        return;
      }
      if (replSessionRef.current) {
        e.preventDefault();
        e.stopPropagation();
        handleReplCtrlC();
        return;
      }
      if (
        isExecuting ||
        isUnifiedStdinPassthrough ||
        isSubshellPasswordPrompt ||
        Boolean(subshellConfirmPrompt) ||
        isInteractivePromptWaiting ||
        Boolean(currentSubshellCmdRef.current)
      ) {
        const cancelId = runningExecutionIdRef.current || activeSubshellRef.current?.id || '';
        if (cancelId || (isUnifiedStdinPassthrough && unifiedPtyActiveRef.current)) {
          e.preventDefault();
          e.stopPropagation();
          handleCancelExecution(cancelId);
          return;
        }
      }
      if (input) {
        e.preventDefault();
        e.stopPropagation();
        setBlocks((prev) => [
          ...prev,
          {
            id: `cancelled-${Date.now()}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: `${input}^C`,
              promptPrefix: getFormattedPrompt(),
              isAiIntent: false,
            },
          },
        ]);
        setInput('');
        scrollToBottom(true);
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
      if (!input && (isUnifiedStdinPassthrough || isReplIdle)) {
        e.preventDefault();
        e.stopPropagation();
        invoke('unified_pty_write_stdin', { sessionId: session.id, data: '\x04' }).catch(ignoreNonFatal('AgentStreamView'));
        return;
      }
      if (!input && activeSubshellRef.current) {
        e.preventDefault();
        e.stopPropagation();
        invoke('write_pty', { id: activeSubshellRef.current.id, data: '\x04' }).catch(ignoreNonFatal('AgentStreamView'));
        return;
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'l' || e.key === 'L')) {
      e.preventDefault();
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      handleClearHistory();
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'e' || e.key === 'E')) {
      // Shortcut Ctrl+E: extend selection to end of buffer or jump cursor to end of input line
      const sel = window.getSelection();
      const hasTerminalSel = sel && !sel.isCollapsed && scrollContainerRef.current?.contains(sel.anchorNode);
      if (hasTerminalSel && scrollContainerRef.current) {
        e.preventDefault();
        e.stopPropagation();
        extendSelectionToEnd(scrollContainerRef.current, e.shiftKey);
        return;
      }
      if (inputRef.current) {
        e.preventDefault();
        const start = e.shiftKey ? (inputRef.current.selectionStart ?? 0) : input.length;
        inputRef.current.setSelectionRange(start, input.length);
        return;
      }
    } else if (e.shiftKey && e.key === 'End') {
      // Shortcut Shift+End / Ctrl+Shift+End: extend terminal selection to block/buffer end
      const sel = window.getSelection();
      const hasTerminalSel = sel && !sel.isCollapsed && scrollContainerRef.current?.contains(sel.anchorNode);
      if (hasTerminalSel && scrollContainerRef.current) {
        e.preventDefault();
        e.stopPropagation();
        extendSelectionToEnd(scrollContainerRef.current, e.ctrlKey);
        return;
      }
    } else if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      (e.key === 'i' || e.key === 'I' || e.code === 'KeyI')
    ) {
      e.preventDefault();
      e.stopPropagation();
      onToggleAgent?.();
    }
  };
}
