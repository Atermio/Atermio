import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { Session, AiConfig, AiSuggestion, AgentToolStepSummary, AiAttachment, AiSkill, ExecutionReview, StreamBlock, CommandOutputResult, ApprovalMode, RiskLevel, TabCompletionResult } from '../types';
import { AiApprovalBlock } from './AiApprovalBlock';
import { AiReviewBlock } from './AiReviewBlock';
import { AttachmentChip } from './AttachmentChip';
import { TerminalContextMenu } from './TerminalContextMenu';
import { isAiIntent, detectSubCliKind, detectSubCliEnvironmentLabel } from '../utils/aiIntent';
import {
  suggestCommandFix,
  computeGhostSuggestions,
  computeInlineTypoHint,
  CommandFixSuggestion,
  GhostCandidate,
} from '../utils/commandCorrector';
import {
  getSharedGhostHistory,
  recordSharedGhostHistory,
  getSnippetGhostCommands,
  getEnabledPackCommands,
  GHOST_SOURCES_UPDATED_EVENT,
} from '../utils/ghostTemplates';
import { colorizeOutputToAnsi, colorizePromptToAnsi, colorizeBannerToAnsi, cleanPagerLine, stripTerminalEscapes, isPagerMarker } from '../utils/terminalColorizer';
import { SubshellVtEmulator } from '../utils/subshellVt';
import { highlightShellCommand, highlightReplStatement } from '../utils/codeHighlighter';
import { isSubshellCommand, isFullscreenTuiCommand, isInteractiveCommand, rememberInteractiveCommand, splitMultilineShellCommands } from '../utils/interactiveCommands';
import { InteractiveTerminal } from './InteractiveTerminal';
import { UnifiedAltScreenCanvas } from './UnifiedAltScreenCanvas';
import { TerminalFlowBlock } from './TerminalFlowBlock';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Loader2, RotateCcw, XCircle, ShieldCheck, ShieldAlert, RefreshCw, AlertTriangle, Bot, Sparkles, Terminal, Play, Paperclip, Wrench, Zap, X, BookOpen, History, Code2, Package, Eye, EyeOff, Lock, Unlock, ChevronDown, ChevronRight, Database } from 'lucide-react';
import {
  UnifiedSessionInfo,
  UnifiedCommandResult,
  UnifiedShellFrameInfo,
  UnifiedSessionStateEvent,
  UnifiedStreamUpdate,
  UnifiedAltScreenEvent,
  UnifiedSessionExitEvent,
  UnifiedReplEvent,
  UnifiedReplStmtEvent,
  UnifiedShellOfferEvent,
  UnifiedAsyncOutputEvent,
  ReplStatementResult,
  getReplCanvasPrograms,
  setReplCanvasPreference,
  buildHostViewPrefKey,
  getHostViewPreference,
  setHostViewPreference,
  replDialectToSubCli,
  replDialectLabel,
} from '../utils/unifiedPty';
import { loadReplHistory, recordReplHistory, replCompletionCandidates } from '../utils/replSession';
import { CanvasAiDock } from './CanvasAiDock';
import { RemoteStatusBar } from './RemoteStatusBar';
import { PinnedSnippetsBar } from './PinnedSnippetsBar';
import { isAutoLogEnabled, isAutoLogAiEnabled, appendSessionLog } from '../utils/logging';
import { PrivacyMasker, isPrivacyMaskingEnabled } from '../utils/privacyMasker';
import { extractPartialJsonString, extractPartialJsonStringArray } from '../utils/partialJsonStream';
import { getSavedAiSkills, isAiToolsEnabled, setAiToolsEnabled, resolveSlashSkillFromInput, getLocalizedSkillText } from '../utils/aiSkills';
import { getKbConfig, saveKbConfig, getSavedMcpServers, getApprovalMode, setGlobalApprovalMode } from '../utils/aiEcosystem';
import { useTheme } from '../utils/theme';
import { useI18n } from '../utils/i18n';

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function stripAnsiForPrompt(str: string): string {
  return stripTerminalEscapes(str, false);
}

function cleanSubshellVtLines(rawLines: string[], cmd?: string, prompt?: string): string {
  let lines = rawLines.slice();

  if (cmd && lines.length > 0) {
    const firstClean = stripTerminalEscapes(lines[0], false).trim();
    const cmdClean = cmd.trim();
    if (cmdClean && (firstClean === cmdClean || firstClean.endsWith(cmdClean))) {
      lines.shift();
    }
  }

  if (prompt && lines.length > 0) {
    const lastClean = stripTerminalEscapes(lines[lines.length - 1], false).trim();
    const promptClean = stripTerminalEscapes(prompt, false).trim();
    if (promptClean && (lastClean === promptClean || lastClean.endsWith(promptClean))) {
      lines.pop();
    }
  }

  lines = lines
    .filter((line) => {
      if (line.includes('export LINES=') && (line.includes('stty sane') || line.includes('HISTFILE'))) {
        return false;
      }
      const clean = stripTerminalEscapes(line, false).trim();
      if (!clean && (line.includes('\x1b') || line.trim() === '[m' || line.trim() === '[0m')) {
        return false;
      }
      return true;
    })
    .map((line) => line.replace(/[ \t]+$/, ''));

  while (lines.length > 0 && !stripTerminalEscapes(lines[0], false).trim()) {
    lines.shift();
  }
  while (lines.length > 0 && !stripTerminalEscapes(lines[lines.length - 1], false).trim()) {
    lines.pop();
  }

  return lines.join('\n');
}

function cleanSubshellStreamText(raw: string, cmd?: string, prompt?: string): string {
  // Preserve horizontal spacing when Windows ConPTY optimizes space/tab runs
  // into CSI Cursor Forward (`\x1b[nC`) before stripping non-SGR escape codes.
  const expanded = raw.replace(/\x1b\[(\d*)C/g, (_m, n) => {
    const count = Math.min(Math.max(parseInt(n || '1', 10) || 1, 1), 200);
    return ' '.repeat(count);
  });
  let text = stripTerminalEscapes(expanded, true)
    .replace(/\r\r\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  let lines = text.split('\n');

  if (cmd && lines.length > 0) {
    const firstClean = stripTerminalEscapes(lines[0], false).trim();
    const cmdClean = cmd.trim();
    if (firstClean === cmdClean || firstClean.endsWith(cmdClean)) {
      lines.shift();
    }
  }

  if (prompt && lines.length > 0) {
    const lastClean = stripTerminalEscapes(lines[lines.length - 1], false).trim();
    const promptClean = stripTerminalEscapes(prompt, false).trim();
    if (lastClean === promptClean || lastClean.endsWith(promptClean)) {
      lines.pop();
    }
  }

  // Filter out stray lines that contain ONLY ANSI color resets or internal shell startup lines
  lines = lines
    .filter((line) => {
      if (line.includes('export LINES=') && (line.includes('stty sane') || line.includes('HISTFILE'))) {
        return false;
      }
      const clean = stripTerminalEscapes(line, false).trim();
      if (!clean && (line.includes('\x1b') || line.trim() === '[m' || line.trim() === '[0m')) {
        return false;
      }
      return true;
    })
    // Trim trailing padding spaces so padded table rows never wrap onto spurious blank lines
    .map((line) => line.replace(/[ \t]+$/, ''));

  return lines.join('\n').trim();
}

/**
 * Display-only helper: when an interactive prompt (e.g. `API Key:`, `Password:`,
 * Cisco setup `[yes/no]:`, or 3-step switch `save` prompts) is actively shown in-place
 * on the live command input bar right below, omit the matching trailing line from the
 * preceding block's rendered text so the prompt never appears twice.
 * Underlying `block.data.output`, logs, and state-machine detection remain untouched.
 */
function stripTrailingDuplicatePromptLine(
  output: string,
  activePrompt: string | null | undefined
): string {
  if (!output || !activePrompt) return output;
  const target = stripAnsiForPrompt(activePrompt).trim();
  if (!target) return output;
  const lines = output.replace(/\r\n/g, '\n').split('\n');
  let lastIdx = lines.length - 1;
  while (lastIdx >= 0 && !stripAnsiForPrompt(lines[lastIdx]).trim()) {
    lastIdx--;
  }
  if (lastIdx < 0) return output;
  const lastClean = stripAnsiForPrompt(lines[lastIdx]).trim();
  if (
    lastClean === target ||
    (target.length >= 4 && lastClean.endsWith(target) && lastClean.length - target.length <= 4)
  ) {
    return lines.slice(0, lastIdx).join('\n');
  }
  return output;
}

// Stopwatch + live progress bar badge component to avoid full viewport re-renders
interface RunningCommandBadgeProps {
  command?: string;
  hasOutput: boolean;
  latestOutput?: string;
  onCancel: () => void;
}

function extractProgressPercent(output?: string): number | null {
  if (!output) return null;
  const tail = output.slice(-800);
  const lines = tail.split('\n').filter((l) => l.trim().length > 0);
  const scanCount = Math.min(3, lines.length);
  for (let i = 0; i < scanCount; i++) {
    const stripped = stripTerminalEscapes(lines[lines.length - 1 - i] || '', false);
    const matches = stripped.match(/(?:^|\s|\[|\()(\d{1,3}(?:\.\d+)?)%/g);
    if (matches && matches.length > 0) {
      const rawNum = parseFloat(matches[matches.length - 1].replace(/[^\d.]/g, ''));
      if (!Number.isNaN(rawNum) && rawNum >= 0 && rawNum <= 100) {
        return Math.round(rawNum);
      }
    }
  }
  return null;
}

const RunningCommandBadge: React.FC<RunningCommandBadgeProps> = React.memo(({
  command,
  hasOutput,
  latestOutput,
  onCancel,
}) => {
  const { t } = useI18n();
  const [elapsed, setElapsed] = useState(0);
  const progressPct = useMemo(() => extractProgressPercent(latestOutput), [latestOutput]);

  useEffect(() => {
    const startTime = Date.now();
    const timer = setInterval(() => {
      setElapsed((Date.now() - startTime) / 1000);
    }, 100);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="flex items-center justify-between gap-2 py-1 px-2.5 my-1 rounded bg-[#101726]/90 border border-cyan-800/50 shadow-sm text-xs font-mono select-none">
      <div className="flex items-center gap-2 text-cyan-400 min-w-0 flex-1">
        <Loader2 className="w-3 h-3 animate-spin flex-shrink-0" />
        <span className="text-slate-300 font-medium flex-shrink-0">
          {hasOutput ? t('streaming_output') : t('executing_cmd')}
        </span>
        {command && (
          <code className="px-1.5 py-0.2 rounded bg-slate-800 text-cyan-300 font-mono text-[11px] border border-slate-700 font-semibold truncate max-w-[340px]">
            {command}
          </code>
        )}
        {progressPct !== null && (
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <div className="w-24 h-1.5 rounded-full bg-slate-800 border border-slate-700/80 overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-indigo-500 to-cyan-400 transition-all duration-150"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <span className="text-cyan-300 text-[11px] font-semibold tabular-nums">
              {progressPct}%
            </span>
          </div>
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
  isViewSelected?: boolean;
  isAgentActive?: boolean;
  onSwitchToNativeMode?: () => void;
  onToggleAgent?: () => void;
  onOpenSettings?: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onUpdateSessionCredentials?: (user?: string, pass?: string) => void;
  onSplitScreen?: (direction: 'right' | 'down' | 'left' | 'up') => void;
  isSplitMode?: boolean;
  onCloseSplit?: () => void;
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
  onCloseSplit,
  onCloseSession,
  onCwdChange,
}) => {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const [blocks, setBlocks] = useState<StreamBlock[]>([]);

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
  const [liveAgentToolSteps, setLiveAgentToolSteps] = useState<
    Array<AgentToolStepSummary & { step_id: string }>
  >([]);
  const [isExecuting, setIsExecuting] = useState<boolean>(false);
  const [showPendingBar, setShowPendingBar] = useState<boolean>(false);
  const [showAiProcess, setShowAiProcess] = useState<boolean>(() =>
    localStorage.getItem('aiterminal_show_ai_process') !== 'false'
  );
  const [collapsedOutputBlocks, setCollapsedOutputBlocks] = useState<Record<string, boolean>>({});
  const aiOperationTokenRef = useRef<number>(0);
  const aiBusyRef = useRef<boolean>(false);
  const hasPendingApprovalRef = useRef<boolean>(false);

  // Multimodal Attachments, Diagnostic Tools, Knowledge Base & Custom Skills state
  const [pendingAttachments, setPendingAttachments] = useState<AiAttachment[]>([]);
  const [agentToolsEnabled, setAgentToolsEnabledState] = useState<boolean>(() => isAiToolsEnabled());
  const [kbEnabled, setKbEnabledState] = useState<boolean>(() => getKbConfig().enabled);
  const [savedSkills, setSavedSkills] = useState<AiSkill[]>(() => getSavedAiSkills());
  const [skillsPopoverOpen, setSkillsPopoverOpen] = useState<boolean>(false);
  const [slashPaletteDismissed, setSlashPaletteDismissed] = useState<boolean>(false);
  const [slashMenuIdx, setSlashMenuIdx] = useState<number>(0);
  const [slashPopoverPos, setSlashPopoverPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    width: number;
  } | null>(null);
  // Multi-source Ghost Autocomplete Candidate List state (strictly non-intrusive, zero history conflict)
  const [ghostListAutoShow, setGhostListAutoShow] = useState<boolean>(() => {
    try {
      return localStorage.getItem('aiterminal_ghost_list_auto') !== 'false';
    } catch {
      return true;
    }
  });
  const [ghostListDismissed, setGhostListDismissed] = useState<boolean>(false);
  const [ghostListManualOpen, setGhostListManualOpen] = useState<boolean>(false);
  const [ghostListIdx, setGhostListIdx] = useState<number>(-1);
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
    initialData?: string;
    openId?: number;
  }>({
    active: false,
    openId: 0,
  });
  const [isEnablingBlocks, setIsEnablingBlocks] = useState<boolean>(false);
  const unifiedAltScreenRef = useRef<boolean>(false);
  unifiedAltScreenRef.current = unifiedAltScreen.active;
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
  const triggerAiReviewRef = useRef<
    (cleanOutput: string, cmd: string, goal?: string, dialect?: string) => Promise<void>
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
  const [ghostPopoverPos, setGhostPopoverPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    width: number;
  } | null>(null);
  const ghostListContainerRef = useRef<HTMLDivElement>(null);
  const skillsPopoverRef = useRef<HTMLDivElement>(null);
  const skillsBtnRef = useRef<HTMLButtonElement>(null);
  const attachFileInputRef = useRef<HTMLInputElement>(null);

  // Auto-hide Skills quick picker popover on outside click, focus loss, or Escape
  useEffect(() => {
    if (!skillsPopoverOpen) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (skillsPopoverRef.current?.contains(target) || skillsBtnRef.current?.contains(target))
      ) {
        return;
      }
      setSkillsPopoverOpen(false);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSkillsPopoverOpen(false);
      }
    };
    const handleWindowBlur = () => setSkillsPopoverOpen(false);
    document.addEventListener('mousedown', handleOutside, true);
    document.addEventListener('keydown', handleKey, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('mousedown', handleOutside, true);
      document.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [skillsPopoverOpen]);

  useEffect(() => {
    const syncSkills = () => {
      setSavedSkills(getSavedAiSkills());
      setAgentToolsEnabledState(isAiToolsEnabled());
      setKbEnabledState(getKbConfig().enabled);
    };
    window.addEventListener('aiterminal_skills_updated', syncSkills);
    window.addEventListener('aiterminal_kb_updated', syncSkills);
    window.addEventListener('aiterminal_backup_imported', syncSkills);
    return () => {
      window.removeEventListener('aiterminal_skills_updated', syncSkills);
      window.removeEventListener('aiterminal_kb_updated', syncSkills);
      window.removeEventListener('aiterminal_backup_imported', syncSkills);
    };
  }, []);

  // Reset live tool trace whenever AI thinking ends, and listen to real-time agent-tool-step events
  useEffect(() => {
    if (!isAiThinking) {
      setLiveAgentToolSteps([]);
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<{
      session_id: string;
      step_id: string;
      tool_name: string;
      action?: string;
      status: 'running' | 'ok' | 'error';
      summary: string;
      duration_ms: number;
    }>('agent-tool-step', (ev) => {
      if (disposed || !ev.payload) return;
      const p = ev.payload;
      if (p.session_id && p.session_id !== session.id) return;
      setLiveAgentToolSteps((prev) => {
        const idx = prev.findIndex((item) => item.step_id === p.step_id);
        const entry = {
          step_id: p.step_id,
          tool_name: p.tool_name,
          action: p.action,
          status: p.status,
          summary: p.summary,
          duration_ms: p.duration_ms,
        };
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = entry;
          return copy;
        }
        return [...prev, entry];
      });
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isAiThinking, session.id]);

  const addFileAsAttachment = useCallback((file: File) => {
    if (file.size > 4 * 1024 * 1024) {
      return;
    }
    const isImg = file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result || '');
      if (!content) return;
      setPendingAttachments((prev) => [
        ...prev,
        {
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: file.name || (isImg ? 'clipboard_image.png' : 'attachment.txt'),
          kind: isImg ? 'image' : 'text',
          content,
          sizeBytes: file.size,
          mimeType: file.type || undefined,
        },
      ]);
    };
    if (isImg) {
      reader.readAsDataURL(file);
    } else {
      reader.readAsText(file);
    }
  }, []);

  // Interactive full-screen terminal session state (top, htop, watch, vim, less, etc.)
  const [activeInteractiveSession, setActiveInteractiveSession] = useState<{
    id: string;
    command: string;
    remoteSession: any | null;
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

  const userScrolledUpRef = useRef<boolean>(false);
  const lastScrollTopRef = useRef<number>(0);
  const programmaticScrollUntilRef = useRef<number>(0);
  const lastUserScrollUpAtRef = useRef<number>(0);

  // Remote terminal login / setup stage ('idle': normal execution; 'need_user': waiting for username; 'need_password': waiting for password; 'need_setup_input': device setup wizard / confirm dialog; 'authenticating': authenticating)
  type LoginPromptStage = 'idle' | 'need_user' | 'need_password' | 'need_setup_input' | 'authenticating';

  // Dynamic runtime credentials (supports connecting without credentials initially)
  const MAX_AUTH_RETRIES = 3;
  const authRetryCountRef = useRef<number>(0);
  const authAbortedRef = useRef<boolean>(false);
  // Explicitly saved password in session configuration (immutable throughout session lifetime)
  const isPasswordConfiguredRef = useRef<boolean>(Boolean((session.password || '').trim()));
  const [runtimeUser, setRuntimeUser] = useState<string>(() => (session.user || '').trim());
  const runtimeUserRef = useRef<string>((session.user || '').trim());
  runtimeUserRef.current = runtimeUser;
  const [runtimePassword, setRuntimePassword] = useState<string>(() => session.password || '');
  const [loginPromptStage, setLoginPromptStage] = useState<LoginPromptStage>('idle');
  const [setupPromptLabel, setSetupPromptLabel] = useState<string>('');

  // Command cancellation and connection lock flags
  const isCancellingRef = useRef<boolean>(false);
  const hasConnectedOnceRef = useRef<boolean>(false);
  const lastConnectNonceRef = useRef<number | undefined>(session.connectNonce);
  const runningExecutionIdRef = useRef<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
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

  // Deduplicate SIGINT ^C indicator in terminal output
  const appendCtrlC = (currentText: string | undefined): string => {
    const trimmed = (currentText || '').replace(/^\r?\n+/, '').trimEnd();
    if (!trimmed) return '^C';
    if (trimmed.endsWith('^C') || /(?:^|\n)\^C(?:\n|$)/.test(trimmed)) return trimmed;
    return `${trimmed}\n^C`;
  };

  const isCommandNotFoundOutput = (out?: string, switchMode?: boolean): boolean => {
    if (!out) return false;
    const isShellNotFound =
      out.includes('CommandNotFoundException') ||
      out.includes('command not found') ||
      out.includes('未找到命令') ||
      out.includes('找不到命令') ||
      out.includes('命令未找到') ||
      out.includes('未找到该命令') ||
      out.includes('无此命令') ||
      /无法将[“"'‘].*项识别为/.test(out) ||
      out.includes('不是内部或外部命令') ||
      out.includes('is not recognized as an internal or external command');
    if (isShellNotFound) return true;
    const allowSwitchPhrases = switchMode !== undefined ? switchMode : isSwitch;
    if (!allowSwitchPhrases) return false;
    return (
      out.includes('Unknown command') ||
      out.includes('% Ambiguous command') ||
      out.includes('% Unrecognized command') ||
      out.includes('% Incomplete command') ||
      out.includes('% Invalid input') ||
      out.includes('% Wrong parameter') ||
      out.includes('% Too many parameters') ||
      out.includes('% Bad command') ||
      out.includes('Ambiguous command') ||
      out.includes('Unrecognized command') ||
      out.includes('Incomplete command') ||
      out.includes('Invalid input') ||
      out.includes('Wrong parameter') ||
      out.includes('Too many parameters')
    );
  };

  /**
   * Filters out well-known non-error non-zero exit codes (e.g. `systemctl status` returning 3 for an
   * inactive service, `diff` returning 1 when files differ, or cleanly closed interactive sessions
   * like `telnet`/`vim`/`less`/`exit`) so the AI error troubleshooting banner never misfires.
   */
  const isNonErrorNonZeroExit = (
    cmd: string,
    exitCode: number,
    output: string,
    usedInteractiveCanvas: boolean = false
  ): boolean => {
    if (exitCode === 0 || exitCode === 130) return true;
    const trimmed = cmd.trim();
    if (!trimmed) return false;
    const tokens = trimmed.split(/\s+/);
    const first = tokens[0].toLowerCase();
    const second = (tokens[1] || '').toLowerCase();
    const lowerOut = output.toLowerCase();

    // Normal shell exit / logout
    if (first === 'exit' || first === 'logout' || first === 'quit') {
      return true;
    }

    // `diff` / `cmp`: exit code 1 means differences were found (normal), >= 2 is a real error
    if ((first === 'diff' || first === 'cmp') && exitCode === 1) {
      return true;
    }

    // `systemctl status` / `service <name> status`: LSB exit code 3 means unit is inactive/stopped
    const isSystemctlStatus =
      (first === 'systemctl' && second === 'status') ||
      (first === 'sudo' && second === 'systemctl' && (tokens[2] || '').toLowerCase() === 'status') ||
      (first === 'service' && tokens.some((tk) => tk.toLowerCase() === 'status'));
    if (
      isSystemctlStatus &&
      exitCode === 3 &&
      !lowerOut.includes('could not be found') &&
      !lowerOut.includes('not-found')
    ) {
      return true;
    }

    // Any command that ran interactively inside Alt-Screen or NativeCanvas (dynamically promoted via CSI
    // or runtime REPL detection, reported by the PTY backend as `usedInteractiveCanvas`) or nested shell
    // (`ssh`/`su`/`sudo -i`) — exiting non-zero on user Esc / Cancel / Ctrl+C is normal unless an explicit
    // launch/connection error occurred.
    const isInteractiveCli =
      usedInteractiveCanvas ||
      first === 'ssh' ||
      first === 'su' ||
      (first === 'sudo' && (second === '-i' || second === '-s' || second === 'su'));
    if (isInteractiveCli) {
      const hasExplicitLaunchOrConnFailure =
        isCommandNotFoundOutput(output, false) ||
        /(?:connection refused|unable to connect|no route to host|could not resolve|name or service not known|network is unreachable|permission denied|authentication fail|认证失败|鉴定故障|access denied|can't connect|cannot execute|timed out|operation timed out)/i.test(
          lowerOut
        );
      if (!hasExplicitLaunchOrConnFailure) {
        return true;
      }
    }

    return false;
  };

  // Current working directory and remote hostname state
  const [currentCwd, setCurrentCwd] = useState<string>('~');
  const currentCwdRef = useRef<string>('~');
  currentCwdRef.current = currentCwd;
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

  // Query backend whether the persistent SSH session is connected to a network switch
  useEffect(() => {
    if (session.type === 'ssh' && session.connectionStatus === 'connected') {
      invoke<boolean>('check_ssh_session_is_switch', { sessionId: session.id })
        .then((sw) => {
          if (sw) setIsRemoteSwitch(true);
        })
        .catch(() => {});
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
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    }, 1000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [session.id, session.type, session.connectionStatus, isSwitch, hasSshBgJobs, isExecuting]);

  // Scroll to bottom and focus input on tab activation
  useEffect(() => {
    if (isActive) {
      scrollToBottom(true);
      setTimeout(() => {
        if (!inputRef.current?.disabled) {
          inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
        }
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
    unifiedPromptRef.current = '';
    setUnifiedPrompt('');
    setIsRemoteSwitch(false);
    setDisconnectReason(null);
    setIsReconnecting(false);
    setSetupPromptLabel('');
    authRetryCountRef.current = 0;
    authAbortedRef.current = false;
    hasAppendedTimeoutNoticeRef.current = false;
    isCancellingRef.current = false;

    const initialUser = (session.user || '').trim();
    const initialPass = session.password || '';
    setRuntimeUser(initialUser);
    setRuntimePassword(initialPass);

    if (session.type === 'ssh' || session.type === 'telnet') {
      const host = (session.host || '').trim();
      const port = session.port || (session.type === 'telnet' ? 23 : 22);

      if (!host) {
        setLoginPromptStage('idle');
        onUpdateSessionStatus?.('error');
        setDisconnectReason('No remote host specified');
        setBlocks((prev) => [
          ...prev,
          {
            id: `err-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: t('no_remote_host_specified'),
              status: 'error',
            },
          },
        ]);
        return;
      }

      onUpdateSessionStatus?.('connecting');
      setLoginPromptStage('idle');

      let cancelled = false;
      const probeNonce = session.connectNonce;

      invoke<boolean>('check_host_port_reachable', {
        host,
        port,
        timeoutMs: 3000,
        jumpHost: session.jumpHost || null,
        language: lang,
      })
        .then((reachable) => {
          if (cancelled || lastConnectNonceRef.current !== probeNonce) return;
          if (!reachable) {
            throw new Error(`Host '${host}:${port}' is unreachable.`);
          }

          // Telnet appliances provide interactive login prompts over the channel
          if (session.type === 'telnet') {
            if (!hasConnectedOnceRef.current) {
              hasConnectedOnceRef.current = true;
              handleConnectTelnetSession(initialUser || '', initialPass || '');
            }
            return;
          }

          // Reachability confirmed! Now check whether username or password is required
          if (!initialUser) {
            setLoginPromptStage('need_user');
            return;
          }

          const needsPass = session.authType !== 'key' && !initialPass;
          if (needsPass) {
            setLoginPromptStage('need_password');
            return;
          }

          // Auto-connect configured sessions on open
          if (!hasConnectedOnceRef.current) {
            hasConnectedOnceRef.current = true;
            connectWithCredentials(initialUser, initialPass);
          }
        })
        .catch((err) => {
          if (cancelled || lastConnectNonceRef.current !== probeNonce) return;
          const errMsg = typeof err === 'string' ? err : err?.message || String(err);
          setLoginPromptStage('idle');
          setDisconnectReason(errMsg);
          onUpdateSessionStatus?.('error');
          setBlocks((prev) => [
            ...prev,
            {
              id: `probe-fail-${Date.now()}`,
              type: 'command_output',
              timestamp: Date.now(),
              data: {
                command: '',
                output: `${session.type}: ${errMsg}`,
                status: 'error',
              },
            },
          ]);
          scrollToBottom(true);
        });

      return () => {
        cancelled = true;
        if (session.type === 'telnet') {
          invoke('close_telnet_session', { sessionId: session.id }).catch(() => {});
        } else if (session.type === 'ssh') {
          invoke('unified_pty_close', { sessionId: session.id }).catch(() => {});
          setUnifiedActive(false);
          setUnifiedAltScreen({ active: false });
        }
      };
    }

    if (session.type === 'serial') {
      if (!hasConnectedOnceRef.current) {
        hasConnectedOnceRef.current = true;
        handleConnectSerialSession(initialUser || '', initialPass || '');
      }
      return () => {
        invoke('close_telnet_session', { sessionId: session.id }).catch(() => {});
      };
    }

    setLoginPromptStage('idle');
    loadNativeCommandHistory(null);

    // Immediately hydrate real local shell CWD, username, and hostname so the initial prompt
    // displays the actual working directory from frame 1 instead of a stale `~` placeholder.
    let localCancelled = false;
    invoke<{ cwd: string; user: string; hostname: string; home: string }>('get_local_shell_context')
      .then((ctx) => {
        if (localCancelled || !ctx) return;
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
      .catch(() => {});

    return () => {
      localCancelled = true;
      invoke('unified_pty_close', { sessionId: session.id }).catch(() => {});
      setUnifiedActive(false);
      setUnifiedAltScreen({ active: false });
      setUnifiedNestingDepth(0);
      setUnifiedShellStack([]);
      setUnifiedSessionChain('');
      setUnifiedOsName('');
      activeHostKeyRef.current = '';
      hostHistoriesRef.current.clear();
      fetchedHostHistoryKeysRef.current.clear();
    };
  }, [session.id, session.connectNonce]);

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
          .catch(() => {});
      }
    },
    [session.id]
  );

  // Open persistent Unified Real PTY unconditionally for local PowerShell / Bash / Zsh sessions
  useEffect(() => {
    if (session.type !== 'local') return;
    let cancelled = false;
    invoke<UnifiedSessionInfo>('unified_pty_open_local', {
      sessionId: session.id,
      cwd: currentCwdRef.current && currentCwdRef.current !== '~' ? currentCwdRef.current : null,
      cols: calculateTermCols(),
      rows: calculateTermRows(),
    })
      .then((info) => {
        if (cancelled) {
          invoke('unified_pty_close', { sessionId: session.id }).catch(() => {});
          return;
        }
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
        }
        if (typeof info.prompt === 'string') {
          const nextP = info.prompt.trim();
          unifiedPromptRef.current = nextP;
          setUnifiedPrompt(nextP);
        }
      })
      .catch((err) => {
        console.error('Unified local PTY initialization failed:', err);
        if (!cancelled) setUnifiedActive(false);
      });

    return () => {
      cancelled = true;
    };
  }, [session.id, session.type, session.connectNonce, setUnifiedActive]);

  // Subscribe to Unified Real PTY streaming output, state machine updates, Alt-Screen/NativeCanvas, and unexpected exit
  useEffect(() => {
    let mounted = true;
    let rafId: number | null = null;
    let pendingUpdate: UnifiedStreamUpdate | null = null;
    const unlisteners: Array<() => void> = [];

    const flushUnifiedStream = () => {
      rafId = null;
      const upd = pendingUpdate;
      pendingUpdate = null;
      if (!mounted || !upd) return;
      if (finalizedUnifiedExecIdsRef.current.has(upd.execution_id)) return;
      setUnifiedPasswordHint(Boolean(upd.is_password_hint));
      setUnifiedWaitingForInput(Boolean(upd.waiting_for_input));
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === upd.execution_id &&
          b.type === 'command_output' &&
          b.data.status === 'running' &&
          !b.data.replHeader
            ? {
                ...b,
                data: {
                  ...b.data,
                  output: upd.output,
                },
              }
            : b
        )
      );
    };

    listen<UnifiedStreamUpdate>('unified-pty-stream', (ev) => {
      if (!mounted || ev.payload?.session_id !== session.id) return;
      if (finalizedUnifiedExecIdsRef.current.has(ev.payload.execution_id)) return;
      pendingUpdate = ev.payload;
      if (rafId === null) {
        rafId = requestAnimationFrame(flushUnifiedStream);
      }
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    listen<UnifiedSessionStateEvent>('unified-pty-state', (ev) => {
      if (!mounted || ev.payload?.session_id !== session.id) return;
      const st = ev.payload;
      setUnifiedShellStack(st.stack || []);
      setUnifiedNestingDepth(st.active_depth || 0);
      setUnifiedSessionChain(st.session_chain || '');
      const top = st.stack && st.stack.length > 0 ? st.stack[st.stack.length - 1] : null;
      if (top) {
        if (top.os_name) setUnifiedOsName(top.os_name);
        if (top.cwd) {
          currentCwdRef.current = top.cwd;
          setCurrentCwd(top.cwd);
          syncRootCwdToSftp(top.cwd, st.active_depth || 0);
        }
        if (top.hostname) setRemoteHostname(top.hostname);
        if (top.user) setRuntimeUser(top.user);
        if (typeof top.prompt === 'string') {
          const nextP = top.prompt.trim();
          unifiedPromptRef.current = nextP;
          setUnifiedPrompt(nextP);
        }
        if (st.phase === 'idle' && top.host_key) {
          switchActiveHostHistory(top.host_key, st.active_depth || 0);
        }
      }
      // Self-heal interactive canvas visibility if an alt-screen/native-canvas transition event ever raced mount/reconnect
      if (st.phase === 'native_canvas' || st.phase === 'alt_screen') {
        const expectedMode: 'native' | 'alt_screen' =
          st.phase === 'native_canvas' ? 'native' : 'alt_screen';
        setUnifiedAltScreen((prev) =>
          prev.active
            ? prev
            : {
                active: true,
                mode: expectedMode,
                allowHookInject: false,
                openId: (prev.openId || 0) + 1,
              }
        );
      } else if (st.phase === 'idle' && unifiedAltScreenRef.current) {
        setUnifiedAltScreen((prev) => (prev.active ? { active: false, openId: prev.openId || 0 } : prev));
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 30);
      }
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    listen<UnifiedAltScreenEvent>('unified-pty-alt-screen', (ev) => {
      if (!mounted || ev.payload?.session_id !== session.id) return;
      if (ev.payload.active) {
        setUnifiedWaitingForInput(false);
        setUnifiedAltScreen((prev) => ({
          active: true,
          mode: ev.payload.mode || 'alt_screen',
          allowHookInject: Boolean(ev.payload.allow_hook_inject),
          initialData: ev.payload.initial_data || undefined,
          openId: (prev.openId || 0) + 1,
        }));
      } else {
        setIsEnablingBlocks(false);
        setUnifiedAltScreen((prev) => ({ active: false, openId: prev.openId || 0 }));
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 30);
      }
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    // Smart REPL session lifecycle (entered / exited / view mode switched / canvas transcript archived)
    listen<UnifiedReplEvent>('unified-pty-repl', (ev) => {
      if (!mounted || ev.payload?.session_id !== session.id) return;
      const p = ev.payload;
      if (!p.active) {
        setReplSession(null);
        return;
      }
      const isEntry = !replSessionRef.current;
      if (isEntry) {
        replHistoryRef.current = loadReplHistory(p.dialect);
        replHistoryIndexRef.current = replHistoryRef.current.length;
      }
      setShellOfferPrompt(null);
      setUnifiedWaitingForInput(false);
      const nextReplState = {
        dialect: p.dialect,
        prompt: p.prompt || replSessionRef.current?.prompt || '',
        activePrompt: p.prompt || replSessionRef.current?.activePrompt || '',
        launchCommand: p.launch_command,
        programKey: p.program_key,
        mode: p.mode,
        bannerVersion: p.banner_version,
        outerExecId: p.outer_exec_id,
        isShellFallback: p.is_shell_fallback,
        inContinuation: replSessionRef.current?.inContinuation ?? false,
        runningExecId: replSessionRef.current?.runningExecId ?? null,
      };
      replSessionRef.current = nextReplState;
      setReplSession(nextReplState);
      if (isEntry && p.outer_exec_id) {
        markUnifiedExecFinalized(p.outer_exec_id);
        // The launcher block keeps only the connection banner and becomes the REPL session header.
        // If the REPL was launched externally (e.g. MCP `start_interactive_command`) without a
        // frontend block yet, synthesize the launcher header block so banner & canvas history stay 1:1.
        setBlocks((prev) => {
          const hasOuter = prev.some(
            (b) => b.id === p.outer_exec_id && b.type === 'command_output'
          );
          if (hasOuter) {
            return prev.map((b) =>
              b.id === p.outer_exec_id && b.type === 'command_output'
                ? {
                    ...b,
                    data: {
                      ...b.data,
                      output: p.banner || '',
                      replHeader: {
                        dialect: p.dialect,
                        version: p.banner_version || null,
                        program: p.program_key,
                      },
                    },
                  }
                : b
            );
          }
          const added: typeof prev = [];
          if (p.launch_command) {
            added.push({
              id: `${p.outer_exec_id}-prompt`,
              type: 'user_prompt',
              timestamp: Date.now(),
              data: {
                promptText: p.launch_command,
                promptPrefix: getFormattedPrompt(),
                isAiIntent: false,
              },
            });
          }
          added.push({
            id: p.outer_exec_id,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: p.launch_command || p.program_key,
              output: p.banner || '',
              status: 'running',
              replHeader: {
                dialect: p.dialect,
                version: p.banner_version || null,
                program: p.program_key,
              },
            },
          });
          return [...prev, ...added];
        });

        // If an AI-triggered command's launcher just entered a live Smart REPL (e.g. `docker exec -it ... mysql`),
        // evaluate goal achievement immediately instead of waiting until the user manually exits the REPL!
        const pendingAi = pendingAiOuterExecRef.current;
        if (pendingAi && pendingAi.execId === p.outer_exec_id && !pendingAi.reviewedOnReplEntry) {
          pendingAi.reviewedOnReplEntry = true;
          const bannerClean = stripTerminalEscapes(p.banner || '', false).trim();
          const replEntryOut = [
            bannerClean,
            p.prompt ? `[Active Interactive REPL: ${p.dialect} | Prompt: ${p.prompt}]` : '',
          ]
            .filter(Boolean)
            .join('\n');

          if (activeCopilotExecReqRef.current) {
            const reqId = activeCopilotExecReqRef.current;
            activeCopilotExecReqRef.current = null;
            window.dispatchEvent(
              new CustomEvent('aiterminal-copilot-exec-state', {
                detail: {
                  executionReqId: reqId,
                  phase: 'completed',
                  exitCode: 0,
                  durationMs: 0,
                  outputPreview: replEntryOut.slice(0, 800),
                },
              })
            );
          }

          triggerAiReviewRef.current(
            replEntryOut || `Entered ${p.dialect} interactive REPL (${p.prompt || '>'})`,
            pendingAi.command,
            pendingAi.goal,
            p.dialect
          );
        }
      }
      if (p.archived_transcript) {
        setBlocks((prev) => [
          ...prev,
          {
            id: `repl-canvas-archive-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              output: p.archived_transcript,
              status: 'info',
              replArchive: true,
              replDialect: p.dialect,
            },
          },
        ]);
      }
      if (p.mode === 'blocks') {
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 30);
      }
      scrollToBottom(true);
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    // Smart REPL statement lifecycle: mirrors Copilot / MCP statements as blocks and finalizes every block
    listen<UnifiedReplStmtEvent>('unified-pty-repl-stmt', (ev) => {
      if (!mounted || ev.payload?.session_id !== session.id) return;
      const p = ev.payload;
      if (p.phase === 'started') {
        setReplSession((prev) => (prev ? { ...prev, runningExecId: p.exec_id } : prev));
        if (p.origin !== 'user' && p.origin !== 'ai') {
          setBlocks((prev) => {
            if (prev.some((b) => b.id === p.exec_id)) return prev;
            return [
              ...prev,
              {
                id: `${p.exec_id}-prompt`,
                type: 'user_prompt',
                timestamp: Date.now(),
                data: {
                  promptText: p.statement,
                  promptPrefix: p.prompt,
                  isAiIntent: false,
                  isAiExecutedCmd: true,
                  replStatement: true,
                  replDialect: replSessionRef.current?.dialect,
                  replOrigin: p.origin,
                },
              },
              {
                id: p.exec_id,
                type: 'command_output',
                timestamp: Date.now(),
                data: {
                  output: '',
                  status: 'running',
                  command: p.statement,
                  replStatement: true,
                },
              },
            ];
          });
          scrollToBottom(true);
        }
        return;
      }
      const r = p.result;
      markUnifiedExecFinalized(p.exec_id);
      setReplSession((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          runningExecId: prev.runningExecId === p.exec_id ? null : prev.runningExecId,
          inContinuation: Boolean(r?.continuation),
          activePrompt: r?.prompt_after || prev.activePrompt,
          prompt: r && !r.continuation && r.prompt_after ? r.prompt_after : prev.prompt,
        };
      });
      if (r) {
        if (p.origin !== 'user' && p.origin !== 'ai' && isAutoLogEnabled()) {
          const originTag = p.origin === 'mcp' ? '[MCP]' : '[Copilot]';
          const statusNote = r.cancelled ? ' (Cancelled)' : r.error_line ? ' (Error)' : '';
          const promptPrefix = (p.prompt || '').trim();
          const logText = `[${new Date().toLocaleTimeString()}] ${originTag} ${promptPrefix ? `${promptPrefix} ` : ''}${p.statement}${statusNote} (${r.duration_ms}ms)\n${r.stdout_plain || ''}\n`;
          appendSessionLog(
            session.id,
            session.name || session.host || session.type,
            session.host,
            logText
          ).catch(() => {});
        }
        setBlocks((prev) =>
          prev.map((b) =>
            b.id === p.exec_id && b.type === 'command_output'
              ? {
                  ...b,
                  data: {
                    ...b.data,
                    output: r.stdout,
                    status: r.cancelled ? 'cancelled' : r.error_line ? 'error' : 'success',
                    executionTimeMs: r.duration_ms,
                    replMeta: {
                      rows: r.rows ?? null,
                      elapsed: r.elapsed ?? null,
                      errorLine: r.error_line ?? null,
                      pagerPartial: r.pager_partial,
                      continuation: r.continuation,
                      dialect: r.dialect,
                    },
                  },
                }
              : b
          )
        );
      }
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    // Unverified POSIX shell prompt (e.g. after `telnet` login): offer one-click smart blocks
    listen<UnifiedShellOfferEvent>('unified-pty-shell-offer', (ev) => {
      if (!mounted || ev.payload?.session_id !== session.id) return;
      setShellOfferPrompt(ev.payload.prompt || '');
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    // Unsolicited background/detached PTY output while idle (e.g. GUI timeout errors, `&` jobs)
    // or archived raw-shell transcript upon returning from raw terminal mode.
    listen<UnifiedAsyncOutputEvent>('unified-pty-async-output', (ev) => {
      if (!mounted || ev.payload?.session_id !== session.id) return;
      const { block_id, output, is_archive } = ev.payload;
      if (!block_id || !output || !output.trim()) return;
      setBlocks((prev) => {
        const idx = prev.findIndex((b) => b && b.id === block_id);
        if (idx >= 0) {
          const updated = [...prev];
          updated[idx] = {
            ...updated[idx],
            data: {
              ...updated[idx].data,
              output,
            },
          };
          return updated;
        }
        return [
          ...prev,
          {
            id: block_id,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              output,
              status: 'info',
              isAsyncOutput: !is_archive,
              rawShellArchive: Boolean(is_archive),
            },
          },
        ];
      });
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    listen<UnifiedSessionExitEvent>('unified-pty-exit', (ev) => {
      if (!mounted || ev.payload?.session_id !== session.id) return;
      setUnifiedActive(false);
      setUnifiedAltScreen({ active: false });
      setReplSession(null);
      setShellOfferPrompt(null);
      setUnifiedPasswordHint(false);
      setUnifiedWaitingForInput(false);
      setManualPasswordMask(false);
      setUnifiedNestingDepth(0);
      setUnifiedShellStack([]);
      setUnifiedSessionChain('');
      // If an idle remote SSH unified PTY drops unexpectedly, update connection status immediately
      if (session.type === 'ssh' && !runningExecutionIdRef.current) {
        onUpdateSessionStatus?.('disconnected');
        setDisconnectReason(t('ssh_session_timed_out_reconnect'));
      }
    }).then((fn) => {
      if (mounted) unlisteners.push(fn);
      else fn();
    });

    return () => {
      mounted = false;
      rootCwdRef.current = '~';
      if (rafId !== null) cancelAnimationFrame(rafId);
      for (const u of unlisteners) u();
    };
  }, [session.id, setUnifiedActive, switchActiveHostHistory, syncRootCwdToSftp]);

  // Keep Unified Real PTY columns synchronized with viewport width when in block stream mode
  useEffect(() => {
    if (!unifiedPtyActive || unifiedAltScreen.active) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const syncSize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const cols = calculateTermCols();
        const rows = calculateTermRows();
        invoke('unified_pty_resize', { sessionId: session.id, cols, rows }).catch(() => {});
      }, 100);
    };
    const obs = new ResizeObserver(syncSize);
    obs.observe(el);
    return () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      obs.disconnect();
    };
  }, [session.id, unifiedPtyActive, unifiedAltScreen.active]);

  // Global keyboard listener：
  // 1. Ctrl+C: Cancel running streaming command immediately
  // 2. Ctrl+E / Shift+End: Extend text selection to end of buffer
  useEffect(() => {
    const onGlobalKeyDown = (ev: KeyboardEvent) => {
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
          handleReplCtrlC();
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
          handleCancelExecution(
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

  // Listen for streaming command output (command-output-chunk), using requestAnimationFrame frame buffer debouncing to prevent flickering
  useEffect(() => {
    let unlistenFn: (() => void) | null = null;
    let isMounted = true;
    const pendingChunks: Record<string, string[]> = {};
    const inPlaceLineState: Record<string, boolean> = {};
    let rafId: number | null = null;

    const flushChunks = () => {
      rafId = null;
      const entries = Object.entries(pendingChunks);
      if (entries.length === 0) return;

      const batchMap = new Map<string, string[]>();
      for (const [id, lines] of entries) {
        if (lines.length > 0) {
          batchMap.set(id, [...lines]);
        }
      }
      for (const key of Object.keys(pendingChunks)) {
        delete pendingChunks[key];
      }
      if (batchMap.size === 0) return;

      setBlocks((prev) =>
        prev.map((b) => {
          if (b.type !== 'command_output' || b.data.status !== 'running') return b;
          const rawBatch = batchMap.get(b.id);
          if (!rawBatch || rawBatch.length === 0) return b;

          let out = b.data.output || '';
          let lastWasCr = Boolean(inPlaceLineState[b.id]);
          let awaitingInlinePrompt = Boolean(b.data.awaitingInlinePrompt);

          for (const rawLine of rawBatch) {
            if (rawLine === '\x1f__AITERM_RESET__') {
              // Seamless backend retry (e.g. auto-upgrading an unlisted command to inline PTY)
              out = '';
              lastWasCr = false;
              awaitingInlinePrompt = false;
              continue;
            }
            if (rawLine === '\n') {
              // Commit preceding CR line so subsequent output starts on a new line
              lastWasCr = false;
              continue;
            }
            const isLivePromptChunk = rawLine.startsWith('\x1e');
            const payloadLine = isLivePromptChunk ? rawLine.slice(1) : rawLine;
            const isCrUpdate = !isLivePromptChunk && payloadLine.startsWith('\r');
            const strippedLine = stripTerminalEscapes(
              cleanPagerLine(isCrUpdate ? payloadLine.slice(1) : payloadLine),
              true
            );
            if (isLivePromptChunk) {
              awaitingInlinePrompt = true;
            } else if (!isCrUpdate && strippedLine.trim().length > 0) {
              awaitingInlinePrompt = false;
            }

            if (
              strippedLine.includes('---- More') ||
              strippedLine.includes('--More--') ||
              strippedLine.includes('<BL3F-') ||
              strippedLine.includes('[BL3F-')
            ) {
              setIsRemoteSwitch(true);
            }
            if (isSwitch && (strippedLine.trim() === '^C' || strippedLine.trim().startsWith('^C'))) {
              continue;
            }

            if (out.includes('---- More') || out.includes('--More--')) {
              const prevLines = out.split('\n');
              while (prevLines.length > 0) {
                const last = prevLines[prevLines.length - 1].trim();
                if (last === '' || isPagerMarker(last)) {
                  prevLines.pop();
                } else {
                  break;
                }
              }
              out = prevLines.join('\n');
            }

            if (lastWasCr) {
              // Overwrite the trailing in-place progress line smoothly
              const lastNl = out.lastIndexOf('\n');
              out = lastNl >= 0 ? `${out.slice(0, lastNl + 1)}${strippedLine}` : strippedLine;
              lastWasCr = isCrUpdate;
              continue;
            }

            if (!strippedLine) {
              lastWasCr = isCrUpdate;
              continue;
            }

            const prevNonEmpty = out
              .split('\n')
              .filter((l: string) => l.trim().length > 0)
              .pop()
              ?.trim();
            if (
              !isCrUpdate &&
              prevNonEmpty &&
              ((!out.endsWith('\n') &&
                (strippedLine.trim() === prevNonEmpty ||
                  strippedLine.trim().replace(/\s+/g, '') === prevNonEmpty.replace(/\s+/g, ''))) ||
                (out.endsWith('\n') &&
                  /[:：?？]\s+\S+$/.test(prevNonEmpty) &&
                  (strippedLine.trim() === prevNonEmpty ||
                    prevNonEmpty.endsWith(`: ${strippedLine.trim()}`) ||
                    prevNonEmpty.endsWith(`:${strippedLine.trim()}`))))
            ) {
              continue;
            }

            const isPromptContinuation =
              !out.endsWith('\n') &&
              (/[:：?？][ \t]*$/.test(out) ||
                /\b(?:\[y\/n\]|\(y\/n\)|\[yes\/no\]|\(yes\/no\))[ \t]*$/i.test(out));
            out = out
              ? isPromptContinuation
                ? `${out}${out.endsWith(' ') ? '' : ' '}${strippedLine}`
                : `${out.endsWith('\n') ? out : `${out}\n`}${strippedLine}`
              : strippedLine;
            lastWasCr = isCrUpdate;
          }

          inPlaceLineState[b.id] = lastWasCr;
          return {
            ...b,
            data: {
              ...b.data,
              output: out,
              awaitingInlinePrompt,
            },
          };
        })
      );
    };

    const seenFirstFlush = new Set<string>();

    listen<{ execution_id: string; line: string }>('command-output-chunk', (event) => {
      if (!isMounted) return;
      const { execution_id, line } = event.payload;
      if (!execution_id) return;

      const isFirstForExec = !seenFirstFlush.has(execution_id);
      if (!pendingChunks[execution_id]) {
        pendingChunks[execution_id] = [];
      }
      pendingChunks[execution_id].push(line);

      if (isFirstForExec) {
        // Flush the very first batch in a microtask (0ms) instead of waiting up to 16.7ms for rAF
        seenFirstFlush.add(execution_id);
        if (seenFirstFlush.size > 64) {
          const oldest = seenFirstFlush.values().next().value;
          if (oldest) seenFirstFlush.delete(oldest);
        }
        queueMicrotask(flushChunks);
      } else if (rafId === null) {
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
    // Smart REPL in Blocks view: the live prompt is the REPL's own prompt (`mysql>`, `postgres=#`, `->`)
    const replNow = replSessionRef.current;
    if (replNow && replNow.mode === 'blocks') {
      const p = (replNow.activePrompt || replNow.prompt || '>').trim();
      return `${p} `;
    }
    if (activeSubshellRef.current?.prompt) {
      const p = activeSubshellRef.current.prompt.trim();
      return p.endsWith(' ') ? p : `${p} `;
    }
    if (isInteractivePasswordPrompt) {
      return (remoteHostname && remoteHostname.includes('密码')) ? '密码: ' : 'Password: ';
    }
    if (loginPromptStage === 'need_setup_input') {
      return setupPromptLabel ? `${setupPromptLabel.trim()} ` : '> ';
    }
    if (loginPromptStage === 'need_user') {
      if (session.type === 'telnet' || session.type === 'serial') {
        return setupPromptLabel ? `${setupPromptLabel.trim()} ` : 'Username: ';
      }
      return 'login as: ';
    }
    if (loginPromptStage === 'need_password') {
      if (session.type === 'telnet' || session.type === 'serial') {
        return setupPromptLabel ? `${setupPromptLabel.trim()} ` : 'Password: ';
      }
      const u = runtimeUser || session.user || 'root';
      const h = hostOverride || remoteHostname || session.host || '127.0.0.1';
      return `${u}@${h}'s password: `;
    }
    if (loginPromptStage === 'authenticating') {
      const u = runtimeUser || session.user || 'root';
      const h = hostOverride || remoteHostname || session.host || '127.0.0.1';
      return session.type === 'telnet' || session.type === 'serial'
        ? setupPromptLabel
          ? `${setupPromptLabel.trim()} `
          : '> '
        : `${u}@${h}'s password: `;
    }

    if (session.type !== 'local' && session.connectionStatus !== 'connected') {
      if (session.connectionStatus === 'connecting') {
        return '[Connecting] ';
      }
      return '[Disconnected] ';
    }

    // Network Switch CLI appliances (H3C Comware, Huawei VRP, Cisco IOS, etc.)
    if (isSwitch) {
      let rawPrompt = (remoteHostname || session.host || 'switch').trim();
      if (rawPrompt.includes('More') || rawPrompt.includes('----') || rawPrompt === '<cr>' || rawPrompt.startsWith('%')) {
        rawPrompt = session.host || 'switch';
      }
      const promptName = rawPrompt.replace(/^\s+/, '');
      if (promptName !== '<cr>' && ((promptName.startsWith('<') && promptName.endsWith('>')) || (promptName.startsWith('[') && promptName.endsWith(']')))) {
        return `${promptName} `;
      }
      if (promptName.endsWith('>') || promptName.endsWith('#') || promptName.endsWith('$')) {
        return `${promptName} `;
      }
      return `<${promptName.trim()}> `;
    }

    const dirRaw = cwdOverride ?? currentCwd ?? '~';
    const user = runtimeUserRef.current || runtimeUser || session.user || (session.type === 'ssh' ? 'root' : 'user');

    // Prefer the live native shell prompt captured from PS1/PROMPT (e.g. `<toptst:/u1/toptst>`,
    // `[root@ks ~]`, `ubuntu@web:~$`, `(venv) ...`) so Smart Mode matches Native Terminal 1:1.
    const nativePrompt = unifiedPromptRef.current || unifiedPrompt;
    if (!cwdOverride && !hostOverride && nativePrompt) {
      return `${nativePrompt.trim()} `;
    }

    if (session.type === 'ssh' || unifiedNestingDepthRef.current > 0 || unifiedNestingDepth > 0) {
      const rawHn = (hostOverride || remoteHostnameRef.current || remoteHostname || '').trim();
      // Exclude preliminary bash / sh version prompt leaks (e.g. bash-5.1#, sh-4.4$)
      const hn = /^bash-[0-9.]+[#$]?$/i.test(rawHn) || /^sh-[0-9.]+[#$]?$/i.test(rawHn) ? '' : rawHn;
      if (
        hn && (
          /^\[.+\][#$]$/.test(hn) ||
          /^<.+>$/.test(hn) ||
          /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+:[^#$]*[#$]$/.test(hn) ||
          /^[a-zA-Z0-9_.-]+[#$>]$/.test(hn)
        )
      ) {
        return hn.endsWith(' ') ? hn : `${hn} `;
      }
      const host = hn || session.host || 'localhost';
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
      return `[${user}@${host} ${shortDir}]${promptChar} `;
    }

    if (session.type === 'serial') {
      return `[${session.serialPort || 'COM1'}]> `;
    }

    // Local terminal: display user, host, and current directory
    let shortLocalDir = '~';
    if (dirRaw && dirRaw !== '~') {
      const norm = dirRaw.replace(/\\/g, '/').replace(/\/+$/, '');
      const parts = norm.split('/').filter(Boolean);
      shortLocalDir = parts.length > 0 ? parts[parts.length - 1] : norm;
    }
    const localHost = hostOverride || remoteHostname;
    return localHost ? `[${user}@${localHost} ${shortLocalDir}]❯ ` : `${user} ${shortLocalDir} ❯ `;
  };

  const [isAiReviewing, setIsAiReviewing] = useState<boolean>(false);
  const [autoReview, setAutoReview] = useState<boolean>(aiConfig.autoReviewResult ?? true);
  const [agentStep, setAgentStep] = useState<number>(1);

  // Mutually exclusive approval modes ('manual' | 'safe' | 'full') synchronized with AI Copilot
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(() => getApprovalMode());
  const isActiveViewRef = useRef<boolean>(isActive);
  isActiveViewRef.current = isActive;
  const copilotBlockMapRef = useRef<Map<string, { executionReqId: string; command: string; goal: string }>>(new Map());
  const activeCopilotExecReqRef = useRef<string | null>(null);

  useEffect(() => {
    const onGlobalModeChange = (e: Event) => {
      const nextMode = (e as CustomEvent<{ mode?: ApprovalMode }>).detail?.mode;
      if (nextMode === 'manual' || nextMode === 'safe' || nextMode === 'full') {
        setApprovalMode(nextMode);
      }
    };
    window.addEventListener('aiterminal_approval_mode_changed', onGlobalModeChange);
    return () => window.removeEventListener('aiterminal_approval_mode_changed', onGlobalModeChange);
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
      localStorage.setItem('aiterminal_show_ai_process', String(next));
      return next;
    });
  };

  const isBusy = isExecuting || isAiThinking || isAiReviewing;

  // Track whether the current running command has encountered device pagination
  const [hasPagerTriggered, setHasPagerTriggered] = useState<boolean>(false);

  // Real-time detection of switch pagination pause (---- More ----)
  const isPagerPaused = Boolean(
    isExecuting &&
    isSwitch &&
    (() => {
      const runningBlock = blocks.slice().reverse().find((b) => b.type === 'command_output' && b.data.status === 'running');
      if (!runningBlock || runningBlock.type !== 'command_output') return false;
      const out = (runningBlock.data.output || '').trimEnd();
      const lastLine = out.split('\n').pop()?.trim() || '';
      return (
        lastLine.includes('---- More') ||
        lastLine.includes('--More--') ||
        out.endsWith('---- More ----') ||
        out.endsWith('--More--')
      );
    })()
  );

  // Detect interactive shell `read` statements (bare `read`, `read x`, `read -s x`, `read -p ...`)
  // so bare/promptless `read` commands immediately unlock interactive stdin instead of deadlocking.
  const detectInlineShellRead = useCallback((cmd?: string): {
    isRead: boolean;
    isSecret: boolean;
    hasPromptFlag: boolean;
  } => {
    const raw = (cmd || '').trim();
    if (!raw) return { isRead: false, isSecret: false, hasPromptFlag: false };
    const segments = raw.split(/(?:[;\n]|&&|\|\|)/);
    for (const seg of segments) {
      const s = seg.trim();
      if (!s || s.startsWith('#') || s.includes('|') || s.includes('<<<') || /\s</.test(s)) {
        continue;
      }
      const tokens = s.split(/\s+/);
      let i = 0;
      while (i < tokens.length && (tokens[i] === 'builtin' || tokens[i] === 'command' || (/^[A-Za-z_]\w*=/.test(tokens[i])))) {
        i++;
      }
      if (tokens[i] !== 'read') continue;
      let isSecret = false;
      let hasPromptFlag = false;
      let hasZeroTimeout = false;
      for (let j = i + 1; j < tokens.length; j++) {
        const tok = tokens[j];
        if (tok === '--') break;
        if (!tok.startsWith('-') || tok.length < 2) break;
        const flags = tok.slice(1);
        if (flags.includes('s')) isSecret = true;
        if (flags.includes('p')) hasPromptFlag = true;
        if (flags.endsWith('t') && tokens[j + 1] === '0') hasZeroTimeout = true;
        if (/[padinNtu]$/.test(flags)) j++;
      }
      if (!hasZeroTimeout) {
        return { isRead: true, isSecret, hasPromptFlag };
      }
    }
    return { isRead: false, isSecret: false, hasPromptFlag: false };
  }, []);

  // Real-time detection of switch / command interactive confirmation or credential prompt
  // e.g. switch save -> [Y/N]:, vncpasswd -> Password: / Verify: / (y/n)?, ssh-keygen -> Enter file...:
  // Subshells manage their own dedicated prompt states (`isSubshellPasswordPrompt` / `subshellConfirmPrompt`),
  // so skip `interactivePromptInfo` whenever a subshell is active to prevent duplicate prompts or misrouted input.
  const interactivePromptInfo = useMemo(() => {
    if (!isExecuting || activeSubshell) return null;
    const runningBlock = blocks.slice().reverse().find((b) => b.type === 'command_output' && b.data.status === 'running');
    if (!runningBlock || runningBlock.type !== 'command_output') return null;
    const rawOut = runningBlock.data.output || '';
    const readInfo =
      session.type === 'ssh' && !isSwitch
        ? detectInlineShellRead(runningBlock.data.command)
        : { isRead: false, isSecret: false, hasPromptFlag: false };

    // If output is empty or ends with '\n':
    // - For bare/promptless `read` (e.g. `read`, `read x`, `read -s pwd`) or `echo "Enter:"; read x`,
    //   immediately unlock interactive stdin so the command never deadlocks with a disabled input bar!
    // - For regular commands, ending with '\n' means awaiting next output/prompt.
    if (!rawOut || rawOut.endsWith('\n')) {
      if (readInfo.isRead && (!readInfo.hasPromptFlag || rawOut.endsWith('\n'))) {
        return { type: readInfo.isSecret ? ('password' as const) : ('text' as const), prompt: '' };
      }
      return null;
    }
    const out = rawOut.trimEnd();
    const lastLine = out.split('\n').pop()?.trim() || '';
    const lower = lastLine.toLowerCase();

    if (readInfo.isRead && readInfo.isSecret && lastLine && !lastLine.startsWith('%')) {
      return { type: 'password' as const, prompt: lastLine };
    }

    if (
      lower.includes('[y/n]') ||
      lower.includes('[y/d/n]') ||
      lower.includes('(y/n)') ||
      lower.includes('[yes/no]') ||
      lower.includes('(yes/no)') ||
      lower.includes('(yes/no/[fingerprint])') ||
      lower.includes('[confirm]') ||
      lower.includes('are you sure') ||
      lower.includes('confirm to replace') ||
      lower.includes('overwrite?[y/n]') ||
      lower.includes('overwrite? [y/n]') ||
      /^(?:rm|cp|mv):\s+.*\?\s*$/i.test(lastLine) ||
      /\b(?:y\/n|y\/d\/n|yes\/no)\b/i.test(lastLine)
    ) {
      return { type: 'confirm' as const, prompt: lastLine };
    }

    if (
      lastLine.length <= 120 &&
      !lastLine.startsWith('%') &&
      /(?:password|passphrase|passcode|api\s*key|secret|token|verify|pin|密码|口令|密钥)[^:\n：]*[：:]\s*$/i.test(lastLine)
    ) {
      return { type: 'password' as const, prompt: lastLine };
    }

    if (/(?:login|username|user name)[：:]\s*$/i.test(lastLine)) {
      return { type: 'username' as const, prompt: lastLine };
    }

    // Any-key / Press RETURN wakeup prompts (e.g. Cisco console "Press RETURN to get started.")
    if (
      !lastLine.startsWith('%') &&
      (lower.includes('press return') || lower.includes('press enter') || lower.includes('press any key'))
    ) {
      return { type: 'text' as const, prompt: lastLine };
    }

    // Universal fallback for any unlisted script/CLI prompt flushed via live-prompt sentinel (\x1e)
    // (e.g. `read -p "请输入端口号: "`, `Enter API token> `, `Choose option [1-3]:`)
    if (runningBlock.data.awaitingInlinePrompt && lastLine && !lastLine.startsWith('%')) {
      if (/(?:secret|token|key|pin|密码|口令|密钥)[^:\n：]*[：:]\s*$/i.test(lastLine)) {
        return { type: 'password' as const, prompt: lastLine };
      }
      if (/(?:是否|确认|继续)[?？:：\s]*$/.test(lastLine)) {
        return { type: 'confirm' as const, prompt: lastLine };
      }
      if (/(?:用户名|账号)[：:]\s*$/i.test(lastLine)) {
        return { type: 'username' as const, prompt: lastLine };
      }
      return { type: 'text' as const, prompt: lastLine };
    }

    // Explicit interactive query prompts ending with ':', '：', '?', or containing bracketed defaults like
    // [flash:/startup.cfg], "Address or name of remote host [192.168.1.1]?", "Enter file in which to save the key (/root/.ssh/id_rsa):"
    if (
      lastLine.endsWith(':') ||
      lastLine.endsWith('：') ||
      lastLine.endsWith('?') ||
      /\[.*\]\??$/.test(lastLine) ||
      /\(.*\)\??$/.test(lastLine)
    ) {
      if (
        !lastLine.startsWith('%') &&
        (
          lower.includes('login') ||
          lower.includes('username') ||
          lower.includes('user name') ||
          lower.includes('password') ||
          lower.includes('passphrase') ||
          lower.includes('passcode') ||
          lower.includes('please input') ||
          lower.includes('press the enter key') ||
          lower.includes('enter key') ||
          lower.includes('enter file') ||
          lower.includes('save the key') ||
          lower.includes("type 'yes'") ||
          lower.includes('full name') ||
          lower.includes('room number') ||
          lower.includes('work phone') ||
          lower.includes('home phone') ||
          lower.includes('file name') ||
          lower.includes('filename') ||
          lower.includes('remote host') ||
          lower.includes('address or name') ||
          lower.includes('destination') ||
          lower.includes('source') ||
          lower.includes('host name') ||
          lower.includes('ip address') ||
          lower.includes('vrf') ||
          lower.includes('tftp') ||
          lower.includes('ftp') ||
          lower.includes('delete') ||
          lower.includes('reload') ||
          lower.includes('erase') ||
          lower.includes('.cfg') ||
          lower.includes('modulus') ||
          lower.includes('default =') ||
          lower.includes('default:') ||
          lower.includes('confirm') ||
          lower.includes('sure') ||
          lower.includes('[y/n]') ||
          lower.includes('(y/n)')
        )
      ) {
        return { type: 'text' as const, prompt: lastLine };
      }
    }

    return null;
  }, [isExecuting, activeSubshell, blocks, session.type, isSwitch, detectInlineShellRead]);

  const isInteractivePromptWaiting = Boolean(interactivePromptInfo);

  // Auto-focus input box whenever remote device requires interactive response
  useEffect(() => {
    if (interactivePromptInfo) {
      scrollToBottom(true);
      const timer = setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
        setIsInputFocused(true);
      }, 15);
      return () => clearTimeout(timer);
    }
  }, [interactivePromptInfo]);

  useEffect(() => {
    if (isPagerPaused && !hasPagerTriggered) {
      setHasPagerTriggered(true);
    }
  }, [isPagerPaused, hasPagerTriggered]);

  // Keep pager mode active continuously while paginated command is running to prevent prompt bar height jitter
  const isPagerActive = isExecuting && isSwitch && (hasPagerTriggered || isPagerPaused);

  // Auto-pagination state ('Show All' continuous output mode)
  const [isAutoPagingAll, setIsAutoPagingAll] = useState<boolean>(false);
  const isAutoPagingAllRef = useRef<boolean>(false);
  useEffect(() => {
    isAutoPagingAllRef.current = isAutoPagingAll;
  }, [isAutoPagingAll]);

  // Turn off auto-paging and reset pager trigger whenever execution finishes or stops
  useEffect(() => {
    if (!isExecuting) {
      setHasPagerTriggered(false);
      setIsAutoPagingAll(false);
      isAutoPagingAllRef.current = false;
    }
  }, [isExecuting]);

  const handleAutoPageAll = () => {
    setIsAutoPagingAll(true);
    isAutoPagingAllRef.current = true;
    invoke('send_telnet_input', { sessionId: session.id, input: 'AUTO_PAGE_ALL' }).catch(() => {});
  };

  const handleStopAutoPage = () => {
    setIsAutoPagingAll(false);
    isAutoPagingAllRef.current = false;
    invoke('send_telnet_input', { sessionId: session.id, input: 'STOP_AUTO_PAGE' }).catch(() => {});
  };

  // Automatically advance to the next page when pager pauses during 'Show All'
  useEffect(() => {
    if (isPagerPaused && isAutoPagingAllRef.current) {
      const timer = setTimeout(() => {
        if (isAutoPagingAllRef.current && isPagerPaused) {
          invoke('send_telnet_input', { sessionId: session.id, input: 'AUTO_PAGE_ALL' }).catch(() => {
            setIsAutoPagingAll(false);
            isAutoPagingAllRef.current = false;
          });
        }
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [isPagerPaused, isAutoPagingAll, session.id]);

  // Periodic proactive liveliness check for network switch (Telnet), Serial & SSH connections
  useEffect(() => {
    if (
      !isActive ||
      (session.type !== 'telnet' && session.type !== 'ssh' && session.type !== 'serial') ||
      session.connectionStatus !== 'connected' ||
      isExecuting ||
      loginPromptStage !== 'idle'
    ) {
      return;
    }
    const timer = setInterval(() => {
      invoke<boolean>('check_session_alive', { sessionId: session.id, sessionType: session.type })
        .then((alive) => {
          if (!alive && session.connectionStatus === 'connected') {
            if (!isPasswordConfiguredRef.current) {
              setRuntimePassword('');
            }
            onUpdateSessionStatus?.('error');
            const reason =
              session.type === 'telnet'
                ? t('telnet_closed_by_remote')
                : session.type === 'serial'
                  ? t('serial_disconnected')
                  : t('ssh_session_timed_out_reconnect');
            setDisconnectReason(reason);
            notifySessionTimeoutInTerminal(reason);
          }
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [session.id, session.type, session.connectionStatus, isExecuting, loginPromptStage, t]);

  // Immediately abort pagination and terminate switch command without trailing More or ^C
  const handleStopSwitchPager = useCallback(async () => {
    handleStopAutoPage();
    setHasPagerTriggered(false);
    setShowPendingBar(false);
    const blockId = runningExecutionIdRef.current;

    // Optimistically clean the running block in UI: strip ---- More ----, --More--, and any ^C
    if (blockId && isSwitch) {
      setBlocks((prev) =>
        prev.map((b) => {
          if (b.id !== blockId || b.type !== 'command_output') return b;
          const raw = b.data.output || '';
          const cleaned = raw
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
          return {
            ...b,
            data: {
              ...b.data,
              output: cleaned,
            },
          };
        })
      );
    }

    if (session.id && isSwitch) {
      try {
        await invoke('send_telnet_input', { sessionId: session.id, input: 'PAGER_STOP' });
      } catch (err) {
        console.warn('Stop pager error:', err);
      }
    }
  }, [session.id, session.type, handleStopAutoPage]);

  useEffect(() => {
    if (!isPagerActive || isInteractivePromptWaiting) return;
    const handlePagerKey = (e: KeyboardEvent) => {
      // Ctrl+C, single Q, or single C terminates switch pagination immediately
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')) {
        const winSel = window.getSelection()?.toString() || '';
        if (winSel) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        handleStopSwitchPager();
        return;
      }
      if (e.key === 'q' || e.key === 'Q' || e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        e.stopPropagation();
        handleStopSwitchPager();
        return;
      }
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        handleStopAutoPage();
        const blockId = runningExecutionIdRef.current;
        if (blockId && isSwitch) {
          setBlocks((prev) =>
            prev.map((b) => {
              if (b.id !== blockId || b.type !== 'command_output') return b;
              const raw = b.data.output || '';
              const lines = raw.split('\n');
              while (lines.length > 0) {
                const t = lines[lines.length - 1].trim();
                if (t === '' || isPagerMarker(t)) {
                  lines.pop();
                } else {
                  break;
                }
              }
              return { ...b, data: { ...b.data, output: lines.join('\n') } };
            })
          );
        }
        invoke('send_telnet_input', { sessionId: session.id, input: ' ' });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        handleStopAutoPage();
        const blockId = runningExecutionIdRef.current;
        if (blockId && isSwitch) {
          setBlocks((prev) =>
            prev.map((b) => {
              if (b.id !== blockId || b.type !== 'command_output') return b;
              const raw = b.data.output || '';
              const lines = raw.split('\n');
              while (lines.length > 0) {
                const t = lines[lines.length - 1].trim();
                if (t === '' || isPagerMarker(t)) {
                  lines.pop();
                } else {
                  break;
                }
              }
              return { ...b, data: { ...b.data, output: lines.join('\n') } };
            })
          );
        }
        invoke('send_telnet_input', { sessionId: session.id, input: '\r' });
        return;
      }
      if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        if (isAutoPagingAllRef.current) {
          handleStopAutoPage();
        } else {
          handleAutoPageAll();
        }
        return;
      }
    };
    window.addEventListener('keydown', handlePagerKey, true);
    return () => window.removeEventListener('keydown', handlePagerKey, true);
  }, [isPagerActive, isInteractivePromptWaiting, session.id, handleStopSwitchPager]);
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
    invoke('unified_pty_set_repl_prefs', { canvasPrograms: getReplCanvasPrograms() }).catch(() => {});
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
      invoke('unified_pty_set_repl_prefs', { canvasPrograms: next }).catch(() => {});
      invoke('unified_pty_repl_set_mode', { sessionId: session.id, mode }).catch(() => {});
      if (mode === 'blocks') {
        setUnifiedAltScreen((prev) => ({ active: false, openId: prev.openId || 0 }));
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 30);
      }
    },
    [session.id]
  );


  const [activeTabCandidates, setActiveTabCandidates] = useState<string[]>([]);
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState<number>(-1);

  // Shared live intent route + conflict-free Ghost-Text autocomplete + pre-execution typo hint
  const liveWillUseAi = useMemo(() => {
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
    return isAiIntent(trimmedLive, session.type, isSwitch, activeSubCliLive);
  }, [input, isAgentActive, savedSkills, pendingAttachments.length, intentRouteOverride, session.type, isSwitch, replSession]);

  // Subscribe to Ghost Autocomplete source updates (shared history, custom snippets, imported packs)
  const [ghostSourcesVersion, setGhostSourcesVersion] = useState(0);
  useEffect(() => {
    const bump = () => setGhostSourcesVersion((v) => v + 1);
    window.addEventListener(GHOST_SOURCES_UPDATED_EVENT, bump);
    window.addEventListener('storage', bump);
    return () => {
      window.removeEventListener(GHOST_SOURCES_UPDATED_EVENT, bump);
      window.removeEventListener('storage', bump);
    };
  }, []);

  const ghostExtraSources = useMemo(
    () => ({
      sharedHistory: getSharedGhostHistory(isSwitch),
      snippetCommands: getSnippetGhostCommands(),
      packCommands: getEnabledPackCommands(isSwitch),
    }),
    [isSwitch, ghostSourcesVersion]
  );

  // Sync Ghost Candidate List auto-show preference across split panes
  useEffect(() => {
    const syncPref = () => {
      try {
        setGhostListAutoShow(localStorage.getItem('aiterminal_ghost_list_auto') !== 'false');
      } catch {
        setGhostListAutoShow(true);
      }
    };
    window.addEventListener('aiterminal_ghost_list_auto_changed', syncPref);
    window.addEventListener('storage', syncPref);
    return () => {
      window.removeEventListener('aiterminal_ghost_list_auto_changed', syncPref);
      window.removeEventListener('storage', syncPref);
    };
  }, []);

  const toggleGhostListAutoShow = useCallback(() => {
    setGhostListAutoShow((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('aiterminal_ghost_list_auto', next ? 'true' : 'false');
        window.dispatchEvent(new CustomEvent('aiterminal_ghost_list_auto_changed'));
      } catch {
        // Ignore storage quota errors
      }
      if (!next) {
        setGhostListManualOpen(false);
        setGhostListIdx(-1);
      }
      return next;
    });
  }, []);

  const activeSubCliKind = useMemo(
    () =>
      activeSubshell
        ? detectSubCliKind(activeSubshell.command || '', activeSubshell.prompt || '')
        : null,
    [activeSubshell]
  );

  // Adaptive debounced query for Ghost Autocomplete so rapid typing or holding Backspace never stalls
  // the input textarea: 0ms on clear (<2 chars), 120ms while deleting, 35ms while typing forward.
  const [ghostQueryInput, setGhostQueryInput] = useState<string>('');
  const prevGhostInputLenRef = useRef<number>(0);
  useEffect(() => {
    const prevLen = prevGhostInputLenRef.current;
    prevGhostInputLenRef.current = input.length;

    if (!input || input.length < 2 || input.includes('\n')) {
      setGhostQueryInput('');
      return;
    }

    const isDeleting = input.length < prevLen;
    const delayMs = isDeleting ? 120 : 35;
    const timer = setTimeout(() => {
      setGhostQueryInput(input);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [input]);

  const ghostCandidates = useMemo<GhostCandidate[]>(() => {
    if (
      !ghostQueryInput ||
      liveWillUseAi ||
      isBusy ||
      isInputDisabled ||
      isRemoteNotConnected ||
      Boolean(activeInteractiveSession) ||
      Boolean(activeSubCliKind) ||
      Boolean(replSession) ||
      isImeComposing ||
      isHistoryBrowsing ||
      activeTabCandidates.length > 0 ||
      loginPromptStage !== 'idle' ||
      isInteractivePasswordPrompt ||
      isSubshellPasswordPrompt ||
      Boolean(subshellConfirmPrompt) ||
      isInteractivePromptWaiting ||
      isPagerActive
    ) {
      return [];
    }
    return computeGhostSuggestions(ghostQueryInput, historyRef.current, isSwitch, ghostExtraSources, 12);
  }, [
    ghostQueryInput,
    liveWillUseAi,
    isBusy,
    isInputDisabled,
    isRemoteNotConnected,
    activeInteractiveSession,
    activeSubCliKind,
    replSession,
    isImeComposing,
    isHistoryBrowsing,
    activeTabCandidates.length,
    loginPromptStage,
    isInteractivePasswordPrompt,
    isSubshellPasswordPrompt,
    subshellConfirmPrompt,
    isInteractivePromptWaiting,
    isPagerActive,
    isSwitch,
    ghostExtraSources,
    blocks.length,
    hostHistoryVersion,
  ]);

  const ghostSuggestion = useMemo<GhostCandidate | null>(() => {
    if (ghostCandidates.length === 0 || !input || input.length < 2) return null;
    const candidate =
      ghostListIdx >= 0 && ghostListIdx < ghostCandidates.length
        ? ghostCandidates[ghostListIdx].matchKind === 'prefix'
          ? ghostCandidates[ghostListIdx]
          : null
        : ghostCandidates.find((c) => c.matchKind === 'prefix') || null;
    if (!candidate) return null;
    // Always verify live alignment with current `input` during the adaptive debounce window
    if (
      candidate.fullText.length <= input.length ||
      !candidate.fullText.toLowerCase().startsWith(input.toLowerCase())
    ) {
      return null;
    }
    return {
      ...candidate,
      suffix: candidate.fullText.slice(input.length),
    };
  }, [ghostCandidates, ghostListIdx, input]);

  const inlineTypoHint = useMemo(() => {
    if (
      !ghostQueryInput ||
      ghostQueryInput !== input ||
      liveWillUseAi ||
      ghostSuggestion ||
      isBusy ||
      isInputDisabled ||
      isRemoteNotConnected ||
      Boolean(activeInteractiveSession) ||
      Boolean(activeSubCliKind) ||
      Boolean(replSession) ||
      isImeComposing ||
      loginPromptStage !== 'idle' ||
      isInteractivePasswordPrompt ||
      isSubshellPasswordPrompt ||
      Boolean(subshellConfirmPrompt) ||
      isInteractivePromptWaiting ||
      isPagerActive
    ) {
      return null;
    }
    return computeInlineTypoHint(ghostQueryInput, isSwitch);
  }, [
    ghostQueryInput,
    input,
    liveWillUseAi,
    ghostSuggestion,
    isBusy,
    isInputDisabled,
    isRemoteNotConnected,
    activeInteractiveSession,
    activeSubCliKind,
    replSession,
    isImeComposing,
    loginPromptStage,
    isInteractivePasswordPrompt,
    isSubshellPasswordPrompt,
    subshellConfirmPrompt,
    isInteractivePromptWaiting,
    isPagerActive,
    isSwitch,
  ]);

  const formatFixReason = useCallback(
    (fix: CommandFixSuggestion): string => {
      let text = t(fix.reasonKey as any);
      if (fix.reasonParams) {
        for (const [k, v] of Object.entries(fix.reasonParams)) {
          text = text.replace(`{${k}}`, v);
        }
      }
      return text;
    },
    [t]
  );

  // Context Menu state
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);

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

  // Identify current terminal target environment (including active nested host OS & full session chain)
  const getEnvironmentDescription = (): string => {
    const baseEnv = (() => {
      if (session.type === 'ssh') {
        const u = runtimeUser || session.user || 'root';
        const hn = remoteHostname || session.host || '127.0.0.1';
        const osLabel = unifiedOsName || 'Linux / Unix Server';
        return `${osLabel} (Bash/sh, Remote SSH Host: ${hn}:${session.port || 22}, User: ${u})`;
      }
      if (session.type === 'telnet') {
        const p = (remoteHostname || session.host || '127.0.0.1').trim();
        const cliHint =
          p.startsWith('<') || p.startsWith('[')
            ? 'H3C Comware / Huawei VRP CLI (use display / system-view / tftp <ip> put)'
            : p.endsWith('#') || p.endsWith('>')
            ? 'Cisco IOS / Ruijie RGOS CLI (use show / configure terminal / copy running-config tftp://<ip>/<file>; DO NOT use H3C display or tftp put)'
            : 'H3C Comware / Huawei VRP / Cisco IOS';
        return `Network Appliance / Switch Console (Telnet, CLI: ${cliHint}, Remote Host: ${session.host || '127.0.0.1'}:${session.port || 23}, Device Prompt: ${p})`;
      }
      if (session.type === 'serial') {
        const p = (remoteHostname || '').trim();
        const cliHint =
          p.startsWith('<') || p.startsWith('[')
            ? ', CLI: H3C Comware / Huawei VRP (use display / system-view / tftp <ip> put)'
            : p.endsWith('#') || p.endsWith('>')
            ? ', CLI: Cisco IOS / Ruijie RGOS (use show / configure terminal / copy running-config tftp://<ip>/<file>; DO NOT use H3C display or tftp put)'
            : '';
        return `Hardware Device Console (Serial COM Port: ${session.serialPort || 'COM1'}, Baud: ${session.baudRate || 9600}${cliHint}${p ? `, Device Prompt: ${p}` : ''})`;
      }
      const isWindows = typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent);
      if (isWindows) {
        return 'Windows 11 (PowerShell UTF-8)';
      }
      return 'Linux / macOS (Bash/Zsh)';
    })();

    // Smart REPL in the foreground: the AI must generate statements for that client, not host shell commands
    if (replSession) {
      const top = unifiedShellStack.length > 0 ? unifiedShellStack[unifiedShellStack.length - 1] : null;
      const hostNote = top
        ? `${top.user || runtimeUser || 'root'}@${top.hostname || remoteHostname || 'host'}`
        : baseEnv;
      const versionNote = replSession.bannerVersion ? `, Version: ${replSession.bannerVersion}` : '';
      return `${replDialectLabel(replSession.dialect)} Interactive Session (Prompt: ${replSession.prompt || '>'}${versionNote}, dialect:${replSession.dialect}, Launched by: ${replSession.launchCommand}, Host: ${hostNote})`;
    }

    // When nested inside another POSIX host/container via Unified Real PTY, report exact top-of-stack host & full chain
    if (unifiedNestingDepth > 0 && unifiedShellStack.length > 0) {
      const top = unifiedShellStack[unifiedShellStack.length - 1];
      const targetOs = top.os_name || unifiedOsName || 'Linux / Unix';
      const targetUser = top.user || runtimeUser || 'root';
      const targetHost = top.hostname || remoteHostname || 'nested-host';
      const chainNote = unifiedSessionChain ? `, Session Chain: ${unifiedSessionChain}` : '';
      return `${targetOs} (${top.shell_kind || 'bash'}, Active Nested Target: ${targetUser}@${targetHost}, CWD: ${top.cwd || currentCwd}${chainNote})`;
    }

    if (activeInteractiveSession) {
      const kind = detectSubCliKind(activeInteractiveSession.command, interactivePromptLabel);
      const subLabel = detectSubCliEnvironmentLabel(
        kind,
        activeInteractiveSession.command,
        interactivePromptLabel
      );
      if (subLabel) return `${subLabel} (Host: ${baseEnv})`;
    }
    return baseEnv;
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
    const snapToBottom = () => {
      const el = scrollContainerRef.current;
      if (!el || (!force && userScrolledUpRef.current)) return;
      programmaticScrollUntilRef.current = performance.now() + 80;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    };
    snapToBottom();
    requestAnimationFrame(() => {
      snapToBottom();
    });
    if (force) {
      setTimeout(() => {
        snapToBottom();
      }, 35);
    }
  };

  // Auto-scroll when blocks change or content refreshes
  useEffect(() => {
    if (!userScrolledUpRef.current) {
      scrollToBottom();
    }
  }, [blocks]);

  // Wheel listener: immediately lock auto-scroll on any upward scroll notch so high-frequency
  // progress bars (`\r` updates) never fight or yank the viewport back to the bottom.
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      userScrolledUpRef.current = true;
      lastUserScrollUpAtRef.current = performance.now();
    } else if (e.deltaY > 0) {
      const el = scrollContainerRef.current;
      if (el) {
        const distanceFromBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
        if (distanceFromBottom <= 8) {
          userScrolledUpRef.current = false;
        }
      }
    }
  };

  // Scroll listener: catches scrollbar thumb drag / PageUp / touchpad upward scroll as well as
  // wheel scrolling, and only resumes auto-follow once truly back at the bottom (<= 8px).
  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const now = performance.now();
    const curTop = el.scrollTop;
    if (now < programmaticScrollUntilRef.current) {
      lastScrollTopRef.current = curTop;
      return;
    }
    const distanceFromBottom = el.scrollHeight - (curTop + el.clientHeight);
    if (curTop < lastScrollTopRef.current - 1) {
      userScrolledUpRef.current = true;
      lastUserScrollUpAtRef.current = now;
    } else if (distanceFromBottom <= 8 && now - lastUserScrollUpAtRef.current > 250) {
      userScrolledUpRef.current = false;
    }
    lastScrollTopRef.current = curTop;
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

  // Smart `/` inline directive & AI skill palette (Agent mode only; zero conflict with `/ai` or Linux `/usr/...` paths)
  const slashMenuItems = useMemo(() => {
    if (
      !isAgentActive ||
      isInputDisabled ||
      isBusy ||
      loginPromptStage !== 'idle' ||
      slashPaletteDismissed ||
      activeTabCandidates.length > 0
    ) {
      return [];
    }
    // Only trigger when input begins with `/` and has no whitespace and no second `/` (so `/etc/...` never triggers)
    if (!input.startsWith('/') || /\s/.test(input) || input.indexOf('/', 1) !== -1) {
      return [];
    }
    const query = input.slice(1).toLowerCase();
    const list: Array<{
      id: string;
      slash: string;
      name: string;
      desc: string;
      scope?: string;
      isBuiltinAi: boolean;
    }> = [
      {
        id: '__builtin_ai__',
        slash: '/ai',
        name: 'AI Agent',
        desc: t('slash_ai_desc'),
        isBuiltinAi: true,
      },
      ...savedSkills
        .filter((s) => s.enabled && s.slashCommand?.startsWith('/'))
        .map((s) => {
          const loc = getLocalizedSkillText(s, lang);
          return {
            id: s.id,
            slash: s.slashCommand,
            name: loc.name,
            desc: loc.description,
            scope: s.scope,
            isBuiltinAi: false,
          };
        }),
    ];

    if (!query) return list;
    return list.filter(
      (item) =>
        item.slash.slice(1).toLowerCase().includes(query) ||
        item.name.toLowerCase().includes(query)
    );
  }, [
    isAgentActive,
    isInputDisabled,
    isBusy,
    loginPromptStage,
    slashPaletteDismissed,
    activeTabCandidates.length,
    input,
    savedSkills,
    lang,
    t,
  ]);

  useEffect(() => {
    if (slashMenuItems.length === 0) {
      setSlashMenuIdx(0);
      setSlashPopoverPos(null);
      return;
    }
    if (slashMenuIdx >= slashMenuItems.length) {
      setSlashMenuIdx(0);
    }

    const updatePosition = () => {
      const el = inputRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const popoverW = Math.min(460, window.innerWidth - 24);
      const estimatedH = Math.min(244, 38 + slashMenuItems.length * 32);
      const bottomSafeMargin = 62; // reserve space for pinned bar & status toolbar
      const spaceBelow = window.innerHeight - rect.bottom - bottomSafeMargin;
      const flipAbove = spaceBelow < estimatedH && rect.top > estimatedH + 40;
      const left = Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - popoverW - 12));
      setSlashPopoverPos(
        flipAbove
          ? { left, bottom: Math.max(12, window.innerHeight - rect.top + 6), width: popoverW }
          : { left, top: rect.bottom + 6, width: popoverW }
      );
    };

    updatePosition();
    const scrollEl = scrollContainerRef.current;
    scrollEl?.addEventListener('scroll', updatePosition, { passive: true });
    window.addEventListener('resize', updatePosition);
    return () => {
      scrollEl?.removeEventListener('scroll', updatePosition);
      window.removeEventListener('resize', updatePosition);
    };
  }, [slashMenuItems.length, slashMenuIdx]);

  const applySlashPaletteItem = useCallback((slashCmd: string) => {
    const nextVal = `${slashCmd} `;
    setInput(nextVal);
    setSlashPaletteDismissed(false);
    setSlashMenuIdx(0);
    setTimeout(() => {
      if (inputRef.current) {
        inputRef.current.focus({ preventScroll: true });
        inputRef.current.setSelectionRange(nextVal.length, nextVal.length);
        setIsInputFocused(true);
      }
    }, 0);
  }, []);

  // Multi-source Ghost Candidate Popover visibility, floating coordinates, and acceptance
  const showGhostList = useMemo(() => {
    if (
      !isInputFocused ||
      isBusy ||
      isInputDisabled ||
      isRemoteNotConnected ||
      Boolean(activeInteractiveSession) ||
      Boolean(activeSubCliKind) ||
      isImeComposing ||
      Boolean(contextMenu) ||
      isHistoryBrowsing ||
      ghostListDismissed ||
      loginPromptStage !== 'idle' ||
      isInteractivePasswordPrompt ||
      isSubshellPasswordPrompt ||
      Boolean(subshellConfirmPrompt) ||
      isInteractivePromptWaiting ||
      isPagerActive ||
      slashMenuItems.length > 0 ||
      skillsPopoverOpen ||
      activeTabCandidates.length > 0
    ) {
      return false;
    }
    if (ghostListManualOpen) {
      return ghostCandidates.length >= 1;
    }
    return ghostListAutoShow && ghostCandidates.length >= 2;
  }, [
    isInputFocused,
    isBusy,
    isInputDisabled,
    isRemoteNotConnected,
    activeInteractiveSession,
    activeSubCliKind,
    isImeComposing,
    contextMenu,
    isHistoryBrowsing,
    ghostListDismissed,
    loginPromptStage,
    isInteractivePasswordPrompt,
    isSubshellPasswordPrompt,
    subshellConfirmPrompt,
    isInteractivePromptWaiting,
    isPagerActive,
    slashMenuItems.length,
    skillsPopoverOpen,
    activeTabCandidates.length,
    ghostListManualOpen,
    ghostListAutoShow,
    ghostCandidates.length,
  ]);

  // Clamp or reset active keyboard selection when candidate count shrinks or popover closes
  useEffect(() => {
    if (!showGhostList) {
      setGhostListIdx(-1);
    } else if (ghostListIdx >= ghostCandidates.length) {
      setGhostListIdx(ghostCandidates.length - 1);
    }
  }, [showGhostList, ghostCandidates.length, ghostListIdx]);

  // Compute floating popover coordinates lazily via rAF with shallow deduplication (zero extra re-renders)
  useEffect(() => {
    if (!showGhostList) {
      setGhostPopoverPos((prev) => (prev === null ? prev : null));
      return;
    }

    let rafId: number | null = null;
    const updatePosition = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const el = inputRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const popoverW = Math.min(540, window.innerWidth - 24);
        const visibleRows = Math.min(ghostCandidates.length, 6.5);
        const estimatedH = Math.min(228, 28 + Math.ceil(visibleRows * 28));
        const bottomSafeMargin = 62; // reserve space for pinned bar & status toolbar
        const spaceBelow = window.innerHeight - rect.bottom - bottomSafeMargin;
        const flipAbove = spaceBelow < estimatedH && rect.top > estimatedH + 40;
        const left = Math.round(Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - popoverW - 12)));
        const nextPos = flipAbove
          ? { left, bottom: Math.round(Math.max(12, window.innerHeight - rect.top + 5)), width: popoverW }
          : { left, top: Math.round(rect.bottom + 5), width: popoverW };
        setGhostPopoverPos((prev) =>
          prev &&
          prev.left === nextPos.left &&
          prev.top === nextPos.top &&
          prev.bottom === nextPos.bottom &&
          prev.width === nextPos.width
            ? prev
            : nextPos
        );
      });
    };

    updatePosition();
    const scrollEl = scrollContainerRef.current;
    scrollEl?.addEventListener('scroll', updatePosition, { passive: true });
    window.addEventListener('resize', updatePosition);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      scrollEl?.removeEventListener('scroll', updatePosition);
      window.removeEventListener('resize', updatePosition);
    };
  }, [showGhostList, ghostCandidates.length]);

  // Keep keyboard-selected ghost candidate scrolled into view
  useEffect(() => {
    if (showGhostList && ghostListIdx >= 0 && ghostListContainerRef.current) {
      const activeEl = ghostListContainerRef.current.querySelector(
        `[data-ghost-idx="${ghostListIdx}"]`
      ) as HTMLElement | null;
      activeEl?.scrollIntoView({ block: 'nearest' });
    }
  }, [showGhostList, ghostListIdx]);

  // Fill a chosen Ghost candidate into input without blind-executing; auto-selects first `<placeholder>` if present
  const applyGhostCandidate = useCallback((candidate: GhostCandidate) => {
    const nextVal = candidate.fullText;
    setInput(nextVal);
    setGhostListIdx(-1);
    setGhostListDismissed(true);
    setGhostListManualOpen(false);
    setIsHistoryBrowsing(false);
    historyIndexRef.current = historyRef.current.length;
    setTimeout(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      setIsInputFocused(true);
      const placeholderMatch = nextVal.match(/<[a-zA-Z0-9_.\-\/|]+>/);
      if (placeholderMatch && placeholderMatch.index !== undefined) {
        el.setSelectionRange(
          placeholderMatch.index,
          placeholderMatch.index + placeholderMatch[0].length
        );
      } else {
        const len = nextVal.length;
        el.setSelectionRange(len, len);
      }
      if (el.tagName === 'TEXTAREA') {
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
      }
    }, 0);
  }, []);

  // Ensure viewport scrolls to bottom and input is focused when execution or AI thinking finishes
  useEffect(() => {
    if (!isExecuting && !isAiThinking && !isAiReviewing && !isInputDisabled) {
      scrollToBottom(true);
      inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
    }
  }, [isExecuting, isAiThinking, isAiReviewing, isInputDisabled]);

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

  // Dynamically adjust command textarea height only when multiline or long (avoiding forced reflows on every keystroke)
  useEffect(() => {
    const el = inputRef.current;
    if (!el || !(el instanceof HTMLTextAreaElement)) return;
    if (!input.includes('\n') && input.length <= 60) {
      if (el.style.height) {
        el.style.height = '';
      }
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
  }, [input]);

  // Restore focus to command input when an interactive program (top, htop, etc.) exits
  const prevInteractiveSessionRef = useRef<any>(null);
  useEffect(() => {
    if (prevInteractiveSessionRef.current && !activeInteractiveSession) {
      const timer = setTimeout(() => {
        try {
          window.focus();
        } catch {}
        if (inputRef.current && !inputRef.current.disabled) {
          inputRef.current.focus({ preventScroll: true });
          setIsInputFocused(true);
        }
      }, 60);
      return () => clearTimeout(timer);
    }
    prevInteractiveSessionRef.current = activeInteractiveSession;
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
        if (el.tagName === 'TEXTAREA') {
          el.style.height = 'auto';
          el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
        }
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
  // Smart REPL Ctrl+C: cancel only the running statement / unfinished continuation buffer; at an idle
  // REPL prompt it merely clears the local input (never kills `redis-cli` / `sqlite3` by accident).
  const handleReplCtrlC = (): boolean => {
    const repl = replSessionRef.current;
    if (!repl) return false;
    if (repl.runningExecId || repl.inContinuation) {
      invoke('unified_pty_repl_cancel', { sessionId: session.id }).catch(() => {});
    } else {
      setInput('');
    }
    return true;
  };

  const handleCancelExecution = async (blockId: string) => {
    // Stop buttons on Smart REPL statement blocks cancel that statement only
    if (replSessionRef.current && blockId && blockId !== replSessionRef.current.outerExecId) {
      invoke('unified_pty_repl_cancel', { sessionId: session.id }).catch(() => {});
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
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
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
      setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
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
                      : appendCtrlC(b.data.output),
                  },
                }
              : b
          )
        );
        scrollToBottom(true);
      }
    }, 1800);
  };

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
    };

    try {
      const res: any = await invoke('connect_serial_session', {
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
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 50);
      }
    } catch (err: any) {
      setIsReconnecting(false);
      const errMsg = typeof err === 'string' ? err : err?.message || String(err);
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
      proxy_command: session.proxyCommand || null,
      managed_key_id: session.managedKeyId || null,
      totp_entry_id: session.totpEntryId || null,
      x11_forwarding: Boolean(session.x11Forwarding),
      x11_display: session.x11Display || null,
    };

    try {
      const res: any = await invoke('connect_telnet_session', {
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
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
        }, 50);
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
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
        }, 50);
      }
    } catch (err: any) {
      setIsReconnecting(false);
      const errMsg = typeof err === 'string' ? err : err?.message || String(err);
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
        ssh_algorithms: session.sshAlgorithms || 'legacy',
        device_type: isSwitch ? 'switch' : null,
        proxy_command: session.proxyCommand || null,
        managed_key_id: session.managedKeyId || null,
        totp_entry_id: session.totpEntryId || null,
      x11_forwarding: Boolean(session.x11Forwarding),
      x11_display: session.x11Display || null,
      };

      if (session.type === 'ssh') {
        let usedUnifiedSsh = false;
        let res: any = null;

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
        setLoginPromptStage('idle');
        loadNativeCommandHistory(remoteSession);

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
      const isAuthErr = /permission denied|authentication failed|password/i.test(errMsg);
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
      setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
      }, 50);
    }
  };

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
  const handleManualReconnect = async () => {
    if (isReconnecting || session.type === 'local') return;
    setDisconnectReason(null);
    hasAppendedTimeoutNoticeRef.current = false;
    authRetryCountRef.current = 0;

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
      setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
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
          setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
          return;
        }
        await handleConnectTelnetSession(effectiveUser, effectivePass);
        return;
      }

      const effectiveUser = (session.user || runtimeUser || '').trim();
      const effectivePass = hasConfiguredPassword ? (session.password || '').trim() : '';

      if (!effectiveUser) {
        setLoginPromptStage('need_user');
        setIsReconnecting(false);
        setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
        return;
      }

      if (session.authType !== 'key' && !hasConfiguredPassword) {
        setLoginPromptStage('need_password');
        setIsReconnecting(false);
        setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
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
        device_type: isSwitch ? 'switch' : null,
        proxy_command: session.proxyCommand || null,
        managed_key_id: session.managedKeyId || null,
        totp_entry_id: session.totpEntryId || null,
      x11_forwarding: Boolean(session.x11Forwarding),
      x11_display: session.x11Display || null,
      };

      if (session.type === 'ssh') {
        let usedUnifiedSsh = false;
        let res: any = null;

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
        loadNativeCommandHistory(remoteSession);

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
      } else {
        await connectWithCredentials(effectiveUser, effectivePass);
      }
    } catch (err) {
      const errMsg = String(err);
      if (/permission denied|authentication failed/i.test(errMsg)) {
        setRuntimePassword('');
        setLoginPromptStage('need_password');
        setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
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

  // Measure real rendered xterm.js glyph metrics directly in the DOM using the exact same
  // font stack / size / lineHeight as UnifiedAltScreenCanvas so initial PTY cols/rows match
  // xterm.js FitAddon to the single cell (preventing ConPTY line-wrap & row-coordinate drift).
  const measuredGlyphMetricsRef = useRef<{ charW: number; lineH: number } | null>(null);
  const measureMonoGlyphMetrics = (): { charW: number; lineH: number } => {
    if (measuredGlyphMetricsRef.current) {
      return measuredGlyphMetricsRef.current;
    }
    if (scrollContainerRef.current && typeof document !== 'undefined') {
      try {
        const probe = document.createElement('span');
        probe.style.fontFamily = "'Cascadia Code', 'JetBrains Mono', Consolas, 'Courier New', monospace";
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
      } catch {}
    }
    return { charW: 7.22, lineH: 14.4 };
  };

  useEffect(() => {
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        measuredGlyphMetricsRef.current = null;
      }).catch(() => {});
    }
  }, []);

  // Cache the exact measured xterm.js canvas (cols, rows) for the current viewport size so
  // Block Mode and UnifiedAltScreenCanvas agree to the single cell (preventing ConPTY resize repaints).
  const measuredCanvasSizeRef = useRef<{ cols: number; rows: number; w: number; h: number } | null>(null);
  const handleCanvasSizeMeasured = useCallback(
    (cols: number, rows: number, widthPx?: number, heightPx?: number) => {
      const el = scrollContainerRef.current;
      const parent = el?.parentElement;
      // When UnifiedAltScreenCanvas is active, `scrollContainerRef` is `hidden` (`clientHeight === 0`)
      // and `parent` includes the 28px bottom status bar; prefer the exact `flex-1` canvas wrapper dimensions.
      const w = widthPx && widthPx > 120 ? widthPx : (el && el.clientWidth > 0 ? el.clientWidth : parent?.clientWidth) || 0;
      const h =
        heightPx && heightPx > 80
          ? heightPx
          : (el && el.clientHeight > 0 ? el.clientHeight : parent?.clientHeight ? parent.clientHeight - 28 : 0) || 0;
      if (cols >= 20 && rows >= 5 && w > 120 && h > 80) {
        measuredCanvasSizeRef.current = { cols, rows, w, h };
      }
    },
    []
  );

  const calculateTermCols = (): number => {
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
        // Leave a 1-column safety margin so full-width CLI tables (ss, ps, ls, systemctl)
        // never wrap onto a second line due to subpixel rounding.
        const cols = Math.floor(widthPx / charW) - 1;
        return Math.max(60, Math.min(260, cols));
      }
    }
    return 120;
  };

  const calculateTermRows = (): number => {
    if (scrollContainerRef.current) {
      const cw = scrollContainerRef.current.clientWidth;
      const ch = scrollContainerRef.current.clientHeight;
      const cached = measuredCanvasSizeRef.current;
      if (cached && ch > 0 && Math.abs(cw - cached.w) <= 18 && Math.abs(ch - cached.h) <= 18) {
        return cached.rows;
      }
      // Match UnifiedAltScreenCanvas vertical padding (`h-7` 28px header + `py-1` 8px) so
      // entering raw canvas agrees with FitAddon rows from frame 1 without a mount-time resize.
      const heightPx = ch - 8 - 28;
      if (heightPx > 80) {
        const { lineH } = measureMonoGlyphMetrics();
        const rows = Math.floor(heightPx / lineH);
        return Math.max(18, Math.min(100, rows));
      }
    }
    return 28;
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
      const cols = calculateTermCols();
      const rows = calculateTermRows();
      if (cols === lastCols && rows === lastRows) return;
      lastCols = cols;
      lastRows = rows;
      subshellVtRef.current?.resize(cols, rows);
      invoke('resize_pty', { id: subshellId, cols, rows }).catch(() => {});
    };

    const observer = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(syncResize, 120);
    });
    observer.observe(container);

    // Re-check once custom monospace fonts finish loading so glyph width is exact
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        measuredGlyphMetricsRef.current = null;
        syncResize();
      }).catch(() => {});
    }

    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [activeSubshell?.id]);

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
      appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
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
      } catch {}
      if (inputRef.current && !inputRef.current.disabled) {
        inputRef.current.focus({ preventScroll: true });
        setIsInputFocused(true);
      }
    }, 60);
  };

  // Assemble comprehensive recent terminal context (device prompt, CWD, recent commands & output errors) for LLM
  const buildTerminalContextForAi = useCallback((): string => {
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
      } catch {}
    }

    // Collect recent command history and outputs (last 16 interactions)
    const recentHistory: string[] = [];
    const relevantBlocks = blocks
      .filter((b) => b.type === 'command_output' || b.type === 'user_prompt')
      .slice(-16);

    let pendingPrompt = '';
    let pendingPrefix = '';
    for (const b of relevantBlocks) {
      if (b.type === 'user_prompt') {
        if (!b.data.isWelcome && !b.data.isAiIntent) {
          pendingPrompt = b.data.promptText || '';
          pendingPrefix = b.data.replStatement ? (b.data.promptPrefix || '').trim() : '';
        }
      } else if (b.type === 'command_output') {
        const cmd = b.data.command || pendingPrompt;
        const rawOut = (b.data.output || '').trim();
        const maxLen = 1200;
        const displayOut = rawOut.length > maxLen
          ? `${rawOut.slice(0, 600)}\n...[output truncated]...\n${rawOut.slice(-500)}`
          : rawOut;
        if (cmd || displayOut) {
          recentHistory.push(`${pendingPrefix || '$'} ${cmd}\n${displayOut || '(no output)'}`);
        }
        pendingPrompt = '';
        pendingPrefix = '';
      }
    }

    if (recentHistory.length > 0) {
      parts.push(`[${t('ai_ctx_recent')}]:\n${recentHistory.join('\n\n')}`);
    }

    return parts.join('\n\n');
  }, [remoteHostname, currentCwd, blocks, replSession, t]);

  // Publish live terminal context snapshot for the AI Copilot Drawer & multi-pane diffing (debounced to avoid 60fps parent re-renders)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const recentText = buildTerminalContextForAi();
      window.dispatchEvent(
        new CustomEvent('aiterminal-pane-snapshot', {
          detail: {
            sessionId: session.id,
            recentText,
          },
        })
      );
    }, 250);
    return () => window.clearTimeout(timer);
  }, [session.id, buildTerminalContextForAi]);

  // Subscribe to real-time asynchronous Serial/Telnet console output, late setup prompts, and prompt discovery
  useEffect(() => {
    if (session.type !== 'serial' && session.type !== 'telnet') return;

    let disposed = false;
    let unlistenOut: (() => void) | null = null;
    let unlistenNeed: (() => void) | null = null;
    let unlistenReady: (() => void) | null = null;
    let unlistenDisc: (() => void) | null = null;

    listen<{ session_id: string; lines: string[] }>('device-unsolicited-output', (ev) => {
      if (disposed) return;
      const p = ev.payload;
      if (!p || p.session_id !== session.id || !p.lines || p.lines.length === 0) return;
      const filteredLines = p.lines.filter((line) => {
        const t = line.trim();
        if (!t) return false;
        return true;
      });
      if (filteredLines.length === 0) return;
      const text = filteredLines.join('\n');
      setBlocks((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.type === 'command_output' && last.id.startsWith('dev-async-')) {
          const prevOut = last.data.output || '';
          const merged = prevOut ? `${prevOut}\n${text}` : text;
          return [
            ...prev.slice(0, -1),
            {
              ...last,
              data: {
                ...last.data,
                output: merged,
              },
            },
          ];
        }
        return [
          ...prev,
          {
            id: `dev-async-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: text,
              status: 'info',
            },
          },
        ];
      });
      scrollToBottom(true);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenOut = fn;
        }
      })
      .catch(() => {});

    listen<{ session_id: string; id: number; prompt: string; kind: string }>(
      'device-need-input',
      (ev) => {
        if (disposed) return;
        const p = ev.payload;
        if (!p || p.session_id !== session.id) return;
        if (p.kind === 'anykey') {
          invoke('send_telnet_input', { sessionId: session.id, input: '\r' }).catch(() => {});
          return;
        }
        setSetupPromptLabel(p.prompt);
        if (p.kind === 'password') {
          setLoginPromptStage('need_password');
        } else if (p.kind === 'login') {
          setLoginPromptStage('need_user');
        } else {
          setLoginPromptStage('need_setup_input');
        }
        scrollToBottom(true);
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 40);
      }
    )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenNeed = fn;
        }
      })
      .catch(() => {});

    listen<{ session_id: string; prompt: string }>('device-ready', (ev) => {
      if (disposed) return;
      const p = ev.payload;
      if (!p || p.session_id !== session.id) return;
      if (p.prompt) {
        setRemoteHostname(p.prompt);
      }
      setLoginPromptStage('idle');
      setSetupPromptLabel('');
      onUpdateSessionStatus?.('connected');
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenReady = fn;
        }
      })
      .catch(() => {});

    listen<{ session_id: string; reason?: string }>('device-disconnected', (ev) => {
      if (disposed) return;
      const p = ev.payload;
      if (!p || p.session_id !== session.id) return;
      const fallbackReason =
        session.type === 'serial' ? t('serial_disconnected') : t('telnet_closed_by_remote');
      const reason = (p.reason || '').trim() || fallbackReason;
      setLoginPromptStage('idle');
      setSetupPromptLabel('');
      notifySessionTimeoutInTerminal(reason, true);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenDisc = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenOut?.();
      unlistenNeed?.();
      unlistenReady?.();
      unlistenDisc?.();
    };
  }, [session.id, session.type]);

  const seenCopilotMirrorStepsRef = useRef<Set<string>>(new Set());

  // Mirror commands auto-executed or manually-approved inside AI Copilot Drawer into the terminal stream
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<{
      step_id?: string;
      session_id: string;
      command: string;
      explanation: string;
      risk_level: RiskLevel;
      approval_state: string;
      exit_code: number;
      duration_ms: number;
      output: string;
    }>('copilot-mirror-terminal-block', (ev) => {
      if (disposed) return;
      const payload = ev.payload;
      if (!payload) return;
      const matchesSession = payload.session_id
        ? payload.session_id === session.id
        : session.type === 'local' && isActiveViewRef.current;
      if (!matchesSession) return;

      // Idempotency guard: ensure each Copilot execution step is mirrored at most once
      if (payload.step_id) {
        if (seenCopilotMirrorStepsRef.current.has(payload.step_id)) {
          return;
        }
        seenCopilotMirrorStepsRef.current.add(payload.step_id);
      }

      const isMcpOrigin = Boolean(payload.explanation?.startsWith('[MCP:'));
      if (isAutoLogEnabled()) {
        const originTag = isMcpOrigin ? '[MCP]' : '[Copilot]';
        const logText = `[${new Date().toLocaleTimeString()}] ${originTag} $ ${payload.command} (Exit: ${payload.exit_code}, ${payload.duration_ms}ms)\n${payload.output || ''}\n`;
        appendSessionLog(
          session.id,
          session.name || session.host || session.type,
          session.host,
          logText
        ).catch(() => {});
      }

      const blockId = `copilot-mirror-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setBlocks((prev) => [
        ...prev,
        {
          id: `${blockId}-prompt`,
          type: 'user_prompt',
          timestamp: Date.now(),
          data: {
            promptText: payload.command,
            promptPrefix: `[${isMcpOrigin ? t('repl_origin_mcp') : t('copilot_cmd_mirror_tag')}] $ `,
            isAiIntent: false,
          },
        },
        {
          id: blockId,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: payload.command,
            output: payload.output || '',
            exitCode: payload.exit_code,
            durationMs: payload.duration_ms,
            status: payload.exit_code === 0 ? 'success' : 'error',
          },
        },
      ]);
      scrollToBottom(true);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [session.id, session.type, t]);

  // Unified trigger for AI execution review (with incremental SSE streaming preview)
  const triggerAiReview = async (cleanOutput: string, cmd: string, goal?: string, dialect?: string) => {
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
      });

      if (reviewToken !== aiOperationTokenRef.current) return;

      const rev: ExecutionReview = masker ? masker.restoreReview(rawRev) : rawRev;

      if (isAutoLogEnabled() && isAutoLogAiEnabled()) {
        const reviewLog = `[${new Date().toLocaleTimeString()}] [AI REVIEW]\nSummary: ${rev.summary}\n${rev.recommendation ? `Recommendation: ${rev.recommendation}\n` : ''}${rev.next_command ? `Suggested Next Command: ${rev.next_command}\n` : ''}`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, reviewLog).catch(() => {});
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
      setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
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
      proxy_command: session.proxyCommand || null,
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
      if (isAutoLogEnabled()) {
        const logText = `[${new Date().toLocaleTimeString()}] ${promptPrefix} ${stmt}\n${res.stdout_plain}\n`;
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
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
      proxy_command: session.proxyCommand || null,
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
      }).catch(() => {});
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
                setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 20);
              }
            }, 200);
          }
        }

        // For exit/logout: proactively safeguard against hanging subshells by scheduling an exit check
        if (isExitCmd) {
          setTimeout(() => {
            if (activeSubshellRef.current?.id === sub.id) {
              handleSubshellExit();
              invoke('close_pty', { id: sub.id }).catch(() => {});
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

    // Lazily ensure local Unified PTY is open if it previously exited
    if (!useUnifiedPty && session.type === 'local' && !isSwitch) {
      try {
        const info = await invoke<UnifiedSessionInfo>('unified_pty_open_local', {
          sessionId: session.id,
          cwd: currentCwdRef.current && currentCwdRef.current !== '~' ? currentCwdRef.current : null,
          cols: calculateTermCols(),
          rows: calculateTermRows(),
        });
        setUnifiedActive(true);
        if (info.cwd) {
          currentCwdRef.current = info.cwd;
          setCurrentCwd(info.cwd);
        }
        if (info.os_name) {
          setUnifiedOsName(info.os_name);
        }
        if (typeof info.prompt === 'string') {
          const nextP = info.prompt.trim();
          unifiedPromptRef.current = nextP;
          setUnifiedPrompt(nextP);
        }
        useUnifiedPty = true;
      } catch {
        setUnifiedActive(false);
      }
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
      if (res.stderr === '__AITERMINAL_SESSION_EXITED__') {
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
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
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
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
        }
        setBlocks((prev) => prev.filter((b) => b.id !== outputBlockId));
        scrollToBottom(true);
        if (activeCopilotExecReqRef.current) {
          const reqId = activeCopilotExecReqRef.current;
          activeCopilotExecReqRef.current = null;
          window.dispatchEvent(
            new CustomEvent('aiterminal-copilot-exec-state', {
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
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
      }

      // Forward Agent/Shell block command + output + chapter marker into active vector recording (no-op if not recording)
      invoke('record_session_chunk', {
        sessionId: session.id,
        text: `\x1b[33m❯ ${command}\x1b[0m\r\n${cleanOutput}${cleanOutput.endsWith('\n') ? '' : '\r\n'}\x1b[90m[exit ${effectiveExitCode} · ${res.duration_ms}ms]\x1b[0m\r\n`,
        markerKind: effectiveExitCode === 0 ? 'cmd' : 'error',
        markerLabel: command.slice(0, 120),
      }).catch(() => {});

      if (activeCopilotExecReqRef.current) {
        const reqId = activeCopilotExecReqRef.current;
        activeCopilotExecReqRef.current = null;
        window.dispatchEvent(
          new CustomEvent('aiterminal-copilot-exec-state', {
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
        await triggerAiReview(cleanOutput, command, goal);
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
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
      }
      invoke('record_session_chunk', {
        sessionId: session.id,
        text: `\x1b[33m❯ ${command}\x1b[0m\r\n\x1b[31m${errStr}\x1b[0m\r\n`,
        markerKind: 'error',
        markerLabel: `${command.slice(0, 100)} (Error)`,
      }).catch(() => {});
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
          new CustomEvent('aiterminal-copilot-exec-state', {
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
      setUnifiedAltScreen({ active: false });
      setReplSession(null);
      setShellOfferPrompt(null);
      if (pendingAiOuterExecRef.current?.execId === outputBlockId) {
        pendingAiOuterExecRef.current = null;
      }
      runningExecutionIdRef.current = null;
      requestAnimationFrame(() => {
        scrollToBottom(true);
        inputRef.current?.focus({ preventScroll: true });
        setIsInputFocused(true);
      });
    }
  };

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
      const wantsAi =
        Boolean(trimmedRepl) &&
        !replNow.inContinuation &&
        (forceAi ||
          explicitReplAi ||
          (isAgentActive && routeOverride === 'force_ai') ||
          (isAgentActive &&
            routeOverride !== 'force_cli' &&
            isAiIntent(trimmedRepl, session.type, isSwitch, replDialectToSubCli(replNow.dialect))));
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
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${enteredVal}\r` }).catch(() => {});
      } else if (session.type === 'telnet' || isSwitch || session.type === 'ssh') {
        invoke('send_telnet_input', { sessionId: session.id, input: `${enteredVal}\r` }).catch(() => {});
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
        const authRes: any = await invoke('send_telnet_login_credential', {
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
        setTimeout(() => {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }, 50);
      } catch (err: any) {
        const errMsg = typeof err === 'string' ? err : err?.message || String(err);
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
          const authRes: any = await invoke('send_telnet_login_credential', {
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
            setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
          } else if (authRes?.interactive_prompt) {
            setSetupPromptLabel(authRes.interactive_prompt);
            setLoginPromptStage('need_setup_input');
            setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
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
            setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
          } else {
            setLoginPromptStage('need_password');
            setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
          }
        } catch (err: any) {
          const errMsg = typeof err === 'string' ? err : err?.message || String(err);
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
          const authRes: any = await invoke('send_telnet_login_credential', {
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
            setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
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
              setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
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
        } catch (err: any) {
          const errMsg = typeof err === 'string' ? err : err?.message || String(err);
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
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${enteredPass}\r` }).catch(() => {});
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
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${enteredVal}\r` }).catch(() => {});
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
          appendSessionLog(session.id, session.name || session.host || session.type, session.host, logText).catch(() => {});
        }
        setIsExecuting(true);
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${raw}\r` }).catch(() => {});
        return;
      }

      if (/^(clear|cls)\b/i.test(raw)) {
        setInput('');
        setActiveTabCandidates([]);
        setBlocks([]);
        invoke('write_pty', { id: activeSubshellRef.current.id, data: `${raw}\r` }).catch(() => {});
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
        invoke('write_pty', { id: activeSubshellRef.current.id, data: '\r' }).catch(() => {});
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
    userScrolledUpRef.current = false;

    // Advance prompt line on empty Enter key press (and send wakeup CR on Serial / Telnet consoles)
    if (!raw) {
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
        invoke('send_telnet_input', { sessionId: session.id, input: '\r' }).catch(() => {});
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
          .catch(() => {});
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
    const isExplicitAi = /^[@\/]ai(?:\s|$)/i.test(raw) || /^\?\s+/i.test(raw) || Boolean(matchedSkill) || (isAgentActive && pendingAttachments.length > 0);
    const isNaturalQuestion = isAgentActive && isAiIntent(raw, session.type, isSwitch, activeSubCliKind);
    const isAi =
      forceAi ||
      isExplicitAi ||
      (intentRouteOverride === 'force_ai'
        ? true
        : intentRouteOverride === 'force_cli'
        ? false
        : isNaturalQuestion);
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
        appendSessionLog(session.id, session.name || session.host || session.type, session.host, aiPromptLog).catch(() => {});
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
                serial_port: session.serialPort || null,
                baud_rate: session.baudRate || null,
                data_bits: session.dataBits || null,
                stop_bits: session.stopBits || null,
                parity: session.parity || null,
                flow_control: session.flowControl || null,
                ssh_algorithms: session.sshAlgorithms || 'legacy',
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
    window.addEventListener('aiterminal-broadcast-command', onBroadcast);
    window.addEventListener('aiterminal-insert-command', onInsert);
    return () => {
      window.removeEventListener('aiterminal-broadcast-command', onBroadcast);
      window.removeEventListener('aiterminal-insert-command', onInsert);
    };
  }, [session.id]);

  // Switch approval mode ('manual' | 'safe' | 'full') and broadcast globally
  const handleSetApprovalMode = (mode: ApprovalMode) => {
    setApprovalMode(mode);
    setGlobalApprovalMode(mode);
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
      const effectivePass = (session.password || '').trim() || (session.connectionStatus === 'connected' ? runtimePassword : '');
      const isRemote = session.type === 'ssh' || session.type === 'telnet' || session.type === 'serial';
      const remoteSession = isRemote ? {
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
      x11_forwarding: Boolean(session.x11Forwarding),
      x11_display: session.x11Display || null,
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

  // Probes network switch help text on '?' key press with real-time chunk streaming and full `--More--` pagination
  const handleSwitchHelpPress = async () => {
    if (isProbingHelpRef.current) return;
    isProbingHelpRef.current = true;
    // Immediately dismiss the Ghost Candidate List so it never obscures the switch's `?` help output
    setGhostListDismissed(true);
    setGhostListManualOpen(false);
    setGhostListIdx(-1);
    const currentInput = input;
    const helpCmd = `${currentInput}?`;
    const promptSnapshot = getFormattedPrompt();
    const helpBlockId = `switch-help-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    runningExecutionIdRef.current = helpBlockId;
    isCancellingRef.current = false;
    setIsExecuting(true);

    // Immediately insert prompt line `<switch> cmd?` and streaming output block
    setBlocks((prev) => [
      ...prev,
      {
        id: `switch-help-prompt-${Date.now()}`,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: helpCmd,
          promptPrefix: promptSnapshot,
          isAiIntent: false,
        },
      },
      {
        id: helpBlockId,
        type: 'command_output',
        timestamp: Date.now(),
        data: {
          command: helpCmd,
          promptPrefix: promptSnapshot,
          output: '',
          status: 'running',
        },
      },
    ]);
    scrollToBottom(true);

    try {
      const helpOutput: string = await invoke('probe_switch_help', {
        sessionId: session.id,
        currentInput: helpCmd,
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
        setBlocks((prev) =>
          prev.map((b) =>
            b.id === helpBlockId
              ? {
                  ...b,
                  data: {
                    ...b.data,
                    output: cleanedFinal,
                    status: 'info',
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
      console.error('Probe switch help error:', err);
      setBlocks((prev) => prev.filter((b) => b.id !== helpBlockId));
    } finally {
      isProbingHelpRef.current = false;
      runningExecutionIdRef.current = null;
      isCancellingRef.current = false;
      setHasPagerTriggered(false);
      setIsExecuting(false);
      // Keep Ghost Candidate List dismissed after `?` probe finishes so user can read switch help unobstructed
      setGhostListDismissed(true);
      setGhostListManualOpen(false);
      setGhostListIdx(-1);
      // Keep user's typed command in the input box so they can continue typing seamlessly
      setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
        setIsInputFocused(true);
        const pos = currentInput.length;
        inputRef.current?.setSelectionRange(pos, pos);
      }, 20);
    }
  };

  // Keyboard shortcuts handling
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (isInputDisabled) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')) {
        return;
      }
      e.preventDefault();
      return;
    }

    // Direct key navigation during active pagination
    if (isPagerActive && !isInteractivePromptWaiting) {
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        handleStopAutoPage();
        const blockId = runningExecutionIdRef.current;
        if (blockId && isSwitch) {
          setBlocks((prev) =>
            prev.map((b) => {
              if (b.id !== blockId || b.type !== 'command_output') return b;
              const raw = b.data.output || '';
              const lines = raw.split('\n');
              while (lines.length > 0) {
                const t = lines[lines.length - 1].trim();
                if (t === '' || isPagerMarker(t)) {
                  lines.pop();
                } else {
                  break;
                }
              }
              return { ...b, data: { ...b.data, output: lines.join('\n') } };
            })
          );
        }
        invoke('send_telnet_input', { sessionId: session.id, input: ' ' });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        handleStopAutoPage();
        const blockId = runningExecutionIdRef.current;
        if (blockId && isSwitch) {
          setBlocks((prev) =>
            prev.map((b) => {
              if (b.id !== blockId || b.type !== 'command_output') return b;
              const raw = b.data.output || '';
              const lines = raw.split('\n');
              while (lines.length > 0) {
                const t = lines[lines.length - 1].trim();
                if (t === '' || isPagerMarker(t)) {
                  lines.pop();
                } else {
                  break;
                }
              }
              return { ...b, data: { ...b.data, output: lines.join('\n') } };
            })
          );
        }
        invoke('send_telnet_input', { sessionId: session.id, input: '\r' });
        return;
      }
      if (e.key === 'q' || e.key === 'Q' || e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        handleStopSwitchPager();
        return;
      }
      if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        if (isAutoPagingAllRef.current) {
          handleStopAutoPage();
        } else {
          handleAutoPageAll();
        }
        return;
      }
    }

    // Network Switch (Telnet / Serial / Switch SSH) instant CLI help on '?' or '？' key press
    if (
      isSwitch &&
      (e.key === '?' || e.key === '？') &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      loginPromptStage === 'idle'
    ) {
      const isAi =
        intentRouteOverride === 'force_ai' ||
        (intentRouteOverride !== 'force_cli' && isAiIntent(input, session.type, isSwitch));
      if (!isAi) {
        e.preventDefault();
        handleSwitchHelpPress();
        return;
      }
    }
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

    // Smart `/` directive & AI skill palette keyboard navigation
    if (slashMenuItems.length > 0 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashMenuIdx((prev) => (prev + 1) % slashMenuItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashMenuIdx((prev) => (prev - 1 + slashMenuItems.length) % slashMenuItems.length);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashPaletteDismissed(true);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const picked = slashMenuItems[Math.min(slashMenuIdx, slashMenuItems.length - 1)];
        if (picked) applySlashPaletteItem(picked.slash);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        const picked = slashMenuItems[Math.min(slashMenuIdx, slashMenuItems.length - 1)];
        if (picked) {
          // If user typed an exact skill slash command (not `/ai`), allow Enter to execute directly;
          // otherwise fill `/cmd ` so user can continue typing arguments/prompt without accidental submit.
          if (picked.isBuiltinAi || input.toLowerCase() !== picked.slash.toLowerCase()) {
            e.preventDefault();
            applySlashPaletteItem(picked.slash);
            return;
          }
        }
      }
    }

    // Multi-source Ghost Candidate List navigation (active selection vs passive non-intrusive mode)
    if (
      activeTabCandidates.length === 0 &&
      slashMenuItems.length === 0 &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      // Active selection state (user explicitly entered candidate list via ArrowDown)
      if (showGhostList && ghostListIdx >= 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setGhostListIdx((prev) => (prev + 1) % ghostCandidates.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (ghostListIdx === 0) {
            // Exit active selection cleanly so a subsequent ArrowUp recalls shell history
            setGhostListIdx(-1);
          } else {
            setGhostListIdx((prev) => prev - 1);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setGhostListIdx(-1);
          setGhostListDismissed(true);
          setGhostListManualOpen(false);
          return;
        }
        if (
          e.key === 'Tab' ||
          e.key === 'ArrowRight' ||
          (e.key === 'Enter' && !e.shiftKey)
        ) {
          const picked = ghostCandidates[ghostListIdx];
          if (picked) {
            e.preventDefault();
            applyGhostCandidate(picked);
            return;
          }
        }
      } else if (!isHistoryBrowsing) {
        // Passive preview state: Enter, ArrowUp, and Tab remain 100% unhijacked.
        // Only ArrowDown (normally a no-op on fresh input) enters the candidate list.
        if (
          e.key === 'ArrowDown' &&
          !e.shiftKey &&
          ghostCandidates.length >= 1 &&
          historyIndexRef.current >= historyRef.current.length &&
          (showGhostList || ghostCandidates.length >= 2 || !ghostListAutoShow || ghostListDismissed)
        ) {
          e.preventDefault();
          setGhostListDismissed(false);
          setGhostListManualOpen(true);
          setGhostListIdx(0);
          return;
        }
        if (e.key === 'Escape' && showGhostList) {
          e.preventDefault();
          setGhostListDismissed(true);
          setGhostListManualOpen(false);
          setGhostListIdx(-1);
          return;
        }
      }
    }

    // Accept Fish/Zsh-style Ghost-Text inline autocomplete when pressing ArrowRight at end of input
    if (
      e.key === 'ArrowRight' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      activeTabCandidates.length <= 1 &&
      ghostSuggestion
    ) {
      const target = e.currentTarget as HTMLTextAreaElement;
      const selStart = target.selectionStart ?? input.length;
      const selEnd = target.selectionEnd ?? input.length;
      if (selStart === input.length && selEnd === input.length) {
        e.preventDefault();
        applyGhostCandidate(ghostSuggestion);
        return;
      }
    }

    if (e.key === 'Tab') {
      if (isUnifiedStdinPassthrough) {
        e.preventDefault();
        return;
      }
      if (isReplIdle && replSessionRef.current) {
        // Smart REPL: dialect keyword / identifier completion (never host-shell file completion)
        e.preventDefault();
        const cands = replCompletionCandidates(input, replSessionRef.current.dialect, replHistoryRef.current);
        if (cands.length > 0) {
          const m = input.match(/([\\.\w$@-]*)$/);
          const token = m ? m[1] : '';
          let fill = cands[0];
          if (cands.length > 1) {
            let prefix = cands[0];
            for (const c of cands) {
              let i = 0;
              while (i < prefix.length && i < c.length && prefix[i].toLowerCase() === c[i].toLowerCase()) i++;
              prefix = prefix.slice(0, i);
            }
            fill = prefix.length > token.length ? prefix : token;
          }
          setInput(input.slice(0, input.length - token.length) + fill);
        }
        return;
      }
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
      if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && isAgentActive) {
        // Alt+Enter: Cycle deterministic route override (Auto -> Force CLI -> Force AI -> Auto)
        e.preventDefault();
        setIntentRouteOverride((prev) =>
          prev === 'auto' ? 'force_cli' : prev === 'force_cli' ? 'force_ai' : 'auto'
        );
        return;
      }
      if (e.shiftKey) {
        // Shift+Enter: Insert newline for multiline natural language queries or scripts
        e.preventDefault();
        const target = e.currentTarget as HTMLTextAreaElement;
        const start = target.selectionStart ?? input.length;
        const end = target.selectionEnd ?? input.length;
        const nextVal = input.slice(0, start) + '\n' + input.slice(end);
        setInput(nextVal);
        setIsHistoryBrowsing(false);
        setGhostListIdx(-1);
        setGhostListManualOpen(false);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.selectionStart = start + 1;
            inputRef.current.selectionEnd = start + 1;
            inputRef.current.style.height = 'auto';
            inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 192)}px`;
          }
        }, 0);
        return;
      }
      e.preventDefault();
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      setActiveTabCandidates([]);
      setGhostListIdx(-1);
      setGhostListDismissed(false);
      setGhostListManualOpen(false);
      setIsHistoryBrowsing(false);
      handleSubmit();
      return;
    } else if (e.key === 'ArrowUp') {
      if (isUnifiedStdinPassthrough) {
        return;
      }
      if (isReplIdle) {
        // Smart REPL: per-dialect statement history (allow normal multiline cursor movement if not on first line)
        const el = inputRef.current;
        if (el && input.includes('\n')) {
          const caret = el.selectionStart ?? 0;
          if (input.slice(0, caret).includes('\n')) {
            return;
          }
        }
        e.preventDefault();
        const hist = replHistoryRef.current;
        if (hist.length === 0) return;
        if (replHistoryIndexRef.current < 0 || replHistoryIndexRef.current > hist.length) {
          replHistoryIndexRef.current = hist.length;
        }
        if (replHistoryIndexRef.current === hist.length) {
          draftInputRef.current = input;
        }
        replHistoryIndexRef.current = Math.max(0, replHistoryIndexRef.current - 1);
        const nextStmt = hist[replHistoryIndexRef.current] || '';
        setInput(nextStmt);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.setSelectionRange(nextStmt.length, nextStmt.length);
            if (inputRef.current.tagName === 'TEXTAREA') {
              inputRef.current.style.height = 'auto';
              inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 192)}px`;
            }
          }
        }, 0);
        return;
      }
      e.preventDefault();
      setActiveTabCandidates([]);
      const total = historyRef.current.length;
      if (total === 0) return;
      setIsHistoryBrowsing(true);
      setGhostListIdx(-1);
      setGhostListManualOpen(false);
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
        if (inputRef.current) {
          inputRef.current.setSelectionRange(nextCmd.length, nextCmd.length);
          if (inputRef.current.tagName === 'TEXTAREA') {
            inputRef.current.style.height = 'auto';
            inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 192)}px`;
          }
        }
      }, 0);
    } else if (e.key === 'ArrowDown') {
      if (isUnifiedStdinPassthrough) {
        return;
      }
      if (isReplIdle) {
        const el = inputRef.current;
        if (el && input.includes('\n')) {
          const caret = el.selectionEnd ?? input.length;
          if (input.slice(caret).includes('\n')) {
            return;
          }
        }
        e.preventDefault();
        const hist = replHistoryRef.current;
        let nextStmt = '';
        if (replHistoryIndexRef.current >= 0 && replHistoryIndexRef.current < hist.length - 1) {
          replHistoryIndexRef.current += 1;
          nextStmt = hist[replHistoryIndexRef.current] || '';
        } else {
          replHistoryIndexRef.current = hist.length;
          nextStmt = draftInputRef.current || '';
        }
        setInput(nextStmt);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.setSelectionRange(nextStmt.length, nextStmt.length);
            if (inputRef.current.tagName === 'TEXTAREA') {
              inputRef.current.style.height = 'auto';
              inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 192)}px`;
            }
          }
        }, 0);
        return;
      }
      e.preventDefault();
      setActiveTabCandidates([]);
      const total = historyRef.current.length;
      if (total === 0) return;
      if (historyIndexRef.current < total - 1) {
        historyIndexRef.current += 1;
        const nextCmd = historyRef.current[historyIndexRef.current] || '';
        setInput(nextCmd);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.setSelectionRange(nextCmd.length, nextCmd.length);
            if (inputRef.current.tagName === 'TEXTAREA') {
              inputRef.current.style.height = 'auto';
              inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 192)}px`;
            }
          }
        }, 0);
      } else if (isHistoryBrowsing && historyIndexRef.current < total) {
        historyIndexRef.current = total;
        const restored = draftInputRef.current || '';
        setInput(restored);
        setTimeout(() => {
          inputRef.current?.setSelectionRange(restored.length, restored.length);
        }, 0);
      }
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')) {
      // If there is any active text selection in terminal window or in input textarea,
      // allow native clipboard copy to take effect without sending SIGINT or clearing input!
      const winSel = window.getSelection()?.toString() || '';
      const inputEl = inputRef.current;
      const hasInputSel = inputEl && inputEl.selectionStart !== inputEl.selectionEnd;
      if (winSel || hasInputSel) {
        return;
      }
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      setActiveTabCandidates([]);
      setGhostListIdx(-1);
      setGhostListDismissed(false);
      setGhostListManualOpen(false);
      setIsHistoryBrowsing(false);
      if (loginPromptStage === 'need_user' || loginPromptStage === 'need_password' || loginPromptStage === 'need_setup_input') {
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
              promptPrefix:
                loginPromptStage === 'need_setup_input'
                  ? (setupPromptLabel || getFormattedPrompt())
                  : getFormattedPrompt(),
              isAiIntent: false,
            },
          },
        ]);
        // Exit login/password prompt stage cleanly on Ctrl+C (matching OpenSSH behavior):
        // if already connected, immediately return to the active shell prompt;
        // if not yet connected, abort the login handshake so the user is never trapped.
        setLoginPromptStage('idle');
        setSetupPromptLabel('');
        if (session.connectionStatus !== 'connected') {
          authAbortedRef.current = true;
          onUpdateSessionStatus?.('disconnected');
        }
        scrollToBottom(true);
        return;
      }
      if (replSessionRef.current) {
        e.preventDefault();
        e.stopPropagation();
        handleReplCtrlC();
        return;
      }
      if (
        isExecuting ||
        isUnifiedStdinPassthrough ||
        isSubshellPasswordPrompt ||
        Boolean(subshellConfirmPrompt) ||
        isInteractivePromptWaiting ||
        Boolean(currentSubshellCmdRef.current)
      ) {
        const cancelId = runningExecutionIdRef.current || activeSubshellRef.current?.id || '';
        if (cancelId || (isUnifiedStdinPassthrough && unifiedPtyActiveRef.current)) {
          e.preventDefault();
          e.stopPropagation();
          handleCancelExecution(cancelId);
          return;
        }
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
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
      if (!input && (isUnifiedStdinPassthrough || isReplIdle)) {
        e.preventDefault();
        e.stopPropagation();
        invoke('unified_pty_write_stdin', { sessionId: session.id, data: '\x04' }).catch(() => {});
        return;
      }
      if (!input && activeSubshellRef.current) {
        e.preventDefault();
        e.stopPropagation();
        invoke('write_pty', { id: activeSubshellRef.current.id, data: '\x04' }).catch(() => {});
        return;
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

    const copilotMeta = copilotBlockMapRef.current.get(blockId);
    if (copilotMeta) {
      activeCopilotExecReqRef.current = copilotMeta.executionReqId;
      window.dispatchEvent(
        new CustomEvent('aiterminal-copilot-exec-state', {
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
              new CustomEvent('aiterminal-copilot-exec-state', {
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
        .catch(() => {});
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
          new CustomEvent('aiterminal-copilot-exec-state', {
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
              new CustomEvent('aiterminal-copilot-exec-state', {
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
        .catch(() => {});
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
        new CustomEvent('aiterminal-copilot-exec-state', {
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
  const copilotSubmitHandlerRef = useRef<(detail: any) => void>(() => {});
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
      new CustomEvent('aiterminal-copilot-exec-state', {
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

  const copilotDecisionHandlerRef = useRef<(detail: any) => void>(() => {});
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
    window.addEventListener('aiterminal-copilot-submit-command', onCopilotSubmit);
    window.addEventListener('aiterminal-copilot-decision', onCopilotDecision);
    return () => {
      window.removeEventListener('aiterminal-copilot-submit-command', onCopilotSubmit);
      window.removeEventListener('aiterminal-copilot-decision', onCopilotDecision);
    };
  }, [session.id]);

  // Clear terminal stream history
  const handleClearHistory = () => {
    setBlocks([]);
    setCollapsedOutputBlocks({});
    scrollToBottom(true);
  };

  // Foldable finished command output block IDs for per-block & right-click batch folding
  const foldableOutputBlockIds = useMemo(() => {
    const ids: string[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (
        b &&
        b.type === 'command_output' &&
        b.data &&
        !b.data.bannerInfo &&
        b.data.status !== 'running' &&
        typeof b.data.output === 'string' &&
        b.data.output.trim().length > 0
      ) {
        ids.push(b.id);
      }
    }
    return ids;
  }, [blocks]);

  const collapsedFoldableCount = useMemo(
    () => foldableOutputBlockIds.filter((id) => Boolean(collapsedOutputBlocks[id])).length,
    [foldableOutputBlockIds, collapsedOutputBlocks]
  );
  const allOutputsCollapsed =
    foldableOutputBlockIds.length > 0 && collapsedFoldableCount === foldableOutputBlockIds.length;
  const hasCollapsedOutputs = collapsedFoldableCount > 0;

  const toggleBlockCollapse = useCallback((blockId: string) => {
    setCollapsedOutputBlocks((prev) => ({
      ...prev,
      [blockId]: !prev[blockId],
    }));
  }, []);

  const handleCollapseAllOutputs = useCallback(() => {
    setCollapsedOutputBlocks((prev) => {
      const next: Record<string, boolean> = { ...prev };
      for (const id of foldableOutputBlockIds) {
        next[id] = true;
      }
      return next;
    });
  }, [foldableOutputBlockIds]);

  const handleExpandAllOutputs = useCallback(() => {
    setCollapsedOutputBlocks({});
  }, []);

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
      loginPromptStage === 'need_password'
    ? setupPromptLabel
    : '';

  // Keep the command textarea height cleanly fitted to its content across typing, history recall,
  // AI fill-in, snippet paste, and Smart REPL mode transitions so long commands are never clipped.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el && el.tagName === 'TEXTAREA') {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
    }
  }, [input, replSession?.mode, isInputDisabled]);

  // Unified command line input component (reused in both default stream mode and interactive sessions)
  const renderCommandLineInput = () => (
    <div
      className={`flex flex-col pt-0.5 pb-6 min-w-0 ${
        isInputDisabled ? 'cursor-not-allowed opacity-60' : ''
      }`}
      onClick={(e) => {
        e.stopPropagation();
        if (!isInputDisabled) {
          inputRef.current?.focus({ preventScroll: true });
          setIsInputFocused(true);
        }
      }}
    >
      {/* Dedicated slim Smart REPL status bar placed right above the input row (REPL mode only) */}
      {replSession && replSession.mode === 'blocks' && (
        <div className="flex flex-wrap items-center gap-1.5 mb-1.5 select-none">
          <span
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-sans ${
              theme.isLight
                ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                : 'bg-indigo-950/50 border-indigo-500/40 text-indigo-300'
            }`}
            title={replSession.launchCommand}
          >
            <Database className="w-3 h-3" />
            <span>
              {replDialectLabel(replSession.dialect)}
              {replSession.bannerVersion ? ` · ${replSession.bannerVersion}` : ''}
            </span>
          </span>
          {replSession.inContinuation && !replSession.runningExecId && (
            <button
              type="button"
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={(ev) => {
                ev.stopPropagation();
                invoke('unified_pty_repl_cancel', { sessionId: session.id }).catch(() => {});
              }}
              title={t('repl_cancel_buffer_tip')}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer ${
                theme.isLight
                  ? 'bg-amber-50 border-amber-300 text-amber-700 hover:bg-amber-100'
                  : 'bg-amber-950/50 border-amber-500/40 text-amber-300 hover:bg-amber-900/60'
              }`}
            >
              <XCircle className="w-3 h-3" />
              <span>{t('repl_cancel_buffer')}</span>
            </button>
          )}
          <button
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={(ev) => {
              ev.stopPropagation();
              switchReplView('canvas');
            }}
            title={t('repl_switch_canvas_tip')}
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer ${
              theme.isLight
                ? 'bg-slate-100 border-slate-300 text-slate-600 hover:text-indigo-700 hover:border-indigo-300'
                : 'bg-slate-900/80 border-slate-700/70 text-slate-400 hover:text-cyan-300 hover:border-cyan-500/45'
            }`}
          >
            <Terminal className="w-3 h-3" />
            <span>{t('repl_switch_canvas')}</span>
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 min-w-0">
      <div className="flex items-center max-w-full font-mono text-xs select-none">
        <span
          className={`${
            isRemoteNotConnected && !isLoginPrompt
              ? 'text-slate-400'
              : isUnifiedStdinPassthrough
              ? 'text-cyan-400'
              : 'text-emerald-400'
          } font-semibold whitespace-pre-wrap break-words`}
        >
          {isSubshellPasswordPrompt
            ? (subshellPasswordPromptLabel || t('interactive_pwd_prompt'))
            : subshellConfirmPrompt
            ? subshellConfirmPrompt
            : isUnifiedStdinPassthrough
            ? '› '
            : interactivePromptInfo
            ? (interactivePromptInfo.prompt
                ? `${interactivePromptInfo.prompt.trim()} `
                : interactivePromptInfo.type === 'confirm'
                ? '[Y/N] > '
                : interactivePromptInfo.type === 'password'
                ? t('interactive_pwd_prompt')
                : interactivePromptInfo.type === 'username'
                ? t('interactive_user_prompt')
                : '> ')
            : (activeSubshell?.prompt ? activeSubshell.prompt.trim() : getFormattedPrompt().trim())}
        </span>
        {(loginPromptStage === 'need_password' || isInteractivePasswordPrompt || isSubshellPasswordPrompt || interactivePromptInfo?.type === 'password' || isUnifiedSecretInput) && (
          <span className="w-1.5 h-3.5 bg-emerald-400 inline-block animate-pulse ml-0.5 flex-shrink-0" />
        )}
        {loginPromptStage === 'authenticating' && (
          <div className="inline-flex items-center gap-1.5 text-[11px] text-cyan-300 font-mono ml-2 py-0.5">
            <RefreshCw className="w-3 h-3 animate-spin text-cyan-400 flex-shrink-0" />
            <span className="opacity-90">{t('input_placeholder_auth')}</span>
          </div>
        )}
      </div>

      <div className="flex-1 min-w-[140px] relative flex items-start">
        {loginPromptStage === 'need_password' || isInteractivePasswordPrompt || isSubshellPasswordPrompt || interactivePromptInfo?.type === 'password' || isUnifiedSecretInput ? (
          <input
            ref={inputRef as React.RefObject<HTMLInputElement>}
            type="password"
            value={input}
            disabled={isInputDisabled}
            onChange={(e) => {
              if (isInputDisabled) return;
              setInput(e.target.value);
              lastTabTimeRef.current = 0;
              lastTabCandidatesRef.current = [];
              pendingDoubleTabRef.current = false;
              setActiveTabCandidates([]);
              setSelectedCandidateIndex(-1);
            }}
            onKeyDown={handleKeyDown}
            readOnly={isInputDisabled}
            className="w-full bg-transparent border-none outline-none font-mono text-xs opacity-0 caret-transparent selection:bg-transparent p-0 m-0 pointer-events-auto"
            placeholder=""
            autoComplete="new-password"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-lpignore="true"
            data-1p-ignore="true"
            autoFocus
          />
        ) : (
          <>
            {/* Mirrored inline Ghost-Text autocomplete layer (strictly CLI-only, hidden in AI mode) */}
            {ghostSuggestion && (
              <div
                aria-hidden="true"
                className="absolute inset-0 pointer-events-none select-none font-mono text-xs leading-relaxed whitespace-pre-wrap break-all overflow-hidden"
              >
                <span className="invisible">{input}</span>
                <span className={theme.isLight ? 'text-slate-400' : 'text-slate-500/75'}>
                  {ghostSuggestion.suffix}
                </span>
                <span
                  className={`ml-1.5 inline-flex items-center px-1 py-0 rounded border text-[9px] font-sans align-middle ${
                    theme.isLight
                      ? 'bg-slate-100 border-slate-300/80 text-slate-500'
                      : 'bg-slate-800/70 border-slate-700/60 text-slate-400'
                  }`}
                >
                  →
                </span>
                {!showGhostList && ghostCandidates.length >= 2 && (
                  <span
                    className={`ml-1 inline-flex items-center px-1 py-0 rounded border text-[9px] font-sans align-middle ${
                      theme.isLight
                        ? 'bg-slate-100 border-slate-300/80 text-slate-400'
                        : 'bg-slate-800/50 border-slate-700/50 text-slate-500'
                    }`}
                    title={t('ghost_list_expand_tip')}
                  >
                    ↓ {ghostCandidates.length}
                  </span>
                )}
              </div>
            )}
            <textarea
              ref={inputRef as React.RefObject<HTMLTextAreaElement>}
              data-terminal-input="true"
              rows={1}
              value={input}
              disabled={isInputDisabled}
              readOnly={isInputDisabled}
              onFocus={() => setIsInputFocused(true)}
              onBlur={() => {
                setIsInputFocused(false);
                setIsImeComposing(false);
                setGhostListIdx(-1);
                setGhostListManualOpen(false);
              }}
              onCompositionStart={() => setIsImeComposing(true)}
              onCompositionEnd={() => setIsImeComposing(false)}
              onPaste={(e) => {
                if (!isAgentActive || isInputDisabled) return;
                const items = e.clipboardData?.items;
                if (!items) return;
                for (let i = 0; i < items.length; i++) {
                  if (items[i].type.startsWith('image/')) {
                    const imgFile = items[i].getAsFile();
                    if (imgFile) {
                      e.preventDefault();
                      addFileAsAttachment(imgFile);
                      return;
                    }
                  }
                }
              }}
              onChange={(e) => {
                if (isInputDisabled) return;
                setInput(e.target.value);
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
              className={`relative z-[1] w-full bg-transparent border-none outline-none font-mono text-xs text-slate-100 p-0 m-0 ${
                input === '' ? 'caret-transparent' : 'caret-cyan-400'
              } selection:bg-cyan-900/60 resize-none max-h-48 overflow-y-auto leading-relaxed whitespace-pre-wrap break-all ${
                isInputDisabled ? 'cursor-not-allowed opacity-50' : ''
              }`}
              placeholder={
                loginPromptStage === 'authenticating' || loginPromptStage === 'need_setup_input'
                  ? ''
                  : loginPromptStage === 'need_user'
                  ? t('input_placeholder_user')
                  : isSubshellPasswordPrompt
                  ? ''
                  : subshellConfirmPrompt
                  ? t('input_placeholder_subshell_confirm')
                  : isInteractivePromptWaiting
                  ? interactivePromptInfo?.type === 'confirm'
                    ? t('input_placeholder_interactive_confirm')
                    : interactivePromptInfo?.type === 'username'
                    ? t('input_placeholder_user')
                    : t('input_placeholder_interactive_input')
                  : isRemoteNotConnected && !isLoginPrompt
                  ? session.connectionStatus === 'connecting'
                    ? t('input_placeholder_connecting')
                    : t('input_placeholder_disconnected')
                  : isAiThinking
                  ? t('input_placeholder_ai_thinking')
                  : isPagerActive
                  ? t('pager_placeholder')
                  : isUnifiedStdinPassthrough
                  ? t('stdin_passthrough_placeholder')
                  : isReplIdle
                  ? replSession?.inContinuation
                    ? t('repl_placeholder_continuation')
                    : isAgentActive
                    ? t('repl_placeholder_agent')
                    : t('repl_placeholder')
                  : isExecuting
                  ? t('input_placeholder_executing')
                  : isAiReviewing
                  ? t('input_placeholder_ai_reviewing')
                  : isAgentActive
                  ? t('input_placeholder_agent')
                  : t('input_placeholder_shell')
              }
              autoFocus={!isInputDisabled}
              spellCheck={false}
            />
            {/* Dedicated hardware-accelerated blinking terminal cursor bar when input is empty and focused */}
            {input === '' && !isInputDisabled && isInputFocused && !isSubshellPasswordPrompt && (loginPromptStage === 'idle' || loginPromptStage === 'need_setup_input' || loginPromptStage === 'need_user') && (
              <span
                className="absolute left-0 top-[2px] w-[2px] h-[15px] bg-cyan-400 terminal-cursor-blink pointer-events-none select-none z-10 shadow-[0_0_4px_rgba(6,182,212,0.8)]"
                aria-hidden="true"
              />
            )}
          </>
        )}
      </div>

      {/* Pre-execution Inline Typo Correction Pill (e.g. `gti → git`, clickable 1-tap fix) */}
      {inlineTypoHint && (
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={(ev) => {
            ev.stopPropagation();
            setInput(inlineTypoHint.correctedInput);
            setTimeout(() => {
              if (inputRef.current) {
                const len = inlineTypoHint.correctedInput.length;
                inputRef.current.selectionStart = len;
                inputRef.current.selectionEnd = len;
                inputRef.current.focus({ preventScroll: true });
              }
            }, 0);
          }}
          title={`${t('typo_hint_tip')} ${inlineTypoHint.suggestedToken}`}
          className="flex-shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-950/50 text-amber-300 hover:bg-amber-900/60 text-[10px] font-mono transition-all cursor-pointer select-none"
        >
          <Zap className="w-2.5 h-2.5 text-amber-400" />
          <span>
            {inlineTypoHint.typoToken} → {inlineTypoHint.suggestedToken}
          </span>
        </button>
      )}

      {/* Unverified POSIX shell prompt (e.g. after telnet login): one-click smart blocks (never auto-typed) */}
      {shellOfferPrompt !== null && !replSession && isExecuting && (
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={(ev) => {
            ev.stopPropagation();
            setShellOfferPrompt(null);
            invoke('unified_pty_inject_hook', { sessionId: session.id }).catch(() => {});
          }}
          title={t('shell_offer_tip')}
          className={`flex-shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-sans transition-colors cursor-pointer select-none ${
            theme.isLight
              ? 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
              : 'bg-indigo-950/60 border-indigo-500/40 text-indigo-300 hover:bg-indigo-900/60'
          }`}
        >
          <Sparkles className="w-3 h-3" />
          <span>{t('shell_offer_enable')}</span>
        </button>
      )}

      {/* Compact running command action controls (Password Mask toggle + Ctrl+D EOF + Native View escape hatch) */}
      {isUnifiedStdinPassthrough && (
        <div className="flex-shrink-0 inline-flex items-center gap-1 select-none">
          <button
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={(ev) => {
              ev.stopPropagation();
              setManualPasswordMask((prev) => !prev);
              setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
            }}
            title={t('stdin_password_toggle_tip')}
            className={`inline-flex items-center justify-center p-1 rounded border text-[10px] transition-colors cursor-pointer ${
              isUnifiedSecretInput
                ? theme.isLight
                  ? 'bg-amber-50 border-amber-300 text-amber-700'
                  : 'bg-amber-950/60 border-amber-500/45 text-amber-300'
                : theme.isLight
                ? 'bg-slate-100 border-slate-300 text-slate-500 hover:text-slate-700'
                : 'bg-slate-900/80 border-slate-700/70 text-slate-400 hover:text-slate-200'
            }`}
          >
            {isUnifiedSecretInput ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
          </button>
          <button
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={(ev) => {
              ev.stopPropagation();
              invoke('unified_pty_write_stdin', { sessionId: session.id, data: '\x04' }).catch(() => {});
              setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
            }}
            title={t('stdin_send_eof_tip')}
            className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-mono transition-colors cursor-pointer ${
              theme.isLight
                ? 'bg-slate-100 border-slate-300 text-slate-600 hover:bg-slate-200'
                : 'bg-slate-900/80 border-slate-700/70 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            ^D
          </button>
          <button
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={(ev) => {
              ev.stopPropagation();
              invoke('unified_pty_enter_native_canvas', { sessionId: session.id }).catch(() => {});
            }}
            title={t('running_switch_native_tip')}
            className={`inline-flex items-center justify-center p-1 rounded border text-[10px] transition-colors cursor-pointer ${
              theme.isLight
                ? 'bg-slate-100 border-slate-300 text-slate-500 hover:text-indigo-700 hover:border-indigo-300'
                : 'bg-slate-900/80 border-slate-700/70 text-slate-400 hover:text-cyan-300 hover:border-cyan-500/45'
            }`}
          >
            <Terminal className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Live Intent Route Preview Pill ([>_ CLI] / [✨ AI]) with 1-click & Alt+Enter override */}
      {isAgentActive &&
        input.trim().length > 0 &&
        (!isExecuting || isReplIdle) &&
        loginPromptStage === 'idle' &&
        !isSubshellPasswordPrompt &&
        !subshellConfirmPrompt &&
        !isInteractivePromptWaiting &&
        !isPagerActive && (() => {
          const willUseAi = liveWillUseAi;
          const label =
            intentRouteOverride === 'force_ai'
              ? t('intent_pill_override_ai')
              : intentRouteOverride === 'force_cli'
              ? t('intent_pill_override_cli')
              : willUseAi
              ? t('intent_pill_ai')
              : t('intent_pill_cli');
          return (
            <button
              type="button"
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={(ev) => {
                ev.stopPropagation();
                setIntentRouteOverride((prev) => {
                  if (prev === 'auto') return willUseAi ? 'force_cli' : 'force_ai';
                  if (prev === 'force_cli') return 'force_ai';
                  return 'auto';
                });
                inputRef.current?.focus({ preventScroll: true });
              }}
              title={t('intent_pill_override_tip')}
              className={`flex-shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-sans font-medium transition-all cursor-pointer select-none ${
                willUseAi
                  ? 'bg-indigo-500/20 border-indigo-400/50 text-cyan-300 hover:bg-indigo-500/30'
                  : 'bg-slate-800/80 border-slate-700/80 text-emerald-300 hover:bg-slate-700/80'
              }`}
            >
              {willUseAi ? <Sparkles className="w-2.5 h-2.5" /> : <Terminal className="w-2.5 h-2.5" />}
              <span>{label}</span>
            </button>
          );
        })()}
      </div>
    </div>
  );

  // Snapshot recent Block Stream history once per primary-buffer NativeCanvas open so scrolling up
  // inside primary-buffer TUIs (e.g. `top`, `claude`) or REPLs reveals genuine prior command output.
  const nativeCanvasHistorySeed = useMemo(() => {
    if (!unifiedAltScreen.active || unifiedAltScreen.mode !== 'native') {
      return undefined;
    }
    const historyLines: string[] = [];
    const recentBlocks = blocks.slice(-40);
    for (const b of recentBlocks) {
      if (!b || !b.data) continue;
      if (b.type === 'user_prompt') {
        if (!b.data.isWelcome && !b.data.isAiIntent) {
          const prefix = b.data.promptPrefix || getFormattedPrompt();
          historyLines.push(colorizePromptToAnsi(prefix, b.data.promptText || ''));
        }
      } else if (b.type === 'command_output') {
        // Skip a non-REPL currently running command's partial output because `UnifiedAltScreenCanvas`
        // receives that exact command's output verbatim via `initialData` (avoiding duplicate banners).
        // Smart REPL headers (`replHeader`) DO stay in `initialHistory` because the backend seeds
        // strictly the active prompt row (`cur_abs`) for Smart REPL canvas entries — preventing
        // duplicate banners, statements, and archived transcripts across Blocks <-> Canvas switches.
        if (b.data.status === 'running' && !b.data.replHeader) continue;
        if (b.data.bannerInfo) {
          historyLines.push(colorizeBannerToAnsi(b.data.bannerInfo));
        } else if (b.data.output && b.data.output.trim()) {
          historyLines.push(colorizeOutputToAnsi(b.data.output, isSwitch));
        }
      }
    }
    const clean = historyLines.filter((l) => !/bash-[0-9.]+[#$]/.test(l) && !/sh-[0-9.]+[#$]/.test(l));
    return clean.length > 0 ? clean.join('\r\n') : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unifiedAltScreen.active, unifiedAltScreen.mode, unifiedAltScreen.openId]);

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
      {/* Terminal main scroll viewport */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onClick={handleContainerClick}
        className={`flex-1 overflow-y-auto px-4 py-3 space-y-1.5 custom-scrollbar cursor-text ${
          activeInteractiveSession || unifiedAltScreen.active ? 'hidden' : ''
        }`}
      >
        {(() => {
          const lastReviewIndex = blocks.map((b) => b?.type).lastIndexOf('ai_review');
          const lastApprovalIndex = blocks.map((b) => b?.type).lastIndexOf('ai_approval');
          const lastPromptIndex = blocks.map((b) => b?.type).lastIndexOf('user_prompt');

          return blocks.map((block, idx) => {
            if (!block || !block.data) return null;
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

              const prefixText = (block.data.promptPrefix || getFormattedPrompt()).trim();
              const displayPrefix = prefixText ? `${prefixText} ` : '';
              const nextBlock = blocks[idx + 1];
              const pairedOutputBlock =
                nextBlock &&
                nextBlock.type === 'command_output' &&
                nextBlock.data &&
                !nextBlock.data.bannerInfo &&
                nextBlock.data.status !== 'running' &&
                typeof nextBlock.data.output === 'string' &&
                nextBlock.data.output.trim().length > 0
                  ? nextBlock
                  : null;
              const isPairedCollapsed = pairedOutputBlock
                ? Boolean(collapsedOutputBlocks[pairedOutputBlock.id])
                : false;

              return (
                <div
                  key={block.id}
                  className={`group/promptline relative pt-0.5 pb-0.5 font-mono text-xs select-text leading-snug whitespace-pre-wrap break-all ${
                    block.data.replStatement ? 'ml-3 pl-3 border-l-2 border-indigo-500/35' : ''
                  }`}
                >
                  {pairedOutputBlock && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        toggleBlockCollapse(pairedOutputBlock.id);
                      }}
                      title={
                        isPairedCollapsed
                          ? t('terminal_expand_output')
                          : t('terminal_collapse_output')
                      }
                      className={`absolute -left-3.5 top-0.5 p-0.5 rounded transition-colors cursor-pointer select-none ${
                        isPairedCollapsed
                          ? 'text-indigo-400 hover:bg-indigo-500/15'
                          : 'text-slate-500/60 opacity-0 group-hover/promptline:opacity-100 hover:text-indigo-400 hover:bg-slate-800/60'
                      }`}
                    >
                      {isPairedCollapsed ? (
                        <ChevronRight className="w-3 h-3" />
                      ) : (
                        <ChevronDown className="w-3 h-3" />
                      )}
                    </button>
                  )}
                  <span className="text-emerald-400 font-semibold">{displayPrefix}</span>
                  <span className="text-slate-100 font-medium">
                    {block.data.isAiIntent
                      ? block.data.promptText
                      : block.data.replStatement
                      ? highlightReplStatement(block.data.promptText || '', block.data.replDialect, `repl-${block.id}`)
                      : highlightShellCommand(block.data.promptText || '')}
                  </span>
                  {block.data.replOrigin && block.data.replOrigin !== 'user' && (
                    <span className="ml-2 inline-flex items-center gap-1 px-1.5 py-0 rounded border border-indigo-500/40 bg-indigo-950/50 text-indigo-300 text-[10px] font-sans align-middle select-none">
                      <Bot className="w-2.5 h-2.5" />
                      {block.data.replOrigin === 'mcp' ? t('repl_origin_mcp') : t('repl_origin_copilot')}
                    </span>
                  )}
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
                    autoApprove={approvalMode === 'full' && isLatestActiveApproval && !unifiedAltScreen.active}
                    approvalMode={isLatestActiveApproval ? approvalMode : 'manual'}
                    targetHostBadge={block.data.targetHostBadge}
                    onApprove={(cmd) => handleApproveBlock(block.id, cmd, block.data.goal)}
                    onFillIn={(cmd) => {
                      setInput(cmd);
                      inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
                    }}
                    onCancel={() => handleCancelBlock(block.id)}
                    onReExecute={(cmd) => runAiCommand(cmd, block.data.goal)}
                  />
                </div>
              );
            }

            // Standard command output stream rendering
            if (block.type === 'command_output') {
              const isLastBlock = idx === blocks.length - 1;
              const shouldDedupTrailingPrompt =
                Boolean(activeInlinePromptForDedup) &&
                (block.data.status === 'running' ||
                  (isLastBlock &&
                    (loginPromptStage === 'need_setup_input' ||
                      loginPromptStage === 'need_user' ||
                      loginPromptStage === 'need_password' ||
                      Boolean(subshellConfirmPrompt) ||
                      isSubshellPasswordPrompt)));
              const displayOutput = shouldDedupTrailingPrompt
                ? stripTrailingDuplicatePromptLine(block.data.output || '', activeInlinePromptForDedup)
                : (block.data.output || '');
              const isReplHeader = Boolean(block.data.replHeader);
              const showRunningBadge =
                block.data.status === 'running' &&
                !isReplHeader &&
                showPendingBar &&
                !isSwitch &&
                !isRemoteSwitch &&
                session.type !== 'telnet' &&
                session.type !== 'serial' &&
                !isPagerActive &&
                !hasPagerTriggered &&
                !isPagerPaused &&
                !isInteractivePromptWaiting &&
                !isSubshellPasswordPrompt &&
                !subshellConfirmPrompt &&
                !isUnifiedSecretInput &&
                !unifiedPasswordHint &&
                !unifiedWaitingForInput;
              const showWaitingInputHint =
                block.data.status === 'running' &&
                !isReplHeader &&
                unifiedWaitingForInput &&
                !isSwitch &&
                !isRemoteSwitch &&
                session.type !== 'telnet' &&
                session.type !== 'serial' &&
                !isUnifiedSecretInput &&
                !unifiedPasswordHint;
              if (
                !block.data.bannerInfo &&
                !isReplHeader &&
                !block.data.tuiSummary &&
                !displayOutput &&
                !showRunningBadge &&
                !showWaitingInputHint &&
                (block.data.status !== 'running' || shouldDedupTrailingPrompt)
              ) {
                return null;
              }
              const replMeta = block.data.replMeta;
              return (
                <div
                  key={block.id}
                  className={`py-0.5 select-text ${
                    block.data.replStatement || block.data.replArchive ? 'ml-3 pl-3 border-l-2 border-indigo-500/35' : ''
                  }`}
                >
                  {isReplHeader && (
                    <div className="mb-0.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-indigo-500/35 bg-indigo-950/40 text-[10px] text-indigo-300 font-sans select-none">
                      <Database className="w-3 h-3" />
                      <span className="font-medium">{replDialectLabel(block.data.replHeader.dialect)}</span>
                      {block.data.replHeader.version && (
                        <span className="text-indigo-400/80">{block.data.replHeader.version}</span>
                      )}
                      <span className="text-slate-500">·</span>
                      <span>
                        {block.data.status === 'running' ? t('repl_session_active') : t('repl_session_ended')}
                      </span>
                    </div>
                  )}
                  {(block.data.replArchive || block.data.rawShellArchive) && (
                    <div className="mb-0.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-slate-700/70 bg-slate-900/60 text-[10px] text-slate-400 font-sans select-none">
                      <Terminal className="w-3 h-3" />
                      <span>{t('repl_canvas_archive_label')}</span>
                    </div>
                  )}
                  {block.data.isAsyncOutput && (
                    <div className="mb-0.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-amber-500/35 bg-amber-950/35 text-[10px] text-amber-300 font-sans select-none">
                      <Terminal className="w-3 h-3" />
                      <span>{t('async_output_label')}</span>
                    </div>
                  )}
                  {block.data.tuiSummary && (
                    <div className="my-0.5 inline-flex flex-col max-w-full rounded-md border border-slate-700/70 bg-slate-900/50 px-2.5 py-1.5 text-[11px] font-sans select-text">
                      <div className="flex items-center gap-2 text-slate-300">
                        <Terminal className="w-3.5 h-3.5 text-cyan-400" />
                        <span className="font-medium">{t('tui_summary_title').replace('{program}', block.data.tuiSummary.program || '')}</span>
                        <span className="text-slate-500">
                          {t('tui_summary_meta')
                            .replace('{duration}', String(Math.max(0, Math.round((block.data.tuiSummary.durationMs || 0) / 1000))))
                            .replace('{code}', String(block.data.tuiSummary.exitCode ?? 0))}
                        </span>
                        {isAgentActive && block.data.tuiSummary.lastFrame && (
                          <button
                            type="button"
                            onClick={() =>
                              handleSubmit(
                                `@ai ${t('tui_summary_ask_ai_prompt').replace('{program}', block.data.tuiSummary.program || '')}\n${block.data.tuiSummary.lastFrame.slice(-3000)}`,
                                true
                              )
                            }
                            className="inline-flex items-center gap-1 px-1.5 py-0 rounded border border-indigo-500/40 bg-indigo-950/50 text-indigo-300 hover:bg-indigo-900/60 cursor-pointer"
                          >
                            <Sparkles className="w-3 h-3" />
                            <span>{t('tui_summary_ask_ai')}</span>
                          </button>
                        )}
                      </div>
                      {block.data.tuiSummary.lastFrame && (
                        <details className="mt-1">
                          <summary className="cursor-pointer text-slate-500 hover:text-slate-300 select-none">
                            {t('tui_summary_last_frame')}
                          </summary>
                          <pre className="mt-1 max-h-64 overflow-auto whitespace-pre font-mono text-[11px] text-slate-300">
                            {block.data.tuiSummary.lastFrame}
                          </pre>
                        </details>
                      )}
                    </div>
                  )}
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
                      {/* Real-time streaming output rendering via Flow Canvas TerminalFlowBlock */}
                      {displayOutput ? (
                        <TerminalFlowBlock
                          command={block.data.command}
                          output={displayOutput}
                          status="running"
                          isSwitch={isSwitch}
                          promptPrefix={block.data.promptPrefix || getFormattedPrompt()}
                        />
                      ) : null}
                      {showRunningBadge ? (
                        <RunningCommandBadge
                          command={block.data.command}
                          hasOutput={!!block.data.output}
                          latestOutput={block.data.output}
                          onCancel={() => handleCancelExecution(block.id)}
                        />
                      ) : showWaitingInputHint ? (
                        <div className="mt-1.5 inline-flex items-center gap-2 px-2.5 py-1 rounded-md border border-cyan-500/30 bg-cyan-950/25 text-[11px] text-cyan-300/90">
                          <span className="inline-block w-1.5 h-1.5 rounded-full bg-cyan-400" />
                          <span>{t('waiting_for_input_inline')}</span>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <TerminalFlowBlock
                        command={block.data.command}
                        output={displayOutput}
                        status={block.data.status}
                        isSwitch={isSwitch}
                        executionTimeMs={block.data.durationMs}
                        promptPrefix={block.data.promptPrefix || getFormattedPrompt()}
                        isCollapsed={Boolean(collapsedOutputBlocks[block.id])}
                        onToggleCollapse={() => toggleBlockCollapse(block.id)}
                      />
                      {replMeta && (
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] font-sans select-none">
                          {typeof replMeta.rows === 'number' && (
                            <span className="px-1.5 py-0 rounded border border-slate-700/70 bg-slate-900/60 text-slate-400">
                              {t('repl_rows_badge').replace('{rows}', String(replMeta.rows))}
                            </span>
                          )}
                          {replMeta.elapsed && (
                            <span className="px-1.5 py-0 rounded border border-slate-700/70 bg-slate-900/60 text-slate-400">
                              {replMeta.elapsed}
                            </span>
                          )}
                          {replMeta.pagerPartial && (
                            <span
                              className="px-1.5 py-0 rounded border border-amber-500/40 bg-amber-950/40 text-amber-300"
                              title={t('repl_pager_partial_tip')}
                            >
                              {t('repl_pager_partial')}
                            </span>
                          )}
                          {replMeta.continuation && (
                            <span className="px-1.5 py-0 rounded border border-amber-500/40 bg-amber-950/40 text-amber-300">
                              {t('repl_statement_incomplete')}
                            </span>
                          )}
                          {replMeta.errorLine && isAgentActive && (
                            <button
                              type="button"
                              disabled={!isReplIdle}
                              onClick={() =>
                                handleSubmit(
                                  `@ai ${t('repl_ai_fix_prompt')}\n${block.data.command || ''}\n${replMeta.errorLine}`,
                                  true
                                )
                              }
                              className="inline-flex items-center gap-1 px-1.5 py-0 rounded border border-indigo-500/40 bg-indigo-950/50 text-indigo-300 hover:bg-indigo-900/60 disabled:opacity-50 cursor-pointer"
                            >
                              <Sparkles className="w-3 h-3" />
                              <span>{t('repl_ai_fix')}</span>
                            </button>
                          )}
                        </div>
                      )}
                      {block.data.quickFix && (() => {
                        const fix: CommandFixSuggestion = block.data.quickFix;
                        const isRisky = fix.riskLevel === 'warning' || fix.riskLevel === 'critical';
                        const applied = Boolean(block.data.quickFixApplied);
                        return (
                          <div
                            className={`mt-1.5 mb-1 inline-flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-lg border text-xs ${
                              fix.riskLevel === 'critical'
                                ? 'bg-rose-950/40 border-rose-500/40'
                                : fix.riskLevel === 'warning'
                                ? 'bg-amber-950/40 border-amber-500/35'
                                : 'bg-emerald-950/35 border-emerald-500/30'
                            }`}
                          >
                            {isRisky ? (
                              <ShieldAlert
                                className={`w-3.5 h-3.5 flex-shrink-0 ${
                                  fix.riskLevel === 'critical' ? 'text-rose-400' : 'text-amber-400'
                                }`}
                              />
                            ) : (
                              <Zap className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" />
                            )}
                            <span className="text-slate-300 font-sans">
                              <span
                                className={`font-medium mr-1.5 ${
                                  fix.riskLevel === 'critical'
                                    ? 'text-rose-300'
                                    : fix.riskLevel === 'warning'
                                    ? 'text-amber-300'
                                    : 'text-emerald-300'
                                }`}
                              >
                                {t('fix_bar_title')}:
                              </span>
                              {formatFixReason(fix)}
                            </span>
                            {isRisky && (
                              <span
                                className={`px-1.5 py-0.2 rounded text-[10px] font-sans font-medium border ${
                                  fix.riskLevel === 'critical'
                                    ? 'bg-rose-500/20 border-rose-400/40 text-rose-200'
                                    : 'bg-amber-500/20 border-amber-400/40 text-amber-200'
                                }`}
                              >
                                {t('fix_high_risk_badge')}
                              </span>
                            )}
                            <code className="px-1.5 py-0.5 rounded bg-slate-950/80 border border-slate-700/70 font-mono text-[11px] text-cyan-300">
                              {fix.correctedCommand}
                            </code>
                            <button
                              type="button"
                              disabled={applied || isExecuting}
                              onClick={() => {
                                setBlocks((prev) =>
                                  prev.map((b) =>
                                    b.id === block.id ? { ...b, data: { ...b.data, quickFixApplied: true } } : b
                                  )
                                );
                                if (isSwitch && fix.correctedCommand.endsWith('?')) {
                                  handleSubmit(fix.correctedCommand, false);
                                } else {
                                  setBlocks((prev) => [
                                    ...prev,
                                    {
                                      id: `fix-run-prompt-${Date.now()}`,
                                      type: 'user_prompt',
                                      timestamp: Date.now(),
                                      data: {
                                        promptText: fix.correctedCommand,
                                        promptPrefix: getFormattedPrompt(),
                                        isAiIntent: false,
                                      },
                                    },
                                  ]);
                                  executeCommand(fix.correctedCommand, '', false);
                                }
                              }}
                              className={`px-2 py-0.5 rounded font-sans font-medium text-[11px] transition-colors flex items-center gap-1 cursor-pointer shadow-xs disabled:opacity-50 disabled:cursor-not-allowed ${
                                fix.riskLevel === 'critical'
                                  ? 'bg-rose-600 hover:bg-rose-500 text-white'
                                  : fix.riskLevel === 'warning'
                                  ? 'bg-amber-600 hover:bg-amber-500 text-white'
                                  : 'bg-emerald-600 hover:bg-emerald-500 text-white'
                              }`}
                            >
                              <Play className="w-3 h-3" />
                              <span>{applied ? t('fix_applied') : t('fix_run_now')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setInput(fix.correctedCommand);
                                setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 10);
                              }}
                              className="px-2 py-0.5 rounded bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-700/80 font-sans text-[11px] transition-colors cursor-pointer"
                            >
                              {t('fix_fill_input')}
                            </button>
                            {aiConfig.enabled && (
                              <button
                                type="button"
                                onClick={() => {
                                  const diagQuery = t('ask_ai_diagnose_command_error').replace('{cmd}', block.data.command);
                                  handleSubmit(diagQuery, true);
                                }}
                                className="px-2 py-0.5 rounded bg-indigo-600/80 hover:bg-indigo-500 text-white font-sans text-[11px] transition-colors flex items-center gap-1 cursor-pointer"
                              >
                                <Sparkles className="w-3 h-3" />
                                <span>{t('fix_ask_ai_fallback')}</span>
                              </button>
                            )}
                            <span className="text-[10px] text-slate-400/90 font-sans ml-0.5 select-none">
                              {t('fix_shortcut_tip')}
                            </span>
                          </div>
                        );
                      })()}
                      {aiConfig.enabled && !block.data.quickFix && block.data.status === 'error' && block.data.exitCode !== 130 && Boolean(block.data.command?.trim()) && Boolean(block.data.output?.trim()) && (
                        <div className="mt-1.5 mb-1 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-indigo-950/40 border border-indigo-500/30 text-xs">
                          <Bot className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0 animate-pulse" />
                          <span className="text-slate-300">
                            {(isCommandNotFoundOutput(block.data.output)
                              ? t('cmd_unrecognized_ask_ai')
                              : t('cmd_error_ask_ai')
                            ).replace('{cmd}', block.data.command)}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const diagQuery = t('ask_ai_diagnose_command_error').replace('{cmd}', block.data.command);
                              handleSubmit(diagQuery, true);
                            }}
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
                    maxAgentSteps={aiConfig.maxAgentSteps || 8}
                    autoApprove={approvalMode === 'full' && !unifiedAltScreen.active}
                    approvalMode={approvalMode}
                    isLatest={isLatestActiveReview}
                    onReExecute={(cmd) => runAiCommand(cmd, block.data.goal)}
                    onApproveNext={(cmd) => {
                      setAgentStep((prev) => prev + 1);
                      runAiCommand(cmd, block.data.goal);
                    }}
                    onFillInNext={(cmd) => {
                      setInput(cmd);
                      inputRef.current?.focus({ preventScroll: true });
    setIsInputFocused(true);
                    }}
                  />
                </div>
              );
            }

            return null;
          });
        })()}

        {/* Display thinking badge, real-time AI tool trace & streaming plan preview */}
        {isAiThinking && (
          <div className="py-1.5 space-y-1.5 select-none">
            <div className="flex items-center gap-2 text-cyan-400 text-xs">
              <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
              <span className="font-mono text-slate-300">
                {livePlanPreview ? t('rec_ai_streaming') : t('ai_thinking_prompt')}
              </span>
            </div>
            {liveAgentToolSteps.length > 0 && (
              <div className="ml-5 max-w-2xl rounded-lg bg-slate-950/80 border border-cyan-800/40 px-2.5 py-1.5 space-y-1">
                {liveAgentToolSteps.map((step) => {
                  const i18nKey = `ai_tool_name_${step.tool_name}` as any;
                  const translated = t(i18nKey);
                  const label =
                    translated && translated !== i18nKey ? translated : step.tool_name;
                  const isRunning = step.status === 'running';
                  const isErr = step.status === 'error';
                  return (
                    <div
                      key={step.step_id}
                      className="flex items-center justify-between gap-2 text-[11px] font-mono"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {isRunning ? (
                          <Loader2 className="w-3 h-3 text-cyan-400 animate-spin flex-shrink-0" />
                        ) : isErr ? (
                          <AlertTriangle className="w-3 h-3 text-amber-400 flex-shrink-0" />
                        ) : (
                          <ShieldCheck className="w-3 h-3 text-emerald-400 flex-shrink-0" />
                        )}
                        <span className="text-slate-200 font-sans font-medium flex-shrink-0">
                          {label}
                        </span>
                        {step.action && (
                          <span className="px-1.5 py-0.2 rounded bg-indigo-500/20 border border-indigo-500/30 text-indigo-300 text-[10px]">
                            {step.action}
                          </span>
                        )}
                        <span className="text-cyan-300/90 truncate">
                          {isRunning ? t('ai_tool_running') : step.summary}
                        </span>
                      </div>
                      {!isRunning && (
                        <span className="text-[10px] text-slate-500 flex-shrink-0">
                          {step.duration_ms}ms
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {livePlanPreview && (livePlanPreview.command || livePlanPreview.explanation) && (
              <div className="ml-5 max-w-3xl rounded-lg bg-[#0b1324]/95 border border-indigo-500/40 px-3 py-2 space-y-1.5 text-xs select-text shadow-md">
                {livePlanPreview.command && (
                  <div className="space-y-0.5">
                    <div className="text-[10px] text-indigo-300/80 font-medium">
                      {t('ai_stream_planned_cmd')}
                    </div>
                    <div className="font-mono text-xs text-emerald-300 bg-[#060a14] border border-slate-800/80 rounded px-2.5 py-1.5 whitespace-pre-wrap break-all">
                      $ {livePlanPreview.command}
                    </div>
                  </div>
                )}
                {livePlanPreview.explanation && (
                  <div className="text-[11px] text-slate-300 leading-relaxed whitespace-pre-wrap">
                    <span className="text-slate-400 mr-1.5">{t('ai_stream_explanation')}:</span>
                    {livePlanPreview.explanation}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Post-execution AI review and diagnostic panel (with incremental SSE streaming preview) */}
        {isAiReviewing && (
          <div className="py-2 px-3 my-1.5 rounded-lg bg-[#10192e] border border-cyan-800/60 shadow-lg text-xs space-y-2">
            <div className="flex items-center justify-between font-mono select-none">
              <div className="flex items-center gap-2 text-cyan-400">
                <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
                <span className="text-cyan-300 font-semibold">
                  {t('ai_reviewing_prompt')}
                </span>
              </div>
              <span className="text-slate-400 text-[11px]">
                {liveReviewPreview ? t('rec_ai_streaming') : t('ai_waiting_prompt')}
              </span>
            </div>
            {liveReviewPreview && (
              <div className="space-y-1.5 pt-1 border-t border-slate-800/80 text-[11px] select-text">
                {liveReviewPreview.summary && (
                  <div className="text-slate-100 leading-relaxed">
                    <span className="text-cyan-400 font-semibold mr-1.5">
                      {t('ai_stream_summary')}:
                    </span>
                    {liveReviewPreview.summary}
                  </div>
                )}
                {liveReviewPreview.analysis.length > 0 && (
                  <ul className="space-y-0.5 pl-4 list-disc text-slate-300 leading-relaxed">
                    {liveReviewPreview.analysis.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                )}
                {liveReviewPreview.recommendation && (
                  <div className="text-emerald-300/95 leading-relaxed">
                    <span className="text-emerald-400 font-semibold mr-1.5">
                      {t('ai_stream_recommendation')}:
                    </span>
                    {liveReviewPreview.recommendation}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Smart `/` Quick Directives & AI Skills floating popover (fixed layer: zero page jump, below input by default, auto-flips above near screen bottom) */}
        {slashMenuItems.length > 0 && slashPopoverPos && (
          <div
            onMouseDown={(e) => e.preventDefault()}
            style={{
              left: `${slashPopoverPos.left}px`,
              top: slashPopoverPos.top !== undefined ? `${slashPopoverPos.top}px` : undefined,
              bottom: slashPopoverPos.bottom !== undefined ? `${slashPopoverPos.bottom}px` : undefined,
              width: `${slashPopoverPos.width}px`,
            }}
            className="fixed z-50 flex flex-col py-1.5 px-2 bg-[#09101d]/98 border border-indigo-500/45 rounded-xl text-xs select-none shadow-2xl backdrop-blur-md"
          >
            <div className="flex items-center justify-between px-1.5 pb-1.5 mb-1 border-b border-slate-800/80">
              <span className="text-indigo-300 font-semibold text-[11px] flex items-center gap-1.5">
                <Zap className="w-3 h-3 text-amber-400" />
                <span>{t('slash_palette_header')}</span>
              </span>
              <span className="text-[10px] text-slate-500 hidden sm:inline">
                {t('slash_palette_hint')}
              </span>
            </div>
            <div className="max-h-48 overflow-y-auto space-y-0.5 custom-scrollbar">
              {slashMenuItems.map((item, idx) => {
                const isSelected = idx === slashMenuIdx;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setSlashMenuIdx(idx)}
                    onClick={() => applySlashPaletteItem(item.slash)}
                    className={`w-full px-2 py-1.5 rounded-lg text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-indigo-600/30 border border-indigo-500/50 text-white'
                        : 'border border-transparent hover:bg-slate-800/70 text-slate-300'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {item.isBuiltinAi ? (
                        <Sparkles className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      ) : (
                        <Zap className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      )}
                      <code className="font-mono text-[11px] font-semibold text-indigo-300 shrink-0">
                        {item.slash}
                      </code>
                      <span className="text-[11px] text-slate-200 truncate">{item.name}</span>
                    </div>
                    <span className="text-[10px] text-slate-400 truncate max-w-[200px] hidden sm:inline">
                      {item.desc}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Multi-source Ghost Autocomplete floating candidate list (Ghost-First minimalist styling, zero page jump) */}
        {showGhostList && ghostPopoverPos && ghostCandidates.length > 0 && (
          <div
            onMouseDown={(e) => e.preventDefault()}
            style={{
              left: `${ghostPopoverPos.left}px`,
              top: ghostPopoverPos.top !== undefined ? `${ghostPopoverPos.top}px` : undefined,
              bottom: ghostPopoverPos.bottom !== undefined ? `${ghostPopoverPos.bottom}px` : undefined,
              width: `${ghostPopoverPos.width}px`,
            }}
            className={`fixed z-50 flex flex-col py-1 px-1.5 rounded-lg text-xs select-none ${
              theme.isLight
                ? 'bg-white/98 border border-slate-200/90 shadow-md'
                : 'bg-[#0a101d]/96 border border-slate-800/80 shadow-lg'
            }`}
          >
            <div
              ref={ghostListContainerRef}
              className="max-h-[192px] overflow-y-auto space-y-0.5 custom-scrollbar"
            >
              {ghostCandidates.map((cand, idx) => {
                const isSelected = idx === ghostListIdx;
                const sourceLabel =
                  cand.source === 'history' || cand.source === 'shared_history'
                    ? t('ghost_list_source_history')
                    : cand.source === 'snippet'
                    ? t('ghost_list_source_snippet')
                    : cand.source === 'pack'
                    ? t('ghost_list_source_pack')
                    : t('ghost_list_source_template');

                const sourceColorClass =
                  cand.source === 'history' || cand.source === 'shared_history'
                    ? theme.isLight
                      ? 'text-slate-400'
                      : 'text-slate-500/80'
                    : cand.source === 'snippet'
                    ? theme.isLight
                      ? 'text-indigo-500/75'
                      : 'text-indigo-400/70'
                    : cand.source === 'pack'
                    ? theme.isLight
                      ? 'text-emerald-600/75'
                      : 'text-emerald-400/70'
                    : theme.isLight
                    ? 'text-sky-600/75'
                    : 'text-cyan-400/65';

                // Split command text into matched / ghost segments using cand.matchRanges
                const segments: React.ReactNode[] = [];
                let cursor = 0;
                for (let r = 0; r < cand.matchRanges.length; r++) {
                  const [start, end] = cand.matchRanges[r];
                  if (start > cursor) {
                    segments.push(
                      <span
                        key={`u-${r}`}
                        className={
                          isSelected
                            ? theme.isLight
                              ? 'text-slate-700'
                              : 'text-slate-200'
                            : theme.isLight
                            ? 'text-slate-400'
                            : 'text-slate-500/90'
                        }
                      >
                        {cand.fullText.slice(cursor, start)}
                      </span>
                    );
                  }
                  segments.push(
                    <span
                      key={`m-${r}`}
                      className={
                        isSelected
                          ? theme.isLight
                            ? 'text-indigo-700 font-semibold'
                            : 'text-cyan-200 font-semibold'
                          : theme.isLight
                          ? 'text-slate-700 font-medium'
                          : 'text-slate-200/90 font-medium'
                      }
                    >
                      {cand.fullText.slice(start, end)}
                    </span>
                  );
                  cursor = end;
                }
                if (cursor < cand.fullText.length) {
                  segments.push(
                    <span
                      key="tail"
                      className={
                        isSelected
                          ? theme.isLight
                            ? 'text-slate-700'
                            : 'text-slate-200'
                          : theme.isLight
                          ? 'text-slate-400'
                          : 'text-slate-500/90'
                      }
                    >
                      {cand.fullText.slice(cursor)}
                    </span>
                  );
                }

                return (
                  <button
                    key={`${cand.source}-${cand.fullText}-${idx}`}
                    data-ghost-idx={idx}
                    type="button"
                    onClick={() => applyGhostCandidate(cand)}
                    className={`w-full px-2 py-1 rounded-md text-left flex items-center justify-between gap-2.5 transition-colors cursor-pointer ${
                      isSelected
                        ? theme.isLight
                          ? 'bg-indigo-50 border border-indigo-200/90'
                          : 'bg-indigo-500/18 border border-indigo-400/35'
                        : theme.isLight
                        ? 'border border-transparent hover:bg-slate-100/85'
                        : 'border border-transparent hover:bg-slate-800/45'
                    }`}
                  >
                    <code className="font-mono text-[11px] leading-snug truncate min-w-0">
                      {segments}
                    </code>
                    <span
                      className={`shrink-0 inline-flex items-center gap-1 text-[10px] font-sans ${sourceColorClass}`}
                    >
                      {cand.source === 'history' || cand.source === 'shared_history' ? (
                        <History className="w-2.5 h-2.5 opacity-80" />
                      ) : cand.source === 'snippet' ? (
                        <Code2 className="w-2.5 h-2.5 opacity-80" />
                      ) : cand.source === 'pack' ? (
                        <Package className="w-2.5 h-2.5 opacity-80" />
                      ) : (
                        <Terminal className="w-2.5 h-2.5 opacity-80" />
                      )}
                      <span>{sourceLabel}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            <div
              className={`mt-1 pt-1 px-1.5 flex items-center justify-between gap-2 border-t text-[10px] font-sans ${
                theme.isLight
                  ? 'border-slate-200/80 text-slate-400'
                  : 'border-slate-800/75 text-slate-500/85'
              }`}
            >
              <span className="truncate">
                {ghostListIdx >= 0 ? t('ghost_list_hint_active') : t('ghost_list_hint_passive')}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="tabular-nums opacity-80">
                  {ghostListIdx >= 0
                    ? `${ghostListIdx + 1}/${ghostCandidates.length}`
                    : ghostCandidates.length}
                </span>
                <button
                  type="button"
                  onClick={toggleGhostListAutoShow}
                  title={
                    ghostListAutoShow
                      ? t('ghost_list_mode_auto_tip')
                      : t('ghost_list_mode_manual_tip')
                  }
                  className={`p-0.5 rounded transition-colors cursor-pointer ${
                    theme.isLight
                      ? 'hover:bg-slate-200/70 text-slate-400 hover:text-slate-600'
                      : 'hover:bg-slate-800/80 text-slate-500 hover:text-slate-300'
                  }`}
                >
                  {ghostListAutoShow ? (
                    <Eye className="w-3 h-3" />
                  ) : (
                    <EyeOff className="w-3 h-3" />
                  )}
                </button>
              </div>
            </div>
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
    setIsInputFocused(true);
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

        {/* Session disconnected banner and manual reconnect action bar - only shown when established session drops */}
        {disconnectReason && session.type !== 'local' && loginPromptStage === 'idle' && (
          <div className="flex items-center justify-between gap-3 py-2 px-3 my-2 rounded-md bg-rose-950/40 border border-rose-600/60 text-xs font-mono select-none shadow-lg">
            <div className="flex items-center gap-2 text-rose-300 min-w-0">
              <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0 animate-pulse" />
              <div className="truncate">
                <span className="font-semibold text-rose-200">{t('session_disconnected_hint')}</span>
                <span className="text-rose-400/90 ml-2 text-[11px]">({disconnectReason})</span>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-shrink-0">
              {onSwitchToNativeMode && (
                <button
                  type="button"
                  onClick={onSwitchToNativeMode}
                  className="flex items-center gap-1.5 px-3 py-1 rounded bg-emerald-600/80 hover:bg-emerald-600 text-white text-xs font-semibold cursor-pointer transition-colors shadow-sm"
                  title={t('switch_to_native_mode')}
                >
                  <Terminal className="w-3.5 h-3.5" />
                  <span>{t('switch_to_native_mode')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleManualReconnect}
                disabled={isReconnecting}
                className="flex items-center gap-1.5 px-3 py-1 rounded bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer transition-colors shadow-sm"
                title={t('reconnect_btn_tip')}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isReconnecting ? 'animate-spin' : ''}`} />
                <span>{isReconnecting ? t('reconnecting') : t('manual_reconnect')}</span>
              </button>
            </div>
          </div>
        )}

        {/* Pending Multimodal Attachment Chips (Logs / Configs / Screenshots) */}
        {pendingAttachments.length > 0 && (
          <div className="flex items-center flex-wrap gap-1.5 py-1.5 px-2 my-1 rounded-lg bg-[#0d1424] border border-indigo-500/40 text-xs select-none">
            {pendingAttachments.map((att) => (
              <AttachmentChip
                key={att.id}
                attachment={att}
                compact
                showSize
                onRemove={() =>
                  setPendingAttachments((prev) => prev.filter((item) => item.id !== att.id))
                }
              />
            ))}
            <button
              type="button"
              onClick={() => setPendingAttachments([])}
              className="text-[10px] text-slate-400 hover:text-rose-300 px-1.5 cursor-pointer"
            >
              {t('ai_clear_attachments')}
            </button>
          </div>
        )}

        {/* Unified Native command line input */}
        {renderCommandLineInput()}
      </div>

      {/* Same-PTY Alt-Screen TUI / Native Interactive Canvas (`CSI ?1049h` or `telnet`/`mysql`/`redis-cli`/manual toggle) */}
      {unifiedAltScreen.active && !activeInteractiveSession && (
        <div className="relative flex-1 min-h-0 flex flex-col">
        <UnifiedAltScreenCanvas
          key={`${session.id}-${unifiedAltScreen.openId || 0}`}
          sessionId={session.id}
          mode={unifiedAltScreen.mode}
          initialData={unifiedAltScreen.initialData}
          initialHistory={unifiedAltScreen.mode === 'native' ? nativeCanvasHistorySeed : undefined}
          isActive={isActive}
          onMeasuredSize={handleCanvasSizeMeasured}
          onFinalSnapshot={(text) => {
            lastCanvasFrameRef.current = text;
          }}
          onSwitchToBlocks={
            replSession && unifiedAltScreen.mode === 'native'
              ? () => switchReplView('blocks')
              : undefined
          }
          onEnableBlockStream={
            unifiedAltScreen.mode === 'native' && unifiedAltScreen.allowHookInject
              ? handleEnableBlockStreamFromCanvas
              : undefined
          }
          enablingBlocks={isEnablingBlocks}
          onForceFold={
            (replSession && unifiedAltScreen.mode === 'native') ||
            (unifiedAltScreen.mode === 'native' &&
              unifiedAltScreen.allowHookInject &&
              unifiedOsName === 'Interactive Login SSH')
              ? undefined
              : () => {
                  invoke('unified_pty_leave_native_canvas', { sessionId: session.id }).catch(() => {});
                  setUnifiedAltScreen((prev) => ({ active: false, openId: prev.openId || 0 }));
                  setTimeout(() => {
                    inputRef.current?.focus({ preventScroll: true });
                    setIsInputFocused(true);
                  }, 30);
                }
          }
        />
        <CanvasAiDock
          session={session}
          aiConfig={aiConfig}
          isAgentActive={isAgentActive}
          approvalMode={approvalMode}
          pendingApprovals={blocks.filter(
            (b) => b && b.type === 'ai_approval' && b.data && b.data.status === 'pending'
          )}
          environment={getEnvironmentDescription()}
          notice={canvasNotice}
          onDismissNotice={() => setCanvasNotice(null)}
          onApprove={(blockId, cmd, goal) => handleApproveBlock(blockId, cmd, goal)}
          onReject={(blockId) => handleCancelBlock(blockId)}
        />
        </div>
      )}

      {/* Full-screen interactive PTY viewport */}
      {activeInteractiveSession && (
        <div
          className="flex-1 min-h-0 relative w-full h-full"
          style={{
            backgroundColor: theme.terminal.background || '#0c1220',
          }}
        >
          <InteractiveTerminal
            id={activeInteractiveSession.id}
            remoteSession={activeInteractiveSession.remoteSession}
            command={activeInteractiveSession.command}
            cwd={activeInteractiveSession.cwd}
            isActive={isActive}
            isAgentActive={isAgentActive}
            aiConfig={aiConfig}
            parentSessionId={session.id}
            parentSessionName={session.name || session.host || session.id}
            environmentLabel={getEnvironmentDescription()}
            initialHistory={activeInteractiveSession.initialHistory}
            onPromptChange={(prompt) => setInteractivePromptLabel(prompt)}
            onRegisterBufferReader={(fn) => {
              bufferReaderRef.current = fn;
            }}
            onExit={handleInteractiveExit}
          />
        </div>
      )}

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
          hasCollapsibleOutputs={foldableOutputBlockIds.length > 0}
          allOutputsCollapsed={allOutputsCollapsed}
          hasCollapsedOutputs={hasCollapsedOutputs}
          onCollapseAllOutputs={handleCollapseAllOutputs}
          onExpandAllOutputs={handleExpandAllOutputs}
          onCopy={() => {
            const sel = window.getSelection()?.toString() || '';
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

      {/* Remote Linux / local system metrics status bar (MobaXterm style) - disabled for network switches (telnet/serial/switch SSH) and only active when authenticated & connected */}
      {!isSwitch && session.connectionStatus === 'connected' && loginPromptStage === 'idle' && !disconnectReason && (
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

      {/* Floating Custom Skills Quick Picker Popover */}
      {skillsPopoverOpen && isAgentActive && (
        <div
          ref={skillsPopoverRef}
          className="absolute bottom-8 right-6 z-50 w-72 rounded-xl bg-[#0d1424]/98 border border-slate-700/90 shadow-2xl p-2 space-y-1 text-xs backdrop-blur-md select-none"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="px-2 py-1 flex items-center justify-between border-b border-slate-800">
            <span className="font-semibold text-indigo-300 flex items-center gap-1.5">
              <Zap className="w-3.5 h-3.5 text-amber-400" />
              <span>{t('ai_skills_tab')}</span>
            </span>
            <button
              type="button"
              onClick={() => setSkillsPopoverOpen(false)}
              className="text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="max-h-52 overflow-y-auto space-y-1 py-0.5">
            {savedSkills
              .filter((s) => s.enabled)
              .map((skill) => {
                const loc = getLocalizedSkillText(skill, lang);
                return (
                <button
                  key={skill.id}
                  type="button"
                  onClick={() => {
                    setInput((prev) =>
                      prev.trim()
                        ? `${skill.slashCommand} ${prev.replace(/^\/[a-zA-Z0-9_-]+\s*/, '')}`
                        : `${skill.slashCommand} `
                    );
                    setSkillsPopoverOpen(false);
                    setTimeout(() => {
                      inputRef.current?.focus({ preventScroll: true });
                      setIsInputFocused(true);
                    }, 20);
                  }}
                  title={loc.description}
                  className="w-full px-2.5 py-1.5 rounded-lg hover:bg-slate-800/90 text-left flex flex-col gap-0.5 transition-colors cursor-pointer"
                >
                  <div className="flex items-center justify-between">
                    <code className="text-[11px] font-mono text-indigo-300 font-semibold">{skill.slashCommand}</code>
                    <span className="text-[10px] text-slate-500 uppercase">{skill.scope}</span>
                  </div>
                  <span className="text-[11px] text-slate-300 truncate">{loc.name}</span>
                </button>
                );
              })}
          </div>
        </div>
      )}

      {/* Slim bottom status bar (28px) */}
      <div
        className="h-7 border-t px-3 flex items-center justify-between text-xs select-none flex-shrink-0 whitespace-nowrap overflow-x-auto overflow-y-hidden custom-scrollbar"
        style={{
          backgroundColor: theme.ui.topbarBg,
          borderColor: theme.ui.borderColor,
          color: theme.ui.textColor,
        }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={handleClearHistory}
            className="flex items-center gap-1 text-slate-500 hover:text-slate-300 transition-colors cursor-pointer text-[11px] whitespace-nowrap flex-shrink-0"
            title={t('clear_screen_tip')}
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>{t('clear_screen')}</span>
          </button>
          {unifiedNestingDepth > 0 && unifiedSessionChain && (
            <span
              className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded border font-mono text-[10px] truncate max-w-[320px] select-none ${
                theme.isLight
                  ? 'bg-cyan-50 border-cyan-200 text-cyan-700'
                  : 'bg-cyan-950/60 border-cyan-500/35 text-cyan-300'
              }`}
              title={`${t('approval_target_host_tip')}: ${unifiedSessionChain}`}
            >
              <Terminal className="w-2.5 h-2.5 flex-shrink-0" />
              <span className="truncate">{unifiedSessionChain}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 whitespace-nowrap flex-shrink-0">
          {/* Approval mode switcher pills */}
          {isAgentActive && (
            <div
              className={`flex items-center rounded border p-0.5 text-[11px] whitespace-nowrap flex-shrink-0 leading-none ${
                theme.isLight ? 'bg-slate-100 border-indigo-200' : 'bg-slate-900/90 border-indigo-500/30'
              }`}
            >
              <span
                className={`inline-flex items-center gap-1 pl-1.5 pr-0.5 text-[10px] font-semibold whitespace-nowrap flex-shrink-0 ${
                  theme.isLight ? 'text-indigo-700' : 'text-indigo-300'
                }`}
              >
                <ShieldCheck className={`w-2.5 h-2.5 ${theme.isLight ? 'text-indigo-600' : 'text-indigo-400'}`} />
                <span>{t('approval_label')}:</span>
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
            <>
              <input
                ref={attachFileInputRef}
                type="file"
                multiple
                accept=".log,.txt,.conf,.cfg,.yaml,.yml,.json,.toml,.ini,.sh,.ps1,.py,.md,.csv,.xml,image/*"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  files.forEach((f) => addFileAsAttachment(f));
                  e.target.value = '';
                }}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => attachFileInputRef.current?.click()}
                className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                  pendingAttachments.length > 0
                    ? 'bg-indigo-600 text-white border-indigo-500 font-semibold'
                    : 'bg-slate-900 border-slate-800 text-slate-300 hover:text-white hover:border-indigo-500/50'
                }`}
                title={t('ai_attach_tip')}
              >
                <Paperclip className="w-2.5 h-2.5 text-indigo-400" />
                {!isSplitMode ? (
                  <span>
                    {t('ai_attach_btn')}
                    {pendingAttachments.length > 0 ? ` (${pendingAttachments.length})` : ''}
                  </span>
                ) : pendingAttachments.length > 0 ? (
                  <span>{pendingAttachments.length}</span>
                ) : null}
              </button>

              <button
                type="button"
                onClick={() => {
                  const cur = getKbConfig();
                  const next = !kbEnabled;
                  setKbEnabledState(next);
                  saveKbConfig({ ...cur, enabled: next });
                }}
                className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                  kbEnabled
                    ? theme.isLight
                      ? 'bg-emerald-100 border-emerald-300 text-emerald-900 font-semibold'
                      : 'bg-emerald-950/60 border-emerald-700/60 text-emerald-300'
                    : theme.isLight
                    ? 'bg-slate-100 border-slate-300 text-slate-600'
                    : 'bg-slate-900 border-slate-800 text-slate-500'
                }`}
                title={`KB · ${t('kb_enable_desc')}`}
              >
                <BookOpen className="w-2.5 h-2.5" />
                {!isSplitMode && <span>KB</span>}
              </button>

              <button
                type="button"
                onClick={() => {
                  const next = !agentToolsEnabled;
                  setAgentToolsEnabledState(next);
                  setAiToolsEnabled(next);
                }}
                className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                  agentToolsEnabled
                    ? 'bg-emerald-950/60 border-emerald-700/60 text-emerald-300'
                    : 'bg-slate-900 border-slate-800 text-slate-500'
                }`}
                title={`${t('ai_tools_label')}: ${agentToolsEnabled ? t('status_on') : t('status_off')} · ${t('ai_tools_tip')}`}
              >
                <Wrench className="w-2.5 h-2.5" />
                {!isSplitMode && (
                  <span>
                    {t('ai_tools_label')}: {agentToolsEnabled ? t('status_on') : t('status_off')}
                  </span>
                )}
              </button>

              <div className="relative">
                <button
                  ref={skillsBtnRef}
                  type="button"
                  onClick={() => setSkillsPopoverOpen((prev) => !prev)}
                  className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                    skillsPopoverOpen
                      ? 'bg-indigo-600 text-white border-indigo-500'
                      : 'bg-slate-900 border-slate-800 text-indigo-300 hover:border-indigo-500/50'
                  }`}
                  title={`${t('ai_skills_btn')} · ${t('ai_skills_tip')}`}
                >
                  <Zap className="w-2.5 h-2.5 text-amber-400" />
                  {!isSplitMode && <span>{t('ai_skills_btn')}</span>}
                </button>
              </div>
            </>
          )}

          {isAgentActive && (
            <button
              type="button"
              onClick={() => setAutoReview(!autoReview)}
              className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                autoReview
                  ? theme.isLight
                    ? 'bg-cyan-100 border-cyan-300 text-cyan-900 font-semibold'
                    : 'bg-cyan-950/60 border-cyan-700/60 text-cyan-300'
                  : theme.isLight
                  ? 'bg-slate-100 border-slate-300 text-slate-600'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }`}
              title={`${t('review_label')}: ${autoReview ? t('status_on') : t('status_off')} · ${t('auto_review_toggle_tip')}`}
            >
              {isSplitMode && <Sparkles className="w-2.5 h-2.5" />}
              {!isSplitMode && (
                <span>
                  {t('review_label')}: {autoReview ? t('status_on') : t('status_off')}
                </span>
              )}
            </button>
          )}

          {isAgentActive && (
            <span
              className={`w-px h-3 mx-0.5 flex-shrink-0 ${
                theme.isLight ? 'bg-slate-300' : 'bg-slate-800'
              }`}
            />
          )}

          {(() => {
            const base = (aiConfig.baseUrl || '').trim();
            const isLocalKeyless =
              /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1)(?::\d+)?/i.test(base) ||
              /11434/.test(base);
            const isAiConfigured = Boolean(
              aiConfig.enabled &&
                base.length > 0 &&
                (aiConfig.model || '').trim().length > 0 &&
                ((aiConfig.apiKey || '').trim().length > 0 || isLocalKeyless)
            );
            const dotClass = !aiConfig.enabled
              ? 'bg-slate-500'
              : isAiConfigured
              ? 'bg-emerald-500'
              : 'bg-amber-400';
            const label = !aiConfig.enabled
              ? t('ai_status_disabled')
              : isAiConfigured
              ? t('ai_status_ready')
              : t('ai_status_unconfigured');
            return (
              <button
                type="button"
                onClick={onOpenSettings}
                className={`flex items-center gap-1 transition-colors cursor-pointer text-[10px] whitespace-nowrap flex-shrink-0 ml-0.5 ${
                  aiConfig.enabled && !isAiConfigured
                    ? 'text-amber-300/90 hover:text-amber-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title={t('ai_settings_status_tip')}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${dotClass}`} />
                <span>{label}</span>
              </button>
            );
          })()}
        </div>
      </div>
    </div>
  );
};
