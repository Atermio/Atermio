// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import {
  GlobalTooltipProvider,
  computeTooltipPosition,
} from '../GlobalTooltipProvider';

describe('GlobalTooltipProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows custom tooltip reliably on hover, survives child SVG hover transitions, and restores native title on mouseout', () => {
    const { getByTestId } = render(
      <>
        <GlobalTooltipProvider />
        <div data-testid="tab" title="Outer Tab Title">
          <button type="button" data-testid="close-btn" title="Close Tab">
            <svg data-testid="close-icon" />
          </button>
        </div>
      </>
    );

    const tab = getByTestId('tab');
    const btn = getByTestId('close-btn');
    const icon = getByTestId('close-icon');

    // Hover button: both button and ancestor native title attributes are suppressed while hovered
    fireEvent.mouseOver(btn);
    expect(btn.getAttribute('title')).toBeNull();
    expect(tab.getAttribute('title')).toBeNull();
    expect(document.querySelector('[data-atermio-global-tooltip="true"]')).toBeNull();

    // Moving onto nested child SVG before delay finishes must NOT reset or hide the pending tooltip
    act(() => {
      vi.advanceTimersByTime(150);
    });
    fireEvent.mouseOver(icon);
    act(() => {
      vi.advanceTimersByTime(120);
    });

    const tip = document.querySelector('[data-atermio-global-tooltip="true"]');
    expect(tip).not.toBeNull();
    expect(tip?.textContent).toBe('Close Tab');

    // Leaving button completely hides custom tooltip and restores both native titles cleanly
    fireEvent.mouseOut(btn, { relatedTarget: document.body });
    expect(document.querySelector('[data-atermio-global-tooltip="true"]')).toBeNull();
    expect(btn.getAttribute('title')).toBe('Close Tab');
    expect(tab.getAttribute('title')).toBe('Outer Tab Title');
  });

  it('switches immediately between adjacent buttons during warm-hover and dismisses on click or keydown', () => {
    const { getByTestId } = render(
      <>
        <GlobalTooltipProvider />
        <button type="button" data-testid="btn-a" title="Split Right">
          A
        </button>
        <button type="button" data-testid="btn-b" title="Split Down">
          B
        </button>
      </>
    );

    const btnA = getByTestId('btn-a');
    const btnB = getByTestId('btn-b');

    fireEvent.mouseOver(btnA);
    act(() => {
      vi.advanceTimersByTime(270);
    });
    expect(document.querySelector('[data-atermio-global-tooltip="true"]')?.textContent).toBe(
      'Split Right'
    );

    // Glide directly to adjacent button B -> shows within 40ms warm switch delay
    fireEvent.mouseOut(btnA, { relatedTarget: btnB });
    fireEvent.mouseOver(btnB);
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(document.querySelector('[data-atermio-global-tooltip="true"]')?.textContent).toBe(
      'Split Down'
    );

    // Clicking dismisses tooltip immediately and restores title
    fireEvent.pointerDown(btnB);
    expect(document.querySelector('[data-atermio-global-tooltip="true"]')).toBeNull();
    expect(btnB.getAttribute('title')).toBe('Split Down');
  });

  it('respects data-no-custom-tooltip opt-out containers', () => {
    const { getByTestId } = render(
      <>
        <GlobalTooltipProvider />
        <div data-no-custom-tooltip="true">
          <span data-testid="inside-popover" title="Upload Speed">
            10 KB/s
          </span>
        </div>
      </>
    );

    const span = getByTestId('inside-popover');
    fireEvent.mouseOver(span);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector('[data-atermio-global-tooltip="true"]')).toBeNull();
    expect(span.getAttribute('title')).toBe('Upload Speed');
  });

  it('computes viewport-safe coordinates, flipping above near bottom edge and clamping left/right', () => {
    // Top-right button near viewport right edge -> places below & clamps left
    const topRight = computeTooltipPosition(
      { left: 1240, top: 8, right: 1272, bottom: 32, width: 32, height: 24 },
      180,
      28,
      1280,
      800
    );
    expect(topRight.placement).toBe('bottom');
    expect(topRight.left).toBe(1092); // 1280 - 180 - 8
    expect(topRight.top).toBe(40); // 32 + 8

    // Bottom statusbar button -> flips above automatically
    const bottomLeft = computeTooltipPosition(
      { left: 4, top: 772, right: 28, bottom: 796, width: 24, height: 24 },
      140,
      28,
      1280,
      800
    );
    expect(bottomLeft.placement).toBe('top');
    expect(bottomLeft.left).toBe(8);
    expect(bottomLeft.top).toBe(736); // 772 - 28 - 8
  });
});
