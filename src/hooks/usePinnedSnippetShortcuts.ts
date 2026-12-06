import { useEffect, useState } from 'react';
import type { Session, Snippet } from '../types';
import {
  getPinnedSnippets,
  isPinnedBarCollapsed,
  OPEN_SNIPPETS_MODAL_EVENT,
  PINNED_SNIPPETS_UPDATED_EVENT,
} from '../utils/pinnedSnippets';
import { GHOST_SOURCES_UPDATED_EVENT } from '../utils/ghostTemplates';

interface UsePinnedSnippetShortcutsOptions {
  activeSessionId: string;
  activeSessions: Session[];
  anyModalOpen: boolean;
  onOpenSnippetsModal: () => void;
}

/**
 * Manages the pinned quick-command snippets bar state and global keyboard shortcuts:
 * - `Alt + 1..9`: execute snippet immediately on active terminal
 * - `Alt + Shift + 1..9`: insert snippet into active terminal input without executing
 */
export function usePinnedSnippetShortcuts({
  activeSessionId,
  activeSessions,
  anyModalOpen,
  onOpenSnippetsModal,
}: UsePinnedSnippetShortcutsOptions) {
  const [pinnedSnippets, setPinnedSnippets] = useState<Snippet[]>(() => getPinnedSnippets());
  const [pinnedBarCollapsed, setPinnedBarCollapsedState] = useState<boolean>(() =>
    isPinnedBarCollapsed()
  );

  useEffect(() => {
    const syncPinned = () => {
      setPinnedSnippets(getPinnedSnippets());
      setPinnedBarCollapsedState(isPinnedBarCollapsed());
    };
    const openSnippets = () => onOpenSnippetsModal();
    window.addEventListener(PINNED_SNIPPETS_UPDATED_EVENT, syncPinned);
    window.addEventListener(GHOST_SOURCES_UPDATED_EVENT, syncPinned);
    window.addEventListener(OPEN_SNIPPETS_MODAL_EVENT, openSnippets);
    window.addEventListener('storage', syncPinned);
    return () => {
      window.removeEventListener(PINNED_SNIPPETS_UPDATED_EVENT, syncPinned);
      window.removeEventListener(GHOST_SOURCES_UPDATED_EVENT, syncPinned);
      window.removeEventListener(OPEN_SNIPPETS_MODAL_EVENT, openSnippets);
      window.removeEventListener('storage', syncPinned);
    };
  }, [onOpenSnippetsModal]);

  useEffect(() => {
    if (pinnedSnippets.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (!/^Digit[1-9]$/.test(e.code)) return;
      if (anyModalOpen) return;

      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl) {
        const tag = activeEl.tagName;
        const isFormControl =
          tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl.isContentEditable;
        const isTerminalControl =
          activeEl.dataset.terminalInput === 'true' ||
          activeEl.classList.contains('xterm-helper-textarea');
        if (isFormControl && !isTerminalControl) return;
      }

      const slotIdx = parseInt(e.code.charAt(5), 10) - 1;
      const snippet = pinnedSnippets[slotIdx];
      if (!snippet || !activeSessionId) return;

      const currentSession = activeSessions.find((s) => s.id === activeSessionId);
      if (
        !currentSession ||
        currentSession.type === 'rdp' ||
        currentSession.type === 'vnc' ||
        currentSession.type === 'spice' ||
        currentSession.type === 'x11'
      ) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      if (e.shiftKey) {
        window.dispatchEvent(
          new CustomEvent('aiterminal-insert-command', {
            detail: { command: snippet.command, targetSessionId: activeSessionId },
          })
        );
      } else {
        window.dispatchEvent(
          new CustomEvent('aiterminal-broadcast-command', {
            detail: {
              commandsBySessionId: { [activeSessionId]: snippet.command },
            },
          })
        );
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pinnedSnippets, activeSessionId, activeSessions, anyModalOpen]);

  return {
    pinnedSnippets,
    setPinnedSnippets,
    pinnedBarCollapsed,
    setPinnedBarCollapsedState,
  };
}
