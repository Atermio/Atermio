import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { Paperclip, AlertCircle, ShieldCheck, Lock, X } from 'lucide-react';
import { Session, AiConfig, AiSuggestion, ExecutionReview, StreamBlock, CommandOutputResult, ApprovalMode, RiskLevel, RemoteSessionPayload, TotpEntrySummary } from '../types';
import { TerminalContextMenu } from './TerminalContextMenu';
import { TerminalSearchBar } from './TerminalSearchBar';
import {
  resolveEffectiveAiIntent,
  recordLearnedIntentRoute,
  INTENT_ROUTE_MEMORY_UPDATED_EVENT,
  detectSubCliKind,
} from '../utils/aiIntent';
import {
  suggestCommandFix,
  CommandFixSuggestion,
} from '../utils/commandCorrector';
import { recordSharedGhostHistory } from '../utils/ghostTemplates';
import { colorizeOutputToAnsi, colorizePromptToAnsi, colorizeBannerToAnsi, cleanPagerLine, stripTerminalEscapes, isPagerMarker } from '../utils/terminalColorizer';
import { SubshellVtEmulator } from '../utils/subshellVt';
import { isSubshellCommand, isFullscreenTuiCommand, isInteractiveCommand, rememberInteractiveCommand, splitMultilineShellCommands } from '../utils/interactiveCommands';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  UnifiedSessionInfo,
  UnifiedCommandResult,
  UnifiedShellFrameInfo,
  ReplStatementResult,
  getReplCanvasPrograms,
  setReplCanvasPreference,
  buildHostViewPrefKey,
  getHostViewPreference,
  setHostViewPreference,
  replDialectToSubCli,
  replDialectLabel,
} from '../utils/unifiedPty';
import {
  createEmptyReplSchemaCatalog,
  harvestReplCatalogFromOutput,
  recordReplHistory,
  type ReplSchemaCatalog,
} from '../utils/replSession';
import { RemoteStatusBar } from './RemoteStatusBar';
import { PinnedSnippetsBar } from './PinnedSnippetsBar';
import { isAutoLogEnabled, isAutoLogAiEnabled, appendSessionLog } from '../utils/logging';
import { PrivacyMasker, isPrivacyMaskingEnabled } from '../utils/privacyMasker';
import { extractPartialJsonString, extractPartialJsonStringArray } from '../utils/partialJsonStream';
import { setAiToolsEnabled, resolveSlashSkillFromInput } from '../utils/aiSkills';
import { getKbConfig, saveKbConfig, getSavedMcpServers, getApprovalMode, setGlobalApprovalMode } from '../utils/aiEcosystem';
import { useTheme } from '../utils/theme';
import { useTerminalBackgroundUrl } from '../utils/appearance';
import { isLightBackgroundHex } from '../utils/terminalColorSchemes';
import { useI18n, type I18nKey } from '../utils/i18n';
import { buildJumpHostAuthPayload, buildSshProxyPayload } from '../utils/sshProxy';
import { fetchVaultStatus, listTotpEntries, generateSingleTotpCode } from '../utils/vault';
import { openTerminalExternalUrl } from '../utils/xtermLinks';
import { formatAiPlanLog, formatAiReviewLog } from '../utils/aiLogFormatter';
import {
  resolveTerminalContextBudget,
  truncateBlockOutput,
  truncateTerminalContextTail,
} from '../utils/aiContextBudget';
import {
  utf8ToBase64,
  cleanSubshellVtLines,
  cleanSubshellStreamText,
  buildTargetEnvironmentDescription,
} from '../utils/streamHelpers';
import {
  confirmPromptRequiresExplicitChoice,
} from '../utils/streamChunkMerger';
import {
  appendCtrlCMarker as appendCtrlC,
  detectInlineShellRead,
  detectInteractivePromptInfo,
  isCommandNotFoundOutput as checkCommandNotFoundOutput,
  isNonErrorNonZeroExit,
} from '../utils/streamExecutionHelpers';
import { formatTerminalPrompt, type LocalGitStatus } from '../utils/streamPromptFormatter';
import { buildNativeCanvasHistorySeed } from '../utils/streamCanvasHistory';
import { AiThinkingPreview } from './AiThinkingPreview';
import { StreamCompletionPopovers } from './StreamCompletionPopovers';
import { StreamStatusFooter } from './StreamStatusFooter';
import { StreamPreInputBanners } from './StreamPromptHelperBanners';
import { StreamCommandInputBar } from './StreamCommandInputBar';
import {
  getNormalizedPromptSelectionText,
  normalizePromptCopyEvent,
} from './TerminalPromptBadge';
import { StreamCanvasOverlay } from './StreamCanvasOverlay';
import { StreamVisibleBlockList } from './StreamVisibleBlockList';
import { setDetectedLocalShellLabel } from '../utils/localShell';
import { useStreamSkillsAndAttachments } from '../hooks/useStreamSkillsAndAttachments';
import { useStreamAutoScroll } from '../hooks/useStreamAutoScroll';
import { useTerminalMetrics } from '../hooks/useTerminalMetrics';
import { useStreamAutocomplete } from '../hooks/useStreamAutocomplete';
import { useSwitchPager } from '../hooks/useSwitchPager';
import { useBlockDisplayState } from '../hooks/useBlockDisplayState';
import { useStreamBlockSearch } from '../hooks/useStreamBlockSearch';
import { useCopilotMirrorListener } from '../hooks/useCopilotMirrorListener';
import { useSessionLivelinessMonitor } from '../hooks/useSessionLivelinessMonitor';
import { useDeviceEventListeners } from '../hooks/useDeviceEventListeners';
import { useUnifiedPtyEvents } from '../hooks/useUnifiedPtyEvents';
import { useLegacyChunkStreamListener } from '../hooks/useLegacyChunkStreamListener';
import { useStreamCompletion } from '../hooks/useStreamCompletion';
import { useStreamInputKeyDown } from '../hooks/useStreamInputKeyDown';
import { getErrorMessage, ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import { subscribeNativeDropZone } from '../utils/dragDropZones';
import { extractClipboardFiles, type AttachmentLoadSummary } from '../utils/aiAttachmentLoader';

interface AgentStreamViewProps {
  session: Session;
  aiConfig: AiConfig;
  isActive?: boolean;
  isViewSelected?: boolean;
  isAgentActive?: boolean;
  onSwitchToNativeMode?: () => void;
  onToggleAgent?: () => void;
  onOpenSettings?: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onUpdateSessionCredentials?: (user?: string, pass?: string) => void;
  onSplitScreen?: (direction: 'right' | 'down' | 'left' | 'up') => void;
  isSplitMode?: boolean;
  onUnsplitPane?: () => void;
  onCloseSplit?: () => void;
  onRestoreSingle?: () => void;
  onCloseSession?: () => void;
  onCwdChange?: (cwd: string) => void;
}

export const AgentStreamView: React.FC<AgentStreamViewProps> = ({
  session,
  aiConfig,
  isActive = true,
  isViewSelected = true,
  isAgentActive = true,
  onSwitchToNativeMode,
  onToggleAgent,
  onOpenSettings,
  onUpdateSessionStatus,
  onUpdateSessionCredentials,
  onSplitScreen,
  isSplitMode,
  onUnsplitPane,
  onCloseSplit,
  onRestoreSingle,
  onCloseSession,
  onCwdChange,
}) => {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const bgImageUrl = useTerminalBackgroundUrl();
  const hasBgImage = Boolean(bgImageUrl);
  const isLightTerminalBg = isLightBackgroundHex(theme.terminal.background);
  const isEffectivelyActiveRef = useRef<boolean>(isActive && isViewSelected);
  isEffectivelyActiveRef.current = isActive && isViewSelected;
  const pendingFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleInputFocus = useCallback((delayMs: number = 30, markFocused: boolean = false) => {
    if (pendingFocusTimerRef.current !== null) {
      clearTimeout(pendingFocusTimerRef.current);
      pendingFocusTimerRef.current = null;
    }
    pendingFocusTimerRef.current = setTimeout(() => {
      pendingFocusTimerRef.current = null;
      if (!isEffectivelyActiveRef.current) return;
      const el = inputRef.current;
      if (!el || el.disabled) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        activeEl !== document.body &&
        activeEl !== el &&
        !scrollContainerRef.current?.contains(activeEl) &&
        (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)
      ) {
        return;
      }
      el.focus({ preventScroll: true });
      if (markFocused) {
        setIsInputFocused(true);
      }
    }, delayMs);
  }, []);

  useEffect(() => {
    if (!isActive || !isViewSelected) {
      if (pendingFocusTimerRef.current !== null) {
        clearTimeout(pendingFocusTimerRef.current);
        pendingFocusTimerRef.current = null;
      }
    }
    return () => {
      if (pendingFocusTimerRef.current !== null) {
        clearTimeout(pendingFocusTimerRef.current);
        pendingFocusTimerRef.current = null;
      }
    };
  }, [isActive, isViewSelected]);
  const handleReplCtrlCRef = useRef<() => boolean>(() => false);
  const handleCancelExecutionRef = useRef<(blockId: string) => Promise<void> | void>(() => {});
  const [blocks, setBlocks] = useState<StreamBlock[]>([]);
  const blocksRef = useRef<StreamBlock[]>(blocks);
  blocksRef.current = blocks;

  const [input, setInput] = useState<string>('');
  const [isAiThinking, setIsAiThinking] = useState<boolean>(false);
  const [livePlanPreview, setLivePlanPreview] = useState<{
    command: string;
    explanation: string;
  } | null>(null);
  const [liveReviewPreview, setLiveReviewPreview] = useState<{
    summary: string;
    analysis: string[];
    recommendation: string;
  } | null>(null);
  const {
    liveAgentToolSteps,
    pendingAttachments,
    setPendingAttachments,
    agentToolsEnabled,
    setAgentToolsEnabledState,
    kbEnabled,
    setKbEnabledState,
    savedSkills,
    skillsPopoverOpen,
    setSkillsPopoverOpen,
    skillsPopoverRef,
    skillsBtnRef,
    attachFileInputRef,
    addFilesAsAttachments,
    addLocalPathsAsAttachments,
  } = useStreamSkillsAndAttachments(session.id, isAiThinking);
  const [isDragOverTerminalAi, setIsDragOverTerminalAi] = useState<boolean>(false);
  const terminalHtmlDragCounterRef = useRef<number>(0);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const attachmentNoticeTimerRef = useRef<number | null>(null);

  const showAttachmentNotice = useCallback((msg: string) => {
    setAttachmentNotice(msg);
    if (attachmentNoticeTimerRef.current !== null) {
      window.clearTimeout(attachmentNoticeTimerRef.current);
    }
    attachmentNoticeTimerRef.current = window.setTimeout(() => {
      setAttachmentNotice(null);
      attachmentNoticeTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (attachmentNoticeTimerRef.current !== null) {
        window.clearTimeout(attachmentNoticeTimerRef.current);
      }
    };
  }, []);
  const [isExecuting, setIsExecuting] = useState<boolean>(false);
  const isExecutingRef = useRef<boolean>(isExecuting);
  isExecutingRef.current = isExecuting;
  const handleSubmitRef = useRef<(overrideText?: string, forceAi?: boolean) => Promise<void>>(
    async () => {}
  );
  const [showPendingBar, setShowPendingBar] = useState<boolean>(false);
  const [showAiProcess, setShowAiProcess] = useState<boolean>(() =>
    localStorage.getItem('atermio_show_ai_process') !== 'false'
  );
  const aiOperationTokenRef = useRef<number>(0);
  const aiBusyRef = useRef<boolean>(false);
  const hasPendingApprovalRef = useRef<boolean>(false);


  const [isHistoryBrowsing, setIsHistoryBrowsing] = useState<boolean>(false);
  const [isImeComposing, setIsImeComposing] = useState<boolean>(false);

  // Unified Real PTY + Shell Integration engine state (unconditional single engine for Local & Linux/macOS SSH)
  const [unifiedPtyActive, setUnifiedPtyActive] = useState<boolean>(false);
  const unifiedPtyActiveRef = useRef<boolean>(false);
  const setUnifiedActive = useCallback((val: boolean) => {
    unifiedPtyActiveRef.current = val;
    setUnifiedPtyActive(val);
  }, []);
  const [unifiedAltScreen, setUnifiedAltScreen] = useState<{
    active: boolean;
    mode?: 'alt_screen' | 'native';
    allowHookInject?: boolean;
    isFullscreenTui?: boolean;
    initialData?: string;
    openId?: number;
  }>({
    active: false,
    openId: 0,
  });
  const [isEnablingBlocks, setIsEnablingBlocks] = useState<boolean>(false);
  const unifiedAltScreenRef = useRef<boolean>(false);
  unifiedAltScreenRef.current = unifiedAltScreen.active;
  const lastCanvasEpochRef = useRef<number>(0);
  const postConnectCmdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const postConnectSeqRef = useRef<number>(0);
  const executeCommandRef = useRef<
    (command: string, goal: string, isAiTriggered?: boolean) => Promise<void>
  >(async () => {});
  const schedulePostConnectRemoteCommand = useCallback((rawCmd?: string | null) => {
    const trimmed = (rawCmd || '').trim();
    if (!trimmed || trimmed.toLowerCase() === 'none') return;
    postConnectSeqRef.current += 1;
    const seq = postConnectSeqRef.current;
    if (postConnectCmdTimerRef.current) {
      clearTimeout(postConnectCmdTimerRef.current);
    }
    postConnectCmdTimerRef.current = setTimeout(() => {
      postConnectCmdTimerRef.current = null;
      if (postConnectSeqRef.current !== seq) return;
      // Avoid injecting remoteCommand into an active bastion interactive login menu canvas
      if (unifiedAltScreenRef.current) return;
      void executeCommandRef.current(trimmed, trimmed, false);
    }, 90);
  }, []);
  // Smart REPL Blocks session (mysql / psql / sqlplus / redis-cli / python ...) layered on the running launcher
  const [replSession, setReplSession] = useState<{
    dialect: string;
    prompt: string;
    launchCommand: string;
    programKey: string;
    mode: 'blocks' | 'canvas';
    bannerVersion?: string | null;
    outerExecId: string;
    isShellFallback: boolean;
    inContinuation: boolean;
    /** Prompt currently shown by the REPL (primary prompt or continuation prompt such as `->`) */
    activePrompt: string;
    runningExecId: string | null;
  } | null>(null);
  const replSessionRef = useRef<typeof replSession>(null);
  replSessionRef.current = replSession;
  const replHistoryRef = useRef<string[]>([]);
  const replHistoryIndexRef = useRef<number>(-1);
  const replCatalogRef = useRef<ReplSchemaCatalog>(createEmptyReplSchemaCatalog());
  const probeReplSqlSilentRef = useRef<
    (statement: string) => Promise<{ ok: boolean; stdout: string; error?: string }>
  >(async () => ({ ok: false, stdout: '', error: 'Not ready' }));
  // Unverified POSIX shell prompt detected (e.g. after telnet login): offer one-click smart blocks
  const [shellOfferPrompt, setShellOfferPrompt] = useState<string | null>(null);
  // Last visible frame of the raw canvas (TUI exit summary card) and canvas-time notices for the AI Dock
  const lastCanvasFrameRef = useRef<string>('');
  const pendingAiOuterExecRef = useRef<{
    execId: string;
    command: string;
    goal: string;
    reviewedOnReplEntry: boolean;
  } | null>(null);
  const activeCopilotExecReqRef = useRef<string | null>(null);
  const triggerAiReviewRef = useRef<
    (cleanOutput: string, cmd: string, goal?: string, dialect?: string, exitCode?: number) => Promise<void>
  >(async () => {});
  // Tracks finalized Unified PTY execution IDs so a queued `requestAnimationFrame`
  // `unified-pty-stream` snapshot can NEVER overwrite a completed command's full output
  // (e.g. fast commands like `docker ps` whose final rows arrive before the next rAF tick).
  const finalizedUnifiedExecIdsRef = useRef<Set<string>>(new Set());
  const markUnifiedExecFinalized = useCallback((execId: string) => {
    if (!execId) return;
    const set = finalizedUnifiedExecIdsRef.current;
    set.add(execId);
    if (set.size > 64) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }, []);
  const [canvasNotice, setCanvasNotice] = useState<string | null>(null);
  const [unifiedPasswordHint, setUnifiedPasswordHint] = useState<boolean>(false);
  const [unifiedWaitingForInput, setUnifiedWaitingForInput] = useState<boolean>(false);
  const [manualPasswordMask, setManualPasswordMask] = useState<boolean>(false);
  const [unifiedActiveCmd, setUnifiedActiveCmd] = useState<string>('');
  const [unifiedNestingDepth, setUnifiedNestingDepth] = useState<number>(0);
  const unifiedNestingDepthRef = useRef<number>(0);
  unifiedNestingDepthRef.current = unifiedNestingDepth;
  const lastCmdOutcomeRef = useRef<{
    usedInteractiveCanvas: boolean;
    exitCode: number;
    nestingDepth: number;
  }>({ usedInteractiveCanvas: false, exitCode: 0, nestingDepth: 0 });
  const [unifiedShellStack, setUnifiedShellStack] = useState<UnifiedShellFrameInfo[]>([]);
  const [unifiedSessionChain, setUnifiedSessionChain] = useState<string>('');
  const [unifiedOsName, setUnifiedOsName] = useState<string>('');
  const [hostHistoryVersion, setHostHistoryVersion] = useState<number>(0);
  const activeHostKeyRef = useRef<string>('');
  const hostHistoriesRef = useRef<Map<string, string[]>>(new Map());
  const fetchedHostHistoryKeysRef = useRef<Set<string>>(new Set());
  // Interactive full-screen terminal session state (top, htop, watch, vim, less, etc.)
  const [activeInteractiveSession, setActiveInteractiveSession] = useState<{
    id: string;
    command: string;
    remoteSession: RemoteSessionPayload | null;
    cwd: string | null;
    promptPrefix: string;
    initialHistory?: string;
  } | null>(null);

  // Active subshell (su, sudo -i, nested ssh, etc.) running natively inside the stream view
  const [activeSubshell, setActiveSubshell] = useState<{
    id: string;
    command: string;
    prompt: string;
    parentPrompt: string;
  } | null>(null);
  const activeSubshellRef = useRef<{
    id: string;
    command: string;
    prompt: string;
    parentPrompt: string;
  } | null>(null);
  const [isSubshellPasswordPrompt, setIsSubshellPasswordPrompt] = useState<boolean>(false);
  const [subshellPasswordPromptLabel, setSubshellPasswordPromptLabel] = useState<string>('');
  const [subshellConfirmPrompt, setSubshellConfirmPrompt] = useState<string | null>(null);
  const isSubshellStartingRef = useRef<boolean>(false);
  const startupBlockIdRef = useRef<string | null>(null);
  const currentSubshellCmdRef = useRef<{
    id: string;
    cmd: string;
    accumulated: string;
    startAbsRow?: number;
    goal?: string;
    isAiTriggered?: boolean;
    startMarker?: string;
    markerSeen?: boolean;
    preMarkerBuf?: string;
    hasInteractiveRead?: boolean;
    onComplete?: () => void;
  } | null>(null);
  const subshellVtRef = useRef<SubshellVtEmulator | null>(null);
  const startupStartRowRef = useRef<number>(0);
  const subshellUnlistenersRef = useRef<(() => void)[]>([]);

  const bufferReaderRef = useRef<(() => string) | null>(null);
  const [isInteractivePasswordPrompt, setIsInteractivePasswordPrompt] = useState<boolean>(false);

  // Remote terminal login / setup stage ('idle': normal execution; 'need_user': waiting for username; 'need_password': waiting for password; 'need_totp': waiting for SSH 2FA OTP; 'need_setup_input': device setup wizard / confirm dialog; 'authenticating': authenticating)
  type LoginPromptStage = 'idle' | 'need_user' | 'need_password' | 'need_totp' | 'need_setup_input' | 'authenticating';

  interface TotpChallengeState {
    promptText: string;
    entries: TotpEntrySummary[];
    selectedId: string;
    code: string;
    remaining: number;
    period: number;
    vaultLocked: boolean;
  }

  // Dynamic runtime credentials (supports connecting without credentials initially)
  const MAX_AUTH_RETRIES = 3;
  const authRetryCountRef = useRef<number>(0);
  const authAbortedRef = useRef<boolean>(false);
  // Explicitly saved password in session configuration (kept in sync if session is edited)
  const isPasswordConfiguredRef = useRef<boolean>(Boolean(session.password));
  isPasswordConfiguredRef.current = Boolean(session.password);
  const [runtimeUser, setRuntimeUser] = useState<string>(() => (session.user || '').trim());
  const runtimeUserRef = useRef<string>((session.user || '').trim());
  runtimeUserRef.current = runtimeUser;
  const [runtimePassword, setRuntimePassword] = useState<string>(() => session.password || '');
  const [loginPromptStage, setLoginPromptStage] = useState<LoginPromptStage>('idle');
  const [setupPromptLabel, setSetupPromptLabel] = useState<string>('');
  const [totpChallenge, setTotpChallenge] = useState<TotpChallengeState | null>(null);
  const pendingTotpCredsRef = useRef<{ user: string; pass: string; isReconnect: boolean } | null>(null);

  // Command cancellation and connection lock flags
  const isCancellingRef = useRef<boolean>(false);
  const hasConnectedOnceRef = useRef<boolean>(false);
  const lastConnectNonceRef = useRef<number | undefined>(session.connectNonce);
  const runningExecutionIdRef = useRef<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const {
    userScrolledUpRef,
    scrollToBottom,
    handleWheel,
    handleScroll,
    resetScrollLock,
    syncLastScrollTop,
  } = useStreamAutoScroll(scrollContainerRef, scrollContentRef);
  const {
    handleCanvasSizeMeasured,
    calculateTermCols,
    calculateTermRows,
    invalidateGlyphMetrics,
  } = useTerminalMetrics(scrollContainerRef);
  const candidatesListRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const activeGoalRef = useRef<string>('');
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number>(0);
  const draftInputRef = useRef<string>('');
  const lastTabTimeRef = useRef<number>(0);
  const lastTabCandidatesRef = useRef<string[]>([]);
  const tabCycleIndexRef = useRef<number>(-1);
  const tabReplaceRangeRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const isTabFetchingRef = useRef<boolean>(false);
  const pendingDoubleTabRef = useRef<boolean>(false);
  const [isInputFocused, setIsInputFocused] = useState<boolean>(true);
  // Deterministic one-click / Alt+Enter intent route override ('auto' | 'force_cli' | 'force_ai')
  const [intentRouteOverride, setIntentRouteOverride] = useState<'auto' | 'force_cli' | 'force_ai'>('auto');
  const [interactivePromptLabel, setInteractivePromptLabel] = useState<string>('');

  const isCommandNotFoundOutput = (out?: string, switchMode?: boolean): boolean =>
    checkCommandNotFoundOutput(out, switchMode !== undefined ? switchMode : isSwitch);

  // Current working directory and remote hostname state
  const [currentCwd, setCurrentCwd] = useState<string>('~');
  const currentCwdRef = useRef<string>('~');
  currentCwdRef.current = currentCwd;
  const [localGitStatus, setLocalGitStatus] = useState<LocalGitStatus | null>(null);
  const gitQuerySeqRef = useRef<number>(0);
  const batchAbortRef = useRef<boolean>(false);
  const rootCwdRef = useRef<string>('~');
  const onCwdChangeRef = useRef(onCwdChange);
  onCwdChangeRef.current = onCwdChange;
  const syncRootCwdToSftp = useCallback((cwd: string | undefined, depth: number) => {
    if (depth === 0 && cwd && cwd !== '~' && cwd !== rootCwdRef.current) {
      rootCwdRef.current = cwd;
      onCwdChangeRef.current?.(cwd);
    }
  }, []);
  const [remoteHostname, setRemoteHostname] = useState<string>('');
  const remoteHostnameRef = useRef<string>('');
  remoteHostnameRef.current = remoteHostname;
  const [unifiedPrompt, setUnifiedPrompt] = useState<string>('');
  const unifiedPromptRef = useRef<string>('');
  unifiedPromptRef.current = unifiedPrompt;
  const [isRemoteSwitch, setIsRemoteSwitch] = useState<boolean>(false);
  const [sessionUsed2fa, setSessionUsed2fa] = useState<boolean>(Boolean(session.totpEntryId));
  useEffect(() => {
    setSessionUsed2fa(Boolean(session.totpEntryId));
  }, [session.id, session.totpEntryId]);
  const [disconnectReason, setDisconnectReason] = useState<string | null>(null);
  const [isReconnecting, setIsReconnecting] = useState<boolean>(false);
  const [reconnectTrigger, setReconnectTrigger] = useState<number>(0);
  const hasAppendedTimeoutNoticeRef = useRef<boolean>(false);
  const isProbingHelpRef = useRef<boolean>(false);
  const hasSshBgJobsRef = useRef<boolean>(false);
  const [hasSshBgJobs, setHasSshBgJobs] = useState<boolean>(false);

  // Network Switch / appliance session indicator (Telnet, Serial, or SSH switch appliance)
  const isSwitch = Boolean(
    session.type === 'telnet' ||
    session.type === 'serial' ||
    isRemoteSwitch ||
    (remoteHostname && !remoteHostname.includes('@') && (remoteHostname.trim().startsWith('<') || remoteHostname.trim().startsWith('[') || remoteHostname.trim().endsWith('#') || remoteHostname.trim().endsWith('>')))
  );
  const isSwitchRef = useRef<boolean>(isSwitch);
  isSwitchRef.current = isSwitch;

  // Query backend whether the persistent SSH session is connected to a network switch
  useEffect(() => {
    if (session.type === 'ssh' && session.connectionStatus === 'connected') {
      invoke<boolean>('check_ssh_session_is_switch', { sessionId: session.id })
        .then((sw) => {
          if (sw) setIsRemoteSwitch(true);
        })
        .catch(ignoreNonFatal('AgentStreamView'));
    }
  }, [session.id, session.type, session.connectionStatus, session.connectNonce]);

  // Proactively reap completed SSH background jobs (`&`) so `[1]+ Done` / `[1]+ Exit N` prints
  // immediately when a process exits instead of waiting for the next command. Automatically stops
  // once all tracked background jobs have finished (0 overhead when idle).
  useEffect(() => {
    if (
      session.type !== 'ssh' ||
      isSwitch ||
      !hasSshBgJobs ||
      isExecuting ||
      session.connectionStatus !== 'connected'
    ) {
      return;
    }
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (cancelled || inFlight) return;
      inFlight = true;
      invoke<{ output: string; has_remaining: boolean }>('reap_ssh_background_jobs', {
        sessionId: session.id,
      })
        .then((res) => {
          if (cancelled) return;
          const rem = Boolean(res?.has_remaining);
          hasSshBgJobsRef.current = rem;
          if (!rem) {
            setHasSshBgJobs(false);
          }
          const txt = (res?.output || '').trimEnd();
          if (txt) {
            setBlocks((prev) => [
              ...prev,
              {
                id: `bg-reap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: txt,
                  status: /\]\+\s+Exit\s+[1-9]/.test(txt) ? 'error' : 'info',
                },
              },
            ]);
            scrollToBottom(true);
          }
        })
        .catch(ignoreNonFatal('AgentStreamView'))
        .finally(() => {
          inFlight = false;
        });
    }, 1000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [session.id, session.type, session.connectionStatus, isSwitch, hasSshBgJobs, isExecuting, scrollToBottom]);

  // Scroll to bottom and focus input on tab activation
  useEffect(() => {
    if (isActive && isViewSelected) {
      scrollToBottom(true);
      scheduleInputFocus(50, true);
    }
  }, [isActive, isViewSelected, scrollToBottom, scheduleInputFocus]);

  const connectBootstrapRef = useRef<{
    session: Session;
    lang: string;
    t: typeof t;
    onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
    scrollToBottom: (force?: boolean) => void;
    connectWithCredentials: (user: string, pass: string) => void;
    handleConnectSerialSession: (user: string, pass: string) => void;
    handleConnectTelnetSession: (user: string, pass: string) => void;
  }>({
    session,
    lang,
    t,
    onUpdateSessionStatus,
    scrollToBottom,
    connectWithCredentials: () => {},
    handleConnectSerialSession: () => {},
    handleConnectTelnetSession: () => {},
  });
  connectBootstrapRef.current.session = session;
  connectBootstrapRef.current.lang = lang;
  connectBootstrapRef.current.t = t;
  connectBootstrapRef.current.onUpdateSessionStatus = onUpdateSessionStatus;
  connectBootstrapRef.current.scrollToBottom = scrollToBottom;

  useEffect(() => {
    const {
      session: curSess,
      lang: curLang,
      t: translate,
      onUpdateSessionStatus: updateStatus,
      scrollToBottom: scrollFn,
    } = connectBootstrapRef.current;
    const hostHistories = hostHistoriesRef.current;
    const fetchedHostHistoryKeys = fetchedHostHistoryKeysRef.current;
    if (lastConnectNonceRef.current !== session.connectNonce) {
      lastConnectNonceRef.current = session.connectNonce;
      hasConnectedOnceRef.current = false;
    }
    setCurrentCwd('~');
    setRemoteHostname('');
    unifiedPromptRef.current = '';
    setUnifiedPrompt('');
    setIsRemoteSwitch(false);
    setDisconnectReason(null);
    setIsReconnecting(false);
    setSetupPromptLabel('');
    setTotpChallenge(null);
    pendingTotpCredsRef.current = null;
    authRetryCountRef.current = 0;
    authAbortedRef.current = false;
    hasAppendedTimeoutNoticeRef.current = false;
    isCancellingRef.current = false;

    const initialUser = (curSess.user || '').trim();
    const initialPass = curSess.password || '';
    setRuntimeUser(initialUser);
    setRuntimePassword(initialPass);

    if (curSess.type === 'ssh' || curSess.type === 'telnet') {
      const host = (curSess.host || '').trim();
      const port = curSess.port || (curSess.type === 'telnet' ? 23 : 22);

      if (!host) {
        setLoginPromptStage('idle');
        updateStatus?.('error');
        setDisconnectReason('No remote host specified');
        setBlocks((prev) => [
          ...prev,
          {
            id: `err-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: translate('no_remote_host_specified'),
              status: 'error',
            },
          },
        ]);
        return;
      }

      updateStatus?.('connecting');
      setLoginPromptStage('idle');

      let cancelled = false;
      const probeNonce = session.connectNonce;

      // Fast path for pre-configured SSH sessions: connect directly without a throwaway
      // pre-flight TCP probe (eliminates an extra TCP round-trip AND avoids triggering
      // OpenSSH 9.8+/9.9 `PerSourcePenalties` `noauth` strikes on the target sshd!).
      const sshHasReadyCredentials =
        curSess.type === 'ssh' &&
        Boolean(initialUser) &&
        (curSess.authType === 'key' || Boolean(initialPass));
      if (sshHasReadyCredentials) {
        if (!hasConnectedOnceRef.current) {
          hasConnectedOnceRef.current = true;
          connectBootstrapRef.current.connectWithCredentials(initialUser, initialPass);
        }
      } else {
        invoke<boolean>('check_host_port_reachable', {
          host,
          port,
          timeoutMs: 3000,
          jumpHost: curSess.jumpHost || null,
          proxyType: curSess.proxyType && curSess.proxyType !== 'none' ? curSess.proxyType : null,
          proxyHost: curSess.proxyHost?.trim() || null,
          proxyPort: curSess.proxyPort || null,
          proxyCommand: curSess.proxyCommand?.trim() || null,
          language: curLang,
        })
          .then((reachable) => {
            if (cancelled || lastConnectNonceRef.current !== probeNonce) return;
            if (!reachable) {
              throw new Error(`Host '${host}:${port}' is unreachable.`);
            }

            // Telnet appliances provide interactive login prompts over the channel
            if (curSess.type === 'telnet') {
              if (!hasConnectedOnceRef.current) {
                hasConnectedOnceRef.current = true;
                connectBootstrapRef.current.handleConnectTelnetSession(initialUser || '', initialPass || '');
              }
              return;
            }

            // Reachability confirmed! Now check whether username or password is required
            if (!initialUser) {
              setLoginPromptStage('need_user');
              return;
            }

            const needsPass = curSess.authType !== 'key' && !initialPass;
            if (needsPass) {
              setLoginPromptStage('need_password');
              return;
            }

            // Auto-connect configured sessions on open
            if (!hasConnectedOnceRef.current) {
              hasConnectedOnceRef.current = true;
              connectBootstrapRef.current.connectWithCredentials(initialUser, initialPass);
            }
          })
          .catch((err) => {
            if (cancelled || lastConnectNonceRef.current !== probeNonce) return;
            const errMsg = typeof err === 'string' ? err : err?.message || String(err);
            setLoginPromptStage('idle');
            setDisconnectReason(errMsg);
            connectBootstrapRef.current.onUpdateSessionStatus?.('error');
            setBlocks((prev) => [
              ...prev,
              {
                id: `probe-fail-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: `${curSess.type}: ${errMsg}`,
                  status: 'error',
                },
              },
            ]);
            scrollFn(true);
          });
      }

      return () => {
        cancelled = true;
        if (curSess.type === 'telnet') {
          invoke('close_telnet_session', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
        } else if (curSess.type === 'ssh') {
          invoke('unified_pty_close', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
          setUnifiedActive(false);
          setUnifiedAltScreen({ active: false });
        }
      };
    }

    if (curSess.type === 'serial') {
      if (!hasConnectedOnceRef.current) {
        hasConnectedOnceRef.current = true;
        connectBootstrapRef.current.handleConnectSerialSession(initialUser || '', initialPass || '');
      }
      return () => {
        invoke('close_telnet_session', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
      };
    }

    setLoginPromptStage('idle');
    loadNativeCommandHistory(null);

    // Immediately hydrate real local shell CWD, username, and hostname so the initial prompt
    // displays the actual working directory from frame 1 instead of a stale `~` placeholder.
    let localCancelled = false;
    invoke<{ cwd: string; user: string; hostname: string; home: string; shell_name?: string }>('get_local_shell_context')
      .then((ctx) => {
        if (localCancelled || !ctx) return;
        if (ctx.shell_name) {
          setDetectedLocalShellLabel(ctx.shell_name);
        }
        if (ctx.cwd) {
          currentCwdRef.current = ctx.cwd;
          setCurrentCwd(ctx.cwd);
        }
        if (ctx.user) {
          setRuntimeUser((prev) => prev || ctx.user);
        }
        if (ctx.hostname) {
          setRemoteHostname((prev) => prev || ctx.hostname);
        }
      })
      .catch(ignoreNonFatal('AgentStreamView'));

    return () => {
      localCancelled = true;
      postConnectSeqRef.current += 1;
      if (postConnectCmdTimerRef.current) {
        clearTimeout(postConnectCmdTimerRef.current);
        postConnectCmdTimerRef.current = null;
      }
      invoke('unified_pty_close', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
      setUnifiedActive(false);
      setUnifiedAltScreen({ active: false });
      setUnifiedNestingDepth(0);
      setUnifiedShellStack([]);
      setUnifiedSessionChain('');
      setUnifiedOsName('');
      activeHostKeyRef.current = '';
      hostHistories.clear();
      fetchedHostHistoryKeys.clear();
    };
  }, [session.id, session.connectNonce, setUnifiedActive]);

  // Switch frontend command history cleanly per nested host frame (`host_key` = `user@hostname`)
  const switchActiveHostHistory = useCallback(
    (nextHostKey: string, depth: number) => {
      const normalizedKey = (nextHostKey || '').trim();
      if (!normalizedKey) return;

      const prevKey = activeHostKeyRef.current;
      if (!prevKey) {
        // Bind initial root session history to root host_key
        activeHostKeyRef.current = normalizedKey;
        hostHistoriesRef.current.set(normalizedKey, historyRef.current);
        fetchedHostHistoryKeysRef.current.add(normalizedKey);
        return;
      }
      if (prevKey === normalizedKey) return;

      // Snapshot departing host's history and load target host's independent history
      hostHistoriesRef.current.set(prevKey, historyRef.current);
      let targetHist = hostHistoriesRef.current.get(normalizedKey);
      if (!targetHist) {
        targetHist = [];
        hostHistoriesRef.current.set(normalizedKey, targetHist);
      }
      historyRef.current = targetHist;
      historyIndexRef.current = targetHist.length;
      activeHostKeyRef.current = normalizedKey;
      setHostHistoryVersion((v) => v + 1);

      // Silently hydrate the nested host's own native ~/.bash_history / ~/.zsh_history once over the SAME PTY
      if (depth > 0 && !fetchedHostHistoryKeysRef.current.has(normalizedKey)) {
        fetchedHostHistoryKeysRef.current.add(normalizedKey);
        invoke<string[]>('unified_pty_read_host_history', { sessionId: session.id })
          .then((remoteHist) => {
            if (!Array.isArray(remoteHist) || remoteHist.length === 0) return;
            const existing = hostHistoriesRef.current.get(normalizedKey) || [];
            const seen = new Set<string>();
            const merged: string[] = [];
            for (const cmd of [...remoteHist, ...existing]) {
              const t = cmd.trim();
              if (t && !seen.has(t)) {
                seen.add(t);
                merged.push(t);
              }
            }
            hostHistoriesRef.current.set(normalizedKey, merged);
            if (activeHostKeyRef.current === normalizedKey) {
              historyRef.current = merged;
              historyIndexRef.current = merged.length;
              setHostHistoryVersion((v) => v + 1);
            }
          })
          .catch(ignoreNonFatal('AgentStreamView'));
      }
    },
    [session.id]
  );

  const localUnifiedOpenPromiseRef = useRef<Promise<boolean> | null>(null);
  const localUnifiedOpenFailedUntilRef = useRef<number>(0);

  const ensureLocalUnifiedPtyOpen = useCallback(
    (force = false): Promise<boolean> => {
      if (session.type !== 'local') return Promise.resolve(false);
      if (unifiedPtyActiveRef.current) return Promise.resolve(true);
      if (localUnifiedOpenPromiseRef.current) {
        return localUnifiedOpenPromiseRef.current;
      }
      if (!force && Date.now() < localUnifiedOpenFailedUntilRef.current) {
        return Promise.resolve(false);
      }

      const promise = invoke<UnifiedSessionInfo>('unified_pty_open_local', {
        sessionId: session.id,
        cwd: currentCwdRef.current && currentCwdRef.current !== '~' ? currentCwdRef.current : null,
        cols: calculateTermCols(),
        rows: calculateTermRows(),
      })
        .then((info) => {
          localUnifiedOpenFailedUntilRef.current = 0;
          setUnifiedActive(true);
          if (info.cwd) {
            currentCwdRef.current = info.cwd;
            setCurrentCwd(info.cwd);
          }
          if (info.hostname) {
            setRemoteHostname((prev) => prev || info.hostname);
          }
          if (info.user) {
            setRuntimeUser((prev) => prev || info.user);
          }
          if (info.os_name) {
            setUnifiedOsName(info.os_name);
            window.dispatchEvent(
              new CustomEvent('atermio-session-os-detected', {
                detail: { sessionId: session.id, savedId: session.savedId, osName: info.os_name },
              })
            );
          }
          if (typeof info.prompt === 'string') {
            const nextP = info.prompt.trim();
            unifiedPromptRef.current = nextP;
            setUnifiedPrompt(nextP);
          }
          return true;
        })
        .catch((err) => {
          console.error('Unified local PTY initialization failed:', err);
          // Back off 30s so fallback commands never pay an 8s retry stall on every invocation
          localUnifiedOpenFailedUntilRef.current = Date.now() + 30_000;
          setUnifiedActive(false);
          return false;
        })
        .finally(() => {
          if (localUnifiedOpenPromiseRef.current === promise) {
            localUnifiedOpenPromiseRef.current = null;
          }
        });

      localUnifiedOpenPromiseRef.current = promise;
      return promise;
    },
    [session.id, session.savedId, session.type, setUnifiedActive, calculateTermCols, calculateTermRows]
  );

  // Open persistent Unified Real PTY unconditionally for local PowerShell / Bash / Zsh sessions
  useEffect(() => {
    if (session.type !== 'local') return;
    let cancelled = false;
    localUnifiedOpenFailedUntilRef.current = 0;
    ensureLocalUnifiedPtyOpen(true).then((ok) => {
      if (cancelled && ok) {
        invoke('unified_pty_close', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [session.id, session.type, session.connectNonce, ensureLocalUnifiedPtyOpen]);

  const unifiedEventsRef = useRef<{
    sessionType: Session['type'];
    sessionName?: string;
    sessionHost?: string;
    t: typeof t;
    onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
    scrollToBottom: (force?: boolean) => void;
    getFormattedPrompt: (cwdOverride?: string, hostOverride?: string) => string;
  }>({
    sessionType: session.type,
    sessionName: session.name,
    sessionHost: session.host,
    t,
    onUpdateSessionStatus,
    scrollToBottom,
    getFormattedPrompt: () => '$ ',
  });
  unifiedEventsRef.current.sessionType = session.type;
  unifiedEventsRef.current.sessionName = session.name;
  unifiedEventsRef.current.sessionHost = session.host;
  unifiedEventsRef.current.t = t;
  unifiedEventsRef.current.onUpdateSessionStatus = onUpdateSessionStatus;
  unifiedEventsRef.current.scrollToBottom = scrollToBottom;

  // Subscribe to Unified Real PTY streaming output, state machine updates, Alt-Screen/NativeCanvas, and unexpected exit
  useUnifiedPtyEvents({
    sessionId: session.id,
    unifiedEventsRef,
    finalizedUnifiedExecIdsRef,
    currentCwdRef,
    rootCwdRef,
    unifiedPromptRef,
    lastCanvasEpochRef,
    unifiedAltScreenRef,
    isEffectivelyActiveRef,
    inputRef,
    replSessionRef,
    replHistoryRef,
    replHistoryIndexRef,
    pendingAiOuterExecRef,
    activeCopilotExecReqRef,
    runningExecutionIdRef,
    triggerAiReviewRef,
    setBlocks,
    setUnifiedActive,
    setUnifiedPasswordHint,
    setUnifiedWaitingForInput,
    setManualPasswordMask,
    setUnifiedShellStack,
    setUnifiedNestingDepth,
    setUnifiedSessionChain,
    setUnifiedOsName,
    setCurrentCwd,
    setRemoteHostname,
    setRuntimeUser,
    setUnifiedPrompt,
    setUnifiedAltScreen,
    setIsInputFocused,
    setIsEnablingBlocks,
    setReplSession,
    setShellOfferPrompt,
    setDisconnectReason,
    syncRootCwdToSftp,
    switchActiveHostHistory,
    markUnifiedExecFinalized,
  });

  // Keep Unified Real PTY columns synchronized with viewport width when in block stream mode
  useEffect(() => {
    if (!unifiedPtyActive || unifiedAltScreen.active) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const syncSize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (el.clientWidth < 80 || el.clientHeight < 60) return;
        const cols = calculateTermCols();
        const rows = calculateTermRows();
        invoke('unified_pty_resize', { sessionId: session.id, cols, rows }).catch(ignoreNonFatal('AgentStreamView'));
      }, 100);
    };
    const obs = new ResizeObserver(syncSize);
    obs.observe(el);
    return () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      obs.disconnect();
    };
  }, [session.id, unifiedPtyActive, unifiedAltScreen.active, calculateTermCols, calculateTermRows]);

  // Global keyboard listener：
  // 1. Ctrl+C: Cancel running streaming command immediately
  // 2. Ctrl+E / Shift+End: Extend text selection to end of buffer
  useEffect(() => {
    const onGlobalKeyDown = (ev: KeyboardEvent) => {
      // Strictly ignore keystrokes when this tab/pane is hidden behind another tab or Native view
      if (!isEffectivelyActiveRef.current) return;
      const isCtrlC =
        (ev.ctrlKey || ev.metaKey) &&
        !ev.altKey &&
        (ev.key === 'c' || ev.key === 'C' || ev.code === 'KeyC');
      if (isCtrlC) {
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
        // Smart REPL: Ctrl+C targets the running statement only (handled before the launcher SIGINT path)
        if (!sel && !unifiedAltScreenRef.current && replSessionRef.current) {
          ev.preventDefault();
          handleReplCtrlCRef.current();
          return;
        }
        // Pass Ctrl+C as SIGINT when no text is selected (skip when inside same-PTY Alt-Screen xterm, which forwards Ctrl+C natively)
        if (
          !sel &&
          !unifiedAltScreenRef.current &&
          (runningExecutionIdRef.current || currentSubshellCmdRef.current) &&
          !isCancellingRef.current
        ) {
          ev.preventDefault();
          handleCancelExecutionRef.current(
            runningExecutionIdRef.current || activeSubshellRef.current?.id || ''
          );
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

  // Listen for streaming command output (command-output-chunk), using microtask + rAF frame buffer debouncing
  useLegacyChunkStreamListener({
    isSwitchRef,
    setBlocks,
    setIsRemoteSwitch,
  });

  // Format standard terminal prompt (e.g. [root@v8-nginx ~]# or login prompt)
  const getFormattedPrompt = (cwdOverride?: string, hostOverride?: string): string => {
    const replNow = replSessionRef.current;
    return formatTerminalPrompt({
      session,
      replMode: replNow?.mode ?? null,
      replActivePrompt: replNow?.activePrompt ?? null,
      replPrompt: replNow?.prompt ?? null,
      activeSubshellPrompt: activeSubshellRef.current?.prompt ?? null,
      isInteractivePasswordPrompt,
      loginPromptStage,
      setupPromptLabel,
      isSwitch,
      runtimeUser: runtimeUserRef.current || runtimeUser,
      remoteHostname: remoteHostnameRef.current || remoteHostname,
      currentCwd,
      unifiedPrompt: unifiedPromptRef.current || unifiedPrompt,
      unifiedNestingDepth: Math.max(unifiedNestingDepthRef.current, unifiedNestingDepth),
      cwdOverride,
      hostOverride,
    });
  };
  unifiedEventsRef.current.getFormattedPrompt = getFormattedPrompt;

  const [isAiReviewing, setIsAiReviewing] = useState<boolean>(false);
  const [autoReview, setAutoReview] = useState<boolean>(aiConfig.autoReviewResult ?? true);
  const [agentStep, setAgentStep] = useState<number>(1);

  // Mutually exclusive approval modes ('manual' | 'safe' | 'full') synchronized with AI Copilot
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(() => getApprovalMode());
  const isActiveViewRef = useRef<boolean>(isActive);
  isActiveViewRef.current = isActive;
  const copilotBlockMapRef = useRef<Map<string, { executionReqId: string; command: string; goal: string }>>(new Map());

  useEffect(() => {
    const onGlobalModeChange = (e: Event) => {
      const nextMode = (e as CustomEvent<{ mode?: ApprovalMode }>).detail?.mode;
      if (nextMode === 'manual' || nextMode === 'safe' || nextMode === 'full') {
        setApprovalMode(nextMode);
      }
    };
    window.addEventListener('atermio_approval_mode_changed', onGlobalModeChange);
    return () => window.removeEventListener('atermio_approval_mode_changed', onGlobalModeChange);
  }, []);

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
      localStorage.setItem('atermio_show_ai_process', String(next));
      return next;
    });
  };

  const isBusy = isExecuting || isAiThinking || isAiReviewing;

  // Real-time detection of switch / command interactive confirmation or credential prompt.
  // In Unified PTY mode (non-switch), rely on the Rust PTY engine's idle-cursor / password signals
  // (plus explicit POSIX `read` builtins) so actively streaming commands (`apt`, `docker`, `curl`)
  // never false-trigger interactive input mode mid-stream.
  const interactivePromptInfo = useMemo(() => {
    if (!isExecuting || activeSubshell) return null;
    const runningBlock = blocks.slice().reverse().find((b) => b.type === 'command_output' && b.data.status === 'running');
    if (!runningBlock || runningBlock.type !== 'command_output') return null;
    const cmd = runningBlock.data.command || '';
    if (
      unifiedPtyActive &&
      !isSwitch &&
      !unifiedWaitingForInput &&
      !unifiedPasswordHint &&
      !runningBlock.data.awaitingInlinePrompt &&
      !detectInlineShellRead(cmd).isRead
    ) {
      return null;
    }
    return detectInteractivePromptInfo({
      rawOut: runningBlock.data.output || '',
      command: cmd,
      awaitingInlinePrompt: runningBlock.data.awaitingInlinePrompt,
      sessionType: session.type,
      isSwitch,
    });
  }, [
    isExecuting,
    activeSubshell,
    blocks,
    session.type,
    isSwitch,
    unifiedPtyActive,
    unifiedWaitingForInput,
    unifiedPasswordHint,
  ]);

  const isInteractivePromptWaiting = Boolean(interactivePromptInfo);

  // Auto-focus input box whenever remote device requires interactive response (only on active tab)
  useEffect(() => {
    if (interactivePromptInfo && isActive && isViewSelected) {
      scrollToBottom(true);
      scheduleInputFocus(15, true);
    }
  }, [interactivePromptInfo, isActive, isViewSelected, scrollToBottom, scheduleInputFocus]);

  const {
    hasPagerTriggered,
    setHasPagerTriggered,
    isPagerPaused,
    isPagerActive,
    isAutoPagingAllRef,
    handleAutoPageAll,
    handleStopAutoPage,
    handlePagerAdvance,
    handleStopSwitchPager,
  } = useSwitchPager({
    sessionId: session.id,
    isActive,
    isViewSelected,
    isExecuting,
    isSwitch,
    isInteractivePromptWaiting,
    blocks,
    setBlocks,
    runningExecutionIdRef,
    setShowPendingBar,
  });

  const isRemoteNotConnected = session.type !== 'local' && session.connectionStatus !== 'connected';
  const isLoginPrompt = loginPromptStage !== 'idle';
  const isUnifiedStdinPassthrough =
    isExecuting &&
    unifiedPtyActive &&
    !unifiedAltScreen.active &&
    !activeInteractiveSession &&
    !activeSubshell &&
    // Smart REPL idle at its prompt: the input bar submits statements (blocks), not raw stdin
    !(replSession && replSession.mode === 'blocks' && !replSession.runningExecId);
  // Smart REPL idle at its prompt in Blocks view: statement entry, AI intent routing, history and approvals stay live
  const isReplIdle = Boolean(
    replSession && replSession.mode === 'blocks' && !replSession.runningExecId && !unifiedAltScreen.active
  );
  const isUnifiedSecretInput =
    isUnifiedStdinPassthrough &&
    (unifiedPasswordHint ||
      manualPasswordMask ||
      interactivePromptInfo?.type === 'password' ||
      detectInlineShellRead(unifiedActiveCmd).isSecret ||
      /\bRead-Host\b.*-AsSecureString\b/i.test(unifiedActiveCmd));
  const isInputDisabled =
    (activeInteractiveSession || unifiedAltScreen.active
      ? true
      : isBusy &&
        !isReplIdle &&
        !isSubshellPasswordPrompt &&
        !isInteractivePromptWaiting &&
        !isUnifiedStdinPassthrough &&
        !isPagerActive) ||
    loginPromptStage === 'authenticating' ||
    (isRemoteNotConnected && !isLoginPrompt);
  const isInputDisabledRef = useRef<boolean>(false);
  isInputDisabledRef.current = isInputDisabled;

  // Push the user's explicit REPL view preferences (raw canvas programs) to the backend once
  useEffect(() => {
    invoke('unified_pty_set_repl_prefs', { canvasPrograms: getReplCanvasPrograms() }).catch(ignoreNonFatal('AgentStreamView'));
  }, []);

  const hostViewPrefKey = useMemo(
    () =>
      buildHostViewPrefKey({
        type: session.type,
        user: runtimeUser || session.user,
        host: session.host,
        port: session.port,
        id: session.id,
      }),
    [session.type, runtimeUser, session.user, session.host, session.port, session.id]
  );

  // User-initiated POSIX hook injection from Raw Terminal (e.g. after interactive login menu selection)
  const handleEnableBlockStreamFromCanvas = useCallback(async () => {
    if (isEnablingBlocks) return;
    setIsEnablingBlocks(true);
    setCanvasNotice(null);
    try {
      await invoke('unified_pty_inject_hook', { sessionId: session.id });
      setHostViewPreference(hostViewPrefKey, 'blocks');
    } catch (err) {
      const msg = String(err || '');
      if (msg.includes('LOGIN_MENU_ACTIVE')) {
        setCanvasNotice(t('native_canvas_login_menu_pending'));
      }
    } finally {
      setIsEnablingBlocks(false);
    }
  }, [hostViewPrefKey, isEnablingBlocks, session.id, t]);

  // User-initiated Smart REPL view switch (the only place the per-program preference is written)
  const switchReplView = useCallback(
    (mode: 'blocks' | 'canvas') => {
      const replNow = replSessionRef.current;
      if (!replNow) return;
      const next = setReplCanvasPreference(replNow.programKey, mode === 'canvas');
      invoke('unified_pty_set_repl_prefs', { canvasPrograms: next }).catch(ignoreNonFatal('AgentStreamView'));
      invoke('unified_pty_repl_set_mode', { sessionId: session.id, mode }).catch(ignoreNonFatal('AgentStreamView'));
      if (mode === 'blocks') {
        setUnifiedAltScreen((prev) => ({ active: false, openId: prev.openId || 0 }));
        scheduleInputFocus(30, true);
      }
    },
    [session.id, scheduleInputFocus]
  );


  const [activeTabCandidates, setActiveTabCandidates] = useState<string[]>([]);
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState<number>(-1);
  const [intentMemoryRevision, setIntentMemoryRevision] = useState<number>(0);

  useEffect(() => {
    const bump = () => setIntentMemoryRevision((v) => v + 1);
    window.addEventListener(INTENT_ROUTE_MEMORY_UPDATED_EVENT, bump);
    window.addEventListener('storage', bump);
    return () => {
      window.removeEventListener(INTENT_ROUTE_MEMORY_UPDATED_EVENT, bump);
      window.removeEventListener('storage', bump);
    };
  }, []);

  // Shared live intent route + conflict-free Ghost-Text autocomplete + pre-execution typo hint
  const liveWillUseAi = useMemo(() => {
    void intentMemoryRevision;
    const trimmedLive = input.trim();
    if (!isAgentActive || !trimmedLive) return false;
    const activeSubCliLive = replSession
      ? replDialectToSubCli(replSession.dialect)
      : detectSubCliKind(
          activeSubshellRef.current?.command || '',
          activeSubshellRef.current?.prompt || ''
        );
    const { skill: liveSkill } = resolveSlashSkillFromInput(trimmedLive, savedSkills);
    const explicitAiLive =
      /^[@\/]ai(?:\s|$)/i.test(trimmedLive) ||
      /^\?\s+/i.test(trimmedLive) ||
      Boolean(liveSkill) ||
      pendingAttachments.length > 0;
    if (explicitAiLive) return true;
    if (intentRouteOverride === 'force_ai') return true;
    if (intentRouteOverride === 'force_cli') return false;
    return resolveEffectiveAiIntent(trimmedLive, session.type, isSwitch, activeSubCliLive);
  }, [
    input,
    isAgentActive,
    savedSkills,
    pendingAttachments.length,
    intentRouteOverride,
    session.type,
    isSwitch,
    replSession,
    intentMemoryRevision,
  ]);

  const activeSubCliKind = useMemo(
    () =>
      activeSubshell
        ? detectSubCliKind(activeSubshell.command || '', activeSubshell.prompt || '')
        : null,
    [activeSubshell]
  );

  // Context Menu state
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    hasSelection: boolean;
    linkUrl?: string;
  } | null>(null);

  const {
    setSlashPaletteDismissed,
    slashMenuIdx,
    setSlashMenuIdx,
    slashPopoverPos,
    slashMenuItems,
    applySlashPaletteItem,
    ghostListAutoShow,
    toggleGhostListAutoShow,
    ghostListDismissed,
    setGhostListDismissed,
    setGhostListManualOpen,
    ghostListIdx,
    setGhostListIdx,
    ghostPopoverPos,
    ghostListContainerRef,
    ghostCandidates,
    ghostSuggestion,
    inlineTypoHint,
    showGhostList,
    applyGhostCandidate,
  } = useStreamAutocomplete({
    input,
    setInput,
    setIsInputFocused,
    setIsHistoryBrowsing,
    inputRef,
    scrollContainerRef,
    historyRef,
    historyIndexRef,
    isInputFocused,
    isAgentActive,
    isBusy,
    isInputDisabled,
    isRemoteNotConnected,
    isSwitch,
    liveWillUseAi,
    hasActiveInteractiveSession: Boolean(activeInteractiveSession),
    hasActiveSubCli: Boolean(activeSubCliKind),
    hasReplSession: Boolean(replSession),
    isImeComposing,
    isHistoryBrowsing,
    hasContextMenu: Boolean(contextMenu),
    loginPromptStage,
    isInteractivePasswordPrompt,
    isSubshellPasswordPrompt,
    hasSubshellConfirmPrompt: Boolean(subshellConfirmPrompt),
    isInteractivePromptWaiting,
    isPagerActive,
    skillsPopoverOpen,
    activeTabCandidateCount: activeTabCandidates.length,
    savedSkills,
    historyRevision: blocks.length + hostHistoryVersion,
  });

  const formatFixReason = useCallback(
    (fix: CommandFixSuggestion): string => {
      let text = t(fix.reasonKey as I18nKey);
      if (fix.reasonParams) {
        for (const [k, v] of Object.entries(fix.reasonParams)) {
          text = text.replace(`{${k}}`, v);
        }
      }
      return text;
    },
    [t]
  );

  // Load system command history from local shell or remote Linux (~/.bash_history / ~/.zsh_history)
  const loadNativeCommandHistory = async (remoteSessObj: RemoteSessionPayload | null) => {
    try {
      const nativeHist: string[] = await invoke('get_session_command_history', {
        session: remoteSessObj,
      });
      if (Array.isArray(nativeHist) && nativeHist.length > 0) {
        const merged: string[] = [];
        for (const item of [...nativeHist, ...historyRef.current]) {
          const trimmed = item.trim();
          if (
            !trimmed ||
            trimmed.includes('__ATERMIO_') ||
            trimmed.includes('__AITM_') ||
            trimmed.includes('_ahb=') ||
            trimmed.includes('unset _ahb') ||
            trimmed.includes('$__ait_u8') ||
            trimmed.includes('$global:__ait_tok') ||
            trimmed.includes('/tmp/.ait_r_') ||
            trimmed.includes('/tmp/.ait_z_')
          ) {
            continue;
          }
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

  // Identify current terminal target environment (including active nested host OS & full session chain)
  const getEnvironmentDescription = (): string =>
    buildTargetEnvironmentDescription({
      session,
      runtimeUser,
      remoteHostname,
      currentCwd,
      unifiedOsName,
      unifiedNestingDepth,
      unifiedShellStack,
      unifiedSessionChain,
      replSession,
      activeInteractiveSession,
      interactivePromptLabel,
    });

  useEffect(() => {
    if (aiConfig.autoReviewResult !== undefined) {
      setAutoReview(aiConfig.autoReviewResult);
    }
  }, [aiConfig]);

  // Pre-paint auto-scroll when blocks or bottom badges/banners change so streaming output
  // never flashes 1 frame past the viewport edge or clips the inline command input bar.
  useLayoutEffect(() => {
    if (!userScrolledUpRef.current) {
      scrollToBottom();
    }
  }, [
    blocks,
    showPendingBar,
    unifiedWaitingForInput,
    isAiThinking,
    isAiReviewing,
    livePlanPreview,
    liveReviewPreview,
    disconnectReason,
    pendingAttachments.length,
    scrollToBottom,
    userScrolledUpRef,
  ]);

  // Auto-scroll terminal to bottom when Tab completion popover opens to prevent occlusion
  useEffect(() => {
    if (activeTabCandidates.length > 1) {
      scrollToBottom(true);
    }
  }, [activeTabCandidates, scrollToBottom]);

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
    if (!isExecuting && !isAiThinking && !isAiReviewing && !isInputDisabled) {
      scrollToBottom(true);
      inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
    }
  }, [isExecuting, isAiThinking, isAiReviewing, isInputDisabled, scrollToBottom]);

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
   * Safely focus input only when no text is selected, input is not disabled, and no button is clicked
   */
  const handleContainerClick = (e: React.MouseEvent) => {
    // Do not steal focus to input if an interactive full-screen program (vim, top, etc.) is running or input is disabled
    if (activeInteractiveSession || isInputDisabled) return;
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
    setIsInputFocused(true);
  };

  // Restore focus to command input when an interactive program (top, htop, etc.) exits
  const prevInteractiveSessionRef = useRef<typeof activeInteractiveSession>(null);
  useEffect(() => {
    const hadPrevious = Boolean(prevInteractiveSessionRef.current);
    prevInteractiveSessionRef.current = activeInteractiveSession;
    if (hadPrevious && !activeInteractiveSession) {
      const timer = setTimeout(() => {
        if (!isEffectivelyActiveRef.current) return;
        try {
          window.focus();
        } catch (nonFatalErr) { reportNonFatalError('AgentStreamView', nonFatalErr); }
        if (inputRef.current && !inputRef.current.disabled) {
          inputRef.current.focus({ preventScroll: true });
          setIsInputFocused(true);
        }
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [activeInteractiveSession]);

  // Paste text into terminal input box (smart cursor positioning + CRLF normalization)
  const pasteTextToInput = (text: string) => {
    if (!text || isInputDisabled) return;
    // Normalize Windows CRLF / stray CR to Unix LF so pasted multiline scripts never inject ^M into remote Linux shells
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (inputRef.current) {
      const el = inputRef.current;
      const start = el.selectionStart ?? input.length;
      const end = el.selectionEnd ?? input.length;
      const newVal = input.slice(0, start) + normalized + input.slice(end);
      setInput(newVal);
      const newPos = start + normalized.length;
      setTimeout(() => {
        el.focus({ preventScroll: true });
        el.setSelectionRange(newPos, newPos);
        scrollToBottom(true);
      }, 10);
    } else {
      setInput((prev) => prev + normalized);
      scrollToBottom(true);
    }
  };

  // Right-click handler (supports smart hybrid mode, quick paste, and Shift+Right-Click for menu)
  const handleContextMenu = async (e: React.MouseEvent) => {
    e.preventDefault();
    const sel = window.getSelection()?.toString()?.trim() || '';
    const targetEl = e.target as HTMLElement | null;
    const linkUrl =
      targetEl?.closest<HTMLElement>('[data-terminal-link]')?.dataset.terminalLink || undefined;
    const action = localStorage.getItem('atermio_right_click_action') || 'smart';

    // 1. Right-clicking on a link or Shift+Right-Click unconditionally opens context menu
    if (linkUrl || e.shiftKey) {
      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        hasSelection: sel.length > 0,
        linkUrl,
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
  // Smart REPL Ctrl+C: cancel only the running statement / unfinished continuation buffer; at an idle
  // REPL prompt it merely clears the local input (never kills `redis-cli` / `sqlite3` by accident).
  const handleReplCtrlC = (): boolean => {
    const repl = replSessionRef.current;
    if (!repl) return false;
    if (repl.runningExecId || repl.inContinuation) {
      invoke('unified_pty_repl_cancel', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
    } else {
      setInput('');
    }
    return true;
  };
  handleReplCtrlCRef.current = handleReplCtrlC;

  const handleCancelExecution = async (blockId: string) => {
    // Stop buttons on Smart REPL statement blocks cancel that statement only
    if (replSessionRef.current && blockId && blockId !== replSessionRef.current.outerExecId) {
      invoke('unified_pty_repl_cancel', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
      return;
    }
    batchAbortRef.current = true;
    setIsSubshellPasswordPrompt(false);
    setSubshellPasswordPromptLabel('');
    setSubshellConfirmPrompt(null);
    setInput('');

    if (activeSubshellRef.current) {
      const activeSubCmd = currentSubshellCmdRef.current;
      try {
        // Send pure SIGINT (\x03) without trailing \r\n so `read -rsp` / prompts abort cleanly
        // without injecting an unintended empty Enter into the prompt or next command.
        await invoke('write_pty', { id: activeSubshellRef.current.id, data: '\x03' });
      } catch (err) {
        console.error('Subshell SIGINT error:', err);
      }
      if (activeSubCmd) {
        const cmdBlockId = activeSubCmd.id;
        const doneCb = activeSubCmd.onComplete;
        const vt = subshellVtRef.current;
        const cleaned = vt
          ? cleanSubshellVtLines(
              vt.extractLogicalLinesSince(activeSubCmd.startAbsRow ?? 0, { preserveColors: true }),
              activeSubCmd.cmd
            )
          : cleanSubshellStreamText(activeSubCmd.accumulated + '^C', activeSubCmd.cmd);
        currentSubshellCmdRef.current = null;
        if (isAutoLogEnabled()) {
          const promptTag = activeSubshellRef.current?.prompt?.trim() || '';
          const logText = `[${new Date().toLocaleTimeString()}] ${promptTag ? `${promptTag} ` : ''}$ ${activeSubCmd.cmd} (Cancelled)\n${cleaned}\n`;
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(ignoreNonFatal('AgentStreamView'));
        }
        setBlocks((prev) =>
          prev.map((b) =>
            b.id === cmdBlockId
              ? { ...b, data: { ...b.data, output: cleaned, status: 'cancelled' } }
              : b
          )
        );
        doneCb?.();
      }
      setIsExecuting(false);
      setShowPendingBar(false);
      scheduleInputFocus(30);
      return;
    }

    if (activeInteractiveSession && activeInteractiveSession.id === blockId) {
      try {
        await invoke('write_pty', { id: blockId, data: '\x03\x18\x18\x18\x18\x18\x08\x08\x08\x08\x08\r\n' });
      } catch (err) {
        console.error('PTY SIGINT error:', err);
      }
      return;
    }

    if (unifiedPtyActiveRef.current && !activeSubshellRef.current && !activeInteractiveSession) {
      try {
        await invoke('unified_pty_interrupt', { sessionId: session.id });
      } catch (err) {
        console.error('Unified PTY SIGINT error:', err);
      }
      return;
    }

    if (isCancellingRef.current) return;
    isCancellingRef.current = true;
    // Hide running status bar immediately on Ctrl+C to prevent stale display
    setShowPendingBar(false);

    if (session.type === 'telnet' || session.type === 'serial') {
      try {
        await invoke('cancel_system_command', { executionId: blockId });
        await invoke('send_telnet_input', { sessionId: session.id, input: '\x03\r\n' });
      } catch (err) {
        console.error('Cancel device command error:', err);
      }
    } else {
      try {
        await invoke('cancel_system_command', { executionId: blockId });
      } catch (err) {
        console.error('Cancel command error:', err);
      }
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
                    output: isSwitch
                      ? (b.data.output || '')
                          .split('\n')
                          .map((l: string) => cleanPagerLine(l))
                          .filter((l: string) => {
                            const t = l.trim();
                            return (
                              t !== '^C' &&
                              !t.startsWith('^C') &&
                              !isPagerMarker(t)
                            );
                          })
                          .join('\n')
                          .replace(/\n?\^C$/, '')
                          .trimEnd()
                      : appendCtrlC(b.data.output ?? undefined),
                  },
                }
              : b
          )
        );
        scrollToBottom(true);
      }
    }, 1800);
  };
  handleCancelExecutionRef.current = handleCancelExecution;
  const handleCancelExecutionStable = useCallback((blockId: string) => {
    void handleCancelExecutionRef.current(blockId);
  }, []);

  // Establish persistent Serial Console connection via DeviceSessionManager
  const handleConnectSerialSession = async (userToUse: string, passToUse: string) => {
    setIsReconnecting(true);
    onUpdateSessionStatus?.('connecting');
    setDisconnectReason(null);

    const remoteSession = {
      id: session.id,
      name: session.name,
      session_type: session.type,
      host: null,
      port: null,
      user: userToUse || null,
      password: passToUse || null,
      key_path: null,
      jump_host: null,
      serial_port: session.serialPort || 'COM1',
      baud_rate: session.baudRate || 9600,
      data_bits: session.dataBits || 8,
      stop_bits: session.stopBits || 1,
      parity: session.parity || 'none',
      flow_control: session.flowControl || 'none',
      ssh_algorithms: 'legacy',
      encoding: session.encoding || null,
    };

    try {
      const res = await invoke<{
        banner?: string;
        is_logged_in?: boolean;
        prompt?: string;
        needs_password?: boolean;
        needs_user?: boolean;
        interactive_prompt?: string;
      }>('connect_serial_session', {
        session: remoteSession,
        language: lang,
      });

      setIsReconnecting(false);

      if (res?.banner && res.banner.trim()) {
        setBlocks((prev) => [
          ...prev,
          {
            id: `serial-banner-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: res.banner,
              status: 'info',
            },
          },
        ]);
      }

      if (res?.is_logged_in) {
        if (res.prompt) {
          setRemoteHostname(res.prompt);
        }
        onUpdateSessionStatus?.('connected');
        onUpdateSessionCredentials?.(userToUse, passToUse);
        setLoginPromptStage('idle');
        setSetupPromptLabel('');
        setReconnectTrigger((prev) => prev + 1);

        const targetStr = `${session.serialPort || 'COM1'} @ ${session.baudRate || 9600} bps (${session.dataBits || 8}-${(session.parity || 'none')[0].toUpperCase()}-${session.stopBits || 1})`;
        setBlocks((prev) => [
          ...prev,
          {
            id: `serial-connected-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: `[SERIAL SESSION ESTABLISHED] UART Ready | Target: ${targetStr}`,
              bannerInfo: {
                protocol: 'Serial',
                target: targetStr,
                hostname: (res.prompt || '').replace(/^[<\[\s]+|[>\]#$:\s]+$/g, '') || session.serialPort || 'COM1',
                osInfo: 'UART / RS-232 Console',
                isReconnect: false,
              },
              status: 'success',
            },
          },
        ]);
        scrollToBottom(true);
      } else {
        onUpdateSessionStatus?.('connecting');
        if (res?.needs_password) {
          setSetupPromptLabel(res.interactive_prompt || 'Password: ');
          setLoginPromptStage('need_password');
        } else if (res?.needs_user) {
          setSetupPromptLabel(res.interactive_prompt || 'Username: ');
          setLoginPromptStage('need_user');
        } else {
          setSetupPromptLabel(
            res?.interactive_prompt ||
              'Would you like to enter the initial configuration dialog? [yes/no]: '
          );
          setLoginPromptStage('need_setup_input');
        }
        scrollToBottom(true);
        scheduleInputFocus(50, true);
      }
    } catch (err: unknown) {
      setIsReconnecting(false);
      const errMsg = getErrorMessage(err);
      setLoginPromptStage('idle');
      setDisconnectReason(errMsg);
      onUpdateSessionStatus?.('error');
      setBlocks((prev) => [
        ...prev,
        {
          id: `serial-err-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: '',
            output: `serial: ${errMsg}`,
            status: 'error',
          },
        },
      ]);
      scrollToBottom(true);
    }
  };

  // Establish persistent Telnet connection and read initial banner
  const handleConnectTelnetSession = async (userToUse: string, passToUse: string) => {
    setIsReconnecting(true);
    onUpdateSessionStatus?.('connecting');
    setDisconnectReason(null);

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
      ssh_algorithms: session.sshAlgorithms || 'legacy',
      encoding: session.encoding || null,
      proxy_command: session.proxyCommand || null,
      ...buildJumpHostAuthPayload(session),
      ...buildSshProxyPayload(session),
      remote_command: session.remoteCommand || null,
      managed_key_id: session.managedKeyId || null,
      totp_entry_id: session.totpEntryId || null,
      x11_forwarding: Boolean(session.x11Forwarding),
      x11_display: session.x11Display || null,
    };

    try {
      const res = await invoke<{
        banner?: string;
        is_logged_in?: boolean;
        prompt?: string;
        needs_password?: boolean;
        needs_user?: boolean;
        interactive_prompt?: string;
      }>('connect_telnet_session', {
        session: remoteSession,
        language: lang,
      });

      setIsReconnecting(false);

      if (res?.banner && res.banner.trim()) {
        setBlocks((prev) => [
          ...prev,
          {
            id: `telnet-banner-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: res.banner,
              status: 'info',
            },
          },
        ]);
      }

      if (res?.is_logged_in) {
        if (res.prompt) {
          setRemoteHostname(res.prompt);
        }
        onUpdateSessionStatus?.('connected');
        onUpdateSessionCredentials?.(userToUse, passToUse);
        authRetryCountRef.current = 0;
        authAbortedRef.current = false;
        setLoginPromptStage('idle');
        setReconnectTrigger((prev) => prev + 1);

        const targetStr = `${userToUse ? `${userToUse}@` : ''}${session.host || '127.0.0.1'}:${session.port || 23}`;
        setBlocks((prev) => [
          ...prev,
          {
            id: `connected-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: `[TELNET SESSION ESTABLISHED] Remote terminal session ready | Target: ${targetStr}`,
              bannerInfo: {
                protocol: 'Telnet',
                target: targetStr,
                hostname: (res.prompt || '').replace(/^[<\[\s]+|[>\]#$:\s]+$/g, '') || session.host || 'Remote Host',
                osInfo: 'Telnet Remote Appliance',
                isReconnect: false,
              },
              status: 'success',
            },
          },
        ]);
        scrollToBottom(true);
        scheduleInputFocus(50, true);
      } else {
        // Not logged in yet: maintain 'connecting' status and show interactive login or setup prompt
        onUpdateSessionStatus?.('connecting');
        if (res?.needs_password) {
          setSetupPromptLabel(res.interactive_prompt || 'Password: ');
          setLoginPromptStage('need_password');
        } else if (res?.needs_user) {
          setSetupPromptLabel(res.interactive_prompt || 'Username: ');
          setLoginPromptStage('need_user');
        } else if (res?.interactive_prompt) {
          setSetupPromptLabel(res.interactive_prompt);
          setLoginPromptStage('need_setup_input');
        } else {
          setLoginPromptStage('need_user');
        }
        scrollToBottom(true);
        scheduleInputFocus(50, true);
      }
    } catch (err: unknown) {
      setIsReconnecting(false);
      const errMsg = getErrorMessage(err);
      setLoginPromptStage('idle');
      setDisconnectReason(errMsg);
      onUpdateSessionStatus?.('error');
      setBlocks((prev) => [
        ...prev,
        {
          id: `telnet-err-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: '',
            output: `telnet: ${errMsg}`,
            status: 'error',
          },
        },
      ]);
      scrollToBottom(true);
    }
  };

  const loadTotpChallengeState = useCallback(
    async (promptText: string, preferredId?: string) => {
      let vaultLocked = false;
      try {
        const st = await fetchVaultStatus();
        vaultLocked = !st.unlocked;
      } catch {
        // Default to unlocked/manual fallback if vault status query is unavailable
      }
      const entries = await listTotpEntries().catch(() => []);
      const chosenId =
        (preferredId && entries.some((e) => e.id === preferredId) ? preferredId : '') ||
        (session.totpEntryId && entries.some((e) => e.id === session.totpEntryId)
          ? session.totpEntryId
          : '') ||
        entries[0]?.id ||
        '';
      let code = '';
      let remaining = 30;
      let period = 30;
      if (!vaultLocked && chosenId) {
        try {
          const live = await generateSingleTotpCode(chosenId, 0);
          code = live.code;
          remaining = live.remainingSeconds ?? 30;
          period = live.period ?? 30;
        } catch (err) {
          const msg = getErrorMessage(err).toLowerCase();
          if (msg.includes('locked')) {
            vaultLocked = true;
          }
        }
      }
      setTotpChallenge({
        promptText,
        entries,
        selectedId: chosenId,
        code,
        remaining,
        period,
        vaultLocked,
      });
    },
    [session.totpEntryId]
  );

  const openTotpChallenge = useCallback(
    async (
      promptText: string,
      creds: { user: string; pass: string; isReconnect: boolean }
    ) => {
      setSessionUsed2fa(true);
      pendingTotpCredsRef.current = creds;
      setSetupPromptLabel(promptText);
      setLoginPromptStage('need_totp');
      setDisconnectReason(null);
      onUpdateSessionStatus?.('connecting');
      await loadTotpChallengeState(promptText);
      scrollToBottom(true);
      scheduleInputFocus(40, true);
    },
    [loadTotpChallengeState, onUpdateSessionStatus, scrollToBottom, scheduleInputFocus]
  );

  const handleSelectTotpChallengeEntry = useCallback(async (nextId: string) => {
    setTotpChallenge((prev) => (prev ? { ...prev, selectedId: nextId, code: '' } : prev));
    if (!nextId) return;
    try {
      const live = await generateSingleTotpCode(nextId, 0);
      setTotpChallenge((prev) =>
        prev && prev.selectedId === nextId
          ? {
              ...prev,
              code: live.code,
              remaining: live.remainingSeconds ?? 30,
              period: live.period ?? 30,
              vaultLocked: false,
            }
          : prev
      );
    } catch {
      // Keep manual input available even if code generation fails
    }
  }, []);

  useEffect(() => {
    if (loginPromptStage !== 'need_totp') {
      setTotpChallenge(null);
      return;
    }
    const onVaultRefresh = () => {
      const promptNow = setupPromptLabel || 'Verification code:';
      void loadTotpChallengeState(promptNow, totpChallenge?.selectedId);
    };
    window.addEventListener('atermio_vault_changed', onVaultRefresh);
    window.addEventListener('atermio_totp_updated', onVaultRefresh);
    return () => {
      window.removeEventListener('atermio_vault_changed', onVaultRefresh);
      window.removeEventListener('atermio_totp_updated', onVaultRefresh);
    };
  }, [loginPromptStage, setupPromptLabel, totpChallenge?.selectedId, loadTotpChallengeState]);

  const activeTotpSelectedId = totpChallenge?.selectedId ?? '';
  const activeTotpVaultLocked = totpChallenge?.vaultLocked ?? false;

  useEffect(() => {
    if (
      loginPromptStage !== 'need_totp' ||
      activeTotpVaultLocked ||
      !activeTotpSelectedId
    ) {
      return;
    }
    const selectedId = activeTotpSelectedId;
    const timer = window.setInterval(() => {
      setTotpChallenge((prev) => {
        if (!prev || prev.selectedId !== selectedId || prev.vaultLocked) return prev;
        if (prev.remaining <= 1 || !prev.code) {
          void generateSingleTotpCode(selectedId, 0)
            .then((live) => {
              setTotpChallenge((curr) =>
                curr && curr.selectedId === selectedId
                  ? {
                      ...curr,
                      code: live.code,
                      remaining: live.remainingSeconds ?? 30,
                      period: live.period ?? 30,
                    }
                  : curr
              );
            })
            .catch(() => {});
          return { ...prev, remaining: prev.period || 30 };
        }
        return { ...prev, remaining: prev.remaining - 1 };
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [loginPromptStage, activeTotpSelectedId, activeTotpVaultLocked]);

  // Establish remote connection after interactive username/password entry
  const connectWithCredentials = async (
    userToUse: string,
    passToUse: string,
    oneTimeOtp?: string
  ) => {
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
        ssh_algorithms: session.sshAlgorithms || 'legacy',
        encoding: session.encoding || null,
        device_type: isSwitch ? 'switch' : null,
        proxy_command: session.proxyCommand || null,
        ...buildJumpHostAuthPayload(session),
      ...buildSshProxyPayload(session),
        remote_command: session.remoteCommand || null,
        managed_key_id: session.managedKeyId || null,
        totp_entry_id: session.totpEntryId || null,
        totp_auto_fill: Boolean(session.totpAutoFill),
        one_time_otp: oneTimeOtp?.trim() ? oneTimeOtp.trim() : null,
        x11_forwarding: Boolean(session.x11Forwarding),
        x11_display: session.x11Display || null,
      };

      if (session.type === 'ssh') {
        let usedUnifiedSsh = false;
        let res: {
          hostname?: string;
          os_name?: string;
          os_kernel?: string;
          welcome_banner?: string;
        } | null = null;

        if (!isSwitch) {
          const connectPrefKey = buildHostViewPrefKey({
            type: 'ssh',
            user: remoteSession.user || session.user,
            host: remoteSession.host || session.host,
            port: remoteSession.port || session.port,
            id: session.id,
          });
          const savedHostPref = getHostViewPreference(connectPrefKey);
          const uInfo = await invoke<UnifiedSessionInfo>('unified_pty_open_ssh', {
            session: remoteSession,
            cols: calculateTermCols(),
            rows: calculateTermRows(),
            preferBlockStreamAfterMenu: savedHostPref === 'blocks',
          });
          if (!uInfo.is_switch) {
            usedUnifiedSsh = true;
            setUnifiedActive(true);
            if (uInfo.cwd) {
              currentCwdRef.current = uInfo.cwd;
              setCurrentCwd(uInfo.cwd);
            }
            if (uInfo.user) {
              setRuntimeUser(uInfo.user);
            }
            if (uInfo.os_name) {
              setUnifiedOsName(uInfo.os_name);
            }
            if (typeof uInfo.prompt === 'string') {
              const nextP = uInfo.prompt.trim();
              unifiedPromptRef.current = nextP;
              setUnifiedPrompt(nextP);
            }
            res = {
              hostname: uInfo.hostname,
              os_name: uInfo.os_name,
              os_kernel: uInfo.os_kernel,
              welcome_banner: uInfo.welcome_banner,
            };
          } else {
            setUnifiedActive(false);
          }
        }

        // Independent Network Switch / non-POSIX device engine handoff
        if (!usedUnifiedSsh) {
          res = await invoke('reconnect_ssh_session', {
            session: remoteSession,
            cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
          });
        }

        const detectedHn = res?.hostname || remoteHostname || session.host || 'localhost';
        if (res?.hostname) {
          setRemoteHostname(res.hostname);
        }
        if (!usedUnifiedSsh && (res?.os_name === 'Network Switch CLI' || (res?.hostname && !res.hostname.includes('@') && (res.hostname.includes('>') || res.hostname.includes(']') || res.hostname.endsWith('#'))))) {
          setIsRemoteSwitch(true);
        }
        setDisconnectReason(null);
        hasAppendedTimeoutNoticeRef.current = false;
        setReconnectTrigger((prev) => prev + 1);
        onUpdateSessionStatus?.('connected');
        onUpdateSessionCredentials?.(userToUse, passToUse);
        authRetryCountRef.current = 0;
        authAbortedRef.current = false;
        pendingTotpCredsRef.current = null;
        setTotpChallenge(null);
        setSetupPromptLabel('');
        setLoginPromptStage('idle');
        const used2faThisConnect = Boolean(session.totpEntryId || oneTimeOtp?.trim() || sessionUsed2fa);
        if (used2faThisConnect) {
          setSessionUsed2fa(true);
        } else {
          // Defer background history fetch so it never competes with SFTP or sshd MaxStartups
          // immediately after connect (especially noticeable on Windows 10 OpenSSH / AV).
          window.setTimeout(() => {
            loadNativeCommandHistory(remoteSession);
          }, 2000);
        }

        if (res?.os_name) {
          window.dispatchEvent(
            new CustomEvent('atermio-session-os-detected', {
              detail: { sessionId: session.id, savedId: session.savedId, osName: res.os_name },
            })
          );
        }
        const targetStr = `${userToUse}@${session.host || '127.0.0.1'}:${session.port || 22}`;
        const osStr = [res?.os_name, res?.os_kernel].filter(Boolean).join(' · ') || 'Linux Remote Host';
        const welcomeBanner = (res?.welcome_banner || '').trim();

        const bannerBlocks: StreamBlock[] = [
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
        ];

        if (welcomeBanner) {
          bannerBlocks.push({
            id: `ssh-motd-${Date.now() + 1}`,
            type: 'command_output',
            timestamp: Date.now() + 1,
            data: {
              command: '',
              output: welcomeBanner,
              status: 'info',
            },
          });
        }

        setBlocks((prev) => [...prev, ...bannerBlocks]);
        schedulePostConnectRemoteCommand(session.remoteCommand);
      } else if (session.type === 'telnet') {
        await handleConnectTelnetSession(userToUse, passToUse);
        return;
      } else if (session.type === 'serial') {
        await handleConnectSerialSession(userToUse, passToUse);
        return;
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
      const otpMarkerIdx = errMsg.indexOf('SSH_2FA_REQUIRED::');
      if (otpMarkerIdx !== -1) {
        const promptText =
          errMsg.slice(otpMarkerIdx + 'SSH_2FA_REQUIRED::'.length).trim() ||
          'Verification code:';
        await openTotpChallenge(promptText, {
          user: userToUse,
          pass: passToUse,
          isReconnect: false,
        });
        return;
      }
      const isAuthErr = /permission denied|authentication failed|password/i.test(errMsg);
      const is2faAttemptErr = Boolean(
        oneTimeOtp?.trim() || (session.totpAutoFill && session.totpEntryId) || errMsg.includes('[2FA trace:')
      );
      if (isAuthErr && is2faAttemptErr && (session.authType === 'key' || isPasswordConfiguredRef.current)) {
        authRetryCountRef.current += 1;
        if (authRetryCountRef.current < MAX_AUTH_RETRIES) {
          const detailLine = errMsg && !errMsg.includes('SSH_2FA_REQUIRED') ? `\n${errMsg}` : '';
          const traceIdx = errMsg.indexOf('[2FA trace:');
          const traceText = traceIdx !== -1 ? errMsg.slice(traceIdx) : '';
          const extraHint = traceText
            ? traceText.includes('otp:')
              ? `\n💡 ${t('ssh_2fa_reuse_or_code_hint')}`
              : `\n💡 ${t('ssh_2fa_rate_limited_hint')}`
            : '';
          setBlocks((prev) => [
            ...prev,
            {
              id: `auth-fail-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: '',
                output: `${t('permission_denied_retry')}${detailLine}${extraHint}`,
                status: 'error',
              },
            },
          ]);
          await openTotpChallenge(setupPromptLabel || 'Verification code:', {
            user: userToUse,
            pass: passToUse,
            isReconnect: false,
          });
          return;
        }
      }
      setRuntimePassword('');
      if (isAuthErr) {
        authRetryCountRef.current += 1;
        if (authRetryCountRef.current < MAX_AUTH_RETRIES) {
          setLoginPromptStage('need_password');
          setDisconnectReason(null);
          hasAppendedTimeoutNoticeRef.current = false;
          setBlocks((prev) => [
            ...prev,
            {
              id: `auth-fail-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: '',
                output: t('permission_denied_retry'),
                status: 'error',
              },
            },
          ]);
        } else {
          authRetryCountRef.current = 0;
          authAbortedRef.current = true;
          setLoginPromptStage('idle');
          setDisconnectReason(errMsg || t('auth_max_retries_exceeded'));
          onUpdateSessionStatus?.('error');
          setBlocks((prev) => [
            ...prev,
            {
              id: `auth-max-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: '',
                output: `${errMsg || 'Permission denied'}\n${t('auth_max_retries_exceeded')}`,
                status: 'error',
              },
            },
          ]);
        }
      } else {
        setLoginPromptStage('idle');
        setDisconnectReason(errMsg);
        onUpdateSessionStatus?.('error');
        const isSwitchSuspected = /timed out|switch|router/i.test(errMsg);
        const displayMsg = isSwitchSuspected
          ? `${t('remote_conn_failed')}${errMsg}\n\n💡 ${t('switch_device_detected_tip')}`
          : `${t('remote_conn_failed')}${errMsg}`;
        setBlocks((prev) => [
          ...prev,
          {
            id: `connect-fail-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: displayMsg,
              status: 'error',
            },
          },
        ]);
      }
    } finally {
      setIsReconnecting(false);
      scrollToBottom(true);
      scheduleInputFocus(50, true);
    }
  };
  connectBootstrapRef.current.connectWithCredentials = connectWithCredentials;
  connectBootstrapRef.current.handleConnectSerialSession = handleConnectSerialSession;
  connectBootstrapRef.current.handleConnectTelnetSession = handleConnectTelnetSession;

  // Append session timeout/disconnect notice into terminal stream
  const notifySessionTimeoutInTerminal = (reason: string, force = false) => {
    if (!force && loginPromptStage !== 'idle') {
      return;
    }
    // Security: Wipe runtime temporary password immediately on disconnect if not explicitly saved
    if (!isPasswordConfiguredRef.current) {
      setRuntimePassword('');
    }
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
            output: `${t('session_timeout_disconnected')} (${session.serialPort || session.host || session.name}) : ${reason}`,
            status: 'error',
          },
        },
      ]);
      scrollToBottom(true);
    }
  };

  // Manually reconnect remote SSH / Telnet / Serial session
  const handleManualReconnect = async (oneTimeOtp?: string) => {
    const resolvedOtp = typeof oneTimeOtp === 'string' && oneTimeOtp.trim() ? oneTimeOtp.trim() : undefined;
    if (isReconnecting || session.type === 'local') return;
    setDisconnectReason(null);
    hasAppendedTimeoutNoticeRef.current = false;
    if (!resolvedOtp) {
      authRetryCountRef.current = 0;
    }

    // Serial console reconnects directly to the UART/COM port without prompting for SSH credentials
    if (session.type === 'serial') {
      authAbortedRef.current = false;
      const effectiveUser = (session.user || runtimeUser || '').trim();
      const effectivePass = isPasswordConfiguredRef.current ? (session.password || '').trim() : '';
      await handleConnectSerialSession(effectiveUser, effectivePass);
      return;
    }

    setIsReconnecting(true);
    onUpdateSessionStatus?.('connecting');

    // If authentication previously aborted due to repeated failures, prompt directly for credentials
    // rather than resending bad passwords and failing again
    if (authAbortedRef.current) {
      authAbortedRef.current = false;
      setRuntimePassword('');
      const effectiveUser = (runtimeUser || session.user || '').trim();
      if (!effectiveUser) {
        setLoginPromptStage('need_user');
      } else {
        setLoginPromptStage('need_password');
      }
      setIsReconnecting(false);
      scheduleInputFocus(50);
      return;
    }

    try {
      const host = (session.host || '').trim();
      const port = session.port || (session.type === 'telnet' ? 23 : 22);
      if (host) {
        await invoke('check_host_port_reachable', {
          host,
          port,
          timeoutMs: 3000,
          jumpHost: session.jumpHost || null,
          proxyType: session.proxyType && session.proxyType !== 'none' ? session.proxyType : null,
          proxyHost: session.proxyHost?.trim() || null,
          proxyPort: session.proxyPort || null,
          proxyCommand: session.proxyCommand?.trim() || null,
          language: lang,
        });
      }

      // Security rule: Only explicitly configured/saved passwords can be used for auto-reconnect!
      // In-memory runtime temporary passwords MUST NEVER allow passwordless reconnection once session drops!
      const hasConfiguredPassword = isPasswordConfiguredRef.current;
      if (!hasConfiguredPassword) {
        setRuntimePassword('');
      }

      if (session.type === 'telnet') {
        const effectiveUser = (session.user || runtimeUser || '').trim();
        const effectivePass = hasConfiguredPassword ? (session.password || '').trim() : '';
        if (!hasConfiguredPassword) {
          setLoginPromptStage('need_password');
          setIsReconnecting(false);
          scheduleInputFocus(50);
          return;
        }
        await handleConnectTelnetSession(effectiveUser, effectivePass);
        return;
      }

      const effectiveUser = (session.user || runtimeUser || '').trim();
      const effectivePass = hasConfiguredPassword ? session.password || '' : '';

      if (!effectiveUser) {
        setLoginPromptStage('need_user');
        setIsReconnecting(false);
        scheduleInputFocus(50);
        return;
      }

      if (session.authType !== 'key' && !hasConfiguredPassword) {
        setLoginPromptStage('need_password');
        setIsReconnecting(false);
        scheduleInputFocus(50);
        return;
      }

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
        ssh_algorithms: session.sshAlgorithms || 'legacy',
        encoding: session.encoding || null,
        device_type: isSwitch ? 'switch' : null,
        proxy_command: session.proxyCommand || null,
        ...buildJumpHostAuthPayload(session),
      ...buildSshProxyPayload(session),
        remote_command: session.remoteCommand || null,
        managed_key_id: session.managedKeyId || null,
        totp_entry_id: session.totpEntryId || null,
        totp_auto_fill: Boolean(session.totpAutoFill),
        one_time_otp: resolvedOtp || null,
        x11_forwarding: Boolean(session.x11Forwarding),
        x11_display: session.x11Display || null,
      };

      if (session.type === 'ssh') {
        let usedUnifiedSsh = false;
        let res: {
          hostname?: string;
          os_name?: string;
          os_kernel?: string;
          welcome_banner?: string;
        } | null = null;

        if (!isSwitch) {
          const connectPrefKey = buildHostViewPrefKey({
            type: 'ssh',
            user: remoteSession.user || session.user,
            host: remoteSession.host || session.host,
            port: remoteSession.port || session.port,
            id: session.id,
          });
          const savedHostPref = getHostViewPreference(connectPrefKey);
          const uInfo = await invoke<UnifiedSessionInfo>('unified_pty_open_ssh', {
            session: remoteSession,
            cols: calculateTermCols(),
            rows: calculateTermRows(),
            preferBlockStreamAfterMenu: savedHostPref === 'blocks',
          });
          if (!uInfo.is_switch) {
            usedUnifiedSsh = true;
            setUnifiedActive(true);
            if (uInfo.cwd) {
              currentCwdRef.current = uInfo.cwd;
              setCurrentCwd(uInfo.cwd);
            }
            if (uInfo.user) {
              setRuntimeUser(uInfo.user);
            }
            if (uInfo.os_name) {
              setUnifiedOsName(uInfo.os_name);
            }
            if (typeof uInfo.prompt === 'string') {
              const nextP = uInfo.prompt.trim();
              unifiedPromptRef.current = nextP;
              setUnifiedPrompt(nextP);
            }
            res = {
              hostname: uInfo.hostname,
              os_name: uInfo.os_name,
              os_kernel: uInfo.os_kernel,
              welcome_banner: uInfo.welcome_banner,
            };
          } else {
            setUnifiedActive(false);
          }
        }

        // Independent Network Switch / non-POSIX device engine handoff
        if (!usedUnifiedSsh) {
          res = await invoke('reconnect_ssh_session', {
            session: remoteSession,
            cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
          });
        }

        const detectedHn = res?.hostname || remoteHostname || session.host || 'localhost';
        if (res?.hostname) {
          setRemoteHostname(res.hostname);
        }
        if (!usedUnifiedSsh && (res?.os_name === 'Network Switch CLI' || (res?.hostname && !res.hostname.includes('@') && (res.hostname.includes('>') || res.hostname.includes(']') || res.hostname.endsWith('#'))))) {
          setIsRemoteSwitch(true);
        }
        setDisconnectReason(null);
        hasAppendedTimeoutNoticeRef.current = false;
        pendingTotpCredsRef.current = null;
        setTotpChallenge(null);
        setSetupPromptLabel('');
        setLoginPromptStage('idle');
        setReconnectTrigger((prev) => prev + 1);
        onUpdateSessionStatus?.('connected');
        const used2faThisReconnect = Boolean(session.totpEntryId || resolvedOtp || sessionUsed2fa);
        if (used2faThisReconnect) {
          setSessionUsed2fa(true);
        } else {
          window.setTimeout(() => {
            loadNativeCommandHistory(remoteSession);
          }, 2000);
        }

        if (res?.os_name) {
          window.dispatchEvent(
            new CustomEvent('atermio-session-os-detected', {
              detail: { sessionId: session.id, savedId: session.savedId, osName: res.os_name },
            })
          );
        }
        const targetStr = `${effectiveUser || 'root'}@${session.host || '127.0.0.1'}:${session.port || 22}`;
        const osStr = [res?.os_name, res?.os_kernel].filter(Boolean).join(' · ') || 'Linux Remote Host';
        const welcomeBanner = (res?.welcome_banner || '').trim();

        const bannerBlocks: StreamBlock[] = [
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
        ];

        if (welcomeBanner) {
          bannerBlocks.push({
            id: `ssh-motd-${Date.now() + 1}`,
            type: 'command_output',
            timestamp: Date.now() + 1,
            data: {
              command: '',
              output: welcomeBanner,
              status: 'info',
            },
          });
        }

        setBlocks((prev) => [...prev, ...bannerBlocks]);
        scrollToBottom(true);
        inputRef.current?.focus({ preventScroll: true });
        setIsInputFocused(true);
        schedulePostConnectRemoteCommand(session.remoteCommand);
      } else {
        await connectWithCredentials(effectiveUser, effectivePass);
      }
    } catch (err) {
      const errMsg = String(err);
      const otpMarkerIdx = errMsg.indexOf('SSH_2FA_REQUIRED::');
      if (otpMarkerIdx !== -1) {
        const promptText =
          errMsg.slice(otpMarkerIdx + 'SSH_2FA_REQUIRED::'.length).trim() ||
          'Verification code:';
        const effectiveUser = (session.user || runtimeUser || '').trim();
        const effectivePass = isPasswordConfiguredRef.current ? session.password || '' : '';
        await openTotpChallenge(promptText, {
          user: effectiveUser,
          pass: effectivePass,
          isReconnect: true,
        });
        return;
      }
      if (/permission denied|authentication failed/i.test(errMsg)) {
        const is2faReconnectErr = Boolean(
          resolvedOtp || (session.totpAutoFill && session.totpEntryId) || errMsg.includes('[2FA trace:')
        );
        if (is2faReconnectErr && (session.authType === 'key' || isPasswordConfiguredRef.current)) {
          authRetryCountRef.current += 1;
          if (authRetryCountRef.current < MAX_AUTH_RETRIES) {
            const detailLine = errMsg && !errMsg.includes('SSH_2FA_REQUIRED') ? `\n${errMsg}` : '';
            const traceIdx = errMsg.indexOf('[2FA trace:');
            const traceText = traceIdx !== -1 ? errMsg.slice(traceIdx) : '';
            const extraHint = traceText
              ? traceText.includes('otp:')
                ? `\n💡 ${t('ssh_2fa_reuse_or_code_hint')}`
                : `\n💡 ${t('ssh_2fa_rate_limited_hint')}`
              : '';
            setBlocks((prev) => [
              ...prev,
              {
                id: `reconnect-otp-fail-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: `${t('permission_denied_retry')}${detailLine}${extraHint}`,
                  status: 'error',
                },
              },
            ]);
            const effectiveUser = (session.user || runtimeUser || '').trim();
            const effectivePass = isPasswordConfiguredRef.current ? session.password || '' : '';
            await openTotpChallenge(setupPromptLabel || 'Verification code:', {
              user: effectiveUser,
              pass: effectivePass,
              isReconnect: true,
            });
            return;
          }
        }
        setRuntimePassword('');
        setLoginPromptStage('need_password');
        scheduleInputFocus(50);
      } else {
        setLoginPromptStage('idle');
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
            output: `${t('manual_reconnect_failed')}${errMsg}`,
            status: 'error',
          },
        },
      ]);
      scrollToBottom(true);
    } finally {
      setIsReconnecting(false);
    }
  };

  // Keep active subshell PTY (nested ssh, su, sudo -i) synced with viewport resize / split toggles
  useEffect(() => {
    const subshellId = activeSubshell?.id;
    const container = scrollContainerRef.current;
    if (!subshellId || !container || typeof ResizeObserver === 'undefined') return;

    let lastCols = subshellVtRef.current?.getCols() || 0;
    let lastRows = subshellVtRef.current?.getRows() || 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const syncResize = () => {
      if (activeSubshellRef.current?.id !== subshellId) return;
      if (container.clientWidth < 80 || container.clientHeight < 60) return;
      const cols = calculateTermCols();
      const rows = calculateTermRows();
      if (cols === lastCols && rows === lastRows) return;
      lastCols = cols;
      lastRows = rows;
      subshellVtRef.current?.resize(cols, rows);
      invoke('resize_pty', { id: subshellId, cols, rows }).catch(ignoreNonFatal('AgentStreamView'));
    };

    const observer = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(syncResize, 120);
    });
    observer.observe(container);

    // Re-check once custom monospace fonts finish loading so glyph width is exact
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        invalidateGlyphMetrics();
        syncResize();
      }).catch(ignoreNonFatal('AgentStreamView'));
    }

    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [activeSubshell?.id, calculateTermCols, calculateTermRows, invalidateGlyphMetrics]);

  // Handle exit of interactive PTY sessions:
  // - Full-screen alternate-screen TUIs (vim, top, htop, less): discard redraw frames (keep errors only)
  // - Line-oriented REPLs & container shells (mysql, psql, redis-cli, python, docker exec -it):
  //   preserve cleaned normal-buffer transcript as a stream output block so results remain visible & searchable!
  const handleInteractiveExit = (exitCode: number, transcript: string, usedAltScreen: boolean = true) => {
    const sess = activeInteractiveSession;
    setActiveInteractiveSession(null);
    setInteractivePromptLabel('');
    bufferReaderRef.current = null;
    setIsInteractivePasswordPrompt(false);
    setIsSubshellPasswordPrompt(false);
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

    const cleanTranscript = (transcript || '').replace(/^\r?\n+/, '').trimEnd();
    if (isAutoLogEnabled() && sess?.command) {
      const logText = `[${new Date().toLocaleTimeString()}] $ ${sess.command} (Interactive exit code: ${exitCode})\n${cleanTranscript}\n`;
      appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(ignoreNonFatal('AgentStreamView'));
    }

    const isLaunchError =
      cleanTranscript.startsWith('[Error launching interactive session:') ||
      (exitCode !== 0 && cleanTranscript.length > 0 && cleanTranscript.length < 300 && !cleanTranscript.includes('\x1b') && !cleanTranscript.includes('[>'));

    if (isLaunchError) {
      setBlocks((prev) => [
        ...prev,
        {
          id: `pty-out-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: sess?.command,
            output: cleanTranscript,
            status: 'error',
            exitCode,
            duration: 0,
            isWelcome: false,
          },
        },
      ]);
    } else if (!usedAltScreen && cleanTranscript.length > 0 && sess?.command) {
      // Preserve line-oriented REPL / container / password tool output (mysql, psql, docker exec -it)
      // Remove leading initialHistory echo if duplicated
      const finalLines = cleanTranscript.split('\n');
      const cmdTrimmed = sess.command.trim();
      while (finalLines.length > 0 && !finalLines[0].trim()) {
        finalLines.shift();
      }
      if (finalLines.length > 0 && cmdTrimmed) {
        const firstClean = stripTerminalEscapes(finalLines[0], false).trim();
        if (firstClean === cmdTrimmed || firstClean.endsWith(` ${cmdTrimmed}`) || firstClean.endsWith(`#${cmdTrimmed}`) || firstClean.endsWith(`$${cmdTrimmed}`)) {
          finalLines.shift();
        }
      }
      const trimmedTail = finalLines.slice(-250).join('\n').trim();
      if (trimmedTail) {
        setBlocks((prev) => [
          ...prev,
          {
            id: `repl-out-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: sess.command,
              promptPrefix: sess.promptPrefix || getFormattedPrompt(),
              output: trimmedTail,
              status: exitCode === 0 ? 'success' : 'error',
              exitCode,
              duration: 0,
              isWelcome: false,
              fromInteractivePty: true,
            },
          },
        ]);
      }
    }

    scrollToBottom(true);
    setTimeout(() => {
      try {
        window.focus();
      } catch (nonFatalErr) { reportNonFatalError('AgentStreamView', nonFatalErr); }
      if (inputRef.current && !inputRef.current.disabled) {
        inputRef.current.focus({ preventScroll: true });
        setIsInputFocused(true);
      }
    }, 60);
  };

  // Assemble comprehensive recent terminal context (device prompt, CWD, recent commands & output errors) for LLM
  const buildTerminalContextForAi = useCallback((): string => {
    const budget = resolveTerminalContextBudget(aiConfig);
    const parts: string[] = [];

    const effectivePrompt = activeSubshellRef.current?.prompt || remoteHostname;
    if (effectivePrompt) {
      parts.push(`${t('ai_ctx_device_prompt')}: ${effectivePrompt}`);
    }
    if (currentCwd && currentCwd !== '~') {
      parts.push(`${t('ai_ctx_cwd')}: ${currentCwd}`);
    }
    if (replSession) {
      parts.push(
        `${t('ai_ctx_repl_session')}: ${replDialectLabel(replSession.dialect)} (${replSession.activePrompt || replSession.prompt}) · ${replSession.launchCommand}`
      );
    }

    if (bufferReaderRef.current) {
      try {
        const bufText = bufferReaderRef.current();
        if (bufText && bufText.trim()) {
          parts.push(`[${t('ai_ctx_screen')}]:\n${bufText.trim()}`);
        }
      } catch (nonFatalErr) { reportNonFatalError('AgentStreamView', nonFatalErr); }
    }

    // Collect recent command history and outputs according to configured AI context budget.
    // Older AI-executed probe steps (outside the newest 6 outputs) are compressed more tightly so
    // long multi-step Agent runs never drown out user commands or the latest errors.
    const recentHistory: string[] = [];
    const relevantBlocks = blocks
      .filter((b) => b.type === 'command_output' || b.type === 'user_prompt')
      .slice(-budget.maxBlocks);

    const outputIndices = relevantBlocks
      .map((b, i) => (b.type === 'command_output' ? i : -1))
      .filter((i) => i >= 0);
    const recentOutputCutoff =
      outputIndices.length > 6 ? outputIndices[outputIndices.length - 6] : -1;

    let pendingPrompt = '';
    let pendingPrefix = '';
    let pendingIsAiStep = false;
    for (let bi = 0; bi < relevantBlocks.length; bi++) {
      const b = relevantBlocks[bi];
      if (b.type === 'user_prompt') {
        if (!b.data.isWelcome && !b.data.isAiIntent) {
          pendingPrompt = b.data.promptText || '';
          pendingPrefix = b.data.replStatement ? (b.data.promptPrefix || '').trim() : '';
          pendingIsAiStep = Boolean(b.data.isAiExecutedCmd);
        }
      } else if (b.type === 'command_output') {
        const cmd = b.data.command || pendingPrompt;
        const rawOut = (b.data.output || '').trim();
        const isOlderAiProbe = pendingIsAiStep && recentOutputCutoff >= 0 && bi < recentOutputCutoff;
        const blockCharCap = isOlderAiProbe
          ? Math.min(360, budget.maxCharsPerBlock)
          : budget.maxCharsPerBlock;
        const displayOut = truncateBlockOutput(rawOut, blockCharCap);
        if (cmd || displayOut) {
          recentHistory.push(`${pendingPrefix || '$'} ${cmd}\n${displayOut || '(no output)'}`);
        }
        pendingPrompt = '';
        pendingPrefix = '';
        pendingIsAiStep = false;
      }
    }

    if (recentHistory.length > 0) {
      parts.push(`[${t('ai_ctx_recent')}]:\n${recentHistory.join('\n\n')}`);
    }

    return truncateTerminalContextTail(parts.join('\n\n'), budget.totalMaxChars);
  }, [aiConfig, remoteHostname, currentCwd, blocks, replSession, t]);

  // Soft memory cap for long-running sessions: trim oldest blocks when idle past 1,600 blocks
  // while preserving any initial session banner so WebView RAM stays bounded over 24h runs.
  useEffect(() => {
    if (blocks.length <= 1600 || isExecuting || isAiThinking || isAiReviewing) return;
    setBlocks((prev) => {
      if (prev.length <= 1600) return prev;
      const firstBanner = prev[0]?.type === 'command_output' && prev[0]?.data?.bannerInfo ? prev[0] : null;
      const tail = prev.slice(-1200);
      return firstBanner && tail[0]?.id !== firstBanner.id ? [firstBanner, ...tail] : tail;
    });
  }, [blocks.length, isExecuting, isAiThinking, isAiReviewing]);

  // Publish live terminal context snapshot for the AI Copilot Drawer & multi-pane diffing (debounced to avoid 60fps parent re-renders)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const recentText = buildTerminalContextForAi();
      window.dispatchEvent(
        new CustomEvent('atermio-pane-snapshot', {
          detail: {
            sessionId: session.id,
            recentText,
          },
        })
      );
    }, 250);
    return () => window.clearTimeout(timer);
  }, [session.id, buildTerminalContextForAi]);

  useDeviceEventListeners({
    sessionId: session.id,
    sessionType: session.type,
    inputRef,
    setBlocks,
    setSetupPromptLabel,
    setLoginPromptStage,
    setRemoteHostname,
    setIsInputFocused,
    onUpdateSessionStatus,
    notifySessionTimeoutInTerminal,
    scrollToBottom,
    t,
  });

  useSessionLivelinessMonitor({
    isActive,
    sessionId: session.id,
    sessionType: session.type,
    connectionStatus: session.connectionStatus,
    isExecuting,
    loginPromptStage,
    isPasswordConfiguredRef,
    setRuntimePassword,
    setDisconnectReason,
    onUpdateSessionStatus,
    notifySessionTimeoutInTerminal,
    t,
  });

  useCopilotMirrorListener({
    sessionId: session.id,
    sessionType: session.type,
    sessionName: session.name,
    sessionHost: session.host,
    isActiveViewRef,
    setBlocks,
    scrollToBottom,
    t,
  });

  // Unified trigger for AI execution review (with incremental SSE streaming preview)
  const triggerAiReview = async (cleanOutput: string, cmd: string, goal?: string, dialect?: string, exitCode?: number) => {
    setIsAiReviewing(true);
    setLiveReviewPreview(null);
    const reviewToken = ++aiOperationTokenRef.current;
    const reviewReqId = `rev-${session.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    scrollToBottom(true);

    let unlistenDelta: (() => void) | null = null;
    let streamRafId: number | null = null;
    try {
      const masker = isPrivacyMaskingEnabled() ? new PrivacyMasker(session) : null;
      const goalToSend = masker ? masker.mask(goal || cmd) : (goal || cmd);
      const cmdToSend = masker ? masker.mask(cmd) : cmd;
      const outToSend = masker ? masker.mask(cleanOutput) : cleanOutput;
      const terminalContext = buildTerminalContextForAi();
      const contextToSend = masker ? masker.mask(terminalContext) : terminalContext;

      let rawBuf = '';
      unlistenDelta = await listen<{ request_id?: string; delta?: string; reset?: boolean }>(
        'ai-chat-stream-delta',
        (ev) => {
          const payload = ev.payload;
          if (!payload || payload.request_id !== reviewReqId) return;
          if (reviewToken !== aiOperationTokenRef.current) return;
          if (payload.reset) rawBuf = '';
          if (payload.delta) rawBuf += payload.delta;
          if (streamRafId === null) {
            streamRafId = requestAnimationFrame(() => {
              streamRafId = null;
              if (reviewToken !== aiOperationTokenRef.current) return;
              const rawSummary = extractPartialJsonString(rawBuf, 'summary');
              const rawAnalysis = extractPartialJsonStringArray(rawBuf, 'analysis');
              const rawRec = extractPartialJsonString(rawBuf, 'recommendation');
              if (rawSummary || rawAnalysis.length > 0 || rawRec) {
                setLiveReviewPreview({
                  summary: masker ? masker.restore(rawSummary) : rawSummary,
                  analysis: masker ? rawAnalysis.map((a) => masker.restore(a)) : rawAnalysis,
                  recommendation: masker ? masker.restore(rawRec) : rawRec,
                });
                scrollToBottom(true);
              }
            });
          }
        }
      );

      const reviewBudget = resolveTerminalContextBudget(aiConfig);
      const rawRev: ExecutionReview = await invoke('review_command_execution', {
        requestId: reviewReqId,
        goal: goalToSend,
        command: cmdToSend,
        output: outToSend,
        context: contextToSend,
        apiKey: aiConfig.apiKey ? aiConfig.apiKey.trim() : null,
        baseUrl: aiConfig.baseUrl ? aiConfig.baseUrl.trim() : null,
        model: aiConfig.model ? aiConfig.model.trim() : null,
        systemPrompt: aiConfig.systemPrompt ? aiConfig.systemPrompt.trim() : null,
        environment: getEnvironmentDescription(),
        language: lang,
        dialect: dialect || replSessionRef.current?.dialect || null,
        maxOutputLines: reviewBudget.reviewMaxLines,
        exitCode: typeof exitCode === 'number' ? exitCode : null,
      });

      if (reviewToken !== aiOperationTokenRef.current) return;

      const rev: ExecutionReview = masker ? masker.restoreReview(rawRev) : rawRev;

      if (isAutoLogEnabled() && isAutoLogAiEnabled()) {
        const reviewLog = formatAiReviewLog(rev, {
          agentStep,
          maxAgentSteps: aiConfig.maxAgentSteps || 30,
          goal: goal || cmd,
        });
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, reviewLog).catch(ignoreNonFatal('AgentStreamView'));
      }

      const reviewBlockId = `review-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setBlocks((prev) => [
        ...prev,
        {
          id: reviewBlockId,
          type: 'ai_review',
          timestamp: Date.now(),
          data: {
            review: rev,
            goal: goal || cmd,
            agentStep,
          },
        },
      ]);
      scrollToBottom(true);
    } catch (revErr) {
      if (reviewToken === aiOperationTokenRef.current) console.error('Review error:', revErr);
    } finally {
      if (streamRafId !== null) cancelAnimationFrame(streamRafId);
      unlistenDelta?.();
      if (reviewToken === aiOperationTokenRef.current) {
        setLiveReviewPreview(null);
        setIsAiReviewing(false);
      }
      scrollToBottom(true);
    }
  };
  triggerAiReviewRef.current = triggerAiReview;

  // Subshell exit handler
  const handleSubshellExit = () => {
    subshellUnlistenersRef.current.forEach((u) => u());
    subshellUnlistenersRef.current = [];
    setSubshellConfirmPrompt(null);
    const lastBlockId = currentSubshellCmdRef.current?.id || startupBlockIdRef.current;
    if (lastBlockId) {
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === lastBlockId && b.data.status === 'running'
            ? { ...b, data: { ...b.data, status: 'completed' } }
            : b
        )
      );
    }
    if (activeSubshellRef.current) {
      const parent = activeSubshellRef.current.parentPrompt;
      setActiveSubshell(null);
      activeSubshellRef.current = null;
      subshellVtRef.current = null;
      startupStartRowRef.current = 0;
      isSubshellStartingRef.current = false;
      startupBlockIdRef.current = null;
      const pendingDone = currentSubshellCmdRef.current?.onComplete;
      currentSubshellCmdRef.current = null;
      setIsSubshellPasswordPrompt(false);
      setSubshellPasswordPromptLabel('');
      setSubshellConfirmPrompt(null);
      setIsExecuting(false);
      setRemoteHostname(parent);
      pendingDone?.();
      scheduleInputFocus(30);
    }
  };

  /**
   * Launch command in real interactive PTY (xterm.js) and record it into learned storage
   */
  const launchInteractivePty = (actualCmd: string, rememberAsInteractive: boolean = true) => {
    if (rememberAsInteractive) {
      rememberInteractiveCommand(actualCmd);
    }
    const ptyId = `pty-fg-${session.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    runningExecutionIdRef.current = ptyId;
    setIsExecuting(true);
    setShowPendingBar(false);

    // Sync interactive command into history stack
    if (actualCmd && historyRef.current[historyRef.current.length - 1] !== actualCmd) {
      historyRef.current.push(actualCmd);
      historyIndexRef.current = historyRef.current.length;
    }

    const isTop = /^(sudo(\s+-[a-zA-Z]+(\s+\S+)?)*\s+)?(top|htop)\b/i.test(actualCmd.trim());
    const historyLines: string[] = [];
    if (isTop) {
      const recentBlocks = blocks.slice(-30);
      for (const b of recentBlocks) {
        if (b.type === 'user_prompt') {
          if (!b.data.isWelcome) {
            const prefix = b.data.promptPrefix || getFormattedPrompt();
            historyLines.push(colorizePromptToAnsi(prefix, b.data.promptText || ''));
          }
        } else if (b.type === 'command_output') {
          if (b.data.bannerInfo) {
            historyLines.push(colorizeBannerToAnsi(b.data.bannerInfo));
          } else if (b.data.output && b.data.output.trim()) {
            historyLines.push(colorizeOutputToAnsi(b.data.output, isSwitch));
          }
        }
      }
    }
    historyLines.push(colorizePromptToAnsi(getFormattedPrompt(), actualCmd));
    const cleanHistoryLines = historyLines.filter((l) => !/bash-[0-9.]+[#$]/.test(l) && !/sh-[0-9.]+[#$]/.test(l));
    const initialHistory = cleanHistoryLines.join('\r\n');

    const effectiveUser = runtimeUser || session.user;
    const effectivePass = (session.password || '').trim() || (session.connectionStatus === 'connected' ? runtimePassword : '');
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
      ssh_algorithms: session.sshAlgorithms || 'legacy',
      encoding: session.encoding || null,
      proxy_command: session.proxyCommand || null,
      ...buildJumpHostAuthPayload(session),
      ...buildSshProxyPayload(session),
      remote_command: session.remoteCommand || null,
      managed_key_id: session.managedKeyId || null,
      totp_entry_id: session.totpEntryId || null,
      x11_forwarding: Boolean(session.x11Forwarding),
      x11_display: session.x11Display || null,
    } : null;

    inputRef.current?.blur();
    setActiveInteractiveSession({
      id: ptyId,
      command: actualCmd,
      remoteSession,
      cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
      promptPrefix: getFormattedPrompt(),
      initialHistory,
    });
  };

  /**
   * Run terminal command
   * @param command Command to execute
   * @param goal Corresponding goal
   * @param isAiTriggered Whether triggered by AI (false for manual commands, skips review)
   */
  // Executes one submission inside the active Smart REPL session as its own statement block.
  // `origin` = 'user' (input bar / broadcast) or 'ai' (approved AI plan); Copilot / MCP statements arrive
  // through `unified-pty-repl-stmt` and are mirrored by the event listener instead.
  const executeReplStatement = async (
    stmt: string,
    goal: string,
    isAiTriggered: boolean,
    origin: 'user' | 'ai' = 'user'
  ): Promise<ReplStatementResult | null> => {
    const replNow = replSessionRef.current;
    if (!replNow) return null;
    const execId = `repl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const promptPrefix = (replNow.activePrompt || replNow.prompt || '>').trim();
    setReplSession((prev) => (prev ? { ...prev, runningExecId: execId } : prev));
    setBlocks((prev) => [
      ...prev,
      {
        id: `${execId}-prompt`,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: stmt,
          promptPrefix: `${promptPrefix} `,
          isAiIntent: false,
          isAiExecutedCmd: isAiTriggered,
          replStatement: true,
          replDialect: replNow.dialect,
        },
      },
      {
        id: execId,
        type: 'command_output',
        timestamp: Date.now(),
        data: {
          output: '',
          status: 'running',
          command: stmt,
          replStatement: true,
        },
      },
    ]);
    if (stmt.trim()) {
      replHistoryRef.current = recordReplHistory(replNow.dialect, stmt);
      replHistoryIndexRef.current = replHistoryRef.current.length;
    }
    scrollToBottom(true);
    try {
      const res = await invoke<ReplStatementResult>('unified_pty_repl_execute', {
        sessionId: session.id,
        executionId: execId,
        statement: stmt,
        origin,
      });
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === execId && b.type === 'command_output'
            ? {
                ...b,
                data: {
                  ...b.data,
                  output: res.stdout,
                  status: res.cancelled ? 'cancelled' : res.error_line ? 'error' : 'success',
                  executionTimeMs: res.duration_ms,
                  replMeta: {
                    rows: res.rows ?? null,
                    elapsed: res.elapsed ?? null,
                    errorLine: res.error_line ?? null,
                    pagerPartial: res.pager_partial,
                    continuation: res.continuation,
                    dialect: res.dialect,
                  },
                },
              }
            : b
        )
      );
      setReplSession((prev) =>
        prev
          ? {
              ...prev,
              runningExecId: prev.runningExecId === execId ? null : prev.runningExecId,
              inContinuation: res.continuation,
              activePrompt: res.prompt_after || prev.activePrompt,
              prompt: !res.continuation && res.prompt_after ? res.prompt_after : prev.prompt,
            }
          : prev
      );
      if (!res.cancelled && !res.error_line && res.stdout) {
        replCatalogRef.current = harvestReplCatalogFromOutput(
          replCatalogRef.current,
          replNow.dialect,
          stmt,
          res.stdout
        );
      }
      if (isAutoLogEnabled()) {
        const logText = `[${new Date().toLocaleTimeString()}] ${promptPrefix} ${stmt}\n${res.stdout_plain}\n`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(ignoreNonFatal('AgentStreamView'));
      }
      if (
        isAiTriggered &&
        isAgentActive &&
        (autoReview || aiConfig.agentMode) &&
        !res.continuation &&
        !res.cancelled
      ) {
        await triggerAiReview(res.stdout_plain, stmt, goal, replNow.dialect);
      }
      return res;
    } catch (err) {
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === execId && b.type === 'command_output'
            ? { ...b, data: { ...b.data, output: String(err), status: 'error' } }
            : b
        )
      );
      setReplSession((prev) => (prev ? { ...prev, runningExecId: null } : prev));
      return null;
    } finally {
      requestAnimationFrame(() => {
        scrollToBottom(true);
        inputRef.current?.focus({ preventScroll: true });
        setIsInputFocused(true);
      });
    }
  };

  const executeCommand = async (
    command: string,
    goal: string,
    isAiTriggered: boolean = false
  ) => {
    if (!command.trim()) return;

    // Normalize CRLF / stray CR to LF so Windows clipboard pastes never inject ^M into Unix shells or heredocs
    let actualCmd = command.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // Handle multiline continuation chars (^ on Windows cmd, \ on Linux) without mangling heredocs (<<)
    if (actualCmd.includes('\n') && !actualCmd.includes('<<')) {
      actualCmd = actualCmd.replace(/(\^|\\)[ \t]*\n[ \t]*/g, ' ').trim();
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
    const effectivePass = (session.password || '').trim() || (session.connectionStatus === 'connected' ? runtimePassword : '');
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
      ssh_algorithms: session.sshAlgorithms || 'legacy',
      encoding: session.encoding || null,
      proxy_command: session.proxyCommand || null,
      ...buildJumpHostAuthPayload(session),
      ...buildSshProxyPayload(session),
      remote_command: session.remoteCommand || null,
      managed_key_id: session.managedKeyId || null,
      totp_entry_id: session.totpEntryId || null,
      x11_forwarding: Boolean(session.x11Forwarding),
      x11_display: session.x11Display || null,
    } : null;

    // Record original user command into internal history stack for Up arrow recall
    // and into persistent cross-session shared history for Ghost Text autocomplete
    const historyEntry = command.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (historyEntry && historyRef.current[historyRef.current.length - 1] !== historyEntry) {
      historyRef.current.push(historyEntry);
      historyIndexRef.current = historyRef.current.length;
    }
    if (historyEntry) {
      recordSharedGhostHistory(historyEntry, isSwitch);
    }

    // Sync local command into native PowerShell/Unix shell history.
    // For SSH sessions, `run_ssh_command_streaming` already records `history -s` / `~/.bash_history`
    // inline in the same round-trip, avoiding a redundant mutex-contending SSH probe!
    if (session.type === 'local') {
      invoke('append_native_command_history', {
        session: null,
        command: actualCmd,
      }).catch(ignoreNonFatal('AgentStreamView'));
    }

    // 1. If inside active subshell (su, nested ssh), execute command in subshell PTY
    if (activeSubshellRef.current) {
      const sub = activeSubshellRef.current;
      const trimmed = actualCmd.trim();
      const isExitCmd = trimmed === 'exit' || trimmed === 'logout' || /^exit\s+[0-9]*$/i.test(trimmed);

      const outputBlockId = `output-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      runningExecutionIdRef.current = outputBlockId;
      setIsSubshellPasswordPrompt(false);
      setSubshellPasswordPromptLabel('');
      setSubshellConfirmPrompt(null);
      setIsExecuting(true);
      setShowPendingBar(false);

      const subOutputBlock: StreamBlock = {
        id: outputBlockId,
        type: 'command_output',
        timestamp: Date.now(),
        data: {
          command: actualCmd,
          output: '',
          status: 'running',
          isAiTriggered,
        },
      };

      if (isAiTriggered) {
        const aiPromptBlock: StreamBlock = {
          id: `ai-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: actualCmd,
            promptPrefix: sub.prompt || getFormattedPrompt(),
            isAiIntent: false,
            isAiExecutedCmd: true,
          },
        };
        setBlocks((prev) => [...prev, aiPromptBlock, subOutputBlock]);
      } else {
        setBlocks((prev) => [...prev, subOutputBlock]);
      }

      const hasInteractiveRead =
        /(?:^|[;\n]|&&|\|\|)\s*(?:IFS=\S*\s+)?read(?:\s+|$)/.test(actualCmd) &&
        !actualCmd.includes('<<<');

      const startAbsRow = subshellVtRef.current ? subshellVtRef.current.getAbsoluteCursorRow() : 0;

      await new Promise<void>((resolve) => {
        if (actualCmd.includes('\n')) {
          // Multi-line single compound statement (e.g. `while ... do\n...\ndone`) inside active PTY subshell:
          // Decode via UTF-8 Base64 into a temp script and dot-source (`.`) it in the current shell
          // so variables, cwd, background jobs (`&`), `$!`, `wait`, and interactive `read` all work natively.
          const startMarker = `__AIT_SUB_BEGIN_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}__`;
          const m1 = startMarker.slice(0, 6);
          const m2 = startMarker.slice(6);
          const b64 = utf8ToBase64(actualCmd);
          const wireCmd = ` __ait_f="/tmp/.ait_sub_$$.sh"; printf '%s' '${b64}' | base64 -d > "$__ait_f"; printf '\\n${m1}''${m2}\\n'; . "$__ait_f"; __ait_rc=$?; rm -f "$__ait_f"; (exit $__ait_rc)`;

          currentSubshellCmdRef.current = {
            id: outputBlockId,
            cmd: actualCmd,
            accumulated: '',
            startAbsRow,
            goal,
            isAiTriggered,
            startMarker,
            markerSeen: false,
            preMarkerBuf: '',
            hasInteractiveRead,
            onComplete: resolve,
          };
          invoke('write_pty', { id: sub.id, data: `${wireCmd}\r` }).catch(() => resolve());
        } else {
          currentSubshellCmdRef.current = {
            id: outputBlockId,
            cmd: actualCmd,
            accumulated: '',
            startAbsRow,
            goal,
            isAiTriggered,
            hasInteractiveRead,
            onComplete: resolve,
          };
          invoke('write_pty', { id: sub.id, data: `${actualCmd}\r` }).catch(() => resolve());
        }

        // For bare/promptless `read` inside an active subshell (no `-p` prompt emitted),
        // proactively unlock interactive subshell input if the command is still awaiting stdin after 200ms.
        if (hasInteractiveRead) {
          const readMeta = detectInlineShellRead(actualCmd);
          if (readMeta.isRead && !readMeta.hasPromptFlag) {
            setTimeout(() => {
              if (currentSubshellCmdRef.current?.id === outputBlockId) {
                if (readMeta.isSecret) {
                  setIsSubshellPasswordPrompt(true);
                  setSubshellPasswordPromptLabel('');
                } else {
                  setSubshellConfirmPrompt('> ');
                }
                setIsExecuting(false);
                scheduleInputFocus(20);
              }
            }, 200);
          }
        }

        // For exit/logout: proactively safeguard against hanging subshells by scheduling an exit check
        if (isExitCmd) {
          setTimeout(() => {
            if (activeSubshellRef.current?.id === sub.id) {
              handleSubshellExit();
              invoke('close_pty', { id: sub.id }).catch(ignoreNonFatal('AgentStreamView'));
            }
          }, 600);
        }
      });
      return;
    }

    // Single unified engine rule:
    // - Local PowerShell/Bash/Zsh and non-switch Linux/macOS SSH ALWAYS run on Unified Real PTY
    //   (nested POSIX shells via launch-time Hook, character-level tools like `telnet`/`mysql`/`python`
    //   and `CSI ?1049h` TUIs like `vim`/`htop` on the exact same PTY via NativeCanvas).
    // - Network Switches, Telnet sessions, and Serial COM sessions run on the independent Device Engine.
    // - ZMODEM (`rz`/`sz`) uses the dedicated interactive transfer viewport.
    const isZmodem = /^(rz|sz|rc|zc)\b/i.test(actualCmd.trim());
    if (!isSwitch && isZmodem && (session.type === 'local' || session.type === 'ssh')) {
      launchInteractivePty(actualCmd, true);
      return;
    }

    let useUnifiedPty =
      unifiedPtyActiveRef.current &&
      !isSwitch &&
      (session.type === 'local' || session.type === 'ssh');

    // Lazily ensure local Unified PTY is open (deduplicated & backed off if previously failed)
    if (!useUnifiedPty && session.type === 'local' && !isSwitch) {
      useUnifiedPty = await ensureLocalUnifiedPtyOpen(false);
    }

    const outputBlockId = `output-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    runningExecutionIdRef.current = outputBlockId;

    const promptSnapshot = getFormattedPrompt();
    const newOutputBlock: StreamBlock = {
      id: outputBlockId,
      type: 'command_output',
      timestamp: Date.now(),
      data: {
        command,
        promptPrefix: promptSnapshot,
        output: '',
        status: 'running',
        isAiTriggered,
        fromInteractivePty: useUnifiedPty,
      },
    };

    if (isAiTriggered) {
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
    lastCmdOutcomeRef.current = {
      usedInteractiveCanvas: false,
      exitCode: 0,
      nestingDepth: unifiedNestingDepthRef.current,
    };
    if (useUnifiedPty) {
      setUnifiedActiveCmd(actualCmd);
      setUnifiedPasswordHint(false);
      setUnifiedWaitingForInput(false);
      setManualPasswordMask(false);
      if (isAiTriggered && isAgentActive && (autoReview || aiConfig.agentMode)) {
        pendingAiOuterExecRef.current = {
          execId: outputBlockId,
          command,
          goal: goal || command,
          reviewedOnReplEntry: false,
        };
      }
    }
    // Avoid flashing the waiting badge on quick commands; show only when execution takes >750ms
    const pendingTimer = setTimeout(() => {
      if (!isCancellingRef.current) {
        setShowPendingBar(true);
      }
    }, 750);

    try {
      // Execute command via Unified Real PTY (Local & Linux/macOS SSH) or independent Device Engine (Switches/Telnet/Serial)
      const effectiveCwd = currentCwdRef.current;
      const res: CommandOutputResult & {
        user?: string;
        os_name?: string;
        host_key?: string;
        nesting_depth?: number;
        used_interactive_canvas?: boolean;
        prompt?: string;
      } = useUnifiedPty
        ? await invoke<UnifiedCommandResult>('unified_pty_run_command', {
            sessionId: session.id,
            executionId: outputBlockId,
            command: actualCmd,
            cols: calculateTermCols(),
            rows: calculateTermRows(),
          })
        : await invoke<CommandOutputResult>('execute_session_command', {
            session: remoteSession,
            executionId: outputBlockId,
            command: actualCmd,
            cwd: effectiveCwd && effectiveCwd !== '~' ? effectiveCwd : null,
            termCols: calculateTermCols(),
            isAiTriggered: !!isAiTriggered,
          });
      if (useUnifiedPty) {
        markUnifiedExecFinalized(outputBlockId);
      }

      // Sync updated working directory, remote hostname, active shell user, OS, nesting depth, and per-host history
      const resDepth = typeof res.nesting_depth === 'number' ? res.nesting_depth : unifiedNestingDepthRef.current;
      lastCmdOutcomeRef.current = {
        usedInteractiveCanvas: Boolean(res.used_interactive_canvas),
        exitCode: typeof res.exit_code === 'number' ? res.exit_code : 0,
        nestingDepth: resDepth,
      };
      if (res.cwd) {
        currentCwdRef.current = res.cwd;
        setCurrentCwd(res.cwd);
        syncRootCwdToSftp(res.cwd, useUnifiedPty ? resDepth : 0);
      }
      if (res.user) {
        runtimeUserRef.current = res.user;
        setRuntimeUser(res.user);
      }
      if (res.os_name) {
        setUnifiedOsName(res.os_name);
      }
      if (typeof res.prompt === 'string') {
        const nextP = res.prompt.trim();
        unifiedPromptRef.current = nextP;
        setUnifiedPrompt(nextP);
      }
      if (typeof res.nesting_depth === 'number') {
        unifiedNestingDepthRef.current = res.nesting_depth;
        setUnifiedNestingDepth(res.nesting_depth);
      }
      if (res.host_key) {
        switchActiveHostHistory(res.host_key, res.nesting_depth || 0);
      }
      if (res.hostname && res.hostname.trim() !== '<cr>' && !res.hostname.includes('More') && !res.hostname.startsWith('%')) {
        remoteHostnameRef.current = res.hostname;
        setRemoteHostname(res.hostname);
        if (!res.hostname.includes('@') && (res.hostname.includes('>') || res.hostname.includes(']') || res.hostname.endsWith('#'))) {
          setIsRemoteSwitch(true);
        }
      }

      // Clean device-initiated logout/quit at top-level view (e.g. `<SW> quit` or `Switch> exit`):
      // Close the session gracefully instead of displaying a connection-dropped error banner.
      if (res.stderr === '__ATERMIO_SESSION_EXITED__') {
        isCancellingRef.current = false;
        setShowPendingBar(false);
        setBlocks((prev) => prev.filter((b) => b.id !== outputBlockId));
        if (onCloseSession) {
          onCloseSession();
        }
        return;
      }

      // If cancelled by user, preserve all streamed output (including ping summary on SIGINT) with ^C mark
      if (res.exit_code === 130) {
        isCancellingRef.current = false;
        setShowPendingBar(false);
        const rustOut = (res.stdout || '').replace(/^\r?\n+/, '').trimEnd();
        if (isAutoLogEnabled()) {
          const logText = `[${new Date().toLocaleTimeString()}] $ ${command} (Exit: 130, Cancelled)\n${rustOut}\n`;
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(ignoreNonFatal('AgentStreamView'));
        }
        setBlocks((prev) =>
          prev.map((b) => {
            if (b.id !== outputBlockId) return b;
            const streamOut = (b.data.output || '').replace(/^\r?\n+/, '').replace(/\n?\^C$/, '').trimEnd();
            const completeOut = rustOut.length >= streamOut.length ? rustOut : streamOut;
            const finalOut = isSwitch
              ? completeOut
                  .split('\n')
                  .map((l: string) => cleanPagerLine(l))
                  .filter((l: string) => {
                    const t = l.trim();
                    return (
                      t !== '^C' &&
                      !t.startsWith('^C') &&
                      !isPagerMarker(t)
                    );
                  })
                  .join('\n')
                  .replace(/\n?\^C$/, '')
                  .trimEnd()
              : appendCtrlC(completeOut);

            return {
              ...b,
              data: {
                ...b.data,
                output: finalOut,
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
      let cleanOutput = stripTerminalEscapes(fullOutput, true).replace(/\r\r\n/g, '\n').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^[\r\n]+/, '').trimEnd();
      if (isSwitch) {
        cleanOutput = cleanOutput
          .split('\n')
          .map((l: string) => cleanPagerLine(l))
          .filter((l: string) => {
            const t = l.trim();
            return (
              t !== '^C' &&
              !t.startsWith('^C') &&
              !isPagerMarker(t)
            );
          })
          .join('\n')
          .replace(/\n?\^C$/, '')
          .trimEnd();
      }

      // Sync remote session connection status accurately.
      // IMPORTANT: On Unified Real PTY (`useUnifiedPty === true`), the outer SSH connection is
      // persistent and its lifecycle is tracked deterministically by `unified-pty-exit`.
      // A command exiting with code 255 + `Permission denied (publickey,password)` inside a
      // live Unified PTY is an INNER nested `ssh` command failing auth — NEVER treat it as an
      // outer SSH disconnect or re-prompt the outer host's password!
      if (session.type !== 'local' && !useUnifiedPty) {
        const isSshExit255 = res.exit_code === 255;
        const sshErrText = `${res.stderr || ''}\n${cleanOutput}`;
        const isSshTransportAuthErr =
          isSshExit255 &&
          /(?:permission denied\s*\((?:publickey|password|keyboard-interactive|gssapi)|ssh.*authentication failed|too many authentication failures)/i.test(
            sshErrText
          );
        if (isSshTransportAuthErr) {
          setLoginPromptStage('need_password');
          setRuntimePassword('');
        }
        // Never treat remote command application errors (like curl Connection Refused) as SSH transport disconnect
        const isTransportDropped = isSshExit255 && /(?:connection.*(?:closed|reset|timed out)|network is unreachable|broken pipe)/i.test(res.stderr || '');
        if (isTransportDropped || isSshTransportAuthErr) {
          if (!isPasswordConfiguredRef.current) {
            setRuntimePassword('');
          }
          onUpdateSessionStatus?.('error');
          setDisconnectReason(res.stderr || 'SSH connection dropped');
          hasAppendedTimeoutNoticeRef.current = true;
        } else {
          onUpdateSessionStatus?.('connected');
          setDisconnectReason(null);
          hasAppendedTimeoutNoticeRef.current = false;
        }
      }

      // Suppress empty output blocks on commands with no stdout/stderr (e.g. cd, mkdir, grep/pgrep with 0 matches)
      // while preserving legacy SSH disconnect notices (exit code 255) AND full-screen TUI exit summary cards (`top`/`vim`).
      const hasTuiSummaryCard =
        Boolean(res.used_interactive_canvas) && Boolean(lastCanvasFrameRef.current.trim());
      const isSilentEmptyOutput =
        !cleanOutput.trim() && !hasTuiSummaryCard && (useUnifiedPty || res.exit_code !== 255);

      if (isSilentEmptyOutput) {
        if (isAutoLogEnabled()) {
          const logText = `[${new Date().toLocaleTimeString()}] $ ${command} (Exit: ${res.exit_code}, ${res.duration_ms}ms)\n`;
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(ignoreNonFatal('AgentStreamView'));
        }
        setBlocks((prev) => prev.filter((b) => b.id !== outputBlockId));
        scrollToBottom(true);
        if (activeCopilotExecReqRef.current) {
          const reqId = activeCopilotExecReqRef.current;
          activeCopilotExecReqRef.current = null;
          window.dispatchEvent(
            new CustomEvent('atermio-copilot-exec-state', {
              detail: {
                executionReqId: reqId,
                phase: res.exit_code === 0 ? 'completed' : 'error',
                exitCode: res.exit_code,
                durationMs: res.duration_ms,
                outputPreview: '',
              },
            })
          );
        }
        if (!isAiTriggered || !isAgentActive || (!autoReview && !aiConfig.agentMode)) {
          return;
        }
      }

      if (!cleanOutput.trim()) {
        if (res.exit_code === 255) {
          cleanOutput = '[SSH connection terminated or remote host rejected connection (exit code 255)]';
        } else {
          cleanOutput = '';
        }
      }

      // Network switches (Huawei/H3C/Cisco/Ruijie) do not expose POSIX `$?` exit codes, so
      // `res.exit_code` is commonly 0 even on syntax/command errors (e.g. `% Unrecognized command...`).
      // Promote explicit switch CLI error outputs to failed status so both Layer 1 command
      // correction (`quickFix`) and Layer 2 AI help (`cmd_unrecognized_ask_ai`) trigger reliably.
      const isSwitchCliError =
        isSwitch &&
        (isCommandNotFoundOutput(cleanOutput) ||
          /(?:^|\n)\s*%\s*(?:unrecognized|invalid|ambiguous|incomplete|unknown|wrong|too many|bad command)/i.test(cleanOutput) ||
          /(?:^|\n)\s*error:\s*(?:unrecognized|ambiguous|incomplete|wrong parameter|too many parameters|invalid)/i.test(cleanOutput) ||
          /(?:^|\n)\s*ssh:\s*unknown host or wrong ip address/i.test(cleanOutput));
      const isPowerShellCliError =
        session.type === 'local' &&
        unifiedNestingDepth === 0 &&
        (/(?:^|\n)\s*\+\s*CategoryInfo\s*:/i.test(cleanOutput) ||
          /(?:^|\n)\s*\+\s*FullyQualifiedErrorId\s*:/i.test(cleanOutput) ||
          isCommandNotFoundOutput(cleanOutput, false));
      const rawEffectiveExitCode =
        res.exit_code !== 0 ? res.exit_code : isSwitchCliError || isPowerShellCliError ? 1 : 0;
      const effectiveExitCode =
        rawEffectiveExitCode !== 0 &&
        !isSwitchCliError &&
        !isPowerShellCliError &&
        isNonErrorNonZeroExit(command, rawEffectiveExitCode, cleanOutput, Boolean(res.used_interactive_canvas))
          ? 0
          : rawEffectiveExitCode;

      // Compute zero-latency Layer 1 `thefuck`-style command fix suggestion on errors
      const quickFix = suggestCommandFix(command, cleanOutput, effectiveExitCode, {
        isSwitch,
        sessionType: session.type,
        history: historyRef.current,
        currentUser: runtimeUser || session.user,
      });

      // Update command output result
      const canvasLastFrame = lastCanvasFrameRef.current;
      lastCanvasFrameRef.current = '';
      setBlocks((prev) =>
        prev.map((b) => {
          if (b.id !== outputBlockId) return b;
          if (b.data.status === 'cancelled') return b;
          // Full-screen TUI exit summary card (program, duration, exit code, last visible frame)
          const tuiSummary =
            res.used_interactive_canvas && !b.data.replHeader && canvasLastFrame.trim()
              ? {
                  program: (command.trim().split(/\s+/)[0] || '').replace(/^.*[\\/]/, ''),
                  durationMs: res.duration_ms,
                  exitCode: effectiveExitCode,
                  lastFrame: canvasLastFrame,
                }
              : undefined;
          return {
            ...b,
            data: {
              ...b.data,
              output: cleanOutput,
              status: effectiveExitCode === 0 ? 'success' : 'error',
              exitCode: effectiveExitCode,
              durationMs: res.duration_ms,
              quickFix: b.data.replHeader ? undefined : quickFix,
              ...(tuiSummary ? { tuiSummary } : {}),
            },
          };
        })
      );

      // Scroll to bottom upon command completion
      scrollToBottom(true);

      if (isAutoLogEnabled()) {
        const logText = `[${new Date().toLocaleTimeString()}] $ ${command} (Exit: ${effectiveExitCode}, ${res.duration_ms}ms)\n${cleanOutput}\n`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(ignoreNonFatal('AgentStreamView'));
      }

      // Forward Agent/Shell block command + output + chapter marker into active vector recording (no-op if not recording)
      invoke('record_session_chunk', {
        sessionId: session.id,
        text: `\x1b[33m❯ ${command}\x1b[0m\r\n${cleanOutput}${cleanOutput.endsWith('\n') ? '' : '\r\n'}\x1b[90m[exit ${effectiveExitCode} · ${res.duration_ms}ms]\x1b[0m\r\n`,
        markerKind: effectiveExitCode === 0 ? 'cmd' : 'error',
        markerLabel: command.slice(0, 120),
      }).catch(ignoreNonFatal('AgentStreamView'));

      if (activeCopilotExecReqRef.current) {
        const reqId = activeCopilotExecReqRef.current;
        activeCopilotExecReqRef.current = null;
        window.dispatchEvent(
          new CustomEvent('atermio-copilot-exec-state', {
            detail: {
              executionReqId: reqId,
              phase: effectiveExitCode === 0 ? 'completed' : 'error',
              exitCode: effectiveExitCode,
              durationMs: res.duration_ms,
              outputPreview: stripTerminalEscapes(cleanOutput, false).slice(0, 800),
            },
          })
        );
      }

      // AI review triggered for AI tasks or automated troubleshooting
      // Standard shell commands do not trigger AI review. Skip if already reviewed immediately upon entering Smart REPL.
      const alreadyReviewedOnReplEntry =
        pendingAiOuterExecRef.current?.execId === outputBlockId &&
        pendingAiOuterExecRef.current.reviewedOnReplEntry;
      if (pendingAiOuterExecRef.current?.execId === outputBlockId) {
        pendingAiOuterExecRef.current = null;
      }
      if (isAiTriggered && isAgentActive && (autoReview || aiConfig.agentMode) && !alreadyReviewedOnReplEntry) {
        await triggerAiReview(cleanOutput, command, goal, undefined, effectiveExitCode);
      }
    } catch (cmdErr) {
      lastCmdOutcomeRef.current = {
        usedInteractiveCanvas: false,
        exitCode: 1,
        nestingDepth: unifiedNestingDepthRef.current,
      };
      const errStr = String(cmdErr);
      if (isAutoLogEnabled()) {
        const logText = `[${new Date().toLocaleTimeString()}] $ ${command} (Error)\n${errStr}\n`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(ignoreNonFatal('AgentStreamView'));
      }
      invoke('record_session_chunk', {
        sessionId: session.id,
        text: `\x1b[33m❯ ${command}\x1b[0m\r\n\x1b[31m${errStr}\x1b[0m\r\n`,
        markerKind: 'error',
        markerLabel: `${command.slice(0, 100)} (Error)`,
      }).catch(ignoreNonFatal('AgentStreamView'));
      const isConnectionDropped =
        /timed out or disconnected|connection.*(?:closed|reset)|broken pipe|network is unreachable|channel disconnected|failed to open serial port|无法打开串口|serial port .* disconnected|device session disconnected|device removed|系统找不到指定的文件/i.test(errStr);
      if (session.type !== 'local' && isConnectionDropped) {
        if (!isPasswordConfiguredRef.current) {
          setRuntimePassword('');
        }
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
                  output: isConnectionDropped
                    ? b.data.output
                      ? `${b.data.output}\n${t('session_timeout_disconnected')}${errStr}`
                      : `${t('session_timeout_disconnected')}${errStr}`
                    : b.data.output
                      ? `${b.data.output}\n${errStr}`
                      : errStr,
                  status: 'error',
                },
              }
            : b
        )
      );
      scrollToBottom(true);
      if (activeCopilotExecReqRef.current) {
        const reqId = activeCopilotExecReqRef.current;
        activeCopilotExecReqRef.current = null;
        window.dispatchEvent(
          new CustomEvent('atermio-copilot-exec-state', {
            detail: {
              executionReqId: reqId,
              phase: 'error',
              exitCode: 1,
              outputPreview: errStr.slice(0, 600),
            },
          })
        );
      }
    } finally {
      if (useUnifiedPty) {
        markUnifiedExecFinalized(outputBlockId);
      }
      clearTimeout(pendingTimer);
      setShowPendingBar(false);
      setIsExecuting(false);
      setUnifiedActiveCmd('');
      setUnifiedPasswordHint(false);
      setUnifiedWaitingForInput(false);
      setManualPasswordMask(false);
      setUnifiedAltScreen((prev) => ({ active: false, openId: prev.openId || 0 }));
      setReplSession(null);
      setShellOfferPrompt(null);
      if (pendingAiOuterExecRef.current?.execId === outputBlockId) {
        pendingAiOuterExecRef.current = null;
      }
      runningExecutionIdRef.current = null;
      requestAnimationFrame(() => {
        scrollToBottom(true);
        if (isEffectivelyActiveRef.current) {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }
      });
    }
  };
  executeCommandRef.current = executeCommand;

  // Submit input (supports custom text and force AI trigger)
  const handleSubmit = async (overrideText?: string, forceAi?: boolean) => {
    if (isInputDisabled) return;

    // Smart REPL idle at its prompt: statements become their own blocks; natural language goes to the AI
    // (which generates statements for this client); everything else is sent verbatim (never rewritten).
    if (isReplIdle && replSessionRef.current) {
      const replNow = replSessionRef.current;
      const rawRepl = overrideText !== undefined ? overrideText : input;
      const trimmedRepl = rawRepl.trim();
      const { skill: replSkill } = resolveSlashSkillFromInput(trimmedRepl, savedSkills);
      const explicitReplAi =
        /^[@\/]ai(?:\s|$)/i.test(trimmedRepl) ||
        /^\?\s+/i.test(trimmedRepl) ||
        Boolean(replSkill) ||
        (isAgentActive && pendingAttachments.length > 0);
      const routeOverride = intentRouteOverride;
      const replSubCli = replDialectToSubCli(replNow.dialect);
      const wantsAi =
        Boolean(trimmedRepl) &&
        !replNow.inContinuation &&
        (forceAi ||
          explicitReplAi ||
          (isAgentActive && routeOverride === 'force_ai') ||
          (isAgentActive &&
            routeOverride !== 'force_cli' &&
            resolveEffectiveAiIntent(trimmedRepl, session.type, isSwitch, replSubCli)));
      // Persist any manual CLI / AI toggle so next execution recalls this intent automatically
      if (isAgentActive && trimmedRepl && !explicitReplAi && routeOverride !== 'auto') {
        recordLearnedIntentRoute(
          trimmedRepl,
          routeOverride === 'force_ai' ? 'ai' : 'cli',
          isSwitch,
          replSubCli
        );
      }
      if (!wantsAi) {
        if (routeOverride !== 'auto') setIntentRouteOverride('auto');
        setInput('');
        if (inputRef.current && inputRef.current.tagName === 'TEXTAREA') {
          inputRef.current.style.height = 'auto';
        }
        await executeReplStatement(rawRepl.replace(/\s+$/, ''), trimmedRepl, false, 'user');
        return;
      }
      // AI intent: continue through the standard AI plan flow (environment is REPL-aware)
      forceAi = true;
    }

    // Unified Real PTY live Stdin Passthrough: forward input straight to the running PTY process
    // (real PTY handles echo on/off natively so passwords stay secret and read/scripts never deadlock!)
    if (isUnifiedStdinPassthrough) {
      const enteredVal = overrideText !== undefined ? overrideText : input;
      setInput('');
      if (inputRef.current && inputRef.current.tagName === 'TEXTAREA') {
        inputRef.current.style.height = 'auto';
      }
      invoke('unified_pty_write_stdin', {
        sessionId: session.id,
        data: `${enteredVal}\r`,
      }).catch((err) => console.error('Unified PTY stdin write error:', err));
      scrollToBottom(true);
      return;
    }

    // Interactive input forwarding during running command (e.g. vncpasswd, passwd, dnf [y/N], switch save [Y/N])
    if (isExecuting && isInteractivePromptWaiting) {
      const enteredVal = overrideText !== undefined ? overrideText : input;
      const isPasswordAnswer = interactivePromptInfo?.type === 'password';
      // On strict no-default switch confirmations (e.g. H3C/Huawei `[Y/N]:`), ignore empty Enter
      // so the device does not repeatedly re-prompt the identical `[Y/N]:` line when user has not typed y/n yet.
      if (
        interactivePromptInfo?.type === 'confirm' &&
        !enteredVal.trim() &&
        confirmPromptRequiresExplicitChoice(interactivePromptInfo.prompt)
      ) {
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      setInput('');
      // Visually display user's typed confirmation/input (e.g. 'y' or Enter) in the running command terminal output,
      // while NEVER echoing password answers in plaintext.
      const runningBlock = blocks.slice().reverse().find((b) => b.type === 'command_output' && b.data.status === 'running');
      if (runningBlock) {
        const textToAppend = isPasswordAnswer ? '\n' : enteredVal ? `${enteredVal}\n` : '\n';
        setBlocks((prev) =>
          prev.map((b) => {
            if (b.id !== runningBlock.id || b.type !== 'command_output') return b;
            const curOut = b.data.output || '';
            const sep = !isPasswordAnswer && (curOut.endsWith(':') || curOut.endsWith('?')) ? ' ' : '';
            return {
              ...b,
              data: {
                ...b.data,
                output: `${curOut}${sep}${textToAppend}`,
                awaitingInlinePrompt: false,
              },
            };
          })
        );
      }
      if (activeSubshellRef.current) {
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${enteredVal}\r` }).catch(ignoreNonFatal('AgentStreamView'));
      } else if (session.type === 'telnet' || isSwitch || session.type === 'ssh') {
        invoke('send_telnet_input', { sessionId: session.id, input: `${enteredVal}\r` }).catch(ignoreNonFatal('AgentStreamView'));
      }
      scrollToBottom(true);
      return;
    }

    // Interactive device setup wizard / confirm stage (e.g. Cisco "--- System Configuration Dialog --- [yes/no]:")
    if (loginPromptStage === 'need_setup_input') {
      const enteredSetup = (overrideText !== undefined ? overrideText : input).trim();
      setInput('');
      const promptPrefix = setupPromptLabel || getFormattedPrompt() || '> ';
      setBlocks((prev) => [
        ...prev,
        {
          id: `device-setup-ans-${Date.now()}`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: enteredSetup,
            promptPrefix,
            isAiIntent: false,
          },
        },
      ]);
      scrollToBottom(true);
      setLoginPromptStage('authenticating');

      try {
        const authRes = await invoke<{
          output?: string;
          is_logged_in?: boolean;
          prompt?: string;
          needs_password?: boolean;
          needs_user?: boolean;
          interactive_prompt?: string;
          error?: string;
        }>('send_telnet_login_credential', {
          sessionId: session.id,
          inputText: enteredSetup,
          stage: 'setup',
          language: lang,
        });

        if (authRes?.output && authRes.output.trim()) {
          setBlocks((prev) => [
            ...prev,
            {
              id: `device-setup-out-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: '',
                output: authRes.output,
                status: 'info',
              },
            },
          ]);
        }

        if (authRes?.is_logged_in) {
          if (authRes.prompt) {
            setRemoteHostname(authRes.prompt);
          }
          onUpdateSessionStatus?.('connected');
          setLoginPromptStage('idle');
          setSetupPromptLabel('');
          setReconnectTrigger((prev) => prev + 1);

          const isSerial = session.type === 'serial';
          const targetStr = isSerial
            ? `${session.serialPort || 'COM1'} @ ${session.baudRate || 9600} bps (${session.dataBits || 8}-${(session.parity || 'none')[0].toUpperCase()}-${session.stopBits || 1})`
            : `${session.host || '127.0.0.1'}:${session.port || 23}`;
          setBlocks((prev) => [
            ...prev,
            {
              id: `device-ready-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: '',
                output: `[${isSerial ? 'SERIAL' : 'TELNET'} SESSION ESTABLISHED] Ready | Target: ${targetStr}`,
                bannerInfo: {
                  protocol: isSerial ? 'Serial' : 'Telnet',
                  target: targetStr,
                  hostname: (authRes.prompt || '').replace(/^[<\[\s]+|[>\]#$:\s]+$/g, '') || (isSerial ? session.serialPort || 'COM1' : session.host || 'Switch'),
                  osInfo: isSerial ? 'UART / RS-232 Console' : 'Telnet Remote Appliance',
                  isReconnect: false,
                },
                status: 'success',
              },
            },
          ]);
          scrollToBottom(true);
        } else if (authRes?.needs_password) {
          setSetupPromptLabel(authRes.interactive_prompt || 'Password: ');
          setLoginPromptStage('need_password');
        } else if (authRes?.interactive_prompt) {
          setSetupPromptLabel(authRes.interactive_prompt);
          setLoginPromptStage('need_setup_input');
        } else {
          // Allow user to continue typing or press Enter to wake prompt
          setLoginPromptStage('need_setup_input');
        }
        scheduleInputFocus(50, true);
      } catch (err: unknown) {
        const errMsg = getErrorMessage(err);
        setBlocks((prev) => [
          ...prev,
          {
            id: `device-setup-err-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: errMsg,
              status: 'error',
            },
          },
        ]);
        setLoginPromptStage('need_setup_input');
      }
      return;
    }

    // Interactive login: username input stage
    if (loginPromptStage === 'need_user') {
      const enteredUser = (overrideText !== undefined ? overrideText : input).trim();
      if (!enteredUser && session.type !== 'telnet' && session.type !== 'serial') return;
      setInput('');
      setRuntimeUser(enteredUser);

      if (session.type === 'telnet' || session.type === 'serial') {
        const promptPrefix = getFormattedPrompt() || 'login: ';
        setBlocks((prev) => [
          ...prev,
          {
            id: `telnet-user-prompt-${Date.now()}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: enteredUser,
              promptPrefix: promptPrefix,
              isAiIntent: false,
            },
          },
        ]);
        scrollToBottom(true);
        setLoginPromptStage('authenticating');

        try {
          const authRes = await invoke<{
          output?: string;
          is_logged_in?: boolean;
          prompt?: string;
          needs_password?: boolean;
          needs_user?: boolean;
          interactive_prompt?: string;
          error?: string;
        }>('send_telnet_login_credential', {
            sessionId: session.id,
            inputText: enteredUser,
            stage: 'user',
            language: lang,
          });

          if (authRes?.output && authRes.output.trim() && !authRes?.needs_password) {
            setBlocks((prev) => [
              ...prev,
              {
                id: `telnet-out-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: authRes.output,
                  status: 'info',
                },
              },
            ]);
          }

          if (authRes?.is_logged_in) {
            if (authRes.prompt) {
              setRemoteHostname(authRes.prompt);
            }
            onUpdateSessionStatus?.('connected');
            onUpdateSessionCredentials?.(enteredUser, runtimePassword || session.password || '');
            setLoginPromptStage('idle');
            setReconnectTrigger((prev) => prev + 1);

            const targetStr = `${enteredUser ? `${enteredUser}@` : ''}${session.host || '127.0.0.1'}:${session.port || 23}`;
            setBlocks((prev) => [
              ...prev,
              {
                id: `connected-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: `[TELNET SESSION ESTABLISHED] Remote terminal session ready | Target: ${targetStr}`,
                  bannerInfo: {
                    protocol: 'Telnet',
                    target: targetStr,
                    hostname: authRes.prompt || session.host || 'Remote Host',
                    osInfo: 'Telnet Remote Appliance',
                    isReconnect: false,
                  },
                  status: 'success',
                },
              },
            ]);
            scrollToBottom(true);
          } else if (authRes?.needs_password) {
            setSetupPromptLabel(authRes.interactive_prompt || 'Password: ');
            setLoginPromptStage('need_password');
            scheduleInputFocus(50);
          } else if (authRes?.interactive_prompt) {
            setSetupPromptLabel(authRes.interactive_prompt);
            setLoginPromptStage('need_setup_input');
            scheduleInputFocus(50);
          } else if (authRes?.error) {
            setBlocks((prev) => [
              ...prev,
              {
                id: `telnet-err-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: authRes.error,
                  status: 'error',
                },
              },
            ]);
            setLoginPromptStage('need_user');
            scheduleInputFocus(50);
          } else {
            setLoginPromptStage('need_password');
            scheduleInputFocus(50);
          }
        } catch (err: unknown) {
          const errMsg = getErrorMessage(err);
          setBlocks((prev) => [
            ...prev,
            {
              id: `telnet-err-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: '',
                output: errMsg,
                status: 'error',
              },
            },
          ]);
          setLoginPromptStage('need_user');
        }
        return;
      }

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
      onUpdateSessionCredentials?.(enteredUser, runtimePassword || session.password || '');

      const needsPass = session.authType !== 'key' && !runtimePassword && !session.password;
      if (needsPass) {
        setLoginPromptStage('need_password');
        scheduleInputFocus(30);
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
      authAbortedRef.current = false;

      if (session.type === 'telnet' || session.type === 'serial') {
        const promptPrefix = getFormattedPrompt() || 'Password: ';
        setBlocks((prev) => [
          ...prev,
          {
            id: `telnet-pass-prompt-${Date.now()}`,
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

        try {
          const authRes = await invoke<{
          output?: string;
          is_logged_in?: boolean;
          prompt?: string;
          needs_password?: boolean;
          needs_user?: boolean;
          interactive_prompt?: string;
          error?: string;
        }>('send_telnet_login_credential', {
            sessionId: session.id,
            inputText: enteredPass,
            stage: 'password',
            language: lang,
          });

          if (authRes?.output && authRes.output.trim()) {
            setBlocks((prev) => [
              ...prev,
              {
                id: `telnet-out-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: authRes.output,
                  status: 'info',
                },
              },
            ]);
          }

          if (authRes?.is_logged_in) {
            if (authRes.prompt) {
              setRemoteHostname(authRes.prompt);
            }
            onUpdateSessionStatus?.('connected');
            onUpdateSessionCredentials?.(runtimeUser || session.user || '', enteredPass);
            setRuntimePassword(enteredPass);
            authRetryCountRef.current = 0;
            authAbortedRef.current = false;
            setLoginPromptStage('idle');
            setSetupPromptLabel('');
            setReconnectTrigger((prev) => prev + 1);

            const isSerial = session.type === 'serial';
            const userStr = runtimeUser || session.user;
            const targetStr = isSerial
              ? `${session.serialPort || 'COM1'} @ ${session.baudRate || 9600} bps (${session.dataBits || 8}-${(session.parity || 'none')[0].toUpperCase()}-${session.stopBits || 1})`
              : `${userStr ? `${userStr}@` : ''}${session.host || '127.0.0.1'}:${session.port || 23}`;
            setBlocks((prev) => [
              ...prev,
              {
                id: `connected-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: `[${isSerial ? 'SERIAL' : 'TELNET'} SESSION ESTABLISHED] Remote terminal session ready | Target: ${targetStr}`,
                  bannerInfo: {
                    protocol: isSerial ? 'Serial' : 'Telnet',
                    target: targetStr,
                    hostname: (authRes.prompt || '').replace(/^[<\[\s]+|[>\]#$:\s]+$/g, '') || (isSerial ? session.serialPort || 'COM1' : session.host || 'Remote Host'),
                    osInfo: isSerial ? 'UART / RS-232 Console' : 'Telnet Remote Appliance',
                    isReconnect: false,
                  },
                  status: 'success',
                },
              },
            ]);
            scrollToBottom(true);
          } else if (authRes?.interactive_prompt && !authRes?.needs_password) {
            setSetupPromptLabel(authRes.interactive_prompt);
            setLoginPromptStage('need_setup_input');
            scheduleInputFocus(50);
          } else {
            authRetryCountRef.current += 1;
            if (authRetryCountRef.current < MAX_AUTH_RETRIES) {
              const errOutput = authRes?.error || t('auth_failed_retry');
              setBlocks((prev) => [
                ...prev,
                {
                  id: `telnet-err-${Date.now()}`,
                  type: 'command_output',
                  timestamp: Date.now(),
                  data: {
                    command: '',
                    output: errOutput,
                    status: 'error',
                  },
                },
              ]);
              setLoginPromptStage(session.user ? 'need_password' : 'need_user');
              scheduleInputFocus(50);
            } else {
              authRetryCountRef.current = 0;
              authAbortedRef.current = true;
              setRuntimePassword('');
              setLoginPromptStage('idle');
              const finalErr = authRes?.error || t('auth_max_retries_exceeded');
              setDisconnectReason(finalErr);
              onUpdateSessionStatus?.('error');
              setBlocks((prev) => [
                ...prev,
                {
                  id: `telnet-max-${Date.now()}`,
                  type: 'command_output',
                  timestamp: Date.now(),
                  data: {
                    command: '',
                    output: `${finalErr}\n${t('auth_max_retries_exceeded')}`,
                    status: 'error',
                  },
                },
              ]);
            }
          }
        } catch (err: unknown) {
          const errMsg = getErrorMessage(err);
          authRetryCountRef.current += 1;
          if (authRetryCountRef.current < MAX_AUTH_RETRIES) {
            setBlocks((prev) => [
              ...prev,
              {
                id: `telnet-err-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: errMsg,
                  status: 'error',
                },
              },
            ]);
            setLoginPromptStage('need_password');
          } else {
            authRetryCountRef.current = 0;
            setLoginPromptStage('idle');
            setDisconnectReason(errMsg);
            onUpdateSessionStatus?.('error');
            setBlocks((prev) => [
              ...prev,
              {
                id: `telnet-max-${Date.now()}`,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  command: '',
                  output: `${errMsg}\n${t('auth_max_retries_exceeded')}`,
                  status: 'error',
                },
              },
            ]);
          }
        }
        return;
      }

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

    // Interactive SSH 2FA verification code input stage
    if (loginPromptStage === 'need_totp') {
      const enteredOtp = (overrideText !== undefined ? overrideText : input)
        .replace(/\s+/g, '')
        .trim();
      if (!enteredOtp) {
        scheduleInputFocus(0);
        return;
      }
      const promptPrefix = `${(setupPromptLabel || 'Verification code:').trim()} `;
      setInput('');
      setTotpChallenge(null);
      authAbortedRef.current = false;
      setBlocks((prev) => [
        ...prev,
        {
          id: `login-totp-${Date.now()}`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: '•'.repeat(Math.min(Math.max(enteredOtp.length, 6), 8)),
            promptPrefix,
            isAiIntent: false,
          },
        },
      ]);
      scrollToBottom(true);
      setLoginPromptStage('authenticating');
      const creds = pendingTotpCredsRef.current || {
        user: runtimeUser || session.user || 'root',
        pass: runtimePassword || session.password || '',
        isReconnect: false,
      };
      if (creds.isReconnect) {
        void handleManualReconnect(enteredOtp);
      } else {
        void connectWithCredentials(creds.user, creds.pass, enteredOtp);
      }
      return;
    }

    const raw = (overrideText !== undefined ? overrideText : input)
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .trim();
    const promptSnapshot = getFormattedPrompt();

    // Handling commands / password within active background subshells (su, nested ssh, etc.)
    if (activeSubshellRef.current) {
      if (isSubshellPasswordPrompt) {
        const enteredPass = overrideText !== undefined ? overrideText : input;
        setInput('');
        setIsSubshellPasswordPrompt(false);
        setSubshellPasswordPromptLabel('');
        setIsExecuting(true);
        if (currentSubshellCmdRef.current) {
          currentSubshellCmdRef.current.accumulated += '\n';
        }
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${enteredPass}\r` }).catch(ignoreNonFatal('AgentStreamView'));
        return;
      }

      if (subshellConfirmPrompt) {
        const enteredVal = (overrideText !== undefined ? overrideText : input).trim();
        setInput('');
        setSubshellConfirmPrompt(null);
        setIsExecuting(true);
        if (currentSubshellCmdRef.current) {
          currentSubshellCmdRef.current.accumulated += `${enteredVal ? ` ${enteredVal}` : ''}\n`;
          const cmdBlockId = currentSubshellCmdRef.current.id;
          const vt = subshellVtRef.current;
          const partialClean = vt
            ? cleanSubshellVtLines(
                vt.extractLogicalLinesSince(currentSubshellCmdRef.current.startAbsRow ?? 0, { preserveColors: true }),
                currentSubshellCmdRef.current.cmd
              )
            : cleanSubshellStreamText(
                currentSubshellCmdRef.current.accumulated,
                currentSubshellCmdRef.current.cmd
              );
          setBlocks((prev) =>
            prev.map((b) =>
              b.id === cmdBlockId ? { ...b, data: { ...b.data, output: partialClean } } : b
            )
          );
        } else {
          const confirmBlock: StreamBlock = {
            id: `confirm-prompt-${Date.now()}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: enteredVal,
              promptPrefix: subshellConfirmPrompt,
              isAiIntent: false,
            },
          };
          setBlocks((prev) => [...prev, confirmBlock]);
        }
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${enteredVal}\r` }).catch(ignoreNonFatal('AgentStreamView'));
        return;
      }

      if (/^(exit|logout)\b/i.test(raw)) {
        setInput('');
        setActiveTabCandidates([]);
        if (historyRef.current[historyRef.current.length - 1] !== raw) {
          historyRef.current.push(raw);
        }
        historyIndexRef.current = historyRef.current.length;
        const exitBlock: StreamBlock = {
          id: `user-prompt-${Date.now()}`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: raw,
            promptPrefix: promptSnapshot,
            isAiIntent: false,
          },
        };
        setBlocks((prev) => [...prev, exitBlock]);
        if (isAutoLogEnabled()) {
          const promptTag = promptSnapshot.trim();
          const logText = `[${new Date().toLocaleTimeString()}] ${promptTag ? `${promptTag} ` : ''}$ ${raw}\n`;
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(ignoreNonFatal('AgentStreamView'));
        }
        setIsExecuting(true);
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${raw}\r` }).catch(ignoreNonFatal('AgentStreamView'));
        return;
      }

      if (/^(clear|cls)\b/i.test(raw)) {
        setInput('');
        setActiveTabCandidates([]);
        setBlocks([]);
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${raw}\r` }).catch(ignoreNonFatal('AgentStreamView'));
        return;
      }

      if (!raw) {
        setInput('');
        setActiveTabCandidates([]);
        const promptPrefix = activeSubshellRef.current.prompt || promptSnapshot;
        setBlocks((prev) => [
          ...prev,
          {
            id: `empty-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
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
        invoke('write_pty', { id: activeSubshellRef.current.id, data: '\r' }).catch(ignoreNonFatal('AgentStreamView'));
        return;
      }
    }

    // Standard terminal clear command (clear / cls)
    // Note: `exit`/`logout` is NEVER intercepted on the frontend — it always flows to the real PTY
    // so nested shells (`su`, `ssh`, `docker exec`) pop cleanly and only root PTY EOF closes the tab.
    if (/^(clear|cls)\b/i.test(raw)) {
      setInput('');
      setActiveTabCandidates([]);
      if (historyRef.current[historyRef.current.length - 1] !== raw) {
        historyRef.current.push(raw);
      }
      historyIndexRef.current = historyRef.current.length;
      handleClearHistory();
      return;
    }

    // `thefuck`-style instant command correction (`fuck` / `fix` bare command)
    if (/^(?:fuck|fix)$/i.test(raw) && !activeSubshellRef.current) {
      setInput('');
      setActiveTabCandidates([]);
      const fixPromptId = `fix-prompt-${Date.now()}`;
      setBlocks((prev) => [
        ...prev,
        {
          id: fixPromptId,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: raw,
            promptPrefix: promptSnapshot,
            isAiIntent: false,
          },
        },
      ]);

      const lastFailed = [...blocks]
        .reverse()
        .find(
          (b) =>
            b.type === 'command_output' &&
            Boolean(b.data.command?.trim()) &&
            !/^(?:fuck|fix)$/i.test(String(b.data.command || '').trim()) &&
            (b.data.status === 'error' || Boolean(b.data.quickFix))
        );

      if (!lastFailed) {
        setBlocks((prev) => [
          ...prev,
          {
            id: `fix-info-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: raw,
              output: t('fix_cmd_no_failed'),
              status: 'info',
            },
          },
        ]);
        scrollToBottom(true);
        return;
      }

      const failedCmd = String(lastFailed.data.command || '').trim();
      const failedOut = String(lastFailed.data.output || '');
      const failedEc = typeof lastFailed.data.exitCode === 'number' ? lastFailed.data.exitCode : 1;
      const fix: CommandFixSuggestion | null =
        lastFailed.data.quickFix ||
        suggestCommandFix(failedCmd, failedOut, failedEc, {
          isSwitch,
          sessionType: session.type,
          history: historyRef.current,
        });

      if (fix) {
        const canAutoRun = fix.riskLevel === 'safe' && approvalMode !== 'manual';
        if (canAutoRun) {
          setBlocks((prev) =>
            prev.map((b) =>
              b.id === lastFailed.id ? { ...b, data: { ...b.data, quickFixApplied: true } } : b
            )
          );
          setBlocks((prev) => [
            ...prev,
            {
              id: `fix-applied-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: raw,
                output: t('fix_cmd_auto_applied')
                  .replace('{from}', failedCmd)
                  .replace('{to}', fix.correctedCommand),
                status: 'info',
              },
            },
          ]);
          scrollToBottom(true);
          if (isSwitch && fix.correctedCommand.endsWith('?')) {
            handleSubmit(fix.correctedCommand, false);
          } else {
            setBlocks((prev) => [
              ...prev,
              {
                id: `fix-exec-prompt-${Date.now()}`,
                type: 'user_prompt',
                timestamp: Date.now(),
                data: {
                  promptText: fix.correctedCommand,
                  promptPrefix: promptSnapshot,
                  isAiIntent: false,
                },
              },
            ]);
            executeCommand(fix.correctedCommand, '', false);
          }
        } else {
          // Caution or manual approval mode: fill into input box for explicit operator confirmation
          setInput(fix.correctedCommand);
          const reviewMsg =
            fix.riskLevel !== 'safe'
              ? t('fix_cmd_risky_fill').replace('{cmd}', fix.correctedCommand)
              : t('fix_cmd_manual_mode_fill').replace('{cmd}', fix.correctedCommand);
          setBlocks((prev) => [
            ...prev,
            {
              id: `fix-review-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: raw,
                output: reviewMsg,
                status: 'info',
              },
            },
          ]);
          setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 20);
          scrollToBottom(true);
        }
        return;
      }

      // Layer 2 fallback: escalate unrule-matched failure to AI diagnosis when AI is enabled
      if (aiConfig.enabled) {
        const diagQuery = t('ask_ai_diagnose_command_error').replace('{cmd}', failedCmd);
        handleSubmit(diagQuery, true);
        return;
      }

      setBlocks((prev) => [
        ...prev,
        {
          id: `fix-none-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: raw,
            output: t('fix_cmd_no_rule'),
            status: 'info',
          },
        },
      ]);
      scrollToBottom(true);
      return;
    }

    // Reset user scroll lock when executing new command
    resetScrollLock();

    // Advance prompt line on empty Enter key press (and send wakeup CR on Serial / Telnet consoles)
    if (!raw) {
      if (pendingAttachments.length > 0 && aiConfig.enabled) {
        await handleSubmit(t('ai_attachment_default_prompt'), true);
        return;
      }
      setInput('');
      if (inputRef.current) {
        inputRef.current.style.height = 'auto';
      }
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
      // Transmit raw wakeup CR over Serial when no prompt has been discovered yet OR when
      // the device console is sitting at a "Press RETURN to get started." / "con0 is now available" banner.
      const lastBlockOut = (blocks[blocks.length - 1]?.data?.output || '').toLowerCase();
      const needsSerialWakeup =
        !remoteHostname ||
        lastBlockOut.includes('press return') ||
        lastBlockOut.includes('press any key') ||
        lastBlockOut.includes('con0 is now available');
      if (session.type === 'serial' && needsSerialWakeup) {
        invoke('send_telnet_input', { sessionId: session.id, input: '\r' }).catch(ignoreNonFatal('AgentStreamView'));
      }
      if (session.type === 'ssh' && !isSwitch && hasSshBgJobsRef.current) {
        invoke<{ output: string; has_remaining: boolean }>('reap_ssh_background_jobs', {
          sessionId: session.id,
        })
          .then((res) => {
            const rem = Boolean(res?.has_remaining);
            hasSshBgJobsRef.current = rem;
            setHasSshBgJobs(rem);
            const txt = (res?.output || '').trimEnd();
            if (txt) {
              setBlocks((prev) => [
                ...prev,
                {
                  id: `bg-reap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  type: 'command_output',
                  timestamp: Date.now(),
                  data: {
                    command: '',
                    output: txt,
                    status: /\]\+\s+Exit\s+[1-9]/.test(txt) ? 'error' : 'info',
                  },
                },
              ]);
              scrollToBottom(true);
            }
          })
          .catch(ignoreNonFatal('AgentStreamView'));
      }
      scrollToBottom(true);
      return;
    }

    setInput('');
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
    }
    setActiveTabCandidates([]);
    const promptBlockId = `prompt-${Date.now()}`;

    // If a switch help probe is actively running, wait briefly for it to finish resetting the device line
    if (isSwitch && isProbingHelpRef.current) {
      let waitCount = 0;
      while (isProbingHelpRef.current && waitCount < 10) {
        await new Promise((r) => setTimeout(r, 40));
        waitCount++;
      }
    }

    // Resolve custom `/slash-skill` trigger if present
    const { skill: matchedSkill, remainingPrompt: skillStrippedPrompt } = resolveSlashSkillFromInput(
      raw,
      savedSkills
    );

    // Support @ai /ai, ?, /slash-skills, pending multimodal attachments, and deterministic route override
    const activeSubCliKind = replSessionRef.current
      ? replDialectToSubCli(replSessionRef.current.dialect)
      : detectSubCliKind(
          activeSubshellRef.current?.command || '',
          activeSubshellRef.current?.prompt || ''
        );
    const isExplicitAi = /^[@\/]ai(?:\s|$)/i.test(raw) || /^\?\s+/i.test(raw) || Boolean(matchedSkill) || pendingAttachments.length > 0;
    const isNaturalQuestion =
      isAgentActive && resolveEffectiveAiIntent(raw, session.type, isSwitch, activeSubCliKind);
    const isAi =
      forceAi ||
      isExplicitAi ||
      (intentRouteOverride === 'force_ai'
        ? true
        : intentRouteOverride === 'force_cli'
        ? false
        : isNaturalQuestion);
    // Persist user's manual CLI / AI route choice so future runs execute with the last chosen intent
    if (isAgentActive && !isExplicitAi && intentRouteOverride !== 'auto') {
      recordLearnedIntentRoute(
        raw,
        intentRouteOverride === 'force_ai' ? 'ai' : 'cli',
        isSwitch,
        activeSubCliKind
      );
    }
    // Reset one-shot override after dispatching
    if (intentRouteOverride !== 'auto') {
      setIntentRouteOverride('auto');
    }

    // For pasted multiline shell scripts (non-AI, non-switch), split into syntactic shell statements
    // (preserving heredocs, compound blocks, and continuations) so each command executes sequentially
    // with its own clear prompt header and output block, supports inline interactive prompts (`read`, `vncserver`),
    // and records individually in Up-Arrow history!
    const splitBatchStatements =
      !isAi && !isSwitch && raw.includes('\n')
        ? splitMultilineShellCommands(raw, { preserveBackgroundGroups: !activeSubshellRef.current })
        : [];
    if (splitBatchStatements.length > 1) {
      batchAbortRef.current = false;
      draftInputRef.current = '';
      for (const stmt of splitBatchStatements) {
        if (batchAbortRef.current) break;
        const trimmedStmt = stmt.trim();
        if (!trimmedStmt) continue;
        if (historyRef.current[historyRef.current.length - 1] !== trimmedStmt) {
          historyRef.current.push(trimmedStmt);
        }
        historyIndexRef.current = historyRef.current.length;

        const stmtPrompt = activeSubshellRef.current?.prompt || getFormattedPrompt(currentCwdRef.current);
        setBlocks((prev) => [
          ...prev,
          {
            id: `prompt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: trimmedStmt,
              promptPrefix: stmtPrompt,
              isAiIntent: false,
            },
          },
        ]);
        scrollToBottom(true);

        // Standalone `# ...` comment lines in batch-pasted scripts are displayed visibly in order
        // without a shell round-trip so they render instantaneously, work identically in Zsh/Bash/sh/PS,
        // and preserve `$?` for subsequent statements.
        if (trimmedStmt.startsWith('#') && !trimmedStmt.includes('\n')) {
          if (isAutoLogEnabled()) {
            const logLine = `[${new Date().toLocaleTimeString()}] ${stmtPrompt}${trimmedStmt}\n`;
            appendSessionLog(session.id, session.name || session.host || session.type, session.host, logLine).catch(ignoreNonFatal('AgentStreamView'));
          }
          continue;
        }

        if (session.type === 'ssh' && !isSwitch && /(?:^|[^&<>|\\])&\s*$/.test(trimmedStmt)) {
          hasSshBgJobsRef.current = true;
          setHasSshBgJobs(true);
        }

        // In Unified Real PTY mode, rely on the real PTY execution outcome (not pre-execution regex guesses!):
        // - If the statement actually entered Alt-Screen or NativeCanvas (e.g. `sqlplus`, `mysql`, `vim`,
        //   `top`, `claude`, or any dynamically detected REPL), STOP remaining pasted statements so lines like
        //   `SELECT ...` never spill into bash after the user exits the interactive program!
        // - If a hooked nested shell launcher (`su`, `sudo -i`, `ssh`, `docker exec ... bash`, bare `bash`/`zsh`)
        //   failed to increase nesting depth (e.g. wrong password / Ctrl+C), ABORT remaining pasted statements
        //   so they never execute under the wrong user/host!
        // - If the command was interrupted (`exitCode === 130`), ABORT remaining pasted statements.
        const useUnifiedBatch = unifiedPtyActiveRef.current && !isSwitch;
        const isHookedNestedLauncher =
          useUnifiedBatch &&
          /^(?:\s*\w+=\S+\s+)*(?:(?:sudo\s+(?:-\S+\s+)*)?(?:su(?:\s+(?!-c\b|--command\b).*)?|ssh(?:\s+-\S+)*\s+\S+|(?:docker|podman|kubectl)\s+(?:exec|run)\s+.*\b(?:bash|zsh|sh|ash|dash))|sudo\s+(?:-\S+\s+)*(?:-i|-s|--login|--shell)|(?:bash|zsh|sh|dash|ash|ksh)(?:\s+-[a-zA-Z]+)*)\s*$/i.test(
            trimmedStmt
          );
        const depthBeforeStmt = unifiedNestingDepthRef.current;

        await executeCommand(trimmedStmt, trimmedStmt, false);

        const outcome = lastCmdOutcomeRef.current;
        const nestedShellFailed =
          isHookedNestedLauncher && outcome.nestingDepth <= depthBeforeStmt;
        const legacyDedicatedStop =
          !useUnifiedBatch &&
          (isSubshellCommand(trimmedStmt, session.type) ||
            isFullscreenTuiCommand(trimmedStmt, session.type) ||
            isInteractiveCommand(trimmedStmt, session.type));
        if (
          outcome.usedInteractiveCanvas ||
          outcome.exitCode === 130 ||
          nestedShellFailed ||
          legacyDedicatedStop ||
          batchAbortRef.current
        ) {
          break;
        }
      }
      return;
    }

    // Store single command in command history (Consistent with native shell history: do not stack consecutive identical commands)
    if (historyRef.current[historyRef.current.length - 1] !== raw) {
      historyRef.current.push(raw);
    }
    historyIndexRef.current = historyRef.current.length;
    draftInputRef.current = '';

    // Network Switch (Telnet / Serial / Switch SSH) inquiry command ending with '?' or '？'
    // ONLY executed when it is NOT AI intent
    if (!isAi && isSwitch && (raw.endsWith('?') || raw.endsWith('？'))) {
      if (isProbingHelpRef.current) return;
      isProbingHelpRef.current = true;
      const helpBlockId = `switch-help-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      runningExecutionIdRef.current = helpBlockId;
      isCancellingRef.current = false;
      setIsExecuting(true);

      setBlocks((prev) => {
        const last = prev[prev.length - 1];
        const outBlock: StreamBlock = {
          id: helpBlockId,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: raw,
            promptPrefix: promptSnapshot,
            output: '',
            status: 'running',
          },
        };
        if (last && last.type === 'user_prompt' && last.data.promptText === raw) {
          return [...prev, outBlock];
        }
        return [
          ...prev,
          {
            id: `switch-help-prompt-${Date.now()}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: raw,
              promptPrefix: promptSnapshot,
              isAiIntent: false,
            },
          },
          outBlock,
        ];
      });
      scrollToBottom(true);

      try {
        const helpOutput: string = await invoke('probe_switch_help', {
          sessionId: session.id,
          currentInput: raw,
          executionId: helpBlockId,
        });

        const cleanedFinal = (helpOutput || '')
          .split('\n')
          .map((l) => cleanPagerLine(l))
          .filter((l) => {
            const t = l.trim();
            return t !== '^C' && !t.startsWith('^C') && !isPagerMarker(t);
          })
          .join('\n')
          .trimEnd();

        if (cleanedFinal.trim()) {
          const isHelpError =
            isCommandNotFoundOutput(cleanedFinal) ||
            cleanedFinal.includes('% Invalid input') ||
            cleanedFinal.includes('% Ambiguous') ||
            cleanedFinal.includes('% Unrecognized');
          setBlocks((prev) =>
            prev.map((b) =>
              b.id === helpBlockId
                ? {
                    ...b,
                    data: {
                      ...b.data,
                      output: cleanedFinal,
                      status: isHelpError ? 'error' : 'info',
                    },
                  }
                : b
            )
          );
        } else {
          setBlocks((prev) => prev.filter((b) => b.id !== helpBlockId || Boolean(b.data.output?.trim())));
        }
        scrollToBottom(true);
      } catch (err) {
        console.error('Probe switch help error on submit:', err);
        setBlocks((prev) => prev.filter((b) => b.id !== helpBlockId));
        const errMsg = String(err);
        if (errMsg.includes('disconnected') || errMsg.includes('closed') || errMsg.includes('timed out')) {
          onUpdateSessionStatus?.('error');
          setDisconnectReason(errMsg);
          notifySessionTimeoutInTerminal(errMsg);
        }
      } finally {
        isProbingHelpRef.current = false;
        runningExecutionIdRef.current = null;
        isCancellingRef.current = false;
        setHasPagerTriggered(false);
        setIsExecuting(false);
      }
      return;
    }

    // Strip @ai, /ai, ? or matched /skill prefix for actual AI reasoning
    const baseCleanPrompt = matchedSkill
      ? skillStrippedPrompt
      : raw.replace(/^[@\/]ai\s*/i, '').replace(/^\?\s*/i, '').trim();
    const cleanPrompt = baseCleanPrompt;
    const attachmentsSnapshot = isAi ? [...pendingAttachments] : [];
    if (isAi && pendingAttachments.length > 0) {
      setPendingAttachments([]);
    }

    // 1. Render prompt line snapshot in stream
    setBlocks((prev) => [
      ...prev,
      {
        id: promptBlockId,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText:
            attachmentsSnapshot.length > 0
              ? `${raw} [${attachmentsSnapshot.map((a) => `📎 ${a.name}`).join(', ')}]`
              : raw,
          promptPrefix: promptSnapshot,
          isAiIntent: isAi,
        },
      },
    ]);
    scrollToBottom(true);

    activeGoalRef.current = cleanPrompt || raw;
    setAgentStep(1);

    if (isAi) {
      const promptToProcess = cleanPrompt || raw;
      if (isAutoLogEnabled() && isAutoLogAiEnabled()) {
        const aiPromptLog = `[${new Date().toLocaleTimeString()}] [AI PROMPT]\n${promptToProcess}\n`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, aiPromptLog).catch(ignoreNonFatal('AgentStreamView'));
      }
      // Trigger LLM reasoning and command planning (with incremental SSE streaming preview)
      setIsAiThinking(true);
      setLivePlanPreview(null);
      const thinkingToken = ++aiOperationTokenRef.current;
      const planReqId = `plan-${session.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      let unlistenPlanDelta: (() => void) | null = null;
      let planRafId: number | null = null;
      try {
        const masker = isPrivacyMaskingEnabled() ? new PrivacyMasker(session) : null;
        const promptToSend = masker ? masker.mask(promptToProcess) : promptToProcess;
        const terminalContext = buildTerminalContextForAi();
        const contextToSend = masker ? masker.mask(terminalContext) : terminalContext;
        const attachmentsToSend = attachmentsSnapshot.map((att) => ({
          name: att.name,
          kind: att.kind,
          content: att.kind === 'text' && masker ? masker.mask(att.content) : att.content,
          mime_type: att.mimeType || null,
        }));
        const effectiveSystemPrompt = [
          aiConfig.systemPrompt ? aiConfig.systemPrompt.trim() : '',
          matchedSkill ? `[ACTIVE OPERATIONAL SKILL: ${matchedSkill.name}]\n${matchedSkill.instructions}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');

        const sessionContextPayload =
          session.type !== 'local'
            ? {
                id: session.id,
                name: session.name,
                session_type: session.type,
                host: session.host || null,
                port: session.port || null,
                user: runtimeUser || session.user || null,
                password: runtimePassword || session.password || null,
                key_path: session.keyPath || null,
                jump_host: session.jumpHost || null,
                proxy_command: session.proxyCommand || null,
                ...buildJumpHostAuthPayload(session),
      ...buildSshProxyPayload(session),
                remote_command: session.remoteCommand || null,
                serial_port: session.serialPort || null,
                baud_rate: session.baudRate || null,
                data_bits: session.dataBits || null,
                stop_bits: session.stopBits || null,
                parity: session.parity || null,
                flow_control: session.flowControl || null,
                ssh_algorithms: session.sshAlgorithms || 'legacy',
                encoding: session.encoding || null,
      x11_forwarding: Boolean(session.x11Forwarding),
      x11_display: session.x11Display || null,
              }
            : null;

        let planRawBuf = '';
        unlistenPlanDelta = await listen<{ request_id?: string; delta?: string; reset?: boolean }>(
          'ai-chat-stream-delta',
          (ev) => {
            const payload = ev.payload;
            if (!payload || payload.request_id !== planReqId) return;
            if (thinkingToken !== aiOperationTokenRef.current) return;
            if (payload.reset) planRawBuf = '';
            if (payload.delta) planRawBuf += payload.delta;
            if (planRafId === null) {
              planRafId = requestAnimationFrame(() => {
                planRafId = null;
                if (thinkingToken !== aiOperationTokenRef.current) return;
                const rawCmd = extractPartialJsonString(planRawBuf, 'command');
                const rawExp = extractPartialJsonString(planRawBuf, 'explanation');
                if (rawCmd || rawExp) {
                  setLivePlanPreview({
                    command: masker ? masker.restore(rawCmd) : rawCmd,
                    explanation: masker ? masker.restore(rawExp) : rawExp,
                  });
                  scrollToBottom(true);
                }
              });
            }
          }
        );

        const kbCfg = getKbConfig();
        const rawSug: AiSuggestion = await invoke('ask_ai', {
          requestId: planReqId,
          prompt: promptToSend,
          context: contextToSend,
          apiKey: aiConfig.apiKey ? aiConfig.apiKey.trim() : null,
          baseUrl: aiConfig.baseUrl ? aiConfig.baseUrl.trim() : null,
          model: aiConfig.model ? aiConfig.model.trim() : null,
          systemPrompt: effectiveSystemPrompt || null,
          environment: getEnvironmentDescription(),
          language: lang,
          attachments: attachmentsToSend.length > 0 ? attachmentsToSend : null,
          toolsEnabled: agentToolsEnabled,
          matchedSkill: matchedSkill ? matchedSkill.slashCommand : null,
          sessionContext: sessionContextPayload,
          kbSources: kbCfg.sources,
          kbEnabled: kbCfg.enabled,
          mcpServers: getSavedMcpServers(),
        });

        if (thinkingToken !== aiOperationTokenRef.current) return;

        const sug: AiSuggestion = masker ? masker.restoreSuggestion(rawSug) : rawSug;

        if (isAutoLogEnabled() && isAutoLogAiEnabled()) {
          const planLog = formatAiPlanLog(sug, { goal: raw });
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, planLog).catch(ignoreNonFatal('AgentStreamView'));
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
              targetHostBadge:
                unifiedNestingDepth > 0 && unifiedShellStack.length > 0
                  ? `${unifiedShellStack[unifiedShellStack.length - 1].user || runtimeUser || 'root'}@${unifiedShellStack[unifiedShellStack.length - 1].hostname || remoteHostname}`
                  : undefined,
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
              command: t('ai_interaction_failed'),
              output: t('ai_interaction_failed_detail').replace('{error}', String(err)),
              status: 'error',
            },
          },
        ]);
        scrollToBottom(true);
      } finally {
        if (planRafId !== null) cancelAnimationFrame(planRafId);
        unlistenPlanDelta?.();
        if (thinkingToken === aiOperationTokenRef.current) {
          setLivePlanPreview(null);
          setIsAiThinking(false);
        }
      }
    } else {
      // Standard shell command (dir, ls, ping, git, etc.) -> execute directly without AI cards
      if (session.type === 'ssh' && !isSwitch && /(?:^|[^&<>|\\])&\s*$/.test(raw)) {
        hasSshBgJobsRef.current = true;
        setHasSshBgJobs(true);
      }
      executeCommand(raw, raw, false);
    }
  };

  // Listen for command broadcast events across multiple split panes and sessions
  const broadcastHandlerRef = useRef<(cmdToRun: string) => void>(() => {});
  broadcastHandlerRef.current = (cmdToRun: string) => {
    const trimmed = cmdToRun.trim();
    if (!trimmed) return;
    // Smart REPL idle: pinned snippets / broadcast commands run as REPL statements
    if (replSessionRef.current && !replSessionRef.current.runningExecId) {
      executeReplStatement(trimmed, trimmed, false, 'user');
      return;
    }
    // Full-screen TUI active: never type commands blindly into it; tell the user in the Canvas AI Dock
    if (unifiedAltScreenRef.current) {
      setCanvasNotice(t('canvas_broadcast_blocked'));
      return;
    }
    if (isInputDisabled) return;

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

  const isViewSelectedRef = useRef(isViewSelected);
  isViewSelectedRef.current = isViewSelected;

  useEffect(() => {
    const onBroadcast = (e: Event) => {
      if (!isViewSelectedRef.current) return;
      const customEv = e as CustomEvent<{ commandsBySessionId?: Record<string, string> }>;
      const cmdForThisSession = customEv.detail?.commandsBySessionId?.[session.id];
      if (cmdForThisSession !== undefined) {
        broadcastHandlerRef.current(cmdForThisSession);
      }
    };
    const onInsert = (e: Event) => {
      if (!isViewSelectedRef.current) return;
      const customEv = e as CustomEvent<{ targetSessionId?: string; command?: string }>;
      if (customEv.detail?.command !== undefined) {
        if (!customEv.detail.targetSessionId || customEv.detail.targetSessionId === session.id) {
          // Read the live value through a ref (this listener is registered once per session)
          if (isInputDisabledRef.current) return;
          setInput(customEv.detail.command);
          inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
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

  // Switch approval mode ('manual' | 'safe' | 'full') and broadcast globally
  const handleSetApprovalMode = (mode: ApprovalMode) => {
    setApprovalMode(mode);
    setGlobalApprovalMode(mode);
  };

  // Reset cached SQL REPL schema catalog whenever the active REPL process changes or exits
  useEffect(() => {
    replCatalogRef.current = createEmptyReplSchemaCatalog();
  }, [replSession?.outerExecId, replSession?.dialect]);

  // Tab completion & network switch `?` help probing
  const {
    handleTabPress,
    handleReplTabPress,
    applyCandidateSelection,
    commitTabCandidate,
    findVerticalCandidateIndex,
    handleSwitchHelpPress,
  } = useStreamCompletion({
    session,
    isSwitch,
    input,
    currentCwd,
    runtimeUser,
    runtimePassword,
    loginPromptStage,
    activeTabCandidates,
    inputRef,
    candidatesListRef,
    isTabFetchingRef,
    pendingDoubleTabRef,
    lastTabTimeRef,
    lastTabCandidatesRef,
    tabCycleIndexRef,
    tabReplaceRangeRef,
    isProbingHelpRef,
    runningExecutionIdRef,
    isCancellingRef,
    setInput,
    setBlocks,
    setActiveTabCandidates,
    setSelectedCandidateIndex,
    setGhostListDismissed,
    setGhostListManualOpen,
    setGhostListIdx,
    setIsExecuting,
    setHasPagerTriggered,
    setIsInputFocused,
    getFormattedPrompt,
    scrollToBottom,
    replSessionRef,
    replHistoryRef,
    replCatalogRef,
    probeReplSqlSilentRef,
  });

  // Keyboard shortcuts handling (extracted to `useStreamInputKeyDown`)
  const handleKeyDown = useStreamInputKeyDown({
    session,
    input,
    setInput,
    inputRef,
    scrollContainerRef,
    isInputDisabled,
    isAgentActive,
    isSwitch,
    isExecuting,
    isPagerActive,
    isInteractivePromptWaiting,
    isUnifiedStdinPassthrough,
    isSubshellPasswordPrompt,
    subshellConfirmPrompt,
    isReplIdle,
    loginPromptStage,
    setLoginPromptStage,
    setupPromptLabel,
    setSetupPromptLabel,
    intentRouteOverride,
    setIntentRouteOverride,
    activeTabCandidates,
    setActiveTabCandidates,
    selectedCandidateIndex,
    applyCandidateSelection,
    findVerticalCandidateIndex,
    lastTabTimeRef,
    lastTabCandidatesRef,
    slashMenuItems,
    slashMenuIdx,
    setSlashMenuIdx,
    setSlashPaletteDismissed,
    applySlashPaletteItem,
    showGhostList,
    ghostListIdx,
    setGhostListIdx,
    ghostCandidates,
    ghostSuggestion,
    ghostListAutoShow,
    ghostListDismissed,
    setGhostListDismissed,
    setGhostListManualOpen,
    applyGhostCandidate,
    isHistoryBrowsing,
    setIsHistoryBrowsing,
    historyRef,
    historyIndexRef,
    draftInputRef,
    replSessionRef,
    replHistoryRef,
    replHistoryIndexRef,
    isAutoPagingAllRef,
    authAbortedRef,
    runningExecutionIdRef,
    unifiedPtyActiveRef,
    activeSubshellRef,
    currentSubshellCmdRef,
    setBlocks,
    getFormattedPrompt,
    scrollToBottom,
    extendSelectionToEnd,
    handlePagerAdvance,
    handleStopSwitchPager,
    handleStopAutoPage,
    handleAutoPageAll,
    handleSwitchHelpPress,
    handleTabPress,
    handleReplTabPress,
    handleSubmit,
    handleReplCtrlC,
    handleCancelExecution,
    handleClearHistory: () => { handleClearHistory(); },
    onUpdateSessionStatus,
    onToggleAgent,
  });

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

    const copilotMeta = copilotBlockMapRef.current.get(blockId);
    if (copilotMeta) {
      activeCopilotExecReqRef.current = copilotMeta.executionReqId;
      window.dispatchEvent(
        new CustomEvent('atermio-copilot-exec-state', {
          detail: {
            executionReqId: copilotMeta.executionReqId,
            blockId,
            phase: 'executing',
          },
        })
      );
    }

    // Smart REPL session in the foreground (Blocks or Canvas view): run the approved statement through the
    // serialized REPL engine so it gets its own block, real output, AI review and result feedback.
    if (unifiedPtyActiveRef.current && replSessionRef.current) {
      const startedAt = Date.now();
      executeReplStatement(cmd, goal, true, 'ai')
        .then((res) => {
          if (copilotMeta) {
            activeCopilotExecReqRef.current = null;
            window.dispatchEvent(
              new CustomEvent('atermio-copilot-exec-state', {
                detail: {
                  executionReqId: copilotMeta.executionReqId,
                  blockId,
                  phase: 'completed',
                  exitCode: !res ? 1 : res.cancelled ? 130 : res.error_line ? 1 : 0,
                  durationMs: res?.duration_ms ?? Date.now() - startedAt,
                },
              })
            );
          }
        })
        .catch(ignoreNonFatal('AgentStreamView'));
      return;
    }

    // Full-screen TUI (vim / top / less ...) in the foreground: never type a command blindly into it.
    // Host diagnostics should go through the Copilot `host_shell` target; key sequences via the Canvas AI Dock.
    if (unifiedPtyActiveRef.current && unifiedAltScreenRef.current) {
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === blockId
            ? { ...b, data: { ...b.data, status: 'rejected', blockedReason: t('ai_cmd_blocked_tui') } }
            : b
        )
      );
      setCanvasNotice(t('ai_cmd_blocked_tui'));
      if (copilotMeta) {
        activeCopilotExecReqRef.current = null;
        window.dispatchEvent(
          new CustomEvent('atermio-copilot-exec-state', {
            detail: { executionReqId: copilotMeta.executionReqId, blockId, phase: 'rejected' },
          })
        );
      }
      return;
    }

    // If the Unified Real PTY is currently inside a foreground interactive REPL/NativeCanvas
    // (`mysql>`, `SQL>`, `psql`, `python3`), execute sequentially via `unified_pty_exec_foreground_repl`
    // (paces multi-statement SQL cleanly without deadlocking on `cmd_exec_lock` or interleaving echo!).
    if (unifiedPtyActiveRef.current && (unifiedAltScreenRef.current || isExecuting)) {
      const startedAt = Date.now();
      invoke<{ exit_code?: number; duration_ms?: number }>('unified_pty_exec_foreground_repl', {
        sessionId: session.id,
        command: cmd,
      })
        .catch(() => {
          // Fallback for Alt-Screen / non-REPL native canvas where no running REPL command owns the phase
          const normalized = cmd.replace(/\r\n/g, '\r').replace(/\n/g, '\r').replace(/\r+$/, '');
          return invoke('unified_pty_write_stdin', {
            sessionId: session.id,
            data: `${normalized}\r`,
          }).then(() => ({ exit_code: 0, duration_ms: Date.now() - startedAt }));
        })
        .then((res) => {
          if (copilotMeta) {
            activeCopilotExecReqRef.current = null;
            window.dispatchEvent(
              new CustomEvent('atermio-copilot-exec-state', {
                detail: {
                  executionReqId: copilotMeta.executionReqId,
                  blockId,
                  phase: 'completed',
                  exitCode: res?.exit_code ?? 0,
                  durationMs: res?.duration_ms ?? Date.now() - startedAt,
                },
              })
            );
          }
        })
        .catch(ignoreNonFatal('AgentStreamView'));
      return;
    }

    // AI-triggered execution with post-run review and diagnostics
    executeCommand(cmd, goal, true);
  };

  // Approval card: reject execution
  // AI-generated follow-up commands (review "next", re-execute) run inside the Smart REPL when one is active
  const runAiCommand = (cmd: string, goal: string) => {
    if (replSessionRef.current) {
      return executeReplStatement(cmd, goal, true, 'ai');
    }
    return executeCommand(cmd, goal, true);
  };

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
    const copilotMeta = copilotBlockMapRef.current.get(blockId);
    if (copilotMeta) {
      window.dispatchEvent(
        new CustomEvent('atermio-copilot-exec-state', {
          detail: {
            executionReqId: copilotMeta.executionReqId,
            blockId,
            phase: 'rejected',
          },
        })
      );
    }
    inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
  };

  // Handle AI Copilot command submission & approval decision synchronization
  const copilotSubmitHandlerRef = useRef<(detail: {
    executionReqId: string;
    targetSessionId: string;
    command: string;
    explanation: string;
    riskLevel: RiskLevel;
    riskReason?: string;
    handled?: boolean;
  }) => void>(() => {});
  copilotSubmitHandlerRef.current = (detail: {
    executionReqId: string;
    targetSessionId: string;
    command: string;
    explanation: string;
    riskLevel: RiskLevel;
    riskReason?: string;
    handled?: boolean;
  }) => {
    if (!detail || detail.targetSessionId !== session.id || !isActiveViewRef.current) return;
    // While a raw canvas (TUI / REPL canvas) is shown, the approval card is surfaced in the Canvas AI Dock
    // instead of being silently dropped; Smart REPL sessions route approved statements into the REPL.
    if (isInputDisabled && !unifiedAltScreenRef.current && !replSessionRef.current) return;

    detail.handled = true;
    const approvalBlockId = `copilot-approval-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const goalText = detail.explanation || detail.command;
    copilotBlockMapRef.current.set(approvalBlockId, {
      executionReqId: detail.executionReqId,
      command: detail.command,
      goal: goalText,
    });

    const sug: AiSuggestion = {
      prompt: goalText,
      command: detail.command,
      explanation: detail.explanation,
      risk_level: detail.riskLevel,
      risk_reason: detail.riskReason,
    };

    const promptSnapshot = getFormattedPrompt();
    setBlocks((prev) => [
      ...prev,
      {
        id: `copilot-prompt-${Date.now()}`,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: `[AI Copilot] ${detail.command}`,
          promptPrefix: promptSnapshot,
          isAiIntent: true,
        },
      },
      {
        id: approvalBlockId,
        type: 'ai_approval',
        timestamp: Date.now(),
        data: {
          suggestion: sug,
          goal: goalText,
          status: 'pending',
          targetHostBadge:
            unifiedNestingDepth > 0 && unifiedShellStack.length > 0
              ? `${unifiedShellStack[unifiedShellStack.length - 1].user || runtimeUser || 'root'}@${unifiedShellStack[unifiedShellStack.length - 1].hostname || remoteHostname}`
              : undefined,
        },
      },
    ]);
    scrollToBottom(true);

    const initialPhase =
      approvalMode === 'full' && detail.riskLevel !== 'critical'
        ? 'auto_approved_full'
        : approvalMode === 'safe' && detail.riskLevel === 'safe'
        ? 'auto_approved_safe'
        : 'waiting_approval';

    window.dispatchEvent(
      new CustomEvent('atermio-copilot-exec-state', {
        detail: {
          executionReqId: detail.executionReqId,
          handledBy: 'stream',
          blockId: approvalBlockId,
          phase: initialPhase,
          approvalMode,
        },
      })
    );
  };

  const copilotDecisionHandlerRef = useRef<(detail: {
    blockId?: string;
    decision?: 'approve' | 'reject';
  }) => void>(() => {});
  copilotDecisionHandlerRef.current = (detail: {
    blockId?: string;
    decision?: 'approve' | 'reject';
  }) => {
    if (!detail?.blockId) return;
    const meta = copilotBlockMapRef.current.get(detail.blockId);
    if (!meta) return;
    if (detail.decision === 'approve') {
      handleApproveBlock(detail.blockId, meta.command, meta.goal);
    } else if (detail.decision === 'reject') {
      handleCancelBlock(detail.blockId);
    }
  };

  useEffect(() => {
    const onCopilotSubmit = (e: Event) => {
      copilotSubmitHandlerRef.current((e as CustomEvent).detail);
    };
    const onCopilotDecision = (e: Event) => {
      copilotDecisionHandlerRef.current((e as CustomEvent).detail);
    };
    window.addEventListener('atermio-copilot-submit-command', onCopilotSubmit);
    window.addEventListener('atermio-copilot-decision', onCopilotDecision);
    return () => {
      window.removeEventListener('atermio-copilot-submit-command', onCopilotSubmit);
      window.removeEventListener('atermio-copilot-decision', onCopilotDecision);
    };
  }, [session.id]);

  const {
    collapsedOutputBlocks,
    visibleBlockWindow,
    lastBlockIndices,
    foldableOutputBlockIds,
    allOutputsCollapsed,
    hasCollapsedOutputs,
    handleClearHistory,
    expandVisibleBlocks,
    toggleBlockCollapse,
    handleCollapseAllOutputs,
    handleExpandAllOutputs,
  } = useBlockDisplayState({
    blocks,
    setBlocks,
    scrollContainerRef,
    scrollToBottom,
    syncLastScrollTop,
    showAiProcess,
  });

  const handleReturnFocusFromSearch = useCallback(() => {
    scheduleInputFocus(10, true);
  }, [scheduleInputFocus]);

  const streamSearch = useStreamBlockSearch({
    blocks,
    isActive: isActive && !unifiedAltScreen.active && !activeInteractiveSession,
    showAiProcess,
    visibleStartIdx: visibleBlockWindow.startIdx,
    collapsedOutputBlocks,
    expandVisibleBlocks,
    onExpandCollapsedBlock: toggleBlockCollapse,
    scrollContainerRef,
    onReturnFocus: handleReturnFocusFromSearch,
  });

  const handleFillCardCommand = useCallback((cmd: string) => {
    setInput(cmd);
    setTimeout(() => {
      if (inputRef.current) {
        const len = cmd.length;
        inputRef.current.selectionStart = len;
        inputRef.current.selectionEnd = len;
        inputRef.current.focus({ preventScroll: true });
      }
      setIsInputFocused(true);
    }, 10);
  }, []);

  handleSubmitRef.current = handleSubmit;

  const executeReplStatementRef = useRef(executeReplStatement);
  executeReplStatementRef.current = executeReplStatement;

  const handleExecuteReplSql = useCallback(
    async (
      statements: string[],
      options?: {
        wrapTransaction?: boolean;
        dialect?: string;
        lastInsertIdProbe?: { query: string; allowInsideTx: boolean } | null;
      }
    ): Promise<{
      ok: boolean;
      executedCount: number;
      rolledBack?: boolean;
      error?: string;
      capturedInsertIdOutputs?: string[];
    }> => {
      const replNow = replSessionRef.current;
      if (!replNow || replNow.mode !== 'blocks' || replNow.runningExecId) {
        return { ok: false, executedCount: 0, error: 'REPL session is not idle' };
      }

      const cleaned = statements.map((s) => s.trim()).filter(Boolean);
      if (cleaned.length === 0) {
        return { ok: true, executedCount: 0 };
      }

      const wantsTx = Boolean(options?.wrapTransaction);
      // Avoid double-wrapping if the user's edited SQL script already starts with BEGIN and ends with COMMIT
      let innerStmts = cleaned;
      if (
        wantsTx &&
        innerStmts.length >= 2 &&
        /^BEGIN(?:\s+TRANSACTION)?\s*;?$/i.test(innerStmts[0]) &&
        /^COMMIT(?:\s+TRANSACTION)?\s*;?$/i.test(innerStmts[innerStmts.length - 1])
      ) {
        innerStmts = innerStmts.slice(1, -1);
      }

      let txOpened = false;
      if (wantsTx) {
        const beginStmt =
          options?.dialect === 'sqlserver' ? 'BEGIN TRANSACTION;' : 'BEGIN;';
        const beginRes = await executeReplStatementRef.current(
          beginStmt,
          beginStmt,
          false,
          'user'
        );
        if (!beginRes || beginRes.cancelled || beginRes.error_line) {
          return {
            ok: false,
            executedCount: 0,
            error: beginRes?.error_line || 'Failed to start transaction',
          };
        }
        txOpened = true;
      }

      const tryRollback = async (): Promise<boolean> => {
        if (!txOpened) return false;
        const rbRes = await executeReplStatementRef.current(
          'ROLLBACK;',
          'ROLLBACK;',
          false,
          'user'
        );
        return Boolean(rbRes && !rbRes.cancelled && !rbRes.error_line);
      };

      const capturedInsertIdOutputs: string[] = [];
      let executedCount = 0;
      for (const stmt of innerStmts) {
        const res = await executeReplStatementRef.current(stmt, stmt, false, 'user');
        if (!res) {
          const rolledBack = await tryRollback();
          return { ok: false, executedCount, rolledBack, error: 'REPL execution unavailable' };
        }
        if (res.cancelled) {
          const rolledBack = await tryRollback();
          return { ok: false, executedCount, rolledBack, error: 'Cancelled' };
        }
        if (res.error_line) {
          const rolledBack = await tryRollback();
          return { ok: false, executedCount, rolledBack, error: res.error_line };
        }
        executedCount++;

        // Silently capture exact auto-increment ID after each INSERT when supported safely
        if (
          /^INSERT\b/i.test(stmt) &&
          options?.lastInsertIdProbe &&
          (!txOpened || options.lastInsertIdProbe.allowInsideTx)
        ) {
          const probeRes = await probeReplSqlSilentRef.current(options.lastInsertIdProbe.query);
          capturedInsertIdOutputs.push(probeRes.ok ? probeRes.stdout : '');
        }
      }

      if (txOpened) {
        const commitRes = await executeReplStatementRef.current(
          'COMMIT;',
          'COMMIT;',
          false,
          'user'
        );
        if (!commitRes || commitRes.cancelled || commitRes.error_line) {
          const rolledBack = await tryRollback();
          return {
            ok: false,
            executedCount,
            rolledBack,
            error: commitRes?.error_line || 'Failed to commit transaction',
          };
        }
      }

      // For dialects whose ID lookup must run outside an open transaction (e.g. PostgreSQL `lastval()`),
      // capture once after COMMIT when a single INSERT executed inside a transaction
      if (
        txOpened &&
        options?.lastInsertIdProbe &&
        !options.lastInsertIdProbe.allowInsideTx &&
        innerStmts.filter((s) => /^INSERT\b/i.test(s)).length === 1
      ) {
        const probeRes = await probeReplSqlSilentRef.current(options.lastInsertIdProbe.query);
        capturedInsertIdOutputs.push(probeRes.ok ? probeRes.stdout : '');
      }

      return { ok: true, executedCount, capturedInsertIdOutputs };
    },
    []
  );

  const handleProbeReplSqlSilent = useCallback(
    async (statement: string): Promise<{ ok: boolean; stdout: string; error?: string }> => {
      const replNow = replSessionRef.current;
      if (!replNow || replNow.mode !== 'blocks' || replNow.runningExecId) {
        return { ok: false, stdout: '', error: 'REPL session is not idle' };
      }
      const stmt = statement.trim();
      if (!stmt) return { ok: false, stdout: '', error: 'Empty probe query' };
      const execId = `repl-probe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      try {
        const res = await invoke<ReplStatementResult>('unified_pty_repl_execute', {
          sessionId: session.id,
          executionId: execId,
          statement: stmt,
          origin: 'user',
        });
        if (res.cancelled || res.error_line) {
          return {
            ok: false,
            stdout: res.stdout || '',
            error: res.error_line || 'Probe cancelled',
          };
        }
        return { ok: true, stdout: res.stdout || '' };
      } catch (err) {
        return {
          ok: false,
          stdout: '',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    [session.id]
  );
  probeReplSqlSilentRef.current = handleProbeReplSqlSilent;

  const handleRefreshReplBlockInPlace = useCallback(
    async (blockId: string, query: string): Promise<{ ok: boolean; error?: string }> => {
      const replNow = replSessionRef.current;
      if (!replNow || replNow.mode !== 'blocks' || replNow.runningExecId) {
        return { ok: false, error: 'REPL session is not idle' };
      }
      const stmt = query.trim();
      if (!stmt) return { ok: false, error: 'Empty refresh query' };
      const execId = `repl-refresh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      try {
        const res = await invoke<ReplStatementResult>('unified_pty_repl_execute', {
          sessionId: session.id,
          executionId: execId,
          statement: stmt,
          origin: 'user',
        });
        if (res.cancelled || res.error_line) {
          return { ok: false, error: res.error_line || 'Refresh cancelled' };
        }
        setBlocks((prev) =>
          prev.map((b) =>
            b.id === blockId && b.type === 'command_output'
              ? {
                  ...b,
                  data: {
                    ...b.data,
                    output: res.stdout,
                    status: 'success',
                    durationMs: res.duration_ms,
                    executionTimeMs: res.duration_ms,
                    replMeta: {
                      rows: res.rows ?? null,
                      elapsed: res.elapsed ?? null,
                      errorLine: res.error_line ?? null,
                      pagerPartial: res.pager_partial,
                      continuation: res.continuation,
                      dialect: res.dialect,
                    },
                  },
                }
              : b
          )
        );
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    [session.id, setBlocks]
  );

  const handleRunCardCommand = useCallback(
    (cmd: string) => {
      if (isExecutingRef.current) {
        handleFillCardCommand(cmd);
        return;
      }
      handleSubmitRef.current(cmd, false).catch(ignoreNonFatal('AgentStreamView'));
    },
    [handleFillCardCommand]
  );

  const handleAnalyzeBlockById = useCallback(
    (blockId: string) => {
      if (aiBusyRef.current) return;
      const target = blocksRef.current.find((b) => b && b.id === blockId && b.type === 'command_output');
      if (!target || !target.data) return;
      const cleanOut = stripTerminalEscapes(target.data.output || '', false).trim();
      if (!cleanOut) return;
      const cmd = (target.data.command || '').trim();
      const dialect = target.data.replMeta?.dialect || replSessionRef.current?.dialect;
      triggerAiReviewRef
        .current(cleanOut, cmd, t('terminal_analyze_block_goal'), dialect, target.data.exitCode)
        .catch(ignoreNonFatal('AgentStreamView'));
    },
    [t]
  );

  // Active in-place prompt text rendered on the bottom input bar (used for display-only deduplication
  // so prompts like `API Key:`, Cisco setup `[yes/no]:`, and 3-step switch `save` never appear twice)
  // Note: during Unified Stdin Passthrough the bottom bar renders a neutral `›` indicator, so we keep
  // all live prompts visible inside the output block without deduplicating them.
  const activeInlinePromptForDedup = isUnifiedStdinPassthrough
    ? ''
    : isSubshellPasswordPrompt
    ? (subshellPasswordPromptLabel || '')
    : subshellConfirmPrompt
    ? subshellConfirmPrompt
    : interactivePromptInfo?.prompt
    ? interactivePromptInfo.prompt
    : loginPromptStage === 'need_setup_input' ||
      loginPromptStage === 'need_user' ||
      loginPromptStage === 'need_password' ||
      loginPromptStage === 'need_totp'
    ? setupPromptLabel
    : '';

  // Single unified pre-paint textarea height sync across typing, history recall, AI fill-in,
  // snippet paste, narrow split-pane wrapping, and Smart REPL transitions. Preserves viewport
  // scroll anchor synchronously so shrinking/re-measuring never clamps `scrollTop` mid-frame.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || el.tagName !== 'TEXTAREA') return;
    const scroller = scrollContainerRef.current;
    const wasAtBottom = scroller
      ? scroller.scrollHeight - (scroller.scrollTop + scroller.clientHeight) <= 8
      : false;
    const prevScrollTop = scroller?.scrollTop ?? 0;

    if (!input) {
      if (el.style.height) {
        el.style.height = '';
      }
    } else {
      el.style.height = '';
      const measured = Math.min(el.scrollHeight, 192);
      if (measured > 20) {
        el.style.height = `${measured}px`;
      }
    }

    if (scroller) {
      if (wasAtBottom && !userScrolledUpRef.current) {
        scrollToBottom();
      } else if (scroller.scrollTop !== prevScrollTop) {
        scroller.scrollTop = prevScrollTop;
        syncLastScrollTop(scroller.scrollTop);
      }
    }
  }, [input, replSession?.mode, isInputDisabled, scrollToBottom, userScrolledUpRef, syncLastScrollTop]);

  // Refresh local Git repository metadata (branch, remote slug, dirty, ahead/behind)
  // whenever CWD changes, a command finishes, or the local tab regains focus.
  useEffect(() => {
    if (session.type !== 'local' || unifiedNestingDepth > 0 || replSession) {
      setLocalGitStatus(null);
      return;
    }
    if (isExecuting) {
      return;
    }
    const seq = ++gitQuerySeqRef.current;
    const queryCwd = currentCwd || '~';
    const timer = window.setTimeout(() => {
      invoke<LocalGitStatus | null>('get_local_git_status', { cwd: queryCwd })
        .then((res) => {
          if (gitQuerySeqRef.current === seq) {
            setLocalGitStatus(res || null);
          }
        })
        .catch(() => {
          if (gitQuerySeqRef.current === seq) {
            setLocalGitStatus(null);
          }
        });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [session.type, currentCwd, unifiedNestingDepth, replSession, isExecuting, isActive]);

  const applyAttachmentSummaryFeedback = useCallback(
    (summary: AttachmentLoadSummary) => {
      if (summary.attachments.length > 0) {
        if (!isAgentActive && aiConfig.enabled) {
          onToggleAgent?.();
        }
        scrollToBottom(true);
        scheduleInputFocus(20, true);
      }
      if (summary.skippedTooLarge > 0) {
        showAttachmentNotice(t('ai_attachment_too_large'));
      } else if (summary.skippedDirectories > 0) {
        showAttachmentNotice(t('ai_attach_directory_unsupported'));
      } else if (summary.skippedLegacyOffice > 0) {
        showAttachmentNotice(t('ai_attach_legacy_office_unsupported'));
      } else if (summary.skippedBinary > 0) {
        showAttachmentNotice(t('ai_attach_unsupported_binary'));
      } else if (summary.failed > 0 && summary.attachments.length === 0) {
        showAttachmentNotice(t('ai_attach_read_failed'));
      }
    },
    [isAgentActive, aiConfig.enabled, onToggleAgent, scrollToBottom, scheduleInputFocus, showAttachmentNotice, t]
  );

  const handleAttachBrowserFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      void addFilesAsAttachments(files).then(applyAttachmentSummaryFeedback);
    },
    [addFilesAsAttachments, applyAttachmentSummaryFeedback]
  );

  const handleDropLocalPathsRef = useRef<(paths: string[]) => void>(() => {});
  handleDropLocalPathsRef.current = (paths: string[]) => {
    if (paths.length === 0) return;
    void addLocalPathsAsAttachments(paths).then(applyAttachmentSummaryFeedback);
  };

  // Subscribe this terminal pane to the zone-aware Tauri v2 OS file drop coordinator
  useEffect(() => {
    if (!isViewSelected) {
      setIsDragOverTerminalAi(false);
      return;
    }
    return subscribeNativeDropZone('terminal-ai', session.id, {
      onHoverChange: (active) => setIsDragOverTerminalAi(active),
      onDropPaths: (paths) => {
        setIsDragOverTerminalAi(false);
        handleDropLocalPathsRef.current(paths);
      },
    });
  }, [isViewSelected, session.id]);

  // Unified command line input component (reused in both default stream mode and interactive sessions)
  const renderCommandLineInput = () => (
    <StreamCommandInputBar
      session={session}
      isSwitch={isSwitch}
      isLightTheme={theme.isLight}
      localGitStatus={localGitStatus}
      input={input}
      inputRef={inputRef}
      isInputDisabled={isInputDisabled}
      isInputFocused={isInputFocused}
      isAgentActive={isAgentActive}
      isExecuting={isExecuting}
      isAiThinking={isAiThinking}
      isAiReviewing={isAiReviewing}
      isRemoteNotConnected={isRemoteNotConnected}
      isLoginPrompt={isLoginPrompt}
      loginPromptStage={loginPromptStage}
      isInteractivePasswordPrompt={isInteractivePasswordPrompt}
      isSubshellPasswordPrompt={isSubshellPasswordPrompt}
      subshellPasswordPromptLabel={subshellPasswordPromptLabel}
      subshellConfirmPrompt={subshellConfirmPrompt}
      interactivePromptInfo={interactivePromptInfo}
      isInteractivePromptWaiting={isInteractivePromptWaiting}
      isPagerActive={isPagerActive}
      isUnifiedStdinPassthrough={isUnifiedStdinPassthrough}
      isUnifiedSecretInput={isUnifiedSecretInput}
      isReplIdle={isReplIdle}
      replSession={replSession}
      promptLabel={activeSubshell?.prompt ? activeSubshell.prompt.trim() : getFormattedPrompt().trim()}
      ghostSuggestion={ghostSuggestion}
      ghostCandidatesCount={ghostCandidates.length}
      showGhostList={showGhostList}
      inlineTypoHint={inlineTypoHint}
      showShellOffer={shellOfferPrompt !== null && !replSession && isExecuting}
      liveWillUseAi={liveWillUseAi}
      intentRouteOverride={intentRouteOverride}
      onFocusInput={() => setIsInputFocused(true)}
      onBlurInput={() => {
        setIsInputFocused(false);
        setIsImeComposing(false);
        setGhostListIdx(-1);
        setGhostListManualOpen(false);
      }}
      onCompositionStart={() => setIsImeComposing(true)}
      onCompositionEnd={() => setIsImeComposing(false)}
      onPasswordChange={(val) => {
        setInput(val);
        lastTabTimeRef.current = 0;
        lastTabCandidatesRef.current = [];
        pendingDoubleTabRef.current = false;
        setActiveTabCandidates([]);
        setSelectedCandidateIndex(-1);
      }}
      onTextChange={(val) => {
        setInput(val);
        setIntentRouteOverride('auto');
        setSlashPaletteDismissed(false);
        setSlashMenuIdx(0);
        setIsHistoryBrowsing(false);
        historyIndexRef.current = historyRef.current.length;
        setGhostListDismissed(false);
        setGhostListManualOpen(false);
        setGhostListIdx(-1);
        lastTabTimeRef.current = 0;
        lastTabCandidatesRef.current = [];
        pendingDoubleTabRef.current = false;
        setActiveTabCandidates([]);
        setSelectedCandidateIndex(-1);
      }}
      onKeyDown={handleKeyDown}
      onPasteFiles={handleAttachBrowserFiles}
      onSwitchReplToCanvas={() => switchReplView('canvas')}
      onApplyTypoFix={(correctedInput) => {
        setInput(correctedInput);
        setTimeout(() => {
          if (inputRef.current) {
            const len = correctedInput.length;
            inputRef.current.selectionStart = len;
            inputRef.current.selectionEnd = len;
            inputRef.current.focus({ preventScroll: true });
          }
        }, 0);
      }}
      onAcceptShellOffer={() => {
        setShellOfferPrompt(null);
        invoke('unified_pty_inject_hook', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
      }}
      onTogglePasswordMask={() => {
        setManualPasswordMask((prev) => !prev);
        scheduleInputFocus(0);
      }}
      onSendStdinEof={() => {
        invoke('unified_pty_write_stdin', { sessionId: session.id, data: '\x04' }).catch(ignoreNonFatal('AgentStreamView'));
        scheduleInputFocus(0);
      }}
      onEnterNativeCanvas={() => {
        invoke('unified_pty_enter_native_canvas', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
      }}
      onCycleIntentRoute={() => {
        const nextOverride: 'force_cli' | 'force_ai' = liveWillUseAi ? 'force_cli' : 'force_ai';
        const trimmedInput = input.trim();
        if (trimmedInput && isAgentActive) {
          const activeSubCliLive = replSession
            ? replDialectToSubCli(replSession.dialect)
            : detectSubCliKind(
                activeSubshellRef.current?.command || '',
                activeSubshellRef.current?.prompt || ''
              );
          recordLearnedIntentRoute(
            trimmedInput,
            nextOverride === 'force_ai' ? 'ai' : 'cli',
            isSwitch,
            activeSubCliLive
          );
        }
        setIntentRouteOverride(nextOverride);
        inputRef.current?.focus({ preventScroll: true });
      }}
    />
  );

  const nativeCanvasHistorySeed = useMemo(() => {
    if (!unifiedAltScreen.active || unifiedAltScreen.mode !== 'native') {
      return undefined;
    }
    return buildNativeCanvasHistorySeed(blocks, getFormattedPrompt, isSwitch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unifiedAltScreen.active, unifiedAltScreen.mode, unifiedAltScreen.openId]);

  return (
    <div
      data-drop-zone="terminal-ai"
      data-drop-zone-id={session.id}
      data-drop-active={isViewSelected ? 'true' : 'false'}
      data-drop-priority="10"
      data-terminal-surface={isLightTerminalBg ? 'light' : 'dark'}
      className="flex-1 min-h-0 flex flex-col overflow-hidden font-mono select-text relative"
      style={{
        backgroundColor: hasBgImage ? 'transparent' : theme.terminal.background,
        color: theme.terminal.foreground,
      }}
      onClick={handleContainerClick}
      onContextMenu={handleContextMenu}
      onPaste={(e) => {
        if (e.defaultPrevented || isInputDisabled) return;
        const pastedFiles = extractClipboardFiles(e.clipboardData);
        if (pastedFiles.length > 0) {
          e.preventDefault();
          handleAttachBrowserFiles(pastedFiles);
        }
      }}
      onDragEnter={(e) => {
        if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          terminalHtmlDragCounterRef.current += 1;
          setIsDragOverTerminalAi(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!isDragOverTerminalAi) setIsDragOverTerminalAi(true);
        }
      }}
      onDragLeave={() => {
        terminalHtmlDragCounterRef.current = Math.max(0, terminalHtmlDragCounterRef.current - 1);
        if (terminalHtmlDragCounterRef.current === 0) {
          setIsDragOverTerminalAi(false);
        }
      }}
      onDrop={(e) => {
        terminalHtmlDragCounterRef.current = 0;
        setIsDragOverTerminalAi(false);
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          handleAttachBrowserFiles(Array.from(e.dataTransfer.files));
        }
      }}
    >
      {/* Visual drop overlay for attaching files/images to AI prompt */}
      {isDragOverTerminalAi && (
        <div className="pointer-events-none absolute inset-0 z-40 border-2 border-dashed border-sky-400/90 bg-sky-500/10 backdrop-blur-[1px] flex items-center justify-center animate-fade-in">
          <div className="px-4 py-2.5 rounded-xl bg-slate-900/95 border border-sky-400/50 text-sky-200 font-sans font-medium text-xs shadow-2xl flex items-center gap-2 whitespace-nowrap">
            <Paperclip className="w-4 h-4 text-sky-400 shrink-0" />
            <span>{t('terminal_drag_attach_ai')}</span>
          </div>
        </div>
      )}

      {/* Brief attachment notice pill (oversized / binary / folder feedback) */}
      {attachmentNotice && (
        <div className="pointer-events-none absolute bottom-12 right-4 z-40 px-3 py-1.5 rounded-lg bg-slate-900/95 border border-amber-500/50 text-amber-200 font-sans text-xs shadow-xl flex items-center gap-1.5 animate-fade-in">
          <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span>{attachmentNotice}</span>
        </div>
      )}
      {/* Built-in Smart/Modern Block Stream search bar (Ctrl+F / F3 / Shift+F3) */}
      {!activeInteractiveSession && !unifiedAltScreen.active && (
        <TerminalSearchBar
          isOpen={streamSearch.isOpen}
          query={streamSearch.query}
          onQueryChange={streamSearch.setQuery}
          caseSensitive={streamSearch.caseSensitive}
          onToggleCaseSensitive={streamSearch.toggleCaseSensitive}
          useRegex={streamSearch.useRegex}
          onToggleUseRegex={streamSearch.toggleUseRegex}
          matchCount={streamSearch.matchCount}
          currentIndex={streamSearch.currentIndex}
          truncated={streamSearch.truncated}
          regexError={streamSearch.regexError}
          focusTrigger={streamSearch.focusTrigger}
          onPrev={streamSearch.goPrev}
          onNext={streamSearch.goNext}
          onClose={streamSearch.closeSearch}
        />
      )}

      {/* Terminal main scroll viewport */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onClick={handleContainerClick}
        className={`atermio-terminal-flow flex-1 overflow-y-auto [overflow-anchor:none] px-4 pt-3 pb-2 custom-scrollbar cursor-text ${
          activeInteractiveSession || unifiedAltScreen.active ? 'hidden' : ''
        }`}
      >
        <div
          ref={scrollContentRef}
          onCopy={normalizePromptCopyEvent}
          className="space-y-1.5 min-w-0"
        >
        <StreamVisibleBlockList
          blocks={blocks}
          scrollContainerRef={scrollContainerRef}
          visibleBlockWindow={visibleBlockWindow}
          lastBlockIndices={lastBlockIndices}
          session={session}
          aiConfig={aiConfig}
          isLightTheme={Boolean(theme.isLight)}
          showAiProcess={showAiProcess}
          approvalMode={approvalMode}
          unifiedAltScreenActive={unifiedAltScreen.active}
          isAgentActive={isAgentActive}
          isReplIdle={isReplIdle}
          activeReplDialect={isReplIdle ? replSession?.dialect : undefined}
          isExecuting={isExecuting}
          isSwitch={isSwitch}
          isRemoteSwitch={isRemoteSwitch}
          showPendingBar={showPendingBar}
          isPagerActive={isPagerActive}
          hasPagerTriggered={hasPagerTriggered}
          isPagerPaused={isPagerPaused}
          isInteractivePromptWaiting={isInteractivePromptWaiting}
          isSubshellPasswordPrompt={isSubshellPasswordPrompt}
          subshellConfirmPrompt={subshellConfirmPrompt}
          isUnifiedSecretInput={isUnifiedSecretInput}
          unifiedPasswordHint={unifiedPasswordHint}
          unifiedWaitingForInput={unifiedWaitingForInput}
          activeInlinePromptForDedup={activeInlinePromptForDedup}
          loginPromptStage={loginPromptStage}
          collapsedOutputBlocks={collapsedOutputBlocks}
          getFormattedPrompt={getFormattedPrompt}
          formatFixReason={formatFixReason}
          expandVisibleBlocks={expandVisibleBlocks}
          toggleBlockCollapse={toggleBlockCollapse}
          handleApproveBlock={handleApproveBlock}
          handleCancelBlock={handleCancelBlock}
          runAiCommand={runAiCommand}
          handleCancelExecutionStable={handleCancelExecutionStable}
          handleAnalyzeBlockById={handleAnalyzeBlockById}
          handleRunCardCommand={handleRunCardCommand}
          handleFillCardCommand={handleFillCardCommand}
          handleExecuteReplSql={handleExecuteReplSql}
          handleProbeReplSqlSilent={handleProbeReplSqlSilent}
          handleRefreshReplBlockInPlace={handleRefreshReplBlockInPlace}
          handleSubmit={handleSubmit}
          executeCommand={executeCommand}
          setBlocks={setBlocks}
          setInput={setInput}
          setAgentStep={setAgentStep}
          onFocusInputWithCursor={() => {
            scheduleInputFocus(10, true);
          }}
          onOpenSettings={onOpenSettings}
          searchHighlight={streamSearch.highlight}
        />
        {/* Display thinking badge, real-time AI tool trace, streaming plan & review previews */}
        <AiThinkingPreview
          isAiThinking={isAiThinking}
          liveAgentToolSteps={liveAgentToolSteps}
          livePlanPreview={livePlanPreview}
          isAiReviewing={isAiReviewing}
          liveReviewPreview={liveReviewPreview}
        />

        {/* Floating completion popovers: Slash palette, multi-source Ghost list & Tab candidates */}
        <StreamCompletionPopovers
          theme={theme}
          slashMenuItems={slashMenuItems}
          slashPopoverPos={slashPopoverPos}
          slashMenuIdx={slashMenuIdx}
          onHoverSlashIndex={setSlashMenuIdx}
          onApplySlashItem={applySlashPaletteItem}
          showGhostList={showGhostList}
          ghostPopoverPos={ghostPopoverPos}
          ghostCandidates={ghostCandidates}
          ghostListIdx={ghostListIdx}
          ghostListContainerRef={ghostListContainerRef}
          ghostListAutoShow={ghostListAutoShow}
          onApplyGhostCandidate={applyGhostCandidate}
          onToggleGhostListAutoShow={toggleGhostListAutoShow}
          activeTabCandidates={activeTabCandidates}
          selectedCandidateIndex={selectedCandidateIndex}
          candidatesListRef={candidatesListRef}
          onDismissTabCandidates={() => {
            setActiveTabCandidates([]);
            lastTabCandidatesRef.current = [];
            setSelectedCandidateIndex(-1);
          }}
          onSelectTabCandidate={commitTabCandidate}
        />

        <StreamPreInputBanners
          showDisconnectBanner={session.type !== 'local' && loginPromptStage === 'idle'}
          disconnectReason={disconnectReason}
          isReconnecting={isReconnecting}
          onSwitchToNativeMode={onSwitchToNativeMode}
          onManualReconnect={() => {
            void handleManualReconnect();
          }}
          pendingAttachments={pendingAttachments}
          onRemoveAttachment={(id) =>
            setPendingAttachments((prev) => prev.filter((item) => item.id !== id))
          }
          onClearAttachments={() => setPendingAttachments([])}
        />

        {/* Interactive SSH 2FA Quick-Fill Bar */}
        {loginPromptStage === 'need_totp' && totpChallenge && (
          <div
            data-testid="ssh-2fa-quick-bar"
            className={`mb-2 px-3 py-2 rounded-xl border flex items-center justify-between gap-2.5 flex-wrap text-xs transition-colors ${
              theme.isLight
                ? 'bg-indigo-50/90 border-indigo-300/80 text-slate-900'
                : 'bg-slate-900/90 border-indigo-500/40 text-slate-100 shadow-lg shadow-indigo-950/30'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-400 shrink-0">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                <span>{t('ssh_2fa_prompt_title')}</span>
              </span>
              {!totpChallenge.vaultLocked && totpChallenge.entries.length > 0 ? (
                <>
                  <select
                    value={totpChallenge.selectedId}
                    onChange={(e) => {
                      void handleSelectTotpChallengeEntry(e.target.value);
                    }}
                    className={`px-2 py-1 rounded-lg border text-xs max-w-[200px] truncate cursor-pointer focus:outline-none focus:border-indigo-500 ${
                      theme.isLight
                        ? 'bg-white border-slate-300 text-slate-800'
                        : 'bg-slate-950 border-slate-700 text-slate-200'
                    }`}
                  >
                    {totpChallenge.entries.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.label}
                        {entry.account && !entry.label.includes(entry.account)
                          ? ` (${entry.account})`
                          : ''}
                      </option>
                    ))}
                  </select>
                  {totpChallenge.code && (
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg font-mono font-bold tracking-widest text-sm border ${
                        theme.isLight
                          ? 'bg-white border-indigo-200 text-indigo-700'
                          : 'bg-slate-950/90 border-indigo-500/30 text-sky-300'
                      }`}
                    >
                      <span>
                        {totpChallenge.code.length === 6
                          ? `${totpChallenge.code.slice(0, 3)} ${totpChallenge.code.slice(3)}`
                          : totpChallenge.code}
                      </span>
                      <span
                        className={`text-[10px] font-semibold px-1.5 py-0.2 rounded ${
                          totpChallenge.remaining <= 5
                            ? 'bg-rose-500/20 text-rose-400'
                            : 'bg-indigo-500/15 text-indigo-300'
                        }`}
                      >
                        {totpChallenge.remaining}s
                      </span>
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={!totpChallenge.code}
                    onClick={() => {
                      if (totpChallenge.code) {
                        void handleSubmit(totpChallenge.code, false);
                      }
                    }}
                    className="px-3 py-1 rounded-lg bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 disabled:opacity-40 text-white font-medium text-xs shadow-sm transition-all cursor-pointer shrink-0"
                  >
                    {t('ssh_2fa_fill_and_login')}
                  </button>
                </>
              ) : totpChallenge.vaultLocked ? (
                <span className="inline-flex items-center gap-1.5 text-[11px] text-amber-400">
                  <Lock className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('ssh_2fa_vault_locked_hint')}</span>
                </span>
              ) : (
                <span className="text-[11px] text-slate-400">{t('ssh_2fa_manual_hint')}</span>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setTotpChallenge(null);
                pendingTotpCredsRef.current = null;
                setSetupPromptLabel('');
                setLoginPromptStage('idle');
                authAbortedRef.current = true;
                onUpdateSessionStatus?.('disconnected');
              }}
              className="p-1 rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800/80 transition-colors cursor-pointer shrink-0"
              title={t('cancel')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Unified Native command line input */}
        {renderCommandLineInput()}
        </div>
      </div>

      <StreamCanvasOverlay
        session={session}
        aiConfig={aiConfig}
        isActive={isActive}
        isViewSelected={isViewSelected}
        isAgentActive={isAgentActive}
        approvalMode={approvalMode}
        terminalBackground={hasBgImage ? 'transparent' : (theme.terminal.background || '#0c1220')}
        environmentDescription={getEnvironmentDescription()}
        unifiedAltScreen={unifiedAltScreen}
        nativeCanvasHistorySeed={nativeCanvasHistorySeed}
        hasActiveRepl={Boolean(replSession)}
        unifiedOsName={unifiedOsName}
        isEnablingBlocks={isEnablingBlocks}
        pendingApprovalBlocks={blocks.filter(
          (b) => b && b.type === 'ai_approval' && b.data && b.data.status === 'pending'
        )}
        canvasNotice={canvasNotice}
        onDismissCanvasNotice={() => setCanvasNotice(null)}
        onMeasuredCanvasSize={handleCanvasSizeMeasured}
        onFinalCanvasSnapshot={(text) => {
          lastCanvasFrameRef.current = text;
        }}
        onSwitchReplToBlocks={() => switchReplView('blocks')}
        onEnableBlockStreamFromCanvas={handleEnableBlockStreamFromCanvas}
        onForceFoldCanvas={() => {
          invoke('unified_pty_leave_native_canvas', { sessionId: session.id }).catch(ignoreNonFatal('AgentStreamView'));
          setUnifiedAltScreen((prev) => ({ active: false, openId: prev.openId || 0 }));
          scheduleInputFocus(30, true);
        }}
        onApproveBlock={(blockId, cmd, goal) => handleApproveBlock(blockId, cmd, goal)}
        onRejectBlock={(blockId) => handleCancelBlock(blockId)}
        activeInteractiveSession={activeInteractiveSession}
        onInteractivePromptChange={(prompt) => setInteractivePromptLabel(prompt)}
        onRegisterBufferReader={(fn) => {
          bufferReaderRef.current = fn;
        }}
        onInteractiveExit={handleInteractiveExit}
      />

      {/* Terminal right-click context menu */}
      {contextMenu && (
        <TerminalContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          hasSelection={contextMenu.hasSelection}
          linkUrl={contextMenu.linkUrl}
          onCopyLink={(url) => {
            navigator.clipboard.writeText(url).catch(ignoreNonFatal('AgentStreamView'));
          }}
          onOpenLink={(url) => {
            openTerminalExternalUrl(url);
          }}
          isSplitMode={isSplitMode}
          onSplitScreen={onSplitScreen}
          onUnsplitPane={onUnsplitPane}
          onCloseSplit={onCloseSplit}
          onRestoreSingle={onRestoreSingle}
          showAiProcess={showAiProcess}
          onToggleAiProcess={toggleAiProcessVisibility}
          hasCollapsibleOutputs={foldableOutputBlockIds.length > 0}
          allOutputsCollapsed={allOutputsCollapsed}
          hasCollapsedOutputs={hasCollapsedOutputs}
          onCollapseAllOutputs={handleCollapseAllOutputs}
          onExpandAllOutputs={handleExpandAllOutputs}
          onCopy={() => {
            const selection = window.getSelection();
            const sel =
              getNormalizedPromptSelectionText(selection) ?? (selection?.toString() || '');
            if (sel) {
              navigator.clipboard.writeText(sel);
            }
          }}
          onPaste={async () => {
            if (isInputDisabled) return;
            try {
              const text = await navigator.clipboard.readText();
              if (text) {
                pasteTextToInput(text);
              }
            } catch (nonFatalErr) { reportNonFatalError('AgentStreamView', nonFatalErr); }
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
            if (isInputDisabled) return;
            const sel = window.getSelection()?.toString()?.trim();
            if (sel) {
              setInput(`${t('ask_ai_diagnose_output')}${sel.slice(0, 150)}`);
              inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
            }
          }}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* Pinned quick-command bar (single-pane mode: sits right below terminal prompt, above status & control bars) */}
      {!isSplitMode && <PinnedSnippetsBar targetSessionId={session.id} />}

      {/* Remote Linux / local system metrics status bar (MobaXterm style) - disabled for network switches (telnet/serial/switch SSH), 2FA SSH hosts (avoiding secondary-connection TOTP collisions), and only active when local or authenticated & connected */}
      {!isSwitch && !sessionUsed2fa && (session.type === 'local' || session.connectionStatus === 'connected') && loginPromptStage === 'idle' && !disconnectReason && (
        <RemoteStatusBar
          session={session}
          onUpdateSessionStatus={onUpdateSessionStatus}
          onHostnameDetected={(hn) => {
            setRemoteHostname((prev) => prev || hn);
            if (hn && !hn.includes('@') && (hn.includes('>') || hn.includes(']') || hn.endsWith('#'))) {
              setIsRemoteSwitch(true);
            }
          }}
          onSessionDisconnected={(reason) => notifySessionTimeoutInTerminal(reason)}
          reconnectTrigger={reconnectTrigger}
          runtimeUser={runtimeUser}
          runtimePassword={runtimePassword}
        />
      )}

      {/* Floating Custom Skills Quick Picker Popover + Slim bottom status bar (28px) */}
      <StreamStatusFooter
        theme={theme}
        isAgentActive={isAgentActive}
        isSplitMode={isSplitMode}
        unifiedNestingDepth={unifiedNestingDepth}
        unifiedSessionChain={unifiedSessionChain}
        approvalMode={approvalMode}
        onSetApprovalMode={handleSetApprovalMode}
        onClearHistory={handleClearHistory}
        attachFileInputRef={attachFileInputRef}
        pendingAttachmentCount={pendingAttachments.length}
        onAttachFiles={(files) => handleAttachBrowserFiles(files)}
        kbEnabled={kbEnabled}
        onToggleKb={() => {
          const cur = getKbConfig();
          const next = !kbEnabled;
          setKbEnabledState(next);
          saveKbConfig({ ...cur, enabled: next });
        }}
        agentToolsEnabled={agentToolsEnabled}
        onToggleAgentTools={() => {
          const next = !agentToolsEnabled;
          setAgentToolsEnabledState(next);
          setAiToolsEnabled(next);
        }}
        savedSkills={savedSkills}
        skillsPopoverOpen={skillsPopoverOpen}
        skillsPopoverRef={skillsPopoverRef}
        skillsBtnRef={skillsBtnRef}
        onToggleSkillsPopover={() => setSkillsPopoverOpen((prev) => !prev)}
        onCloseSkillsPopover={() => setSkillsPopoverOpen(false)}
        onPickSkill={(slashCommand) => {
          setInput((prev) =>
            prev.trim()
              ? `${slashCommand} ${prev.replace(/^\/[a-zA-Z0-9_-]+\s*/, '')}`
              : `${slashCommand} `
          );
          setSkillsPopoverOpen(false);
          scheduleInputFocus(20, true);
        }}
        autoReview={autoReview}
        onToggleAutoReview={() => setAutoReview(!autoReview)}
        aiConfig={aiConfig}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
};
