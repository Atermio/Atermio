import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { Session, TotpEntrySummary } from '../types';
import { useTheme, getActiveTheme } from '../utils/theme';
import { useI18n } from '../utils/i18n';
import { buildJumpHostAuthPayload, buildSshProxyPayload } from '../utils/sshProxy';
import { TerminalContextMenu } from './TerminalContextMenu';
import { TerminalSearchBar } from './TerminalSearchBar';
import { PinnedSnippetsBar } from './PinnedSnippetsBar';
import { useXtermSearch } from '../hooks/useXtermSearch';
import { ZmodemHandler, ZmodemTransferState, base64ToUint8Array } from '../utils/zmodem';
import { detectTotpChallenge } from '../utils/totpDetector';
import { generateSingleTotpCode, listTotpEntries } from '../utils/vault';
import { createXtermLinkHandler, registerXtermUrlLinkProvider } from '../utils/xtermLinks';
import {
  getAppearance,
  getEffectiveTerminalFontFamily,
  useAppearance,
  useTerminalBackgroundUrl,
} from '../utils/appearance';
import { Upload, Download, X, KeyRound, Send } from 'lucide-react';
import { getErrorMessage, ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import { getSavedTerminalContextBudget } from '../utils/aiContextBudget';

interface NativeTerminalProps {
  session: Session;
  isActive: boolean;
  isViewSelected?: boolean;
  onUpdateSessionStatus?: (status: 'connected' | 'error' | 'disconnected') => void;
  onUpdateSessionCredentials?: (user?: string, pass?: string) => void;
  onOpenSettings?: () => void;
  onSplitScreen?: (direction: 'right' | 'down' | 'left' | 'up') => void;
  isSplitMode?: boolean;
  onUnsplitPane?: () => void;
  onCloseSplit?: () => void;
  onRestoreSingle?: () => void;
}

export const NativeTerminal: React.FC<NativeTerminalProps> = ({
  session,
  isActive,
  isViewSelected = true,
  onUpdateSessionStatus,
  onUpdateSessionCredentials,
  onSplitScreen,
  isSplitMode = false,
  onUnsplitPane,
  onCloseSplit,
  onRestoreSingle,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const { appearance, terminalFontFamily } = useAppearance();
  const bgImageUrl = useTerminalBackgroundUrl();
  const hasBgImage = Boolean(bgImageUrl);
  const hasBgImageRef = useRef(hasBgImage);
  hasBgImageRef.current = hasBgImage;
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string>(`native-pty-${session.id}`);
  const isStartedRef = useRef<boolean>(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);
  const [isConnected, setIsConnected] = useState<boolean>(true);
  const isConnectedRef = useRef<boolean>(isConnected);
  isConnectedRef.current = isConnected;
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
  const xtermSearch = useXtermSearch({ termRef, isActive });

  // 2FA challenge detection & Bastion Expect state
  const outputTailRef = useRef<string>('');
  const lastTotpTriggerRef = useRef<number>(0);
  const expectStepIndexRef = useRef<number>(0);
  const [totpPrompt, setTotpPrompt] = useState<{
    promptText: string;
    entries: TotpEntrySummary[];
    selectedId: string;
    code: string;
    remaining: number;
    statusNote?: string;
  } | null>(null);

  const injectTotpCodeIntoPty = useCallback(async (entryId: string, waitRollover = true) => {
    try {
      const live = await generateSingleTotpCode(entryId, waitRollover ? 3 : 0);
      await invoke('suppress_recording_secret', {
        sessionId: sessionRef.current.id,
        durationMs: 900,
      }).catch(ignoreNonFatal('NativeTerminal'));
      await invoke('write_pty', {
        id: ptyIdRef.current,
        data: `${live.code}\r`,
      });
      setTotpPrompt(null);
    } catch (err: unknown) {
      console.warn('2FA code injection failed:', err);
    }
  }, []);

  // Refresh live code inside the floating 2FA prompt bar every second while visible
  const selectedTotpId = totpPrompt?.selectedId || '';
  useEffect(() => {
    if (!selectedTotpId) return;
    const timer = setInterval(async () => {
      try {
        const live = await generateSingleTotpCode(selectedTotpId, 0);
        setTotpPrompt((prev) =>
          prev && prev.selectedId === selectedTotpId
            ? { ...prev, code: live.code, remaining: live.remainingSeconds }
            : prev
        );
      } catch (nonFatalErr) {
        reportNonFatalError('NativeTerminal', nonFatalErr);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [selectedTotpId]);

  // Extract clean text snapshot from xterm active buffer and publish to AI Copilot & Inbound MCP Server
  const publishNativeSnapshot = useCallback(() => {
    if (!isActiveRef.current || !termRef.current) return;
    const budget = getSavedTerminalContextBudget();
    const buf = termRef.current.buffer.active;
    const endLine = buf.baseY + buf.cursorY;
    const startLine = Math.max(0, endLine - budget.bufferLines);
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
      new CustomEvent('atermio-pane-snapshot', {
        detail: {
          sessionId: sess.id,
          recentText: text.slice(-budget.totalMaxChars),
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

  // Fit terminal safely
  const safeFit = useCallback(() => {
    const host = hostRef.current;
    const fit = fitRef.current;
    if (!host || !fit || !host.clientWidth || !host.clientHeight) return;
    try {
      fit.fit();
    } catch (nonFatalErr) {
      reportNonFatalError('NativeTerminal', nonFatalErr);
    }
  }, []);

  // Sync theme & background transparency changes
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = {
        ...theme.terminal,
        background: hasBgImage ? 'rgba(0, 0, 0, 0)' : (theme.terminal.background || '#0c1220'),
      };
    }
  }, [theme, hasBgImage]);

  // Sync typography & cursor appearance changes dynamically and refit PTY geometry
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalFontFamily;
    term.options.fontSize = appearance.terminalFontSize;
    term.options.lineHeight = appearance.terminalLineHeight;
    term.options.cursorStyle = appearance.cursorStyle;
    term.options.cursorBlink = appearance.cursorBlink;
    safeFit();
  }, [
    terminalFontFamily,
    appearance.terminalFontSize,
    appearance.terminalLineHeight,
    appearance.cursorStyle,
    appearance.cursorBlink,
    safeFit,
  ]);

  // Window and container resize handler
  useEffect(() => {
    if (!isActive) return;
    safeFit();
    const handleResize = () => safeFit();
    window.addEventListener('resize', handleResize);

    let resizeObserver: ResizeObserver | null = null;
    let resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    if (hostRef.current && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
        resizeDebounceTimer = setTimeout(() => {
          resizeDebounceTimer = null;
          safeFit();
        }, 50);
      });
      resizeObserver.observe(hostRef.current);
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      if (resizeDebounceTimer) {
        clearTimeout(resizeDebounceTimer);
      }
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
    const initAppearance = getAppearance();

    const term = new Terminal({
      fontFamily: getEffectiveTerminalFontFamily(initAppearance),
      fontSize: initAppearance.terminalFontSize,
      lineHeight: initAppearance.terminalLineHeight,
      cursorStyle: initAppearance.cursorStyle,
      cursorBlink: initAppearance.cursorBlink,
      allowTransparency: true,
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
        background: hasBgImageRef.current
          ? 'rgba(0, 0, 0, 0)'
          : (activeTerminalTheme.background || '#0c1220'),
      },
      linkHandler: createXtermLinkHandler(),
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    const linkProviderDisp = registerXtermUrlLinkProvider(term);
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
      // Ctrl+C or Cmd+C copy if text is selected
      if ((ev.ctrlKey || ev.metaKey) && key === 'c' && term.hasSelection()) {
        navigator.clipboard?.writeText(term.getSelection()).catch(ignoreNonFatal('NativeTerminal'));
        term.clearSelection();
        return false;
      }
      // Ctrl+Shift+C copy
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && key === 'c') {
        if (term.hasSelection()) navigator.clipboard?.writeText(term.getSelection()).catch(ignoreNonFatal('NativeTerminal'));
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
                invoke('write_pty', { id: ptyId, data: text }).catch(ignoreNonFatal('NativeTerminal'));
              }
            }
          })
          .catch(ignoreNonFatal('NativeTerminal'));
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
            onUpdateSessionCredentialsRef.current?.(enteredUser, sessionRef.current.password);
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

      if (!isConnectedRef.current) {
        if (data === '\r' || data === '\n') {
          doReconnect();
        }
        return;
      }
      term.scrollToBottom();
      if (data === '\x03' && zmodemHandlerRef.current) {
        zmodemHandlerRef.current.abort();
      }
      invoke('write_pty', { id: ptyId, data }).catch(ignoreNonFatal('NativeTerminal'));
    });

    // PTY resize listener
    term.onResize(({ cols, rows }) => {
      if (disposed) return;
      invoke('resize_pty', { id: ptyId, cols, rows }).catch(ignoreNonFatal('NativeTerminal'));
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

      // 0. Listen for lossless raw binary PTY events (ZMODEM on Unix PTY)
      const uRaw = await listen<string>(`pty-raw-${ptyId}`, (event) => {
        if (disposed) return;
        const b64 = event.payload;
        if (!b64) return;
        const bytes = base64ToUint8Array(b64);
        if (zmodemHandlerRef.current) {
          zmodemHandlerRef.current.consume(bytes);
        } else {
          term.write(bytes);
        }
      });
      sessionUnlisteners.push(uRaw);

      // 1. Listen for PTY output
      outputTailRef.current = '';
      expectStepIndexRef.current = 0;
      let sshConnectedReported = sess.type !== 'ssh';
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

          // Rolling tail buffer for 2FA challenge & Bastion Expect step matching
          outputTailRef.current = (outputTailRef.current + raw).slice(-600);
          const curSess = sessionRef.current;

          // Mark SSH session `connected` only after real post-handshake PTY output arrives
          // (never prematurely at spawn time while ssh.exe is still authenticating or prompting).
          if (!sshConnectedReported) {
            const plainChunk = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();
            if (plainChunk) {
              const lowerChunk = plainChunk.toLowerCase();
              const isAuthOrErrLine =
                lowerChunk.includes('permission denied') ||
                lowerChunk.includes('authentication failed') ||
                lowerChunk.includes('connection timed out') ||
                lowerChunk.includes('connection refused') ||
                lowerChunk.includes('connection reset') ||
                lowerChunk.includes('host key verification failed') ||
                lowerChunk.includes('are you sure you want to continue connecting') ||
                lowerChunk.endsWith('password:') ||
                lowerChunk.includes('verification code:') ||
                lowerChunk.includes('passphrase for key');
              if (!isAuthOrErrLine) {
                sshConnectedReported = true;
                onUpdateSessionStatusRef.current?.('connected');
              }
            }
          }

          // (A) Menu-driven Bastion Expect auto-navigation chain
          if (curSess.bastionExpectSteps && expectStepIndexRef.current < curSess.bastionExpectSteps.length) {
            const step = curSess.bastionExpectSteps[expectStepIndexRef.current];
            try {
              const rx = new RegExp(step.expectPattern, 'i');
              if (rx.test(outputTailRef.current)) {
                expectStepIndexRef.current += 1;
                outputTailRef.current = '';
                const delay = Math.max(80, step.delayMs ?? 250);
                setTimeout(async () => {
                  if (disposed) return;
                  let textToSend = step.sendText
                    .replace(/\{target_host\}/g, curSess.host || '')
                    .replace(/\{target_user\}/g, curSess.user || '');
                  if (step.useTotp && curSess.totpEntryId) {
                    const live = await generateSingleTotpCode(curSess.totpEntryId, 3).catch(() => null);
                    if (live) {
                      textToSend = textToSend.includes('{totp}')
                        ? textToSend.replace(/\{totp\}/g, live.code)
                        : live.code;
                    }
                  }
                  if (step.isSecret || step.useTotp) {
                    await invoke('suppress_recording_secret', {
                      sessionId: curSess.id,
                      durationMs: 900,
                    }).catch(ignoreNonFatal('NativeTerminal'));
                  }
                  await invoke('write_pty', { id: ptyId, data: `${textToSend}\r` }).catch(ignoreNonFatal('NativeTerminal'));
                }, delay);
              }
            } catch (nonFatalErr) {
              reportNonFatalError('NativeTerminal', nonFatalErr);
            }
          }

          // (B) Full-protocol 2FA challenge detection (SSH / Bastion / Telnet / Serial)
          const nowMs = Date.now();
          if (nowMs - lastTotpTriggerRef.current > 12_000) {
            const matchedPrompt = detectTotpChallenge(outputTailRef.current);
            if (matchedPrompt) {
              lastTotpTriggerRef.current = nowMs;
              outputTailRef.current = '';
              void (async () => {
                const allEntries = await listTotpEntries();
                if (disposed || allEntries.length === 0) return;
                const boundId = curSess.totpEntryId && allEntries.some((e) => e.id === curSess.totpEntryId)
                  ? curSess.totpEntryId
                  : allEntries[0].id;
                if (curSess.totpAutoFill && curSess.totpEntryId && boundId === curSess.totpEntryId) {
                  await injectTotpCodeIntoPty(boundId, true);
                  return;
                }
                try {
                  const live = await generateSingleTotpCode(boundId, 0);
                  if (!disposed) {
                    setTotpPrompt({
                      promptText: matchedPrompt,
                      entries: allEntries,
                      selectedId: boundId,
                      code: live.code,
                      remaining: live.remainingSeconds,
                    });
                  }
                } catch (nonFatalErr) {
                  reportNonFatalError('NativeTerminal', nonFatalErr);
                }
              })();
            }
          }
        }
      });

      // 2. Listen for PTY exit
      const u2 = await listen<number | { exit_code?: number }>(`pty-exit-${ptyId}`, (event) => {
        if (disposed) return;
        setIsConnected(false);
        onUpdateSessionStatusRef.current?.('disconnected');
        const code = typeof event.payload === 'number' ? event.payload : (event.payload?.exit_code ?? 0);
        term.write(`\r\n\x1b[33m[Process exited with code ${code}. Press Enter to reconnect]\x1b[0m\r\n`);
      });

      sessionUnlisteners.push(u1, u2);

      if (disposed) {
        sessionUnlisteners.splice(0).forEach((fn) => fn());
        return;
      }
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
        managed_key_id: sess.managedKeyId || null,
        totp_entry_id: sess.totpEntryId || null,
        totp_auto_fill: Boolean(sess.totpAutoFill),
        passphrase: sess.passphrase || null,
        jump_host: sess.jumpHost || null,
        ...buildJumpHostAuthPayload(sess),
        proxy_command: sess.proxyCommand || null,
        ...buildSshProxyPayload(sess),
        remote_command: sess.remoteCommand || null,
        serial_port: sess.serialPort || null,
        baud_rate: sess.baudRate || null,
        data_bits: sess.dataBits || null,
        stop_bits: sess.stopBits || null,
        parity: sess.parity || null,
        flow_control: sess.flowControl || 'none',
        ssh_algorithms: sess.sshAlgorithms || 'legacy',
        encoding: sess.encoding || null,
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
        // For SSH sessions, defer `connected` status until actual post-auth PTY output arrives
        // so secondary services (e.g. FileManager SFTP) never race ahead of ssh.exe authentication.
        if (sess.type !== 'ssh') {
          onUpdateSessionStatusRef.current?.('connected');
        }
      } catch (err: unknown) {
        const msg = getErrorMessage(err);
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
        linkProviderDisp.dispose();
        term.dispose();
      } catch (nonFatalErr) { reportNonFatalError('NativeTerminal', nonFatalErr); }
      termRef.current = null;
      fitRef.current = null;
      // Close backend PTY
      invoke('close_pty', { id: ptyId }).catch(ignoreNonFatal('NativeTerminal'));
    };
  }, [session.id, session.connectNonce, injectTotpCodeIntoPty, safeFit, scheduleNativeSnapshot]);

  // Support snippet/pinned-bar command execution & insertion when Native mode is selected
  const isViewSelectedRef = useRef(isViewSelected);
  isViewSelectedRef.current = isViewSelected;

  useEffect(() => {
    const onBroadcast = (e: Event) => {
      if (!isViewSelectedRef.current || !isStartedRef.current) return;
      const customEv = e as CustomEvent<{ commandsBySessionId?: Record<string, string> }>;
      const cmdForThisSession = customEv.detail?.commandsBySessionId?.[session.id];
      if (cmdForThisSession !== undefined && cmdForThisSession.length > 0) {
        invoke('write_pty', { id: ptyIdRef.current, data: `${cmdForThisSession}\r` }).catch(ignoreNonFatal('NativeTerminal'));
        termRef.current?.focus();
      }
    };
    const onInsert = (e: Event) => {
      if (!isViewSelectedRef.current || !isStartedRef.current) return;
      const customEv = e as CustomEvent<{ targetSessionId?: string; command?: string }>;
      if (customEv.detail?.command !== undefined) {
        if (!customEv.detail.targetSessionId || customEv.detail.targetSessionId === session.id) {
          invoke('write_pty', { id: ptyIdRef.current, data: customEv.detail.command }).catch(ignoreNonFatal('NativeTerminal'));
          termRef.current?.focus();
        }
      }
    };
    window.addEventListener('atermio-broadcast-command', onBroadcast);
    window.addEventListener('atermio-insert-command', onInsert);
    return () => {
      window.removeEventListener('atermio-broadcast-command', onBroadcast);
      window.removeEventListener('atermio-insert-command', onInsert);
    };
  }, [session.id]);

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
      style={{ backgroundColor: hasBgImage ? 'transparent' : (theme.terminal.background || '#0c1220') }}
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
      {/* Terminal Viewport: outer padding wrapper keeps hostRef padding at 0 so @xterm/addon-fit never clips the bottom row */}
      <div
        className="w-full flex-1 min-h-0 overflow-hidden px-2 py-1"
        onClick={() => termRef.current?.focus()}
      >
        <div ref={hostRef} className="w-full h-full overflow-hidden" />
      </div>

      {/* Pinned quick-command bar (single-pane mode) */}
      {!isSplitMode && <PinnedSnippetsBar targetSessionId={session.id} />}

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
                <span className="text-rose-400 font-medium">
                  {zmodemState.conptyCorrupted
                    ? t('zmodem_conpty_hint')
                    : zmodemState.error || t('zmodem_transfer_failed')}
                </span>
              ) : (
                <span>{(zmodemState.transferredBytes / 1024).toFixed(0)} KB / {(zmodemState.fileSize / 1024).toFixed(0)} KB</span>
              )}
            </span>
          </div>
          {zmodemState.savedPath && (
            <div className="text-[10px] text-emerald-300/90 font-mono break-all leading-snug">
              {t('zmodem_saved_to')}: {zmodemState.savedPath}
            </div>
          )}
        </div>
      )}

      {/* Built-in xterm.js buffer search bar (Ctrl+F / F3 / Shift+F3) */}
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

      {/* Hardware UART Control Pill (Break / DTR / RTS) for Serial Console */}
      {session.type === 'serial' && isConnected && (
        <div className="absolute top-2 right-4 z-30 px-2.5 py-1 bg-[#0b1120]/90 border border-slate-700/80 rounded-lg text-[11px] font-mono shadow-lg flex items-center gap-1.5 backdrop-blur-sm select-none">
          <span className="text-rose-400 font-semibold">
            {session.serialPort || 'COM1'}@{session.baudRate || 9600}
          </span>
          <button
            type="button"
            onClick={() => invoke('send_serial_break', { id: ptyIdRef.current, durationMs: 250 }).catch(ignoreNonFatal('NativeTerminal'))}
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
              invoke('set_serial_dtr_rts', { id: ptyIdRef.current, dtr: next, rts: null }).catch(ignoreNonFatal('NativeTerminal'));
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
              invoke('set_serial_dtr_rts', { id: ptyIdRef.current, dtr: null, rts: next }).catch(ignoreNonFatal('NativeTerminal'));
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

      {/* Floating 2FA Challenge Quick-Fill Capsule */}
      {totpPrompt && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-40 max-w-[92%] px-3.5 py-2 bg-[#0c1220]/95 border border-indigo-500/60 rounded-2xl shadow-2xl backdrop-blur-md flex flex-wrap items-center gap-2.5 text-xs">
          <span className="flex items-center gap-1.5 text-sky-300 font-medium">
            <KeyRound className="w-4 h-4 flex-shrink-0" />
            <span>{t('totp_detected_banner')}</span>
          </span>
          {totpPrompt.entries.length > 1 && (
            <select
              value={totpPrompt.selectedId}
              onChange={async (e) => {
                const nextId = e.target.value;
                try {
                  const live = await generateSingleTotpCode(nextId, 0);
                  setTotpPrompt((prev) =>
                    prev
                      ? { ...prev, selectedId: nextId, code: live.code, remaining: live.remainingSeconds }
                      : null
                  );
                } catch (nonFatalErr) { reportNonFatalError('NativeTerminal', nonFatalErr); }
              }}
              className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200 max-w-[160px]"
            >
              {totpPrompt.entries.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          )}
          <span className="rr-mask px-2 py-0.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-sm font-bold text-emerald-300 tracking-wider">
            {totpPrompt.code.length === 6
              ? `${totpPrompt.code.slice(0, 3)} ${totpPrompt.code.slice(3)}`
              : totpPrompt.code}
            <span className="ml-1.5 text-[10px] font-normal text-slate-400">
              {totpPrompt.remaining}s
            </span>
          </span>
          <button
            type="button"
            onClick={() => void injectTotpCodeIntoPty(totpPrompt.selectedId, true)}
            className="px-3 py-1 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 text-white font-semibold hover:opacity-95 flex items-center gap-1 cursor-pointer"
          >
            <Send className="w-3 h-3" />
            {t('totp_fill_now_btn')}
          </button>
          <button
            type="button"
            onClick={() => setTotpPrompt(null)}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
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
          onUnsplitPane={onUnsplitPane}
          onCloseSplit={onCloseSplit}
          onRestoreSingle={onRestoreSingle}
          showAiProcess={false}
          onToggleAiProcess={() => {}}
          onCopy={() => {
            if (termRef.current?.hasSelection()) {
              navigator.clipboard.writeText(termRef.current.getSelection()).catch(ignoreNonFatal('NativeTerminal'));
              termRef.current.clearSelection();
            }
          }}
          onPaste={async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (text) {
                invoke('write_pty', { id: ptyIdRef.current, data: text }).catch(ignoreNonFatal('NativeTerminal'));
              }
            } catch (nonFatalErr) { reportNonFatalError('NativeTerminal', nonFatalErr); }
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
