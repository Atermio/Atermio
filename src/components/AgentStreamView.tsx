import React, { useState, useRef, useEffect } from 'react';
import { Session, AiConfig, AiSuggestion, ExecutionReview, StreamBlock, CommandOutputResult, ApprovalMode, TabCompletionResult } from '../types';
import { AiApprovalBlock } from './AiApprovalBlock';
import { AiReviewBlock } from './AiReviewBlock';
import { TerminalContextMenu } from './TerminalContextMenu';
import { isAiIntent } from '../utils/aiIntent';
import { renderTerminalColorizedOutput, colorizeOutputToAnsi, colorizePromptToAnsi, colorizeBannerToAnsi } from '../utils/terminalColorizer';
import { isInteractiveCommand } from '../utils/interactiveCommands';
import { InteractiveTerminal } from './InteractiveTerminal';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Loader2, RotateCcw, XCircle, ShieldCheck, ShieldAlert, RefreshCw, AlertTriangle, Bot, Sparkles } from 'lucide-react';
import { RemoteStatusBar } from './RemoteStatusBar';
import { isAutoLogEnabled, isAutoLogAiEnabled, appendSessionLog } from '../utils/logging';
import { PrivacyMasker, isPrivacyMaskingEnabled } from '../utils/privacyMasker';
import { useTheme } from '../utils/theme';
import { useI18n } from '../utils/i18n';

// Stopwatch badge component to avoid full viewport re-renders
interface RunningCommandBadgeProps {
  command?: string;
  hasOutput: boolean;
  onCancel: () => void;
}

const RunningCommandBadge: React.FC<RunningCommandBadgeProps> = React.memo(({
  command,
  hasOutput,
  onCancel,
}) => {
  const { t } = useI18n();
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const startTime = Date.now();
    const timer = setInterval(() => {
      setElapsed((Date.now() - startTime) / 1000);
    }, 100);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="flex items-center justify-between py-1 px-2.5 my-1 rounded bg-[#101726]/90 border border-cyan-800/50 shadow-sm text-xs font-mono select-none">
      <div className="flex items-center gap-2 text-cyan-400 min-w-0">
        <Loader2 className="w-3 h-3 animate-spin flex-shrink-0" />
        <span className="text-slate-300 font-medium flex-shrink-0">
          {hasOutput ? t('streaming_output') : t('executing_cmd')}
        </span>
        {command && (
          <code className="px-1.5 py-0.2 rounded bg-slate-800 text-cyan-300 font-mono text-[11px] border border-slate-700 font-semibold truncate max-w-[380px]">
            {command}
          </code>
        )}
        <span className="text-slate-400 text-[11px] font-mono flex-shrink-0">
          ({elapsed.toFixed(1)}s)
        </span>
      </div>
      <button
        type="button"
        onClick={onCancel}
        className="flex items-center gap-1 px-2 py-0.5 rounded bg-rose-950/80 hover:bg-rose-900 border border-rose-600/70 text-rose-300 hover:text-white text-[11px] font-medium cursor-pointer transition-colors shadow-xs ml-2 flex-shrink-0"
        title={t('stop_cmd_tip')}
      >
        <XCircle className="w-3 h-3 text-rose-400" />
        <span>{t('stop_cmd_btn')}</span>
      </button>
    </div>
  );
});

interface AgentStreamViewProps {
  session: Session;
  aiConfig: AiConfig;
  isActive?: boolean;
  isAgentActive?: boolean;
  onToggleAgent?: () => void;
  onOpenSettings?: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onUpdateSessionCredentials?: (user?: string, pass?: string) => void;
  onSplitScreen?: (direction: 'right' | 'down' | 'left' | 'up') => void;
  isSplitMode?: boolean;
  onCloseSplit?: () => void;
  onCloseSession?: () => void;
}

export const AgentStreamView: React.FC<AgentStreamViewProps> = ({
  session,
  aiConfig,
  isActive = true,
  isAgentActive = true,
  onToggleAgent,
  onOpenSettings,
  onUpdateSessionStatus,
  onUpdateSessionCredentials,
  onSplitScreen,
  isSplitMode,
  onCloseSplit,
  onCloseSession,
}) => {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const [blocks, setBlocks] = useState<StreamBlock[]>([]);

  const [input, setInput] = useState<string>('');
  const [isAiThinking, setIsAiThinking] = useState<boolean>(false);
  const [isExecuting, setIsExecuting] = useState<boolean>(false);
  const [showPendingBar, setShowPendingBar] = useState<boolean>(false);
  const [showAiProcess, setShowAiProcess] = useState<boolean>(() =>
    localStorage.getItem('aiterminal_show_ai_process') !== 'false'
  );
  const aiOperationTokenRef = useRef<number>(0);
  const aiBusyRef = useRef<boolean>(false);
  const hasPendingApprovalRef = useRef<boolean>(false);

  // Interactive full-screen terminal session state (top, htop, watch, vim, less, etc.)
  const [activeInteractiveSession, setActiveInteractiveSession] = useState<{
    id: string;
    command: string;
    remoteSession: any | null;
    cwd: string | null;
    promptPrefix: string;
    initialHistory?: string;
  } | null>(null);

  const userScrolledUpRef = useRef<boolean>(false);

  // Remote terminal login stage ('idle': normal execution; 'need_user': waiting for username; 'need_password': waiting for password; 'authenticating': authenticating)
  type LoginPromptStage = 'idle' | 'need_user' | 'need_password' | 'authenticating';

  // Dynamic runtime credentials (supports connecting without credentials initially)
  const [runtimeUser, setRuntimeUser] = useState<string>(() => (session.user || '').trim());
  const [runtimePassword, setRuntimePassword] = useState<string>(() => session.password || '');
  const [loginPromptStage, setLoginPromptStage] = useState<LoginPromptStage>(() => {
    if (session.type === 'ssh' || session.type === 'telnet') {
      if (!session.user?.trim()) return 'need_user';
      if (session.authType !== 'key' && !session.password) return 'need_password';
    }
    return 'idle';
  });

  // Command cancellation and connection lock flags
  const isCancellingRef = useRef<boolean>(false);
  const hasConnectedOnceRef = useRef<boolean>(false);
  const lastConnectNonceRef = useRef<number | undefined>(session.connectNonce);

  // Deduplicate SIGINT ^C indicator in terminal output
  const appendCtrlC = (currentText: string | undefined): string => {
    const trimmed = (currentText || '').replace(/^\r?\n+/, '').trimEnd();
    if (!trimmed) return '^C';
    if (trimmed.endsWith('^C') || /(?:^|\n)\^C(?:\n|$)/.test(trimmed)) return trimmed;
    return `${trimmed}\n^C`;
  };

  const isCommandNotFoundOutput = (out?: string): boolean => {
    if (!out) return false;
    return (
      out.includes('CommandNotFoundException') ||
      out.includes('command not found') ||
      out.includes('无法将') ||
      out.includes('is not recognized as an internal or external command') ||
      out.includes('Unknown command')
    );
  };

  // Current working directory and remote hostname state
  const [currentCwd, setCurrentCwd] = useState<string>('~');
  const [remoteHostname, setRemoteHostname] = useState<string>('');
  const [disconnectReason, setDisconnectReason] = useState<string | null>(null);
  const [isReconnecting, setIsReconnecting] = useState<boolean>(false);
  const [reconnectTrigger, setReconnectTrigger] = useState<number>(0);
  const hasAppendedTimeoutNoticeRef = useRef<boolean>(false);

  // Scroll to bottom and focus input on tab activation
  useEffect(() => {
    if (isActive) {
      scrollToBottom(true);
      setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
      }, 50);
    }
  }, [isActive]);

  useEffect(() => {
    if (lastConnectNonceRef.current !== session.connectNonce) {
      lastConnectNonceRef.current = session.connectNonce;
      hasConnectedOnceRef.current = false;
    }
    setCurrentCwd('~');
    setRemoteHostname('');
    setDisconnectReason(null);
    setIsReconnecting(false);
    hasAppendedTimeoutNoticeRef.current = false;
    isCancellingRef.current = false;

    const initialUser = (session.user || '').trim();
    const initialPass = session.password || '';
    setRuntimeUser(initialUser);
    setRuntimePassword(initialPass);

    if (session.type === 'ssh' || session.type === 'telnet') {
      if (!initialUser) {
        // Prompt user for login username when none is specified
        setLoginPromptStage('need_user');
        onUpdateSessionStatus?.('connecting');
        return;
      }
      const needsPass = session.authType !== 'key' && !initialPass;
      if (needsPass) {
        // Prompt user for password when auth requires it
        setLoginPromptStage('need_password');
        onUpdateSessionStatus?.('connecting');
        return;
      }

      // Auto-connect configured sessions on open
      if (!hasConnectedOnceRef.current) {
        hasConnectedOnceRef.current = true;
        setLoginPromptStage('idle');
        connectWithCredentials(initialUser, initialPass);
      }
      return;
    }

    setLoginPromptStage('idle');
    loadNativeCommandHistory(null);
  }, [session.id, session.connectNonce]);

  // Global keyboard listener：
  // 1. Ctrl+C: Cancel running streaming command immediately
  // 2. Ctrl+E / Shift+End: Extend text selection to end of buffer
  useEffect(() => {
    const onGlobalKeyDown = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'c' || ev.key === 'C')) {
        const sel = window.getSelection()?.toString() || '';
        if (!sel && (aiBusyRef.current || hasPendingApprovalRef.current)) {
          ev.preventDefault();
          aiOperationTokenRef.current += 1;
          aiBusyRef.current = false;
          hasPendingApprovalRef.current = false;
          setIsAiThinking(false);
          setIsAiReviewing(false);
          setBlocks((prev) =>
            prev.map((block) =>
              block.type === 'ai_approval' && block.data.status === 'pending'
                ? { ...block, data: { ...block.data, status: 'rejected' } }
                : block
            )
          );
          return;
        }
        // Pass Ctrl+C as SIGINT when no text is selected
        if (!sel && runningExecutionIdRef.current && !isCancellingRef.current) {
          ev.preventDefault();
          handleCancelExecution(runningExecutionIdRef.current);
        }
        return;
      }

      if (
        ((ev.ctrlKey || ev.metaKey) && (ev.key === 'e' || ev.key === 'E')) ||
        (ev.shiftKey && ev.key === 'End')
      ) {
        const sel = window.getSelection();
        if (sel && scrollContainerRef.current && sel.anchorNode && scrollContainerRef.current.contains(sel.anchorNode)) {
          if (document.activeElement !== inputRef.current) {
            ev.preventDefault();
            extendSelectionToEnd(scrollContainerRef.current, (ev.shiftKey && ev.ctrlKey) || ev.key === 'End');
          }
        }
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, []);

  // Listen for streaming command output (command-output-chunk), using requestAnimationFrame frame buffer debouncing to prevent flickering
  useEffect(() => {
    let unlistenFn: (() => void) | null = null;
    let isMounted = true;
    const pendingChunks: Record<string, string[]> = {};
    let rafId: number | null = null;

    const flushChunks = () => {
      rafId = null;
      const entries = Object.entries(pendingChunks);
      if (entries.length === 0) return;

      const chunkMap = new Map<string, string>();
      for (const [id, lines] of entries) {
        if (lines.length > 0) {
          chunkMap.set(id, lines.join('\n'));
        }
      }
      for (const key of Object.keys(pendingChunks)) {
        delete pendingChunks[key];
      }
      if (chunkMap.size === 0) return;

      setBlocks((prev) =>
        prev.map((b) => {
          if (b.type !== 'command_output' || b.data.status !== 'running') return b;
          const incoming = chunkMap.get(b.id);
          if (!incoming) return b;
          const prevOut = b.data.output || '';
          const nextOut = prevOut ? `${prevOut}\n${incoming}` : incoming;
          return {
            ...b,
            data: {
              ...b.data,
              output: nextOut,
            },
          };
        })
      );
    };

    listen<{ execution_id: string; line: string }>('command-output-chunk', (event) => {
      if (!isMounted) return;
      const { execution_id, line } = event.payload;
      if (!execution_id) return;

      if (!pendingChunks[execution_id]) {
        pendingChunks[execution_id] = [];
      }
      pendingChunks[execution_id].push(line);

      if (rafId === null) {
        rafId = requestAnimationFrame(flushChunks);
      }
    }).then((unlisten) => {
      if (isMounted) {
        unlistenFn = unlisten;
      } else {
        unlisten();
      }
    });

    return () => {
      isMounted = false;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      if (unlistenFn) unlistenFn();
    };
  }, []);

  // Format standard terminal prompt (e.g. [root@v8-nginx ~]# or login prompt)
  const getFormattedPrompt = (cwdOverride?: string, hostOverride?: string): string => {
    if (loginPromptStage === 'need_user') {
      return 'login as: ';
    }
    if (loginPromptStage === 'need_password') {
      const u = runtimeUser || session.user || 'root';
      const h = hostOverride || remoteHostname || session.host || '127.0.0.1';
      return `${u}@${h}'s password: `;
    }
    if (loginPromptStage === 'authenticating') {
      return 'Authenticating... ';
    }

    const dirRaw = cwdOverride ?? currentCwd ?? '~';
    const user = runtimeUser || session.user || (session.type === 'ssh' ? 'root' : 'baiyong');

    if (session.type === 'ssh') {
      const host = hostOverride || remoteHostname || session.host || 'localhost';
      let shortDir = '~';
      if (dirRaw === '~' || dirRaw === `/root` || dirRaw === `/home/${user}`) {
        shortDir = '~';
      } else if (dirRaw === '/') {
        shortDir = '/';
      } else {
        const parts = dirRaw.replace(/\/+$/, '').split('/').filter(Boolean);
        shortDir = parts.length > 0 ? parts[parts.length - 1] : '~';
      }
      const promptChar = user === 'root' ? '#' : '$';
      return `[${user}@${host} ${shortDir}]${promptChar}`;
    }

    if (session.type === 'telnet') {
      const host = hostOverride || remoteHostname || session.host || 'telnet';
      return `[${user}@${host}]>`;
    }

    if (session.type === 'serial') {
      return `[${session.serialPort || 'COM1'}]>`;
    }

    // Local terminal: display user, host, and current directory
    let shortLocalDir = '~';
    if (dirRaw && dirRaw !== '~') {
      const norm = dirRaw.replace(/\\/g, '/').replace(/\/+$/, '');
      const parts = norm.split('/').filter(Boolean);
      shortLocalDir = parts.length > 0 ? parts[parts.length - 1] : norm;
    }
    const localHost = hostOverride || remoteHostname;
    return localHost ? `[${user}@${localHost} ${shortLocalDir}]❯` : `${user} ${shortLocalDir} ❯`;
  };

  const [isAiReviewing, setIsAiReviewing] = useState<boolean>(false);
  const [autoReview, setAutoReview] = useState<boolean>(aiConfig.autoReviewResult ?? true);
  const [agentStep, setAgentStep] = useState<number>(1);

  // Mutually exclusive approval modes ('manual' | 'safe' | 'full')
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(() => {
    const saved = localStorage.getItem('aiterminal_approval_mode') as ApprovalMode | null;
    if (saved === 'safe' || saved === 'full' || saved === 'manual') {
      return saved;
    }
    return localStorage.getItem('aiterminal_auto_approve') === 'true' ? 'full' : 'manual';
  });

  useEffect(() => {
    aiBusyRef.current = isAiThinking || isAiReviewing;
  }, [isAiThinking, isAiReviewing]);

  useEffect(() => {
    hasPendingApprovalRef.current = blocks.some(
      (block) => block.type === 'ai_approval' && block.data.status === 'pending'
    );
  }, [blocks]);

  const toggleAiProcessVisibility = () => {
    setShowAiProcess((current) => {
      const next = !current;
      localStorage.setItem('aiterminal_show_ai_process', String(next));
      return next;
    });
  };


  // Consecutive Tab press timing and candidate cache
  const lastTabTimeRef = useRef<number>(0);
  const lastTabCandidatesRef = useRef<string[]>([]);
  const tabCycleIndexRef = useRef<number>(-1);
  const tabReplaceRangeRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const isTabFetchingRef = useRef<boolean>(false);
  const pendingDoubleTabRef = useRef<boolean>(false);
  const [activeTabCandidates, setActiveTabCandidates] = useState<string[]>([]);
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState<number>(-1);

  // Context Menu state
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const candidatesListRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const activeGoalRef = useRef<string>('');
  const runningExecutionIdRef = useRef<string | null>(null);

  // Command history stack for Up/Down arrows (synced with native OS / Remote Linux history)
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number>(0);
  const draftInputRef = useRef<string>('');

  // Load system command history from local shell or remote Linux (~/.bash_history / ~/.zsh_history)
  const loadNativeCommandHistory = async (remoteSessObj: any | null) => {
    try {
      const nativeHist: string[] = await invoke('get_session_command_history', {
        session: remoteSessObj,
      });
      if (Array.isArray(nativeHist) && nativeHist.length > 0) {
        const merged: string[] = [];
        for (const item of [...nativeHist, ...historyRef.current]) {
          const trimmed = item.trim();
          if (!trimmed) continue;
          if (merged.length === 0 || merged[merged.length - 1] !== trimmed) {
            merged.push(trimmed);
          }
        }
        historyRef.current = merged;
        historyIndexRef.current = merged.length;
      }
    } catch (e) {
      console.warn('Failed to load native command history:', e);
    }
  };

  // Identify current terminal target environment and pass to LLM to prevent misidentification
  const getEnvironmentDescription = (): string => {
    if (session.type === 'ssh') {
      const u = runtimeUser || session.user || 'root';
      return `Linux (Bash/sh, Remote SSH Host: ${session.host || '127.0.0.1'}:${session.port || 22}, User: ${u})`;
    }
    if (session.type === 'telnet') {
      return `Linux / Network Console (Telnet, Remote Host: ${session.host || '127.0.0.1'}:${session.port || 23})`;
    }
    if (session.type === 'serial') {
      return `Serial COM Console (COM: ${session.serialPort || 'COM1'}, Baud: ${session.baudRate || 9600})`;
    }
    const isWindows = typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent);
    if (isWindows) {
      return 'Windows 11 (PowerShell UTF-8)';
    }
    return 'Linux / macOS (Bash/Zsh)';
  };

  useEffect(() => {
    if (aiConfig.autoReviewResult !== undefined) {
      setAutoReview(aiConfig.autoReviewResult);
    }
  }, [aiConfig]);

  // Safe auto-scroll: scroll to bottom on new output unless user scrolled up to view history
  const scrollToBottom = (force: boolean = false) => {
    if (!force) {
      const sel = window.getSelection();
      if (sel && sel.toString().length > 0) {
        return;
      }
      if (userScrolledUpRef.current) {
        return;
      }
    } else {
      userScrolledUpRef.current = false;
    }
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    }
    requestAnimationFrame(() => {
      if (scrollContainerRef.current && (!userScrolledUpRef.current || force)) {
        scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
      }
    });
    if (force) {
      setTimeout(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      }, 35);
    }
  };

  // Auto-scroll when blocks change or content refreshes
  useEffect(() => {
    scrollToBottom();
  }, [blocks]);

  // Wheel listener: set userScrolledUpRef to true only when explicitly scrolling up
  // Prevent DOM height expansion from falsely triggering scroll lock during high-frequency streaming
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      userScrolledUpRef.current = true;
    } else if (e.deltaY > 0) {
      if (scrollContainerRef.current) {
        const { scrollTop, scrollHeight, clientHeight } = scrollContainerRef.current;
        if (scrollHeight - (scrollTop + clientHeight) <= 60) {
          userScrolledUpRef.current = false;
        }
      }
    }
  };

  // Scroll listener: reset to false when scrolled near bottom (<=60px) to resume following latest line
  const handleScroll = () => {
    if (!scrollContainerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollContainerRef.current;
    const distanceFromBottom = scrollHeight - (scrollTop + clientHeight);
    if (distanceFromBottom <= 60) {
      userScrolledUpRef.current = false;
    }
  };

  // Auto-scroll terminal to bottom when Tab completion popover opens to prevent occlusion
  useEffect(() => {
    if (activeTabCandidates.length > 1) {
      scrollToBottom(true);
    }
  }, [activeTabCandidates]);

  // Completion popover internal scroll follows focused item to keep it visible
  useEffect(() => {
    if (selectedCandidateIndex < 0 || !candidatesListRef.current) return;
    const container = candidatesListRef.current;
    const activeBtn = container.querySelector<HTMLButtonElement>(
      `button[data-cand-idx="${selectedCandidateIndex}"]`
    );
    if (activeBtn) {
      const btnTop = activeBtn.offsetTop;
      const btnBottom = btnTop + activeBtn.offsetHeight;
      const viewTop = container.scrollTop;
      const viewBottom = viewTop + container.clientHeight;

      if (btnTop < viewTop + 4) {
        container.scrollTop = Math.max(0, btnTop - 4);
      } else if (btnBottom > viewBottom - 4) {
        container.scrollTop = btnBottom - container.clientHeight + 4;
      }
    }
  }, [selectedCandidateIndex, activeTabCandidates]);

  // Ensure viewport scrolls to bottom and input is focused when execution or AI thinking finishes
  useEffect(() => {
    if (!isExecuting && !isAiThinking && !isAiReviewing) {
      scrollToBottom(true);
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [isExecuting, isAiThinking, isAiReviewing]);

  /**
   * Quickly extend terminal selection to bottom (Ctrl+E, Shift+End, Ctrl+Shift+End)
   */
  const extendSelectionToEnd = (container: HTMLElement, toEntireBuffer: boolean = false) => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const anchorNode = sel.anchorNode;
    if (!anchorNode || !container.contains(anchorNode)) return;

    let targetRoot: Node = container;
    if (!toEntireBuffer) {
      const anchorEl = anchorNode instanceof HTMLElement ? anchorNode : anchorNode.parentElement;
      const blockEl = anchorEl?.closest('.select-text') || anchorEl?.closest('[data-block-id]');
      if (blockEl && container.contains(blockEl)) {
        targetRoot = blockEl;
      }
    }

    const walker = document.createTreeWalker(targetRoot, NodeFilter.SHOW_TEXT, null);
    let lastTextNode: Node | null = null;
    while (walker.nextNode()) {
      lastTextNode = walker.currentNode;
    }

    if (lastTextNode) {
      try {
        const len = lastTextNode.textContent ? lastTextNode.textContent.length : 0;
        sel.extend(lastTextNode, len);
      } catch {
        const range = sel.getRangeAt(0);
        const newRange = document.createRange();
        newRange.setStart(range.startContainer, range.startOffset);
        newRange.setEnd(lastTextNode, lastTextNode.textContent?.length || 0);
        sel.removeAllRanges();
        sel.addRange(newRange);
      }
      lastTextNode.parentElement?.scrollIntoView({ block: 'nearest' });
    }
  };

  /**
   * Container click handler:
   * Safely focus input only when no text is selected and no button is clicked
   */
  const handleContainerClick = (e: React.MouseEvent) => {
    // Do not steal focus to input if an interactive full-screen program (vim, top, etc.) is running
    if (activeInteractiveSession) return;
    // Shift+Click is used for multi-range text selection, do not steal focus
    if (e.shiftKey) return;
    const sel = window.getSelection();
    if (sel && sel.toString().length > 0) {
      return;
    }
    const target = e.target as HTMLElement;
    if (
      target.closest('button') ||
      target.closest('input') ||
      target.closest('select') ||
      target.closest('[role="menu"]') ||
      target.closest('[role="dialog"]')
    ) {
      return;
    }
    inputRef.current?.focus({ preventScroll: true });
  };

  // Dynamically adjust command textarea height for multiline inputs without internal scrollbar
  useEffect(() => {
    if (inputRef.current && inputRef.current instanceof HTMLTextAreaElement) {
      inputRef.current.style.height = 'auto';
      inputRef.current.style.height = `${inputRef.current.scrollHeight}px`;
    }
  }, [input]);

  // Paste text into terminal input box (smart cursor positioning)
  const pasteTextToInput = (text: string) => {
    if (!text) return;
    if (inputRef.current) {
      const el = inputRef.current;
      const start = el.selectionStart ?? input.length;
      const end = el.selectionEnd ?? input.length;
      const newVal = input.slice(0, start) + text + input.slice(end);
      setInput(newVal);
      const newPos = start + text.length;
      setTimeout(() => {
        el.focus({ preventScroll: true });
        el.setSelectionRange(newPos, newPos);
        scrollToBottom(true);
      }, 10);
    } else {
      setInput((prev) => prev + text);
      scrollToBottom(true);
    }
  };

  // Right-click handler (supports smart hybrid mode, quick paste, and Shift+Right-Click for menu)
  const handleContextMenu = async (e: React.MouseEvent) => {
    e.preventDefault();
    const sel = window.getSelection()?.toString()?.trim() || '';
    const action = localStorage.getItem('aiterminal_right_click_action') || 'smart';

    // 1. Shift+Right-Click unconditionally opens context menu
    if (e.shiftKey) {
      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        hasSelection: sel.length > 0,
      });
      return;
    }

    // 2. Check if quick paste should execute:
    // - Smart mode: paste directly if no text is selected; open menu if text is selected
    // - Paste mode: always paste clipboard contents
    // - Menu mode: always show context menu
    const shouldPasteDirectly = action === 'paste' || (action === 'smart' && sel.length === 0);

    if (shouldPasteDirectly) {
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          pasteTextToInput(text);
          return;
        }
      } catch (clipErr) {
        console.warn('Clipboard readText failed, fallback to context menu:', clipErr);
      }
    }

    // 3. Open context menu
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      hasSelection: sel.length > 0,
    });
  };

  // Manually cancel running command via SIGINT so processes output summary before exit
  const handleCancelExecution = async (blockId: string) => {
    if (activeInteractiveSession && activeInteractiveSession.id === blockId) {
      try {
        await invoke('write_pty', { id: blockId, data: '\x03' });
      } catch (err) {
        console.error('PTY SIGINT error:', err);
      }
      return;
    }

    if (isCancellingRef.current) return;
    isCancellingRef.current = true;
    // Hide running status bar immediately on Ctrl+C to prevent stale display
    setShowPendingBar(false);

    try {
      await invoke('cancel_system_command', { executionId: blockId });
    } catch (err) {
      console.error('Cancel command error:', err);
    }

    // Fallback timeout protection if exit code 130 is not received
    setTimeout(() => {
      if (isCancellingRef.current) {
        setShowPendingBar(false);
        setIsExecuting(false);
        runningExecutionIdRef.current = null;
        isCancellingRef.current = false;
        setBlocks((prev) =>
          prev.map((b) =>
            b.id === blockId && b.data.status === 'running'
              ? {
                  ...b,
                  data: {
                    ...b.data,
                    status: 'cancelled',
                    output: appendCtrlC(b.data.output),
                  },
                }
              : b
          )
        );
        scrollToBottom(true);
      }
    }, 1800);
  };

  // Establish remote connection after interactive username/password entry
  const connectWithCredentials = async (userToUse: string, passToUse: string) => {
    setIsReconnecting(true);
    onUpdateSessionStatus?.('connecting');

    try {
      const remoteSession = {
        id: session.id,
        name: session.name,
        session_type: session.type,
        host: session.host || null,
        port: session.port || null,
        user: userToUse || null,
        password: passToUse || null,
        key_path: session.keyPath || null,
        jump_host: session.jumpHost || null,
        serial_port: session.serialPort || null,
        baud_rate: session.baudRate || null,
        data_bits: session.dataBits || null,
        stop_bits: session.stopBits || null,
        parity: session.parity || null,
      };

      if (session.type === 'ssh') {
        const res: any = await invoke('reconnect_ssh_session', {
          session: remoteSession,
          cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
        });

        const detectedHn = res?.hostname || remoteHostname || session.host || 'localhost';
        if (res?.hostname) {
          setRemoteHostname(res.hostname);
        }
        setDisconnectReason(null);
        hasAppendedTimeoutNoticeRef.current = false;
        setReconnectTrigger((prev) => prev + 1);
        onUpdateSessionStatus?.('connected');
        onUpdateSessionCredentials?.(userToUse, passToUse);
        setLoginPromptStage('idle');
        loadNativeCommandHistory(remoteSession);
        // Pre-warm SSH interactive PTY session for instant full-screen TUI response
        invoke('prewarm_interactive_session', { session: remoteSession }).catch(() => {});

        const targetStr = `${userToUse}@${session.host || '127.0.0.1'}:${session.port || 22}`;
        const osStr = [res?.os_name, res?.os_kernel].filter(Boolean).join(' · ') || 'Linux Remote Host';

        setBlocks((prev) => [
          ...prev,
          {
            id: `connected-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: `[SSH SESSION ESTABLISHED] Remote secure terminal ready | Target: ${targetStr} | Host: ${detectedHn} | OS: ${osStr}`,
              bannerInfo: {
                protocol: 'SSH',
                target: targetStr,
                hostname: detectedHn,
                osInfo: osStr,
                isReconnect: false,
              },
              status: 'success',
            },
          },
        ]);
      } else {
        const res: CommandOutputResult = await invoke('execute_session_command', {
          session: remoteSession,
          executionId: `init-${Date.now()}`,
          command: 'echo ok',
          cwd: null,
        });
        if (res.exit_code === 0) {
          onUpdateSessionStatus?.('connected');
          onUpdateSessionCredentials?.(userToUse, passToUse);
          setLoginPromptStage('idle');
          const targetStr = `${userToUse ? `${userToUse}@` : ''}${session.host || '127.0.0.1'}:${session.port || 23}`;
          setBlocks((prev) => [
            ...prev,
            {
              id: `connected-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: '',
                output: `[${session.type.toUpperCase()} SESSION ESTABLISHED] Remote terminal session ready | Target: ${targetStr}`,
                bannerInfo: {
                  protocol: session.type.toUpperCase(),
                  target: targetStr,
                  hostname: session.host || 'Remote Host',
                  osInfo: 'Remote Console',
                  isReconnect: false,
                },
                status: 'success',
              },
            },
          ]);
        } else {
          throw new Error(res.stderr || res.stdout || 'Connection failed');
        }
      }
    } catch (err) {
      const errMsg = String(err);
      const isAuthErr = /permission denied|authentication failed|password/i.test(errMsg);
      if (isAuthErr) {
        setLoginPromptStage('need_password');
        setBlocks((prev) => [
          ...prev,
          {
            id: `auth-fail-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: `Permission denied, please try again.`,
              status: 'error',
            },
          },
        ]);
      } else {
        setLoginPromptStage('idle');
        setDisconnectReason(errMsg);
        onUpdateSessionStatus?.('error');
        setBlocks((prev) => [
          ...prev,
          {
            id: `connect-fail-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: `Error: Remote connection failed: ${errMsg}`,
              status: 'error',
            },
          },
        ]);
      }
    } finally {
      setIsReconnecting(false);
      scrollToBottom(true);
      setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
      }, 50);
    }
  };

  // Append session timeout/disconnect notice into terminal stream
  const notifySessionTimeoutInTerminal = (reason: string) => {
    setDisconnectReason(reason);
    onUpdateSessionStatus?.('error');
    if (!hasAppendedTimeoutNoticeRef.current) {
      hasAppendedTimeoutNoticeRef.current = true;
      setBlocks((prev) => [
        ...prev,
        {
          id: `timeout-notice-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: '',
            output: `Error: [Connection timed out or disconnected] Remote session (${session.host || session.name}) disconnected: ${reason}`,
            status: 'error',
          },
        },
      ]);
      scrollToBottom(true);
    }
  };

  // Manually reconnect remote SSH session
  const handleManualReconnect = async () => {
    if (isReconnecting || session.type === 'local') return;
    setIsReconnecting(true);
    onUpdateSessionStatus?.('connecting');

    try {
      const effectiveUser = runtimeUser || session.user;
      const effectivePass = runtimePassword || session.password;
      const remoteSession = {
        id: session.id,
        name: session.name,
        session_type: session.type,
        host: session.host || null,
        port: session.port || null,
        user: effectiveUser || null,
        password: effectivePass || null,
        key_path: session.keyPath || null,
        jump_host: session.jumpHost || null,
        serial_port: session.serialPort || null,
        baud_rate: session.baudRate || null,
        data_bits: session.dataBits || null,
        stop_bits: session.stopBits || null,
        parity: session.parity || null,
      };

      const res: any = await invoke('reconnect_ssh_session', {
        session: remoteSession,
        cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
      });

      const detectedHn = res?.hostname || remoteHostname || session.host || 'localhost';
      if (res?.hostname) {
        setRemoteHostname(res.hostname);
      }
      setDisconnectReason(null);
      hasAppendedTimeoutNoticeRef.current = false;
      setReconnectTrigger((prev) => prev + 1);
      onUpdateSessionStatus?.('connected');
      loadNativeCommandHistory(remoteSession);
      // Pre-warm interactive PTY immediately after reconnection
      invoke('prewarm_interactive_session', { session: remoteSession }).catch(() => {});

      const targetStr = `${effectiveUser || 'root'}@${session.host || '127.0.0.1'}:${session.port || 22}`;
      const osStr = [res?.os_name, res?.os_kernel].filter(Boolean).join(' · ') || 'Linux Remote Host';

      setBlocks((prev) => [
        ...prev,
        {
          id: `reconnected-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: '',
            output: `[SSH SESSION RESTORED] Remote secure terminal reconnected | Target: ${targetStr} | Host: ${detectedHn} | OS: ${osStr}`,
            bannerInfo: {
              protocol: 'SSH',
              target: targetStr,
              hostname: detectedHn,
              osInfo: osStr,
              isReconnect: true,
            },
            status: 'success',
          },
        },
      ]);
      scrollToBottom(true);
      inputRef.current?.focus({ preventScroll: true });
    } catch (err) {
      const errMsg = String(err);
      if (/permission denied|authentication failed/i.test(errMsg)) {
        setLoginPromptStage('need_password');
      }
      setDisconnectReason(errMsg);
      onUpdateSessionStatus?.('error');
      setBlocks((prev) => [
        ...prev,
        {
          id: `reconnect-fail-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: '',
            output: `Error: Manual reconnection failed: ${errMsg}`,
            status: 'error',
          },
        },
      ]);
      scrollToBottom(true);
    } finally {
      setIsReconnecting(false);
    }
  };

  // Calculate character columns from viewport width and set COLUMNS env for aligned output
  const calculateTermCols = (): number => {
    if (scrollContainerRef.current) {
      const widthPx = scrollContainerRef.current.clientWidth - 32;
      const cols = Math.floor(widthPx / 7.8);
      if (cols >= 40 && cols <= 500) {
        return cols;
      }
    }
    return 120;
  };

  // Handle exit of full-screen interactive programs (top, watch, vim, htop, etc.)
  const handleInteractiveExit = (exitCode: number, transcript: string) => {
    const sess = activeInteractiveSession;
    setActiveInteractiveSession(null);
    runningExecutionIdRef.current = null;
    setIsExecuting(false);

    // Add interactive commands to command history for Up arrow recall
    if (sess?.command) {
      const trimmedCmd = sess.command.trim();
      if (trimmedCmd && historyRef.current[historyRef.current.length - 1] !== trimmedCmd) {
        historyRef.current.push(trimmedCmd);
        historyIndexRef.current = historyRef.current.length;
      }
    }

    // After interactive command exits, pre-warm interactive PTY in background for SSH sessions
    if (sess?.remoteSession && sess.remoteSession.session_type === 'ssh') {
      invoke('prewarm_interactive_session', { session: sess.remoteSession }).catch(() => {});
    }

    const cleanTranscript = (transcript || '').replace(/^\r?\n+/, '').trimEnd();
    if (isAutoLogEnabled() && sess?.command) {
      const logText = `[${new Date().toLocaleTimeString()}] $ ${sess.command} (Interactive exit code: ${exitCode})\n${cleanTranscript}\n`;
      appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
    }
    if (cleanTranscript) {
      setBlocks((prev) => [
        ...prev,
        {
          id: `pty-out-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: sess?.command,
            output: cleanTranscript,
            status: 'completed',
            exitCode,
            duration: 0,
            isWelcome: false,
          },
        },
      ]);
    }

    scrollToBottom(true);
    setTimeout(() => {
      inputRef.current?.focus({ preventScroll: true });
    }, 50);
  };

  /**
   * Run terminal command
   * @param command Command to execute
   * @param goal Corresponding goal
   * @param isAiTriggered Whether triggered by AI (false for manual commands, skips review)
   */
  const executeCommand = async (command: string, goal: string, isAiTriggered: boolean = false) => {
    if (!command.trim()) return;

    let actualCmd = command;
    // Handle multiline continuation chars (^ on Windows cmd, \ on Linux) to send as single command
    if (actualCmd.includes('\n') || actualCmd.includes('\r')) {
      actualCmd = actualCmd.replace(/(\^|\\)\s*[\r\n]+\s*/g, ' ').trim();
    }

    // For remote SSH: expand common aliases ll / la and optimize ls coloring and layout
    if (session.type === 'ssh') {
      const trimmed = command.trim();
      if (/^ll(\s+.*)?$/.test(trimmed)) {
        actualCmd = trimmed.replace(/^ll\b/, 'ls -l --color=always');
      } else if (/^la(\s+.*)?$/.test(trimmed)) {
        actualCmd = trimmed.replace(/^la\b/, 'ls -A --color=always');
      } else {
        const isPureLs = /^ls(\s+-[a-zA-Z0-9]*)*(\s+.*)?$/.test(trimmed);
        const hasCustomFormat = /\b-[a-zA-Z0-9]*[l1mx][a-zA-Z0-9]*\b/.test(trimmed);
        if (isPureLs && !trimmed.includes('--color')) {
          if (!hasCustomFormat && !trimmed.includes('-C')) {
            actualCmd = trimmed.replace(/^ls\b/, 'ls -C --color=always');
          } else {
            actualCmd = trimmed.replace(/^ls\b/, 'ls --color=always');
          }
        }
      }
    }

    const effectiveUser = runtimeUser || session.user;
    const effectivePass = runtimePassword || session.password;
    const remoteSession = session.type !== 'local' ? {
      id: session.id,
      name: session.name,
      session_type: session.type,
      host: session.host || null,
      port: session.port || null,
      user: effectiveUser || null,
      password: effectivePass || null,
      key_path: session.keyPath || null,
      jump_host: session.jumpHost || null,
      serial_port: session.serialPort || null,
      baud_rate: session.baudRate || null,
      data_bits: session.dataBits || null,
      stop_bits: session.stopBits || null,
      parity: session.parity || null,
    } : null;

    // Record command into internal history stack for Up arrow recall
    if (actualCmd && historyRef.current[historyRef.current.length - 1] !== actualCmd) {
      historyRef.current.push(actualCmd);
      historyIndexRef.current = historyRef.current.length;
    }

    // Sync command into native shell history (PowerShell PSReadLine / SSH ~/.bash_history)
    invoke('append_native_command_history', {
      session: remoteSession,
      command: actualCmd,
    }).catch(() => {});

    // Check if full-screen interactive program (top, htop, watch, vim, nano, etc.): launch native PTY
    if (isInteractiveCommand(actualCmd, session.type)) {
      const ptyId = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      runningExecutionIdRef.current = ptyId;
      setIsExecuting(true);
      setShowPendingBar(false);

      // Sync interactive command into history stack
      if (actualCmd && historyRef.current[historyRef.current.length - 1] !== actualCmd) {
        historyRef.current.push(actualCmd);
        historyIndexRef.current = historyRef.current.length;
      }

      // Convert previous history to ANSI colored format and write to xterm normal buffer
      // Allows scrolling up inside interactive programs with consistent prompt and syntax colors
      const historyLines: string[] = [];
      const recentBlocks = blocks.slice(-200);
      for (const b of recentBlocks) {
        if (b.type === 'user_prompt') {
          if (!b.data.isWelcome) {
            const prefix = b.data.promptPrefix || getFormattedPrompt();
            historyLines.push(colorizePromptToAnsi(prefix, b.data.promptText || ''));
          }
        } else if (b.type === 'command_output') {
          if (b.data.bannerInfo) {
            historyLines.push(colorizeBannerToAnsi(b.data.bannerInfo));
          }
          if (b.data.output) {
            historyLines.push(colorizeOutputToAnsi(b.data.output));
          }
        } else if (b.type === 'interactive_output') {
          if (b.data.output) {
            historyLines.push(colorizeOutputToAnsi(b.data.output));
          }
        }
      }
      if (historyLines.length === 0) {
        historyLines.push(
          `\x1b[1;38;2;52;211;153m[● AITerminal Connected: ${session.name || session.host || session.type}]\x1b[0m`,
          `\x1b[38;2;103;232;249m[Protocol: ${session.type.toUpperCase()} | Terminal: xterm-256color | TrueColor: Enabled]\x1b[0m`
        );
      }
      // Append submitted interactive command line with highlighted colors
      historyLines.push(colorizePromptToAnsi(getFormattedPrompt(), actualCmd));
      const initialHistory = historyLines.join('\r\n');

      inputRef.current?.blur();
      setActiveInteractiveSession({
        id: ptyId,
        command: actualCmd,
        remoteSession,
        cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
        promptPrefix: getFormattedPrompt(),
        initialHistory,
      });
      return;
    }

    const outputBlockId = `output-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    runningExecutionIdRef.current = outputBlockId;

    const newOutputBlock: StreamBlock = {
      id: outputBlockId,
      type: 'command_output',
      timestamp: Date.now(),
      data: {
        command,
        output: '',
        status: 'running',
        isAiTriggered,
      },
    };

    if (isAiTriggered) {
      const promptSnapshot = getFormattedPrompt();
      const aiPromptBlock: StreamBlock = {
        id: `ai-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: actualCmd,
          promptPrefix: promptSnapshot,
          isAiIntent: false,
          isAiExecutedCmd: true,
        },
      };
      setBlocks((prev) => [...prev, aiPromptBlock, newOutputBlock]);
    } else {
      setBlocks((prev) => [...prev, newOutputBlock]);
    }
    setIsExecuting(true);
    // Ultra-fast commands (<30ms) do not flicker status bar; show indicator only for commands taking >400ms
    const pendingTimer = setTimeout(() => {
      if (!isCancellingRef.current) {
        setShowPendingBar(true);
      }
    }, 400);

    try {
      // Execute command via Rust backend runner (supports local system, serial, telnet, and SSH)
      const res: CommandOutputResult = await invoke('execute_session_command', {
        session: remoteSession,
        executionId: outputBlockId,
        command: actualCmd,
        cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
        termCols: calculateTermCols(),
      });

      // Sync updated working directory and remote hostname after command execution
      if (res.cwd) {
        setCurrentCwd(res.cwd);
      }
      if (res.hostname) {
        setRemoteHostname(res.hostname);
      }

      // If cancelled by user, preserve all streamed output (including ping summary on SIGINT) with ^C mark
      if (res.exit_code === 130) {
        isCancellingRef.current = false;
        setShowPendingBar(false);
        const rustOut = (res.stdout || '').replace(/^\r?\n+/, '').trimEnd();
        if (isAutoLogEnabled()) {
          const logText = `[${new Date().toLocaleTimeString()}] $ ${command} (Exit: 130, Cancelled)\n${rustOut}\n`;
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
        }
        setBlocks((prev) =>
          prev.map((b) => {
            if (b.id !== outputBlockId) return b;
            const streamOut = (b.data.output || '').replace(/^\r?\n+/, '').replace(/\n?\^C$/, '').trimEnd();
            const completeOut = rustOut.length >= streamOut.length ? rustOut : streamOut;
            return {
              ...b,
              data: {
                ...b.data,
                output: appendCtrlC(completeOut),
                status: 'cancelled',
                exitCode: 130,
                durationMs: res.duration_ms,
              },
            };
          })
        );
        scrollToBottom(true);
        return;
      }

      const fullOutput = res.stdout + (res.stderr ? (res.stdout ? '\n' : '') + res.stderr : '');
      // Trim only leading blank newlines and trailing whitespace without removing column indentation
      // Preserves column indentation alignment for commands like free -h
      let cleanOutput = fullOutput.replace(/^[\r\n]+/, '').trimEnd();

      // Sync remote session connection status accurately
      if (session.type !== 'local') {
        const isNetworkErr = /connection timed out|connection refused|no route to host|host key verification failed|会话连接已超时或断开/i.test(cleanOutput);
        const isAuthErr = /permission denied|authentication failed/i.test(cleanOutput);
        if (isAuthErr) {
          setLoginPromptStage('need_password');
          setRuntimePassword('');
        }
        if (res.exit_code === 255 || isNetworkErr) {
          onUpdateSessionStatus?.('error');
          setDisconnectReason(cleanOutput || 'SSH connection timed out or disconnected');
          hasAppendedTimeoutNoticeRef.current = true;
        } else if (res.exit_code === 0) {
          onUpdateSessionStatus?.('connected');
          setDisconnectReason(null);
          hasAppendedTimeoutNoticeRef.current = false;
        }
      }

      // Suppress empty output notices on successful silent commands like cd or mkdir
      const isSilentSuccessCmd = res.exit_code === 0 && !cleanOutput.trim();

      if (isSilentSuccessCmd) {
        if (isAutoLogEnabled()) {
          const logText = `[${new Date().toLocaleTimeString()}] $ ${command} (Exit: 0, ${res.duration_ms}ms)\n`;
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
        }
        setBlocks((prev) => prev.filter((b) => b.id !== outputBlockId));
        scrollToBottom(true);
        if (!isAiTriggered || !isAgentActive || (!autoReview && !aiConfig.agentMode)) {
          return;
        }
      }

      if (!cleanOutput.trim()) {
        if (res.exit_code === 255) {
          cleanOutput = '[SSH connection terminated or remote host rejected connection (exit code 255)]';
        } else if (res.exit_code !== 0) {
          cleanOutput = `[Command execution error, exit code: ${res.exit_code}]`;
        } else {
          cleanOutput = '';
        }
      }

      // Update command output result
      setBlocks((prev) =>
        prev.map((b) => {
          if (b.id !== outputBlockId) return b;
          if (b.data.status === 'cancelled') return b;
          return {
            ...b,
            data: {
              ...b.data,
              output: cleanOutput,
              status: res.exit_code === 0 ? 'success' : 'error',
              exitCode: res.exit_code,
              durationMs: res.duration_ms,
            },
          };
        })
      );

      // Scroll to bottom upon command completion
      scrollToBottom(true);

      if (isAutoLogEnabled()) {
        const logText = `[${new Date().toLocaleTimeString()}] $ ${command} (Exit: ${res.exit_code}, ${res.duration_ms}ms)\n${cleanOutput}\n`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
      }

      // AI review triggered for AI tasks or automated troubleshooting
      // Standard shell commands do not trigger AI review
      if (isAiTriggered && isAgentActive && (autoReview || aiConfig.agentMode)) {
        setIsAiReviewing(true);
        const reviewToken = ++aiOperationTokenRef.current;
        scrollToBottom(true);
        try {
          const masker = isPrivacyMaskingEnabled() ? new PrivacyMasker(session) : null;
          const goalToSend = masker ? masker.mask(goal || command) : (goal || command);
          const cmdToSend = masker ? masker.mask(command) : command;
          const outToSend = masker ? masker.mask(cleanOutput) : cleanOutput;

          const rawRev: ExecutionReview = await invoke('review_command_execution', {
            goal: goalToSend,
            command: cmdToSend,
            output: outToSend,
            apiKey: aiConfig.apiKey ? aiConfig.apiKey.trim() : null,
            baseUrl: aiConfig.baseUrl ? aiConfig.baseUrl.trim() : null,
            model: aiConfig.model ? aiConfig.model.trim() : null,
            systemPrompt: aiConfig.systemPrompt ? aiConfig.systemPrompt.trim() : null,
            environment: getEnvironmentDescription(),
            language: lang,
          });

          if (reviewToken !== aiOperationTokenRef.current) return;

          const rev: ExecutionReview = masker ? masker.restoreReview(rawRev) : rawRev;

          if (isAutoLogEnabled() && isAutoLogAiEnabled()) {
            const reviewLog = `[${new Date().toLocaleTimeString()}] [AI REVIEW]\nSummary: ${rev.summary}\n${rev.recommendation ? `Recommendation: ${rev.recommendation}\n` : ''}${rev.next_command ? `Suggested Next Command: ${rev.next_command}\n` : ''}`;
            appendSessionLog(session.id, session.name || session.host || session.type, session.host, reviewLog).catch(() => {});
          }

          // Append metrics table and recommendation card
          const reviewBlockId = `review-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          setBlocks((prev) => [
            ...prev,
            {
              id: reviewBlockId,
              type: 'ai_review',
              timestamp: Date.now(),
              data: {
                review: rev,
                goal: goal || command,
                agentStep,
              },
            },
          ]);
          scrollToBottom(true);
        } catch (revErr) {
          if (reviewToken === aiOperationTokenRef.current) console.error('Review error:', revErr);
        } finally {
          if (reviewToken === aiOperationTokenRef.current) setIsAiReviewing(false);
          scrollToBottom(true);
        }
      }
    } catch (cmdErr) {
      const errStr = String(cmdErr);
      if (isAutoLogEnabled()) {
        const logText = `[${new Date().toLocaleTimeString()}] $ ${command} (Error)\n${errStr}\n`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
      }
      if (session.type !== 'local') {
        onUpdateSessionStatus?.('error');
        setDisconnectReason(errStr);
        hasAppendedTimeoutNoticeRef.current = true;
      }
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === outputBlockId
            ? {
                ...b,
                data: {
                  ...b.data,
                  output: b.data.output
                    ? `${b.data.output}\nError: [Connection timed out or disconnected] ${errStr}`
                    : `Error: [Connection timed out or disconnected] ${errStr}`,
                  status: 'error',
                },
              }
            : b
        )
      );
      scrollToBottom(true);
    } finally {
      clearTimeout(pendingTimer);
      setShowPendingBar(false);
      setIsExecuting(false);
      runningExecutionIdRef.current = null;
      setTimeout(() => {
        scrollToBottom(true);
        inputRef.current?.focus({ preventScroll: true });
      }, 30);
    }
  };

  // Submit input (supports custom text and force AI trigger)
  const handleSubmit = async (overrideText?: string, forceAi?: boolean) => {
    if (isExecuting || isAiThinking || isAiReviewing || loginPromptStage === 'authenticating') return;

    // Interactive login: username input stage
    if (loginPromptStage === 'need_user') {
      const enteredUser = (overrideText !== undefined ? overrideText : input).trim();
      if (!enteredUser) return;
      setInput('');
      setRuntimeUser(enteredUser);
      setBlocks((prev) => [
        ...prev,
        {
          id: `login-user-${Date.now()}`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: enteredUser,
            promptPrefix: 'login as: ',
            isAiIntent: false,
          },
        },
      ]);
      scrollToBottom(true);

      const needsPass = session.authType !== 'key' && !runtimePassword && !session.password;
      if (needsPass) {
        setLoginPromptStage('need_password');
        setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
      } else {
        setLoginPromptStage('authenticating');
        connectWithCredentials(enteredUser, runtimePassword || session.password || '');
      }
      return;
    }

    // Interactive login: password input stage
    if (loginPromptStage === 'need_password') {
      const enteredPass = overrideText !== undefined ? overrideText : input;
      setInput('');
      setRuntimePassword(enteredPass);
      const effectiveU = runtimeUser || session.user || 'root';
      const promptPrefix = `${effectiveU}@${remoteHostname || session.host || '127.0.0.1'}'s password: `;
      setBlocks((prev) => [
        ...prev,
        {
          id: `login-pass-${Date.now()}`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: '',
            promptPrefix: promptPrefix,
            isAiIntent: false,
          },
        },
      ]);
      scrollToBottom(true);
      setLoginPromptStage('authenticating');
      connectWithCredentials(effectiveU, enteredPass);
      return;
    }

    const raw = (overrideText !== undefined ? overrideText : input).trim();
    const promptSnapshot = getFormattedPrompt();

    // Standard terminal exit or logout command
    if (/^(exit|logout)\b/i.test(raw)) {
      setInput('');
      setActiveTabCandidates([]);
      if (historyRef.current[historyRef.current.length - 1] !== raw) {
        historyRef.current.push(raw);
      }
      historyIndexRef.current = historyRef.current.length;
      if (onCloseSession) {
        onCloseSession();
      }
      return;
    }

    // Reset user scroll lock when executing new command
    userScrolledUpRef.current = false;

    // Advance prompt line on empty Enter key press
    if (!raw) {
      setInput('');
      setActiveTabCandidates([]);
      setBlocks((prev) => [
        ...prev,
        {
          id: `empty-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: '',
            promptPrefix: promptSnapshot,
            isAiIntent: false,
          },
        },
      ]);
      scrollToBottom(true);
      return;
    }

    // Store in command history（Consistent with native shell history: do not stack consecutive identical commands)
    if (historyRef.current[historyRef.current.length - 1] !== raw) {
      historyRef.current.push(raw);
    }
    historyIndexRef.current = historyRef.current.length;
    draftInputRef.current = '';

    setInput('');
    setActiveTabCandidates([]);
    const promptBlockId = `prompt-${Date.now()}`;

    // In pure Shell mode, all inputs run as standard shell commands without AI interception
    // In Agent mode, natural language queries or explicit prefixes are treated as AI intent (forceAi takes precedence)
    const isAi = forceAi || (isAgentActive && isAiIntent(raw));

    // 1. Render prompt line snapshot in stream
    setBlocks((prev) => [
      ...prev,
      {
        id: promptBlockId,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: raw,
          promptPrefix: promptSnapshot,
          isAiIntent: isAi,
        },
      },
    ]);
    scrollToBottom(true);

    activeGoalRef.current = raw;
    setAgentStep(1);

    if (isAi) {
      if (isAutoLogEnabled() && isAutoLogAiEnabled()) {
        const aiPromptLog = `[${new Date().toLocaleTimeString()}] [AI PROMPT]\n${raw}\n`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, aiPromptLog).catch(() => {});
      }
      // Trigger LLM reasoning and command planning
      setIsAiThinking(true);
      const thinkingToken = ++aiOperationTokenRef.current;
      try {
        const masker = isPrivacyMaskingEnabled() ? new PrivacyMasker(session) : null;
        const promptToSend = masker ? masker.mask(raw) : raw;
        const contextToSend = masker ? masker.mask(currentCwd ? `CWD: ${currentCwd}` : '') : '';

        const rawSug: AiSuggestion = await invoke('ask_ai', {
          prompt: promptToSend,
          context: contextToSend,
          apiKey: aiConfig.apiKey ? aiConfig.apiKey.trim() : null,
          baseUrl: aiConfig.baseUrl ? aiConfig.baseUrl.trim() : null,
          model: aiConfig.model ? aiConfig.model.trim() : null,
          systemPrompt: aiConfig.systemPrompt ? aiConfig.systemPrompt.trim() : null,
          environment: getEnvironmentDescription(),
          language: lang,
        });

        if (thinkingToken !== aiOperationTokenRef.current) return;

        const sug: AiSuggestion = masker ? masker.restoreSuggestion(rawSug) : rawSug;

        if (isAutoLogEnabled() && isAutoLogAiEnabled()) {
          const planLog = `[${new Date().toLocaleTimeString()}] [AI PLAN]\nExplanation: ${sug.explanation}\nSuggested Command: $ ${sug.command}\n`;
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, planLog).catch(() => {});
        }

        // Insert AI approval card block
        const approvalBlockId = `approval-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        setBlocks((prev) => [
          ...prev,
          {
            id: approvalBlockId,
            type: 'ai_approval',
            timestamp: Date.now(),
            data: {
              suggestion: sug,
              goal: raw,
              status: 'pending',
            },
          },
        ]);
        scrollToBottom(true);
      } catch (err) {
        if (thinkingToken !== aiOperationTokenRef.current) return;
        setBlocks((prev) => [
          ...prev,
          {
            id: `error-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: 'AI Interaction Failed',
              output: `LLM Call Error: ${err}. Please check your API configuration in settings.`,
              status: 'error',
            },
          },
        ]);
        scrollToBottom(true);
      } finally {
        if (thinkingToken === aiOperationTokenRef.current) setIsAiThinking(false);
      }
    } else {
      // Standard shell command (dir, ls, ping, git, etc.) -> execute directly without AI cards
      executeCommand(raw, raw, false);
    }
  };

  // Listen for command broadcast events across multiple split panes and sessions
  const broadcastHandlerRef = useRef<(cmdToRun: string) => void>(() => {});
  broadcastHandlerRef.current = (cmdToRun: string) => {
    const trimmed = cmdToRun.trim();
    if (!trimmed || loginPromptStage !== 'idle' || isExecuting) return;

    if (historyRef.current[historyRef.current.length - 1] !== trimmed) {
      historyRef.current.push(trimmed);
    }
    historyIndexRef.current = historyRef.current.length;
    draftInputRef.current = '';

    const promptSnapshot = getFormattedPrompt();
    const promptBlockId = `broadcast-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setBlocks((prev) => [
      ...prev,
      {
        id: promptBlockId,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: trimmed,
          promptPrefix: promptSnapshot,
          isAiIntent: false,
        },
      },
    ]);
    scrollToBottom(true);
    executeCommand(trimmed, trimmed, false);
  };

  useEffect(() => {
    const onBroadcast = (e: Event) => {
      const customEv = e as CustomEvent<{ commandsBySessionId?: Record<string, string> }>;
      const cmdForThisSession = customEv.detail?.commandsBySessionId?.[session.id];
      if (cmdForThisSession !== undefined) {
        broadcastHandlerRef.current(cmdForThisSession);
      }
    };
    const onInsert = (e: Event) => {
      const customEv = e as CustomEvent<{ targetSessionId?: string; command?: string }>;
      if (customEv.detail?.command !== undefined) {
        if (!customEv.detail.targetSessionId || customEv.detail.targetSessionId === session.id) {
          setInput(customEv.detail.command);
          inputRef.current?.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener('aiterminal-broadcast-command', onBroadcast);
    window.addEventListener('aiterminal-insert-command', onInsert);
    return () => {
      window.removeEventListener('aiterminal-broadcast-command', onBroadcast);
      window.removeEventListener('aiterminal-insert-command', onInsert);
    };
  }, [session.id]);

  // Switch approval mode ('manual' | 'safe' | 'full')
  const handleSetApprovalMode = (mode: ApprovalMode) => {
    setApprovalMode(mode);
    localStorage.setItem('aiterminal_approval_mode', mode);
    localStorage.setItem('aiterminal_auto_approve', mode === 'full' ? 'true' : 'false');
  };

  // Format completion candidates into neatly aligned multi-column text
  const formatTerminalColumns = (items: string[], maxLineWidth: number = 84): string => {
    if (items.length === 0) return '';
    const displayItems = items.length > 80 ? items.slice(0, 80) : items;
    const maxLen = Math.max(...displayItems.map((it) => it.length)) + 2;
    const cols = Math.max(1, Math.floor(maxLineWidth / maxLen));
    const rows: string[] = [];
    for (let i = 0; i < displayItems.length; i += cols) {
      const chunk = displayItems.slice(i, i + cols);
      rows.push(chunk.map((it) => it.padEnd(maxLen)).join(''));
    }
    if (items.length > 80) {
      rows.push(`... (Total ${items.length} matches, showing first 80)`);
    }
    return rows.join('\n');
  };

  // Trigger Tab completion (single Tab opens popover/fills prefix, double Tab prints multi-column list)
  const handleTabPress = async (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    e.preventDefault();
    if (loginPromptStage !== 'idle') return;
    if (isTabFetchingRef.current) {
      pendingDoubleTabRef.current = true;
      return;
    }
    const now = Date.now();
    const isDoubleTab = (now - lastTabTimeRef.current) < 850;
    const cursorPos = inputRef.current?.selectionStart ?? input.length;
    const isWindows = typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent);
    const isPowerShell = isWindows && session.type === 'local';

    // 1. If candidate list is currently shown:
    if (activeTabCandidates.length > 1 || lastTabCandidatesRef.current.length > 1) {
      const cands = activeTabCandidates.length > 0 ? activeTabCandidates : lastTabCandidatesRef.current;

      // 1.1 Double-Tab within 850ms: print aligned multi-column candidate list into terminal
      if (isDoubleTab && !pendingDoubleTabRef.current) {
        pendingDoubleTabRef.current = true; // Marked list as printed; subsequent Tab will cycle candidates
        lastTabTimeRef.current = now;
        const listOutput = formatTerminalColumns(cands);
        setBlocks((prev) => [
          ...prev,
          {
            id: `comp-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: listOutput,
              status: 'success',
            },
          },
        ]);
        scrollToBottom(true);
        return;
      }

      // 1.2 Consecutive Tab: cycle candidates into input box
      const nextIdx =
        tabCycleIndexRef.current < 0
          ? e.shiftKey
            ? cands.length - 1
            : 0
          : (tabCycleIndexRef.current + (e.shiftKey ? -1 : 1) + cands.length) % cands.length;
      tabCycleIndexRef.current = nextIdx;
      setSelectedCandidateIndex(nextIdx);
      const cand = cands[nextIdx];
      const range = tabReplaceRangeRef.current;
      const nextInput = input.slice(0, range.start) + cand + input.slice(range.end);
      setInput(nextInput);
      tabReplaceRangeRef.current = { start: range.start, end: range.start + cand.length };
      lastTabTimeRef.current = now;
      setTimeout(() => {
        const pos = range.start + cand.length;
        inputRef.current?.setSelectionRange(pos, pos);
      }, 0);
      return;
    }

    // 2. Initial Tab press: request native completion (commands, arguments, paths)
    isTabFetchingRef.current = true;
    pendingDoubleTabRef.current = false;
    try {
      const effectiveUser = runtimeUser || session.user;
      const effectivePass = runtimePassword || session.password;
      const remoteSession = session.type === 'ssh' ? {
        id: session.id,
        name: session.name,
        session_type: session.type,
        host: session.host || null,
        port: session.port || null,
        user: effectiveUser || null,
        password: effectivePass || null,
        key_path: session.keyPath || null,
        jump_host: session.jumpHost || null,
        serial_port: null,
        baud_rate: null,
        data_bits: null,
        stop_bits: null,
        parity: null,
      } : null;

      const res: TabCompletionResult = await invoke('get_tab_completions', {
        input,
        cursorPos,
        cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
        session: remoteSession,
      });

      const finishedAt = Date.now();

      if (!res.candidates || res.candidates.length === 0) {
        lastTabCandidatesRef.current = [];
        lastTabTimeRef.current = 0;
        setActiveTabCandidates([]);
        setSelectedCandidateIndex(-1);
        return;
      }

      tabReplaceRangeRef.current = { start: res.replace_start, end: res.replace_end };

      // 2.1 Single unique match: complete immediately
      if (res.candidates.length === 1) {
        const cand = res.candidates[0];
        const nextInput = input.slice(0, res.replace_start) + cand + input.slice(res.replace_end);
        setInput(nextInput);
        const pos = res.replace_start + cand.length;
        setTimeout(() => {
          inputRef.current?.setSelectionRange(pos, pos);
        }, 0);
        lastTabCandidatesRef.current = [];
        lastTabTimeRef.current = 0;
        setActiveTabCandidates([]);
        setSelectedCandidateIndex(-1);
        return;
      }

      // 2.2 Multiple matches: compute longest common prefix
      let commonPrefix = res.candidates[0];
      for (let i = 1; i < res.candidates.length; i++) {
        while (!res.candidates[i].toLowerCase().startsWith(commonPrefix.toLowerCase())) {
          commonPrefix = commonPrefix.slice(0, -1);
          if (!commonPrefix) break;
        }
      }

      // Align with Linux shell: when longer common prefix exists (e.g. 'netstat -' -> '--'),
      // First Tab completes to common prefix; second Tab displays all candidates
      if (commonPrefix && commonPrefix.length > res.token.length && !pendingDoubleTabRef.current) {
        const nextInput = input.slice(0, res.replace_start) + commonPrefix + input.slice(res.replace_end);
        setInput(nextInput);
        const newPos = res.replace_start + commonPrefix.length;
        tabReplaceRangeRef.current = { start: res.replace_start, end: newPos };
        lastTabCandidatesRef.current = [];
        lastTabTimeRef.current = 0;
        tabCycleIndexRef.current = -1;
        setActiveTabCandidates([]);
        setSelectedCandidateIndex(-1);
        setTimeout(() => {
          inputRef.current?.setSelectionRange(newPos, newPos);
        }, 0);
        return;
      }

      lastTabCandidatesRef.current = res.candidates;
      setActiveTabCandidates(res.candidates);
      lastTabTimeRef.current = finishedAt;

      // 2.3 Print candidates if user double-pressed Tab during async resolution
      if (pendingDoubleTabRef.current) {
        if (commonPrefix && commonPrefix.length > res.token.length) {
          const nextInput = input.slice(0, res.replace_start) + commonPrefix + input.slice(res.replace_end);
          setInput(nextInput);
          const newPos = res.replace_start + commonPrefix.length;
          tabReplaceRangeRef.current = { start: res.replace_start, end: newPos };
          setTimeout(() => {
            inputRef.current?.setSelectionRange(newPos, newPos);
          }, 0);
        }
        const listOutput = formatTerminalColumns(res.candidates);
        setBlocks((prev) => [
          ...prev,
          {
            id: `comp-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: listOutput,
              status: 'success',
            },
          },
        ]);
        scrollToBottom(true);
      }

      if (isPowerShell && !res.token.startsWith('-')) {
        // Windows PowerShell: fill first candidate and highlight
        const cand = res.candidates[0];
        const nextInput = input.slice(0, res.replace_start) + cand + input.slice(res.replace_end);
        setInput(nextInput);
        tabReplaceRangeRef.current = { start: res.replace_start, end: res.replace_start + cand.length };
        tabCycleIndexRef.current = 0;
        setSelectedCandidateIndex(0);
        setTimeout(() => {
          const pos = res.replace_start + cand.length;
          inputRef.current?.setSelectionRange(pos, pos);
        }, 0);
      } else {
        // Linux/SSH: preserve input prefix, display candidate popover, support arrow keys/Tab
        tabCycleIndexRef.current = -1;
        setSelectedCandidateIndex(-1);
      }
      scrollToBottom(true);
    } catch (err) {
      console.error('Tab completion error:', err);
    } finally {
      isTabFetchingRef.current = false;
    }
  };

  // Insert selected candidate into command input box
  const applyCandidateSelection = (targetIdx: number) => {
    if (activeTabCandidates.length === 0) return;
    const clampedIdx = (targetIdx + activeTabCandidates.length) % activeTabCandidates.length;
    setSelectedCandidateIndex(clampedIdx);
    tabCycleIndexRef.current = clampedIdx;
    const cand = activeTabCandidates[clampedIdx];
    const range = tabReplaceRangeRef.current;
    const nextInput = input.slice(0, range.start) + cand + input.slice(range.end);
    setInput(nextInput);
    tabReplaceRangeRef.current = { start: range.start, end: range.start + cand.length };
    setTimeout(() => {
      const pos = range.start + cand.length;
      inputRef.current?.setSelectionRange(pos, pos);
    }, 0);
  };

  // Calculate up/down navigation across visual rows using offsetTop/offsetLeft
  const findVerticalCandidateIndex = (currentIdx: number, direction: 1 | -1): number => {
    const container = candidatesListRef.current;
    const total = activeTabCandidates.length;
    if (total === 0) return -1;
    if (currentIdx < 0) {
      return direction === 1 ? 0 : total - 1;
    }
    if (!container) {
      return (currentIdx + direction + total) % total;
    }

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-cand-idx]'));
    const currBtn = buttons[currentIdx];
    if (!currBtn) {
      return (currentIdx + direction + total) % total;
    }

    const currTop = currBtn.offsetTop;
    const currCenterX = currBtn.offsetLeft + currBtn.offsetWidth / 2;
    const rowTolerance = 6;

    // Cluster candidate buttons by visual rows (offsetTop)
    const rows: { top: number; items: { idx: number; centerX: number }[] }[] = [];
    buttons.forEach((btn, idx) => {
      const top = btn.offsetTop;
      const centerX = btn.offsetLeft + btn.offsetWidth / 2;
      let row = rows.find((r) => Math.abs(r.top - top) <= rowTolerance);
      if (!row) {
        row = { top, items: [] };
        rows.push(row);
      }
      row.items.push({ idx, centerX });
    });

    rows.sort((a, b) => a.top - b.top);
    const currRowIdx = rows.findIndex((r) => Math.abs(r.top - currTop) <= rowTolerance);
    if (currRowIdx === -1 || rows.length <= 1) {
      return (currentIdx + direction + total) % total;
    }

    // Move up/down to adjacent visual row (wrap around)
    const targetRowIdx = (currRowIdx + direction + rows.length) % rows.length;
    const targetRow = rows[targetRowIdx];

    // Find candidate closest horizontally in target row
    let bestIdx = targetRow.items[0].idx;
    let minDiffX = Math.abs(targetRow.items[0].centerX - currCenterX);
    for (let i = 1; i < targetRow.items.length; i++) {
      const diff = Math.abs(targetRow.items[i].centerX - currCenterX);
      if (diff < minDiffX) {
        minDiffX = diff;
        bestIdx = targetRow.items[i].idx;
      }
    }
    return bestIdx;
  };

  // Keyboard shortcuts handling
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    // When candidate popover is open: Left/Right cycles items, Up/Down moves across visual rows
    if (activeTabCandidates.length > 1) {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const nextIdx = selectedCandidateIndex < 0 ? 0 : (selectedCandidateIndex + 1) % activeTabCandidates.length;
        applyCandidateSelection(nextIdx);
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const prevIdx =
          selectedCandidateIndex <= 0
            ? activeTabCandidates.length - 1
            : (selectedCandidateIndex - 1 + activeTabCandidates.length) % activeTabCandidates.length;
        applyCandidateSelection(prevIdx);
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const downIdx = findVerticalCandidateIndex(selectedCandidateIndex, 1);
        applyCandidateSelection(downIdx);
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        const upIdx = findVerticalCandidateIndex(selectedCandidateIndex, -1);
        applyCandidateSelection(upIdx);
        return;
      }
    }

    if (e.key === 'Tab') {
      handleTabPress(e);
      return;
    }

    if (e.key === 'Escape') {
      if (activeTabCandidates.length > 0) {
        setActiveTabCandidates([]);
        lastTabCandidatesRef.current = [];
        e.preventDefault();
        return;
      }
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      setActiveTabCandidates([]);
      handleSubmit();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveTabCandidates([]);
      const total = historyRef.current.length;
      if (total === 0) return;
      if (historyIndexRef.current < 0 || historyIndexRef.current > total) {
        historyIndexRef.current = total;
      }
      if (historyIndexRef.current === total) {
        draftInputRef.current = input;
      }
      const nextIdx = Math.max(0, historyIndexRef.current - 1);
      historyIndexRef.current = nextIdx;
      const nextCmd = historyRef.current[nextIdx] || '';
      setInput(nextCmd);
      setTimeout(() => {
        inputRef.current?.setSelectionRange(nextCmd.length, nextCmd.length);
      }, 0);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveTabCandidates([]);
      const total = historyRef.current.length;
      if (total === 0) return;
      if (historyIndexRef.current < total - 1) {
        historyIndexRef.current += 1;
        const nextCmd = historyRef.current[historyIndexRef.current] || '';
        setInput(nextCmd);
        setTimeout(() => {
          inputRef.current?.setSelectionRange(nextCmd.length, nextCmd.length);
        }, 0);
      } else {
        historyIndexRef.current = total;
        const restored = draftInputRef.current || '';
        setInput(restored);
        setTimeout(() => {
          inputRef.current?.setSelectionRange(restored.length, restored.length);
        }, 0);
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      setActiveTabCandidates([]);
      if (loginPromptStage === 'need_user' || loginPromptStage === 'need_password') {
        e.preventDefault();
        e.stopPropagation();
        setInput('');
        setBlocks((prev) => [
          ...prev,
          {
            id: `cancelled-login-${Date.now()}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: '^C',
              promptPrefix: getFormattedPrompt(),
              isAiIntent: false,
            },
          },
        ]);
        scrollToBottom(true);
        return;
      }
      if (isExecuting && runningExecutionIdRef.current) {
        e.preventDefault();
        e.stopPropagation();
        handleCancelExecution(runningExecutionIdRef.current);
        return;
      }
      if (input) {
        e.preventDefault();
        e.stopPropagation();
        setBlocks((prev) => [
          ...prev,
          {
            id: `cancelled-${Date.now()}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: `${input}^C`,
              promptPrefix: getFormattedPrompt(),
              isAiIntent: false,
            },
          },
        ]);
        setInput('');
        scrollToBottom(true);
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'l' || e.key === 'L')) {
      e.preventDefault();
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      handleClearHistory();
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'e' || e.key === 'E')) {
      // Shortcut Ctrl+E: extend selection to end of buffer or jump cursor to end of input line
      const sel = window.getSelection();
      const hasTerminalSel = sel && !sel.isCollapsed && scrollContainerRef.current?.contains(sel.anchorNode);
      if (hasTerminalSel && scrollContainerRef.current) {
        e.preventDefault();
        e.stopPropagation();
        extendSelectionToEnd(scrollContainerRef.current, e.shiftKey);
        return;
      }
      if (inputRef.current) {
        e.preventDefault();
        const start = e.shiftKey ? (inputRef.current.selectionStart ?? 0) : input.length;
        inputRef.current.setSelectionRange(start, input.length);
        return;
      }
    } else if (e.shiftKey && e.key === 'End') {
      // Shortcut Shift+End / Ctrl+Shift+End: extend terminal selection to block/buffer end
      const sel = window.getSelection();
      const hasTerminalSel = sel && !sel.isCollapsed && scrollContainerRef.current?.contains(sel.anchorNode);
      if (hasTerminalSel && scrollContainerRef.current) {
        e.preventDefault();
        e.stopPropagation();
        extendSelectionToEnd(scrollContainerRef.current, e.ctrlKey);
        return;
      }
    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'i' || e.key === 'I')) {
      e.preventDefault();
      onToggleAgent?.();
    }
  };

  // Approval card: authorize execution
  const handleApproveBlock = (blockId: string, cmd: string, goal: string) => {
    // Mark as approved
    setBlocks((prev) =>
      prev.map((b) =>
        b.id === blockId
          ? {
              ...b,
              data: {
                ...b.data,
                status: 'approved',
              },
            }
          : b
      )
    );

    // AI-triggered execution with post-run review and diagnostics
    executeCommand(cmd, goal, true);
  };

  // Approval card: reject execution
  const handleCancelBlock = (blockId: string) => {
    setBlocks((prev) =>
      prev.map((b) =>
        b.id === blockId
          ? {
              ...b,
              data: {
                ...b.data,
                status: 'rejected',
              },
            }
          : b
      )
    );
    inputRef.current?.focus({ preventScroll: true });
  };

  // Clear terminal stream history
  const handleClearHistory = () => {
    setBlocks([
      {
        id: `welcome-${Date.now()}`,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: t('terminal_history_cleared'),
          isAiIntent: true,
          isWelcome: true,
        },
      },
    ]);
    scrollToBottom(true);
  };

  const isBusy = isExecuting || isAiThinking || isAiReviewing;

  return (
    <div
      className="flex-1 min-h-0 flex flex-col overflow-hidden font-mono select-text relative"
      style={{
        backgroundColor: theme.terminal.background,
        color: theme.terminal.foreground,
      }}
      onClick={handleContainerClick}
      onContextMenu={handleContextMenu}
    >
      {activeInteractiveSession && (
        <InteractiveTerminal
          id={activeInteractiveSession.id}
          remoteSession={activeInteractiveSession.remoteSession}
          command={activeInteractiveSession.command}
          cwd={activeInteractiveSession.cwd}
          isActive={isActive}
          initialHistory={activeInteractiveSession.initialHistory}
          onExit={handleInteractiveExit}
        />
      )}
      {/* Terminal main scroll viewport */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5 custom-scrollbar cursor-text"
      >
        {(() => {
          const lastReviewIndex = blocks.map((b) => b.type).lastIndexOf('ai_review');
          const lastApprovalIndex = blocks.map((b) => b.type).lastIndexOf('ai_approval');
          const lastPromptIndex = blocks.map((b) => b.type).lastIndexOf('user_prompt');

          return blocks.map((block, idx) => {
            if (
              !showAiProcess &&
              (block.type === 'ai_approval' ||
                block.type === 'ai_review')
            ) {
              return null;
            }
            if (block.type === 'user_prompt') {
              if (block.data.isWelcome) {
                return null;
              }

              const prefixText = block.data.promptPrefix || getFormattedPrompt();

              return (
                <div key={block.id} className="flex items-start gap-2 pt-0.5 pb-0.5 select-text">
                  <div className="flex items-center flex-shrink-0 font-mono text-xs select-text">
                    <span className="text-emerald-400 font-semibold">{prefixText}</span>
                  </div>
                  <div className="text-slate-100 text-xs font-mono font-medium leading-relaxed whitespace-pre-wrap break-all select-text min-h-[18px]">
                    {block.data.promptText}
                  </div>
                </div>
              );
            }

            if (block.type === 'ai_approval') {
              // Safety guard: auto-execute only on the latest approval card without newer user inputs
              const isLatestActiveApproval = idx === lastApprovalIndex && lastApprovalIndex > lastPromptIndex;
              return (
                <div key={block.id} className="w-full my-1">
                  <AiApprovalBlock
                    id={block.id}
                    suggestion={block.data.suggestion}
                    goal={block.data.goal}
                    status={block.data.status}
                    autoApprove={approvalMode === 'full' && isLatestActiveApproval}
                    approvalMode={isLatestActiveApproval ? approvalMode : 'manual'}
                    onApprove={(cmd) => handleApproveBlock(block.id, cmd, block.data.goal)}
                    onFillIn={(cmd) => {
                      setInput(cmd);
                      inputRef.current?.focus({ preventScroll: true });
                    }}
                    onCancel={() => handleCancelBlock(block.id)}
                    onReExecute={(cmd) => executeCommand(cmd, block.data.goal, true)}
                  />
                </div>
              );
            }

            // Standard command output stream rendering
            if (block.type === 'command_output') {
              return (
                <div key={block.id} className="py-0.5 select-text">
                  {block.data.bannerInfo ? (
                    <div className="my-0.5 inline-flex flex-col min-w-[420px] max-w-full rounded border border-emerald-500/35 bg-[#0c1322] px-3 py-1.5 font-mono text-xs shadow-sm select-text">
                      <div className="flex items-center justify-between gap-4 leading-snug">
                        <div className="flex items-center gap-2 text-emerald-400 font-semibold">
                          <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]" />
                          <span>
                            [{block.data.bannerInfo.protocol} SESSION {block.data.bannerInfo.isReconnect ? 'RESTORED' : 'ESTABLISHED'}]
                          </span>
                          <span className="text-slate-200 font-medium">
                            {block.data.bannerInfo.isReconnect ? t('session_reconnected') : t('session_ready')}
                          </span>
                        </div>
                        <span className="text-[10px] text-emerald-300/90 bg-emerald-500/10 border border-emerald-500/25 px-1.5 py-0.2 rounded font-medium">
                          Connected
                        </span>
                      </div>
                      <div className="flex items-center flex-wrap gap-x-2.5 gap-y-0.5 mt-1 pt-1 border-t border-slate-800/80 text-[11px] text-slate-300 leading-snug">
                        <span>
                          <span className="text-slate-500">Target: </span>
                          <span className="text-cyan-300 font-medium">{block.data.bannerInfo.target}</span>
                        </span>
                        <span className="text-slate-700">│</span>
                        <span>
                          <span className="text-slate-500">Host: </span>
                          <span className="text-slate-200 font-medium">{block.data.bannerInfo.hostname}</span>
                        </span>
                        {block.data.bannerInfo.osInfo && (
                          <>
                            <span className="text-slate-700">│</span>
                            <span>
                              <span className="text-slate-500">System: </span>
                              <span className="text-slate-300">{block.data.bannerInfo.osInfo}</span>
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  ) : block.data.status === 'running' ? (
                    <>
                      {/* Real-time streaming output rendering (ping, top, tail, etc.) */}
                      {block.data.output && renderTerminalColorizedOutput(block.data.output)}
                      {showPendingBar ? (
                        <RunningCommandBadge
                          command={block.data.command}
                          hasOutput={!!block.data.output}
                          onCancel={() => handleCancelExecution(block.id)}
                        />
                      ) : null}
                    </>
                  ) : (
                    <>
                      {renderTerminalColorizedOutput(block.data.output)}
                      {block.data.status === 'error' && isAgentActive && isCommandNotFoundOutput(block.data.output) && (
                        <div className="mt-1.5 mb-1 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-indigo-950/40 border border-indigo-500/30 text-xs">
                          <Bot className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0 animate-pulse" />
                          <span className="text-slate-300">
                            {lang === 'zh-CN'
                              ? t('cmd_unrecognized_ask_ai').replace('{cmd}', block.data.command)
                              : `Unrecognized command "${block.data.command}". Ask AI for diagnosis?`}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleSubmit(block.data.command, true)}
                            className="px-2 py-0.5 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-[11px] transition-colors flex items-center gap-1 cursor-pointer shadow-xs"
                          >
                            <Sparkles className="w-3 h-3" />
                            <span>{t('ask_ai_to_solve')}</span>
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            }

            if (block.type === 'ai_review') {
              // Guard: only auto-advance if review block is the latest
              // Never auto-execute stale leftover review commands
              const isLatestActiveReview = idx === lastReviewIndex && lastReviewIndex > lastPromptIndex;
              return (
                <div key={block.id} className="w-full my-1">
                  <AiReviewBlock
                    id={block.id}
                    review={block.data.review}
                    goal={block.data.goal}
                    isAgentMode={isAgentActive}
                    agentStep={block.data.agentStep}
                    autoApprove={approvalMode === 'full'}
                    approvalMode={approvalMode}
                    isLatest={isLatestActiveReview}
                    onReExecute={(cmd) => executeCommand(cmd, block.data.goal, true)}
                    onApproveNext={(cmd) => {
                      setAgentStep((prev) => prev + 1);
                      executeCommand(cmd, block.data.goal, true);
                    }}
                    onFillInNext={(cmd) => {
                      setInput(cmd);
                      inputRef.current?.focus({ preventScroll: true });
                    }}
                  />
                </div>
              );
            }

            return null;
          });
        })()}

        {/* Display thinking badge only during actual AI reasoning */}
        {isAiThinking && (
          <div className="flex items-center gap-2 py-1 text-cyan-400 text-xs select-none">
            <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
            <span className="font-mono text-slate-300">
              {t('ai_thinking_prompt')}
            </span>
          </div>
        )}

        {/* Post-execution AI review and diagnostic panel */}
        {isAiReviewing && (
          <div className="flex items-center justify-between py-1.5 px-3 my-1.5 rounded bg-[#10192e] border border-cyan-800/60 shadow-lg text-xs font-mono select-none">
            <div className="flex items-center gap-2 text-cyan-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
              <span className="text-cyan-300 font-semibold">
                {t('ai_reviewing_prompt')}
              </span>
            </div>
            <span className="text-slate-400 text-[11px]">{t('ai_waiting_prompt')}</span>
          </div>
        )}

        {/* Tab completion candidate floating popover */}
        {activeTabCandidates.length > 1 && (
          <div className="flex flex-col py-1.5 px-2.5 mb-2 bg-[#09101d]/95 border border-cyan-800/80 rounded-md text-xs select-none shadow-2xl backdrop-blur-md">
            <div className="flex items-center justify-between pb-1.5 mb-1 border-b border-slate-800/80">
              <span className="text-cyan-400 font-semibold text-[11px] flex items-center gap-1 flex-shrink-0">
                <span>⚡ {t('tab_candidates_label')} ({activeTabCandidates.length}):</span>
              </span>
              <div className="flex items-center gap-2 flex-shrink-0">
                <span className="text-[10px] text-slate-400 select-none hidden sm:inline">
                  {t('tab_candidates_nav')}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTabCandidates([]);
                    lastTabCandidatesRef.current = [];
                    setSelectedCandidateIndex(-1);
                  }}
                  className="text-[11px] text-slate-500 hover:text-slate-200 px-1 cursor-pointer font-bold"
                  title={t('close_esc')}
                >
                  ✕
                </button>
              </div>
            </div>
            <div
              ref={candidatesListRef}
              className="relative flex items-center gap-1.5 flex-wrap max-h-36 overflow-y-auto pr-1 py-0.5 scroll-smooth"
            >
              {activeTabCandidates.map((cand, idx) => (
                <button
                  key={`${cand}-${idx}`}
                  data-cand-idx={idx}
                  type="button"
                  onClick={() => {
                    const range = tabReplaceRangeRef.current;
                    const nextInput = input.slice(0, range.start) + cand + input.slice(range.end);
                    setInput(nextInput);
                    tabReplaceRangeRef.current = { start: range.start, end: range.start + cand.length };
                    setActiveTabCandidates([]);
                    lastTabCandidatesRef.current = [];
                    setSelectedCandidateIndex(-1);
                    setTimeout(() => {
                      const pos = range.start + cand.length;
                      inputRef.current?.setSelectionRange(pos, pos);
                      inputRef.current?.focus({ preventScroll: true });
                    }, 0);
                  }}
                  className={`px-2 py-0.5 rounded text-[11px] font-mono transition-all cursor-pointer ${
                    selectedCandidateIndex === idx
                      ? 'bg-cyan-500 text-slate-950 font-bold shadow-[0_0_8px_rgba(6,182,212,0.8)] ring-1 ring-cyan-200 scale-105'
                      : 'bg-slate-800/80 hover:bg-slate-700/80 text-slate-300 border border-slate-700/60'
                  }`}
                  title={t('tab_hint_tooltip')}
                >
                  {cand}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Session disconnected banner and manual reconnect action bar */}
        {disconnectReason && session.type !== 'local' && (
          <div className="flex items-center justify-between gap-3 py-2 px-3 my-2 rounded-md bg-rose-950/40 border border-rose-600/60 text-xs font-mono select-none shadow-lg">
            <div className="flex items-center gap-2 text-rose-300 min-w-0">
              <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0 animate-pulse" />
              <div className="truncate">
                <span className="font-semibold text-rose-200">{t('session_disconnected_hint')}</span>
                <span className="text-rose-400/90 ml-2 text-[11px]">({disconnectReason})</span>
              </div>
            </div>
            <button
              type="button"
              onClick={handleManualReconnect}
              disabled={isReconnecting}
              className="flex items-center gap-1.5 px-3 py-1 rounded bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer transition-colors shadow-sm flex-shrink-0"
              title={t('reconnect_btn_tip')}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isReconnecting ? 'animate-spin' : ''}`} />
              <span>{isReconnecting ? t('reconnecting') : t('manual_reconnect')}</span>
            </button>
          </div>
        )}

        {/* Native command line input with auto-growing height */}
        <div
          className="flex items-start gap-2 pt-0.5 pb-6 min-w-0"
          onClick={(e) => {
            e.stopPropagation();
            inputRef.current?.focus({ preventScroll: true });
          }}
        >
          <div className="flex items-center flex-shrink-0 font-mono text-xs select-none pt-0.5">
            <span className="text-emerald-400 font-semibold">{getFormattedPrompt()}</span>
          </div>

          <div className="flex-1 relative flex items-start min-w-0">
            {loginPromptStage === 'need_password' ? (
              <input
                ref={inputRef as React.RefObject<HTMLInputElement>}
                type="password"
                value={input}
                disabled={isBusy || !!activeInteractiveSession}
                onChange={(e) => {
                  if (isBusy || !!activeInteractiveSession) return;
                  setInput(e.target.value);
                  lastTabTimeRef.current = 0;
                  lastTabCandidatesRef.current = [];
                  pendingDoubleTabRef.current = false;
                  setActiveTabCandidates([]);
                  setSelectedCandidateIndex(-1);
                }}
                onKeyDown={handleKeyDown}
                readOnly={isBusy || !!activeInteractiveSession}
                className="w-full bg-transparent border-none outline-none font-mono text-xs text-slate-100 p-0 m-0 caret-cyan-400 selection:bg-cyan-900/60 pt-0.5"
                placeholder={t('input_placeholder_pwd')}
                autoFocus
                spellCheck={false}
              />
            ) : (
              <textarea
                ref={inputRef as React.RefObject<HTMLTextAreaElement>}
                rows={1}
                value={input}
                disabled={isBusy || loginPromptStage === 'authenticating' || !!activeInteractiveSession}
                onChange={(e) => {
                  if (isBusy || loginPromptStage === 'authenticating' || !!activeInteractiveSession) return;
                  setInput(e.target.value);
                  e.target.style.height = 'auto';
                  e.target.style.height = `${e.target.scrollHeight}px`;
                  lastTabTimeRef.current = 0;
                  lastTabCandidatesRef.current = [];
                  pendingDoubleTabRef.current = false;
                  setActiveTabCandidates([]);
                  setSelectedCandidateIndex(-1);
                }}
                onKeyDown={handleKeyDown}
                readOnly={isBusy || loginPromptStage === 'authenticating'}
                className="w-full bg-transparent border-none outline-none font-mono text-xs text-slate-100 p-0 m-0 caret-cyan-400 selection:bg-cyan-900/60 resize-none overflow-hidden leading-relaxed whitespace-pre-wrap break-all pt-0.5"
                placeholder={
                  loginPromptStage === 'need_user'
                    ? t('input_placeholder_user')
                    : loginPromptStage === 'authenticating'
                    ? t('input_placeholder_auth')
                    : isAiThinking
                    ? t('input_placeholder_ai_thinking')
                    : isExecuting
                    ? t('input_placeholder_executing')
                    : isAiReviewing
                    ? t('input_placeholder_ai_reviewing')
                    : isAgentActive
                    ? t('input_placeholder_agent')
                    : t('input_placeholder_shell')
                }
                autoFocus
                spellCheck={false}
              />
            )}
          </div>
        </div>
      </div>

      {/* Terminal right-click context menu */}
      {contextMenu && (
        <TerminalContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          hasSelection={contextMenu.hasSelection}
          isSplitMode={isSplitMode}
          onSplitScreen={onSplitScreen}
          onCloseSplit={onCloseSplit}
          showAiProcess={showAiProcess}
          onToggleAiProcess={toggleAiProcessVisibility}
          onCopy={() => {
            const sel = window.getSelection()?.toString() || '';
            if (sel) {
              navigator.clipboard.writeText(sel);
            }
          }}
          onPaste={async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (text) {
                pasteTextToInput(text);
              }
            } catch {}
          }}
          onSelectAll={() => {
            if (scrollContainerRef.current) {
              const range = document.createRange();
              range.selectNodeContents(scrollContainerRef.current);
              const sel = window.getSelection();
              sel?.removeAllRanges();
              sel?.addRange(range);
            }
          }}
          onClear={handleClearHistory}
          onAskAiWithSelection={() => {
            const sel = window.getSelection()?.toString()?.trim();
            if (sel) {
              setInput(`${t('ask_ai_diagnose_output')}${sel.slice(0, 150)}`);
              inputRef.current?.focus({ preventScroll: true });
            }
          }}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* Remote Linux / local system metrics status bar (MobaXterm style) */}
      <RemoteStatusBar
        session={session}
        onUpdateSessionStatus={onUpdateSessionStatus}
        onHostnameDetected={(hn) => setRemoteHostname((prev) => prev || hn)}
        onSessionDisconnected={(reason) => notifySessionTimeoutInTerminal(reason)}
        onManualReconnect={handleManualReconnect}
        reconnectTrigger={reconnectTrigger}
        runtimeUser={runtimeUser}
        runtimePassword={runtimePassword}
      />

      {/* Slim bottom status bar (28px) */}
      <div
        className="h-7 border-t px-3 flex items-center justify-between text-xs select-none flex-shrink-0 whitespace-nowrap overflow-x-auto overflow-y-hidden custom-scrollbar"
        style={{
          backgroundColor: theme.ui.topbarBg,
          borderColor: theme.ui.borderColor,
          color: theme.ui.textColor,
        }}
      >
        <div className="flex items-center gap-3 whitespace-nowrap flex-shrink-0">
          <span className="text-[11px] text-slate-500 whitespace-nowrap flex-shrink-0">
            {lang === 'zh-CN' ? (
              <>
                {t('status_press_key')} <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">Tab</kbd> {t('status_tab_tip')} · <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">Shift+Enter</kbd> {t('status_shift_enter_tip')} · <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">Enter</kbd> {t('status_enter_tip')} · <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">↑/↓</kbd> {t('status_history_tip')}
              </>
            ) : (
              <>
                <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">Tab</kbd> Complete · <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">Shift+Enter</kbd> Newline · <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">Enter</kbd> Run · <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">↑/↓</kbd> History
              </>
            )}
          </span>
          <button
            type="button"
            onClick={handleClearHistory}
            className="flex items-center gap-1 text-slate-500 hover:text-slate-300 transition-colors cursor-pointer text-[11px] whitespace-nowrap flex-shrink-0"
            title={t('clear_screen_tip')}
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>{t('clear_screen')}</span>
          </button>
        </div>

        <div className="flex items-center gap-2.5 whitespace-nowrap flex-shrink-0">
          {/* Approval mode switcher pills */}
          {isAgentActive && (
            <div
              className={`flex items-center rounded border p-0.5 text-[11px] whitespace-nowrap flex-shrink-0 leading-none ${
                theme.isLight ? 'bg-slate-100 border-slate-300' : 'bg-slate-900/90 border-slate-800/80'
              }`}
            >
              <span className={`px-1.5 text-[10px] whitespace-nowrap flex-shrink-0 ${theme.isLight ? 'text-slate-600' : 'text-slate-500'}`}>
                {t('approval_label')}:
              </span>
              <button
                type="button"
                onClick={() => handleSetApprovalMode('manual')}
                className={`px-1.5 py-0.5 rounded transition-all cursor-pointer whitespace-nowrap flex-shrink-0 text-[10px] ${
                  approvalMode === 'manual'
                    ? theme.isLight
                      ? 'bg-white text-slate-800 font-semibold shadow-xs border border-slate-300'
                      : 'bg-slate-700 text-slate-100 font-medium shadow-xs'
                    : theme.isLight
                    ? 'text-slate-600 hover:text-slate-900'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title={t('mode_manual_title')}
              >
                {t('approval_manual_short')}
              </button>
              <button
                type="button"
                onClick={() => handleSetApprovalMode('safe')}
                className={`flex items-center gap-1 px-1.5 py-0.5 rounded transition-all cursor-pointer whitespace-nowrap flex-shrink-0 text-[10px] ${
                  approvalMode === 'safe'
                    ? 'bg-blue-600 text-white font-medium shadow-xs'
                    : theme.isLight
                    ? 'text-slate-600 hover:text-blue-600'
                    : 'text-slate-400 hover:text-blue-300'
                }`}
                title={t('mode_safe_title')}
              >
                <ShieldCheck className="w-2.5 h-2.5 text-blue-300" />
                <span>{t('approval_safe_short')}</span>
              </button>
              <button
                type="button"
                onClick={() => handleSetApprovalMode('full')}
                className={`flex items-center gap-1 px-1.5 py-0.5 rounded transition-all cursor-pointer whitespace-nowrap flex-shrink-0 text-[10px] ${
                  approvalMode === 'full'
                    ? 'bg-emerald-600 text-white font-medium shadow-xs'
                    : theme.isLight
                    ? 'text-slate-600 hover:text-emerald-600'
                    : 'text-slate-400 hover:text-emerald-300'
                }`}
                title={t('mode_full_title')}
              >
                <ShieldAlert className="w-2.5 h-2.5 text-emerald-300" />
                <span>{t('approval_full_short')}</span>
              </button>
            </div>
          )}

          {isAgentActive && (
            <button
              type="button"
              onClick={() => setAutoReview(!autoReview)}
              className={`px-2 py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                autoReview
                  ? theme.isLight
                    ? 'bg-cyan-100 border-cyan-300 text-cyan-900 font-semibold'
                    : 'bg-cyan-950/60 border-cyan-700/60 text-cyan-300'
                  : theme.isLight
                  ? 'bg-slate-100 border-slate-300 text-slate-600'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }`}
              title={t('auto_review_toggle_tip')}
            >
              {t('review_label')}: {autoReview ? t('status_on') : t('status_off')}
            </button>
          )}

          <button
            type="button"
            onClick={onOpenSettings}
            className="flex items-center gap-1 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer text-[10px] whitespace-nowrap flex-shrink-0 ml-0.5"
            title={t('ai_settings_status_tip')}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                aiConfig.enabled ? 'bg-emerald-500' : 'bg-slate-500'
              }`}
            />
            <span>{aiConfig.enabled ? t('ai_status_ready') : t('ai_status_disabled')}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
