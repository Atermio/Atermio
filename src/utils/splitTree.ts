/**
 * Recursive Binary Space Partition (BSP) Split-Pane Tree Engine.
 *
 * Powers unlimited Windows-Terminal-style directional splitting (`right`, `down`, `left`, `up`):
 * every split replaces the target leaf with a 50/50 branch, halving that pane's space while
 * preserving all sibling panes' positions, sizes, and mounted DOM instances.
 */

export type SplitDirection = 'right' | 'down' | 'left' | 'up';
export type SplitAxis = 'horizontal' | 'vertical';
export type SplitPresetLayout = 'single' | 'split-h' | 'split-v' | 'grid-4';

export interface SplitLeafNode {
  type: 'leaf';
  id: string;
  sessionId: string;
}

export interface SplitBranchNode {
  type: 'branch';
  id: string;
  /** `'horizontal'` places `first` left and `second` right; `'vertical'` places `first` top and `second` bottom. */
  axis: SplitAxis;
  /** Percentage [10..90] allocated to `first` within this branch's bounding box. */
  ratio: number;
  first: SplitNode;
  second: SplitNode;
}

export type SplitNode = SplitLeafNode | SplitBranchNode;

export interface PaneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SplitDivider {
  branchId: string;
  axis: SplitAxis;
  /** Bounding box of the owning branch in root % coordinates, used to map pointer drag to local ratio. */
  branchRect: PaneRect;
  /** Seam geometry in root % coordinates. */
  x: number;
  y: number;
  w: number;
  h: number;
  ratio: number;
}

export interface SplitLayoutComputation {
  leaves: SplitLeafNode[];
  paneRectBySessionId: Map<string, PaneRect>;
  paneIndexBySessionId: Map<string, number>;
  paneIdBySessionId: Map<string, string>;
  dividers: SplitDivider[];
}

export const MIN_SPLIT_RATIO = 10;
export const MAX_SPLIT_RATIO = 90;

let nodeCounter = 0;

function nextNodeId(prefix: 'pane' | 'split'): string {
  nodeCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${nodeCounter.toString(36)}`;
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 50;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, Math.round(ratio * 10) / 10));
}

export function createSplitLeaf(sessionId: string, id?: string): SplitLeafNode {
  return {
    type: 'leaf',
    id: id || nextNodeId('pane'),
    sessionId,
  };
}

export function createSplitBranch(
  axis: SplitAxis,
  first: SplitNode,
  second: SplitNode,
  ratio = 50,
  id?: string
): SplitBranchNode {
  return {
    type: 'branch',
    id: id || nextNodeId('split'),
    axis,
    ratio: clampSplitRatio(ratio),
    first,
    second,
  };
}

/**
 * Builds a quick preset BSP tree (`split-h`, `split-v`, or balanced 2x2 `grid-4`).
 * Returns `null` for single-pane mode or when fewer than 2 unique sessions are provided.
 */
export function createPresetSplitTree(
  preset: SplitPresetLayout,
  sessionIds: string[]
): SplitNode | null {
  if (preset === 'single') return null;
  const unique = Array.from(new Set(sessionIds.filter(Boolean)));
  if (unique.length < 2) return null;

  if (preset === 'split-h') {
    return createSplitBranch('horizontal', createSplitLeaf(unique[0]), createSplitLeaf(unique[1]), 50);
  }
  if (preset === 'split-v') {
    return createSplitBranch('vertical', createSplitLeaf(unique[0]), createSplitLeaf(unique[1]), 50);
  }
  // grid-4: top row (0 | 1) over bottom row (2 | 3)
  if (unique.length >= 4) {
    return createSplitBranch(
      'vertical',
      createSplitBranch('horizontal', createSplitLeaf(unique[0]), createSplitLeaf(unique[1]), 50),
      createSplitBranch('horizontal', createSplitLeaf(unique[2]), createSplitLeaf(unique[3]), 50),
      50
    );
  }
  if (unique.length === 3) {
    return createSplitBranch(
      'horizontal',
      createSplitLeaf(unique[0]),
      createSplitBranch('vertical', createSplitLeaf(unique[1]), createSplitLeaf(unique[2]), 50),
      50
    );
  }
  return createSplitBranch('horizontal', createSplitLeaf(unique[0]), createSplitLeaf(unique[1]), 50);
}

/**
 * Returns all leaf session IDs in visual top-left to bottom-right DFS order.
 */
export function getSplitTreeSessionIds(root: SplitNode | null): string[] {
  if (!root) return [];
  if (root.type === 'leaf') return [root.sessionId];
  return [...getSplitTreeSessionIds(root.first), ...getSplitTreeSessionIds(root.second)];
}

/**
 * Checks whether `sessionId` is currently displayed in any leaf of the tree.
 */
export function treeContainsSession(root: SplitNode | null, sessionId: string): boolean {
  if (!root) return false;
  if (root.type === 'leaf') return root.sessionId === sessionId;
  return treeContainsSession(root.first, sessionId) || treeContainsSession(root.second, sessionId);
}

/**
 * Finds the first sibling session ID near `targetSessionId` so closing a pane focuses its neighbor.
 */
export function findNeighborSessionId(root: SplitNode | null, targetSessionId: string): string | null {
  if (!root || root.type === 'leaf') return null;

  const firstLeaf = (node: SplitNode): string =>
    node.type === 'leaf' ? node.sessionId : firstLeaf(node.first);

  if (root.first.type === 'leaf' && root.first.sessionId === targetSessionId) {
    return firstLeaf(root.second);
  }
  if (root.second.type === 'leaf' && root.second.sessionId === targetSessionId) {
    return firstLeaf(root.first);
  }
  return (
    findNeighborSessionId(root.first, targetSessionId) ||
    findNeighborSessionId(root.second, targetSessionId)
  );
}

function wrapNodeInDirection(
  existing: SplitNode,
  newLeaf: SplitLeafNode,
  direction: SplitDirection
): SplitBranchNode {
  const axis: SplitAxis = direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical';
  const newFirst = direction === 'left' || direction === 'up';
  return createSplitBranch(axis, newFirst ? newLeaf : existing, newFirst ? existing : newLeaf, 50);
}

/**
 * Splits the leaf displaying `targetSessionId` in `direction`, allocating 50% of that leaf's space
 * to `newSessionId`. Supports unlimited recursive splitting in all four directions.
 */
export function splitLeafBySessionId(
  root: SplitNode | null,
  targetSessionId: string,
  newSessionId: string,
  direction: SplitDirection
): SplitNode {
  if (targetSessionId === newSessionId) {
    return root ?? createSplitLeaf(targetSessionId);
  }

  // Ensure newSessionId is never duplicated in the tree before inserting it
  const cleanedRoot = root && treeContainsSession(root, newSessionId)
    ? removeLeafBySessionId(root, newSessionId)
    : root;

  if (!cleanedRoot) {
    return wrapNodeInDirection(
      createSplitLeaf(targetSessionId),
      createSplitLeaf(newSessionId),
      direction
    );
  }

  let didSplit = false;
  const splitRec = (node: SplitNode): SplitNode => {
    if (node.type === 'leaf') {
      if (node.sessionId === targetSessionId) {
        didSplit = true;
        return wrapNodeInDirection(node, createSplitLeaf(newSessionId), direction);
      }
      return node;
    }
    const nextFirst = splitRec(node.first);
    if (didSplit) {
      return { ...node, first: nextFirst };
    }
    const nextSecond = splitRec(node.second);
    if (didSplit) {
      return { ...node, second: nextSecond };
    }
    return node;
  };

  const updated = splitRec(cleanedRoot);
  if (didSplit) {
    return updated;
  }

  // Defensive fallback: if target wasn't in the tree, split the whole root in the chosen direction
  return wrapNodeInDirection(cleanedRoot, createSplitLeaf(newSessionId), direction);
}

/**
 * Removes the leaf matching `targetSessionId`, promoting its immediate sibling to reclaim 100% of
 * its parent branch's space. Returns `null` when only 0 or 1 leaf remains (restoring single-pane mode).
 */
export function removeLeafBySessionId(
  root: SplitNode | null,
  targetSessionId: string
): SplitNode | null {
  if (!root) return null;

  const removeRec = (node: SplitNode): SplitNode | null => {
    if (node.type === 'leaf') {
      return node.sessionId === targetSessionId ? null : node;
    }
    const nextFirst = removeRec(node.first);
    const nextSecond = removeRec(node.second);
    if (!nextFirst && !nextSecond) return null;
    if (!nextFirst) return nextSecond;
    if (!nextSecond) return nextFirst;
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  };

  const pruned = removeRec(root);
  if (!pruned || pruned.type === 'leaf') {
    return null;
  }
  return pruned;
}

/**
 * Removes every leaf whose `sessionId` is not present in `validSessionIds`.
 * Returns `null` when fewer than 2 valid leaves remain.
 */
export function pruneSplitTree(
  root: SplitNode | null,
  validSessionIds: ReadonlySet<string>
): SplitNode | null {
  if (!root) return null;

  const pruneRec = (node: SplitNode): SplitNode | null => {
    if (node.type === 'leaf') {
      return validSessionIds.has(node.sessionId) ? node : null;
    }
    const nextFirst = pruneRec(node.first);
    const nextSecond = pruneRec(node.second);
    if (!nextFirst && !nextSecond) return null;
    if (!nextFirst) return nextSecond;
    if (!nextSecond) return nextFirst;
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  };

  const pruned = pruneRec(root);
  if (!pruned || pruned.type === 'leaf') {
    return null;
  }
  return pruned;
}

function findLeafById(root: SplitNode, leafId: string): SplitLeafNode | null {
  if (root.type === 'leaf') {
    return root.id === leafId ? root : null;
  }
  return findLeafById(root.first, leafId) || findLeafById(root.second, leafId);
}

/**
 * Assigns `nextSessionId` to the leaf with `leafId`. If `nextSessionId` is already mounted in
 * another leaf, swaps the two panes cleanly so every visible pane keeps a unique session ID.
 */
export function assignSessionToLeaf(
  root: SplitNode | null,
  leafId: string,
  nextSessionId: string
): SplitNode | null {
  if (!root) return null;
  const targetLeaf = findLeafById(root, leafId);
  if (!targetLeaf || targetLeaf.sessionId === nextSessionId) return root;

  const previousSessionId = targetLeaf.sessionId;
  const shouldSwap = treeContainsSession(root, nextSessionId);

  const mapRec = (node: SplitNode): SplitNode => {
    if (node.type === 'leaf') {
      if (node.id === leafId) {
        return { ...node, sessionId: nextSessionId };
      }
      if (shouldSwap && node.sessionId === nextSessionId) {
        return { ...node, sessionId: previousSessionId };
      }
      return node;
    }
    const nextFirst = mapRec(node.first);
    const nextSecond = mapRec(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  };

  return mapRec(root);
}

/**
 * Replaces the leaf currently showing `currentSessionId` with `nextSessionId`
 * (swapping if `nextSessionId` is already visible in another leaf).
 */
export function replaceSessionInTree(
  root: SplitNode | null,
  currentSessionId: string,
  nextSessionId: string
): SplitNode | null {
  if (!root || currentSessionId === nextSessionId) return root;

  const findTargetLeafId = (node: SplitNode): string | null => {
    if (node.type === 'leaf') {
      return node.sessionId === currentSessionId ? node.id : null;
    }
    return findTargetLeafId(node.first) || findTargetLeafId(node.second);
  };

  const targetLeafId = findTargetLeafId(root);
  if (!targetLeafId) {
    // Fallback to the last leaf in visual order
    const ids = getSplitTreeSessionIds(root);
    const fallbackSession = ids[ids.length - 1];
    if (!fallbackSession) return root;
    const fallbackLeafId = (function findBySess(n: SplitNode): string | null {
      if (n.type === 'leaf') return n.sessionId === fallbackSession ? n.id : null;
      return findBySess(n.first) || findBySess(n.second);
    })(root);
    return fallbackLeafId ? assignSessionToLeaf(root, fallbackLeafId, nextSessionId) : root;
  }

  return assignSessionToLeaf(root, targetLeafId, nextSessionId);
}

/**
 * Updates the split ratio of a specific branch node (clamped to `[10, 90]`).
 */
export function updateBranchRatio(
  root: SplitNode | null,
  branchId: string,
  nextRatio: number
): SplitNode | null {
  if (!root) return null;
  const clamped = clampSplitRatio(nextRatio);

  const updateRec = (node: SplitNode): SplitNode => {
    if (node.type === 'leaf') return node;
    if (node.id === branchId) {
      if (node.ratio === clamped) return node;
      return { ...node, ratio: clamped };
    }
    const nextFirst = updateRec(node.first);
    const nextSecond = updateRec(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  };

  return updateRec(root);
}

/**
 * Resets every branch in the split tree back to an even 50/50 ratio.
 */
export function equalizeSplitTree(root: SplitNode | null): SplitNode | null {
  if (!root) return null;
  if (root.type === 'leaf') return root;
  return {
    ...root,
    ratio: 50,
    first: equalizeSplitTree(root.first)!,
    second: equalizeSplitTree(root.second)!,
  };
}

/**
 * Computes exact root-percentage bounding boxes for every leaf pane and every interactive divider
 * handle in a single traversal, enabling flat DOM rendering with zero session unmounting.
 */
export function computeSplitLayout(root: SplitNode): SplitLayoutComputation {
  const leaves: SplitLeafNode[] = [];
  const paneRectBySessionId = new Map<string, PaneRect>();
  const paneIndexBySessionId = new Map<string, number>();
  const paneIdBySessionId = new Map<string, string>();
  const dividers: SplitDivider[] = [];

  const visit = (node: SplitNode, rect: PaneRect) => {
    if (node.type === 'leaf') {
      const idx = leaves.length;
      leaves.push(node);
      paneRectBySessionId.set(node.sessionId, rect);
      paneIndexBySessionId.set(node.sessionId, idx);
      paneIdBySessionId.set(node.sessionId, node.id);
      return;
    }

    const r = clampSplitRatio(node.ratio) / 100;
    if (node.axis === 'horizontal') {
      const firstW = rect.w * r;
      const secondW = rect.w - firstW;
      const firstRect: PaneRect = { x: rect.x, y: rect.y, w: firstW, h: rect.h };
      const secondRect: PaneRect = { x: rect.x + firstW, y: rect.y, w: secondW, h: rect.h };
      dividers.push({
        branchId: node.id,
        axis: 'horizontal',
        branchRect: rect,
        x: rect.x + firstW,
        y: rect.y,
        w: 0,
        h: rect.h,
        ratio: node.ratio,
      });
      visit(node.first, firstRect);
      visit(node.second, secondRect);
    } else {
      const firstH = rect.h * r;
      const secondH = rect.h - firstH;
      const firstRect: PaneRect = { x: rect.x, y: rect.y, w: rect.w, h: firstH };
      const secondRect: PaneRect = { x: rect.x, y: rect.y + firstH, w: rect.w, h: secondH };
      dividers.push({
        branchId: node.id,
        axis: 'vertical',
        branchRect: rect,
        x: rect.x,
        y: rect.y + firstH,
        w: rect.w,
        h: 0,
        ratio: node.ratio,
      });
      visit(node.first, firstRect);
      visit(node.second, secondRect);
    }
  };

  visit(root, { x: 0, y: 0, w: 100, h: 100 });

  return {
    leaves,
    paneRectBySessionId,
    paneIndexBySessionId,
    paneIdBySessionId,
    dividers,
  };
}

/**
 * Computes Windows-Terminal-style auto-split direction (`Alt+Shift+D`): splits horizontally (`right`)
 * when the active pane is wider than or equal to its pixel height, otherwise vertically (`down`).
 */
export function getAutoSplitDirection(
  rect: PaneRect | null | undefined,
  containerWidth: number,
  containerHeight: number
): 'right' | 'down' {
  const effectiveRect = rect || { x: 0, y: 0, w: 100, h: 100 };
  const pxW = (effectiveRect.w / 100) * Math.max(containerWidth, 1);
  const pxH = (effectiveRect.h / 100) * Math.max(containerHeight, 1);
  return pxW >= pxH ? 'right' : 'down';
}

/**
 * Describes the current split tree for toolbar badges/icons.
 */
export function describeSplitTree(root: SplitNode | null): {
  kind: 'single' | 'split-h' | 'split-v' | 'grid-4' | 'multi';
  paneCount: number;
} {
  if (!root || root.type === 'leaf') {
    return { kind: 'single', paneCount: 1 };
  }
  const leaves = getSplitTreeSessionIds(root);
  if (leaves.length === 2) {
    return {
      kind: root.axis === 'horizontal' ? 'split-h' : 'split-v',
      paneCount: 2,
    };
  }
  if (
    leaves.length === 4 &&
    root.first.type === 'branch' &&
    root.second.type === 'branch' &&
    root.first.axis !== root.axis &&
    root.second.axis !== root.axis
  ) {
    return { kind: 'grid-4', paneCount: 4 };
  }
  return { kind: 'multi', paneCount: leaves.length };
}

export interface SessionCloseTransitionResult {
  remainingSessionIds: string[];
  nextSplitTree: SplitNode | null;
  nextActiveSessionId: string | null;
  shouldResetToDefaultLocal: boolean;
}

/**
 * Computes the exact tab list, collapsed split tree, and next focused session when closing a
 * session tab or a split pane (closing a split pane always closes its underlying session tab too).
 */
export function computeSessionCloseTransition(
  activeSessionIds: readonly string[],
  splitTree: SplitNode | null,
  activeSessionId: string,
  closingSessionId: string
): SessionCloseTransitionResult {
  const remainingSessionIds = activeSessionIds.filter((id) => id !== closingSessionId);
  if (remainingSessionIds.length === 0) {
    return {
      remainingSessionIds: [],
      nextSplitTree: null,
      nextActiveSessionId: null,
      shouldResetToDefaultLocal: true,
    };
  }

  const remainingSet = new Set(remainingSessionIds);
  const neighborInSplit = splitTree ? findNeighborSessionId(splitTree, closingSessionId) : null;
  const collapsed = splitTree ? removeLeafBySessionId(splitTree, closingSessionId) : null;
  const nextSplitTree = collapsed ? pruneSplitTree(collapsed, remainingSet) : null;

  let nextActiveSessionId = activeSessionId;
  if (activeSessionId === closingSessionId || !remainingSet.has(activeSessionId)) {
    if (neighborInSplit && remainingSet.has(neighborInSplit)) {
      nextActiveSessionId = neighborInSplit;
    } else {
      const visibleFallback = getSplitTreeSessionIds(nextSplitTree).find((id) =>
        remainingSet.has(id)
      );
      nextActiveSessionId = visibleFallback || remainingSessionIds[0];
    }
  }

  return {
    remainingSessionIds,
    nextSplitTree,
    nextActiveSessionId,
    shouldResetToDefaultLocal: false,
  };
}

export interface PaneUnsplitTransitionResult {
  nextSplitTree: SplitNode | null;
  nextActiveSessionId: string;
}

/**
 * Removes a single pane from the active split tree WITHOUT closing its underlying session tab.
 * Promotes the pane's sibling to reclaim its space (or exits split mode when only 1 pane remains)
 * and shifts focus to a neighbor pane if the removed pane was currently focused.
 */
export function computePaneUnsplitTransition(
  splitTree: SplitNode | null,
  activeSessionId: string,
  targetSessionId: string
): PaneUnsplitTransitionResult {
  if (!splitTree) {
    return { nextSplitTree: null, nextActiveSessionId: activeSessionId };
  }
  const neighbor = findNeighborSessionId(splitTree, targetSessionId);
  const nextSplitTree = removeLeafBySessionId(splitTree, targetSessionId);

  let nextActiveSessionId = activeSessionId;
  if (activeSessionId === targetSessionId) {
    if (neighbor) {
      nextActiveSessionId = neighbor;
    } else {
      const remainingVisible = getSplitTreeSessionIds(nextSplitTree);
      nextActiveSessionId = remainingVisible[0] || activeSessionId;
    }
  }

  return { nextSplitTree, nextActiveSessionId };
}
