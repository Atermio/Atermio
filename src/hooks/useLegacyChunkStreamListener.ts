import { useCallback, useEffect, useRef } from 'react';
import type { StreamBlock } from '../types';
import { mergeStreamOutputChunks } from '../utils/streamChunkMerger';
import { useTauriEvent } from './useTauriEvent';

export interface UseLegacyChunkStreamListenerOptions {
  isSwitchRef: React.MutableRefObject<boolean>;
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  setIsRemoteSwitch: React.Dispatch<React.SetStateAction<boolean>>;
}

/**
 * Listens for legacy streaming command output (`command-output-chunk`) via race-free
 * `useTauriEvent`, using microtask first-chunk flush + rAF debouncing to prevent flicker.
 */
export function useLegacyChunkStreamListener({
  isSwitchRef,
  setBlocks,
  setIsRemoteSwitch,
}: UseLegacyChunkStreamListenerOptions): void {
  const pendingChunksRef = useRef<Record<string, string[]>>({});
  const inPlaceLineStateRef = useRef<Record<string, boolean>>({});
  const seenFirstFlushRef = useRef<Set<string>>(new Set());
  const rafIdRef = useRef<number | null>(null);

  const flushChunks = useCallback(() => {
    rafIdRef.current = null;
    const pendingChunks = pendingChunksRef.current;
    const entries = Object.entries(pendingChunks);
    if (entries.length === 0) return;

    const batchMap = new Map<string, string[]>();
    for (const [id, lines] of entries) {
      if (lines.length > 0) {
        batchMap.set(id, [...lines]);
      }
    }
    for (const key of Object.keys(pendingChunks)) {
      delete pendingChunks[key];
    }
    if (batchMap.size === 0) return;

    let detectedRemoteSwitch = false;
    setBlocks((prev) =>
      prev.map((b) => {
        if (b.type !== 'command_output' || b.data.status !== 'running') return b;
        const rawBatch = batchMap.get(b.id);
        if (!rawBatch || rawBatch.length === 0) return b;

        const merged = mergeStreamOutputChunks(
          {
            output: b.data.output || '',
            lastWasCr: Boolean(inPlaceLineStateRef.current[b.id]),
            awaitingInlinePrompt: Boolean(b.data.awaitingInlinePrompt),
          },
          rawBatch,
          isSwitchRef.current
        );
        if (merged.detectedRemoteSwitch) {
          detectedRemoteSwitch = true;
        }
        inPlaceLineStateRef.current[b.id] = merged.lastWasCr;
        return {
          ...b,
          data: {
            ...b.data,
            output: merged.output,
            awaitingInlinePrompt: merged.awaitingInlinePrompt,
          },
        };
      })
    );
    if (detectedRemoteSwitch) {
      setIsRemoteSwitch(true);
    }
  }, [isSwitchRef, setBlocks, setIsRemoteSwitch]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  useTauriEvent<{ execution_id: string; line: string }>(
    'command-output-chunk',
    (payload) => {
      const { execution_id, line } = payload;
      if (!execution_id) return;

      const seenFirstFlush = seenFirstFlushRef.current;
      const isFirstForExec = !seenFirstFlush.has(execution_id);
      if (!pendingChunksRef.current[execution_id]) {
        pendingChunksRef.current[execution_id] = [];
      }
      pendingChunksRef.current[execution_id].push(line);

      if (isFirstForExec) {
        // Flush the very first batch in a microtask (0ms) instead of waiting up to 16.7ms for rAF
        seenFirstFlush.add(execution_id);
        if (seenFirstFlush.size > 64) {
          const oldest = seenFirstFlush.values().next().value;
          if (oldest) seenFirstFlush.delete(oldest);
        }
        queueMicrotask(flushChunks);
      } else if (rafIdRef.current === null) {
        rafIdRef.current = requestAnimationFrame(flushChunks);
      }
    },
    { scope: 'useLegacyChunkStreamListener' }
  );
}
