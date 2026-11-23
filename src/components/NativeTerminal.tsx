import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { Session } from '../types';
import { useTheme, getActiveTheme } from '../utils/theme';
import { useI18n } from '../utils/i18n';
import { TerminalContextMenu } from './TerminalContextMenu';
import { ZmodemHandler, ZmodemTransferState } from '../utils/zmodem';
import { Upload, Download, X } from 'lucide-react';

interface NativeTerminalProps {
  session: Session;
  isActive: boolean;
  onUpdateSessionStatus?: (status: 'connected' | 'error' | 'disconnected') => void;
  onUpdateSessionCredentials?: (user?: string, pass?: string) => void;
  onOpenSettings?: () => void;
  onSplitScreen?: (direction: 'right' | 'down' | 'left' | 'up') => void;
  isSplitMode?: boolean;
  onCloseSplit?: () => void;
}

export const NativeTerminal: React.FC<NativeTerminalProps> = ({
  session,
  isActive,
  onUpdateSessionStatus,
  onUpdateSessionCredentials,
  onSplitScreen,
  isSplitMode = false,
  onCloseSplit,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string>(`native-pty-${session.id}`);
  const isStartedRef = useRef<boolean>(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);
  const [isConnected, setIsConnected] = useState<boolean>(true);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const onUpdateSessionStatusRef = useRef(onUpdateSessionStatus);
  onUpdateSessionStatusRef.current = onUpdateSessionStatus;
  const onUpdateSessionCredentialsRef = useRef(onUpdateSessionCredentials);
  onUpdateSessionCredentialsRef.current = onUpdateSessionCredentials;
  const isPromptingUserRef = useRef<boolean>(false);
  const loginBufferRef = useRef<string>('');
  const startPtySessionRef = useRef<((u?: string) => Promise<void>) | null>(null);
  const zmodemHandlerRef = useRef<ZmodemHandler | null>(null);
  const [zmodemState, setZmodemState] = useState<ZmodemTransferState | null>(null);
  const [serialDtr, setSerialDtr] = useState<boolean>(true);
  const [serialRts, setSerialRts] = useState<boolean>(true);
  const isActiveRef = useRef<boolean>(isActive);
  isActiveRef.current = isActive;
  const snapshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Extract clean text snapshot from xterm active buffer and publish to AI Copilot & Inbound MCP Server
  const publishNativeSnapshot = useCallback(() => {
    if (!isActiveRef.current || !termRef.current) return;
    const buf = termRef.current.buffer.active;
    const endLine = buf.baseY + buf.cursorY;
    const startLine = Math.max(0, endLine - 120);
    const lines: string[] = [];
    for (let i = startLine; i <= endLine; i++) {
      const l = buf.getLine(i);
      if (l) {
        lines.push(l.translateToString(true));
      }
    }
    const text = lines.join('\n').trim();
    if (!text) return;
    const sess = sessionRef.current;
    window.dispatchEvent(
      new CustomEvent('aiterminal-pane-snapshot', {
        detail: {
          sessionId: sess.id,
          recentText: text.slice(-12000),
        },
      })
    );
  }, []);

  const scheduleNativeSnapshot = useCallback(() => {
    if (snapshotTimerRef.current) clearTimeout(snapshotTimerRef.current);
    snapshotTimerRef.current = setTimeout(() => {
      publishNativeSnapshot();
    }, 450);
  }, [publishNativeSnapshot]);

  // Sync theme changes
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = theme.terminal;
    }
  }, [theme]);

  // Fit terminal safely
  const safeFit = useCallback(() => {
    const host = hostRef.current;
    const fit = fitRef.current;
    if (!host || !fit || !host.clientWidth || !host.clientHeight) return;
    try {
      fit.fit();
    } catch {
      // Ignore fit before render
    }
  }, []);

  // Window and container resize handler
  useEffect(() => {
    if (!isActive) return;
    safeFit();
    const handleResize = () => safeFit();
    window.addEventListener('resize', handleResize);

    let resizeObserver: ResizeObserver | null = null;
    if (hostRef.current && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => safeFit());
      resizeObserver.observe(hostRef.current);
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      if (resizeObserver) {
        resizeObserver.disconnect();
      }
    };
  }, [isActive, safeFit]);

  // Focus terminal & refresh Copilot snapshot when active
  useEffect(() => {
    if (isActive && termRef.current) {
      setTimeout(() => {
        safeFit();
        termRef.current?.focus();
        publishNativeSnapshot();
      }, 50);
    }
  }, [isActive, safeFit, publishNativeSnapshot]);

  // Initialize xterm and PTY session
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let sessionUnlisteners: UnlistenFn[] = [];
    const unlisteners: UnlistenFn[] = [];
    const ptyId = ptyIdRef.current;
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
      drawBoldTextInBrightColors: true,
      minimumContrastRatio: 4.5,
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
    safeFit();

    // Reconnection helper
    const doReconnect = () => {
      if (!termRef.current) return;
      termRef.current.clear();
      setIsConnected(true);
      startPtySession();
    };

    // Clipboard and shortcut key handling
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const key = ev.key.toLowerCase();
      // Ctrl+C or Cmd+C copy if text is selected
      if ((ev.ctrlKey || ev.metaKey) && key === 'c' && term.hasSelection()) {
        navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        return false;
      }
      // Ctrl+Shift+C copy
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && key === 'c') {
        if (term.hasSelection()) navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      // Ctrl+V or Cmd+V or Shift+Insert paste
      if (((ev.ctrlKey || ev.metaKey) && key === 'v') || (ev.shiftKey && key === 'insert')) {
        navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) {
              if (isPromptingUserRef.current) {
                loginBufferRef.current += text;
                term.write(text);
              } else {
                invoke('write_pty', { id: ptyId, data: text }).catch(() => {});
              }
            }
          })
          .catch(() => {});
        return false;
      }
      return true;
    });

    // Keystroke forwarding, Enter reconnect & inline login prompt
    term.onData((data) => {
      if (disposed) return;
      if (isPromptingUserRef.current) {
        if (data === '\r' || data === '\n') {
          term.write('\r\n');
          const enteredUser = loginBufferRef.current.trim();
          if (enteredUser) {
            isPromptingUserRef.current = false;
            loginBufferRef.current = '';
            onUpdateSessionCredentialsRef.current?.(enteredUser, session.password);
            startPtySession(enteredUser);
          } else {
            term.write('login as: ');
          }
        } else if (data === '\x7f' || data === '\x08') {
          if (loginBufferRef.current.length > 0) {
            loginBufferRef.current = loginBufferRef.current.slice(0, -1);
            term.write('\b \b');
          }
        } else if (data === '\x03') {
          loginBufferRef.current = '';
          term.write('^C\r\nlogin as: ');
        } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
          loginBufferRef.current += data;
          term.write(data);
        }
        return;
      }

      if (!isConnected) {
        if (data === '\r' || data === '\n') {
          doReconnect();
        }
        return;
      }
      term.scrollToBottom();
      if (data === '\x03' && zmodemHandlerRef.current) {
        zmodemHandlerRef.current.abort();
      }
      invoke('write_pty', { id: ptyId, data }).catch(() => {});
    });

    // PTY resize listener
    term.onResize(({ cols, rows }) => {
      if (disposed) return;
      invoke('resize_pty', { id: ptyId, cols, rows }).catch(() => {});
    });

    const startPtySession = async (overrideUser?: string) => {
      const sess = sessionRef.current;
      const effectiveUser = overrideUser || sess.user || null;
      if (sess.type === 'ssh' && !effectiveUser?.trim()) {
        isPromptingUserRef.current = true;
        loginBufferRef.current = '';
        term.write('login as: ');
        return;
      }
      isPromptingUserRef.current = false;
      loginBufferRef.current = '';

      // Reset previous listeners for this PTY
      sessionUnlisteners.forEach((u) => u());
      sessionUnlisteners = [];

      // Initialize ZMODEM protocol handler for rz/sz/rc/zc
      zmodemHandlerRef.current = new ZmodemHandler(
        ptyId,
        (data: Uint8Array) => {
          if (disposed) return;
          term.write(data);
        },
        (state) => {
          setZmodemState(state);
        }
      );

      // 1. Listen for PTY output
      const u1 = await listen<string>(`pty-data-${ptyId}`, (event) => {
        if (disposed) return;
        const raw = event.payload;
        if (raw) {
          if (zmodemHandlerRef.current) {
            zmodemHandlerRef.current.consume(raw);
          } else {
            term.write(raw);
          }
          scheduleNativeSnapshot();
        }
      });

      // 2. Listen for PTY exit
      const u2 = await listen<any>(`pty-exit-${ptyId}`, (event) => {
        if (disposed) return;
        setIsConnected(false);
        onUpdateSessionStatusRef.current?.('disconnected');
        const code = typeof event.payload === 'number' ? event.payload : (event.payload?.exit_code ?? 0);
        term.write(`\r\n\x1b[33m[Process exited with code ${code}. Press Enter to reconnect]\x1b[0m\r\n`);
      });

      sessionUnlisteners.push(u1, u2);

      if (disposed) return;
      safeFit();

      // Build remote session config
      const remoteSession = sess.type !== 'local' ? {
        id: sess.id,
        name: sess.name || sess.id,
        session_type: sess.type,
        host: sess.host || null,
        port: sess.port || (sess.type === 'ssh' ? 22 : 23),
        user: effectiveUser,
        password: sess.password || null,
        key_path: sess.keyPath || null,
        passphrase: (sess as any).passphrase || null,
        jump_host: sess.jumpHost || null,
        proxy_command: sess.proxyCommand || null,
        remote_command: sess.remoteCommand || null,
        serial_port: sess.serialPort || null,
        baud_rate: sess.baudRate || null,
        data_bits: sess.dataBits || null,
        stop_bits: sess.stopBits || null,
        parity: sess.parity || null,
        flow_control: sess.flowControl || 'none',
        ssh_algorithms: sess.sshAlgorithms || 'legacy',
        x11_forwarding: Boolean(sess.x11Forwarding),
      } : null;

      try {
        await invoke('spawn_interactive_command', {
          id: ptyId,
          session: remoteSession,
          command: '', // Empty command triggers native interactive login shell
          cwd: null,
          cols: term.cols || 80,
          rows: term.rows || 24,
        });
        isStartedRef.current = true;
        setIsConnected(true);
        onUpdateSessionStatusRef.current?.('connected');
      } catch (err: any) {
        const msg = typeof err === 'string' ? err : err?.message || String(err);
        term.write(`\r\n\x1b[31m[Error launching native terminal: ${msg}]\x1b[0m\r\n`);
        setIsConnected(false);
        onUpdateSessionStatusRef.current?.('error');
      }
    };

    startPtySessionRef.current = startPtySession;
    // For serial sessions, only acquire the exclusive COM port when Native mode is actually active
    if (sessionRef.current.type !== 'serial' || isActiveRef.current) {
      startPtySession();
    }

    return () => {
      disposed = true;
      if (snapshotTimerRef.current) {
        clearTimeout(snapshotTimerRef.current);
        snapshotTimerRef.current = null;
      }
      if (zmodemHandlerRef.current) {
        zmodemHandlerRef.current.abort();
        zmodemHandlerRef.current = null;
      }
      unlisteners.forEach((u) => u());
      sessionUnlisteners.forEach((u) => u());
      try {
        term.dispose();
      } catch {}
      termRef.current = null;
      fitRef.current = null;
      // Close backend PTY
      invoke('close_pty', { id: ptyId }).catch(() => {});
    };
  }, [session.id, session.connectNonce]);

  const handleManualReconnect = () => {
    if (!termRef.current) return;
    termRef.current.clear();
    setIsConnected(true);
    const sess = sessionRef.current;
    if (sess.type === 'ssh' && !sess.user?.trim()) {
      isPromptingUserRef.current = true;
      loginBufferRef.current = '';
      termRef.current.write('login as: ');
      return;
    }
    startPtySessionRef.current?.();
  };

  return (
    <div
      className="relative w-full h-full flex-1 flex flex-col overflow-hidden select-text"
      style={{ backgroundColor: theme.terminal.background || '#0c1220' }}
      onContextMenu={(e) => {
        e.preventDefault();
        const sel = termRef.current?.hasSelection() ?? false;
        setContextMenu({
          x: e.clientX,
          y: e.clientY,
          hasSelection: sel,
        });
      }}
    >
      {/* Terminal Viewport */}
      <div
        ref={hostRef}
        className="w-full h-full flex-1 overflow-hidden px-2 py-1"
        onClick={() => termRef.current?.focus()}
      />

      {/* Floating ZMODEM Transfer Status Card */}
      {zmodemState && (
        <div className="absolute bottom-4 right-4 z-40 w-80 p-3 bg-[#0c1220]/95 border border-indigo-500/50 rounded-xl shadow-2xl backdrop-blur-md flex flex-col gap-2 font-sans animate-in fade-in slide-in-from-bottom-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className={`w-6 h-6 rounded-lg flex items-center justify-center ${zmodemState.type === 'upload' ? 'bg-indigo-500/20 text-indigo-400' : 'bg-emerald-500/20 text-emerald-400'}`}>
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

          {/* Progress bar */}
          <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all duration-150 ${zmodemState.status === 'completed' ? 'bg-emerald-500' : zmodemState.status === 'error' ? 'bg-rose-500' : 'bg-indigo-500'}`}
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
                <span>{(zmodemState.transferredBytes / 1024).toFixed(0)} KB / {(zmodemState.fileSize / 1024).toFixed(0)} KB</span>
              )}
            </span>
          </div>
        </div>
      )}

      {/* Hardware UART Control Pill (Break / DTR / RTS) for Serial Console */}
      {session.type === 'serial' && isConnected && (
        <div className="absolute top-2 right-4 z-30 px-2.5 py-1 bg-[#0b1120]/90 border border-slate-700/80 rounded-lg text-[11px] font-mono shadow-lg flex items-center gap-1.5 backdrop-blur-sm select-none">
          <span className="text-rose-400 font-semibold">
            {session.serialPort || 'COM1'}@{session.baudRate || 9600}
          </span>
          <button
            type="button"
            onClick={() => invoke('send_serial_break', { id: ptyIdRef.current, durationMs: 250 }).catch(() => {})}
            className="px-1.5 py-0.5 rounded bg-amber-600/20 hover:bg-amber-600/35 border border-amber-500/40 text-amber-300 cursor-pointer transition-colors"
            title={t('serial_break_tip')}
          >
            {t('serial_break_btn')}
          </button>
          <button
            type="button"
            onClick={() => {
              const next = !serialDtr;
              setSerialDtr(next);
              invoke('set_serial_dtr_rts', { id: ptyIdRef.current, dtr: next, rts: null }).catch(() => {});
            }}
            className={`px-1.5 py-0.5 rounded border cursor-pointer transition-colors ${
              serialDtr
                ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                : 'bg-slate-800 border-slate-700 text-slate-500'
            }`}
          >
            {t('serial_dtr_label')}
          </button>
          <button
            type="button"
            onClick={() => {
              const next = !serialRts;
              setSerialRts(next);
              invoke('set_serial_dtr_rts', { id: ptyIdRef.current, dtr: null, rts: next }).catch(() => {});
            }}
            className={`px-1.5 py-0.5 rounded border cursor-pointer transition-colors ${
              serialRts
                ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                : 'bg-slate-800 border-slate-700 text-slate-500'
            }`}
          >
            {t('serial_rts_label')}
          </button>
        </div>
      )}

      {/* Reconnect notice bar if disconnected */}
      {!isConnected && (
        <div className="absolute top-2 right-4 z-30 px-3 py-1 bg-amber-950/80 border border-amber-500/50 rounded-md text-amber-300 text-xs font-mono shadow-lg flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
          <span>{t('session_timeout_disconnected')}</span>
          <button
            type="button"
            onClick={handleManualReconnect}
            className="px-2 py-0.5 bg-amber-600 hover:bg-amber-500 text-white rounded text-[11px] font-sans font-medium transition-colors cursor-pointer"
          >
            {t('manual_reconnect')}
          </button>
        </div>
      )}

      {/* Right Click Context Menu */}
      {contextMenu && (
        <TerminalContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          hasSelection={contextMenu.hasSelection}
          isSplitMode={isSplitMode}
          onSplitScreen={onSplitScreen}
          onCloseSplit={onCloseSplit}
          showAiProcess={false}
          onToggleAiProcess={() => {}}
          onCopy={() => {
            if (termRef.current?.hasSelection()) {
              navigator.clipboard.writeText(termRef.current.getSelection()).catch(() => {});
              termRef.current.clearSelection();
            }
          }}
          onPaste={async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (text) {
                invoke('write_pty', { id: ptyIdRef.current, data: text }).catch(() => {});
              }
            } catch {}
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
