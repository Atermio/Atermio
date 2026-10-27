import React, { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { colorizeStreamPayload } from '../utils/terminalColorizer';
import { getActiveTheme, useTheme } from '../utils/theme';

interface InteractiveTerminalProps {
  /** PTY session ID (also used as event suffix) */
  id: string;
  /** Remote session config (null represents local) */
  remoteSession: any | null;
  command: string;
  cwd: string | null;
  isActive?: boolean;
  /** Prior history commands and output (injected into xterm normal buffer for scrolling) */
  initialHistory?: string;
  /** Program exit callback: exit code + transcript text */
  onExit: (exitCode: number, transcript: string) => void;
}

/**
 * Genuine PTY viewport: for fullscreen/interactive programs like top, htop, watch, vim, less, man, and REPLs.
 * Keyboard input, window sizing, buffer management, and scrolling are handled natively by xterm.js.
 */
export const InteractiveTerminal: React.FC<InteractiveTerminalProps> = ({
  id,
  remoteSession,
  command,
  cwd,
  isActive = true,
  initialHistory,
  onExit,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const isUserScrolledUpRef = useRef(false);
  const pendingPtyChunksRef = useRef<string[]>([]);
  const performScrollRef = useRef<(deltaY: number, lineCount?: number) => void>(() => {});
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  const { theme } = useTheme();

  // Pre-fill prior history output into normal buffer for top/htop commands so users can scroll up to view history.
  // Other fullscreen programs (watch, vim, nano) strictly follow native Linux behavior, using exclusive alternate screen.
  const isTop = /^(sudo(\s+-[a-zA-Z]+(\s+\S+)?)*\s+)?(top|htop)\b/i.test(command.trim());

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = theme.terminal;
    }
  }, [theme]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let exited = false;
    const unlisteners: UnlistenFn[] = [];

    const activeTerminalTheme = getActiveTheme().terminal;

    const term = new Terminal({
      fontFamily: '"Cascadia Mono", "JetBrains Mono", Consolas, "Courier New", monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 10000,
      scrollSensitivity: 1.5,
      fastScrollSensitivity: 5,
      convertEol: false,
      macOptionIsMeta: true,
      theme: activeTerminalTheme,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    // Focus terminal immediately after open to prevent outer inputs from retaining focus
    const ensureFocus = () => {
      if (disposed || exited) return;
      term.focus();
    };
    ensureFocus();
    requestAnimationFrame(ensureFocus);
    setTimeout(ensureFocus, 50);
    setTimeout(ensureFocus, 150);

    const safeFit = () => {
      if (!host.clientWidth || !host.clientHeight) return;
      try {
        fit.fit();
      } catch {
        /* Container not yet rendered */
      }
    };
    safeFit();

    // Pre-fill prior history output into normal buffer for top commands.
    // Appends rows of newlines to push history into scrollback buffer,
    // preventing top's initial screen redraw (\x1b[H\x1b[J) from overwriting history lines.
    if (isTop && initialHistory) {
      const historyFormatted = initialHistory.replace(/\r?\n/g, '\r\n');
      const padRows = Math.max(term.rows || 24, 30);
      term.write(historyFormatted + '\r\n' + '\r\n'.repeat(padRows), () => {
        term.scrollToBottom();
      });
    } else {
      const trimmedCmd = command.trim();
      const isSshOrShell = /^(sudo(\s+-[a-zA-Z]+(\s+\S+)?)*\s+)?(ssh|sftp|telnet|ftp|su\b|sudo\s+-i|sudo\s+-s)/i.test(trimmedCmd);
      if (isSshOrShell) {
        term.write(`\x1b[1;38;2;52;211;153m[● NESTED SESSION]\x1b[0m \x1b[38;2;103;232;249m${trimmedCmd}\x1b[0m\r\n\x1b[90mConnecting to remote host with xterm-256color...\x1b[0m\r\n\r\n`);
      }
    }

    // Unified smooth scroll wheel / page-up logic (allowing smooth history inspection in top/htop)
    const performScroll = (deltaY: number, lineCount: number = 3) => {
      if (!isTop || !termRef.current) return;
      const term = termRef.current;

      if (deltaY < 0) {
        // Scroll up: smoothly scroll up to inspect prior output
        term.scrollLines(-lineCount);
        isUserScrolledUpRef.current = term.buffer.active.viewportY < term.buffer.active.baseY;
      } else {
        // Scroll down: smoothly scroll down toward latest content
        term.scrollLines(lineCount);
        if (term.buffer.active.viewportY >= term.buffer.active.baseY) {
          isUserScrolledUpRef.current = false;
          // Viewport reached bottom: flush backlog of live frames immediately
          const chunks = pendingPtyChunksRef.current.splice(0);
          if (chunks.length) {
            term.write(chunks.join(''));
          }
        }
      }
    };
    performScrollRef.current = performScroll;

    // Key shortcuts: Ctrl+C copy/interrupt, Ctrl+V paste, PageUp/PageDown smooth scroll
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const key = ev.key.toLowerCase();
      if ((ev.ctrlKey || ev.metaKey) && key === 'c' && term.hasSelection()) {
        navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && key === 'c') {
        if (term.hasSelection()) navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && key === 'v') {
        navigator.clipboard
          ?.readText()
          .then((t) => t && term.paste(t))
          .catch(() => {});
        return false;
      }
      if (isTop && (key === 'pageup' || (ev.shiftKey && key === 'pageup'))) {
        ev.preventDefault();
        performScroll(-1, Math.max(1, term.rows - 2));
        return false;
      }
      if (isTop && (key === 'pagedown' || (ev.shiftKey && key === 'pagedown'))) {
        ev.preventDefault();
        performScroll(1, Math.max(1, term.rows - 2));
        return false;
      }
      return true;
    });

    const scrollSub = term.onScroll((newY) => {
      if (isTop) {
        isUserScrolledUpRef.current = newY < term.buffer.active.baseY;
        if (!isUserScrolledUpRef.current && pendingPtyChunksRef.current.length > 0) {
          const chunks = pendingPtyChunksRef.current.splice(0);
          if (chunks.length) {
            term.write(chunks.join(''));
          }
        }
      }
    });

    const dataSub = term.onData((data) => {
      if (exited) return;
      if (isTop && isUserScrolledUpRef.current) {
        // User interaction: immediately pull back to bottom and render latest live dashboard
        isUserScrolledUpRef.current = false;
        term.scrollToBottom();
        const chunks = pendingPtyChunksRef.current.splice(0);
        if (chunks.length) {
          term.write(chunks.join(''));
        }
      }
      if (!isTop) {
        term.scrollToBottom();
      }
      invoke('write_pty', { id, data }).catch(() => {});
    });
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (exited) return;
      invoke('resize_pty', { id, cols, rows }).catch(() => {});
    });

    const finish = (code: number) => {
      if (exited) return;
      exited = true;
      // For screen-clearing TUI programs (vim/watch/htop), do not append trailing screen on exit.
      // For more/less/ssh/man/git/apt, retain output to match native terminal behavior.
      const isAlternateScreenExclusive = /^(top|watch|htop|atop|btop|vim|vi|nano|micro|emacs|tmux|screen)\b/i.test(command.trim());
      if (isAlternateScreenExclusive) {
        onExitRef.current(code, '');
        return;
      }
      const buf = term.buffer.normal;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        lines.push(buf.getLine(i)?.translateToString(true) ?? '');
      }
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      while (lines.length && !lines[0].trim()) lines.shift();
      onExitRef.current(code, lines.join('\n'));
    };

    const start = async () => {
      unlisteners.push(
        await listen<string>(`pty-data-${id}`, (e) => {
          let payload = e.payload;
          if (isTop) {
            // Intercept mouse capture mode sequences so wheel scrolling remains dedicated to buffer history
            payload = payload.replace(/\x1b\[\?(?:9|100[0-7]|1015)[hl]/g, '');

            if (isUserScrolledUpRef.current) {
              // When user is scrolling history, buffer live frames to avoid polluting scrollback buffer
              pendingPtyChunksRef.current.push(payload);
              if (pendingPtyChunksRef.current.length > 10) {
                pendingPtyChunksRef.current.shift();
              }
              return;
            }
          }

          let writeData = payload;
          if (!isTop && termRef.current) {
            const isAlt = termRef.current.buffer.active.type === 'alternate';
            writeData = colorizeStreamPayload(payload, isAlt);
          }

          term.write(writeData);
        })
      );
      unlisteners.push(await listen<number>(`pty-exit-${id}`, (e) => finish(Number(e.payload))));
      if (disposed) return;
      safeFit();
      try {
        await invoke('spawn_interactive_command', {
          id,
          session: remoteSession,
          command,
          cwd,
          cols: term.cols,
          rows: term.rows,
        });
      } catch (err) {
        term.write(`\r\n\x1b[31m${String(err)}\x1b[0m\r\n`);
        setTimeout(() => finish(-1), 50);
        return;
      }
      term.focus();
    };
    start();

    // Keyboard fallback: if focus slips to body, pull focus back to xterm input area on keypress
    const handleGlobalKeyDown = (_ev: KeyboardEvent) => {
      if (disposed || exited) return;
      const active = document.activeElement;
      if (!active || active === document.body || active === host || active.tagName === 'BODY') {
        term.focus();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown, true);

    // Intercept mouse wheel during capture phase before xterm.js stopPropagation.
    // Top mechanism: scrolling up views normal history; scrolling down returns to live top dashboard.
    const handleHostWheel = (e: WheelEvent) => {
      if (isTop && termRef.current) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        performScroll(e.deltaY, 3);
      }
    };
    host.addEventListener('wheel', handleHostWheel, { capture: true, passive: false });


    const ro = new ResizeObserver(() => safeFit());
    ro.observe(host);

    return () => {
      disposed = true;
      host.removeEventListener('wheel', handleHostWheel, { capture: true });
      window.removeEventListener('keydown', handleGlobalKeyDown, true);
      ro.disconnect();
      unlisteners.forEach((u) => u());
      scrollSub.dispose();
      dataSub.dispose();
      resizeSub.dispose();
      if (!exited) {
        invoke('close_pty', { id }).catch(() => {});
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // Start once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Re-fit size and focus when switching back to tab/pane
  useEffect(() => {
    if (!isActive) return;
    const t = setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* ignore */
      }
      termRef.current?.focus();
    }, 30);
    return () => clearTimeout(t);
  }, [isActive]);

  return (
    <div
      className="absolute inset-0 z-40 bg-[#090d16] px-2 py-1.5 outline-none focus:outline-none"
      onWheel={(e) => {
        if (isTop && termRef.current) {
          e.preventDefault();
          performScrollRef.current(e.deltaY, 3);
        }
      }}
      // Stop propagation: prevent outer click from pulling focus back to command bar
      onClick={(e) => {
        e.stopPropagation();
        termRef.current?.focus();
      }}
      onMouseDown={(e) => {
        // Note: do NOT call e.preventDefault() here, which would prevent scrollbar dragging
        e.stopPropagation();
        termRef.current?.focus();
      }}
      onContextMenu={(e) => {
        // Right-click: copy if text selected, otherwise paste (PuTTY / Windows Terminal behavior)
        e.preventDefault();
        e.stopPropagation();
        const term = termRef.current;
        if (!term) return;
        if (term.hasSelection()) {
          navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
          term.clearSelection();
        } else {
          navigator.clipboard
            ?.readText()
            .then((t) => t && term.paste(t))
            .catch(() => {});
        }
        term.focus();
      }}
    >
      <div ref={hostRef} className="w-full h-full" />
    </div>
  );
};
