import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { StreamBlock } from '../types';
import { cleanPagerLine, isPagerMarker } from '../utils/terminalColorizer';

interface UseSwitchPagerOptions {
  sessionId: string;
  isActive: boolean;
  isViewSelected: boolean;
  isExecuting: boolean;
  isSwitch: boolean;
  isInteractivePromptWaiting: boolean;
  blocks: StreamBlock[];
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  runningExecutionIdRef: React.MutableRefObject<string | null>;
  setShowPendingBar: React.Dispatch<React.SetStateAction<boolean>>;
}

/**
 * Manages network switch pagination (`---- More ----` / `--More--`), including
 * continuous 'Show All' auto-paging, Space/Enter single-page stepping, immediate
 * Q/C/Ctrl+C abort with marker stripping, and tab-scoped global keyboard capture.
 */
export function useSwitchPager(opts: UseSwitchPagerOptions) {
  const {
    sessionId,
    isActive,
    isViewSelected,
    isExecuting,
    isSwitch,
    isInteractivePromptWaiting,
    blocks,
    setBlocks,
    runningExecutionIdRef,
    setShowPendingBar,
  } = opts;

  const [hasPagerTriggered, setHasPagerTriggered] = useState<boolean>(false);
  const [isAutoPagingAll, setIsAutoPagingAll] = useState<boolean>(false);
  const isAutoPagingAllRef = useRef<boolean>(false);

  useEffect(() => {
    isAutoPagingAllRef.current = isAutoPagingAll;
  }, [isAutoPagingAll]);

  // Real-time detection of switch pagination pause (`---- More ----` / `--More--`)
  const isPagerPaused = useMemo(() => {
    if (!isExecuting || !isSwitch) return false;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.type === 'command_output' && b.data.status === 'running') {
        const out = (b.data.output || '').trimEnd();
        const lastLine = out.split('\n').pop()?.trim() || '';
        return (
          lastLine.includes('---- More') ||
          lastLine.includes('--More--') ||
          out.endsWith('---- More ----') ||
          out.endsWith('--More--')
        );
      }
    }
    return false;
  }, [isExecuting, isSwitch, blocks]);

  useEffect(() => {
    if (isPagerPaused && !hasPagerTriggered) {
      setHasPagerTriggered(true);
    }
  }, [isPagerPaused, hasPagerTriggered]);

  // Keep pager mode active continuously while paginated command is running to prevent prompt bar height jitter
  const isPagerActive = isExecuting && isSwitch && (hasPagerTriggered || isPagerPaused);

  // Turn off auto-paging and reset pager trigger whenever execution finishes or stops
  useEffect(() => {
    if (!isExecuting) {
      setHasPagerTriggered(false);
      setIsAutoPagingAll(false);
      isAutoPagingAllRef.current = false;
    }
  }, [isExecuting]);

  const handleAutoPageAll = useCallback(() => {
    setIsAutoPagingAll(true);
    isAutoPagingAllRef.current = true;
    invoke('send_telnet_input', { sessionId, input: 'AUTO_PAGE_ALL' }).catch((err) =>
      console.warn('Failed sending AUTO_PAGE_ALL to switch session:', err)
    );
  }, [sessionId]);

  const handleStopAutoPage = useCallback(() => {
    setIsAutoPagingAll(false);
    isAutoPagingAllRef.current = false;
    invoke('send_telnet_input', { sessionId, input: 'STOP_AUTO_PAGE' }).catch((err) =>
      console.warn('Failed sending STOP_AUTO_PAGE to switch session:', err)
    );
  }, [sessionId]);

  // Automatically advance to the next page when pager pauses during 'Show All'
  useEffect(() => {
    if (isPagerPaused && isAutoPagingAllRef.current) {
      const timer = setTimeout(() => {
        if (isAutoPagingAllRef.current && isPagerPaused) {
          invoke('send_telnet_input', { sessionId, input: 'AUTO_PAGE_ALL' }).catch(() => {
            setIsAutoPagingAll(false);
            isAutoPagingAllRef.current = false;
          });
        }
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [isPagerPaused, isAutoPagingAll, sessionId]);

  // Advance one page (' ') or one line ('\r') while stripping trailing pager markers cleanly
  const handlePagerAdvance = useCallback(
    (keyInput: ' ' | '\r') => {
      handleStopAutoPage();
      const blockId = runningExecutionIdRef.current;
      if (blockId && isSwitch) {
        setBlocks((prev) =>
          prev.map((b) => {
            if (b.id !== blockId || b.type !== 'command_output') return b;
            const raw = b.data.output || '';
            const lines = raw.split('\n');
            while (lines.length > 0) {
              const t = lines[lines.length - 1].trim();
              if (t === '' || isPagerMarker(t)) {
                lines.pop();
              } else {
                break;
              }
            }
            return { ...b, data: { ...b.data, output: lines.join('\n') } };
          })
        );
      }
      invoke('send_telnet_input', { sessionId, input: keyInput }).catch((err) =>
        console.warn('Failed advancing switch pager:', err)
      );
    },
    [handleStopAutoPage, isSwitch, runningExecutionIdRef, sessionId, setBlocks]
  );

  // Immediately abort pagination and terminate switch command without trailing More or ^C
  const handleStopSwitchPager = useCallback(async () => {
    handleStopAutoPage();
    setHasPagerTriggered(false);
    setShowPendingBar(false);
    const blockId = runningExecutionIdRef.current;

    if (blockId && isSwitch) {
      setBlocks((prev) =>
        prev.map((b) => {
          if (b.id !== blockId || b.type !== 'command_output') return b;
          const raw = b.data.output || '';
          const cleaned = raw
            .split('\n')
            .map((l: string) => cleanPagerLine(l))
            .filter((l: string) => {
              const t = l.trim();
              return t !== '^C' && !t.startsWith('^C') && !isPagerMarker(t);
            })
            .join('\n')
            .replace(/\n?\^C$/, '')
            .trimEnd();
          return {
            ...b,
            data: {
              ...b.data,
              output: cleaned,
            },
          };
        })
      );
    }

    if (sessionId && isSwitch) {
      try {
        await invoke('send_telnet_input', { sessionId, input: 'PAGER_STOP' });
      } catch (err) {
        console.warn('Stop pager error:', err);
      }
    }
  }, [sessionId, isSwitch, handleStopAutoPage, runningExecutionIdRef, setBlocks, setShowPendingBar]);

  // Tab-isolated global keyboard capture while pager is active
  useEffect(() => {
    if (!isActive || !isViewSelected || !isPagerActive || isInteractivePromptWaiting) return;
    const handlePagerKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')) {
        const winSel = window.getSelection()?.toString() || '';
        if (winSel) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        handleStopSwitchPager();
        return;
      }
      if (e.key === 'q' || e.key === 'Q' || e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        e.stopPropagation();
        handleStopSwitchPager();
        return;
      }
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
      if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        if (isAutoPagingAllRef.current) {
          handleStopAutoPage();
        } else {
          handleAutoPageAll();
        }
      }
    };
    window.addEventListener('keydown', handlePagerKey, true);
    return () => window.removeEventListener('keydown', handlePagerKey, true);
  }, [
    isActive,
    isViewSelected,
    isPagerActive,
    isInteractivePromptWaiting,
    handleStopSwitchPager,
    handlePagerAdvance,
    handleAutoPageAll,
    handleStopAutoPage,
  ]);

  return {
    hasPagerTriggered,
    setHasPagerTriggered,
    isPagerPaused,
    isPagerActive,
    isAutoPagingAll,
    isAutoPagingAllRef,
    handleAutoPageAll,
    handleStopAutoPage,
    handlePagerAdvance,
    handleStopSwitchPager,
  };
}
