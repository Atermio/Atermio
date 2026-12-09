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

  it('keeps both < and > scroll buttons mounted in fixed slots when overflowing so rapid edge clicks never hit adjacent commands', () => {
    const sampleSnippets = DEFAULT_SNIPPETS.slice(0, 6);
    const onExecute = vi.fn();
    render(
      <PinnedSnippetsBar
        targetSessionId="sess-1"
        snippets={sampleSnippets}
        collapsed={false}
        onExecuteCommand={onExecute}
      />
    );

    const strip = screen.getByTestId('pinned-snippets-strip') as HTMLDivElement;
    let scrollLeftVal = 0;
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 240 });
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 600 });
    Object.defineProperty(strip, 'scrollLeft', {
      configurable: true,
      get: () => scrollLeftVal,
      set: (v: number) => {
        scrollLeftVal = v;
      },
    });
    const scrollBySpy = vi.fn((opts?: ScrollToOptions | number) => {
      const delta = typeof opts === 'number' ? opts : (opts?.left ?? 0);
      scrollLeftVal = Math.max(0, Math.min(360, scrollLeftVal + delta));
      fireEvent.scroll(strip);
    });
    strip.scrollBy = scrollBySpy as unknown as typeof strip.scrollBy;

    // Trigger scroll state evaluation at left edge (scrollLeft = 0)
    fireEvent.scroll(strip);
    const leftBtn = screen.getByTestId('pinned-bar-scroll-left') as HTMLButtonElement;
    const rightBtn = screen.getByTestId('pinned-bar-scroll-right') as HTMLButtonElement;
    expect(leftBtn.disabled).toBe(true);
    expect(rightBtn.disabled).toBe(false);

    // Clicking disabled left button does nothing and never executes a snippet
    fireEvent.click(leftBtn);
    expect(onExecute).not.toHaveBeenCalled();

    // Scroll all the way to the right edge; right button stays mounted (disabled) instead of unmounting
    fireEvent.click(rightBtn);
    fireEvent.click(rightBtn);
    fireEvent.click(rightBtn);
    expect(scrollLeftVal).toBe(360);
    expect((screen.getByTestId('pinned-bar-scroll-left') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('pinned-bar-scroll-right') as HTMLButtonElement).disabled).toBe(true);

    // Extra rapid click at right boundary hits the disabled button safely without firing rightmost command
    fireEvent.click(screen.getByTestId('pinned-bar-scroll-right'));
    expect(onExecute).not.toHaveBeenCalled();
  });
});
