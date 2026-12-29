import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { Terminal as TerminalIcon, Minimize2, Layers } from 'lucide-react';
import { useTheme } from '../utils/theme';
import { useI18n } from '../utils/i18n';
import { UnifiedAltDataChunk } from '../utils/unifiedPty';
import {
  CanvasBufferSync,
  canSafelyFitTerminal,
  shouldReanchorFullscreenHistory,
} from '../utils/canvasBufferSync';
import { UI_TIMINGS } from '../utils/timings';
import { createXtermLinkHandler, registerXtermUrlLinkProvider } from '../utils/xtermLinks';
import {
  getAppearance,
  getEffectiveTerminalFontFamily,
  useAppearance,
  useTerminalBackgroundUrl,
} from '../utils/appearance';
import { TerminalContextMenu } from './TerminalContextMenu';
import { TerminalSearchBar } from './TerminalSearchBar';
import { useXtermSearch } from '../hooks/useXtermSearch';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';

interface UnifiedAltScreenCanvasProps {
  sessionId: string;
  mode?: 'alt_screen' | 'native';
  /** True when a `native` canvas hosts a full-screen primary-buffer TUI (`top`, `watch`) */
  isFullscreenTui?: boolean;
  initialData?: string;
  initialHistory?: string;
  isActive?: boolean;
  onMeasuredSize?: (cols: number, rows: number, widthPx?: number, heightPx?: number) => void;
  onEnableBlockStream?: () => void;
  enablingBlocks?: boolean;
  onForceFold?: () => void;
  /** Smart REPL in canvas view: user-initiated switch back to statement-level blocks */
  onSwitchToBlocks?: () => void;
  /** Receives the last visible frame (plain text) right before the canvas unmounts (TUI exit summary) */
  onFinalSnapshot?: (text: string) => void;
}

/**
 * Embedded xterm.js canvas bound directly to an active Unified Real PTY session for:
 * 1. Alternate Screen Buffer (`CSI ?1049h`, e.g. `vim`, `htop`, `top`, `less`, `k9s`, `nmtui`).
 * 2. Character-level unhookable interactive CLIs (`telnet`, `mysql`, `psql`, `redis-cli`, `python`,
 *    bastion menus, or user-toggled native view).
 * Shares the EXACT same PTY channel with zero second SSH connection and folds back automatically
 * once the program exits (`CSI ?1049l` or outer shell `D` frame).
 */
export const UnifiedAltScreenCanvas: React.FC<UnifiedAltScreenCanvasProps> = ({
  sessionId,
  mode = 'alt_screen',
  isFullscreenTui = false,
  initialData,
  initialHistory,
  isActive = true,
  onMeasuredSize,
  onEnableBlockStream,
  enablingBlocks = false,
  onForceFold,
  onSwitchToBlocks,
  onFinalSnapshot,
}) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const syncResizeRef = useRef<((force?: boolean) => void) | null>(null);
  const scheduleAuthoritativeResyncRef = useRef<((delayMs: number) => void) | null>(null);
  const onMeasuredSizeRef = useRef(onMeasuredSize);
  onMeasuredSizeRef.current = onMeasuredSize;
  const onFinalSnapshotRef = useRef(onFinalSnapshot);
  onFinalSnapshotRef.current = onFinalSnapshot;
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);
  const { theme } = useTheme();
  const { t } = useI18n();
  const { appearance, terminalFontFamily } = useAppearance();
  const bgImageUrl = useTerminalBackgroundUrl();
  const hasBgImage = Boolean(bgImageUrl);
  const hasBgImageRef = useRef(hasBgImage);
  hasBgImageRef.current = hasBgImage;
  const xtermSearch = useXtermSearch({ termRef, isActive });

  const pasteToTerminal = (text: string) => {
    const term = termRef.current;
    if (!text || !term) return;
    // In line-oriented NativeCanvas REPLs (`sqlplus`, `mysql`, `psql`, `telnet`) without active
    // Bracketed Paste (`?2004h`), pace multi-line pastes statement-by-statement on the backend so
    // TTY echo never interleaves queries or emits phantom `SQL> SQL>` double prompts.
    const isMultiLine = /[\r\n]/.test(text);
    if (mode === 'native' && isMultiLine && !term.modes.bracketedPasteMode) {
      invoke('unified_pty_paste_multiline', { sessionId, text }).catch(() => {
        term.paste(text);
      });
      term.focus();
      return;
    }
    // `term.paste()` normalizes CRLF/LF -> CR and automatically wraps in Bracketed Paste
    // sequences ONLY when the running CLI opted into mode ?2004h (safe for both sqlplus and vim).
    term.paste(text);
    term.focus();
  };
  const pasteToTerminalRef = useRef(pasteToTerminal);
  pasteToTerminalRef.current = pasteToTerminal;

  const initialCanvasOptsRef = useRef({
    mode,
    isFullscreenTui,
    initialData,
    initialHistory,
    terminalTheme: theme.terminal,
  });
  initialCanvasOptsRef.current = {
    mode,
    isFullscreenTui,
    initialData,
    initialHistory,
    terminalTheme: theme.terminal,
  };

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;
    const {
      mode: initMode,
      isFullscreenTui: initFullscreenTui,
      initialData: initData,
      initialHistory: initHistory,
      terminalTheme: initTheme,
    } = initialCanvasOptsRef.current;

    const initAppearance = getAppearance();

    const term = new Terminal({
      cursorBlink: initAppearance.cursorBlink,
      cursorStyle: initAppearance.cursorStyle,
      allowTransparency: true,
      scrollback: initMode === 'native' ? 5000 : 0,
      fontSize: initAppearance.terminalFontSize,
      lineHeight: initAppearance.terminalLineHeight,
      fontFamily: getEffectiveTerminalFontFamily(initAppearance),
      drawBoldTextInBrightColors: true,
      minimumContrastRatio: 4.5,
      theme: {
        background: hasBgImageRef.current ? 'rgba(0, 0, 0, 0)' : initTheme.background,
        foreground: initTheme.foreground,
        cursor: initTheme.cursor,
        cursorAccent: initTheme.cursorAccent,
        selectionBackground: initTheme.selectionBackground,
        selectionForeground: initTheme.selectionForeground,
        black: initTheme.black,
        red: initTheme.red,
        green: initTheme.green,
        yellow: initTheme.yellow,
        blue: initTheme.blue,
        magenta: initTheme.magenta,
        cyan: initTheme.cyan,
        white: initTheme.white,
        brightBlack: initTheme.brightBlack,
        brightRed: initTheme.brightRed,
        brightGreen: initTheme.brightGreen,
        brightYellow: initTheme.brightYellow,
        brightBlue: initTheme.brightBlue,
        brightMagenta: initTheme.brightMagenta,
        brightCyan: initTheme.brightCyan,
        brightWhite: initTheme.brightWhite,
      },
      allowProposedApi: true,
      linkHandler: createXtermLinkHandler(),
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    const linkProviderDisp = registerXtermUrlLinkProvider(term);
    term.open(container);
    try {
      const proposed = fit.proposeDimensions();
      if (canSafelyFitTerminal(container.clientWidth, container.clientHeight, proposed)) {
        fit.fit();
      }
      term.focus();
    } catch (nonFatalErr) {
      reportNonFatalError('UnifiedAltScreenCanvas', nonFatalErr);
    }
    termRef.current = term;
    fitRef.current = fit;

    let lastSyncedCols = 0;
    let lastSyncedRows = 0;
    let prevMeasuredRows = term.rows;
    let needsResizeReanchor = false;
    let authoritativeResyncTimer: ReturnType<typeof setTimeout> | null = null;
    let authoritativeResyncInFlight = false;

    const scheduleAuthoritativeResync = (delayMs: number) => {
      if (disposed || initMode !== 'native' || !initFullscreenTui) return;
      if (authoritativeResyncTimer) clearTimeout(authoritativeResyncTimer);
      authoritativeResyncTimer = setTimeout(() => {
        authoritativeResyncTimer = null;
        if (disposed || authoritativeResyncInFlight || termRef.current !== term) return;
        const buf = term.buffer.active;
        const atBottom = buf.viewportY >= Math.max(0, buf.baseY - 2);
        if (!atBottom) return;
        authoritativeResyncInFlight = true;
        invoke<UnifiedAltDataChunk>('unified_pty_get_alt_buffer', { sessionId })
          .then((snap) => {
            if (disposed || termRef.current !== term) return;
            const liveBuf = term.buffer.active;
            if (liveBuf.viewportY < Math.max(0, liveBuf.baseY - 2)) return;
            const frame = bufferSync.resyncToSnapshot(snap);
            if (!frame) return;
            const hasSpill =
              needsResizeReanchor || (historyBaseY !== null && liveBuf.baseY > historyBaseY);
            needsResizeReanchor = false;
            if (hasSpill) {
              const anchorPayload = formattedHistory
                ? `\x1b[3J\x1b[2J\x1b[H${formattedHistory}${'\r\n'.repeat(Math.max(1, term.rows))}\x1b[H`
                : '\x1b[3J\x1b[2J\x1b[H';
              term.write(anchorPayload, () => {
                historyBaseY = term.buffer.active.baseY;
              });
            }
            term.write(sanitizeForScrollback(frame));
          })
          .catch(ignoreNonFatal('UnifiedAltScreenCanvas'))
          .finally(() => {
            authoritativeResyncInFlight = false;
          });
      }, delayMs);
    };

    const syncResize = (force: boolean = false) => {
      try {
        // Never call `fit.fit()` when the tab is hidden (`display: none` -> 0x0), which would
        // shrink xterm.js to ~12 columns and wrap full-screen TUIs (`top`) into vertical strips.
        const cw = container.clientWidth;
        const ch = container.clientHeight;
        if (!canSafelyFitTerminal(cw, ch)) {
          return;
        }
        const proposed = fit.proposeDimensions();
        if (!canSafelyFitTerminal(cw, ch, proposed)) {
          return;
        }
        const buf = term.buffer.active;
        const wasAtBottom = buf.viewportY >= Math.max(0, buf.baseY - 2);
        fit.fit();
        const sizeChanged = term.cols !== lastSyncedCols || term.rows !== lastSyncedRows;
        if (initMode === 'native' && initFullscreenTui && term.rows < prevMeasuredRows) {
          needsResizeReanchor = true;
        }
        prevMeasuredRows = term.rows;
        if (initMode === 'native' && wasAtBottom) {
          term.scrollToBottom();
        }
        if (term.cols >= 20 && term.rows >= 5) {
          const rw = rootRef.current?.clientWidth || container.clientWidth || 0;
          const rh = rootRef.current?.clientHeight || 0;
          onMeasuredSizeRef.current?.(term.cols, term.rows, rw, rh);
          if (!force && !sizeChanged) {
            return;
          }
          const hadPriorSync = lastSyncedCols > 0 && lastSyncedRows > 0;
          lastSyncedCols = term.cols;
          lastSyncedRows = term.rows;
          invoke('unified_pty_resize', {
            sessionId,
            cols: term.cols,
            rows: term.rows,
          }).catch(ignoreNonFatal('UnifiedAltScreenCanvas'));
          // After a real geometry change on a full-screen primary-buffer TUI (`top`, `watch`),
          // perform a single post-SIGWINCH authoritative grid resync so ConPTY diff updates never
          // leave missing static headers (`Tasks:`, `PID USER ...`) or shifted duplicate rows.
          if (initMode === 'native' && initFullscreenTui && sizeChanged) {
            scheduleAuthoritativeResync(
              hadPriorSync
                ? UI_TIMINGS.FULLSCREEN_RESYNC_RESIZE_MS
                : UI_TIMINGS.FULLSCREEN_RESYNC_MOUNT_MS
            );
          }
        }
      } catch (nonFatalErr) {
        reportNonFatalError('UnifiedAltScreenCanvas', nonFatalErr);
      }
    };
    syncResizeRef.current = syncResize;
    scheduleAuthoritativeResyncRef.current = scheduleAuthoritativeResync;

    // Immediately synchronize actual FitAddon cols/rows to the PTY on mount (millisecond 0)
    syncResize(true);

    // Standard terminal clipboard shortcuts inside Alt-Screen / NativeCanvas (Ctrl+C copy when
    // text is selected, otherwise pass SIGINT; Ctrl+Shift+C copy; Ctrl+V / Shift+Insert paste).
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      if (ev.isComposing || ev.keyCode === 229) return true;
      const key = ev.key.toLowerCase();
      // Let app-level hotkeys bubble without leaking ESC+i or Ctrl+Shift+A to the remote PTY
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && (key === 'i' || ev.code === 'KeyI')) {
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && !ev.altKey && (key === 'a' || ev.code === 'KeyA')) {
        return false;
      }
      // Let built-in Ctrl/Cmd+F terminal search bar handle Find instead of sending ^F to PTY
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && (key === 'f' || ev.code === 'KeyF')) {
        return false;
      }
      // Block browser DevTools chords (Ctrl+Shift+I/J, Cmd+Opt+I/J) without leaking stray Tab/LF to PTY
      if (
        (ev.ctrlKey && ev.shiftKey && !ev.altKey && (key === 'i' || ev.code === 'KeyI' || key === 'j' || ev.code === 'KeyJ')) ||
        (ev.metaKey && ev.altKey && !ev.ctrlKey && (key === 'i' || ev.code === 'KeyI' || key === 'j' || ev.code === 'KeyJ'))
      ) {
        ev.preventDefault();
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && key === 'c' && term.hasSelection()) {
        navigator.clipboard?.writeText(term.getSelection()).catch(ignoreNonFatal('UnifiedAltScreenCanvas'));
        term.clearSelection();
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && key === 'c') {
        if (term.hasSelection()) {
          navigator.clipboard?.writeText(term.getSelection()).catch(ignoreNonFatal('UnifiedAltScreenCanvas'));
        }
        return false;
      }
      if (((ev.ctrlKey || ev.metaKey) && key === 'v') || (ev.shiftKey && key === 'insert')) {
        navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) {
              pasteToTerminalRef.current(text);
            }
          })
          .catch(ignoreNonFatal('UnifiedAltScreenCanvas'));
        return false;
      }
      return true;
    });

    const dataDisp = term.onData((data) => {
      invoke('unified_pty_write_stdin', { sessionId, data }).catch(ignoreNonFatal('UnifiedAltScreenCanvas'));
    });

    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    const bufferSync = new CanvasBufferSync();

    const preserveHistoryScrollback = initMode === 'native' && Boolean(initHistory);
    const formattedHistory =
      preserveHistoryScrollback && initHistory
        ? initHistory.replace(/\r?\n/g, '\r\n').replace(/(\r\n)+$/, '')
        : '';
    let historyBaseY: number | null =
      initMode === 'native' && initFullscreenTui && !formattedHistory ? 0 : null;
    const sanitizeForScrollback = (raw: string): string =>
      preserveHistoryScrollback ? raw.replace(/\x1b\[3J/g, '') : raw;

    const writeLiveChunk = (rawChunk: string) => {
      const cleaned = sanitizeForScrollback(rawChunk);
      if (!cleaned) return;
      if (initMode === 'native' && initFullscreenTui) {
        const buf = term.buffer.active;
        const { shouldReanchor, redrawSlice } = shouldReanchorFullscreenHistory({
          isFullscreenTui: true,
          historyBaseY,
          currentBaseY: buf.baseY,
          currentViewportY: buf.viewportY,
          forceReanchor: needsResizeReanchor,
          chunk: cleaned,
        });
        if (shouldReanchor) {
          needsResizeReanchor = false;
          const anchorPayload = formattedHistory
            ? `\x1b[3J\x1b[2J\x1b[H${formattedHistory}${'\r\n'.repeat(Math.max(1, term.rows))}\x1b[H`
            : '\x1b[3J\x1b[2J\x1b[H';
          term.write(anchorPayload, () => {
            historyBaseY = term.buffer.active.baseY;
          });
          term.write(redrawSlice);
          return;
        }
      }
      term.write(cleaned, () => {
        if (
          initMode === 'native' &&
          initFullscreenTui &&
          historyBaseY !== null &&
          term.buffer.active.baseY > historyBaseY
        ) {
          needsResizeReanchor = true;
          scheduleAuthoritativeResync(UI_TIMINGS.FULLSCREEN_RESYNC_OVERFLOW_MS);
        }
      });
    };

    const writeInitialPayload = (rawSeed: string) => {
      const seed = sanitizeForScrollback(rawSeed);
      if (formattedHistory) {
        const isFullScreenFrame =
          initFullscreenTui ||
          seed.includes('\x1b[2J') ||
          seed.includes('\x1b[H') ||
          seed.includes('\x1b[1;1H');
        if (isFullScreenFrame) {
          // Scroll every history line cleanly above row 0 (zero blank gap) before painting the TUI frame
          term.write(`${formattedHistory}${'\r\n'.repeat(Math.max(1, term.rows))}\x1b[H`, () => {
            historyBaseY = term.buffer.active.baseY;
          });
        } else {
          term.write(`${formattedHistory}\r\n`);
        }
      }
      if (seed) {
        term.write(seed, () => {
          if (
            initMode === 'native' &&
            initFullscreenTui &&
            historyBaseY !== null &&
            term.buffer.active.baseY > historyBaseY
          ) {
            needsResizeReanchor = true;
            scheduleAuthoritativeResync(120);
          }
        });
      }
    };

    // Register live listener FIRST so zero frames are lost during mount, then hydrate from Rust's
    // rolling alt_screen_buf using CanvasBufferSync to guarantee zero drops or duplicate replays.
    listen<UnifiedAltDataChunk | string>(`unified-pty-alt-data-${sessionId}`, (ev) => {
      if (disposed || !ev.payload) return;
      const toWrite = bufferSync.pushLive(ev.payload);
      if (toWrite) {
        writeLiveChunk(toWrite);
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
        return invoke<UnifiedAltDataChunk>('unified_pty_get_alt_buffer', { sessionId })
          .then((snap) => {
            if (disposed || termRef.current !== term) return;
            syncResize(false);
            const { seed, replayChunks } = bufferSync.hydrate(snap, initData);
            writeInitialPayload(seed);
            for (const data of replayChunks) {
              writeLiveChunk(data);
            }
          })
          .catch(() => {
            if (disposed || termRef.current !== term) return;
            const { seed, replayChunks } = bufferSync.hydrate(null, initData);
            writeInitialPayload(seed);
            for (const data of replayChunks) {
              writeLiveChunk(data);
            }
          });
      })
      .catch(() => {
        if (!disposed && !bufferSync.isHydrated()) {
          const { seed, replayChunks } = bufferSync.hydrate(null, initData);
          writeInitialPayload(seed);
          for (const data of replayChunks) {
            writeLiveChunk(data);
          }
        }
      });

    // Always sync measured FitAddon cols/rows to the backend PTY right after mount so xterm.js and
    // Windows ConPTY / remote sshd agree on exact column width from frame 1 (Rust is a no-op if unchanged).
    const resizeTimer = setTimeout(() => {
      if (!disposed) {
        syncResize(true);
        term.focus();
      }
    }, UI_TIMINGS.CANVAS_MOUNT_RESIZE_MS);

    let resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    const observer = new ResizeObserver(() => {
      if (disposed) return;
      if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
      resizeDebounceTimer = setTimeout(() => {
        resizeDebounceTimer = null;
        if (!disposed) syncResize(false);
      }, UI_TIMINGS.CANVAS_RESIZE_DEBOUNCE_MS);
    });
    observer.observe(container);

    return () => {
      disposed = true;
      // Hand the last visible frame to the parent (TUI exit summary card) before disposing xterm
      try {
        const buf = term.buffer.active;
        const lines: string[] = [];
        // Capture from `baseY` (live bottom screen) so scrolling up into scrollback never corrupts exit summaries
        const start = buf.baseY;
        for (let i = start; i < start + term.rows; i++) {
          const line = buf.getLine(i);
          lines.push(line ? line.translateToString(true) : '');
        }
        while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
        onFinalSnapshotRef.current?.(lines.join('\n'));
      } catch (nonFatalErr) {
        reportNonFatalError('UnifiedAltScreenCanvas', nonFatalErr);
      }
      clearTimeout(resizeTimer);
      if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
      if (authoritativeResyncTimer) clearTimeout(authoritativeResyncTimer);
      observer.disconnect();
      linkProviderDisp.dispose();
      dataDisp.dispose();
      unlisten?.();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      syncResizeRef.current = null;
      scheduleAuthoritativeResyncRef.current = null;
    };
  }, [sessionId]);

  // Keep theme & background transparency synced dynamically
  useEffect(() => {
    if (!termRef.current) return;
    termRef.current.options.theme = {
      background: hasBgImage ? 'rgba(0, 0, 0, 0)' : theme.terminal.background,
      foreground: theme.terminal.foreground,
      cursor: theme.terminal.cursor,
      cursorAccent: theme.terminal.cursorAccent,
      selectionBackground: theme.terminal.selectionBackground,
      selectionForeground: theme.terminal.selectionForeground,
      black: theme.terminal.black,
      red: theme.terminal.red,
      green: theme.terminal.green,
      yellow: theme.terminal.yellow,
      blue: theme.terminal.blue,
      magenta: theme.terminal.magenta,
      cyan: theme.terminal.cyan,
      white: theme.terminal.white,
      brightBlack: theme.terminal.brightBlack,
      brightRed: theme.terminal.brightRed,
      brightGreen: theme.terminal.brightGreen,
      brightYellow: theme.terminal.brightYellow,
      brightBlue: theme.terminal.brightBlue,
      brightMagenta: theme.terminal.brightMagenta,
      brightCyan: theme.terminal.brightCyan,
      brightWhite: theme.terminal.brightWhite,
    };
  }, [theme, hasBgImage]);

  // Keep typography & cursor appearance synced dynamically and re-measure PTY cols/rows
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalFontFamily;
    term.options.fontSize = appearance.terminalFontSize;
    term.options.lineHeight = appearance.terminalLineHeight;
    term.options.cursorStyle = appearance.cursorStyle;
    term.options.cursorBlink = appearance.cursorBlink;
    syncResizeRef.current?.(false);
  }, [
    terminalFontFamily,
    appearance.terminalFontSize,
    appearance.terminalLineHeight,
    appearance.cursorStyle,
    appearance.cursorBlink,
  ]);

  // Re-focus, safely re-fit after layout paints, and resync full-screen TUIs (`top`) when returning to this tab
  useEffect(() => {
    if (!isActive || !termRef.current || !fitRef.current) return;
    let cancelled = false;
    const rafId = requestAnimationFrame(() => {
      if (cancelled || !termRef.current) return;
      syncResizeRef.current?.(false);
      if (mode === 'native' && isFullscreenTui) {
        scheduleAuthoritativeResyncRef.current?.(UI_TIMINGS.FULLSCREEN_RESYNC_TAB_RETURN_MS);
      }
      try {
        termRef.current.focus();
      } catch (nonFatalErr) {
        reportNonFatalError('UnifiedAltScreenCanvas', nonFatalErr);
      }
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [isActive, sessionId, mode, isFullscreenTui]);

  const handleContextMenu = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const hasSelection = Boolean(termRef.current?.hasSelection());
    const action = localStorage.getItem('atermio_right_click_action') || 'smart';

    if (e.shiftKey) {
      setContextMenu({ x: e.clientX, y: e.clientY, hasSelection });
      return;
    }

    const shouldPasteDirectly = action === 'paste' || (action === 'smart' && !hasSelection);
    if (shouldPasteDirectly) {
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          pasteToTerminal(text);
          return;
        }
      } catch (nonFatalErr) {
        reportNonFatalError('UnifiedAltScreenCanvas', nonFatalErr);
      }
    }

    setContextMenu({ x: e.clientX, y: e.clientY, hasSelection });
  };

  return (
    <div
      ref={rootRef}
      className="relative flex-1 min-h-0 flex flex-col overflow-hidden"
      style={{ backgroundColor: hasBgImage ? 'transparent' : theme.terminal.background }}
      onClick={(e) => {
        e.stopPropagation();
        if (contextMenu) setContextMenu(null);
      }}
      onContextMenu={handleContextMenu}
    >
      <div
        className={`h-7 px-3 flex items-center justify-between gap-2 border-b text-[11px] font-sans select-none flex-shrink-0 ${
          theme.isLight
            ? 'bg-slate-100/95 border-slate-200 text-slate-600'
            : 'bg-[#0b1220]/95 border-slate-800/80 text-slate-400'
        }`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <TerminalIcon className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          <span className="truncate">
            {mode === 'native' ? t('native_canvas_return_hint') : t('alt_screen_return_hint')}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {onSwitchToBlocks && (
            <button
              type="button"
              onClick={onSwitchToBlocks}
              title={t('repl_switch_blocks_tip')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer shrink-0 ${
                theme.isLight
                  ? 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
                  : 'bg-indigo-950/60 border-indigo-500/40 text-indigo-300 hover:bg-indigo-900/60 hover:text-white'
              }`}
            >
              <Layers className="w-2.5 h-2.5" />
              <span>{t('repl_switch_blocks')}</span>
            </button>
          )}
          {mode === 'native' && onEnableBlockStream && (
            <button
              type="button"
              disabled={enablingBlocks}
              onClick={onEnableBlockStream}
              title={t('native_canvas_enable_blocks_tip')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium transition-colors shrink-0 ${
                enablingBlocks ? 'opacity-60 cursor-wait' : 'cursor-pointer'
              } ${
                theme.isLight
                  ? 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
                  : 'bg-indigo-950/60 border-indigo-500/40 text-indigo-300 hover:bg-indigo-900/60 hover:text-white'
              }`}
            >
              <Layers className="w-2.5 h-2.5" />
              <span>{enablingBlocks ? t('native_canvas_enabling_blocks') : t('native_canvas_enable_blocks')}</span>
            </button>
          )}
          {onForceFold && (
            <button
              type="button"
              onClick={onForceFold}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer shrink-0 ${
                theme.isLight
                  ? 'bg-white border-slate-300 text-slate-600 hover:bg-slate-200/70'
                  : 'bg-slate-900 border-slate-700/80 text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
            >
              <Minimize2 className="w-2.5 h-2.5" />
              <span>{t('alt_screen_force_fold')}</span>
            </button>
          )}
        </div>
      </div>
      {/* Outer padding wrapper (`px-4` matches Block Stream's `px-4` so cols and left margin align 1:1); inner hostRef MUST have zero padding so @xterm/addon-fit never over-counts rows and clips the bottom line */}
      <div
        className="relative flex-1 min-h-0 w-full px-4 py-1 overflow-hidden"
        onClick={(e) => {
          e.stopPropagation();
          if (contextMenu) setContextMenu(null);
          termRef.current?.focus();
        }}
      >
        <TerminalSearchBar
          isOpen={xtermSearch.isOpen}
          query={xtermSearch.query}
          onQueryChange={xtermSearch.setQuery}
          caseSensitive={xtermSearch.caseSensitive}
          onToggleCaseSensitive={xtermSearch.toggleCaseSensitive}
          useRegex={xtermSearch.useRegex}
          onToggleUseRegex={xtermSearch.toggleUseRegex}
          matchCount={xtermSearch.matchCount}
          currentIndex={xtermSearch.currentIndex}
          truncated={xtermSearch.truncated}
          regexError={xtermSearch.regexError}
          focusTrigger={xtermSearch.focusTrigger}
          onPrev={xtermSearch.goPrev}
          onNext={xtermSearch.goNext}
          onClose={xtermSearch.closeSearch}
        />
        <div ref={hostRef} className="w-full h-full overflow-hidden" />
      </div>
      {contextMenu && (
        <TerminalContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          hasSelection={contextMenu.hasSelection}
          showAiProcess={false}
          onToggleAiProcess={() => {}}
          onCopy={() => {
            if (termRef.current?.hasSelection()) {
              navigator.clipboard.writeText(termRef.current.getSelection()).catch(ignoreNonFatal('UnifiedAltScreenCanvas'));
              termRef.current.clearSelection();
            }
          }}
          onPaste={async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (text) {
                pasteToTerminal(text);
              }
            } catch (nonFatalErr) {
              reportNonFatalError('UnifiedAltScreenCanvas', nonFatalErr);
            }
          }}
          onSelectAll={() => {
            termRef.current?.selectAll();
          }}
          onClear={() => {
            termRef.current?.clear();
          }}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
};
