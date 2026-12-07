import { describe, it, expect } from 'vitest';
import {
  computeVirtualRange,
  estimateBlockHeight,
  VIRTUALIZE_BLOCK_THRESHOLD,
} from '../useVirtualBlockWindow';
import type { StreamBlock } from '../../types';

describe('useVirtualBlockWindow (dynamic-height virtual scrolling)', () => {
  it('bypasses virtualization below threshold to avoid spacer overhead', () => {
    const res = computeVirtualRange({
      count: VIRTUALIZE_BLOCK_THRESHOLD,
      getHeight: () => 80,
      scrollTop: 0,
      viewportHeight: 600,
    });
    expect(res.virtualized).toBe(false);
    expect(res.renderStart).toBe(0);
    expect(res.renderEnd).toBe(VIRTUALIZE_BLOCK_THRESHOLD);
    expect(res.topSpacerPx).toBe(0);
    expect(res.bottomSpacerPx).toBe(0);
  });

  it('slices 2,000 dynamic-height blocks into a bounded viewport window with accurate spacers', () => {
    const heights = Array.from({ length: 2000 }, (_, i) => (i % 3 === 0 ? 140 : 40));
    const totalHeight = heights.reduce((a, b) => a + b, 0);

    // Scroll to the middle (~50,000px down)
    const mid = computeVirtualRange({
      count: heights.length,
      getHeight: (i) => heights[i],
      scrollTop: 50_000,
      viewportHeight: 700,
      overscanPx: 400,
    });

    expect(mid.virtualized).toBe(true);
    expect(mid.totalHeightPx).toBe(totalHeight);
    expect(mid.renderEnd - mid.renderStart).toBeLessThan(40);
    expect(mid.topSpacerPx).toBeGreaterThan(45_000);
    expect(mid.bottomSpacerPx).toBeGreaterThan(45_000);

    // Sum of topSpacer + rendered heights + bottomSpacer must match totalHeightPx exactly
    let renderedPx = 0;
    for (let i = mid.renderStart; i < mid.renderEnd; i++) {
      renderedPx += heights[i];
    }
    expect(mid.topSpacerPx + renderedPx + mid.bottomSpacerPx).toBe(totalHeight);
  });

  it('reaches the very last block seamlessly when scrolled to bottom', () => {
    const count = 500;
    const itemHeight = 100;
    const res = computeVirtualRange({
      count,
      getHeight: () => itemHeight,
      scrollTop: count * itemHeight - 600,
      viewportHeight: 600,
      overscanPx: 300,
    });
    expect(res.virtualized).toBe(true);
    expect(res.renderEnd).toBe(count);
    expect(res.bottomSpacerPx).toBe(0);
    expect(res.renderStart).toBeGreaterThan(480);
  });

  it('estimates sensible default heights per block type and collapse state', () => {
    const promptBlock: StreamBlock = {
      id: 'p1',
      type: 'user_prompt',
      timestamp: 0,
      data: { promptText: 'ls -la' },
    };
    const bigOutput: StreamBlock = {
      id: 'o1',
      type: 'command_output',
      timestamp: 0,
      data: { output: Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') },
    };
    expect(estimateBlockHeight(promptBlock, false)).toBeLessThan(60);
    expect(estimateBlockHeight(bigOutput, false)).toBeGreaterThan(300);
    expect(estimateBlockHeight(bigOutput, true)).toBe(38);
  });
});
