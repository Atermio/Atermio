import { describe, expect, it } from 'vitest';
import {
  assignSessionToLeaf,
  computePaneUnsplitTransition,
  computeSessionCloseTransition,
  computeSplitLayout,
  createPresetSplitTree,
  describeSplitTree,
  equalizeSplitTree,
  findNeighborSessionId,
  getAutoSplitDirection,
  getSplitTreeSessionIds,
  pruneSplitTree,
  removeLeafBySessionId,
  replaceSessionInTree,
  splitLeafBySessionId,
  updateBranchRatio,
  type SplitNode,
} from '../splitTree';

function totalCoveredArea(root: SplitNode): number {
  const layout = computeSplitLayout(root);
  let sum = 0;
  for (const rect of layout.paneRectBySessionId.values()) {
    expect(rect.w).toBeGreaterThan(0);
    expect(rect.h).toBeGreaterThan(0);
    expect(rect.x).toBeGreaterThanOrEqual(-1e-6);
    expect(rect.y).toBeGreaterThanOrEqual(-1e-6);
    expect(rect.x + rect.w).toBeLessThanOrEqual(100 + 1e-6);
    expect(rect.y + rect.h).toBeLessThanOrEqual(100 + 1e-6);
    sum += rect.w * rect.h;
  }
  return sum;
}

describe('splitTree (unlimited Windows-Terminal-style BSP split engine)', () => {
  it('supports unlimited recursive splits in all four directions, halving only the target pane each time', () => {
    // 1 -> 2 (right): s1 (0..50), s2 (50..100)
    let tree: SplitNode | null = splitLeafBySessionId(null, 's1', 's2', 'right');
    let layout = computeSplitLayout(tree);
    expect(layout.leaves.map((l) => l.sessionId)).toEqual(['s1', 's2']);
    expect(layout.paneRectBySessionId.get('s1')).toEqual({ x: 0, y: 0, w: 50, h: 100 });
    expect(layout.paneRectBySessionId.get('s2')).toEqual({ x: 50, y: 0, w: 50, h: 100 });
    expect(layout.dividers).toHaveLength(1);

    // 2 -> 3 (split s2 down): s1 untouched, s2 top-right (50x50), s3 bottom-right (50x50)
    tree = splitLeafBySessionId(tree, 's2', 's3', 'down');
    layout = computeSplitLayout(tree);
    expect(layout.paneRectBySessionId.get('s1')).toEqual({ x: 0, y: 0, w: 50, h: 100 });
    expect(layout.paneRectBySessionId.get('s2')).toEqual({ x: 50, y: 0, w: 50, h: 50 });
    expect(layout.paneRectBySessionId.get('s3')).toEqual({ x: 50, y: 50, w: 50, h: 50 });

    // 3 -> 4 -> 5 -> 6 -> 7 -> 8 (exceeding the old 4-pane cap freely!)
    tree = splitLeafBySessionId(tree, 's3', 's4', 'left');
    tree = splitLeafBySessionId(tree, 's4', 's5', 'up');
    tree = splitLeafBySessionId(tree, 's1', 's6', 'down');
    tree = splitLeafBySessionId(tree, 's6', 's7', 'right');
    tree = splitLeafBySessionId(tree, 's7', 's8', 'down');

    layout = computeSplitLayout(tree);
    expect(layout.leaves).toHaveLength(8);
    expect(layout.dividers).toHaveLength(7);
    expect(totalCoveredArea(tree)).toBeCloseTo(10000, 5);

    // Verify exact halved rects on deeply nested panes
    expect(layout.paneRectBySessionId.get('s5')).toEqual({ x: 50, y: 50, w: 25, h: 25 });
    expect(layout.paneRectBySessionId.get('s4')).toEqual({ x: 50, y: 75, w: 25, h: 25 });
    expect(layout.paneRectBySessionId.get('s3')).toEqual({ x: 75, y: 50, w: 25, h: 50 });
    expect(layout.paneRectBySessionId.get('s7')).toEqual({ x: 25, y: 50, w: 25, h: 25 });
    expect(layout.paneRectBySessionId.get('s8')).toEqual({ x: 25, y: 75, w: 25, h: 25 });
    expect(describeSplitTree(tree)).toEqual({ kind: 'multi', paneCount: 8 });
  });

  it('collapses a closed pane into its immediate sibling without disturbing unrelated panes', () => {
    let tree: SplitNode | null = createPresetSplitTree('grid-4', ['s1', 's2', 's3', 's4'])!;
    // Split s4 into s4 | s5 -> 5 panes
    tree = splitLeafBySessionId(tree, 's4', 's5', 'right');
    expect(getSplitTreeSessionIds(tree)).toEqual(['s1', 's2', 's3', 's4', 's5']);
    expect(findNeighborSessionId(tree, 's5')).toBe('s4');

    // Close s5 -> s4 reclaims 100% of bottom-right quadrant; s1/s2/s3 stay untouched
    tree = removeLeafBySessionId(tree, 's5');
    expect(tree).not.toBeNull();
    const layout = computeSplitLayout(tree!);
    expect(layout.paneRectBySessionId.get('s1')).toEqual({ x: 0, y: 0, w: 50, h: 50 });
    expect(layout.paneRectBySessionId.get('s2')).toEqual({ x: 50, y: 0, w: 50, h: 50 });
    expect(layout.paneRectBySessionId.get('s3')).toEqual({ x: 0, y: 50, w: 50, h: 50 });
    expect(layout.paneRectBySessionId.get('s4')).toEqual({ x: 50, y: 50, w: 50, h: 50 });

    // Close panes down to 1 -> collapses to null (single-pane mode)
    tree = removeLeafBySessionId(tree, 's4');
    tree = removeLeafBySessionId(tree, 's3');
    tree = removeLeafBySessionId(tree, 's2');
    expect(tree).toBeNull();
  });

  it('resizes any nested branch divider independently and equalizes all ratios to 50%', () => {
    let tree: SplitNode | null = splitLeafBySessionId(null, 's1', 's2', 'right');
    tree = splitLeafBySessionId(tree, 's2', 's3', 'down');
    const initialLayout = computeSplitLayout(tree);
    expect(initialLayout.dividers).toHaveLength(2);

    const rootDivider = initialLayout.dividers[0];
    const nestedDivider = initialLayout.dividers[1];

    // Resize outer horizontal split to 30/70, nested vertical split to 70/30
    tree = updateBranchRatio(tree, rootDivider.branchId, 30)!;
    tree = updateBranchRatio(tree, nestedDivider.branchId, 70)!;
    const resized = computeSplitLayout(tree);

    expect(resized.paneRectBySessionId.get('s1')).toEqual({ x: 0, y: 0, w: 30, h: 100 });
    expect(resized.paneRectBySessionId.get('s2')).toEqual({ x: 30, y: 0, w: 70, h: 70 });
    expect(resized.paneRectBySessionId.get('s3')).toEqual({ x: 30, y: 70, w: 70, h: 30 });
    expect(totalCoveredArea(tree)).toBeCloseTo(10000, 5);

    // Equalize resets every nested branch to 50%
    tree = equalizeSplitTree(tree)!;
    const eq = computeSplitLayout(tree);
    expect(eq.paneRectBySessionId.get('s1')).toEqual({ x: 0, y: 0, w: 50, h: 100 });
    expect(eq.paneRectBySessionId.get('s2')).toEqual({ x: 50, y: 0, w: 50, h: 50 });
    expect(eq.paneRectBySessionId.get('s3')).toEqual({ x: 50, y: 50, w: 50, h: 50 });
  });

  it('swaps cleanly without duplicating session IDs and prunes closed tabs safely', () => {
    const tree = createPresetSplitTree('grid-4', ['s1', 's2', 's3', 's4'])!;
    const layout = computeSplitLayout(tree);
    const leaf1Id = layout.paneIdBySessionId.get('s1')!;

    // Swapping s1 with s4 keeps all 4 unique IDs
    const swapped = assignSessionToLeaf(tree, leaf1Id, 's4')!;
    expect(getSplitTreeSessionIds(swapped)).toEqual(['s4', 's2', 's3', 's1']);

    // Replacing s2 with an unopened tab s9
    const replaced = replaceSessionInTree(swapped, 's2', 's9')!;
    expect(getSplitTreeSessionIds(replaced)).toEqual(['s4', 's9', 's3', 's1']);

    // Pruning keeps only surviving sessions; collapses to null if <= 1 remains
    const prunedTwo = pruneSplitTree(replaced, new Set(['s4', 's1']));
    expect(prunedTwo).not.toBeNull();
    expect(getSplitTreeSessionIds(prunedTwo)).toEqual(['s4', 's1']);

    const prunedOne = pruneSplitTree(replaced, new Set(['s4']));
    expect(prunedOne).toBeNull();
  });

  it('chooses auto-split direction along the active pane longer pixel axis', () => {
    // 1600x900 full screen -> wider than tall -> right
    expect(getAutoSplitDirection({ x: 0, y: 0, w: 100, h: 100 }, 1600, 900)).toBe('right');
    // Narrow 25%-wide tall column (400x900) -> taller than wide -> down
    expect(getAutoSplitDirection({ x: 0, y: 0, w: 25, h: 100 }, 1600, 900)).toBe('down');
    // Wide short strip (1600x225) -> wider than tall -> right
    expect(getAutoSplitDirection({ x: 0, y: 75, w: 100, h: 25 }, 1600, 900)).toBe('right');
  });

  it('closes both the split pane and its underlying session tab while focusing the immediate sibling', () => {
    // 5-pane layout with 1 background tab (bg-1)
    let tree: SplitNode | null = createPresetSplitTree('grid-4', ['s1', 's2', 's3', 's4'])!;
    tree = splitLeafBySessionId(tree, 's4', 's5', 'right');
    const tabs = ['s1', 's2', 's3', 's4', 's5', 'bg-1'];

    // Closing focused pane s5 removes tab s5, collapses s5 into sibling s4, and focuses s4
    const t1 = computeSessionCloseTransition(tabs, tree, 's5', 's5');
    expect(t1.shouldResetToDefaultLocal).toBe(false);
    expect(t1.remainingSessionIds).toEqual(['s1', 's2', 's3', 's4', 'bg-1']);
    expect(t1.nextActiveSessionId).toBe('s4');
    expect(t1.nextSplitTree).not.toBeNull();
    expect(getSplitTreeSessionIds(t1.nextSplitTree)).toEqual(['s1', 's2', 's3', 's4']);
    expect(computeSplitLayout(t1.nextSplitTree!).paneRectBySessionId.get('s4')).toEqual({
      x: 50,
      y: 50,
      w: 50,
      h: 50,
    });

    // Closing an unfocused pane s2 while focused on s4 removes tab s2 and keeps focus on s4
    const t2 = computeSessionCloseTransition(t1.remainingSessionIds, t1.nextSplitTree, 's4', 's2');
    expect(t2.remainingSessionIds).toEqual(['s1', 's3', 's4', 'bg-1']);
    expect(t2.nextActiveSessionId).toBe('s4');
    expect(getSplitTreeSessionIds(t2.nextSplitTree)).toEqual(['s1', 's3', 's4']);

    // Closing down to 1 visible pane exits split mode cleanly without dropping background tabs
    const t3 = computeSessionCloseTransition(['s1', 's2', 'bg-1'], createPresetSplitTree('split-h', ['s1', 's2']), 's2', 's2');
    expect(t3.remainingSessionIds).toEqual(['s1', 'bg-1']);
    expect(t3.nextSplitTree).toBeNull();
    expect(t3.nextActiveSessionId).toBe('s1');

    // Closing the very last session requests reset to a fresh default local terminal
    const tLast = computeSessionCloseTransition(['s1'], null, 's1', 's1');
    expect(tLast.shouldResetToDefaultLocal).toBe(true);
    expect(tLast.remainingSessionIds).toEqual([]);
    expect(tLast.nextSplitTree).toBeNull();
    expect(tLast.nextActiveSessionId).toBeNull();
  });

  it('unsplits a pane without closing its underlying session tab and focuses neighbor when needed', () => {
    // 3-pane split: s1 | (s2 / s3)
    let tree: SplitNode | null = splitLeafBySessionId(null, 's1', 's2', 'right');
    tree = splitLeafBySessionId(tree, 's2', 's3', 'down');

    // Unsplitting focused pane s2 collapses s2 into sibling s3 and focuses s3
    const u1 = computePaneUnsplitTransition(tree, 's2', 's2');
    expect(u1.nextSplitTree).not.toBeNull();
    expect(getSplitTreeSessionIds(u1.nextSplitTree)).toEqual(['s1', 's3']);
    expect(u1.nextActiveSessionId).toBe('s3');
    expect(computeSplitLayout(u1.nextSplitTree!).paneRectBySessionId.get('s3')).toEqual({
      x: 50,
      y: 0,
      w: 50,
      h: 100,
    });

    // Unsplitting an unfocused pane s3 while focused on s1 exits split mode cleanly and preserves s1 focus
    const u2 = computePaneUnsplitTransition(u1.nextSplitTree, 's1', 's3');
    expect(u2.nextSplitTree).toBeNull();
    expect(u2.nextActiveSessionId).toBe('s1');

    // Unsplitting focused pane in 2-pane split exits split mode and focuses remaining neighbor
    const u3 = computePaneUnsplitTransition(u1.nextSplitTree, 's3', 's3');
    expect(u3.nextSplitTree).toBeNull();
    expect(u3.nextActiveSessionId).toBe('s1');
  });
});
