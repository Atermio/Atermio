export const DEFAULT_VISIBLE_BLOCKS = 120;
export const BLOCK_WINDOW_STEP = 100;

export interface BlockWindowSlice {
  startIdx: number;
  hiddenCount: number;
}

/**
 * Computes the visible tail window of historical stream blocks so long multi-hour ops sessions
 * stay fast (bounded DOM nodes) while keeping all older blocks instantly expandable on demand.
 */
export function computeBlockWindow(totalBlocks: number, visibleLimit: number): BlockWindowSlice {
  const safeTotal = Math.max(0, Math.floor(totalBlocks));
  const safeLimit = Math.max(1, Math.floor(visibleLimit));
  if (safeTotal <= safeLimit) {
    return { startIdx: 0, hiddenCount: 0 };
  }
  const startIdx = safeTotal - safeLimit;
  return { startIdx, hiddenCount: startIdx };
}

export interface LastBlockTypeIndices {
  lastReviewIndex: number;
  lastApprovalIndex: number;
  lastPromptIndex: number;
}

/**
 * Single backwards pass to locate the latest `ai_review`, `ai_approval`, and `user_prompt` block
 * indices without allocating intermediate `.map()` arrays on every render.
 */
export function findLastBlockTypeIndices(
  blocks: ReadonlyArray<{ type?: string } | null | undefined>
): LastBlockTypeIndices {
  let lastReviewIndex = -1;
  let lastApprovalIndex = -1;
  let lastPromptIndex = -1;

  for (let i = blocks.length - 1; i >= 0; i--) {
    const t = blocks[i]?.type;
    if (lastReviewIndex === -1 && t === 'ai_review') {
      lastReviewIndex = i;
    } else if (lastApprovalIndex === -1 && t === 'ai_approval') {
      lastApprovalIndex = i;
    } else if (lastPromptIndex === -1 && t === 'user_prompt') {
      lastPromptIndex = i;
    }
    if (lastReviewIndex !== -1 && lastApprovalIndex !== -1 && lastPromptIndex !== -1) {
      break;
    }
  }

  return { lastReviewIndex, lastApprovalIndex, lastPromptIndex };
}
