import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { getActiveTheme, useTheme } from '../utils/theme';
import { isAiIntent } from '../utils/aiIntent';
import { ZmodemHandler, ZmodemTransferState } from '../utils/zmodem';
import { useI18n } from '../utils/i18n';
import { Upload, Download, X } from 'lucide-react';

interface InteractiveTerminalProps {
  /** PTY session ID */
  id: string;
  /** Remote session config (null represents local) */
  remoteSession: any | null;
  command: string;
  cwd: string | null;
  isActive?: boolean;
  /** Prior history commands and output */
  initialHistory?: string;
  /** Program exit callback */
  onExit: (exitCode: number, transcript: string) => void;
  /** Callback when remote prompt changes (e.g. [root@ksai ~]#, root@ksai:/home/ks#, or [root@T100-DEV ~]#) */
  onPromptChange?: (prompt: string) => void;
  /** Callback when remote session prompts for password (e.g. 密码： or password: ) */
  onPasswordPromptChange?: (isPassword: boolean) => void;
  /** Callback when remote command finishes and prompt is ready for next input */
  onCommandFinished?: () => void;
  /** Callback to focus bottom input bar on canvas click or typing */
  onFocusInput?: () => void;
  /** Callback when user types @ai directly on terminal screen */
  onAiQuery?: (query: string) => void;
  /** Register buffer content reader for AI context */
  onRegisterBufferReader?: (fn: () => string) => void;
  /** Whether intelligent agent mode is currently active */
  isAgentActive?: boolean;
}

/**
 * Genuine PTY viewport: for interactive programs, su, nested ssh, top, htop, watch, vim, nano, etc.
 * Renders seamlessly within AgentStreamView without duplicate toolbars or extra dialogs.
 */
export const InteractiveTerminal: React.FC<InteractiveTerminalProps> = ({
  id,
  remoteSession,
  command,
  cwd,
  isActive = true,
  initialHistory,
  onExit,
  onPromptChange,
  onPasswordPromptChange,
  onCommandFinished,
  onFocusInput,
  onAiQuery,
  onRegisterBufferReader,
  isAgentActive = false,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const isUserScrolledUpRef = useRef(false);
  const pendingPtyChunksRef = useRef<string[]>([]);
  const performScrollRef = useRef<(deltaY: number, lineCount?: number) => void>(() => {});
  const currentLineRef = useRef<string>('');
  const { t } = useI18n();
  const zmodemHandlerRef = useRef<ZmodemHandler | null>(null);
  const [zmodemState, setZmodemState] = useState<ZmodemTransferState | null>(null);

  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const onPromptChangeRef = useRef(onPromptChange);
  onPromptChangeRef.current = onPromptChange;
  const onPasswordPromptChangeRef = useRef(onPasswordPromptChange);
  onPasswordPromptChangeRef.current = onPasswordPromptChange;
  const onCommandFinishedRef = useRef(onCommandFinished);
  onCommandFinishedRef.current = onCommandFinished;
  const onFocusInputRef = useRef(onFocusInput);
  onFocusInputRef.current = onFocusInput;
  const onAiQueryRef = useRef(onAiQuery);
  onAiQueryRef.current = onAiQuery;
  const isAgentActiveRef = useRef(isAgentActive);
  isAgentActiveRef.current = isAgentActive;

  const { theme } = useTheme();

  // Helper to extract buffer context for AI reasoning
  const getBufferContext = (): string => {
    if (!termRef.current) return '';
    const buf = termRef.current.buffer.active;
    const lines: string[] = [];
    const start = Math.max(0, buf.baseY + buf.cursorY - 40);
    const end = buf.baseY + buf.cursorY;
    for (let i = start; i <= end; i++) {
      const l = buf.getLine(i);
      if (l) {
        lines.push(l.translateToString(true));
      }
    }
    return lines.filter(Boolean).join('\n');
  };

  useEffect(() => {
    if (onRegisterBufferReader) {
      onRegisterBufferReader(getBufferContext);
    }
  }, [onRegisterBufferReader]);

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
    const transcriptChunks: string[] = [];

    const activeTerminalTheme = getActiveTheme().terminal;

    const term = new Terminal({
      fontFamily: '"JetBrainsMonoNL NFM", "JetBrainsMonoNL NFM Regular", "JetBrainsMonoNL Nerd Font Mono", "JetBrainsMonoNL Nerd Font", "JetBrainsMono NFM", "JetBrainsMono Nerd Font", "CaskaydiaCove Nerd Font", "Cascadia Code NF", "Cascadia Mono NF", "MesloLGS NF", "FiraCode Nerd Font", "Hack Nerd Font", "JetBrains Mono", Consolas, "Segoe UI Emoji", "Segoe UI Symbol", monospace',
      fontSize: 12,
      lineHeight: 1.4,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 10000,
      scrollSensitivity: 1.5,
      fastScrollSensitivity: 5,
      convertEol: false,
      macOptionIsMeta: true,
      theme: {
        ...activeTerminalTheme,
        background: activeTerminalTheme.background || '#0c1220',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;

    const safeFit = () => {
      if (!host.clientWidth || !host.clientHeight) return;
      try {
        fit.fit();
      } catch {
        /* Container not yet rendered */
      }
    };
    safeFit();

    // Pre-fill prior history so all previous terminal stream output remains visible and scrollable
    if (initialHistory) {
      let historyFormatted = initialHistory.replace(/\r?\n/g, '\r\n');
      if (isTop) {
        historyFormatted = historyFormatted
          .replace(/^bash-[0-9.]+[#$]\s*/gim, '')
          .replace(/\r\nbash-[0-9.]+[#$]\s*/gim, '\r\n')
          .replace(/^sh-[0-9.]+[#$]\s*/gim, '')
          .replace(/\r\nsh-[0-9.]+[#$]\s*/gim, '\r\n');
      }
      term.write(historyFormatted + '\r\n', () => {
        term.scrollToBottom();
      });
    }

    const finish = (code: number) => {
      if (exited) return;
      exited = true;
      const fullTranscript = transcriptChunks.join('');
      onExitRef.current(code, fullTranscript);
    };

    // Unified smooth scroll wheel / page-up logic
    const performScroll = (deltaY: number, lineCount: number = 3) => {
      if (!isTop || !termRef.current) return;
      const t = termRef.current;

      if (deltaY < 0) {
        t.scrollLines(-lineCount);
        isUserScrolledUpRef.current = t.buffer.active.viewportY < t.buffer.active.baseY;
      } else {
        t.scrollLines(lineCount);
        if (t.buffer.active.viewportY >= t.buffer.active.baseY) {
          isUserScrolledUpRef.current = false;
          const chunks = pendingPtyChunksRef.current.splice(0);
          if (chunks.length) {
            t.write(chunks.join(''));
          }
        }
      }
    };
    performScrollRef.current = performScroll;

    // Key shortcuts: Ctrl+C copy/interrupt, Ctrl+V paste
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

    // Keystroke forwarding & @ai interception on direct canvas typing
    const dataSub = term.onData((data) => {
      if (exited) return;

      // Intercept @ai query or natural language in Agent mode typed directly onto xterm canvas
      if (data === '\r' || data === '\n') {
        const line = currentLineRef.current.trim();
        const sessionType = remoteSession?.session_type || 'ssh';
        const isExplicitAi = /^(@ai|\/ai|\?)\s+/i.test(line);
        const isNaturalLanguage = isAgentActiveRef.current && isAiIntent(line, sessionType);

        if (isExplicitAi || isNaturalLanguage) {
          // Erase the typed line cleanly with Ctrl+U (line-discard) without triggering ^C in shell
          invoke('write_pty', { id, data: '\x15' }).catch(() => {});
          currentLineRef.current = '';
          const query = line.replace(/^(@ai|\/ai|\?)\s+/i, '').trim();
          if (query && onAiQueryRef.current) {
            onAiQueryRef.current(query);
          }
          return;
        }
        currentLineRef.current = '';
      } else if (data === '\x03' || data === '\x15') {
        currentLineRef.current = '';
      } else if (data === '\x7f' || data === '\x08') {
        currentLineRef.current = currentLineRef.current.slice(0, -1);
      } else if (!data.startsWith('\x1b') && data.charCodeAt(0) >= 32) {
        currentLineRef.current += data;
      }

      if (isTop && isUserScrolledUpRef.current) {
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
      if (data === '\x03' && zmodemHandlerRef.current) {
        zmodemHandlerRef.current.abort();
      }
      invoke('write_pty', { id, data }).catch(() => {});
    });

    const resizeSub = term.onResize(({ cols, rows }) => {
      if (exited) return;
      invoke('resize_pty', { id, cols, rows }).catch(() => {});
    });

    // PTY initialization & output listeners
    const startPty = async () => {
      // Initialize ZMODEM protocol handler for rz/sz/rc/zc in interactive commands
      zmodemHandlerRef.current = new ZmodemHandler(
        id,
        (data: Uint8Array) => {
          if (disposed) return;
          term.write(data);
        },
        (state) => {
          setZmodemState(state);
        }
      );

      unlisteners.push(
        await listen<string>(`pty-data-${id}`, (event) => {
          if (exited || disposed) return;
          let raw = event.payload;
          if (!raw) return;

          // Suppress any echoed internal shell startup commands (e.g. export LINES=... stty sane ...)
          if (raw.includes('export LINES=') || raw.includes('stty sane')) {
            const newlineIdx = raw.indexOf('\n');
            if (newlineIdx !== -1) {
              raw = raw.substring(newlineIdx + 1);
            } else {
              return;
            }
          }
          // In fullscreen interactive programs (top, htop, etc.), ignore any raw preliminary shell prompts (e.g. bash-5.1#)
          if (/bash-[0-9.]+[#$]/.test(raw) || /sh-[0-9.]+[#$]/.test(raw)) {
            raw = raw
              .replace(/^bash-[0-9.]+[#$]\s*/gi, '')
              .replace(/\r?\nbash-[0-9.]+[#$]\s*/gi, '\n')
              .replace(/^sh-[0-9.]+[#$]\s*/gi, '')
              .replace(/\r?\nsh-[0-9.]+[#$]\s*/gi, '\n');
            if (!raw.trim()) {
              return;
            }
          }
          if (!raw) return;

          // Detect prompt changes from remote output
          // 1. CentOS / RHEL / Fedora format: [root@ksai ~]# or [ks@ksai ~]$ or [root@T100-DEV ~]#
          // 2. Debian / Ubuntu / Kali / Docker format: root@ksai:/home/ks# or ks@ksai:~$ or root@container:/#
          // 3. Network switch / router format: <BL3F-JG10-10.0.0.27> or [BL3F-JG10-10.0.0.27]
          // 4. Database REPL format: mysql> or postgres=# or sqlite>
          const promptMatch = raw.match(/(?:\[[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+[^\]]*\][#$]|[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+:[^#$\r\n]*[#$]|<[a-zA-Z0-9_.-]+>|\[[a-zA-Z0-9_.-]+\][#$>](?:\s|$)|(?:mysql|mariadb|postgres|sqlite|redis)[^>\r\n]*>)/);
          if (promptMatch && onPromptChangeRef.current) {
            onPromptChangeRef.current(promptMatch[0].trim());
          }

          // Detect password prompt (e.g. 密码： or password: )
          const isPasswordPrompt = /(?:password|密码|passcode)[：:]\s*$/i.test(raw.trimEnd());
          if (onPasswordPromptChangeRef.current) {
            onPasswordPromptChangeRef.current(isPasswordPrompt);
          }

          transcriptChunks.push(raw);
          if (transcriptChunks.length > 500) {
            transcriptChunks.splice(0, 100);
          }

          if (isTop && isUserScrolledUpRef.current) {
            pendingPtyChunksRef.current.push(raw);
            if (pendingPtyChunksRef.current.length > 100) {
              pendingPtyChunksRef.current.shift();
            }
            return;
          }

          if (zmodemHandlerRef.current) {
            zmodemHandlerRef.current.consume(raw);
          } else {
            term.write(raw);
          }
        })
      );

      unlisteners.push(
        await listen<any>(`pty-exit-${id}`, (event) => {
          const code = typeof event.payload === 'number' ? event.payload : (event.payload?.exit_code ?? 0);
          finish(code);
        })
      );

      if (disposed) return;
      safeFit();

      try {
        await invoke('spawn_interactive_command', {
          id,
          session: remoteSession,
          command,
          cwd,
          cols: term.cols || 80,
          rows: term.rows || 24,
        });
      } catch (err: any) {
        const msg = typeof err === 'string' ? err : err?.message || String(err);
        term.write(`\r\n\x1b[31m[Error launching interactive session: ${msg}]\x1b[0m\r\n`);
        setTimeout(() => finish(-1), 2000);
      }
    };

    startPty();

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
      ro.disconnect();
      unlisteners.forEach((u) => u());
      scrollSub.dispose();
      dataSub.dispose();
      resizeSub.dispose();
      if (zmodemHandlerRef.current) {
        zmodemHandlerRef.current.abort();
        zmodemHandlerRef.current = null;
      }
      if (!exited) {
        invoke('close_pty', { id }).catch(() => {});
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (!isActive) return;
    const t = setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* ignore */
      }
      termRef.current?.focus();
    }, 40);
    return () => clearTimeout(t);
  }, [isActive]);

  return (
    <div
      className="w-full h-full relative overflow-hidden select-text px-4 py-2 cursor-text"
      style={{
        backgroundColor: theme.terminal.background || '#0c1220',
      }}
      onWheel={(e) => {
        if (isTop && termRef.current) {
          e.preventDefault();
          performScrollRef.current(e.deltaY, 3);
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
        termRef.current?.focus();
      }}
      onContextMenu={(e) => {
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

      {/* Floating ZMODEM Transfer Status Card */}
      {zmodemState && (
        <div className="absolute bottom-4 right-4 z-40 w-80 p-3 bg-[#0c1220]/95 border border-indigo-500/50 rounded-xl shadow-2xl backdrop-blur-md flex flex-col gap-2 font-sans animate-in fade-in slide-in-from-bottom-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div
                className={`w-6 h-6 rounded-lg flex items-center justify-center ${
                  zmodemState.type === 'upload' ? 'bg-indigo-500/20 text-indigo-400' : 'bg-emerald-500/20 text-emerald-400'
                }`}
              >
                {zmodemState.type === 'upload' ? <Upload className="w-3.5 h-3.5" /> : <Download className="w-3.5 h-3.5" />}
              </div>
              <span className="text-xs font-semibold text-white">
                {zmodemState.type === 'upload' ? t('zmodem_upload_title') : t('zmodem_download_title')}
              </span>
            </div>
            <button
              onClick={() => zmodemHandlerRef.current?.abort()}
              className="p-1 text-slate-400 hover:text-white rounded hover:bg-slate-800 transition-colors cursor-pointer"
              title={t('cancel')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center justify-between text-[11px] text-slate-300">
            <span className="font-mono truncate max-w-[180px]">{zmodemState.fileName}</span>
            <span className="text-slate-400 font-mono">{zmodemState.percentage}%</span>
          </div>

          <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all duration-150 ${
                zmodemState.status === 'completed'
                  ? 'bg-emerald-500'
                  : zmodemState.status === 'error'
                  ? 'bg-rose-500'
                  : 'bg-indigo-500'
              }`}
              style={{ width: `${zmodemState.percentage}%` }}
            />
          </div>

          <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono">
            <span>{zmodemState.speed}</span>
            <span>
              {zmodemState.status === 'completed' ? (
                <span className="text-emerald-400 font-medium">{t('zmodem_transfer_complete')}</span>
              ) : zmodemState.status === 'error' ? (
                <span className="text-rose-400 font-medium">{zmodemState.error || t('zmodem_transfer_failed')}</span>
              ) : (
                <span>
                  {(zmodemState.transferredBytes / 1024).toFixed(0)} KB / {(zmodemState.fileSize / 1024).toFixed(0)} KB
                </span>
              )}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
