// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionGroup } from '../types';
import {
  canMoveGroup,
  getGroupDescendantIds,
  getSavedGroups,
  moveGroup,
  saveGroups,
} from './sessionStorage';

describe('sessionStorage group hierarchy move operations', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  const seedTree = (): SessionGroup[] => {
    const groups: SessionGroup[] = [
      { id: 'default', name: 'Default Group', isDefault: true, parentId: null },
      { id: 'prod', name: 'Production', parentId: null, collapsed: true },
      { id: 'prod-web', name: 'Web', parentId: 'prod', collapsed: false },
      { id: 'prod-web-eu', name: 'EU', parentId: 'prod-web', collapsed: false },
      { id: 'staging', name: 'Staging', parentId: null, collapsed: true },
    ];
    saveGroups(groups);
    return groups;
  };

  it('collects self and all nested descendants', () => {
    const groups = seedTree();
    const ids = getGroupDescendantIds('prod', groups);
    expect(Array.from(ids).sort()).toEqual(['prod', 'prod-web', 'prod-web-eu']);
  });

  it('rejects moving default group, self, descendants, or no-op targets', () => {
    const groups = seedTree();
    expect(canMoveGroup('default', 'prod', groups)).toBe(false);
    expect(canMoveGroup('prod', 'prod', groups)).toBe(false);
    expect(canMoveGroup('prod', 'prod-web', groups)).toBe(false);
    expect(canMoveGroup('prod', 'prod-web-eu', groups)).toBe(false);
    expect(canMoveGroup('prod', null, groups)).toBe(false);
    expect(canMoveGroup('prod-web', 'prod', groups)).toBe(false);
    expect(canMoveGroup('prod', 'non-existent', groups)).toBe(false);
  });

  it('moves a root group under another group and expands the target parent', () => {
    seedTree();
    expect(moveGroup('prod', 'staging')).toBe(true);
    const updated = getSavedGroups();
    expect(updated.find((g) => g.id === 'prod')?.parentId).toBe('staging');
    expect(updated.find((g) => g.id === 'staging')?.collapsed).toBe(false);
    // Child subtree stays attached to moved group
    expect(updated.find((g) => g.id === 'prod-web')?.parentId).toBe('prod');
  });

  it('promotes a nested subgroup back to top-level root', () => {
    seedTree();
    expect(moveGroup('prod-web', null)).toBe(true);
    const updated = getSavedGroups();
    expect(updated.find((g) => g.id === 'prod-web')?.parentId).toBeNull();
    expect(updated.find((g) => g.id === 'prod-web-eu')?.parentId).toBe('prod-web');
  });
});
