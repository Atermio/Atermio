import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { getActiveTheme, useTheme } from '../utils/theme';
import { isAiIntent, detectSubCliKind } from '../utils/aiIntent';
import { ZmodemHandler, ZmodemTransferState, base64ToUint8Array } from '../utils/zmodem';
import { useI18n } from '../utils/i18n';
import { Upload, Download, X, Sparkles, Send, Play, CornerDownLeft, Loader2 } from 'lucide-react';
import { AiConfig, AiSuggestion, RemoteSessionPayload } from '../types';
import { getKbConfig, getSavedMcpServers } from '../utils/aiEcosystem';
import { createXtermLinkHandler, registerXtermUrlLinkProvider } from '../utils/xtermLinks';
import {
  getAppearance,
  getEffectiveTerminalFontFamily,
  useAppearance,
  useTerminalBackgroundUrl,
} from '../utils/appearance';
import { getErrorMessage, ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import { TerminalSearchBar } from './TerminalSearchBar';
import { useXtermSearch } from '../hooks/useXtermSearch';
import {
  resolveTerminalContextBudget,
  truncateTerminalContextTail,
} from '../utils/aiContextBudget';

interface InteractiveTerminalProps {
  /** PTY session ID */
  id: string;
  /** Remote session config (null represents local) */
  remoteSession: RemoteSessionPayload | null;
  command: string;
  cwd: string | null;
  isActive?: boolean;
  /** Prior history commands and output */
  initialHistory?: string;
  /** Program exit callback (`usedAltScreen` indicates full-screen TUI like vim/top vs line REPL like mysql/docker exec) */
  onExit: (exitCode: number, transcript: string, usedAltScreen: boolean) => void;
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
  /** AI configuration for inline sub-CLI assistant overlay */
  aiConfig?: AiConfig;
  /** Parent session ID for live Copilot/MCP snapshot emission */
  parentSessionId?: string;
  /** Parent session name for live Copilot/MCP snapshot emission */
  parentSessionName?: string;
  /** Active environment description (e.g. MySQL / Redis / Docker container) */
  environmentLabel?: string;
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
  aiConfig,
  parentSessionId,
  parentSessionName: _parentSessionName,
  environmentLabel,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const xtermSearch = useXtermSearch({ termRef, isActive });
  const isUserScrolledUpRef = useRef(false);
  const pendingPtyChunksRef = useRef<string[]>([]);
  const performScrollRef = useRef<(deltaY: number, lineCount?: number) => void>(() => {});
  const currentLineRef = useRef<string>('');
  const usedAltScreenRef = useRef<boolean>(false);
  const detectedPromptRef = useRef<string>('');
  const isPasswordPromptRef = useRef<boolean>(false);
  const isInlinePromptRef = useRef<boolean>(false);
  const snapshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { t, lang } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const zmodemHandlerRef = useRef<ZmodemHandler | null>(null);
  const [zmodemState, setZmodemState] = useState<ZmodemTransferState | null>(null);

  // Floating sub-CLI AI Assistant overlay state (for docker exec / mysql / psql / redis-cli / python)
  const [aiBarOpen, setAiBarOpen] = useState(false);
  const [aiQueryText, setAiQueryText] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiResult, setAiResult] = useState<AiSuggestion | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const aiInputRef = useRef<HTMLInputElement>(null);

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
  const { appearance, terminalFontFamily } = useAppearance();
  const bgImageUrl = useTerminalBackgroundUrl();
  const hasBgImage = Boolean(bgImageUrl);
  const hasBgImageRef = useRef(hasBgImage);
  hasBgImageRef.current = hasBgImage;

  // Helper to extract buffer context for AI reasoning & live snapshots
  const getBufferContext = (maxLines = 60): string => {
    if (!termRef.current) return '';
    const buf = termRef.current.buffer.active;
    const lines: string[] = [];
    const end = buf.baseY + buf.cursorY;
    const start = Math.max(0, end - maxLines);
    for (let i = start; i <= end; i++) {
      const l = buf.getLine(i);
      if (l) {
        lines.push(l.translateToString(true));
      }
    }
    return lines.filter(Boolean).join('\n');
  };

  const publishInteractiveSnapshot = () => {
    if (!parentSessionId || !termRef.current) return;
    const budget = resolveTerminalContextBudget(aiConfig);
    const text = getBufferContext(budget.bufferLines);
    if (!text.trim()) return;
    window.dispatchEvent(
      new CustomEvent('atermio-pane-snapshot', {
        detail: {
          sessionId: parentSessionId,
          recentText: truncateTerminalContextTail(text, budget.totalMaxChars),
        },
      })
    );
  };

  const submitSubCliAiQuery = async (rawPrompt: string) => {
    const query = rawPrompt.trim();
    if (!query || aiLoading) return;
    setAiBarOpen(true);
    setAiQueryText(query);
    setAiLoading(true);
    setAiError(null);
    setAiResult(null);
    try {
      const kbCfg = getKbConfig();
      const mcpServers = getSavedMcpServers().filter((s) => s.enabled);
      const budget = resolveTerminalContextBudget(aiConfig);
      const bufferCtx = truncateTerminalContextTail(
        getBufferContext(budget.bufferLines),
        budget.totalMaxChars
      );
      const envDesc =
        environmentLabel ||
        `Interactive Sub-CLI (${command}${detectedPromptRef.current ? ` · prompt: ${detectedPromptRef.current}` : ''})`;
      const suggestion = await invoke<AiSuggestion>('ask_ai', {
        prompt: query,
        context: bufferCtx,
        apiKey: aiConfig?.apiKey || null,
        baseUrl: aiConfig?.baseUrl || null,
        model: aiConfig?.model || null,
        systemPrompt: aiConfig?.systemPrompt || null,
        environment: envDesc,
        language: lang,
        attachments: null,
        toolsEnabled: aiConfig?.toolsEnabled !== false,
        matchedSkill: null,
        sessionContext: remoteSession || null,
        kbSources: kbCfg.sources,
        kbEnabled: kbCfg.enabled,
        mcpServers,
      });
      setAiResult(suggestion);
    } catch (err: unknown) {
      setAiError(getErrorMessage(err));
    } finally {
      setAiLoading(false);
    }
  };
  const submitSubCliAiQueryRef = useRef(submitSubCliAiQuery);
  submitSubCliAiQueryRef.current = submitSubCliAiQuery;

  const injectCommandIntoPty = (cmd: string, execute: boolean) => {
    const clean = cmd.replace(/\r?\n/g, ' ').trim();
    if (!clean) return;
    invoke('write_pty', { id, data: execute ? `${clean}\r` : clean }).catch(ignoreNonFatal('InteractiveTerminal'));
    setAiResult(null);
    setAiQueryText('');
    setAiBarOpen(false);
    termRef.current?.focus();
  };

  const aiConfigRef = useRef(aiConfig);
  aiConfigRef.current = aiConfig;

  useEffect(() => {
    if (onRegisterBufferReader) {
      onRegisterBufferReader(() => {
        const budget = resolveTerminalContextBudget(aiConfigRef.current);
        return truncateTerminalContextTail(
          getBufferContext(budget.bufferLines),
          budget.totalMaxChars
        );
      });
    }
  }, [onRegisterBufferReader]);

  const isTop = /^(sudo(\s+-[a-zA-Z]+(\s+\S+)?)*\s+)?(top|htop)\b/i.test(command.trim());

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = {
        ...theme.terminal,
        background: hasBgImage ? 'rgba(0, 0, 0, 0)' : (theme.terminal.background || '#0c1220'),
      };
    }
  }, [theme, hasBgImage]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalFontFamily;
    term.options.fontSize = appearance.terminalFontSize;
    term.options.lineHeight = appearance.terminalLineHeight;
    term.options.cursorStyle = appearance.cursorStyle;
    term.options.cursorBlink = appearance.cursorBlink;
    try {
      const host = hostRef.current;
      if (host && host.clientWidth > 0 && host.clientHeight > 0) {
        fitRef.current?.fit();
      }
    } catch (nonFatalErr) {
      reportNonFatalError('InteractiveTerminal', nonFatalErr);
    }
  }, [
    terminalFontFamily,
    appearance.terminalFontSize,
    appearance.terminalLineHeight,
    appearance.cursorStyle,
    appearance.cursorBlink,
  ]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let exited = false;
    const unlisteners: UnlistenFn[] = [];
    const transcriptChunks: string[] = [];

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

    const safeFit = () => {
      if (!host.clientWidth || !host.clientHeight) return;
      try {
        fit.fit();
      } catch (nonFatalErr) {
        reportNonFatalError('InteractiveTerminal', nonFatalErr);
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
      // Extract clean readable normal-buffer lines if this was a line-oriented REPL / container shell
      // (mysql, psql, redis-cli, python, docker exec -it) rather than an alternate-screen TUI (vim/top/less).
      let cleanTranscript: string;
      if (!usedAltScreenRef.current && termRef.current) {
        const normalBuf = termRef.current.buffer.normal;
        const total = normalBuf.length;
        const startIdx = Math.max(0, total - 400);
        const extracted: string[] = [];
        for (let i = startIdx; i < total; i++) {
          const line = normalBuf.getLine(i);
          if (line) {
            extracted.push(line.translateToString(true));
          }
        }
        // Trim trailing blank lines
        while (extracted.length > 0 && !extracted[extracted.length - 1].trim()) {
          extracted.pop();
        }
        cleanTranscript = extracted.join('\n').trim();
      } else {
        cleanTranscript = transcriptChunks.join('');
      }
      onExitRef.current(code, cleanTranscript, usedAltScreenRef.current);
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

    // Key shortcuts: Ctrl+F search, Ctrl+C copy/interrupt, Ctrl+V paste
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const key = ev.key.toLowerCase();
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && (key === 'f' || ev.code === 'KeyF')) {
        return false;
      }
      if (
        (ev.ctrlKey && ev.shiftKey && !ev.altKey && (key === 'i' || ev.code === 'KeyI' || key === 'j' || ev.code === 'KeyJ')) ||
        (ev.metaKey && ev.altKey && !ev.ctrlKey && (key === 'i' || ev.code === 'KeyI' || key === 'j' || ev.code === 'KeyJ'))
      ) {
        ev.preventDefault();
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && key === 'c' && term.hasSelection()) {
        navigator.clipboard?.writeText(term.getSelection()).catch(ignoreNonFatal('InteractiveTerminal'));
        term.clearSelection();
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && key === 'c') {
        if (term.hasSelection()) navigator.clipboard?.writeText(term.getSelection()).catch(ignoreNonFatal('InteractiveTerminal'));
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && key === 'v') {
        navigator.clipboard
          ?.readText()
          .then((t) => t && term.paste(t))
          .catch(ignoreNonFatal('InteractiveTerminal'));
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
      // Respect active sub-CLI (mysql/psql/redis/mongo/python) and NEVER intercept password or inline prompts!
      if (data === '\r' || data === '\n') {
        const wasPromptInput = isPasswordPromptRef.current || isInlinePromptRef.current;
        isPasswordPromptRef.current = false;
        isInlinePromptRef.current = false;
        if (!wasPromptInput) {
          const line = currentLineRef.current.trim();
          const sessionType = remoteSession?.session_type || 'ssh';
          const activeSubCli = detectSubCliKind(command, detectedPromptRef.current);
          const isExplicitAi = /^(@ai|\/ai|\?)\s+/i.test(line);
          const isNaturalLanguage =
            !usedAltScreenRef.current &&
            isAgentActiveRef.current &&
            isAiIntent(line, sessionType, false, activeSubCli);

          if (isExplicitAi || isNaturalLanguage) {
            // Erase the typed line cleanly with Ctrl+U (line-discard) without triggering ^C in shell
            invoke('write_pty', { id, data: '\x15' }).catch(ignoreNonFatal('InteractiveTerminal'));
            currentLineRef.current = '';
            const query = line.replace(/^(@ai|\/ai|\?)\s+/i, '').trim();
            if (query) {
              if (onAiQueryRef.current) {
                onAiQueryRef.current(query);
              } else {
                submitSubCliAiQueryRef.current(query);
              }
            }
            return;
          }
        }
        currentLineRef.current = '';
      } else if (data === '\x03' || data === '\x15') {
        isPasswordPromptRef.current = false;
        isInlinePromptRef.current = false;
        currentLineRef.current = '';
      } else if (isPasswordPromptRef.current) {
        // Never buffer password keystrokes in memory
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
      invoke('write_pty', { id, data }).catch(ignoreNonFatal('InteractiveTerminal'));
    });

    const resizeSub = term.onResize(({ cols, rows }) => {
      if (exited) return;
      invoke('resize_pty', { id, cols, rows }).catch(ignoreNonFatal('InteractiveTerminal'));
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
        },
        (summary) => {
          if (disposed) return;
          const sizeKb = (summary.fileSize / 1024).toFixed(1);
          const line =
            summary.type === 'download' && summary.savedPath
              ? `[ZMODEM] ${summary.fileName} (${sizeKb} KB) -> ${summary.savedPath}`
              : `[ZMODEM] ${summary.fileName} (${sizeKb} KB)`;
          transcriptChunks.push(`${line}\n`);
          term.write(`\r\n\x1b[32m${line}\x1b[0m\r\n`);
        }
      );

      unlisteners.push(
        await listen<string>(`pty-raw-${id}`, (event) => {
          if (exited || disposed) return;
          const b64 = event.payload;
          if (!b64) return;
          const bytes = base64ToUint8Array(b64);
          if (zmodemHandlerRef.current) {
            zmodemHandlerRef.current.consume(bytes);
          } else {
            term.write(bytes);
          }
        })
      );

      unlisteners.push(
        await listen<string>(`pty-data-${id}`, (event) => {
          if (exited || disposed) return;
          let raw = event.payload;
          if (!raw) return;

          // Detect Alternate Screen Buffer transitions (vim, nano, top, htop, less, man, mc, k9s)
          if (/\x1b\[\?(?:1049|1047|47)h/.test(raw) || term.buffer.active.type === 'alternate') {
            usedAltScreenRef.current = true;
          }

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

          // Detect prompt changes ONLY on the trailing line to avoid false matches on XML/HTML tags mid-output
          const cleanRaw = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
          const tailLine = cleanRaw.split(/\r?\n/).pop()?.trim() || '';
          if (tailLine && !cleanRaw.endsWith('\n')) {
            const promptMatch = tailLine.match(
              /(?:\[[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+[^\]]*\][#$]|[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+:[^#$\r\n]*[#$]|^<[a-zA-Z0-9_.-]+>$|^\[[a-zA-Z0-9_.-]+\][#$>]?$|(?:mysql|mariadb|postgres|sqlite|redis|mongo|mongosh|test)[^>\r\n]*[>#]|^>>>\s*$|^\.\.\.\s*$|^[a-zA-Z0-9_.-]+:[0-9]+>\s*$)/i
            );
            if (promptMatch) {
              const p = promptMatch[0].trim();
              detectedPromptRef.current = p;
              if (onPromptChangeRef.current) {
                onPromptChangeRef.current(p);
              }
            }
          }

          // Debounced live snapshot broadcast for AI Copilot & Inbound MCP Server
          if (snapshotTimerRef.current) clearTimeout(snapshotTimerRef.current);
          snapshotTimerRef.current = setTimeout(() => {
            publishInteractiveSnapshot();
          }, 450);

          // Detect password / passphrase / inline confirmation prompts (e.g. 密码：, Password:, Verify:, (y/n)?)
          const cleanTrimEnd = cleanRaw.trimEnd();
          const isPasswordPrompt = /(?:password|passphrase|passcode|verify|pin|密码|口令)[：:]\s*$/i.test(cleanTrimEnd);
          const isInlineConfirm = /(?:\(y\/n\)|\[y\/n\]|\(yes\/no\)|\[yes\/no\]|\(y\/N\)|\[Y\/n\])\s*[?？:：]?\s*$/i.test(cleanTrimEnd);
          if (isPasswordPrompt) {
            isPasswordPromptRef.current = true;
            currentLineRef.current = '';
          } else if (isInlineConfirm) {
            isInlinePromptRef.current = true;
          }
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

      const isZmodemCmd = /^(rz|sz|rc|zc)\b/i.test(command.trim());
      unlisteners.push(
        await listen<number | { exit_code?: number }>(`pty-exit-${id}`, (event) => {
          const code = typeof event.payload === 'number' ? event.payload : (event.payload?.exit_code ?? 0);
          if (isZmodemCmd && code !== 0) {
            const joined = transcriptChunks.join('');
            const lowerJoined = joined.toLowerCase();
            const isMissingLrzsz =
              code === 127 ||
              lowerJoined.includes('command not found') ||
              lowerJoined.includes('not found') ||
              lowerJoined.includes('no such file or directory') ||
              joined.includes('未找到命令') ||
              joined.includes('找不到命令');
            if (isMissingLrzsz) {
              const hint = tRef.current('zmodem_missing_lrzsz_hint');
              transcriptChunks.push(`\n${hint}\n`);
              term.write(`\r\n\x1b[33m${hint}\x1b[0m\r\n`);
            }
          }
          finish(code);
        })
      );

      if (disposed) {
        unlisteners.splice(0).forEach((fn) => fn());
        return;
      }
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
      } catch (err: unknown) {
        const msg = getErrorMessage(err);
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
        invoke('close_pty', { id }).catch(ignoreNonFatal('InteractiveTerminal'));
      }
      linkProviderDisp.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (!isActive) return;
    const t = setTimeout(() => {
      const host = hostRef.current;
      if (!host || host.clientWidth < 80 || host.clientHeight < 60) return;
      try {
        fitRef.current?.fit();
      } catch (nonFatalErr) {
        reportNonFatalError('InteractiveTerminal', nonFatalErr);
      }
      termRef.current?.focus();
    }, 40);
    return () => clearTimeout(t);
  }, [isActive]);

  return (
    <div
      className="w-full h-full relative overflow-hidden select-text px-4 py-2 cursor-text"
      style={{
        backgroundColor: hasBgImage ? 'transparent' : (theme.terminal.background || '#0c1220'),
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
          navigator.clipboard?.writeText(term.getSelection()).catch(ignoreNonFatal('InteractiveTerminal'));
          term.clearSelection();
        } else {
          navigator.clipboard
            ?.readText()
            .then((t) => t && term.paste(t))
            .catch(ignoreNonFatal('InteractiveTerminal'));
        }
        term.focus();
      }}
    >
      <div ref={hostRef} className="w-full h-full" />

      {/* Non-intrusive Sub-CLI AI Assistant Button & Overlay (docker exec / mysql / psql / redis-cli / python) */}
      <div
        className="absolute top-2 right-3 z-40 flex flex-col items-end gap-2 font-sans"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {!aiBarOpen ? (
          <button
            type="button"
            onClick={() => {
              setAiBarOpen(true);
              setTimeout(() => aiInputRef.current?.focus(), 30);
            }}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#0c1220]/90 hover:bg-indigo-600/25 border border-indigo-500/40 text-indigo-300 hover:text-white text-[11px] font-medium shadow-lg backdrop-blur-md transition-all cursor-pointer shrink-0 whitespace-nowrap"
            title={t('subcli_ai_placeholder')}
          >
            <Sparkles className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            <span>{t('subcli_ai_btn')}</span>
          </button>
        ) : (
          <div className="w-[420px] max-w-[88vw] rounded-xl bg-[#0c1220]/95 border border-indigo-500/45 shadow-2xl backdrop-blur-md p-2.5 flex flex-col gap-2">
            <div className="flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <input
                ref={aiInputRef}
                type="text"
                value={aiQueryText}
                onChange={(e) => setAiQueryText(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter' && aiQueryText.trim()) {
                    e.preventDefault();
                    submitSubCliAiQuery(aiQueryText);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setAiBarOpen(false);
                    termRef.current?.focus();
                  }
                }}
                placeholder={t('subcli_ai_placeholder')}
                className="flex-1 bg-slate-900/90 border border-slate-700/80 focus:border-indigo-500/70 rounded-lg px-2.5 py-1 text-xs text-slate-100 placeholder-slate-500 outline-none"
              />
              <button
                type="button"
                disabled={aiLoading || !aiQueryText.trim()}
                onClick={() => submitSubCliAiQuery(aiQueryText)}
                className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-medium flex items-center gap-1 cursor-pointer transition-colors"
              >
                {aiLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3 h-3" />}
                <span>{t('subcli_ai_send')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setAiBarOpen(false);
                  termRef.current?.focus();
                }}
                className="p-1 text-slate-400 hover:text-white rounded hover:bg-slate-800 cursor-pointer"
                title={t('close')}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {aiError && (
              <div className="text-[11px] text-rose-400 bg-rose-950/40 border border-rose-500/30 rounded-lg px-2.5 py-1.5">
                {aiError}
              </div>
            )}

            {aiResult && (
              <div className="rounded-lg bg-slate-900/85 border border-slate-700/80 p-2.5 flex flex-col gap-2">
                {aiResult.explanation && (
                  <p className="text-[11px] text-slate-300 leading-relaxed">{aiResult.explanation}</p>
                )}
                {aiResult.command && (
                  <>
                    <pre className="text-[11px] font-mono text-cyan-300 bg-[#070b14] border border-slate-800 rounded-md px-2.5 py-1.5 overflow-x-auto whitespace-pre-wrap">
                      {aiResult.command}
                    </pre>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => injectCommandIntoPty(aiResult.command, false)}
                        className="px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] flex items-center gap-1 cursor-pointer"
                      >
                        <CornerDownLeft className="w-3 h-3" />
                        <span>{t('subcli_insert_only')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => injectCommandIntoPty(aiResult.command, true)}
                        className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        <span>{t('subcli_inject_run')}</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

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
                <span className="text-rose-400 font-medium">
                  {zmodemState.conptyCorrupted
                    ? t('zmodem_conpty_hint')
                    : zmodemState.error || t('zmodem_transfer_failed')}
                </span>
              ) : (
                <span>
                  {(zmodemState.transferredBytes / 1024).toFixed(0)} KB / {(zmodemState.fileSize / 1024).toFixed(0)} KB
                </span>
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
    </div>
  );
};
