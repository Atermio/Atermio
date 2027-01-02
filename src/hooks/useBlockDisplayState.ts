import { useState, useCallback, useMemo } from 'react';
import type { StreamBlock } from '../types';
import {
  DEFAULT_VISIBLE_BLOCKS,
  computeBlockWindow,
  findLastBlockTypeIndices,
} from '../utils/blockWindow';

interface UseBlockDisplayStateOptions {
  blocks: StreamBlock[];
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  scrollToBottom: (force?: boolean) => void;
  syncLastScrollTop: (top: number) => void;
  showAiProcess?: boolean;
}

/**
 * Manages progressive DOM block windowing (preserving scroll anchor on expansion),
 * per-block and batch output folding, and O(1) trailing block-type index tracking.
 */
export function useBlockDisplayState(opts: UseBlockDisplayStateOptions) {
  const {
    blocks,
    setBlocks,
    scrollContainerRef,
    scrollToBottom,
    syncLastScrollTop,
    showAiProcess = true,
  } = opts;

  const [collapsedOutputBlocks, setCollapsedOutputBlocks] = useState<Record<string, boolean>>({});
  const [visibleBlockLimit, setVisibleBlockLimit] = useState<number>(DEFAULT_VISIBLE_BLOCKS);

  // Clear terminal stream history and reset progressive windowing
  const handleClearHistory = useCallback(() => {
    setBlocks([]);
    setCollapsedOutputBlocks({});
    setVisibleBlockLimit(DEFAULT_VISIBLE_BLOCKS);
    scrollToBottom(true);
  }, [scrollToBottom, setBlocks]);

  const expandVisibleBlocks = useCallback(
    (delta: number | 'all') => {
      const el = scrollContainerRef.current;
      const prevHeight = el ? el.scrollHeight : 0;
      const prevTop = el ? el.scrollTop : 0;
      setVisibleBlockLimit((prev) =>
        delta === 'all' ? Number.MAX_SAFE_INTEGER : prev + delta
      );
      if (el) {
        requestAnimationFrame(() => {
          const nextEl = scrollContainerRef.current;
          if (!nextEl) return;
          const growth = nextEl.scrollHeight - prevHeight;
          if (growth > 0) {
            nextEl.scrollTop = prevTop + growth;
            syncLastScrollTop(nextEl.scrollTop);
          }
        });
      }
    },
    [scrollContainerRef, syncLastScrollTop]
  );

  const lastBlockIndices = useMemo(() => findLastBlockTypeIndices(blocks), [blocks]);
  const visibleBlockWindow = useMemo(
    () => computeBlockWindow(blocks.length, visibleBlockLimit),
    [blocks.length, visibleBlockLimit]
  );

  // Foldable finished command output block IDs for per-block & right-click batch folding
  const foldableOutputBlockIds = useMemo(() => {
    const ids: string[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (
        b &&
        b.type === 'command_output' &&
        b.data &&
        !b.data.bannerInfo &&
        b.data.status !== 'running' &&
        typeof b.data.output === 'string' &&
        b.data.output.trim().length > 0
      ) {
        ids.push(b.id);
      }
    }
    return ids;
  }, [blocks]);

  const collapsedFoldableCount = useMemo(
    () => foldableOutputBlockIds.filter((id) => Boolean(collapsedOutputBlocks[id])).length,
    [foldableOutputBlockIds, collapsedOutputBlocks]
  );
  const allOutputsCollapsed =
    foldableOutputBlockIds.length > 0 && collapsedFoldableCount === foldableOutputBlockIds.length;
  const hasCollapsedOutputs = collapsedFoldableCount > 0;

  const toggleBlockCollapse = useCallback(
    (blockId: string) => {
      setCollapsedOutputBlocks((prev) => {
        if (blockId in prev) {
          return { ...prev, [blockId]: !prev[blockId] };
        }
        // Respect implicit auto-folding of completed AI intermediate steps when `showAiProcess` is false
        let implicitCollapsed = false;
        if (!showAiProcess) {
          const idx = blocks.findIndex((b) => b && b.id === blockId);
          if (idx > 0) {
            const cur = blocks[idx];
            const prevBlk = blocks[idx - 1];
            implicitCollapsed = Boolean(
              cur?.type === 'command_output' &&
                cur.data?.status !== 'running' &&
                cur.data?.status !== 'error' &&
                prevBlk?.type === 'user_prompt' &&
                prevBlk.data?.isAiExecutedCmd
            );
          }
        }
        return { ...prev, [blockId]: !implicitCollapsed };
      });
    },
    [blocks, showAiProcess]
  );

  const handleCollapseAllOutputs = useCallback(() => {
    setCollapsedOutputBlocks((prev) => {
      const next: Record<string, boolean> = { ...prev };
      for (const id of foldableOutputBlockIds) {
        next[id] = true;
      }
      return next;
    });
  }, [foldableOutputBlockIds]);

  const handleExpandAllOutputs = useCallback(() => {
    setCollapsedOutputBlocks({});
  }, []);

  return {
    collapsedOutputBlocks,
    visibleBlockWindow,
    lastBlockIndices,
    foldableOutputBlockIds,
    allOutputsCollapsed,
    hasCollapsedOutputs,
    handleClearHistory,
    expandVisibleBlocks,
    toggleBlockCollapse,
    handleCollapseAllOutputs,
    handleExpandAllOutputs,
  };
}
