// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PinnedSnippetsBar } from '../PinnedSnippetsBar';
import {
  DEFAULT_SNIPPETS,
  STORAGE_KEY_PINNED_BAR_ROWS,
  clampPinnedBarRows,
  getPinnedBarRows,
  setPinnedBarRows,
} from '../../utils/pinnedSnippets';
import { setLanguage } from '../../utils/i18n';

describe('PinnedSnippetsBar custom row count', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en-US');
    if (typeof globalThis.ResizeObserver === 'undefined') {
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('clamps and persists pinned bar row counts between 1 and 6', () => {
    expect(getPinnedBarRows()).toBe(1);
    expect(clampPinnedBarRows(0)).toBe(1);
    expect(clampPinnedBarRows(-5)).toBe(1);
    expect(clampPinnedBarRows(99)).toBe(6);
    expect(clampPinnedBarRows('invalid')).toBe(1);

    expect(setPinnedBarRows(4)).toBe(4);
    expect(localStorage.getItem(STORAGE_KEY_PINNED_BAR_ROWS)).toBe('4');
    expect(getPinnedBarRows()).toBe(4);
  });

  it('switches cleanly between single-row horizontal strip and multi-row wrapped layout via inline row picker', () => {
    const sampleSnippets = DEFAULT_SNIPPETS.slice(0, 6);
    render(
      <PinnedSnippetsBar
        targetSessionId="sess-1"
        snippets={sampleSnippets}
        collapsed={false}
      />
    );

    const bar = screen.getByTestId('pinned-snippets-bar');
    const strip = screen.getByTestId('pinned-snippets-strip');
    expect(bar.getAttribute('data-pinned-rows')).toBe('1');
    expect(bar.className).toContain('h-6');
    expect(strip.className).not.toContain('flex-wrap');

    // Open inline row selector and pick 3 rows
    fireEvent.click(screen.getByTestId('pinned-bar-rows-btn'));
    fireEvent.click(screen.getByTestId('pinned-bar-rows-option-3'));

    expect(bar.getAttribute('data-pinned-rows')).toBe('3');
    expect(bar.className).not.toContain('h-6');
    expect(strip.className).toContain('flex-wrap');
    expect(strip.style.maxHeight).toBe('62px'); // 3 * 22 - 4
    expect(localStorage.getItem(STORAGE_KEY_PINNED_BAR_ROWS)).toBe('3');
  });
});
