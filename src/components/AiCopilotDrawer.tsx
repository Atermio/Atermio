import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { buildSshProxyPayload } from '../utils/sshProxy';
import { useTauriEvent } from '../hooks/useTauriEvent';
import {
  Bot,
  AtSign,
  ExternalLink,
  Server,
  X,
  Send,
  Square,
  Paperclip,
  Wrench,
  BookOpen,
  Trash2,
  FileDown,
  Play,
  CornerDownLeft,
  FileDiff,
  Copy,
  Check,
  Sparkles,
  Loader2,
  Layers,
  Terminal,
  FileText,
  Zap,
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  Clock,
  XCircle,
  ChevronDown,
  ChevronUp,
  Cpu,
  ListCollapse,
  RefreshCw,
  Settings,
} from 'lucide-react';
import {
  Session,
  SavedSession,
  AiConfig,
  AiAttachment,
  AiSkill,
  ApprovalMode,
  RiskLevel,
  CopilotToolStep,
  CopilotCommandStep,
  CopilotBatchTargetResult,
  CopilotChatMessage,
  AiChatResponse,
  ProposedFileEdit,
} from '../types';
import {
  buildCopilotTargetCatalog,
  copilotTargetToSession,
  extractAtMentionQuery,
  filterCopilotTargets,
  formatCopilotTargetLabel,
  type CopilotTargetSession,
} from '../utils/copilotTargets';
import { useI18n, type I18nKey } from '../utils/i18n';
import {
  buildCompactCopilotDigestText,
  compactCopilotApiHistory,
  resolveTerminalContextBudget,
  truncateTerminalContextTail,
} from '../utils/aiContextBudget';
import { exportTextFileWithDialog } from '../utils/exportTextFile';
import {
  COPILOT_ASK_EVENT,
  registerCopilotAskReceiver,
  type CopilotAskPayload,
} from '../utils/copilotBridge';
import {
  getSavedAiSkills,
  isAiToolsEnabled,
  setAiToolsEnabled,
  resolveSlashSkillFromInput,
  getLocalizedSkillText,
} from '../utils/aiSkills';
import {
  getKbConfig,
  saveKbConfig,
  getSavedMcpServers,
  getApprovalMode,
  setGlobalApprovalMode,
  isAutoApprovedUnderRule,
  extractRunnableCommandText,
} from '../utils/aiEcosystem';
import { PrivacyMasker, isPrivacyMaskingEnabled } from '../utils/privacyMasker';
import { isAutoLogAiEnabled, appendSessionLog } from '../utils/logging';
import { MarkdownRenderer } from './MarkdownRenderer';
import { highlightCode, highlightShellCommand } from '../utils/codeHighlighter';
import { AttachmentChip, ImageLightboxModal } from './AttachmentChip';
import { renderTerminalColorizedOutput } from '../utils/terminalColorizer';
import { subscribeNativeDropZone } from '../utils/dragDropZones';
import {
  AI_ATTACHMENT_FILE_ACCEPT,
  extractClipboardFiles,
  loadBrowserFilesAsAiAttachments,
  loadLocalPathsAsAiAttachments,
  type AttachmentLoadSummary,
} from '../utils/aiAttachmentLoader';
import {
  AI_PROVIDER_PRESETS,
  AiProviderProfile,
  getSavedProviderProfiles,
  upsertProviderProfile,
  resolveProviderId,
  isLocalKeylessUrl,
  isProviderProfileConfigured,
  AI_PROVIDER_PROFILES_UPDATED_EVENT,
} from '../utils/aiProviders';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';

export interface PaneContextSnapshot {
  sessionId: string;
  sessionName: string;
  sessionType: string;
  host?: string;
  recentText: string;
}

export interface AiCopilotDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  activeSession?: Session | null;
  openSessions?: Session[];
  savedSessions?: SavedSession[];
  visiblePaneSnapshots: PaneContextSnapshot[];
  /** Reads latest cached terminal text lazily from ref without triggering root App re-renders. */
  getPaneRecentText?: (sessionId: string) => string;
  aiConfig: AiConfig;
  onExecuteInTerminal: (command: string, targetSessionId?: string) => void;
  onInsertInTerminal: (command: string, targetSessionId?: string) => void;
  onOpenTargetSession?: (target: { id: string; savedId?: string }) => void;
  onOpenFileDiff: (edit: { path?: string; content: string; description?: string }) => void;
  onOpenSettingsTab?: (tab: string) => void;
  onUpdateAiConfig?: (next: AiConfig) => void;
}

interface CmdExecTracker {
  executionReqId: string;
  handledBy: 'stream' | 'native';
  blockId?: string;
  command: string;
  phase:
    | 'waiting_approval'
    | 'auto_approved_safe'
    | 'auto_approved_full'
    | 'manual_approved'
    | 'executing'
    | 'completed'
    | 'error'
    | 'rejected';
  approvalRuleUsed?: 'manual' | 'safe' | 'full';
  exitCode?: number;
  durationMs?: number;
  outputPreview?: string;
  expandedOutput?: boolean;
}

function buildRemoteSessionPayload(session?: Session | null) {
  if (!session) return null;
  return {
    id: session.id,
    name: session.name,
    session_type: session.type,
    host: session.host || null,
    port: session.port || null,
    user: session.user || null,
    password: session.password || null,
    key_path: session.keyPath || null,
    jump_host: session.jumpHost || null,
    proxy_command: session.proxyCommand || null,
    ...buildSshProxyPayload(session),
    ssh_algorithms: session.sshAlgorithms || null,
    encoding: session.encoding || null,
    serial_port: session.serialPort || null,
    baud_rate: session.baudRate || null,
    data_bits: session.dataBits || null,
    stop_bits: session.stopBits || null,
    parity: session.parity || null,
    flow_control: session.flowControl || null,
    x11_forwarding: Boolean(session.x11Forwarding),
  };
}

function resolveSessionEnvironmentLabel(session?: Session | null): string {
  if (!session) return 'Local Host Shell';
  switch (session.type) {
    case 'ssh':
      return `Linux Bash via SSH (${session.host || 'remote'})`;
    case 'telnet':
      return `Network Switch / Router CLI via Telnet (${session.host || 'device'})`;
    case 'serial':
      return `Hardware Serial Console (${session.serialPort || 'UART'} @ ${session.baudRate || 9600})`;
    case 'vnc':
      return `VNC Remote Desktop (${session.host || 'desktop'}:${session.port || 5900})`;
    case 'rdp':
      return `Windows / Linux RDP Remote Desktop (${session.host || 'desktop'}:${session.port || 3389})`;
    case 'spice':
      return `QEMU / KVM / Proxmox SPICE Console (${session.host || 'vm'}:${session.port || 5900})`;
    case 'x11':
      return `X11 Graphical Display Server (:0 / TCP 6000)`;
    default:
      return navigator.userAgent.includes('Win') ? 'Windows PowerShell' : 'Linux / macOS Shell';
  }
}

interface CopilotCodeCardProps {
  cardKey: string;
  codeBody: string;
  langTag: string;
  isAssistant: boolean;
  isRunnableSession: boolean;
  approvalMode: ApprovalMode;
  tracker?: CmdExecTracker;
  onStartRunWithApproval: (cardKey: string, codeBody: string, risk: RiskLevel, reason?: string) => void;
  onApprovePendingCmd: (cardKey: string) => void;
  onRejectPendingCmd: (cardKey: string) => void;
  onToggleOutput: (cardKey: string) => void;
  onInsertInTerminal: (cmd: string) => void;
  onOpenFileDiff: (edit: { content: string }) => void;
}

const CopilotCodeBlockCard: React.FC<CopilotCodeCardProps> = ({
  cardKey,
  codeBody,
  langTag,
  isAssistant,
  isRunnableSession,
  tracker,
  onStartRunWithApproval,
  onApprovePendingCmd,
  onRejectPendingCmd,
  onToggleOutput,
  onInsertInTerminal,
  onOpenFileDiff,
}) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [riskInfo, setRiskInfo] = useState<{ level: RiskLevel; reason?: string }>({
    level: 'safe',
  });

  const nonShellLangs = ['json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'ini', 'conf', 'markdown', 'md'];
  const isConfigOrDataBlock = nonShellLangs.includes(langTag.toLowerCase());
  const canExecuteAsCommand = isAssistant && isRunnableSession && !isConfigOrDataBlock;

  useEffect(() => {
    if (!canExecuteAsCommand) return;
    let cancelled = false;
    const runnable = extractRunnableCommandText(codeBody);
    invoke<[RiskLevel, string | null]>('assess_command_risk', {
      command: runnable,
      dialect: langTag || null,
    })
      .then((res) => {
        if (!cancelled && Array.isArray(res)) {
          setRiskInfo({ level: res[0] || 'safe', reason: res[1] || undefined });
        }
      })
      .catch(ignoreNonFatal('AiCopilotDrawer'));
    return () => {
      cancelled = true;
    };
  }, [codeBody, canExecuteAsCommand, langTag]);

  const handleCopy = () => {
    navigator.clipboard.writeText(codeBody);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="my-2.5 rounded-xl border border-slate-800/90 bg-[#070b14] overflow-hidden shadow-sm">
      {/* Code Header & Action Toolbar */}
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-slate-900/85 border-b border-slate-800/80 text-[11px] text-slate-400 flex-wrap">
        <div className="flex items-center gap-1.5">
          <span className="font-mono uppercase text-slate-300 font-semibold">
            {langTag || 'shell'}
          </span>
          {canExecuteAsCommand && (
            <span
              title={riskInfo.reason || ''}
              className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] border ${
                riskInfo.level === 'critical'
                  ? 'bg-rose-950/80 border-rose-600/50 text-rose-300'
                  : riskInfo.level === 'warning'
                  ? 'bg-amber-950/80 border-amber-600/50 text-amber-300'
                  : 'bg-emerald-950/60 border-emerald-700/40 text-emerald-300'
              }`}
            >
              {riskInfo.level === 'critical' ? (
                <ShieldAlert className="w-2.5 h-2.5" />
              ) : riskInfo.level === 'warning' ? (
                <AlertTriangle className="w-2.5 h-2.5" />
              ) : (
                <ShieldCheck className="w-2.5 h-2.5" />
              )}
              <span>
                {riskInfo.level === 'critical'
                  ? t('copilot_risk_critical_badge')
                  : riskInfo.level === 'warning'
                  ? t('copilot_risk_warning_badge')
                  : t('copilot_risk_safe_badge')}
              </span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {canExecuteAsCommand && (
            <>
              <button
                type="button"
                disabled={tracker?.phase === 'executing' || tracker?.phase === 'waiting_approval'}
                onClick={() =>
                  onStartRunWithApproval(cardKey, codeBody, riskInfo.level, riskInfo.reason)
                }
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-500/25 hover:bg-indigo-500/40 disabled:opacity-45 border border-indigo-500/35 text-indigo-200 font-medium transition-colors cursor-pointer"
                title={t('copilot_run_cmd')}
              >
                <Play className="w-3 h-3" />
                <span>{t('copilot_run_cmd')}</span>
              </button>
              <button
                type="button"
                onClick={() => onInsertInTerminal(extractRunnableCommandText(codeBody))}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors cursor-pointer"
                title={t('copilot_insert_cmd')}
              >
                <CornerDownLeft className="w-3 h-3" />
                <span>{t('copilot_insert_cmd')}</span>
              </button>
            </>
          )}
          {isAssistant && (
            <button
              type="button"
              onClick={() => onOpenFileDiff({ content: codeBody })}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/30 text-sky-300 transition-colors cursor-pointer"
              title={t('copilot_diff_apply_btn')}
            >
              <FileDiff className="w-3 h-3" />
              <span>Diff</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
            title={t('copy')}
          >
            {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          </button>
        </div>
      </div>

      {/* Code Body */}
      <pre className="p-3 text-xs font-mono text-slate-200 overflow-x-auto whitespace-pre leading-relaxed">
        {highlightCode(codeBody, langTag || 'shell')}
      </pre>

      {/* Risk Warning Note */}
      {canExecuteAsCommand && riskInfo.reason && (
        <div className="px-3 py-1.5 bg-amber-950/25 border-t border-amber-800/35 text-[11px] text-amber-300 flex items-center gap-1.5">
          <AlertTriangle className="w-3 h-3 shrink-0 text-amber-400" />
          <span>
            {t('risk_tip_label')}
            {riskInfo.reason}
          </span>
        </div>
      )}

      {/* Live Approval & Execution Process Stepper */}
      {tracker && (
        <div className="px-3 py-2 border-t border-slate-800/90 bg-[#0b1222] space-y-1.5 text-[11px]">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            {/* Phase Status Indicator */}
            <div className="flex items-center gap-1.5 min-w-0">
              {tracker.phase === 'waiting_approval' && (
                <>
                  <Clock className="w-3.5 h-3.5 text-amber-400 animate-pulse shrink-0" />
                  <span className="text-amber-300 font-medium">
                    {t('copilot_cmd_waiting_approval')}
                  </span>
                </>
              )}
              {tracker.phase === 'auto_approved_safe' && (
                <>
                  <ShieldCheck className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span className="text-sky-300 font-medium">
                    {t('copilot_cmd_auto_approved_safe')}
                  </span>
                </>
              )}
              {tracker.phase === 'auto_approved_full' && (
                <>
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="text-emerald-300 font-medium">
                    {t('copilot_cmd_auto_approved_full')}
                  </span>
                </>
              )}
              {tracker.phase === 'executing' && (
                <>
                  <Loader2 className="w-3.5 h-3.5 text-indigo-400 animate-spin shrink-0" />
                  <span className="text-indigo-300 font-medium">
                    {tracker.approvalRuleUsed === 'safe'
                      ? `${t('copilot_cmd_auto_approved_safe')} → ${t('copilot_cmd_executing')}`
                      : tracker.approvalRuleUsed === 'full'
                      ? `${t('copilot_cmd_auto_approved_full')} → ${t('copilot_cmd_executing')}`
                      : `${t('copilot_cmd_manual_approved')} → ${t('copilot_cmd_executing')}`}
                  </span>
                </>
              )}
              {tracker.phase === 'completed' && (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="text-emerald-300 font-medium">
                    {t('copilot_cmd_completed')}
                    {tracker.durationMs !== undefined ? ` (${tracker.durationMs}ms)` : ''}
                  </span>
                </>
              )}
              {tracker.phase === 'error' && (
                <>
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                  <span className="text-rose-300 font-medium">
                    {t('copilot_cmd_error')}
                    {tracker.exitCode !== undefined ? ` (Exit ${tracker.exitCode})` : ''}
                  </span>
                </>
              )}
              {tracker.phase === 'rejected' && (
                <>
                  <XCircle className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="text-slate-400">{t('copilot_cmd_rejected')}</span>
                </>
              )}
            </div>

            {/* Inline Approve / Reject Controls or Output Toggle */}
            <div className="flex items-center gap-1.5 shrink-0">
              {tracker.phase === 'waiting_approval' && (
                <>
                  <button
                    type="button"
                    onClick={() => onApprovePendingCmd(cardKey)}
                    className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold transition-colors cursor-pointer"
                  >
                    <Check className="w-3 h-3" />
                    <span>{t('copilot_approve_btn')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onRejectPendingCmd(cardKey)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-rose-950/60 border border-slate-700 text-slate-300 hover:text-rose-300 transition-colors cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                    <span>{t('copilot_reject_btn')}</span>
                  </button>
                </>
              )}

              {tracker.outputPreview &&
                (tracker.phase === 'completed' || tracker.phase === 'error') && (
                  <button
                    type="button"
                    onClick={() => onToggleOutput(cardKey)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-slate-300 cursor-pointer"
                  >
                    {tracker.expandedOutput ? (
                      <>
                        <ChevronUp className="w-3 h-3" />
                        <span>{t('copilot_hide_output')}</span>
                      </>
                    ) : (
                      <>
                        <ChevronDown className="w-3 h-3" />
                        <span>{t('copilot_view_output')}</span>
                      </>
                    )}
                  </button>
                )}
            </div>
          </div>

          {tracker.expandedOutput && tracker.outputPreview && (
            <div className="p-2 rounded bg-[#060911] border border-slate-800/80 text-[11px] font-mono max-h-40 overflow-auto">
              {renderTerminalColorizedOutput(tracker.outputPreview, false, undefined, codeBody)}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export const AiCopilotDrawer: React.FC<AiCopilotDrawerProps> = ({
  isOpen,
  onClose,
  activeSession,
  openSessions,
  savedSessions,
  visiblePaneSnapshots,
  getPaneRecentText,
  aiConfig,
  onExecuteInTerminal,
  onInsertInTerminal,
  onOpenTargetSession,
  onOpenFileDiff,
  onOpenSettingsTab,
  onUpdateAiConfig,
}) => {
  const { t, lang } = useI18n();
  const [messages, setMessages] = useState<CopilotChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [cursorPos, setCursorPos] = useState(0);
  const [attachments, setAttachments] = useState<AiAttachment[]>([]);
  const [isThinking, setIsThinking] = useState(false);
  const [liveToolSteps, setLiveToolSteps] = useState<CopilotToolStep[]>([]);
  const [liveCmdSteps, setLiveCmdSteps] = useState<CopilotCommandStep[]>([]);
  const [liveStreamReply, setLiveStreamReply] = useState<string>('');
  const [liveBatchRuns, setLiveBatchRuns] = useState<CopilotBatchTargetResult[]>([]);
  const [expandedBatchKeys, setExpandedBatchKeys] = useState<Record<string, boolean>>({});
  const [expandedCmdStepIds, setExpandedCmdStepIds] = useState<Record<string, boolean>>({});
  const [contextScope, setContextScope] = useState<'active' | 'all_panes'>('active');

  // `@` Multi-Session Targeting (supports both open tabs and unopened saved hosts with zero cross-talk)
  const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>([]);
  const [showTargetPicker, setShowTargetPicker] = useState(false);
  const [targetPickerSearch, setTargetPickerSearch] = useState('');
  const [atMentionDismissed, setAtMentionDismissed] = useState(false);
  const [selectedMentionIdx, setSelectedMentionIdx] = useState(0);
  const targetPickerRef = useRef<HTMLDivElement>(null);
  const targetBtnRef = useRef<HTMLButtonElement>(null);

  const targetCatalog = useMemo(
    () =>
      buildCopilotTargetCatalog(
        openSessions && openSessions.length > 0
          ? openSessions
          : activeSession
          ? [activeSession]
          : [],
        savedSessions || []
      ),
    [openSessions, activeSession, savedSessions]
  );

  const selectedTargets = useMemo<CopilotTargetSession[]>(() => {
    const byId = new Map(targetCatalog.map((item) => [item.id, item]));
    const bySavedId = new Map(
      targetCatalog.filter((item) => item.savedId).map((item) => [item.savedId!, item])
    );
    const out: CopilotTargetSession[] = [];
    const seen = new Set<string>();
    for (const id of selectedTargetIds) {
      const found = byId.get(id) || bySavedId.get(id);
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        out.push(found);
      }
    }
    return out;
  }, [selectedTargetIds, targetCatalog]);

  const selectedTargetIdSet = useMemo(
    () => new Set(selectedTargets.map((item) => item.id)),
    [selectedTargets]
  );

  const atMentionMatch = useMemo(
    () => (atMentionDismissed ? null : extractAtMentionQuery(input, cursorPos)),
    [input, cursorPos, atMentionDismissed]
  );

  const visibleMentionTargets = useMemo(
    () =>
      atMentionMatch
        ? filterCopilotTargets(targetCatalog, atMentionMatch.query, selectedTargetIdSet).slice(0, 12)
        : [],
    [atMentionMatch, targetCatalog, selectedTargetIdSet]
  );

  const isAtMentionPopupVisible = Boolean(atMentionMatch && visibleMentionTargets.length > 0);

  const toggleTargetSession = useCallback((target: CopilotTargetSession) => {
    setSelectedTargetIds((prev) =>
      prev.includes(target.id) ? prev.filter((id) => id !== target.id) : [...prev, target.id]
    );
  }, []);

  const applyAtMentionTarget = useCallback(
    (target: CopilotTargetSession) => {
      setSelectedTargetIds((prev) => (prev.includes(target.id) ? prev : [...prev, target.id]));
      if (atMentionMatch) {
        const nextText = (
          input.slice(0, atMentionMatch.start) + input.slice(atMentionMatch.end)
        ).replace(/\s{2,}/g, ' ');
        setInput(nextText);
        setCursorPos(atMentionMatch.start);
        setTimeout(() => {
          textareaRef.current?.focus();
          textareaRef.current?.setSelectionRange(atMentionMatch.start, atMentionMatch.start);
        }, 0);
      }
      setAtMentionDismissed(true);
      setSelectedMentionIdx(0);
    },
    [atMentionMatch, input]
  );

  useEffect(() => {
    if (!showTargetPicker) return;
    const onDocDown = (ev: MouseEvent) => {
      const targetNode = ev.target as Node;
      if (
        targetPickerRef.current &&
        !targetPickerRef.current.contains(targetNode) &&
        targetBtnRef.current &&
        !targetBtnRef.current.contains(targetNode)
      ) {
        setShowTargetPicker(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [showTargetPicker]);
  const [approvalMode, setApprovalModeState] = useState<ApprovalMode>(() => getApprovalMode());
  const [toolsOn, setToolsOn] = useState<boolean>(() => isAiToolsEnabled());
  const [kbOn, setKbOn] = useState<boolean>(() => getKbConfig().enabled);
  const [skills, setSkills] = useState<AiSkill[]>(() => getSavedAiSkills());
  const [showSkillsMenu, setShowSkillsMenu] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [selectedSkillIdx, setSelectedSkillIdx] = useState(0);
  const skillsMenuRef = useRef<HTMLDivElement>(null);
  const skillsBtnRef = useRef<HTMLButtonElement>(null);

  // Quick Model & Provider Switcher state
  const [showModelMenu, setShowModelMenu] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [providerProfiles, setProviderProfiles] = useState<Record<string, AiProviderProfile>>(() =>
    getSavedProviderProfiles()
  );
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const modelBtnRef = useRef<HTMLButtonElement>(null);

  const activeProviderId = useMemo(() => resolveProviderId(aiConfig), [aiConfig]);

  useEffect(() => {
    const syncProfiles = () => setProviderProfiles(getSavedProviderProfiles());
    window.addEventListener(AI_PROVIDER_PROFILES_UPDATED_EVENT, syncProfiles);
    window.addEventListener('storage', syncProfiles);
    return () => {
      window.removeEventListener(AI_PROVIDER_PROFILES_UPDATED_EVENT, syncProfiles);
      window.removeEventListener('storage', syncProfiles);
    };
  }, []);

  useEffect(() => {
    if (!showModelMenu) return;
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (modelMenuRef.current?.contains(target) || modelBtnRef.current?.contains(target))
      ) {
        return;
      }
      setShowModelMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowModelMenu(false);
    };
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [showModelMenu]);

  const modelSwitcherGroups = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const orderedIds: string[] = [activeProviderId];
    for (const preset of AI_PROVIDER_PRESETS) {
      if (preset.id === activeProviderId) continue;
      if (isProviderProfileConfigured(preset.id, providerProfiles[preset.id])) {
        orderedIds.push(preset.id);
      }
    }
    return orderedIds
      .map((pid) => {
        const preset = AI_PROVIDER_PRESETS.find((p) => p.id === pid);
        const saved = providerProfiles[pid];
        const isActive = pid === activeProviderId;
        const label = preset ? t(preset.nameKey as I18nKey) : pid;
        const rawModels: string[] = [];
        const pushUnique = (m?: string) => {
          const clean = (m || '').trim();
          if (clean && !rawModels.includes(clean)) rawModels.push(clean);
        };
        if (isActive) pushUnique(aiConfig.model);
        pushUnique(saved?.model);
        if (saved?.models && saved.models.length > 0) {
          for (const m of saved.models) pushUnique(m);
        } else if (
          preset &&
          preset.suggestedModels.length > 0 &&
          Boolean((isActive ? aiConfig.apiKey : saved?.apiKey)?.trim())
        ) {
          for (const m of preset.suggestedModels) pushUnique(m);
        }
        const filtered = q
          ? rawModels.filter(
              (m) => m.toLowerCase().includes(q) || label.toLowerCase().includes(q)
            )
          : rawModels;
        return {
          providerId: pid,
          label,
          isActive,
          baseUrl: isActive ? aiConfig.baseUrl : saved?.baseUrl || preset?.baseUrl || '',
          apiKey: isActive ? aiConfig.apiKey : saved?.apiKey || '',
          models: filtered.slice(0, 60),
        };
      })
      .filter((g) => g.models.length > 0);
  }, [activeProviderId, aiConfig.baseUrl, aiConfig.apiKey, aiConfig.model, modelSearch, providerProfiles, t]);

  const handleSelectCopilotModel = (providerId: string, modelName: string) => {
    const cleanModel = modelName.trim();
    if (!cleanModel) return;
    const preset = AI_PROVIDER_PRESETS.find((p) => p.id === providerId);
    const saved = providerProfiles[providerId];
    const isSame = providerId === activeProviderId;
    const nextBaseUrl = isSame ? aiConfig.baseUrl : saved?.baseUrl || preset?.baseUrl || aiConfig.baseUrl;
    const nextApiKey = isSame ? aiConfig.apiKey : saved?.apiKey ?? '';

    const nextConfig: AiConfig = {
      ...aiConfig,
      providerId,
      baseUrl: nextBaseUrl,
      apiKey: nextApiKey,
      model: cleanModel,
    };
    const updatedProfiles = upsertProviderProfile({
      providerId,
      baseUrl: nextBaseUrl,
      apiKey: nextApiKey,
      model: cleanModel,
      models: saved?.models,
    });
    setProviderProfiles(updatedProfiles);
    onUpdateAiConfig?.(nextConfig);
    setShowModelMenu(false);
    setModelSearch('');
    showToast(`${t('copilot_model_switched')}: ${cleanModel}`);
  };

  const handleRefreshCopilotModels = async () => {
    if (fetchingModels) return;
    if (!aiConfig.apiKey && !isLocalKeylessUrl(aiConfig.baseUrl)) {
      showToast(t('api_test_need_key'));
      return;
    }
    setFetchingModels(true);
    try {
      const list = await invoke<string[]>('fetch_ai_models', {
        apiKey: aiConfig.apiKey || '',
        baseUrl: aiConfig.baseUrl || null,
      });
      if (list && list.length > 0) {
        const updated = upsertProviderProfile({
          providerId: activeProviderId,
          apiKey: aiConfig.apiKey,
          baseUrl: aiConfig.baseUrl,
          model: aiConfig.model,
          models: list,
        });
        setProviderProfiles(updated);
      }
    } catch (err: unknown) {
      showToast(String(err));
    } finally {
      setFetchingModels(false);
    }
  };

  // Detect live `/` slash prefix in Copilot input (e.g. `/`, `/net`, `/k8s`)
  const slashInputMatch = !slashDismissed && /^\/[a-zA-Z0-9_-]*$/.test(input);
  const slashFilterToken = slashInputMatch ? input.slice(1).toLowerCase() : '';
  const visibleSkills = useMemo(() => {
    const enabled = skills.filter((s) => s.enabled);
    if (!slashInputMatch || !slashFilterToken) return enabled;
    return enabled.filter((s) => {
      const loc = getLocalizedSkillText(s, lang);
      return (
        s.slashCommand.toLowerCase().includes(slashFilterToken) ||
        loc.name.toLowerCase().includes(slashFilterToken) ||
        loc.description.toLowerCase().includes(slashFilterToken) ||
        s.name.toLowerCase().includes(slashFilterToken) ||
        (s.nameZh && s.nameZh.toLowerCase().includes(slashFilterToken))
      );
    });
  }, [skills, slashInputMatch, slashFilterToken, lang]);

  const isSkillsPopupVisible = (showSkillsMenu || slashInputMatch) && visibleSkills.length > 0;

  useEffect(() => {
    setSelectedSkillIdx(0);
  }, [slashFilterToken, isSkillsPopupVisible]);

  // Auto-hide Copilot skills popup on outside click, window blur, or Escape
  useEffect(() => {
    if (!showSkillsMenu && !slashInputMatch) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (skillsMenuRef.current?.contains(target) ||
          skillsBtnRef.current?.contains(target) ||
          (slashInputMatch && textareaRef.current?.contains(target)))
      ) {
        return;
      }
      setShowSkillsMenu(false);
      if (slashInputMatch) setSlashDismissed(true);
    };
    const handleWindowBlur = () => {
      setShowSkillsMenu(false);
      if (slashInputMatch) setSlashDismissed(true);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowSkillsMenu(false);
        if (slashInputMatch) setSlashDismissed(true);
      }
    };
    document.addEventListener('mousedown', handleOutside, true);
    document.addEventListener('keydown', handleKey, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('mousedown', handleOutside, true);
      document.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [showSkillsMenu, slashInputMatch]);

  const applyCopilotSkill = (skill: AiSkill) => {
    setInput((prev) => {
      const trimmed = prev.trim();
      if (/^\/[a-zA-Z0-9_-]*$/.test(trimmed)) {
        return `${skill.slashCommand} `;
      }
      if (trimmed.startsWith('/')) {
        return `${skill.slashCommand} ${trimmed.replace(/^\/[a-zA-Z0-9_-]+\s*/, '')}`;
      }
      return trimmed ? `${skill.slashCommand} ${trimmed}` : `${skill.slashCommand} `;
    });
    setShowSkillsMenu(false);
    setSlashDismissed(true);
    setTimeout(() => textareaRef.current?.focus(), 10);
  };
  const [toastText, setToastText] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string; sizeBytes?: number } | null>(null);
  const [cmdTrackers, setCmdTrackers] = useState<Record<string, CmdExecTracker>>({});
  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('atermio_copilot_width'));
      if (Number.isFinite(saved) && saved >= 320 && saved <= 960) {
        return saved;
      }
    } catch (nonFatalErr) { reportNonFatalError('AiCopilotDrawer', nonFatalErr); }
    return 450;
  });

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const targetEl = e.currentTarget;
    try {
      targetEl.setPointerCapture(e.pointerId);
    } catch (nonFatalErr) { reportNonFatalError('AiCopilotDrawer', nonFatalErr); }

    const startX = e.clientX;
    const startW = drawerWidth;
    let latestW = startW;
    let rafId: number | null = null;

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent) => {
      const maxAllowed = Math.min(960, Math.max(360, window.innerWidth - 280));
      latestW = Math.min(maxAllowed, Math.max(320, Math.round(startW + (startX - ev.clientX))));
      setDrawerWidth(latestW);
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          window.dispatchEvent(new Event('resize'));
        });
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      try {
        targetEl.releasePointerCapture(e.pointerId);
      } catch (nonFatalErr) { reportNonFatalError('AiCopilotDrawer', nonFatalErr); }
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      try {
        localStorage.setItem('atermio_copilot_width', String(latestW));
      } catch (nonFatalErr) { reportNonFatalError('AiCopilotDrawer', nonFatalErr); }
      window.dispatchEvent(new Event('resize'));
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleResetDrawerWidth = () => {
    setDrawerWidth(450);
    try {
      localStorage.setItem('atermio_copilot_width', '450');
    } catch (nonFatalErr) { reportNonFatalError('AiCopilotDrawer', nonFatalErr); }
    setTimeout(() => window.dispatchEvent(new Event('resize')), 20);
  };

  const activeReqIdRef = useRef<string | null>(null);
  const activeStreamRawRef = useRef<string>('');
  const activeMaskerRef = useRef<{ masker: PrivacyMasker; enabled: boolean } | null>(null);
  const batchReqMetaRef = useRef<
    Map<
      string,
      {
        sessionId: string;
        masker: PrivacyMasker;
        privacyEnabled: boolean;
        rawStream: string;
      }
    >
  >(new Map());
  const [isStopping, setIsStopping] = useState(false);

  const handleStopCopilot = useCallback(async () => {
    const reqId = activeReqIdRef.current;
    const batchEntries = Array.from(batchReqMetaRef.current.entries());
    if (!reqId && batchEntries.length === 0) return;
    setIsStopping(true);
    try {
      if (reqId) {
        await invoke('cancel_copilot_chat', {
          requestId: reqId,
          sessionId: activeSession?.id || null,
        });
      }
      await Promise.allSettled(
        batchEntries.map(([bReqId, meta]) =>
          invoke('cancel_copilot_chat', {
            requestId: bReqId,
            sessionId: meta.sessionId || null,
          })
        )
      );
    } catch (nonFatalErr) {
      reportNonFatalError('AiCopilotDrawer', nonFatalErr);
    }
  }, [activeSession?.id]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Auto-grow Copilot composer textarea smoothly with content up to 180px, then scroll internally
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const minH = 44;
    const maxH = 180;
    const nextH = Math.min(Math.max(el.scrollHeight, minH), maxH);
    el.style.height = `${nextH}px`;
    el.style.overflowY = el.scrollHeight > maxH ? 'auto' : 'hidden';
  }, [input, isOpen]);

  // Sync skills, KB, tools, and global approval mode
  useEffect(() => {
    const refreshMeta = () => {
      setSkills(getSavedAiSkills());
      setKbOn(getKbConfig().enabled);
      setToolsOn(isAiToolsEnabled());
    };
    const onApprovalModeChanged = (e: Event) => {
      const mode = (e as CustomEvent<{ mode?: ApprovalMode }>).detail?.mode;
      if (mode === 'manual' || mode === 'safe' || mode === 'full') {
        setApprovalModeState(mode);
      }
    };
    window.addEventListener('atermio_skills_updated', refreshMeta);
    window.addEventListener('atermio_kb_updated', refreshMeta);
    window.addEventListener('atermio_approval_mode_changed', onApprovalModeChanged);
    return () => {
      window.removeEventListener('atermio_skills_updated', refreshMeta);
      window.removeEventListener('atermio_kb_updated', refreshMeta);
      window.removeEventListener('atermio_approval_mode_changed', onApprovalModeChanged);
    };
  }, []);

  // Listen to backend live Copilot tool, command approval, and SSE stream delta events
  const streamRafIdRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (streamRafIdRef.current !== null) {
        cancelAnimationFrame(streamRafIdRef.current);
        streamRafIdRef.current = null;
      }
    };
  }, []);

  useTauriEvent<CopilotToolStep>(
    'copilot-tool-step',
    (step) => {
      if (!step) return;
      if (step.request_id && batchReqMetaRef.current.has(step.request_id)) {
        setLiveBatchRuns((prev) =>
          prev.map((run) => {
            if (run.requestId !== step.request_id) return run;
            const list = run.toolSteps ? [...run.toolSteps] : [];
            const idx = list.findIndex((s) => s.step_id === step.step_id);
            if (idx >= 0) list[idx] = step;
            else list.push(step);
            return { ...run, toolSteps: list };
          })
        );
        return;
      }
      if (step.request_id !== activeReqIdRef.current) return;
      setLiveToolSteps((prev) => {
        const idx = prev.findIndex((s) => s.step_id === step.step_id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = step;
          return next;
        }
        return [...prev, step];
      });
    },
    { scope: 'AiCopilotDrawer' }
  );

  useTauriEvent<CopilotCommandStep>(
    'copilot-cmd-step',
    (step) => {
      if (!step) return;
      if (step.request_id && batchReqMetaRef.current.has(step.request_id)) {
        const meta = batchReqMetaRef.current.get(step.request_id)!;
        const restoredStep: CopilotCommandStep = {
          ...step,
          command: meta.privacyEnabled ? meta.masker.restore(step.command) : step.command,
          explanation: meta.privacyEnabled
            ? meta.masker.restore(step.explanation)
            : step.explanation,
          output: step.output
            ? meta.privacyEnabled
              ? meta.masker.restore(step.output)
              : step.output
            : undefined,
        };
        setLiveBatchRuns((prev) =>
          prev.map((run) => {
            if (run.requestId !== step.request_id) return run;
            const list = run.commandSteps ? [...run.commandSteps] : [];
            const idx = list.findIndex((s) => s.step_id === restoredStep.step_id);
            if (idx >= 0) list[idx] = restoredStep;
            else list.push(restoredStep);
            return { ...run, commandSteps: list };
          })
        );
        return;
      }
      if (step.request_id !== activeReqIdRef.current) return;
      setLiveCmdSteps((prev) => {
        const idx = prev.findIndex((s) => s.step_id === step.step_id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = step;
          return next;
        }
        return [...prev, step];
      });
    },
    { scope: 'AiCopilotDrawer' }
  );

  useTauriEvent<{ request_id?: string; delta?: string; reset?: boolean }>(
    'ai-chat-stream-delta',
    (payload) => {
      if (!payload || !payload.request_id) return;
      if (batchReqMetaRef.current.has(payload.request_id)) {
        const meta = batchReqMetaRef.current.get(payload.request_id)!;
        if (payload.reset) meta.rawStream = '';
        if (payload.delta) meta.rawStream += payload.delta;
        const display = meta.privacyEnabled
          ? meta.masker.restore(meta.rawStream)
          : meta.rawStream;
        const targetReqId = payload.request_id;
        setLiveBatchRuns((prev) =>
          prev.map((run) =>
            run.requestId === targetReqId ? { ...run, reply: display } : run
          )
        );
        return;
      }
      if (payload.request_id !== activeReqIdRef.current) return;
      if (payload.reset) {
        activeStreamRawRef.current = '';
      }
      if (payload.delta) {
        activeStreamRawRef.current += payload.delta;
      }
      if (streamRafIdRef.current === null) {
        streamRafIdRef.current = requestAnimationFrame(() => {
          streamRafIdRef.current = null;
          const m = activeMaskerRef.current;
          const display =
            m && m.enabled ? m.masker.restore(activeStreamRawRef.current) : activeStreamRawRef.current;
          setLiveStreamReply(display);
        });
      }
    },
    { scope: 'AiCopilotDrawer' }
  );

  // Listen to terminal command approval & execution state updates from AgentStreamView
  useEffect(() => {
    const onExecState = (ev: Event) => {
      const detail = (ev as CustomEvent).detail as {
        executionReqId?: string;
        handledBy?: 'stream' | 'native';
        blockId?: string;
        phase?: CmdExecTracker['phase'];
        exitCode?: number;
        durationMs?: number;
        outputPreview?: string;
      };
      if (!detail?.executionReqId || !detail.phase) return;
      setCmdTrackers((prev) => {
        const targetEntry = Object.entries(prev).find(
          ([, tr]) => tr.executionReqId === detail.executionReqId
        );
        if (!targetEntry) return prev;
        const [cardKey, cur] = targetEntry;
        return {
          ...prev,
          [cardKey]: {
            ...cur,
            handledBy: detail.handledBy || cur.handledBy,
            blockId: detail.blockId ?? cur.blockId,
            phase: detail.phase!,
            exitCode: detail.exitCode ?? cur.exitCode,
            durationMs: detail.durationMs ?? cur.durationMs,
            outputPreview: detail.outputPreview ?? cur.outputPreview,
          },
        };
      });
    };
    window.addEventListener('atermio-copilot-exec-state', onExecState);
    return () => window.removeEventListener('atermio-copilot-exec-state', onExecState);
  }, []);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isThinking, liveToolSteps, liveCmdSteps, liveStreamReply, isOpen]);

  const showToast = useCallback((msg: string) => {
    setToastText(msg);
    setTimeout(() => setToastText(null), 2600);
  }, []);

  const handleSetApprovalRule = (mode: ApprovalMode) => {
    setApprovalModeState(mode);
    setGlobalApprovalMode(mode);
  };

  const handleResolveToolApproval = async (stepId: string, approved: boolean) => {
    try {
      await invoke('resolve_copilot_tool_approval', { stepId, approved });
    } catch (nonFatalErr) {
      reportNonFatalError('AiCopilotDrawer', nonFatalErr);
    }
  };

  const handleResolveCmdStepApproval = async (stepId: string, approved: boolean) => {
    try {
      await invoke('resolve_copilot_cmd_approval', { stepId, approved });
    } catch (nonFatalErr) {
      reportNonFatalError('AiCopilotDrawer', nonFatalErr);
    }
  };

  const toggleCmdStepOutput = (stepId: string) => {
    setExpandedCmdStepIds((prev) => ({
      ...prev,
      [stepId]: !prev[stepId],
    }));
  };

  const handleStartRunWithApproval = useCallback(
    (cardKey: string, rawCodeBody: string, riskLevel: RiskLevel, riskReason?: string) => {
      if (!activeSession) return;
      const runnableCmd = extractRunnableCommandText(rawCodeBody);
      if (!runnableCmd) return;

      const executionReqId = `cop-exec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const ruleUsed: 'manual' | 'safe' | 'full' = isAutoApprovedUnderRule(approvalMode, riskLevel)
        ? approvalMode === 'full'
          ? 'full'
          : 'safe'
        : 'manual';

      const initialPhase: CmdExecTracker['phase'] =
        ruleUsed === 'full'
          ? 'auto_approved_full'
          : ruleUsed === 'safe'
          ? 'auto_approved_safe'
          : 'waiting_approval';

      // Register tracker immediately so operator sees approval status right away
      setCmdTrackers((prev) => ({
        ...prev,
        [cardKey]: {
          executionReqId,
          handledBy: 'stream',
          command: runnableCmd,
          phase: initialPhase,
          approvalRuleUsed: ruleUsed,
        },
      }));

      const submitDetail = {
        executionReqId,
        targetSessionId: activeSession.id,
        command: runnableCmd,
        explanation: runnableCmd.split('\n')[0].slice(0, 120),
        riskLevel,
        riskReason,
        handled: false,
      };

      window.dispatchEvent(
        new CustomEvent('atermio-copilot-submit-command', { detail: submitDetail })
      );

      // Fallback when active terminal tab is in Native PTY / Serial mode (not AgentStreamView)
      if (!submitDetail.handled) {
        if (ruleUsed === 'safe' || ruleUsed === 'full') {
          setCmdTrackers((prev) => ({
            ...prev,
            [cardKey]: {
              executionReqId,
              handledBy: 'native',
              command: runnableCmd,
              phase: ruleUsed === 'full' ? 'auto_approved_full' : 'auto_approved_safe',
              approvalRuleUsed: ruleUsed,
            },
          }));
          setTimeout(() => {
            onExecuteInTerminal(runnableCmd);
            setCmdTrackers((prev) => ({
              ...prev,
              [cardKey]: {
                ...prev[cardKey],
                handledBy: 'native',
                phase: 'completed',
              },
            }));
          }, 350);
        } else {
          setCmdTrackers((prev) => ({
            ...prev,
            [cardKey]: {
              executionReqId,
              handledBy: 'native',
              command: runnableCmd,
              phase: 'waiting_approval',
              approvalRuleUsed: 'manual',
            },
          }));
        }
      }
    },
    [activeSession, approvalMode, onExecuteInTerminal]
  );

  const handleApprovePendingCmd = useCallback(
    (cardKey: string) => {
      const tr = cmdTrackers[cardKey];
      if (!tr) return;
      if (tr.handledBy === 'stream' && tr.blockId) {
        window.dispatchEvent(
          new CustomEvent('atermio-copilot-decision', {
            detail: { blockId: tr.blockId, decision: 'approve' },
          })
        );
      } else {
        onExecuteInTerminal(tr.command);
        setCmdTrackers((prev) => ({
          ...prev,
          [cardKey]: {
            ...tr,
            phase: 'completed',
          },
        }));
      }
    },
    [cmdTrackers, onExecuteInTerminal]
  );

  const handleRejectPendingCmd = useCallback(
    (cardKey: string) => {
      const tr = cmdTrackers[cardKey];
      if (!tr) return;
      if (tr.handledBy === 'stream' && tr.blockId) {
        window.dispatchEvent(
          new CustomEvent('atermio-copilot-decision', {
            detail: { blockId: tr.blockId, decision: 'reject' },
          })
        );
      } else {
        setCmdTrackers((prev) => ({
          ...prev,
          [cardKey]: {
            ...tr,
            phase: 'rejected',
          },
        }));
      }
    },
    [cmdTrackers]
  );

  const handleToggleOutput = useCallback((cardKey: string) => {
    setCmdTrackers((prev) => {
      const cur = prev[cardKey];
      if (!cur) return prev;
      return {
        ...prev,
        [cardKey]: { ...cur, expandedOutput: !cur.expandedOutput },
      };
    });
  }, []);

  const buildTerminalContextText = useCallback((): string => {
    const budget = resolveTerminalContextBudget(aiConfig);
    const readText = (snap: PaneContextSnapshot) =>
      getPaneRecentText ? getPaneRecentText(snap.sessionId) || snap.recentText : snap.recentText;
    if (contextScope === 'all_panes' && visiblePaneSnapshots.length > 1) {
      const perPaneBudget = Math.max(
        2000,
        Math.floor(budget.totalMaxChars / visiblePaneSnapshots.length)
      );
      const combined = visiblePaneSnapshots
        .map(
          (p, idx) =>
            `=== [Pane #${idx + 1}: ${p.sessionName} (${p.sessionType.toUpperCase()}${
              p.host ? ` @ ${p.host}` : ''
            })] ===\n${truncateTerminalContextTail(
              readText(p) || '(No recent terminal output)',
              perPaneBudget
            )}`
        )
        .join('\n\n');
      return truncateTerminalContextTail(combined, budget.totalMaxChars);
    }
    const activeSnap =
      visiblePaneSnapshots.find((p) => p.sessionId === activeSession?.id) ||
      visiblePaneSnapshots[0];
    if (!activeSnap) {
      return activeSession
        ? `Session: ${activeSession.name} (${activeSession.type})`
        : 'Local Terminal';
    }
    const text = `Session: ${activeSnap.sessionName} (${activeSnap.sessionType.toUpperCase()}${
      activeSnap.host ? ` @ ${activeSnap.host}` : ''
    })\n${readText(activeSnap) || '(No recent terminal output)'}`;
    return truncateTerminalContextTail(text, budget.totalMaxChars);
  }, [aiConfig, contextScope, visiblePaneSnapshots, activeSession, getPaneRecentText]);

  const buildIsolatedContextForTarget = useCallback(
    (target: CopilotTargetSession): string => {
      const budget = resolveTerminalContextBudget(aiConfig);
      if (target.isOpen) {
        const snap = visiblePaneSnapshots.find((p) => p.sessionId === target.id);
        const liveText =
          (getPaneRecentText ? getPaneRecentText(target.id) : '') || snap?.recentText || '';
        const text = `Target Session (OPEN): ${target.name} (${target.type.toUpperCase()}${
          target.host ? ` @ ${target.host}` : ''
        })\n${liveText || '(No recent terminal output)'}`;
        return truncateTerminalContextTail(text, budget.totalMaxChars);
      }
      return (
        `Target Session (SAVED / HEADLESS): ${target.name} (${target.type.toUpperCase()}${
          target.host ? ` @ ${target.host}${target.port ? `:${target.port}` : ''}` : ''
        }${target.user ? `, user=${target.user}` : ''})\n` +
        `This session is not open in a UI tab; execute commands directly against this host via terminal command tools.`
      );
    },
    [aiConfig, getPaneRecentText, visiblePaneSnapshots]
  );

  const sendCopilotTurn = useCallback(
    async (overridePrompt?: string, extraAttachments?: AiAttachment[]) => {
      const rawPrompt = (overridePrompt !== undefined ? overridePrompt : input).trim();
      const mergedAtts = extraAttachments ? [...attachments, ...extraAttachments] : [...attachments];
      if ((!rawPrompt && mergedAtts.length === 0) || isThinking) return;

      const { skill: matchedSkill, remainingPrompt } = resolveSlashSkillFromInput(rawPrompt, skills);
      const displayPrompt =
        rawPrompt || mergedAtts.map((a) => `[${a.name}]`).join(' ');

      const pinnedTargets = selectedTargets;
      const isMultiBatch = pinnedTargets.length >= 2;
      const explicitSingleTarget = pinnedTargets.length === 1 ? pinnedTargets[0] : null;
      const effectiveSingleSession = explicitSingleTarget
        ? copilotTargetToSession(explicitSingleTarget)
        : activeSession || null;

      const userMsg: CopilotChatMessage = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: displayPrompt,
        timestamp: Date.now(),
        attachments: mergedAtts.length > 0 ? mergedAtts : undefined,
        matchedSkill: matchedSkill?.slashCommand,
        targetSessionId: explicitSingleTarget?.id,
        targetLabels:
          pinnedTargets.length > 0
            ? pinnedTargets.map((tg) => formatCopilotTargetLabel(tg))
            : undefined,
      };

      const nextHistory = [...messages, userMsg];
      setMessages(nextHistory);
      if (overridePrompt === undefined) setInput('');
      setAttachments([]);
      setIsThinking(true);

      const privacyEnabled = isPrivacyMaskingEnabled();
      const kbCfg = getKbConfig();
      const mcpServers = getSavedMcpServers();
      const contextBudget = resolveTerminalContextBudget(aiConfig);
      const combinedSystemPrompt = [
        aiConfig.systemPrompt?.trim() || '',
        matchedSkill ? `[Active Skill ${matchedSkill.name}]:\n${matchedSkill.instructions}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      // Branch A: Multi-Session Isolated Batch Execution (2+ pinned `@` targets, zero cross-talk)
      if (isMultiBatch) {
        const batchTs = Date.now();
        const initialRuns: CopilotBatchTargetResult[] = pinnedTargets.map((tg, idx) => ({
          requestId: `cop-batch-${batchTs}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
          targetId: tg.id,
          savedId: tg.savedId,
          sessionName: tg.name,
          sessionType: tg.type,
          host: tg.host,
          isOpen: tg.isOpen,
          status: 'running',
          reply: '',
          commandSteps: [],
          toolSteps: [],
        }));

        batchReqMetaRef.current.clear();
        pinnedTargets.forEach((tg, idx) => {
          const targetSession = copilotTargetToSession(tg);
          const masker = new PrivacyMasker(
            targetSession,
            aiConfig.apiKey ? [aiConfig.apiKey] : []
          );
          batchReqMetaRef.current.set(initialRuns[idx].requestId, {
            sessionId: targetSession.id,
            masker,
            privacyEnabled,
            rawStream: '',
          });
        });

        setLiveBatchRuns(initialRuns);
        const finalizedRuns: CopilotBatchTargetResult[] = initialRuns.map((r) => ({ ...r }));

        try {
          const concurrency = Math.min(3, pinnedTargets.length);
          let cursor = 0;

          const runOneTarget = async (idx: number) => {
            const tg = pinnedTargets[idx];
            const runInit = initialRuns[idx];
            const targetSession = copilotTargetToSession(tg);
            const meta = batchReqMetaRef.current.get(runInit.requestId)!;
            const masker = meta.masker;

            const rawCtx = buildIsolatedContextForTarget(tg);
            const safeCtx = privacyEnabled ? masker.mask(rawCtx) : rawCtx;

            if (isAutoLogAiEnabled()) {
              appendSessionLog(
                targetSession.id,
                targetSession.name,
                targetSession.host,
                `\n[AI PROMPT] (Copilot Batch) ${displayPrompt}\n`
              );
            }

            // Isolated per-host API prompt: send ONLY the current prompt + attachments (never cross-contaminate with other hosts)
            const singleTurnText = matchedSkill ? remainingPrompt : displayPrompt;
            const isolatedHistory = [
              {
                role: 'user',
                content: privacyEnabled ? masker.mask(singleTurnText) : singleTurnText,
                attachments: userMsg.attachments?.map((att) => ({
                  name: att.name,
                  kind: att.kind,
                  content:
                    att.kind === 'text' && privacyEnabled
                      ? masker.mask(att.content)
                      : att.content,
                  mime_type: att.mimeType || null,
                })),
              },
            ];

            try {
              const resp = await invoke<AiChatResponse>('ask_ai_chat', {
                requestId: runInit.requestId,
                approvalMode,
                history: isolatedHistory,
                terminalContext: safeCtx,
                contextMaxChars: contextBudget.totalMaxChars,
                apiKey: aiConfig.apiKey || null,
                baseUrl: aiConfig.baseUrl || null,
                model: aiConfig.model || null,
                systemPrompt: combinedSystemPrompt || null,
                environment: resolveSessionEnvironmentLabel(targetSession),
                language: lang,
                toolsEnabled: toolsOn,
                sessionContext: buildRemoteSessionPayload(targetSession),
                kbSources: kbCfg.sources,
                kbEnabled: kbOn,
                mcpServers,
                privacyMasking: privacyEnabled,
              });

              const wasCancelled = resp.reply === '__COPILOT_CANCELLED__';
              const restoredReply = wasCancelled
                ? meta.rawStream.trim()
                  ? `${privacyEnabled ? masker.restore(meta.rawStream) : meta.rawStream}\n\n> ${t('copilot_stopped_notice')}`
                  : `> ${t('copilot_stopped_notice')}`
                : privacyEnabled
                ? masker.restore(resp.reply)
                : resp.reply;

              const restoredCmdSteps: CopilotCommandStep[] | undefined = resp.command_steps?.map(
                (cs) => ({
                  ...cs,
                  command: privacyEnabled ? masker.restore(cs.command) : cs.command,
                  explanation: privacyEnabled ? masker.restore(cs.explanation) : cs.explanation,
                  output: cs.output
                    ? privacyEnabled
                      ? masker.restore(cs.output)
                      : cs.output
                    : undefined,
                })
              );

              const completedRun: CopilotBatchTargetResult = {
                ...runInit,
                status: wasCancelled ? 'cancelled' : 'completed',
                reply: restoredReply,
                commandSteps: restoredCmdSteps,
                toolSteps: resp.tool_steps,
                suggestedCommands: wasCancelled
                  ? []
                  : (resp.suggested_commands || []).map((c) =>
                      privacyEnabled ? masker.restore(c) : c
                    ),
                usedTools: resp.used_tools,
              };
              finalizedRuns[idx] = completedRun;

              if (isAutoLogAiEnabled()) {
                appendSessionLog(
                  targetSession.id,
                  targetSession.name,
                  targetSession.host,
                  `[AI PLAN] (Copilot Batch)\n${restoredReply}\n`
                );
              }
            } catch (err: unknown) {
              finalizedRuns[idx] = {
                ...runInit,
                status: 'error',
                reply: '',
                error: err instanceof Error ? err.message : String(err),
              };
            }

            setLiveBatchRuns((prev) =>
              prev.map((r) => (r.requestId === runInit.requestId ? finalizedRuns[idx] : r))
            );
          };

          await Promise.all(
            Array.from({ length: concurrency }, async () => {
              while (cursor < pinnedTargets.length) {
                const idx = cursor++;
                await runOneTarget(idx);
              }
            })
          );

          const okCount = finalizedRuns.filter((r) => r.status === 'completed').length;
          const summaryMsg: CopilotChatMessage = {
            id: `batch-${Date.now()}`,
            role: 'assistant',
            content: t('copilot_batch_summary_header')
              .replace('{ok}', String(okCount))
              .replace('{total}', String(finalizedRuns.length)),
            timestamp: Date.now(),
            targetLabels: pinnedTargets.map((tg) => formatCopilotTargetLabel(tg)),
            batchResults: finalizedRuns,
          };
          setMessages((prev) => [...prev, summaryMsg]);
        } finally {
          batchReqMetaRef.current.clear();
          setLiveBatchRuns([]);
          setIsStopping(false);
          setIsThinking(false);
        }
        return;
      }

      // Branch B: Single-target execution (either explicitly pinned single `@` session or active tab)
      const reqId = `cop-req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      activeReqIdRef.current = reqId;
      activeStreamRawRef.current = '';
      setLiveToolSteps([]);
      setLiveCmdSteps([]);
      setLiveStreamReply('');

      const masker = new PrivacyMasker(
        effectiveSingleSession,
        aiConfig.apiKey ? [aiConfig.apiKey] : []
      );
      activeMaskerRef.current = { masker, enabled: privacyEnabled };
      const rawCtx = explicitSingleTarget
        ? buildIsolatedContextForTarget(explicitSingleTarget)
        : buildTerminalContextText();
      const safeCtx = privacyEnabled ? masker.mask(rawCtx) : rawCtx;

      if (effectiveSingleSession && isAutoLogAiEnabled()) {
        appendSessionLog(
          effectiveSingleSession.id,
          effectiveSingleSession.name,
          effectiveSingleSession.host,
          `\n[AI PROMPT] (Copilot) ${displayPrompt}\n`
        );
      }

      try {
        const rawApiHistory = nextHistory.map((m, idx) => {
          const textToMask =
            idx === nextHistory.length - 1 && matchedSkill ? remainingPrompt : m.content;
          return {
            role: m.role,
            content: privacyEnabled ? masker.mask(textToMask) : textToMask,
            attachments: m.attachments?.map((att) => ({
              name: att.name,
              kind: att.kind,
              content:
                att.kind === 'text' && privacyEnabled ? masker.mask(att.content) : att.content,
              mime_type: att.mimeType || null,
            })),
          };
        });
        const { messages: apiHistory } = compactCopilotApiHistory(rawApiHistory, { lang });

        const resp = await invoke<AiChatResponse>('ask_ai_chat', {
          requestId: reqId,
          approvalMode,
          history: apiHistory,
          terminalContext: safeCtx,
          contextMaxChars: contextBudget.totalMaxChars,
          apiKey: aiConfig.apiKey || null,
          baseUrl: aiConfig.baseUrl || null,
          model: aiConfig.model || null,
          systemPrompt: combinedSystemPrompt || null,
          environment: resolveSessionEnvironmentLabel(effectiveSingleSession),
          language: lang,
          toolsEnabled: toolsOn,
          sessionContext: buildRemoteSessionPayload(effectiveSingleSession),
          kbSources: kbCfg.sources,
          kbEnabled: kbOn,
          mcpServers,
          privacyMasking: privacyEnabled,
        });

        const wasCancelled = resp.reply === '__COPILOT_CANCELLED__';
        const partialStream = activeStreamRawRef.current
          ? privacyEnabled
            ? masker.restore(activeStreamRawRef.current)
            : activeStreamRawRef.current
          : '';
        const restoredReply = wasCancelled
          ? partialStream.trim()
            ? `${partialStream.trim()}\n\n> ${t('copilot_stopped_notice')}`
            : `> ${t('copilot_stopped_notice')}`
          : privacyEnabled
          ? masker.restore(resp.reply)
          : resp.reply;
        const restoredCmds = wasCancelled
          ? []
          : (resp.suggested_commands || []).map((c) =>
              privacyEnabled ? masker.restore(c) : c
            );
        const restoredCommandSteps: CopilotCommandStep[] | undefined = resp.command_steps?.map(
          (cs) => ({
            ...cs,
            command: privacyEnabled ? masker.restore(cs.command) : cs.command,
            explanation: privacyEnabled ? masker.restore(cs.explanation) : cs.explanation,
            output: cs.output
              ? privacyEnabled
                ? masker.restore(cs.output)
                : cs.output
              : undefined,
          })
        );
        const restoredEdits: ProposedFileEdit[] = (resp.proposed_file_edits || []).map((ed) => ({
          path: privacyEnabled ? masker.restore(ed.path) : ed.path,
          content: privacyEnabled ? masker.restore(ed.content) : ed.content,
          description: privacyEnabled ? masker.restore(ed.description) : ed.description,
        }));

        const assistantMsgId = `a-${Date.now()}`;
        const assistantMsg: CopilotChatMessage = {
          id: assistantMsgId,
          role: 'assistant',
          content: restoredReply,
          timestamp: Date.now(),
          usedTools: resp.used_tools,
          toolSteps: resp.tool_steps,
          commandSteps: restoredCommandSteps,
          kbHits: resp.kb_hits,
          suggestedCommands: restoredCmds,
          proposedFileEdits: restoredEdits,
          targetSessionId: explicitSingleTarget?.id,
          targetLabels: explicitSingleTarget
            ? [formatCopilotTargetLabel(explicitSingleTarget)]
            : undefined,
        };

        setMessages((prev) => [...prev, assistantMsg]);

        // Fallback Command Approval Hook for non-tool models that only emit Markdown command fences:
        // Only runs against open sessions so unopened saved targets never cross-talk into the active tab.
        const canRunOnActive =
          (!explicitSingleTarget || explicitSingleTarget.id === activeSession?.id) &&
          (!activeSession || ['local', 'ssh', 'telnet', 'serial'].includes(activeSession.type));
        if (
          canRunOnActive &&
          (!restoredCommandSteps || restoredCommandSteps.length === 0) &&
          restoredCmds.length > 0
        ) {
          const fenceRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
          const nonShell = new Set([
            'json',
            'yaml',
            'yml',
            'toml',
            'xml',
            'html',
            'css',
            'ini',
            'conf',
            'markdown',
            'md',
          ]);
          let fenceIdx = 0;
          let matchedBlock: { idx: number; code: string } | null = null;
          let mMatch: RegExpExecArray | null;
          while ((mMatch = fenceRegex.exec(restoredReply)) !== null) {
            const langTag = (mMatch[1] || '').trim().toLowerCase();
            const body = (mMatch[2] || '').trim();
            if (!nonShell.has(langTag) && extractRunnableCommandText(body)) {
              matchedBlock = { idx: fenceIdx, code: body };
              break;
            }
            fenceIdx += 1;
          }

          if (matchedBlock) {
            const firstBlock = matchedBlock;
            const runnable = extractRunnableCommandText(firstBlock.code);
            if (runnable && !runnable.includes('<')) {
              invoke<[RiskLevel, string | null]>('assess_command_risk', {
                command: runnable,
                dialect: null,
              })
                .then((riskRes) => {
                  const rLevel: RiskLevel = Array.isArray(riskRes) ? riskRes[0] || 'safe' : 'safe';
                  const rReason = Array.isArray(riskRes) ? riskRes[1] || undefined : undefined;
                  const cardKey = `${assistantMsgId}-code-${firstBlock.idx}`;
                  const autoOk = isAutoApprovedUnderRule(approvalMode, rLevel);
                  if (!autoOk || restoredCmds.length === 1) {
                    handleStartRunWithApproval(cardKey, firstBlock.code, rLevel, rReason);
                  }
                })
                .catch(ignoreNonFatal('AiCopilotDrawer'));
            }
          }
        }

        if (effectiveSingleSession && isAutoLogAiEnabled()) {
          appendSessionLog(
            effectiveSingleSession.id,
            effectiveSingleSession.name,
            effectiveSingleSession.host,
            `[AI PLAN] (Copilot)\n${restoredReply}\n`
          );
        }
      } catch (err: unknown) {
        setMessages((prev) => [
          ...prev,
          {
            id: `err-${Date.now()}`,
            role: 'assistant',
            content: `⚠️ **Error**: ${String(err)}`,
            timestamp: Date.now(),
          },
        ]);
      } finally {
        activeReqIdRef.current = null;
        activeStreamRawRef.current = '';
        activeMaskerRef.current = null;
        setLiveToolSteps([]);
        setLiveCmdSteps([]);
        setLiveStreamReply('');
        setIsStopping(false);
        setIsThinking(false);
      }
    },
    [
      input,
      attachments,
      isThinking,
      skills,
      messages,
      activeSession,
      selectedTargets,
      aiConfig,
      buildTerminalContextText,
      buildIsolatedContextForTarget,
      approvalMode,
      lang,
      t,
      toolsOn,
      kbOn,
      handleStartRunWithApproval,
    ]
  );

  // Global receiver & listener for external "Ask AI with Screen" / diagnostic events.
  // Registers with `copilotBridge` so payloads fired while this lazy-loaded drawer is mounting
  // are drained immediately with zero dropped screenshots or prompts.
  useEffect(() => {
    const applyAskPayload = (detail: CopilotAskPayload) => {
      if (!detail) return;
      if (detail.autoSend) {
        sendCopilotTurn(
          detail.prompt || t('vnc_ask_ai_default_prompt'),
          detail.attachment ? [detail.attachment] : undefined
        );
      } else {
        if (detail.prompt) setInput(detail.prompt);
        if (detail.attachment) {
          setAttachments((prev) => [...prev, detail.attachment!]);
        }
        setTimeout(() => textareaRef.current?.focus(), 80);
      }
    };

    const unregister = registerCopilotAskReceiver(applyAskPayload);

    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent).detail as
        | (CopilotAskPayload & { __handledByBridge?: boolean })
        | undefined;
      if (!detail || detail.__handledByBridge) return;
      applyAskPayload(detail);
    };
    window.addEventListener(COPILOT_ASK_EVENT, handler);
    return () => {
      unregister();
      window.removeEventListener(COPILOT_ASK_EVENT, handler);
    };
  }, [sendCopilotTurn, t]);

  const [isDragOverCopilot, setIsDragOverCopilot] = useState(false);
  const copilotHtmlDragCounterRef = useRef(0);

  const applyCopilotAttachmentSummary = useCallback(
    (summary: AttachmentLoadSummary) => {
      if (summary.attachments.length > 0) {
        setAttachments((prev) => [...prev, ...summary.attachments]);
        setTimeout(() => textareaRef.current?.focus(), 40);
      }
      if (summary.skippedTooLarge > 0) {
        showToast(t('ai_attachment_too_large'));
      } else if (summary.skippedDirectories > 0) {
        showToast(t('ai_attach_directory_unsupported'));
      } else if (summary.skippedLegacyOffice > 0) {
        showToast(t('ai_attach_legacy_office_unsupported'));
      } else if (summary.skippedBinary > 0) {
        showToast(t('ai_attach_unsupported_binary'));
      } else if (summary.failed > 0 && summary.attachments.length === 0) {
        showToast(t('ai_attach_read_failed'));
      }
    },
    [showToast, t]
  );

  const handleCopilotAttachFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      void loadBrowserFilesAsAiAttachments(files).then(applyCopilotAttachmentSummary);
    },
    [applyCopilotAttachmentSummary]
  );

  const handleCopilotDropPathsRef = useRef<(paths: string[]) => void>(() => {});
  handleCopilotDropPathsRef.current = (paths: string[]) => {
    if (paths.length === 0) return;
    void loadLocalPathsAsAiAttachments(paths).then(applyCopilotAttachmentSummary);
  };

  useEffect(() => {
    if (!isOpen) {
      setIsDragOverCopilot(false);
      return;
    }
    return subscribeNativeDropZone('copilot-ai', 'copilot', {
      onHoverChange: (active) => setIsDragOverCopilot(active),
      onDropPaths: (paths) => {
        setIsDragOverCopilot(false);
        handleCopilotDropPathsRef.current(paths);
      },
    });
  }, [isOpen]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    handleCopilotAttachFiles(files);
    e.target.value = '';
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = extractClipboardFiles(e.clipboardData);
    if (pastedFiles.length > 0) {
      e.preventDefault();
      handleCopilotAttachFiles(pastedFiles);
    }
  };

  const toggleTools = () => {
    const next = !toolsOn;
    setToolsOn(next);
    setAiToolsEnabled(next);
  };

  const toggleKb = () => {
    const cur = getKbConfig();
    const next = !kbOn;
    setKbOn(next);
    saveKbConfig({ ...cur, enabled: next });
  };

  const handleExportPostMortem = async () => {
    const nowIso = new Date().toISOString();
    const hostHeader = activeSession
      ? `${activeSession.name} (${activeSession.type.toUpperCase()}${
          activeSession.host ? ` - ${activeSession.host}` : ''
        })`
      : 'Local Workstation';
    const ctxSnapshot = buildTerminalContextText();

    const lines: string[] = [
      `# Atermio Operations & Incident Post-Mortem Report`,
      ``,
      `- **Generated At**: ${nowIso}`,
      `- **Target Environment**: ${hostHeader}`,
      `- **Approval Policy**: ${approvalMode.toUpperCase()}`,
      `- **AI Model**: ${aiConfig.model || 'gpt-6.3-astra'}`,
      ``,
      `## 1. Diagnostic Conversation & Action Timeline`,
      ``,
    ];

    for (const m of messages) {
      const ts = new Date(m.timestamp).toLocaleTimeString();
      const speaker = m.role === 'user' ? 'Operator' : 'AI Copilot';
      lines.push(`### [${ts}] ${speaker}`);
      if (m.kbHits && m.kbHits.length > 0) {
        lines.push(`> Knowledge Base Referenced: ${m.kbHits.join(', ')}`);
      }
      if (m.commandSteps && m.commandSteps.length > 0) {
        lines.push(
          `> Command Approval & Execution Log: ${m.commandSteps
            .map(
              (cs) =>
                `\`${cs.command}\` [${cs.approval_state} -> ${cs.exec_state}${
                  cs.exit_code !== undefined ? `, exit=${cs.exit_code}` : ''
                }]`
            )
            .join('; ')}`
        );
      }
      if (m.toolSteps && m.toolSteps.length > 0) {
        lines.push(
          `> Tool Approval Trace: ${m.toolSteps
            .map((s) => `${s.tool_name} [${s.approval_state} -> ${s.exec_state}]`)
            .join(', ')}`
        );
      }
      lines.push('');
      lines.push(m.content);
      lines.push('');
    }

    lines.push(`## 2. Terminal Context Snapshot`);
    lines.push('```text');
    lines.push(ctxSnapshot.slice(-8000));
    lines.push('```');
    lines.push('');

    const res = await exportTextFileWithDialog({
      content: lines.join('\n'),
      defaultName: `postmortem_${nowIso.slice(0, 10)}_${activeSession?.name || 'session'}`,
      extension: 'md',
      title: t('copilot_export_postmortem'),
      filter: 'Markdown (*.md)|*.md|All Files (*.*)|*.*',
      mimeType: 'text/markdown;charset=utf-8',
    });
    if (res.status === 'saved') {
      showToast(t('copilot_postmortem_saved'));
    }
  };

  const renderCommandStepsPanel = (steps: CopilotCommandStep[], isLiveStream: boolean) => {
    if (!steps || steps.length === 0) return null;
    const hasPendingApproval = steps.some((s) => s.approval_state === 'waiting_approval');
    const allAutoApproved = steps.every(
      (s) =>
        s.approval_state === 'auto_approved_safe' || s.approval_state === 'auto_approved_full'
    );

    return (
      <div
        className={`mb-3 rounded-xl border p-2.5 space-y-2 ${
          hasPendingApproval
            ? 'border-amber-500/50 bg-amber-950/20 shadow-md shadow-amber-950/20'
            : 'border-indigo-500/35 bg-[#080f1f]'
        }`}
      >
        <div className="flex items-center justify-between gap-2 text-[11px] font-semibold">
          <div className="flex items-center gap-1.5 text-indigo-200">
            <Terminal className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            <span>
              {isLiveStream
                ? t('copilot_cmd_panel_live')
                : hasPendingApproval
                ? t('copilot_pending_cmd_header')
                : allAutoApproved
                ? t('copilot_auto_executed_header')
                : t('copilot_cmd_panel_title')}
            </span>
          </div>
          <span className="px-1.5 py-0.2 rounded bg-slate-900 border border-slate-700/80 text-[10px] font-mono text-slate-300">
            {steps.length}
          </span>
        </div>

        {steps.map((step) => {
          const isWaiting = step.approval_state === 'waiting_approval';
          const isRejected = step.approval_state === 'rejected';
          const isRunning = step.exec_state === 'running';
          const isError = step.exec_state === 'error';
          const isExpanded =
            expandedCmdStepIds[step.step_id] ?? (isLiveStream || steps.length === 1);

          return (
            <div
              key={step.step_id}
              className={`rounded-lg border p-2.5 space-y-1.5 text-[11px] ${
                isWaiting
                  ? 'bg-[#12131f] border-amber-500/50'
                  : isRejected
                  ? 'bg-slate-950/60 border-slate-800 text-slate-400'
                  : isError
                  ? 'bg-rose-950/20 border-rose-600/40'
                  : 'bg-[#060a14] border-slate-800/90'
              }`}
            >
              {/* Top Row: Approval Status + Risk Badge */}
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5">
                  {isWaiting ? (
                    <Clock className="w-3.5 h-3.5 text-amber-400 animate-pulse shrink-0" />
                  ) : isRunning ? (
                    <Loader2 className="w-3.5 h-3.5 text-indigo-400 animate-spin shrink-0" />
                  ) : isRejected ? (
                    <XCircle className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  ) : isError ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                  ) : (
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  )}
                  <span
                    className={`font-semibold ${
                      isWaiting
                        ? 'text-amber-300'
                        : isRejected
                        ? 'text-slate-400'
                        : step.approval_state === 'auto_approved_full'
                        ? 'text-emerald-300'
                        : step.approval_state === 'auto_approved_safe'
                        ? 'text-sky-300'
                        : 'text-indigo-300'
                    }`}
                  >
                    {isWaiting
                      ? t('copilot_pending_cmd_header')
                      : isRejected
                      ? t('copilot_cmd_rejected')
                      : step.approval_state === 'auto_approved_full'
                      ? t('copilot_cmd_auto_approved_full')
                      : step.approval_state === 'auto_approved_safe'
                      ? t('copilot_cmd_auto_approved_safe')
                      : t('copilot_cmd_manual_approved')}
                  </span>
                </div>

                {/* Command Risk Badge */}
                <span
                  title={step.risk_reason || ''}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] border ${
                    step.risk_level === 'critical'
                      ? 'bg-rose-950/80 border-rose-600/50 text-rose-300'
                      : step.risk_level === 'warning'
                      ? 'bg-amber-950/80 border-amber-600/50 text-amber-300'
                      : 'bg-emerald-950/60 border-emerald-700/40 text-emerald-300'
                  }`}
                >
                  <span>
                    {step.risk_level === 'critical'
                      ? t('copilot_risk_critical_badge')
                      : step.risk_level === 'warning'
                      ? t('copilot_risk_warning_badge')
                      : t('copilot_risk_safe_badge')}
                  </span>
                </span>
              </div>

              {/* Command Line Box */}
              <div className="rounded-md bg-slate-950 border border-slate-800/90 px-2.5 py-1.5 font-mono text-xs text-cyan-200 overflow-x-auto whitespace-pre-wrap break-all">
                <span className="text-emerald-400 select-none mr-1.5">$</span>
                {highlightShellCommand(step.command)}
              </div>

              {/* Explanation & Risk Warning */}
              {step.explanation && (
                <div className="text-[11px] text-slate-400 leading-snug">{step.explanation}</div>
              )}
              {step.risk_reason && (
                <div className="text-[10px] text-amber-300 flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3 shrink-0 text-amber-400" />
                  <span>
                    {t('risk_tip_label')}
                    {step.risk_reason}
                  </span>
                </div>
              )}

              {/* Bottom Action Bar: Approve/Reject Buttons OR Execution Metrics + Output Toggle */}
              <div className="flex items-center justify-between gap-2 pt-0.5 flex-wrap">
                <div className="flex items-center gap-2 text-[10px] text-slate-400 font-mono">
                  {isRunning && <span className="text-indigo-300">{t('copilot_cmd_executing')}</span>}
                  {step.exit_code !== undefined && (
                    <span
                      className={
                        step.exit_code === 0 ? 'text-emerald-400' : 'text-rose-400 font-semibold'
                      }
                    >
                      {t('copilot_cmd_exit_code')}: {step.exit_code}
                    </span>
                  )}
                  {step.duration_ms !== undefined && <span>{step.duration_ms}ms</span>}
                </div>

                <div className="flex items-center gap-1.5">
                  {isLiveStream && isWaiting && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleResolveCmdStepApproval(step.step_id, true)}
                        className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-[11px] shadow-xs transition-colors cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                        <span>{t('copilot_approve_btn')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleResolveCmdStepApproval(step.step_id, false)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-800 hover:bg-rose-950/70 border border-slate-700 text-slate-300 hover:text-rose-300 text-[11px] transition-colors cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                        <span>{t('copilot_reject_btn')}</span>
                      </button>
                    </>
                  )}

                  {(step.exec_state === 'completed' || step.exec_state === 'error') && (
                    <button
                      type="button"
                      onClick={() => toggleCmdStepOutput(step.step_id)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-[10px] text-slate-300 cursor-pointer"
                    >
                      {isExpanded ? (
                        <>
                          <ChevronUp className="w-3 h-3" />
                          <span>{t('copilot_hide_output')}</span>
                        </>
                      ) : (
                        <>
                          <ChevronDown className="w-3 h-3" />
                          <span>{t('copilot_view_output')}</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>

              {/* Command Execution Output */}
              {isExpanded && (step.exec_state === 'completed' || step.exec_state === 'error') && (
                <div className="mt-1 p-2 rounded-md bg-[#04070e] border border-slate-800/80 text-[11px] font-mono max-h-44 overflow-auto">
                  {step.output && step.output.trim()
                    ? renderTerminalColorizedOutput(step.output, false, undefined, step.command)
                    : <span className="text-slate-500">{t('copilot_cmd_no_output')}</span>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const renderToolStepsTimeline = (steps: CopilotToolStep[], isLiveStream: boolean) => {
    if (!steps || steps.length === 0) return null;
    return (
      <div className="mb-2.5 rounded-xl border border-slate-800/90 bg-[#080e1b] p-2.5 space-y-1.5">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
          <Wrench className="w-3 h-3 text-sky-400" />
          <span>{t('copilot_approval_trace_title')}</span>
        </div>
        {steps.map((step) => {
          const isWaiting = step.approval_state === 'waiting_approval';
          const isRejected = step.approval_state === 'rejected';
          const isRunning = step.exec_state === 'running';
          return (
            <div
              key={step.step_id}
              className={`rounded-lg px-2.5 py-1.5 border text-[11px] space-y-1 ${
                isWaiting
                  ? 'bg-amber-950/30 border-amber-500/45 text-amber-200'
                  : isRejected
                  ? 'bg-slate-900/70 border-slate-800 text-slate-400'
                  : 'bg-slate-900/75 border-slate-800/90 text-slate-200'
              }`}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 min-w-0">
                  {isWaiting ? (
                    <Clock className="w-3 h-3 text-amber-400 animate-pulse shrink-0" />
                  ) : isRunning ? (
                    <Loader2 className="w-3 h-3 text-sky-400 animate-spin shrink-0" />
                  ) : isRejected ? (
                    <XCircle className="w-3 h-3 text-rose-400 shrink-0" />
                  ) : (
                    <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                  )}
                  <code className="font-mono text-[11px] text-cyan-300 font-semibold truncate">
                    {step.tool_name}
                  </code>
                </div>

                {/* Approval Badge */}
                <span
                  className={`px-1.5 py-0.2 rounded text-[10px] border ${
                    isWaiting
                      ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                      : isRejected
                      ? 'bg-rose-500/15 border-rose-500/35 text-rose-300'
                      : step.approval_state === 'manual_approved'
                      ? 'bg-indigo-500/20 border-indigo-500/40 text-indigo-300'
                      : step.approval_state === 'auto_approved_full'
                      ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                      : 'bg-sky-500/15 border-sky-500/35 text-sky-300'
                  }`}
                >
                  {isWaiting
                    ? step.approval_mode === 'safe'
                      ? t('copilot_tool_waiting_unsafe')
                      : t('copilot_tool_waiting')
                    : isRejected
                    ? t('copilot_tool_rejected')
                    : step.approval_state === 'manual_approved'
                    ? t('copilot_tool_manual_approved')
                    : step.approval_state === 'auto_approved_full'
                    ? t('copilot_tool_auto_full')
                    : t('copilot_tool_auto_safe')}
                </span>
              </div>

              {step.args_summary && (
                <div className="font-mono text-[10px] text-slate-400 truncate">
                  {step.args_summary}
                </div>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] text-slate-400">
                  {isRunning
                    ? t('copilot_tool_running')
                    : step.exec_state === 'completed'
                    ? `${t('copilot_tool_done')}${
                        step.duration_ms !== undefined ? ` · ${step.duration_ms}ms` : ''
                      }`
                    : ''}
                </span>

                {isLiveStream && isWaiting && (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleResolveToolApproval(step.step_id, true)}
                      className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-[10px] cursor-pointer"
                    >
                      <Check className="w-2.5 h-2.5" />
                      <span>{t('copilot_approve_btn')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResolveToolApproval(step.step_id, false)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-rose-950/60 border border-slate-700 text-slate-300 hover:text-rose-300 text-[10px] cursor-pointer"
                    >
                      <X className="w-2.5 h-2.5" />
                      <span>{t('copilot_reject_btn')}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  if (!isOpen) return null;

  const isRunnableSession =
    !activeSession || ['local', 'ssh', 'telnet', 'serial'].includes(activeSession.type);

  return (
    <aside
      data-drop-zone="copilot-ai"
      data-drop-zone-id="copilot"
      data-drop-active={isOpen ? 'true' : 'false'}
      data-drop-priority="25"
      style={{ width: `${drawerWidth}px` }}
      className="shrink-0 h-full flex flex-col border-l border-slate-800/80 bg-[#0c1220] text-slate-200 select-text relative z-30 shadow-2xl"
      onDragEnter={(e) => {
        if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          copilotHtmlDragCounterRef.current += 1;
          setIsDragOverCopilot(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!isDragOverCopilot) setIsDragOverCopilot(true);
        }
      }}
      onDragLeave={() => {
        copilotHtmlDragCounterRef.current = Math.max(0, copilotHtmlDragCounterRef.current - 1);
        if (copilotHtmlDragCounterRef.current === 0) {
          setIsDragOverCopilot(false);
        }
      }}
      onDrop={(e) => {
        copilotHtmlDragCounterRef.current = 0;
        setIsDragOverCopilot(false);
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          handleCopilotAttachFiles(Array.from(e.dataTransfer.files));
        }
      }}
    >
      {isDragOverCopilot && (
        <div className="pointer-events-none absolute inset-0 z-50 border-2 border-dashed border-indigo-400 bg-indigo-500/12 backdrop-blur-[1px] flex items-center justify-center animate-fade-in">
          <div className="px-4 py-2.5 rounded-xl bg-slate-900/95 border border-indigo-400/50 text-indigo-200 font-medium text-xs shadow-2xl flex items-center gap-2 whitespace-nowrap">
            <Paperclip className="w-4 h-4 text-indigo-400 shrink-0" />
            <span>{t('copilot_drag_attach_ai')}</span>
          </div>
        </div>
      )}
      {/* Left-Edge Interactive Width Resizer Handle */}
      <div
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={handleResizePointerDown}
        onDoubleClick={handleResetDrawerWidth}
        title={t('copilot_resize_tip')}
        className="absolute -left-1 top-0 bottom-0 w-2 z-40 cursor-col-resize group select-none"
      >
        <div className="w-[2px] h-full mx-auto bg-transparent group-hover:bg-indigo-500/80 group-active:bg-indigo-400 transition-colors" />
      </div>

      {/* Drawer Header */}
      <div className="px-4 py-3 border-b border-slate-800/80 bg-slate-950/70 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="p-1.5 rounded-xl bg-gradient-to-br from-indigo-500/25 to-sky-500/25 border border-indigo-500/40 text-indigo-300">
            <Bot className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-white truncate">{t('copilot_title')}</h3>
            <p className="text-[11px] text-slate-400 truncate">{t('copilot_subtitle')}</p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              if (messages.length < 4) return;
              const keepCount = messages.length >= 6 ? 4 : 2;
              const earlier = messages.slice(0, -keepCount);
              const recent = messages.slice(-keepCount);
              const digestMsg: CopilotChatMessage = {
                id: `compact-${Date.now()}`,
                role: 'assistant',
                content: buildCompactCopilotDigestText(earlier, lang),
                timestamp: Date.now(),
              };
              setMessages([digestMsg, ...recent]);
              showToast(
                t('copilot_compacted_toast').replace('{count}', String(earlier.length))
              );
            }}
            disabled={messages.length < 4 || isThinking}
            className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-300 hover:bg-slate-800/80 disabled:opacity-35 transition-colors cursor-pointer"
            title={
              messages.length < 4
                ? t('copilot_compact_history_need_more').replace('{count}', String(messages.length))
                : t('copilot_compact_history_tip')
            }
          >
            <ListCollapse className="w-4 h-4" />
          </button>
          <button
            onClick={handleExportPostMortem}
            disabled={messages.length === 0}
            className="p-1.5 rounded-lg text-slate-400 hover:text-sky-300 hover:bg-slate-800/80 disabled:opacity-35 transition-colors cursor-pointer"
            title={t('copilot_export_postmortem_tip')}
          >
            <FileDown className="w-4 h-4" />
          </button>
          <button
            onClick={() => setMessages([])}
            disabled={messages.length === 0}
            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-slate-800/80 disabled:opacity-35 transition-colors cursor-pointer"
            title={t('copilot_clear_chat')}
          >
            <Trash2 className="w-4 h-4" />
          </button>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer"
            title={t('close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Context, Synchronized Approval Rules & Ecosystem Bar */}
      <div className="px-3.5 py-2 border-b border-slate-800/80 bg-slate-900/45 space-y-1.5 text-[11px]">
        <div className="flex items-center justify-between gap-1.5 flex-wrap">
          <div className="flex items-center rounded-lg bg-slate-950 p-0.5 border border-slate-800/90">
            <button
              onClick={() => setContextScope('active')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                contextScope === 'active'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Terminal className="w-3 h-3" />
              {t('copilot_ctx_active')}
            </button>
            {visiblePaneSnapshots.length > 1 && (
              <button
                onClick={() => setContextScope('all_panes')}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                  contextScope === 'all_panes'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Layers className="w-3 h-3" />
                {t('copilot_ctx_all_panes', { count: visiblePaneSnapshots.length })}
              </button>
            )}
          </div>

          <div className="flex items-center gap-1">
            <button
              onClick={toggleKb}
              onContextMenu={(e) => {
                e.preventDefault();
                onOpenSettingsTab?.('kb');
              }}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border transition-colors cursor-pointer ${
                kbOn
                  ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }`}
              title={t('kb_enable_desc')}
            >
              <BookOpen className="w-3 h-3" />
              KB
            </button>
            <button
              onClick={toggleTools}
              onContextMenu={(e) => {
                e.preventDefault();
                onOpenSettingsTab?.('mcp');
              }}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border transition-colors cursor-pointer ${
                toolsOn
                  ? 'bg-sky-500/15 border-sky-500/35 text-sky-300'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }`}
              title={t('ai_tools_tip')}
            >
              <Wrench className="w-3 h-3" />
              {t('ai_tools_label')}
            </button>
          </div>
        </div>

        {/* Synchronized Global Approval Policy Bar (Manual / Safe Auto / Full Auto) */}
        <div className="flex items-center gap-2 rounded-lg bg-slate-950/90 border border-slate-800/90 px-2.5 py-1">
          <span className="text-[10px] text-slate-400 font-medium shrink-0">{t('approval_label')}:</span>
          <div className="inline-flex items-center gap-1 bg-slate-900/75 p-0.5 rounded-md border border-slate-800/80">
            <button
              type="button"
              onClick={() => handleSetApprovalRule('manual')}
              className={`px-2 py-0.5 rounded text-[10px] transition-all cursor-pointer ${
                approvalMode === 'manual'
                  ? 'bg-slate-700 text-white font-semibold shadow-xs'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
              title={t('mode_manual_title')}
            >
              {t('approval_manual_short')}
            </button>
            <button
              type="button"
              onClick={() => handleSetApprovalRule('safe')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] transition-all cursor-pointer ${
                approvalMode === 'safe'
                  ? 'bg-blue-600 text-white font-semibold shadow-xs'
                  : 'text-slate-400 hover:text-blue-300'
              }`}
              title={t('mode_safe_title')}
            >
              <ShieldCheck className="w-2.5 h-2.5 text-blue-200" />
              <span>{t('approval_safe_short')}</span>
            </button>
            <button
              type="button"
              onClick={() => handleSetApprovalRule('full')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] transition-all cursor-pointer ${
                approvalMode === 'full'
                  ? 'bg-emerald-600 text-white font-semibold shadow-xs'
                  : 'text-slate-400 hover:text-emerald-300'
              }`}
              title={t('mode_full_title')}
            >
              <ShieldAlert className="w-2.5 h-2.5 text-emerald-200" />
              <span>{t('approval_full_short')}</span>
            </button>
          </div>
        </div>
      </div>

      {toastText && (
        <div className="mx-3 mt-2 px-3 py-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-xs flex items-center gap-1.5">
          <Check className="w-3.5 h-3.5 shrink-0" />
          <span>{toastText}</span>
        </div>
      )}

      {/* Conversation Stream */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto px-3.5 py-3 space-y-3">
        {messages.length === 0 && !isThinking ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-3 py-6">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-indigo-500/20 to-sky-500/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400 mb-3">
              <Sparkles className="w-6 h-6" />
            </div>
            <h4 className="text-sm font-semibold text-white mb-1.5">
              {t('copilot_empty_title')}
            </h4>
            <p className="text-xs text-slate-400 leading-relaxed mb-5">
              {t('copilot_empty_desc')}
            </p>
            <div className="w-full space-y-2">
              {[
                t('copilot_quick_diagnose'),
                t('copilot_quick_kb'),
                ...(visiblePaneSnapshots.length > 1 ? [t('copilot_quick_compare')] : []),
              ].map((q, idx) => (
                <button
                  key={idx}
                  onClick={() => {
                    if (idx === 2) setContextScope('all_panes');
                    sendCopilotTurn(q);
                  }}
                  className="w-full text-left px-3 py-2 rounded-xl bg-slate-900/70 hover:bg-slate-800/90 border border-slate-800/90 hover:border-indigo-500/40 text-xs text-slate-300 transition-all flex items-center justify-between cursor-pointer"
                >
                  <span className="truncate">{q}</span>
                  <Send className="w-3 h-3 text-indigo-400 shrink-0 ml-2" />
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) => (
            <div
              key={m.id}
              className={`rounded-2xl p-3 text-xs border ${
                m.role === 'user'
                  ? 'bg-indigo-600/15 border-indigo-500/30 ml-5 text-slate-100'
                  : 'bg-slate-900/65 border-slate-800/90 mr-1 text-slate-200'
              }`}
            >
              {/* Target Session Pills (single `@` target or multi-session batch badges) */}
              {m.targetLabels && m.targetLabels.length > 0 && (
                <div className="flex flex-wrap gap-1 mb-2">
                  {m.targetLabels.map((lbl, tIdx) => (
                    <span
                      key={`tg-${tIdx}`}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 font-mono"
                    >
                      <AtSign className="w-2.5 h-2.5 shrink-0" />
                      <span className="truncate max-w-[180px]">{lbl}</span>
                    </span>
                  ))}
                </div>
              )}

              {/* Badges for Skill & Knowledge Base */}
              {(m.matchedSkill || (m.kbHits && m.kbHits.length > 0)) && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {m.matchedSkill && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] bg-violet-500/15 border border-violet-500/35 text-violet-300">
                      <Zap className="w-2.5 h-2.5" />
                      {m.matchedSkill}
                    </span>
                  )}
                  {m.kbHits?.map((hit, idx) => (
                    <span
                      key={`kb-${idx}`}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] bg-emerald-500/15 border border-emerald-500/35 text-emerald-300"
                    >
                      <BookOpen className="w-2.5 h-2.5" />
                      {t('kb_hits_badge')}: {hit}
                    </span>
                  ))}
                </div>
              )}

              {/* Persisted Command Approval & Auto-Executed Commands Panel */}
              {m.commandSteps &&
                m.commandSteps.length > 0 &&
                renderCommandStepsPanel(m.commandSteps, false)}

              {/* Persisted Tool Approval & Execution Timeline */}
              {m.toolSteps && m.toolSteps.length > 0
                ? renderToolStepsTimeline(m.toolSteps, false)
                : m.usedTools &&
                  m.usedTools.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 mb-2">
                      {m.usedTools.map((tl, idx) => (
                        <span
                          key={`tl-${idx}`}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] bg-sky-500/15 border border-sky-500/35 text-sky-300 font-mono"
                        >
                          <Wrench className="w-2.5 h-2.5" />
                          {tl}
                        </span>
                      ))}
                    </div>
                  )}

              {/* User Attachments Preview */}
              {m.attachments && m.attachments.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                  {m.attachments.map((att) =>
                    att.kind === 'image' ? (
                      <img
                        key={att.id}
                        src={att.content}
                        alt={att.name}
                        title={`${att.name} · ${t('attachment_click_zoom')}`}
                        onClick={() =>
                          setLightboxImage({
                            src: att.content,
                            name: att.name,
                            sizeBytes: att.sizeBytes,
                          })
                        }
                        className="max-h-32 rounded-lg border border-slate-700/80 hover:border-indigo-400/70 object-contain cursor-zoom-in transition-colors"
                      />
                    ) : (
                      <span
                        key={att.id}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-950/80 border border-slate-800 text-[11px] text-slate-300"
                      >
                        <FileText className="w-3 h-3 text-sky-400" />
                        {att.name}
                      </span>
                    )
                  )}
                </div>
              )}

              {/* Full GitHub-Flavored Markdown & Approval-Hooked Code Blocks */}
              {m.batchResults && m.batchResults.length > 0 ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-indigo-200">
                    <span className="flex items-center gap-1.5">
                      <Server className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      <span>{m.content}</span>
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    {m.batchResults.map((run) => {
                      const runKey = `${m.id}:${run.requestId}`;
                      const isExpanded = expandedBatchKeys[runKey] ?? true;
                      return (
                        <div
                          key={run.requestId}
                          className={`rounded-xl border overflow-hidden ${
                            run.status === 'error'
                              ? 'border-rose-500/40 bg-rose-950/15'
                              : run.status === 'cancelled'
                              ? 'border-amber-500/35 bg-amber-950/10'
                              : 'border-slate-800/90 bg-[#070d1b]'
                          }`}
                        >
                          <div className="px-2.5 py-1.5 flex items-center justify-between gap-2 bg-slate-950/60 border-b border-slate-800/70">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedBatchKeys((prev) => ({
                                  ...prev,
                                  [runKey]: !isExpanded,
                                }))
                              }
                              className="flex items-center gap-1.5 min-w-0 text-left cursor-pointer"
                            >
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  run.isOpen ? 'bg-emerald-400' : 'bg-slate-500'
                                }`}
                              />
                              <span className="font-mono font-semibold text-[11px] text-slate-100 truncate">
                                {run.sessionName}
                              </span>
                              {run.host && !run.sessionName.includes(run.host) && (
                                <span className="font-mono text-[10px] text-slate-400 truncate">
                                  @{run.host}
                                </span>
                              )}
                              <span
                                className={`px-1.5 py-0 rounded text-[9px] border shrink-0 ${
                                  run.status === 'completed'
                                    ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                                    : run.status === 'error'
                                    ? 'bg-rose-500/15 border-rose-500/35 text-rose-300'
                                    : 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                                }`}
                              >
                                {run.status === 'completed'
                                  ? t('copilot_batch_status_ok')
                                  : run.status === 'error'
                                  ? t('copilot_batch_status_error')
                                  : t('copilot_batch_status_cancelled')}
                              </span>
                            </button>

                            <div className="flex items-center gap-1 shrink-0">
                              {onOpenTargetSession && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onOpenTargetSession({
                                      id: run.targetId,
                                      savedId: run.savedId,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-[10px] text-sky-300 cursor-pointer"
                                >
                                  <ExternalLink className="w-2.5 h-2.5" />
                                  <span>
                                    {run.isOpen
                                      ? t('copilot_batch_switch_tab_btn')
                                      : t('copilot_batch_open_tab_btn')}
                                  </span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedBatchKeys((prev) => ({
                                    ...prev,
                                    [runKey]: !isExpanded,
                                  }))
                                }
                                className="p-0.5 text-slate-400 hover:text-white cursor-pointer"
                              >
                                {isExpanded ? (
                                  <ChevronUp className="w-3 h-3" />
                                ) : (
                                  <ChevronDown className="w-3 h-3" />
                                )}
                              </button>
                            </div>
                          </div>

                          {isExpanded && (
                            <div className="p-2.5 space-y-2">
                              {run.commandSteps &&
                                run.commandSteps.length > 0 &&
                                renderCommandStepsPanel(run.commandSteps, false)}
                              {run.toolSteps &&
                                run.toolSteps.length > 0 &&
                                renderToolStepsTimeline(run.toolSteps, false)}
                              {run.error ? (
                                <div className="text-[11px] text-rose-300 font-mono">
                                  {run.error}
                                </div>
                              ) : (
                                <MarkdownRenderer
                                  content={run.reply}
                                  renderCodeBlock={(codeBody, langTag, blockIdx) => {
                                    const cardKey = `${m.id}-${run.requestId}-code-${blockIdx}`;
                                    return (
                                      <CopilotCodeBlockCard
                                        cardKey={cardKey}
                                        codeBody={codeBody}
                                        langTag={langTag}
                                        isAssistant={true}
                                        isRunnableSession={run.isOpen}
                                        approvalMode={approvalMode}
                                        tracker={cmdTrackers[cardKey]}
                                        onStartRunWithApproval={handleStartRunWithApproval}
                                        onApprovePendingCmd={handleApprovePendingCmd}
                                        onRejectPendingCmd={handleRejectPendingCmd}
                                        onToggleOutput={handleToggleOutput}
                                        onInsertInTerminal={(cmd) =>
                                          onInsertInTerminal(cmd, run.targetId)
                                        }
                                        onOpenFileDiff={onOpenFileDiff}
                                      />
                                    );
                                  }}
                                />
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <MarkdownRenderer
                  content={m.content}
                  renderCodeBlock={(codeBody, langTag, blockIdx) => {
                    const cardKey = `${m.id}-code-${blockIdx}`;
                    return (
                      <CopilotCodeBlockCard
                        cardKey={cardKey}
                        codeBody={codeBody}
                        langTag={langTag}
                        isAssistant={m.role === 'assistant'}
                        isRunnableSession={
                          m.targetSessionId
                            ? m.targetSessionId === activeSession?.id && isRunnableSession
                            : isRunnableSession
                        }
                        approvalMode={approvalMode}
                        tracker={cmdTrackers[cardKey]}
                        onStartRunWithApproval={handleStartRunWithApproval}
                        onApprovePendingCmd={handleApprovePendingCmd}
                        onRejectPendingCmd={handleRejectPendingCmd}
                        onToggleOutput={handleToggleOutput}
                        onInsertInTerminal={(cmd) =>
                          onInsertInTerminal(cmd, m.targetSessionId)
                        }
                        onOpenFileDiff={onOpenFileDiff}
                      />
                    );
                  }}
                />
              )}

              {/* Staged Side-by-Side File Diff Cards */}
              {m.proposedFileEdits && m.proposedFileEdits.length > 0 && (
                <div className="mt-3 space-y-2">
                  {m.proposedFileEdits.map((ed, idx) => (
                    <div
                      key={idx}
                      className="p-2.5 rounded-xl bg-indigo-950/35 border border-indigo-500/40 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold text-indigo-300 flex items-center gap-1">
                          <FileDiff className="w-3.5 h-3.5 shrink-0" />
                          <span>{t('copilot_staged_edit_title')}</span>
                        </div>
                        <div className="font-mono text-[11px] text-white truncate mt-0.5">
                          {ed.path}
                        </div>
                        {ed.description && (
                          <div className="text-[10px] text-slate-400 truncate">
                            {ed.description}
                          </div>
                        )}
                      </div>
                      <button
                        onClick={() => onOpenFileDiff(ed)}
                        className="shrink-0 px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium transition-colors cursor-pointer"
                      >
                        {t('copilot_review_diff_btn')}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))
        )}

        {/* Live Thinking, Streaming Markdown, Multi-Host Batch Cards & Real-Time Approval */}
        {isThinking && (
          <div className="rounded-2xl p-3 bg-slate-900/65 border border-slate-800/90 text-xs space-y-2">
            {liveBatchRuns.length > 0 ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-indigo-300 font-medium">
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span>
                    {t('copilot_batch_running_header')
                      .replace('{count}', String(liveBatchRuns.length))
                      .replace(
                        '{done}',
                        String(liveBatchRuns.filter((r) => r.status !== 'running').length)
                      )}
                  </span>
                </div>
                {liveBatchRuns.map((run) => (
                  <div
                    key={run.requestId}
                    className="rounded-xl border border-slate-800/90 bg-[#070d1b] p-2.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {run.status === 'running' ? (
                          <Loader2 className="w-3 h-3 text-indigo-400 animate-spin shrink-0" />
                        ) : run.status === 'completed' ? (
                          <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                        ) : (
                          <XCircle className="w-3 h-3 text-rose-400 shrink-0" />
                        )}
                        <span className="font-mono font-semibold text-[11px] text-white truncate">
                          {run.sessionName}
                        </span>
                        {run.host && !run.sessionName.includes(run.host) && (
                          <span className="font-mono text-[10px] text-slate-400 truncate">
                            @{run.host}
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] px-1.5 py-0 rounded bg-slate-900 border border-slate-700/80 text-slate-300">
                        {run.status === 'running'
                          ? t('copilot_batch_status_running')
                          : run.status === 'completed'
                          ? t('copilot_batch_status_ok')
                          : run.status === 'cancelled'
                          ? t('copilot_batch_status_cancelled')
                          : t('copilot_batch_status_error')}
                      </span>
                    </div>
                    {run.commandSteps &&
                      run.commandSteps.length > 0 &&
                      renderCommandStepsPanel(run.commandSteps, true)}
                    {run.toolSteps &&
                      run.toolSteps.length > 0 &&
                      renderToolStepsTimeline(run.toolSteps, true)}
                    {run.reply && (
                      <div className="select-text text-[11px]">
                        <MarkdownRenderer content={run.reply} />
                      </div>
                    )}
                    {run.error && (
                      <div className="text-[11px] text-rose-300 font-mono">{run.error}</div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <>
                {liveCmdSteps.length > 0 && renderCommandStepsPanel(liveCmdSteps, true)}
                {liveToolSteps.length > 0 && renderToolStepsTimeline(liveToolSteps, true)}
                {liveStreamReply && (
                  <div className="select-text">
                    <MarkdownRenderer content={liveStreamReply} />
                  </div>
                )}
                <div className="text-slate-400 flex items-center gap-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400 shrink-0" />
                  <span>{liveStreamReply ? t('rec_ai_streaming') : t('copilot_thinking')}</span>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Composer */}
      <div className="p-3 border-t border-slate-800/80 bg-slate-950/80 relative">
        {/* `@` Inline Session Mention Autocomplete Popover */}
        {isAtMentionPopupVisible && !showTargetPicker && (
          <div className="absolute bottom-full left-3 right-3 mb-2 max-h-60 overflow-y-auto rounded-xl border border-indigo-500/40 bg-[#0c1220] shadow-2xl z-50 p-1.5 space-y-0.5">
            <div className="px-2 py-1 text-[10px] text-slate-400 border-b border-slate-800/80 mb-1 flex items-center justify-between">
              <span>{t('copilot_at_picker_title')}</span>
              <span className="font-mono text-indigo-300">Tab / Enter</span>
            </div>
            {visibleMentionTargets.map((item, idx) => {
              const isHighlighted = idx === selectedMentionIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelectedMentionIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyAtMentionTarget(item);
                  }}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-xs cursor-pointer transition-colors ${
                    isHighlighted
                      ? 'bg-indigo-600/25 border border-indigo-500/45 text-white'
                      : 'border border-transparent text-slate-200 hover:bg-slate-800/80'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        item.isOpen ? 'bg-emerald-400' : 'bg-slate-500'
                      }`}
                    />
                    <span className="font-medium truncate">{item.name}</span>
                    {item.host && !item.name.includes(item.host) && (
                      <span className="font-mono text-[10px] text-slate-400 truncate">
                        {item.host}
                      </span>
                    )}
                  </div>
                  <span
                    className={`px-1.5 py-0 rounded text-[9px] border shrink-0 ${
                      item.isOpen
                        ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                        : 'bg-slate-800 border-slate-700 text-slate-400'
                    }`}
                  >
                    {item.isOpen ? t('copilot_at_badge_open') : t('copilot_at_badge_saved')}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Explicit `@` Multi-Session Picker Popover (Open + Saved Unopened Sessions) */}
        {showTargetPicker && (
          <div
            ref={targetPickerRef}
            className="absolute bottom-full left-3 right-3 mb-2 max-h-72 flex flex-col rounded-xl border border-slate-700/90 bg-[#0c1220] shadow-2xl z-50 overflow-hidden"
          >
            <div className="px-2.5 py-2 border-b border-slate-800/90 flex items-center justify-between gap-2 bg-slate-950/70">
              <span className="text-[11px] font-semibold text-slate-200 flex items-center gap-1.5">
                <AtSign className="w-3.5 h-3.5 text-indigo-400" />
                <span>{t('copilot_at_picker_title')}</span>
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const openIds = targetCatalog.filter((x) => x.isOpen).map((x) => x.id);
                    setSelectedTargetIds(openIds);
                  }}
                  className="px-1.5 py-0.5 rounded border border-indigo-500/35 bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 text-[10px] cursor-pointer"
                >
                  {t('copilot_at_select_all_open')}
                </button>
                {selectedTargets.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSelectedTargetIds([])}
                    className="px-1.5 py-0.5 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-rose-300 text-[10px] cursor-pointer"
                  >
                    {t('copilot_at_clear_targets')}
                  </button>
                )}
              </div>
            </div>
            <div className="p-2 border-b border-slate-800/80">
              <input
                type="text"
                value={targetPickerSearch}
                onChange={(e) => setTargetPickerSearch(e.target.value)}
                placeholder={t('copilot_at_picker_search')}
                className="w-full px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 focus:border-indigo-500/60 outline-none text-[11px] text-slate-200 placeholder-slate-500"
              />
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-1.5 space-y-2 custom-scrollbar">
              {(() => {
                const filtered = filterCopilotTargets(targetCatalog, targetPickerSearch);
                const openList = filtered.filter((x) => x.isOpen);
                const savedList = filtered.filter((x) => !x.isOpen);
                if (filtered.length === 0) {
                  return (
                    <div className="py-4 text-center text-[11px] text-slate-500">
                      {t('copilot_at_no_matches')}
                    </div>
                  );
                }
                return (
                  <>
                    {openList.length > 0 && (
                      <div className="space-y-0.5">
                        <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-400/90">
                          {t('copilot_at_section_open')} ({openList.length})
                        </div>
                        {openList.map((item) => {
                          const checked = selectedTargetIdSet.has(item.id);
                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => toggleTargetSession(item)}
                              className={`w-full px-2 py-1.5 rounded-lg text-left text-[11px] flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                                checked
                                  ? 'bg-indigo-600/25 border border-indigo-500/50 text-white'
                                  : 'border border-transparent text-slate-300 hover:bg-slate-800/80'
                              }`}
                            >
                              <span className="flex items-center gap-2 min-w-0">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
                                <span className="font-medium truncate">{item.name}</span>
                                {item.host && !item.name.includes(item.host) && (
                                  <span className="font-mono text-[10px] text-slate-400 truncate">
                                    {item.host}
                                  </span>
                                )}
                              </span>
                              {checked && <Check className="w-3.5 h-3.5 text-indigo-300 shrink-0" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {savedList.length > 0 && (
                      <div className="space-y-0.5">
                        <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                          {t('copilot_at_section_saved')} ({savedList.length})
                        </div>
                        {savedList.map((item) => {
                          const checked = selectedTargetIdSet.has(item.id);
                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => toggleTargetSession(item)}
                              className={`w-full px-2 py-1.5 rounded-lg text-left text-[11px] flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                                checked
                                  ? 'bg-indigo-600/25 border border-indigo-500/50 text-white'
                                  : 'border border-transparent text-slate-300 hover:bg-slate-800/80'
                              }`}
                            >
                              <span className="flex items-center gap-2 min-w-0">
                                <span className="w-1.5 h-1.5 rounded-full bg-slate-500 shrink-0" />
                                <span className="font-medium truncate">{item.name}</span>
                                {item.host && !item.name.includes(item.host) && (
                                  <span className="font-mono text-[10px] text-slate-400 truncate">
                                    {item.host}
                                  </span>
                                )}
                              </span>
                              {checked && <Check className="w-3.5 h-3.5 text-indigo-300 shrink-0" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
            <div className="px-2.5 py-1.5 border-t border-slate-800/80 bg-slate-950/70 text-[10px] text-slate-400">
              {t('copilot_batch_no_cross_talk_hint')}
            </div>
          </div>
        )}

        {/* Pinned Multi-Session Target Capsules */}
        {selectedTargets.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 mb-2">
            {selectedTargets.length >= 2 && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-500/40 text-indigo-200 text-[10px] font-semibold">
                <Server className="w-2.5 h-2.5" />
                <span>
                  {t('copilot_batch_mode_pill').replace(
                    '{count}',
                    String(selectedTargets.length)
                  )}
                </span>
              </span>
            )}
            {selectedTargets.map((tg) => (
              <span
                key={tg.id}
                className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full bg-slate-900 border border-indigo-500/35 text-[10px] text-slate-200 font-mono max-w-[200px]"
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    tg.isOpen ? 'bg-emerald-400' : 'bg-slate-500'
                  }`}
                />
                <span className="truncate">{formatCopilotTargetLabel(tg)}</span>
                <button
                  type="button"
                  onClick={() => toggleTargetSession(tg)}
                  className="p-0.5 rounded-full hover:bg-slate-800 text-slate-400 hover:text-rose-300 cursor-pointer shrink-0"
                  aria-label={t('close')}
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </span>
            ))}
            <button
              type="button"
              onClick={() => setSelectedTargetIds([])}
              className="text-[10px] text-slate-400 hover:text-rose-300 px-1 cursor-pointer"
            >
              {t('copilot_at_clear_targets')}
            </button>
          </div>
        )}

        {isSkillsPopupVisible && (
          <div
            ref={skillsMenuRef}
            className="absolute bottom-full left-3 right-3 mb-2 max-h-56 overflow-y-auto rounded-xl border border-slate-700/90 bg-slate-950 shadow-2xl z-50 p-1.5 space-y-1"
          >
            {visibleSkills.map((s, idx) => {
              const loc = getLocalizedSkillText(s, lang);
              const isHighlighted = idx === selectedSkillIdx;
              return (
                <button
                  key={s.id}
                  type="button"
                  onMouseEnter={() => setSelectedSkillIdx(idx)}
                  onMouseDown={(e) => {
                    // Prevent textarea blur before selection completes
                    e.preventDefault();
                    applyCopilotSkill(s);
                  }}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-xs cursor-pointer transition-colors ${
                    isHighlighted
                      ? 'bg-indigo-600/25 border border-indigo-500/40'
                      : 'border border-transparent hover:bg-slate-800/90'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 truncate">
                        <span className="font-mono text-indigo-400 font-semibold mr-2">{s.slashCommand}</span>
                        <span className="text-slate-200 font-medium">{loc.name}</span>
                      </div>
                      <span className="text-[10px] text-slate-500 uppercase flex-shrink-0">{s.scope}</span>
                    </div>
                    <p className="text-[11px] text-slate-400 truncate mt-0.5">{loc.description}</p>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {attachments.map((att) => (
              <AttachmentChip
                key={att.id}
                attachment={att}
                onRemove={() =>
                  setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                }
              />
            ))}
          </div>
        )}
        {lightboxImage && (
          <ImageLightboxModal
            src={lightboxImage.src}
            name={lightboxImage.name}
            sizeBytes={lightboxImage.sizeBytes}
            onClose={() => setLightboxImage(null)}
          />
        )}

        {/* Unified Composer Box (textarea + embedded compact toolbar & adaptive model switcher) */}
        <div className="relative rounded-xl bg-slate-900/90 border border-slate-800 focus-within:border-indigo-500/60 transition-colors">
          {showModelMenu && (
            <div
              ref={modelMenuRef}
              onClick={(e) => e.stopPropagation()}
              className="absolute bottom-full left-0 right-0 mb-2 rounded-xl border border-slate-700/90 bg-[#0b1120]/98 shadow-2xl z-50 overflow-hidden backdrop-blur-md flex flex-col max-h-72"
            >
              <div className="p-2 border-b border-slate-800/90 flex items-center gap-1.5 bg-slate-950/70">
                <input
                  type="text"
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && modelSearch.trim()) {
                      e.preventDefault();
                      handleSelectCopilotModel(activeProviderId, modelSearch.trim());
                    }
                  }}
                  placeholder={t('copilot_model_search_placeholder')}
                  autoFocus
                  className="flex-1 min-w-0 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700/80 text-[11px] font-mono text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  disabled={fetchingModels}
                  onClick={() => void handleRefreshCopilotModels()}
                  className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-sky-300 disabled:opacity-45 cursor-pointer shrink-0"
                  title={t('copilot_model_refresh_tip')}
                >
                  <RefreshCw className={`w-3 h-3 ${fetchingModels ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto p-1.5 space-y-2 custom-scrollbar">
                {modelSwitcherGroups.map((group) => (
                  <div key={group.providerId} className="space-y-0.5">
                    <div className="px-2 py-0.5 flex items-center justify-between text-[10px] font-semibold text-slate-400">
                      <span className="truncate">{group.label}</span>
                      {group.isActive && (
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
                      )}
                    </div>
                    {group.models.map((m) => {
                      const isCurrent = group.isActive && aiConfig.model === m;
                      return (
                        <button
                          key={`${group.providerId}:${m}`}
                          type="button"
                          onClick={() => handleSelectCopilotModel(group.providerId, m)}
                          className={`w-full px-2 py-1 rounded-lg text-left text-[11px] font-mono flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                            isCurrent
                              ? 'bg-indigo-600/25 border border-indigo-500/50 text-indigo-200 font-semibold'
                              : 'border border-transparent text-slate-300 hover:bg-slate-800/80 hover:text-white'
                          }`}
                        >
                          <span className="truncate">{m}</span>
                          {isCurrent && <Check className="w-3 h-3 text-indigo-300 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                ))}
                {modelSearch.trim() && (
                  <button
                    type="button"
                    onClick={() => handleSelectCopilotModel(activeProviderId, modelSearch.trim())}
                    className="w-full px-2 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-left text-[11px] text-indigo-200 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Cpu className="w-3 h-3 shrink-0" />
                    <span className="truncate">
                      {t('copilot_model_use_custom')}: <code className="font-mono">{modelSearch.trim()}</code>
                    </span>
                  </button>
                )}
              </div>
              {onOpenSettingsTab && (
                <button
                  type="button"
                  onClick={() => {
                    setShowModelMenu(false);
                    onOpenSettingsTab('provider');
                  }}
                  className="px-3 py-1.5 border-t border-slate-800/90 bg-slate-950/70 hover:bg-slate-900 text-[11px] text-slate-400 hover:text-indigo-300 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Settings className="w-3 h-3" />
                  <span>{t('copilot_model_manage_providers')}</span>
                </button>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
              setSlashDismissed(false);
              setAtMentionDismissed(false);
              setSelectedMentionIdx(0);
            }}
            onClick={(e) => {
              setCursorPos(e.currentTarget.selectionStart ?? input.length);
            }}
            onKeyUp={(e) => {
              setCursorPos(e.currentTarget.selectionStart ?? input.length);
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (isAtMentionPopupVisible) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSelectedMentionIdx((prev) => (prev + 1) % visibleMentionTargets.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSelectedMentionIdx(
                    (prev) => (prev - 1 + visibleMentionTargets.length) % visibleMentionTargets.length
                  );
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                  e.preventDefault();
                  const picked = visibleMentionTargets[selectedMentionIdx] || visibleMentionTargets[0];
                  if (picked) applyAtMentionTarget(picked);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setAtMentionDismissed(true);
                  return;
                }
              }
              if (isSkillsPopupVisible) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSelectedSkillIdx((prev) => (prev + 1) % visibleSkills.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSelectedSkillIdx((prev) => (prev - 1 + visibleSkills.length) % visibleSkills.length);
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && slashInputMatch)) {
                  e.preventDefault();
                  const picked = visibleSkills[selectedSkillIdx] || visibleSkills[0];
                  if (picked) applyCopilotSkill(picked);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setShowSkillsMenu(false);
                  setSlashDismissed(true);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendCopilotTurn();
              }
            }}
            rows={1}
            placeholder={t('copilot_input_placeholder')}
            className="w-full px-3 pt-2.5 pb-1.5 bg-transparent focus:outline-none text-xs leading-relaxed text-slate-100 placeholder-slate-500 resize-none block custom-scrollbar"
          />

          <div className="px-2 pb-1.5 pt-1 border-t border-slate-800/60 flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1 min-w-0 flex-1">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={AI_ATTACHMENT_FILE_ACCEPT}
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="p-1.5 rounded-lg hover:bg-slate-800/80 text-sky-400 hover:text-sky-300 transition-colors cursor-pointer shrink-0"
                title={`${t('ai_attach_btn')} · ${t('ai_attach_tip')}`}
                aria-label={t('ai_attach_btn')}
              >
                <Paperclip className="w-3.5 h-3.5" />
              </button>
              <button
                ref={targetBtnRef}
                type="button"
                onClick={() => {
                  setShowSkillsMenu(false);
                  setShowModelMenu(false);
                  setShowTargetPicker((v) => !v);
                }}
                className={`inline-flex items-center gap-0.5 px-1.5 py-1 rounded-lg transition-colors cursor-pointer shrink-0 ${
                  showTargetPicker || selectedTargets.length > 0
                    ? 'bg-indigo-600/25 text-indigo-200 border border-indigo-500/40'
                    : 'hover:bg-slate-800/80 text-cyan-400 hover:text-cyan-300 border border-transparent'
                }`}
                title={t('copilot_at_targets_tip')}
                aria-label={t('copilot_at_targets_btn')}
              >
                <AtSign className="w-3.5 h-3.5" />
                {selectedTargets.length > 0 && (
                  <span className="text-[10px] font-mono font-semibold">
                    {selectedTargets.length}
                  </span>
                )}
              </button>
              <button
                ref={skillsBtnRef}
                type="button"
                onClick={() => {
                  setShowModelMenu(false);
                  setSlashDismissed(false);
                  setShowSkillsMenu((v) => !v);
                }}
                className={`p-1.5 rounded-lg transition-colors cursor-pointer shrink-0 ${
                  isSkillsPopupVisible
                    ? 'bg-indigo-600 text-white'
                    : 'hover:bg-slate-800/80 text-violet-400 hover:text-violet-300'
                }`}
                title={`${t('ai_skills_btn')} · ${t('ai_skills_tip')}`}
                aria-label={t('ai_skills_btn')}
              >
                <Zap className="w-3.5 h-3.5" />
              </button>
              <button
                ref={modelBtnRef}
                type="button"
                onClick={() => {
                  setShowSkillsMenu(false);
                  setShowModelMenu((v) => !v);
                }}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] transition-colors cursor-pointer min-w-0 max-w-full ${
                  showModelMenu
                    ? 'bg-indigo-600/25 text-indigo-200'
                    : 'hover:bg-slate-800/80 text-slate-300 hover:text-white'
                }`}
                title={`${t('copilot_model_switcher_tip')}${aiConfig.model ? ` (${aiConfig.model})` : ''}`}
              >
                <Cpu className="w-3 h-3 text-indigo-400 shrink-0" />
                <span className="font-mono text-[11px] truncate">{aiConfig.model || 'Model'}</span>
                <ChevronDown className="w-3 h-3 text-slate-400 shrink-0" />
              </button>
            </div>

            {isThinking ? (
              <button
                type="button"
                onClick={() => void handleStopCopilot()}
                disabled={isStopping}
                title={t('copilot_stop_tip')}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white text-[11px] font-semibold shadow-sm shadow-rose-600/25 transition-all cursor-pointer shrink-0 whitespace-nowrap"
              >
                {isStopping ? (
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                ) : (
                  <Square className="w-2.5 h-2.5 fill-current shrink-0" />
                )}
                <span>{t('copilot_stop_btn')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => sendCopilotTurn()}
                disabled={!input.trim() && attachments.length === 0}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 disabled:opacity-45 text-white text-[11px] font-semibold shadow-sm shadow-indigo-500/20 transition-all cursor-pointer shrink-0 whitespace-nowrap"
              >
                <Send className="w-3 h-3 shrink-0" />
                <span>{t('copilot_send_btn')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
};
