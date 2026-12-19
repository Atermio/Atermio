import React, { useCallback, useEffect, useRef } from 'react';
import { TERMINAL_FONT_FAMILY } from '../utils/terminalFonts';

export interface GlyphMetrics {
  charW: number;
  lineH: number;
}

/**
 * Measures real rendered monospace glyph metrics directly in the DOM using the exact same
 * font stack / size / lineHeight as `UnifiedAltScreenCanvas` so Block Mode PTY dimensions
 * agree with xterm.js `FitAddon` to the single cell (preventing ConPTY wrap & coordinate drift).
 */
export function useTerminalMetrics(
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
) {
  const measuredGlyphMetricsRef = useRef<GlyphMetrics | null>(null);
  const measuredCanvasSizeRef = useRef<{ cols: number; rows: number; w: number; h: number } | null>(
    null
  );

  const invalidateGlyphMetrics = useCallback(() => {
    measuredGlyphMetricsRef.current = null;
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready
        .then(() => {
          measuredGlyphMetricsRef.current = null;
        })
        .catch((err) => {
          console.debug('Font readiness observer unavailable:', err);
        });
    }
  }, []);

  const measureMonoGlyphMetrics = useCallback((): GlyphMetrics => {
    if (measuredGlyphMetricsRef.current) {
      return measuredGlyphMetricsRef.current;
    }
    if (scrollContainerRef.current && typeof document !== 'undefined') {
      try {
        const probe = document.createElement('span');
        probe.style.fontFamily = TERMINAL_FONT_FAMILY;
        probe.style.fontSize = '12px';
        probe.style.lineHeight = '1.2';
        probe.style.position = 'absolute';
        probe.style.visibility = 'hidden';
        probe.style.whiteSpace = 'pre';
        probe.style.pointerEvents = 'none';
        probe.style.top = '-9999px';
        probe.textContent = '01234567890123456789';
        scrollContainerRef.current.appendChild(probe);
        const rect = probe.getBoundingClientRect();
        probe.remove();
        const charW = rect.width / 20;
        const lineH = rect.height;
        if (charW >= 5 && charW <= 14 && lineH >= 10 && lineH <= 32) {
          const metrics = { charW, lineH };
          measuredGlyphMetricsRef.current = metrics;
          return metrics;
        }
      } catch (err) {
        console.debug('Fallback to default terminal glyph metrics:', err);
      }
    }
    return { charW: 7.22, lineH: 14.4 };
  }, [scrollContainerRef]);

  // Cache the exact measured xterm.js canvas (cols, rows) for the current viewport size so
  // Block Mode and UnifiedAltScreenCanvas agree to the single cell.
  const handleCanvasSizeMeasured = useCallback(
    (cols: number, rows: number, widthPx?: number, heightPx?: number) => {
      const el = scrollContainerRef.current;
      const parent = el?.parentElement;
      const w =
        widthPx && widthPx > 120
          ? widthPx
          : (el && el.clientWidth > 0 ? el.clientWidth : parent?.clientWidth) || 0;
      const h =
        heightPx && heightPx > 80
          ? heightPx
          : (el && el.clientHeight > 0
              ? el.clientHeight
              : parent?.clientHeight
              ? parent.clientHeight - 28
              : 0) || 0;
      if (cols >= 20 && rows >= 5 && w > 120 && h > 80) {
        measuredCanvasSizeRef.current = { cols, rows, w, h };
      }
    },
    [scrollContainerRef]
  );

  const calculateTermCols = useCallback((): number => {
    if (scrollContainerRef.current) {
      const cw = scrollContainerRef.current.clientWidth;
      const ch = scrollContainerRef.current.clientHeight;
      const cached = measuredCanvasSizeRef.current;
      if (cached && cw > 0 && Math.abs(cw - cached.w) <= 18 && Math.abs(ch - cached.h) <= 18) {
        return cached.cols;
      }
      const style = window.getComputedStyle(scrollContainerRef.current);
      const padLeft = parseFloat(style.paddingLeft || '16') || 16;
      const padRight = parseFloat(style.paddingRight || '16') || 16;
      const widthPx = cw - padLeft - padRight;
      if (widthPx > 120) {
        const { charW } = measureMonoGlyphMetrics();
        const cols = Math.floor(widthPx / charW) - 1;
        return Math.max(60, Math.min(260, cols));
      }
    }
    return 120;
  }, [scrollContainerRef, measureMonoGlyphMetrics]);

  const calculateTermRows = useCallback((): number => {
    if (scrollContainerRef.current) {
      const cw = scrollContainerRef.current.clientWidth;
      const ch = scrollContainerRef.current.clientHeight;
      const cached = measuredCanvasSizeRef.current;
      if (cached && ch > 0 && Math.abs(cw - cached.w) <= 18 && Math.abs(ch - cached.h) <= 18) {
        return cached.rows;
      }
      const heightPx = ch - 8 - 28;
      if (heightPx > 80) {
        const { lineH } = measureMonoGlyphMetrics();
        const rows = Math.floor(heightPx / Math.ceil(lineH));
        return Math.max(18, Math.min(100, rows));
      }
    }
    return 28;
  }, [scrollContainerRef, measureMonoGlyphMetrics]);

  return {
    handleCanvasSizeMeasured,
    calculateTermCols,
    calculateTermRows,
    invalidateGlyphMetrics,
  };
}
