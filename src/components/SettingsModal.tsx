import React, { useState, useRef } from 'react';
import {
  AiConfig,
  AiSkill,
  InboundMcpConfig,
  InboundMcpStatus,
  KbConfig,
  KbDocInfo,
  KbSearchHit,
  McpServerConfig,
  McpToolInfo,
} from '../types';
import { invoke } from '@tauri-apps/api/core';
import {
  X,
  Sparkles,
  Check,
  Key,
  Globe,
  Cpu,
  Loader2,
  CheckCircle2,
  AlertCircle,
  PlayCircle,
  Bot,
  Terminal as TerminalIcon,
  MousePointer,
  Sliders,
  WrapText,
  FileText,
  FolderOpen,
  Palette,
  ShieldCheck,
  ArrowUpCircle,
  RotateCcw,
  Wrench,
  Plus,
  Upload,
  Download,
  Trash2,
  Edit2,
  BookOpen,
  Server,
  Search,
} from 'lucide-react';
import { useI18n } from '../utils/i18n';
import { exportTextFileWithDialog } from '../utils/exportTextFile';
import { CURRENT_APP_VERSION, getCurrentAppVersion } from '../utils/updater';
import {
  SettingsAppearanceTab,
  SettingsUpdaterTab,
} from './settings/SettingsAppearanceAndUpdaterTabs';
import { SettingsBackupStorageTab } from './settings/SettingsBackupStorageTab';
import {
  getSavedAiSkills,
  saveAiSkills,
  isAiToolsEnabled,
  setAiToolsEnabled,
  parseSkillMarkdown,
  serializeSkillToMarkdown,
  getLocalizedSkillText,
} from '../utils/aiSkills';
import {
  getApprovalMode,
  setGlobalApprovalMode,
  getKbConfig,
  saveKbConfig,
  getSavedMcpServers,
  saveMcpServers,
  getInboundMcpConfig,
  saveInboundMcpConfig,
  generateInboundMcpToken,
  parseKeyValueLines,
  serializeKeyValueLines,
} from '../utils/aiEcosystem';
import {
  getSchedulerGlobalAllowlist,
  saveSchedulerGlobalAllowlist,
} from '../utils/scheduledTasks';
import {
  isPrivacyMaskingEnabled,
  setPrivacyMaskingEnabled,
} from '../utils/privacyMasker';
import {
  isAutoLogEnabled,
  setAutoLogEnabled,
  isAutoLogAiEnabled,
  setAutoLogAiEnabled,
  getCustomLogDir,
  setCustomLogDir,
  getDefaultLogDir,
  pickLogDirectory,
  openLogFolder,
} from '../utils/logging';
import {
  isModernProgressBarEnabled,
  setModernProgressBarEnabled,
} from '../utils/terminalProgressBar';
import {
  isTelemetryEnabled,
  setTelemetryEnabled,
} from '../utils/telemetryPrefs';
import {
  SshHostKeyPolicy,
  getPortablePreferencesFilePath,
  getSshHostKeyPolicy,
  reloadPreferencesFromDiskMirror,
  setSshHostKeyPolicy,
  schedulePreferencesMirrorSync,
  syncPreferencesToDiskMirrorNow,
} from '../utils/preferencesSync';
import {
  DataStorageInfo,
  getDataStorageInfo,
  pickCustomDataDirectory,
  reloadSessionsFromDiskMirror,
  setCustomDataDirectory,
  syncSessionsToDiskMirrorNow,
} from '../utils/sessionStorage';
import {
  AiProviderProfile,
  getSavedProviderProfiles,
  saveAllProviderProfiles,
  resolveProviderId,
  isLocalKeylessUrl as isLocalKeylessProviderUrl,
  isProviderProfileConfigured,
} from '../utils/aiProviders';
import { getErrorMessage, ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import {
  AI_CONTEXT_LIMITS,
  AI_TERMINAL_CONTEXT_PRESETS,
  resolveTerminalContextBudget,
} from '../utils/aiContextBudget';
import type { AtermioContextPreset } from '../types';

interface SettingsModalProps {
  config: AiConfig;
  isOpen: boolean;
  initialTab?: string;
  onClose: () => void;
  onSave: (config: AiConfig) => void;
  onOpenBackup?: () => void;
  onOpenImport?: () => void;
  onOpenCloudSync?: () => void;
  onOpenUpdater?: () => void;
  availableUpdateVersion?: string | null;
  onOpenLogs?: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  config,
  isOpen,
  initialTab,
  onClose,
  onSave,
  onOpenBackup,
  onOpenImport,
  onOpenCloudSync,
  onOpenUpdater,
  availableUpdateVersion,
  onOpenLogs,
}) => {
  const { lang, t } = useI18n();
  const [appVersion, setAppVersion] = useState(CURRENT_APP_VERSION);

  React.useEffect(() => {
    let active = true;
    void getCurrentAppVersion().then((v) => {
      if (active && v) setAppVersion(v);
    });
    return () => {
      active = false;
    };
  }, [isOpen]);

  const [formData, setFormData] = useState<AiConfig>({ ...config });
  const [activeProviderId, setActiveProviderId] = useState<string>(() => resolveProviderId(config));
  const [providerProfiles, setProviderProfiles] = useState<Record<string, AiProviderProfile>>(() =>
    getSavedProviderProfiles()
  );
  const touchedProvidersRef = useRef<Set<string>>(new Set());
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResult, setTestResult] = useState<string>('');
  const [presetCategory, setPresetCategory] = useState<'all' | 'cn' | 'global' | 'local'>('all');
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState<boolean>(false);
  const [fetchModelsError, setFetchModelsError] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState<string>('');
  const [showPromptDetails, setShowPromptDetails] = useState(false);
  const [rightClickAction, setRightClickAction] = useState<'smart' | 'paste' | 'menu'>('smart');
  const [closeToTray, setCloseToTray] = useState<boolean>(true);
  const [modernProgressBar, setModernProgressBarState] = useState<boolean>(true);
  const [telemetryEnabled, setTelemetryEnabledState] = useState<boolean>(true);
  const [sshHostKeyPolicy, setSshHostKeyPolicyState] = useState<SshHostKeyPolicy>('accept-new');
  const [prefsMirrorPath, setPrefsMirrorPath] = useState<string>('');
  const [prefsMirrorNotice, setPrefsMirrorNotice] = useState<string>('');
  const [dataStorageInfo, setDataStorageInfo] = useState<DataStorageInfo | null>(null);
  const [dataDirInput, setDataDirInput] = useState<string>('');
  const [dataStorageBusy, setDataStorageBusy] = useState<boolean>(false);
  const [dataStorageNotice, setDataStorageNotice] = useState<string>('');
  const [dataStorageError, setDataStorageError] = useState<string>('');
  const [pendingExistingDirChoice, setPendingExistingDirChoice] = useState<DataStorageInfo | null>(null);

  // Session logging configuration state
  const [autoLog, setAutoLogState] = useState<boolean>(true);
  const [autoLogAi, setAutoLogAiState] = useState<boolean>(true);
  const [logDir, setLogDirState] = useState<string>('');
  const [defaultLogDir, setDefaultLogDirState] = useState<string>('');
  const [privacyMasking, setPrivacyMasking] = useState<boolean>(true);
  const [globalApprovalMode, setGlobalApprovalModeState] = useState<'manual' | 'safe' | 'full'>(() => getApprovalMode());
  const [globalAllowlist, setGlobalAllowlist] = useState<string[]>(() => getSchedulerGlobalAllowlist());
  const [newGlobalAllowlistRule, setNewGlobalAllowlistRule] = useState<string>('');

  // Settings category tab state
  type SettingsTab =
    | 'provider'
    | 'ai_features'
    | 'skills_tools'
    | 'kb'
    | 'mcp'
    | 'terminal'
    | 'logs'
    | 'appearance'
    | 'backup'
    | 'updater';
  const [activeTab, setActiveTab] = useState<SettingsTab>('provider');

  // Custom Skills & Tools state
  const [skills, setSkills] = useState<AiSkill[]>(() => getSavedAiSkills());
  const [toolsEnabled, setToolsEnabledState] = useState<boolean>(() => isAiToolsEnabled());
  const [editingSkill, setEditingSkill] = useState<AiSkill | null>(null);
  const skillFileInputRef = useRef<HTMLInputElement>(null);

  // Local DevOps Knowledge Base state
  const [kbConfig, setKbConfigState] = useState<KbConfig>(() => getKbConfig());
  const [managedKbDir, setManagedKbDir] = useState<string>('');
  const [newKbSource, setNewKbSource] = useState<string>('');
  const [kbDocs, setKbDocs] = useState<KbDocInfo[]>([]);
  const [editingNoteName, setEditingNoteName] = useState<string>('');
  const [editingNoteContent, setEditingNoteContent] = useState<string>('');
  const [showNoteEditor, setShowNoteEditor] = useState<boolean>(false);
  const [kbSearchQuery, setKbSearchQuery] = useState<string>('');
  const [kbSearchHits, setKbSearchHits] = useState<KbSearchHit[] | null>(null);
  const [kbStatusMsg, setKbStatusMsg] = useState<string>('');
  const [kbImportingChm, setKbImportingChm] = useState<boolean>(false);
  const [kbIndexingPath, setKbIndexingPath] = useState<string | null>(null);

  // MCP External Tool Servers state
  const [mcpServers, setMcpServersState] = useState<McpServerConfig[]>(() => getSavedMcpServers());
  const [editingMcp, setEditingMcp] = useState<{
    srv: McpServerConfig;
    argsText: string;
    envText: string;
    headersText: string;
  } | null>(null);
  const [mcpTestingId, setMcpTestingId] = useState<string | null>(null);
  const [mcpTestResult, setMcpTestResult] = useState<
    Record<string, { ok: boolean; tools?: McpToolInfo[]; error?: string }>
  >({});

  // Built-in Atermio Inbound MCP Server state
  const [inboundMcpConfig, setInboundMcpConfigState] = useState<InboundMcpConfig>(() =>
    getInboundMcpConfig()
  );
  const [inboundMcpPortInput, setInboundMcpPortInput] = useState<string>(() =>
    String(getInboundMcpConfig().port || 17380)
  );
  const [maxAgentStepsInput, setMaxAgentStepsInput] = useState<string>(() =>
    String(config.maxAgentSteps || 30)
  );
  const [inboundMcpStatus, setInboundMcpStatus] = useState<InboundMcpStatus | null>(null);
  const [inboundMcpBusy, setInboundMcpBusy] = useState<boolean>(false);
  const [inboundMcpError, setInboundMcpError] = useState<string>('');
  const [inboundMcpCopied, setInboundMcpCopied] = useState<boolean>(false);

  const applyInboundMcpConfig = async (nextCfg: InboundMcpConfig) => {
    setInboundMcpConfigState(nextCfg);
    saveInboundMcpConfig(nextCfg);
    setInboundMcpBusy(true);
    setInboundMcpError('');
    try {
      const st = await invoke<InboundMcpStatus>('configure_inbound_mcp_server', {
        config: nextCfg,
      });
      setInboundMcpStatus(st);
    } catch (err: unknown) {
      setInboundMcpError(getErrorMessage(err));
    } finally {
      setInboundMcpBusy(false);
    }
  };

  const refreshKbDocs = async (sources: string[]) => {
    try {
      const list = await invoke<KbDocInfo[]>('list_kb_documents', { sources });
      setKbDocs(list);
    } catch {
      setKbDocs([]);
    }
  };

  // Auto-refresh KB document list whenever switching to KB tab or Hub installs/removes a KB pack
  React.useEffect(() => {
    if (!isOpen) return;
    const onKbUpdated = () => {
      const latest = getKbConfig();
      setKbConfigState(latest);
      void refreshKbDocs(latest.sources);
    };
    if (activeTab === 'kb') {
      onKbUpdated();
    }
    window.addEventListener('atermio_kb_updated', onKbUpdated);
    return () => window.removeEventListener('atermio_kb_updated', onKbUpdated);
  }, [isOpen, activeTab]);

  // Sync latest configuration whenever modal opens
  React.useEffect(() => {
    if (isOpen) {
      if (initialTab) {
        setActiveTab(initialTab as SettingsTab);
      }
      const resolvedProvId = resolveProviderId(config);
      const rawProfiles = getSavedProviderProfiles();
      // Purge any legacy accidental entries created by merely browsing keyless presets without saving
      const cleanedProfiles: Record<string, AiProviderProfile> = {};
      for (const [pid, prof] of Object.entries(rawProfiles)) {
        if (!prof) continue;
        const hasKey = Boolean(prof.apiKey?.trim());
        const isConfirmed = prof.configured === true || hasKey || (prof.models && prof.models.length > 0);
        if (isConfirmed || pid === resolvedProvId) {
          cleanedProfiles[pid] = prof;
        }
      }
      const existingForActive = cleanedProfiles[resolvedProvId];
      const activeUrl = config.baseUrl ?? existingForActive?.baseUrl ?? '';
      const activeModel = config.model ?? existingForActive?.model ?? '';
      const activeKey = config.apiKey ?? existingForActive?.apiKey ?? '';
      const activeComplete =
        Boolean(activeUrl.trim()) &&
        Boolean(activeModel.trim()) &&
        (Boolean(activeKey.trim()) || isLocalKeylessProviderUrl(activeUrl));

      const mergedProfiles: Record<string, AiProviderProfile> = {
        ...cleanedProfiles,
        [resolvedProvId]: {
          ...existingForActive,
          providerId: resolvedProvId,
          apiKey: activeKey,
          baseUrl: activeUrl,
          model: activeModel,
          models: existingForActive?.models,
          configured: activeComplete ? true : existingForActive?.configured,
          updatedAt: existingForActive?.updatedAt || Date.now(),
        },
      };
      if (Object.keys(cleanedProfiles).length !== Object.keys(rawProfiles).length) {
        saveAllProviderProfiles(mergedProfiles);
      }
      touchedProvidersRef.current = new Set();
      setActiveProviderId(resolvedProvId);
      setProviderProfiles(mergedProfiles);
      setFetchedModels(existingForActive?.models || []);
      setFetchModelsError(null);
      setModelFilter('');
      setFormData({
        ...config,
        providerId: resolvedProvId,
        autoReviewResult: config.autoReviewResult ?? true,
        agentMode: config.agentMode ?? true,
        maxAgentSteps: config.maxAgentSteps || 30,
        toolsEnabled: config.toolsEnabled ?? isAiToolsEnabled(),
        terminalContextPreset: config.terminalContextPreset || 'standard',
        terminalContextMaxBlocks: config.terminalContextMaxBlocks,
        terminalContextMaxCharsPerBlock: config.terminalContextMaxCharsPerBlock,
        terminalContextTotalMaxChars: config.terminalContextTotalMaxChars,
      });
      setMaxAgentStepsInput(String(config.maxAgentSteps || 30));
      setSkills(getSavedAiSkills());
      setToolsEnabledState(isAiToolsEnabled());
      setEditingSkill(null);
      const curKb = getKbConfig();
      setKbConfigState(curKb);
      setShowNoteEditor(false);
      setKbSearchHits(null);
      setKbStatusMsg('');
      invoke<string>('get_managed_kb_folder')
        .then((dir) => setManagedKbDir(dir))
        .catch(ignoreNonFatal('SettingsModal'));
      refreshKbDocs(curKb.sources);

      setMcpServersState(getSavedMcpServers());
      setEditingMcp(null);
      const curInboundMcp = getInboundMcpConfig();
      setInboundMcpConfigState(curInboundMcp);
      setInboundMcpPortInput(String(curInboundMcp.port || 17380));
      setInboundMcpError('');
      setInboundMcpCopied(false);
      invoke<InboundMcpStatus>('get_inbound_mcp_status')
        .then((st) => setInboundMcpStatus(st))
        .catch(ignoreNonFatal('SettingsModal'));
      setTestStatus('idle');
      setTestResult('');
      const rawSavedAction = localStorage.getItem('atermio_right_click_action');
      const savedAction: 'paste' | 'menu' | 'smart' =
        rawSavedAction === 'paste' || rawSavedAction === 'menu' || rawSavedAction === 'smart'
          ? rawSavedAction
          : 'smart';
      setRightClickAction(savedAction);
      const savedCloseToTray = localStorage.getItem('atermio_close_to_tray');
      setCloseToTray(savedCloseToTray === null ? true : savedCloseToTray !== 'false');
      setModernProgressBarState(isModernProgressBarEnabled());
      setTelemetryEnabledState(isTelemetryEnabled());
      setSshHostKeyPolicyState(getSshHostKeyPolicy());
      setPrefsMirrorNotice('');
      setDataStorageNotice('');
      setDataStorageError('');
      setPendingExistingDirChoice(null);
      getDataStorageInfo()
        .then((info) => {
          if (info) {
            setDataStorageInfo(info);
            setDataDirInput(info.activeDir);
            if (info.preferencesFilePath) {
              setPrefsMirrorPath(info.preferencesFilePath);
            }
          }
        })
        .catch(ignoreNonFatal('SettingsModal'));
      getPortablePreferencesFilePath()
        .then((p) => {
          if (p) setPrefsMirrorPath(p);
        })
        .catch(ignoreNonFatal('SettingsModal'));
      invoke<boolean>('get_close_to_tray')
        .then((val) => setCloseToTray(Boolean(val)))
        .catch(ignoreNonFatal('SettingsModal'));

      setAutoLogState(isAutoLogEnabled());
      setAutoLogAiState(isAutoLogAiEnabled());
      setLogDirState(getCustomLogDir());
      setPrivacyMasking(isPrivacyMaskingEnabled());
      setGlobalApprovalModeState(getApprovalMode());
      setGlobalAllowlist(getSchedulerGlobalAllowlist());
      getDefaultLogDir().then((d) => setDefaultLogDirState(d));
    }
  }, [isOpen, config, initialTab]);

  if (!isOpen) return null;

  const isLocalKeylessUrl = (url: string) => {
    const lower = (url || '').trim().toLowerCase();
    return (
      lower.includes('localhost') ||
      lower.includes('127.0.0.1') ||
      lower.includes('[::1]') ||
      lower.includes(':11434') ||
      lower.includes(':1234') ||
      lower.includes(':8000')
    );
  };

  const presets: {
    id: string;
    category: 'cn' | 'global' | 'local';
    name: string;
    baseUrl: string;
    model: string;
    desc: string;
  }[] = [
    // China Domestic Mainstream
    {
      id: 'deepseek',
      category: 'cn',
      name: t('preset_deepseek_name'),
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      desc: t('preset_deepseek_desc'),
    },
    {
      id: 'qwen',
      category: 'cn',
      name: t('preset_qwen_name'),
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen4-max',
      desc: t('preset_qwen_desc'),
    },
    {
      id: 'zhipu',
      category: 'cn',
      name: t('preset_zhipu_name'),
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-5.4',
      desc: t('preset_zhipu_desc'),
    },
    {
      id: 'kimi',
      category: 'cn',
      name: t('preset_kimi_name'),
      baseUrl: 'https://api.moonshot.cn/v1',
      model: 'kimi-k3.2-flash',
      desc: t('preset_kimi_desc'),
    },
    {
      id: 'doubao',
      category: 'cn',
      name: t('preset_doubao_name'),
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'doubao-seed-2-2-turbo-261215',
      desc: t('preset_doubao_desc'),
    },
    {
      id: 'siliconflow',
      category: 'cn',
      name: t('preset_siliconflow_name'),
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
      desc: t('preset_siliconflow_desc'),
    },
    {
      id: 'hunyuan',
      category: 'cn',
      name: t('preset_hunyuan_name'),
      baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
      model: 'hy4.1-flash',
      desc: t('preset_hunyuan_desc'),
    },
    {
      id: 'minimax',
      category: 'cn',
      name: t('preset_minimax_name'),
      baseUrl: 'https://api.minimaxi.com/v1',
      model: 'MiniMax-M4',
      desc: t('preset_minimax_desc'),
    },
    {
      id: 'qianfan',
      category: 'cn',
      name: t('preset_qianfan_name'),
      baseUrl: 'https://qianfan.baidubce.com/v2',
      model: 'ernie-5.5-flash-preview',
      desc: t('preset_qianfan_desc'),
    },
    // Global & Gateways
    {
      id: 'openai',
      category: 'global',
      name: t('preset_openai_name'),
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-6.3-astra',
      desc: t('preset_openai_desc'),
    },
    {
      id: 'anthropic',
      category: 'global',
      name: t('preset_anthropic_name'),
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-5-6',
      desc: t('preset_anthropic_desc'),
    },
    {
      id: 'gemini',
      category: 'global',
      name: t('preset_gemini_name'),
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-helium',
      desc: t('preset_gemini_desc'),
    },
    {
      id: 'openrouter',
      category: 'global',
      name: t('preset_openrouter_name'),
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'deepseek/deepseek-v4.1-flash-1214',
      desc: t('preset_openrouter_desc'),
    },
    {
      id: 'xai',
      category: 'global',
      name: t('preset_xai_name'),
      baseUrl: 'https://api.x.ai/v1',
      model: 'grok-4.7',
      desc: t('preset_xai_desc'),
    },
    {
      id: 'groq',
      category: 'global',
      name: t('preset_groq_name'),
      baseUrl: 'https://api.groq.com/openai/v1',
      model: 'qwen/qwen3.8-27b',
      desc: t('preset_groq_desc'),
    },
    // Local Offline & Custom
    {
      id: 'ollama',
      category: 'local',
      name: t('preset_ollama_name'),
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5-coder:7b',
      desc: t('preset_ollama_desc'),
    },
    {
      id: 'lmstudio',
      category: 'local',
      name: t('preset_lmstudio_name'),
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'local-model',
      desc: t('preset_lmstudio_desc'),
    },
    {
      id: 'custom',
      category: 'local',
      name: t('preset_custom_name'),
      baseUrl: '',
      model: '',
      desc: t('preset_custom_desc'),
    },
  ];

  const visiblePresets =
    presetCategory === 'all'
      ? presets
      : presets.filter((p) => p.category === presetCategory);

  const updateCurrentProviderField = (
    patch: Partial<Pick<AiConfig, 'baseUrl' | 'model' | 'apiKey'>>
  ) => {
    touchedProvidersRef.current.add(activeProviderId);
    setFormData((prev) => {
      const next = { ...prev, ...patch };
      setProviderProfiles((prevMap) => ({
        ...prevMap,
        [activeProviderId]: {
          ...prevMap[activeProviderId],
          providerId: activeProviderId,
          apiKey: next.apiKey,
          baseUrl: next.baseUrl,
          model: next.model,
          models:
            fetchedModels.length > 0 ? fetchedModels : prevMap[activeProviderId]?.models,
          configured: prevMap[activeProviderId]?.configured,
          updatedAt: Date.now(),
        },
      }));
      return next;
    });
    setTestStatus('idle');
  };

  const applyPreset = (preset: (typeof presets)[0]) => {
    if (preset.id === activeProviderId) return;
    // Only persist the outgoing channel if the user actually modified it or it was already saved;
    // never auto-save untouched preset defaults just from clicking cards to browse.
    const shouldPersistOutgoing =
      touchedProvidersRef.current.has(activeProviderId) ||
      Boolean(providerProfiles[activeProviderId]);

    let nextProfiles = providerProfiles;
    if (shouldPersistOutgoing) {
      const outgoingProfile: AiProviderProfile = {
        ...providerProfiles[activeProviderId],
        providerId: activeProviderId,
        apiKey: formData.apiKey,
        baseUrl: formData.baseUrl,
        model: formData.model,
        models:
          fetchedModels.length > 0 ? fetchedModels : providerProfiles[activeProviderId]?.models,
        configured: providerProfiles[activeProviderId]?.configured,
        updatedAt: Date.now(),
      };
      nextProfiles = {
        ...providerProfiles,
        [activeProviderId]: outgoingProfile,
      };
      setProviderProfiles(nextProfiles);
      saveAllProviderProfiles(nextProfiles);
    }

    const targetSaved = nextProfiles[preset.id];
    setActiveProviderId(preset.id);
    setFormData((prev) => ({
      ...prev,
      providerId: preset.id,
      baseUrl: targetSaved ? targetSaved.baseUrl : preset.baseUrl,
      model: targetSaved ? targetSaved.model : preset.model,
      apiKey: targetSaved ? targetSaved.apiKey : '',
    }));
    setTestStatus('idle');
    setFetchedModels(targetSaved?.models || []);
    setFetchModelsError(null);
    setModelFilter('');
  };

  const handleFetchModels = async () => {
    if (!formData.apiKey && !isLocalKeylessProviderUrl(formData.baseUrl)) {
      setFetchModelsError(t('api_test_need_key'));
      return;
    }
    setFetchingModels(true);
    setFetchModelsError(null);
    try {
      const list = await invoke<string[]>('fetch_ai_models', {
        apiKey: formData.apiKey || '',
        baseUrl: formData.baseUrl || null,
      });
      const cleanedList = list || [];
      setFetchedModels(cleanedList);
      setModelFilter('');
      touchedProvidersRef.current.add(activeProviderId);
      setProviderProfiles((prevMap) => {
        const nextMap: Record<string, AiProviderProfile> = {
          ...prevMap,
          [activeProviderId]: {
            ...prevMap[activeProviderId],
            providerId: activeProviderId,
            apiKey: formData.apiKey,
            baseUrl: formData.baseUrl,
            model: formData.model,
            models: cleanedList,
            configured: true,
            updatedAt: Date.now(),
          },
        };
        saveAllProviderProfiles(nextMap);
        return nextMap;
      });
    } catch (err: unknown) {
      setFetchedModels([]);
      setFetchModelsError(String(err));
    } finally {
      setFetchingModels(false);
    }
  };

  const handleTestConnection = async () => {
    if (!formData.apiKey && !isLocalKeylessUrl(formData.baseUrl)) {
      setTestStatus('error');
      setTestResult(t('api_test_need_key'));
      return;
    }

    setTestStatus('testing');
    setTestResult('');

    try {
      const res: string = await invoke('test_ai_connection', {
        apiKey: formData.apiKey || 'ollama',
        baseUrl: formData.baseUrl || null,
        model: formData.model || null,
      });
      setTestStatus('success');
      setTestResult(res);
      touchedProvidersRef.current.add(activeProviderId);
      setProviderProfiles((prevMap) => {
        const nextMap: Record<string, AiProviderProfile> = {
          ...prevMap,
          [activeProviderId]: {
            ...prevMap[activeProviderId],
            providerId: activeProviderId,
            apiKey: formData.apiKey,
            baseUrl: formData.baseUrl,
            model: formData.model,
            models:
              fetchedModels.length > 0 ? fetchedModels : prevMap[activeProviderId]?.models,
            configured: true,
            updatedAt: Date.now(),
          },
        };
        saveAllProviderProfiles(nextMap);
        return nextMap;
      });
    } catch (err: unknown) {
      setTestStatus('error');
      setTestResult(String(err));
    }
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    localStorage.setItem('atermio_right_click_action', rightClickAction);
    localStorage.setItem('atermio_close_to_tray', closeToTray ? 'true' : 'false');
    setModernProgressBarEnabled(modernProgressBar);
    setTelemetryEnabled(telemetryEnabled);
    setSshHostKeyPolicy(sshHostKeyPolicy);
    invoke('set_close_to_tray', { enabled: closeToTray }).catch(ignoreNonFatal('SettingsModal'));
    setAutoLogEnabled(autoLog);
    setAutoLogAiEnabled(autoLogAi);
    setCustomLogDir(logDir);
    setPrivacyMaskingEnabled(privacyMasking);
    setAiToolsEnabled(toolsEnabled);
    schedulePreferencesMirrorSync();
    saveAiSkills(skills);
    saveKbConfig(kbConfig);
    saveMcpServers(mcpServers);
    const activeComplete =
      Boolean(formData.baseUrl?.trim()) &&
      Boolean(formData.model?.trim()) &&
      (Boolean(formData.apiKey?.trim()) || isLocalKeylessProviderUrl(formData.baseUrl));
    const finalProfiles: Record<string, AiProviderProfile> = {
      ...providerProfiles,
      [activeProviderId]: {
        ...providerProfiles[activeProviderId],
        providerId: activeProviderId,
        apiKey: formData.apiKey,
        baseUrl: formData.baseUrl,
        model: formData.model,
        models:
          fetchedModels.length > 0 ? fetchedModels : providerProfiles[activeProviderId]?.models,
        configured: activeComplete ? true : providerProfiles[activeProviderId]?.configured,
        updatedAt: Date.now(),
      },
    };
    saveAllProviderProfiles(finalProfiles);
    onSave({ ...formData, providerId: activeProviderId, toolsEnabled });
    onClose();
  };

  const handleAddKbSource = (srcPath: string) => {
    const clean = srcPath.trim();
    if (!clean) return;
    if (kbConfig.sources.includes(clean)) {
      setNewKbSource('');
      return;
    }
    const updated = { ...kbConfig, sources: [...kbConfig.sources, clean] };
    setKbConfigState(updated);
    saveKbConfig(updated);
    setNewKbSource('');
    refreshKbDocs(updated.sources);
  };

  const handleBrowseKbFolder = async () => {
    const picked = await pickLogDirectory();
    if (picked) {
      handleAddKbSource(picked);
    }
  };

  const handleRemoveKbSource = (srcPath: string) => {
    const updated = {
      ...kbConfig,
      sources: kbConfig.sources.filter((s) => s !== srcPath),
    };
    setKbConfigState(updated);
    saveKbConfig(updated);
    refreshKbDocs(updated.sources);
  };

  const handleSaveKbNote = async () => {
    if (!editingNoteContent.trim()) return;
    try {
      await invoke<string>('save_managed_kb_note', {
        filename: editingNoteName.trim() || 'environment-runbook.md',
        content: editingNoteContent,
      });
      setShowNoteEditor(false);
      setEditingNoteName('');
      setEditingNoteContent('');
      setKbStatusMsg(t('kb_note_saved'));
      refreshKbDocs(kbConfig.sources);
    } catch (err: unknown) {
      setKbStatusMsg(String(err));
    }
  };

  const handleTestKbSearch = async () => {
    if (!kbSearchQuery.trim()) return;
    try {
      const hits = await invoke<KbSearchHit[]>('search_kb', {
        query: kbSearchQuery.trim(),
        sources: kbConfig.sources,
        topK: 4,
      });
      setKbSearchHits(hits);
    } catch {
      setKbSearchHits([]);
    }
  };

  const handleImportChmManual = async () => {
    try {
      const picked = await invoke<string | null>('pick_kb_chm_file');
      if (!picked) return;
      setKbImportingChm(true);
      setKbStatusMsg(t('kb_chm_indexing'));
      const doc = await invoke<KbDocInfo>('import_kb_chm_file', { sourcePath: picked });
      if (!kbConfig.enabled) {
        const updated = { ...kbConfig, enabled: true };
        setKbConfigState(updated);
        saveKbConfig(updated);
      }
      await refreshKbDocs(kbConfig.sources);
      setKbStatusMsg(
        `${t('kb_chm_imported_ok')}: ${doc.title} (${doc.page_count ?? 0} ${t('kb_chm_pages_unit')})`
      );
    } catch (err: unknown) {
      setKbStatusMsg(getErrorMessage(err));
    } finally {
      setKbImportingChm(false);
    }
  };

  const handleReindexChm = async (docPath: string) => {
    setKbIndexingPath(docPath);
    setKbStatusMsg(t('kb_chm_indexing'));
    try {
      const doc = await invoke<KbDocInfo>('reindex_kb_chm', { path: docPath });
      await refreshKbDocs(kbConfig.sources);
      setKbStatusMsg(
        `${t('kb_chm_indexed_ok')}: ${doc.title} (${doc.page_count ?? 0} ${t('kb_chm_pages_unit')})`
      );
    } catch (err: unknown) {
      setKbStatusMsg(getErrorMessage(err));
    } finally {
      setKbIndexingPath(null);
    }
  };

  const handleTestMcpServer = async (srv: McpServerConfig) => {
    setMcpTestingId(srv.id);
    try {
      const tools = await invoke<McpToolInfo[]>('test_mcp_server', { server: srv });
      setMcpTestResult((prev) => ({ ...prev, [srv.id]: { ok: true, tools } }));
    } catch (err: unknown) {
      setMcpTestResult((prev) => ({
        ...prev,
        [srv.id]: { ok: false, error: String(err) },
      }));
    } finally {
      setMcpTestingId(null);
    }
  };

  const handleImportSkillMd = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const md = String(reader.result || '');
      const parsed = parseSkillMarkdown(md, file.name);
      const newSkill: AiSkill = {
        ...parsed,
        id: `skill-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      };
      setSkills((prev) => [...prev, newSkill]);
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleExportSkillMd = async (skill: AiSkill) => {
    const md = serializeSkillToMarkdown(skill);
    const baseName = skill.slashCommand.replace(/^\//, '') || 'SKILL';
    await exportTextFileWithDialog({
      content: md,
      defaultName: `${baseName}.SKILL`,
      extension: 'md',
      title: t('ai_skill_export_md'),
      filter: 'Markdown Skill (*.md)|*.md|All Files (*.*)|*.*',
      mimeType: 'text/markdown;charset=utf-8',
    });
  };

  const handlePickDirectory = async () => {
    const dir = await pickLogDirectory();
    if (dir) {
      setLogDirState(dir);
    }
  };

  const handleOpenFolder = () => {
    openLogFolder(logDir || undefined);
  };

  const handleResetLogDir = () => {
    setLogDirState('');
  };

  const applyCustomDataDirTarget = async (nextDir: string | null) => {
    setDataStorageBusy(true);
    setDataStorageError('');
    setDataStorageNotice('');
    setPendingExistingDirChoice(null);
    try {
      const info = await setCustomDataDirectory(nextDir);
      setDataStorageInfo(info);
      setDataDirInput(info.activeDir);
      if (info.preferencesFilePath) {
        setPrefsMirrorPath(info.preferencesFilePath);
      }
      if (nextDir && info.hasSessionsFile) {
        setPendingExistingDirChoice(info);
      } else {
        await Promise.all([syncSessionsToDiskMirrorNow(), syncPreferencesToDiskMirrorNow()]);
        const refreshed = await getDataStorageInfo();
        if (refreshed) {
          setDataStorageInfo(refreshed);
          setDataDirInput(refreshed.activeDir);
          if (refreshed.preferencesFilePath) {
            setPrefsMirrorPath(refreshed.preferencesFilePath);
          }
        }
        setDataStorageNotice(nextDir ? t('data_storage_updated_msg') : t('data_storage_reset_msg'));
      }
    } catch (err: unknown) {
      setDataStorageError(typeof err === 'string' ? err : (err as Error)?.message || String(err));
    } finally {
      setDataStorageBusy(false);
    }
  };

  const handlePickDataStorageDir = async () => {
    const picked = await pickCustomDataDirectory(t('data_storage_picker_title'));
    if (picked) {
      await applyCustomDataDirTarget(picked);
    }
  };

  const handleLoadExistingFromDataDir = async () => {
    setDataStorageBusy(true);
    setDataStorageError('');
    try {
      await reloadSessionsFromDiskMirror();
      if (pendingExistingDirChoice?.hasPreferencesFile) {
        const prefRes = await reloadPreferencesFromDiskMirror();
        if (prefRes === 'applied') {
          setSshHostKeyPolicyState(getSshHostKeyPolicy());
          setModernProgressBarState(isModernProgressBarEnabled());
          setTelemetryEnabledState(isTelemetryEnabled());
        }
      }
      setPendingExistingDirChoice(null);
      setDataStorageNotice(t('data_storage_loaded_msg'));
    } catch (err: unknown) {
      setDataStorageError(typeof err === 'string' ? err : (err as Error)?.message || String(err));
    } finally {
      setDataStorageBusy(false);
    }
  };

  const handleOverwriteExistingInDataDir = async () => {
    setDataStorageBusy(true);
    setDataStorageError('');
    try {
      await Promise.all([syncSessionsToDiskMirrorNow(), syncPreferencesToDiskMirrorNow()]);
      setPendingExistingDirChoice(null);
      setDataStorageNotice(t('data_storage_overwritten_msg'));
    } catch (err: unknown) {
      setDataStorageError(typeof err === 'string' ? err : (err as Error)?.message || String(err));
    } finally {
      setDataStorageBusy(false);
    }
  };

  const handleOpenDataStorageDir = () => {
    const target = dataStorageInfo?.activeDir || dataDirInput.trim();
    if (!target) return;
    invoke('open_path_in_os', { path: target }).catch((err) =>
      console.warn('Failed opening session storage directory:', err)
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl w-full max-w-3xl overflow-hidden text-slate-100 h-[720px] max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 flex-shrink-0 bg-[#070b14]/50">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-semibold text-sm text-slate-100">{t('settings_title')}</h3>
              <p className="text-xs text-slate-400">
                {t('settings_subtitle')}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Body: Left category navigation + Right settings panel */}
        <div className="flex flex-1 overflow-hidden">
          {/* Left vertical tabs */}
          <div
            data-settings-nav="true"
            className="w-48 bg-[#070b14] border-r border-slate-800 p-2.5 space-y-1 flex flex-col overflow-y-auto flex-shrink-0 select-none"
          >
            <button
              type="button"
              onClick={() => setActiveTab('provider')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'provider'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <Globe className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{t('model_provider')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('ai_features')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'ai_features'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <Bot className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{t('ai_agent_features')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('skills_tools')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'skills_tools'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <Wrench className="w-4 h-4 flex-shrink-0 text-cyan-400" />
              <span className="truncate">{t('ai_skills_tab')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('kb')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'kb'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <BookOpen className="w-4 h-4 flex-shrink-0 text-emerald-400" />
              <span className="truncate">{t('kb_tab')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('mcp')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'mcp'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <Server className="w-4 h-4 flex-shrink-0 text-sky-400" />
              <span className="truncate">{t('mcp_tab')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('terminal')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'terminal'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <TerminalIcon className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{t('terminal_behavior')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('logs')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'logs'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <FileText className="w-4 h-4 flex-shrink-0 text-cyan-400" />
              <span className="truncate">{t('session_logs_title')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('appearance')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'appearance'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <Palette className="w-4 h-4 flex-shrink-0 text-purple-400" />
              <span className="truncate">{t('theme_and_lang')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('backup')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'backup'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <ShieldCheck className="w-4 h-4 flex-shrink-0 text-emerald-400" />
              <span className="truncate">{t('backup_title')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('updater')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'updater'
                  ? 'bg-indigo-500/12 text-indigo-200 font-semibold border border-indigo-400/32 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <ArrowUpCircle className="w-4 h-4 flex-shrink-0 text-amber-400" />
              <span className="truncate">{t('check_update')}</span>
            </button>
          </div>

          {/* Right settings form */}
          <form onSubmit={handleSave} className="flex-1 flex flex-col overflow-hidden bg-slate-900/60">
            {activeTab === 'appearance' ? (
              <SettingsAppearanceTab />
            ) : (
            <div className="flex-1 p-6 space-y-4 overflow-y-auto custom-scrollbar">
          {/* ==================== Tab 1: AI Provider ==================== */}
          {activeTab === 'provider' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              {/* Quick Presets with Category Tabs */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label className="text-xs font-medium text-slate-400">{t('ai_model_select')}</label>
                  <div className="flex items-center gap-1">
                    {(
                      [
                        ['all', t('preset_cat_all')],
                        ['cn', t('preset_cat_cn')],
                        ['global', t('preset_cat_global')],
                        ['local', t('preset_cat_local')],
                      ] as const
                    ).map(([catId, catLabel]) => (
                      <button
                        key={catId}
                        type="button"
                        onClick={() => setPresetCategory(catId)}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-medium border transition-colors cursor-pointer ${
                          presetCategory === catId
                            ? 'bg-indigo-600/25 border-indigo-500/70 text-indigo-300'
                            : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {catLabel}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-1.5 max-h-48 overflow-y-auto pr-1 custom-scrollbar">
                  {visiblePresets.map((preset) => {
                    const isSelected = activeProviderId === preset.id;
                    const isConfigured = isProviderProfileConfigured(
                      preset.id,
                      providerProfiles[preset.id]
                    );
                    return (
                      <button
                        type="button"
                        key={preset.id}
                        onClick={() => applyPreset(preset)}
                        className={`px-2.5 py-2 rounded-lg text-xs font-medium text-left border transition-all flex flex-col justify-between cursor-pointer ${
                          isSelected
                            ? 'bg-indigo-600/20 border-indigo-500 text-indigo-300 shadow-xs'
                            : 'bg-slate-800/80 hover:bg-slate-800 border-slate-700 text-slate-300'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5 min-w-0">
                          <span className="font-semibold text-slate-200 truncate">{preset.name}</span>
                          {isConfigured && (
                            <span
                              className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0"
                              title={t('ai_provider_configured')}
                            />
                          )}
                        </div>
                        <span className="text-[10px] text-slate-400 mt-0.5 truncate">{preset.desc}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Base URL */}
              <div>
                <label className="text-xs font-medium text-slate-300 mb-1 flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-slate-400" />
                  {t('api_base_url')}
                </label>
                <input
                  type="text"
                  value={formData.baseUrl}
                  onChange={(e) => updateCurrentProviderField({ baseUrl: e.target.value })}
                  placeholder="https://api.openai.com/v1"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  {t('api_url_smart_hint')}
                </p>
              </div>

              {/* Model Name + Fetch Available Models */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-300 flex items-center gap-1.5">
                    <Cpu className="w-3.5 h-3.5 text-slate-400" />
                    {t('api_model_name')}
                  </label>
                  <button
                    type="button"
                    disabled={fetchingModels}
                    onClick={handleFetchModels}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 text-[11px] text-sky-300 transition-colors cursor-pointer"
                  >
                    {fetchingModels ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <RotateCcw className="w-3 h-3" />
                    )}
                    <span>{fetchingModels ? t('ai_fetching_models') : t('ai_fetch_models')}</span>
                  </button>
                </div>
                <input
                  type="text"
                  value={formData.model}
                  onChange={(e) => updateCurrentProviderField({ model: e.target.value })}
                  placeholder="gpt-6.3-astra / deepseek-flash / claude-sonnet-5-6 / glm-5.4"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
                {fetchModelsError && (
                  <p className="text-[11px] text-rose-400 mt-1 break-all">{fetchModelsError}</p>
                )}
                {fetchedModels.length > 0 && (
                  <div className="mt-2 p-2.5 rounded-xl bg-slate-950/90 border border-slate-800 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] text-emerald-300 font-medium">
                        {t('ai_models_loaded', { count: fetchedModels.length })}
                      </span>
                      <input
                        type="text"
                        value={modelFilter}
                        onChange={(e) => setModelFilter(e.target.value)}
                        placeholder={t('ai_models_filter_placeholder')}
                        className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[11px] font-mono text-slate-200 focus:outline-none focus:border-indigo-500 w-44"
                      />
                    </div>
                    <div className="flex flex-wrap gap-1 max-h-32 overflow-y-auto custom-scrollbar">
                      {fetchedModels
                        .filter(
                          (m) =>
                            !modelFilter.trim() ||
                            m.toLowerCase().includes(modelFilter.trim().toLowerCase())
                        )
                        .slice(0, 120)
                        .map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => updateCurrentProviderField({ model: m })}
                            className={`px-2 py-0.5 rounded-md font-mono text-[10px] border transition-colors cursor-pointer ${
                              formData.model === m
                                ? 'bg-indigo-600 text-white border-indigo-500'
                                : 'bg-slate-900 hover:bg-slate-800 border-slate-700/80 text-slate-300'
                            }`}
                          >
                            {m}
                          </button>
                        ))}
                    </div>
                  </div>
                )}
              </div>

              {/* API Key */}
              <div>
                <label className="text-xs font-medium text-slate-300 mb-1 flex items-center gap-1.5">
                  <Key className="w-3.5 h-3.5 text-slate-400" />
                  {t('api_key_label')}
                </label>
                <input
                  type="password"
                  value={formData.apiKey}
                  onChange={(e) => updateCurrentProviderField({ apiKey: e.target.value })}
                  placeholder="sk-..."
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  {t('api_key_empty_hint')}
                </p>
              </div>

              {/* Test Status Banner */}
              {testStatus !== 'idle' && (
                <div
                  className={`p-2.5 rounded-lg text-xs flex items-start gap-2 border ${
                    testStatus === 'testing'
                      ? 'bg-slate-800/80 border-slate-700 text-slate-300'
                      : testStatus === 'success'
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                      : 'bg-rose-500/10 border-rose-500/30 text-rose-400'
                  }`}
                >
                  {testStatus === 'testing' && <Loader2 className="w-4 h-4 animate-spin flex-shrink-0 mt-0.5" />}
                  {testStatus === 'success' && <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5 text-emerald-400" />}
                  {testStatus === 'error' && <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5 text-rose-400" />}
                  <span className="flex-1 break-all leading-relaxed">
                    {testStatus === 'testing' ? t('api_testing_hint') : testResult}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* ==================== Tab 2: AI Features & Agent ==================== */}
          {activeTab === 'ai_features' && (
            <div className="space-y-3.5 animate-in fade-in-50 duration-150">
              {/* Privacy Masking Toggle */}
              <div className="p-3.5 rounded-lg border border-emerald-800/40 bg-emerald-950/20 flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    <span className="text-xs font-semibold text-slate-200">{t('privacy_masking_title')}</span>
                    <span className="text-[10px] bg-emerald-950 text-emerald-300 border border-emerald-800/60 px-1.5 py-0.2 rounded font-medium">
                      {t('privacy_masking_badge')}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">{t('privacy_masking_desc')}</p>
                </div>
                <input
                  type="checkbox"
                  checked={privacyMasking}
                  onChange={(e) => setPrivacyMasking(e.target.checked)}
                  className="w-4 h-4 rounded text-emerald-600 bg-slate-800 border-slate-700 focus:ring-emerald-500 cursor-pointer"
                />
              </div>

              {/* Global 3-Tier AI Risk Approval & Universal Command Allowlist */}
              <div className="p-3.5 rounded-lg border border-indigo-500/30 bg-indigo-950/15 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4 text-indigo-400" />
                      <span className="text-xs font-semibold text-slate-200">
                        {t('global_ai_risk_title')}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {t('global_ai_risk_desc')}
                    </p>
                  </div>
                  <select
                    value={globalApprovalMode}
                    onChange={(e) => {
                      const next = e.target.value as 'manual' | 'safe' | 'full';
                      setGlobalApprovalModeState(next);
                      setGlobalApprovalMode(next);
                      window.dispatchEvent(new CustomEvent('atermio_scheduler_updated'));
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100 cursor-pointer"
                  >
                    <option value="manual">{t('global_approval_manual')}</option>
                    <option value="safe">{t('global_approval_safe')}</option>
                    <option value="full">{t('global_approval_full')}</option>
                  </select>
                </div>

                <div className="pt-2.5 border-t border-slate-800/80 space-y-2">
                  <div>
                    <div className="text-xs font-medium text-slate-200">
                      {t('sched_global_allowlist_title')}
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                      {t('sched_global_allowlist_desc')}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={newGlobalAllowlistRule}
                      onChange={(e) => setNewGlobalAllowlistRule(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && newGlobalAllowlistRule.trim()) {
                          e.preventDefault();
                          const next = Array.from(
                            new Set([...globalAllowlist, newGlobalAllowlistRule.trim()])
                          );
                          setGlobalAllowlist(next);
                          saveSchedulerGlobalAllowlist(next);
                          setNewGlobalAllowlistRule('');
                        }
                      }}
                      placeholder={t('sched_global_allowlist_placeholder')}
                      className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-cyan-200"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (!newGlobalAllowlistRule.trim()) return;
                        const next = Array.from(
                          new Set([...globalAllowlist, newGlobalAllowlistRule.trim()])
                        );
                        setGlobalAllowlist(next);
                        saveSchedulerGlobalAllowlist(next);
                        setNewGlobalAllowlistRule('');
                      }}
                      className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>{t('sched_global_allowlist_add')}</span>
                    </button>
                  </div>
                  {globalAllowlist.length === 0 ? (
                    <div className="text-[11px] text-slate-500 px-2 py-1.5">
                      {t('sched_global_allowlist_empty')}
                    </div>
                  ) : (
                    <div className="space-y-1 max-h-36 overflow-y-auto pr-0.5">
                      {globalAllowlist.map((rule) => (
                        <div
                          key={rule}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900/90 border border-slate-800"
                        >
                          <code className="text-[11px] font-mono text-emerald-300 break-all">
                            {rule}
                          </code>
                          <button
                            type="button"
                            onClick={() => {
                              const next = globalAllowlist.filter((r) => r !== rule);
                              setGlobalAllowlist(next);
                              saveSchedulerGlobalAllowlist(next);
                            }}
                            className="p-1 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 cursor-pointer shrink-0"
                            title={t('delete')}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Enable AI Interaction Toggle */}
              <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/40 flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4 text-indigo-400" />
                    <span className="text-xs font-semibold text-slate-200">{t('ai_native_intent')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">{t('ai_native_intent_desc')}</p>
                </div>
                <input
                  type="checkbox"
                  checked={formData.enabled}
                  onChange={(e) => setFormData({ ...formData, enabled: e.target.checked })}
                  className="w-4 h-4 rounded text-indigo-600 bg-slate-800 border-slate-700 focus:ring-indigo-500 cursor-pointer"
                />
              </div>

              {/* Auto Review Result Toggle */}
              <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/40 flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-semibold text-slate-200">{t('ai_auto_review_title')}</span>
                    <span className="text-[10px] bg-cyan-950/80 text-cyan-300 border border-cyan-800/60 px-1.5 py-0.2 rounded">Workbench</span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">{t('ai_auto_review_desc')}</p>
                </div>
                <input
                  type="checkbox"
                  checked={formData.autoReviewResult ?? true}
                  onChange={(e) => setFormData({ ...formData, autoReviewResult: e.target.checked })}
                  className="w-4 h-4 rounded text-cyan-600 bg-slate-800 border-slate-700 focus:ring-cyan-500 cursor-pointer"
                />
              </div>

              {/* Agent Autonomous Mode Toggle */}
              <div className="p-3 rounded-lg bg-indigo-950/30 border border-indigo-800/40 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <Bot className="w-4 h-4 text-indigo-400" />
                      <span className="text-xs font-semibold text-indigo-200">{t('ai_agent_mode_title')}</span>
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">{t('ai_agent_mode_desc')}</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={formData.agentMode ?? true}
                    onChange={(e) => setFormData({ ...formData, agentMode: e.target.checked })}
                    className="w-4 h-4 rounded text-indigo-600 bg-slate-800 border-slate-700 focus:ring-indigo-500 cursor-pointer"
                  />
                </div>
                {formData.agentMode && (
                  <div className="pt-2 border-t border-indigo-900/40 flex items-center justify-between text-xs text-slate-300">
                    <span>{t('max_agent_steps_label')}</span>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={maxAgentStepsInput}
                        placeholder="30"
                        onChange={(e) => {
                          const cleaned = e.target.value.replace(/[^\d]/g, '');
                          setMaxAgentStepsInput(cleaned);
                          const parsed = parseInt(cleaned, 10);
                          if (!Number.isNaN(parsed) && parsed >= 1 && parsed <= 100) {
                            setFormData({
                              ...formData,
                              maxAgentSteps: parsed,
                            });
                          }
                        }}
                        onBlur={() => {
                          const parsed = parseInt(maxAgentStepsInput, 10);
                          const clamped = Math.max(1, Math.min(100, Number.isNaN(parsed) ? 30 : parsed));
                          setMaxAgentStepsInput(String(clamped));
                          setFormData({
                            ...formData,
                            maxAgentSteps: clamped,
                          });
                        }}
                        className="w-16 px-2 py-1 bg-slate-900 border border-indigo-700/50 rounded text-center text-xs font-mono text-indigo-200"
                      />
                      <span className="text-slate-500 text-[11px]">{t('steps_unit')}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* Terminal Context Window Depth */}
              {(() => {
                const effectiveBudget = resolveTerminalContextBudget(formData);
                const presetOptions: Array<{
                  id: AtermioContextPreset;
                  labelKey: 'ai_context_preset_compact' | 'ai_context_preset_standard' | 'ai_context_preset_extended' | 'ai_context_preset_deep' | 'ai_context_preset_custom';
                  badge?: string;
                }> = [
                  { id: 'compact', labelKey: 'ai_context_preset_compact', badge: '6K' },
                  { id: 'standard', labelKey: 'ai_context_preset_standard', badge: '14K' },
                  { id: 'extended', labelKey: 'ai_context_preset_extended', badge: '32K' },
                  { id: 'deep', labelKey: 'ai_context_preset_deep', badge: '80K' },
                  { id: 'custom', labelKey: 'ai_context_preset_custom' },
                ];
                return (
                  <div className="p-3.5 rounded-lg border border-slate-800 bg-slate-950/40 space-y-2.5">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <Sliders className="w-4 h-4 text-sky-400" />
                        <span className="text-xs font-semibold text-slate-200">
                          {t('ai_context_budget_title')}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        {t('ai_context_budget_desc')}
                      </p>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
                      {presetOptions.map((opt) => {
                        const isSelected = effectiveBudget.preset === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => {
                              if (opt.id === 'custom') {
                                const current = resolveTerminalContextBudget(formData);
                                setFormData({
                                  ...formData,
                                  terminalContextPreset: 'custom',
                                  terminalContextMaxBlocks: current.maxBlocks,
                                  terminalContextMaxCharsPerBlock: current.maxCharsPerBlock,
                                  terminalContextTotalMaxChars: current.totalMaxChars,
                                });
                              } else {
                                const spec = AI_TERMINAL_CONTEXT_PRESETS[opt.id];
                                setFormData({
                                  ...formData,
                                  terminalContextPreset: opt.id,
                                  terminalContextMaxBlocks: spec.maxBlocks,
                                  terminalContextMaxCharsPerBlock: spec.maxCharsPerBlock,
                                  terminalContextTotalMaxChars: spec.totalMaxChars,
                                });
                              }
                            }}
                            className={`px-2 py-2 rounded-lg border text-[11px] font-medium transition-colors flex flex-col items-center justify-center gap-0.5 text-center min-w-0 cursor-pointer ${
                              isSelected
                                ? 'bg-indigo-500/20 border-indigo-400/60 text-indigo-200'
                                : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                            }`}
                          >
                            <span className="whitespace-nowrap leading-tight">{t(opt.labelKey)}</span>
                            <span className="text-[10px] font-mono opacity-75 leading-none">
                              {opt.badge || '···'}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {effectiveBudget.preset === 'custom' && (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 border-t border-slate-800/80">
                        <label className="space-y-1">
                          <span className="block text-[10px] text-slate-400">
                            {t('ai_context_blocks_label')} ({AI_CONTEXT_LIMITS.minBlocks}-{AI_CONTEXT_LIMITS.maxBlocks})
                          </span>
                          <input
                            type="number"
                            min={AI_CONTEXT_LIMITS.minBlocks}
                            max={AI_CONTEXT_LIMITS.maxBlocks}
                            value={formData.terminalContextMaxBlocks ?? effectiveBudget.maxBlocks}
                            onChange={(e) => {
                              const parsed = parseInt(e.target.value, 10);
                              setFormData({
                                ...formData,
                                terminalContextPreset: 'custom',
                                terminalContextMaxBlocks: Number.isNaN(parsed)
                                  ? undefined
                                  : parsed,
                              });
                            }}
                            onBlur={() => {
                              const clamped = resolveTerminalContextBudget(formData).maxBlocks;
                              setFormData({
                                ...formData,
                                terminalContextPreset: 'custom',
                                terminalContextMaxBlocks: clamped,
                              });
                            }}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-md text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="block text-[10px] text-slate-400">
                            {t('ai_context_per_block_label')} ({AI_CONTEXT_LIMITS.minCharsPerBlock}-{AI_CONTEXT_LIMITS.maxCharsPerBlock})
                          </span>
                          <input
                            type="number"
                            min={AI_CONTEXT_LIMITS.minCharsPerBlock}
                            max={AI_CONTEXT_LIMITS.maxCharsPerBlock}
                            step={200}
                            value={
                              formData.terminalContextMaxCharsPerBlock ??
                              effectiveBudget.maxCharsPerBlock
                            }
                            onChange={(e) => {
                              const parsed = parseInt(e.target.value, 10);
                              setFormData({
                                ...formData,
                                terminalContextPreset: 'custom',
                                terminalContextMaxCharsPerBlock: Number.isNaN(parsed)
                                  ? undefined
                                  : parsed,
                              });
                            }}
                            onBlur={() => {
                              const clamped = resolveTerminalContextBudget(formData).maxCharsPerBlock;
                              setFormData({
                                ...formData,
                                terminalContextPreset: 'custom',
                                terminalContextMaxCharsPerBlock: clamped,
                              });
                            }}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-md text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="block text-[10px] text-slate-400">
                            {t('ai_context_total_chars_label')} ({AI_CONTEXT_LIMITS.minTotalChars}-{AI_CONTEXT_LIMITS.maxTotalChars})
                          </span>
                          <input
                            type="number"
                            min={AI_CONTEXT_LIMITS.minTotalChars}
                            max={AI_CONTEXT_LIMITS.maxTotalChars}
                            step={2000}
                            value={
                              formData.terminalContextTotalMaxChars ?? effectiveBudget.totalMaxChars
                            }
                            onChange={(e) => {
                              const parsed = parseInt(e.target.value, 10);
                              setFormData({
                                ...formData,
                                terminalContextPreset: 'custom',
                                terminalContextTotalMaxChars: Number.isNaN(parsed)
                                  ? undefined
                                  : parsed,
                              });
                            }}
                            onBlur={() => {
                              const clamped = resolveTerminalContextBudget(formData).totalMaxChars;
                              setFormData({
                                ...formData,
                                terminalContextPreset: 'custom',
                                terminalContextTotalMaxChars: clamped,
                              });
                            }}
                            className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-md text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </label>
                      </div>
                    )}

                    <div className="text-[11px] text-slate-400 bg-slate-900/60 border border-slate-800/80 rounded-md px-2.5 py-1.5 space-y-0.5">
                      <div className="text-slate-300 font-mono text-[10px]">
                        {t('ai_context_summary_line')
                          .replace('{blocks}', String(effectiveBudget.maxBlocks))
                          .replace('{perBlock}', effectiveBudget.maxCharsPerBlock.toLocaleString())
                          .replace('{total}', effectiveBudget.totalMaxChars.toLocaleString())
                          .replace('{lines}', String(effectiveBudget.bufferLines))}
                      </div>
                      <div className="text-[10px] text-slate-500">{t('ai_context_token_tip')}</div>
                    </div>
                  </div>
                );
              })()}

              {/* Custom System Prompt (Collapsible) */}
              <div className="border border-slate-800 rounded-lg p-3 bg-slate-950/40">
                <div
                  className="flex items-center justify-between cursor-pointer select-none"
                  onClick={() => setShowPromptDetails(!showPromptDetails)}
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                    <TerminalIcon className="w-3.5 h-3.5 text-indigo-400" />
                    {t('system_prompt_custom')}
                  </div>
                  <span className="text-[11px] text-indigo-400 hover:text-indigo-300">
                    {showPromptDetails ? t('collapse_config') : t('expand_config')}
                  </span>
                </div>

                {showPromptDetails && (
                  <div className="mt-2.5 space-y-2">
                    <textarea
                      rows={3}
                      value={formData.systemPrompt || ''}
                      onChange={(e) => setFormData({ ...formData, systemPrompt: e.target.value })}
                      placeholder={t('system_prompt_placeholder')}
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 resize-none leading-relaxed"
                    />
                    {formData.systemPrompt && (
                      <button
                        type="button"
                        onClick={() => setFormData({ ...formData, systemPrompt: '' })}
                        className="text-[10px] text-slate-400 hover:text-slate-200 underline"
                      >
                        {t('reset_default_prompt')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ==================== Tab 2.5: Custom Skills & Diagnostic Tools ==================== */}
          {activeTab === 'skills_tools' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              {/* Read-Only Agent Tools Toggle */}
              <div className="p-3.5 rounded-xl border border-cyan-800/40 bg-cyan-950/20 flex items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-1.5">
                    <Wrench className="w-4 h-4 text-cyan-400" />
                    <span className="text-xs font-semibold text-slate-100">{t('ai_tools_label')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">{t('ai_tools_tip')}</p>
                </div>
                <input
                  type="checkbox"
                  checked={toolsEnabled}
                  onChange={(e) => setToolsEnabledState(e.target.checked)}
                  className="w-4 h-4 rounded text-cyan-600 bg-slate-800 border-slate-700 cursor-pointer flex-shrink-0"
                />
              </div>

              {/* Skills Toolbar */}
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div>
                  <div className="text-xs font-semibold text-slate-200">{t('ai_skills_title')}</div>
                  <div className="text-[11px] text-slate-400">{t('ai_skills_subtitle')}</div>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    ref={skillFileInputRef}
                    type="file"
                    accept=".md,.txt"
                    onChange={handleImportSkillMd}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => skillFileInputRef.current?.click()}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5 text-cyan-400" />
                    <span>{t('ai_skill_import_md')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEditingSkill({
                        id: `skill-${Date.now()}`,
                        name: '',
                        slashCommand: '/custom-ops',
                        description: '',
                        instructions: '',
                        scope: 'all',
                        enabled: true,
                        builtIn: false,
                      })
                    }
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('ai_skill_new')}</span>
                  </button>
                </div>
              </div>

              {/* Inline Skill Editor */}
              {editingSkill && (
                <div className="p-3.5 rounded-xl bg-slate-950 border border-indigo-500/50 space-y-2.5">
                  <div className="grid grid-cols-3 gap-2.5">
                    <div>
                      <label className="text-[11px] text-slate-400 mb-1 block">{t('ai_skill_name')}</label>
                      <input
                        type="text"
                        value={editingSkill.name}
                        onChange={(e) => setEditingSkill({ ...editingSkill, name: e.target.value })}
                        className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded text-xs text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-slate-400 mb-1 block">{t('ai_skill_slash')}</label>
                      <input
                        type="text"
                        value={editingSkill.slashCommand}
                        onChange={(e) =>
                          setEditingSkill({
                            ...editingSkill,
                            slashCommand: e.target.value.startsWith('/') ? e.target.value : `/${e.target.value}`,
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded text-xs font-mono text-indigo-300"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-slate-400 mb-1 block">{t('ai_skill_scope')}</label>
                      <select
                        value={editingSkill.scope}
                        onChange={(e) => setEditingSkill({ ...editingSkill, scope: e.target.value as AiSkill['scope'] })}
                        className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded text-xs text-slate-200"
                      >
                        <option value="all">{t('ai_skill_scope_all')}</option>
                        <option value="linux">{t('ai_skill_scope_linux')}</option>
                        <option value="windows">{t('ai_skill_scope_windows')}</option>
                        <option value="network">{t('ai_skill_scope_network')}</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-400 mb-1 block">{t('ai_skill_desc')}</label>
                    <input
                      type="text"
                      value={editingSkill.description}
                      onChange={(e) => setEditingSkill({ ...editingSkill, description: e.target.value })}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded text-xs text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-400 mb-1 block">{t('ai_skill_instructions')}</label>
                    <textarea
                      rows={3}
                      value={editingSkill.instructions}
                      onChange={(e) => setEditingSkill({ ...editingSkill, instructions: e.target.value })}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded text-xs font-mono text-slate-200 resize-none"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingSkill(null)}
                      className="px-3 py-1 rounded bg-slate-800 text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (!editingSkill.name.trim()) return;
                        setSkills((prev) => {
                          const exists = prev.some((s) => s.id === editingSkill.id);
                          return exists
                            ? prev.map((s) => (s.id === editingSkill.id ? editingSkill : s))
                            : [...prev, editingSkill];
                        });
                        setEditingSkill(null);
                      }}
                      className="px-3 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-xs text-white font-medium cursor-pointer"
                    >
                      {t('confirm')}
                    </button>
                  </div>
                </div>
              )}

              {/* Skills List */}
              <div className="space-y-2">
                {skills.map((skill) => {
                  const loc = getLocalizedSkillText(skill, lang);
                  return (
                  <div
                    key={skill.id}
                    className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <code className="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/30 text-indigo-300 font-mono text-[11px]">
                          {skill.slashCommand}
                        </code>
                        <span className="text-xs font-semibold text-slate-200">{loc.name}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 uppercase">
                          {skill.scope}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 mt-1 line-clamp-2">{loc.description}</p>
                    </div>

                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <button
                        type="button"
                        onClick={() => handleExportSkillMd(skill)}
                        className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-cyan-300 cursor-pointer"
                        title={t('ai_skill_export_md')}
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingSkill(skill)}
                        className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-indigo-300 cursor-pointer"
                        title={t('edit')}
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                      {!skill.builtIn && (
                        <button
                          type="button"
                          onClick={() => setSkills((prev) => prev.filter((s) => s.id !== skill.id))}
                          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 cursor-pointer"
                          title={t('delete')}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <input
                        type="checkbox"
                        checked={skill.enabled}
                        onChange={(e) =>
                          setSkills((prev) =>
                            prev.map((s) => (s.id === skill.id ? { ...s, enabled: e.target.checked } : s))
                          )
                        }
                        className="w-4 h-4 rounded text-indigo-600 bg-slate-800 border-slate-700 cursor-pointer ml-1"
                      />
                    </div>
                  </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* ==================== Tab 2.6: Local DevOps Knowledge Base ==================== */}
          {activeTab === 'kb' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              <div>
                <h4 className="text-xs font-semibold text-slate-100">{t('kb_title')}</h4>
                <p className="text-[11px] text-slate-400 mt-0.5">{t('kb_subtitle')}</p>
                <p className="text-[10px] text-slate-500 font-mono mt-1">{t('kb_supported_formats_hint')}</p>
              </div>

              <div className="p-3.5 rounded-xl border border-emerald-800/40 bg-emerald-950/20 flex items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-1.5">
                    <BookOpen className="w-4 h-4 text-emerald-400" />
                    <span className="text-xs font-semibold text-slate-100">{t('kb_enable_label')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">{t('kb_enable_desc')}</p>
                </div>
                <input
                  type="checkbox"
                  checked={kbConfig.enabled}
                  onChange={(e) => {
                    const updated = { ...kbConfig, enabled: e.target.checked };
                    setKbConfigState(updated);
                    saveKbConfig(updated);
                  }}
                  className="w-4 h-4 rounded text-emerald-600 bg-slate-800 border-slate-700 cursor-pointer flex-shrink-0"
                />
              </div>

              {/* Managed KB Folder */}
              <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11px] text-slate-400">{t('kb_managed_dir_label')}</div>
                  <div className="text-xs font-mono text-slate-200 truncate mt-0.5">{managedKbDir || '...'}</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                  <button
                    type="button"
                    onClick={() => managedKbDir && invoke('open_path_in_os', { path: managedKbDir })}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 cursor-pointer"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                    <span>{t('kb_open_folder_btn')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={kbImportingChm}
                    onClick={() => void handleImportChmManual()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-600/20 hover:bg-amber-600/35 border border-amber-500/40 text-amber-300 text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    {kbImportingChm ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Upload className="w-3.5 h-3.5" />
                    )}
                    <span>{t('kb_import_chm_btn')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingNoteName('');
                      setEditingNoteContent('');
                      setShowNoteEditor(true);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('kb_new_note_btn')}</span>
                  </button>
                </div>
              </div>

              {/* External Mounted Folders */}
              <div className="space-y-2">
                <label className="text-xs font-medium text-slate-300 block">{t('kb_sources_label')}</label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={newKbSource}
                    onChange={(e) => setNewKbSource(e.target.value)}
                    placeholder={t('kb_source_placeholder')}
                    className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={() => handleAddKbSource(newKbSource)}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 cursor-pointer"
                  >
                    {t('kb_add_source_btn')}
                  </button>
                  <button
                    type="button"
                    onClick={handleBrowseKbFolder}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-indigo-300 cursor-pointer"
                  >
                    {t('kb_browse_folder_btn')}
                  </button>
                </div>

                {kbConfig.sources.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {kbConfig.sources.map((src) => (
                      <span
                        key={src}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-[11px] font-mono text-slate-300"
                      >
                        <span className="truncate max-w-[340px]">{src}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveKbSource(src)}
                          className="text-slate-400 hover:text-rose-400 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Inline Managed Note Editor */}
              {showNoteEditor && (
                <div className="p-3.5 rounded-xl bg-slate-950 border border-indigo-500/50 space-y-2.5">
                  <input
                    type="text"
                    value={editingNoteName}
                    onChange={(e) => setEditingNoteName(e.target.value)}
                    placeholder={t('kb_note_filename_placeholder')}
                    className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200"
                  />
                  <textarea
                    rows={5}
                    value={editingNoteContent}
                    onChange={(e) => setEditingNoteContent(e.target.value)}
                    placeholder={t('kb_note_content_placeholder')}
                    className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200 resize-none"
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowNoteEditor(false)}
                      className="px-3 py-1 rounded bg-slate-800 text-xs text-slate-300 cursor-pointer"
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveKbNote}
                      className="px-3 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-xs text-white font-medium cursor-pointer"
                    >
                      {t('kb_save_note_btn')}
                    </button>
                  </div>
                </div>
              )}

              {kbStatusMsg && (
                <div className="px-3 py-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs">
                  {kbStatusMsg}
                </div>
              )}

              {/* Live BM25 Retrieval Tester */}
              <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={kbSearchQuery}
                    onChange={(e) => setKbSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleTestKbSearch();
                      }
                    }}
                    placeholder={t('kb_search_test_placeholder')}
                    className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={handleTestKbSearch}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600/80 hover:bg-indigo-600 text-white text-xs cursor-pointer"
                  >
                    <Search className="w-3.5 h-3.5" />
                    <span>{t('kb_search_btn')}</span>
                  </button>
                </div>

                {kbSearchHits !== null && (
                  <div className="space-y-1.5 pt-1">
                    {kbSearchHits.length === 0 ? (
                      <div className="text-[11px] text-slate-500">{t('kb_search_no_hits')}</div>
                    ) : (
                      kbSearchHits.map((hit, idx) => (
                        <div
                          key={idx}
                          className="p-2 rounded-lg bg-slate-900/90 border border-slate-800 text-[11px]"
                        >
                          <div className="flex items-center justify-between text-emerald-300 font-medium">
                            <span>
                              {hit.doc_title} · {hit.section} (L{hit.start_line})
                            </span>
                            <span className="font-mono text-[10px] text-slate-400">
                              BM25: {hit.score.toFixed(2)}
                            </span>
                          </div>
                          <p className="text-slate-300 mt-1 line-clamp-2 font-mono">{hit.snippet}</p>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* Indexed Document List */}
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-slate-300 flex items-center justify-between">
                  <span>{t('kb_docs_list_title')}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void refreshKbDocs(kbConfig.sources)}
                      className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer"
                      title={t('kb_chm_reindex_tip')}
                    >
                      <RotateCcw className="w-3 h-3" />
                    </button>
                    <span className="text-[11px] text-slate-400 font-mono">{kbDocs.length}</span>
                  </div>
                </div>
                {kbDocs.length === 0 ? (
                  <div className="p-4 rounded-xl border border-dashed border-slate-800 text-center text-xs text-slate-500">
                    {t('kb_docs_empty')}
                  </div>
                ) : (
                  <div className="max-h-60 overflow-y-auto space-y-1.5 pr-1">
                    {kbDocs.map((doc) => {
                      const fileBaseName = doc.path.replace(/\\/g, '/').split('/').pop() || '';
                      return (
                      <div
                        key={doc.path}
                        className="px-3 py-2 rounded-lg bg-slate-950/60 border border-slate-800 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-medium text-slate-200 truncate">{doc.title}</span>
                            {fileBaseName && fileBaseName !== doc.title && (
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800/90 border border-slate-700/80 text-cyan-300 font-mono">
                                {fileBaseName}
                              </span>
                            )}
                            {doc.doc_type === 'chm' && (
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-amber-500/20 border border-amber-500/35 text-amber-300 font-mono">
                                {doc.indexed
                                  ? `CHM · ${doc.page_count ?? 0} ${t('kb_chm_pages_unit')}`
                                  : `CHM · ${t('kb_chm_unindexed')}`}
                              </span>
                            )}
                            <span
                              className={`text-[10px] px-1.5 py-0.2 rounded ${
                                doc.is_managed
                                  ? 'bg-indigo-500/20 text-indigo-300'
                                  : 'bg-slate-800 text-slate-400'
                              }`}
                            >
                              {doc.is_managed ? t('kb_managed_tag') : t('kb_external_tag')}
                            </span>
                            <span className="text-[10px] text-slate-500 font-mono">
                              {doc.size_bytes >= 1024 * 1024
                                ? `${(doc.size_bytes / (1024 * 1024)).toFixed(1)} MB`
                                : `${Math.max(1, Math.round(doc.size_bytes / 1024))} KB`}
                            </span>
                          </div>
                          <div className="text-[10px] font-mono text-slate-500 truncate">{doc.path}</div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {doc.doc_type === 'chm' && (
                            <button
                              type="button"
                              disabled={kbIndexingPath === doc.path}
                              onClick={() => void handleReindexChm(doc.path)}
                              className="p-1 rounded hover:bg-slate-800 text-amber-400 hover:text-amber-300 cursor-pointer disabled:opacity-50"
                              title={t('kb_chm_reindex_tip')}
                            >
                              {kbIndexingPath === doc.path ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <RotateCcw className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                          {doc.is_managed && (
                            <>
                              {doc.doc_type !== 'chm' && (
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    const txt = await invoke<string>('read_managed_kb_note', {
                                      path: doc.path,
                                      sources: kbConfig.sources,
                                    });
                                    const base = doc.path.split('/').pop() || 'note.md';
                                    setEditingNoteName(base);
                                    setEditingNoteContent(txt);
                                    setShowNoteEditor(true);
                                  } catch (nonFatalErr) { reportNonFatalError('SettingsModal', nonFatalErr); }
                                }}
                                className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-indigo-300 cursor-pointer"
                                title={t('edit')}
                              >
                                <Edit2 className="w-3.5 h-3.5" />
                              </button>
                              )}
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    await invoke('delete_managed_kb_note', { path: doc.path });
                                    refreshKbDocs(kbConfig.sources);
                                  } catch (nonFatalErr) { reportNonFatalError('SettingsModal', nonFatalErr); }
                                }}
                                className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 cursor-pointer"
                                title={t('delete')}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ==================== Tab 2.7: MCP Server & External Tool Servers ==================== */}
          {activeTab === 'mcp' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              {/* Built-In Atermio Inbound MCP Server (for Claude Code / Cursor / Claude Desktop) */}
              <div className="p-3.5 rounded-xl bg-slate-950/75 border border-indigo-500/35 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Server className="w-4 h-4 text-cyan-400 shrink-0" />
                      <h4 className="text-xs font-semibold text-slate-100">
                        {t('mcp_inbound_title')}
                      </h4>
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded font-mono border ${
                          inboundMcpStatus?.running
                            ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                            : 'bg-slate-800 border-slate-700 text-slate-400'
                        }`}
                      >
                        {inboundMcpStatus?.running
                          ? `${t('mcp_inbound_running')} · 127.0.0.1:${inboundMcpStatus.port}`
                          : t('mcp_inbound_stopped')}
                      </span>
                      {inboundMcpStatus?.running && (
                        <span className="text-[10px] text-slate-400 font-mono">
                          {t('mcp_inbound_requests')}: {inboundMcpStatus.total_requests}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                      {t('mcp_inbound_desc')}
                    </p>
                  </div>

                  <label className="inline-flex items-center gap-2 cursor-pointer shrink-0 pt-0.5">
                    <input
                      type="checkbox"
                      checked={inboundMcpConfig.enabled}
                      disabled={inboundMcpBusy}
                      onChange={(e) => {
                        applyInboundMcpConfig({
                          ...inboundMcpConfig,
                          enabled: e.target.checked,
                        });
                      }}
                      className="w-4 h-4 rounded text-indigo-600 bg-slate-800 border-slate-700 cursor-pointer"
                    />
                    <span className="text-xs font-medium text-slate-200">
                      {t('mcp_inbound_enable')}
                    </span>
                  </label>
                </div>

                <div className="grid grid-cols-3 gap-2.5">
                  <div>
                    <label className="text-[11px] text-slate-400 mb-1 block">
                      {t('mcp_inbound_port')}
                    </label>
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={inboundMcpPortInput}
                      placeholder="17380"
                      onChange={(e) => {
                        const cleaned = e.target.value.replace(/[^\d]/g, '');
                        setInboundMcpPortInput(cleaned);
                        const parsed = parseInt(cleaned, 10);
                        if (!Number.isNaN(parsed) && parsed >= 1024 && parsed <= 65535) {
                          setInboundMcpConfigState((prev) => ({ ...prev, port: parsed }));
                        }
                      }}
                      onBlur={() => {
                        const parsed = parseInt(inboundMcpPortInput, 10);
                        const clamped = Math.max(
                          1024,
                          Math.min(65535, Number.isNaN(parsed) ? 17380 : parsed)
                        );
                        setInboundMcpPortInput(String(clamped));
                        applyInboundMcpConfig({ ...inboundMcpConfig, port: clamped });
                      }}
                      className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div className="col-span-2">
                    <label className="text-[11px] text-slate-400 mb-1 block">
                      {t('mcp_inbound_token')}
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={inboundMcpConfig.bearer_token}
                        onChange={(e) =>
                          setInboundMcpConfigState((prev) => ({
                            ...prev,
                            bearer_token: e.target.value,
                          }))
                        }
                        onBlur={() => applyInboundMcpConfig(inboundMcpConfig)}
                        className="flex-1 px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-cyan-300"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          applyInboundMcpConfig({
                            ...inboundMcpConfig,
                            bearer_token: generateInboundMcpToken(),
                          })
                        }
                        className="px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-200 cursor-pointer shrink-0"
                      >
                        {t('mcp_inbound_regen_token')}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between flex-wrap gap-2 pt-0.5">
                  <div className="flex flex-col gap-1.5">
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={inboundMcpConfig.require_auth}
                        onChange={(e) =>
                          applyInboundMcpConfig({
                            ...inboundMcpConfig,
                            require_auth: e.target.checked,
                          })
                        }
                        className="w-3.5 h-3.5 rounded text-indigo-600 bg-slate-800 border-slate-700 cursor-pointer"
                      />
                      <span>{t('mcp_inbound_require_auth')}</span>
                    </label>

                    <label className="inline-flex items-center gap-1.5 text-[11px] text-amber-300/90 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(inboundMcpConfig.skip_approval)}
                        onChange={(e) =>
                          applyInboundMcpConfig({
                            ...inboundMcpConfig,
                            skip_approval: e.target.checked,
                          })
                        }
                        className="w-3.5 h-3.5 rounded text-amber-500 bg-slate-800 border-slate-700 cursor-pointer"
                      />
                      <span>{t('mcp_inbound_skip_approval')}</span>
                    </label>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      const snippet = JSON.stringify(
                        {
                          mcpServers: {
                            atermio: {
                              type: 'http',
                              url: `http://127.0.0.1:${inboundMcpConfig.port}/mcp`,
                              headers: inboundMcpConfig.require_auth
                                ? {
                                    Authorization: `Bearer ${inboundMcpConfig.bearer_token}`,
                                  }
                                : {},
                            },
                          },
                        },
                        null,
                        2
                      );
                      navigator.clipboard?.writeText(snippet).catch(ignoreNonFatal('SettingsModal'));
                      setInboundMcpCopied(true);
                      setTimeout(() => setInboundMcpCopied(false), 2200);
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-indigo-600/90 hover:bg-indigo-500 text-white text-[11px] font-medium cursor-pointer transition-colors"
                  >
                    {inboundMcpCopied ? (
                      <Check className="w-3.5 h-3.5 text-emerald-300" />
                    ) : (
                      <FileText className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {inboundMcpCopied ? t('mcp_inbound_copied') : t('mcp_inbound_copy_config')}
                    </span>
                  </button>
                </div>

                {inboundMcpConfig.skip_approval && (
                  <div className="text-[11px] text-amber-200/95 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
                    {t('mcp_inbound_skip_approval_warn')}
                  </div>
                )}

                <div className="pt-2 border-t border-slate-800/80 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-cyan-300">
                      {t('mcp_gui_section_title')}
                    </span>
                    <span className="text-[10px] text-slate-500">
                      {t('mcp_gui_section_hint')}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-col gap-1.5">
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(inboundMcpConfig.allow_gui_observe)}
                          onChange={(e) =>
                            applyInboundMcpConfig({
                              ...inboundMcpConfig,
                              allow_gui_observe: e.target.checked,
                            })
                          }
                          className="w-3.5 h-3.5 rounded text-cyan-500 bg-slate-800 border-slate-700 cursor-pointer"
                        />
                        <span>{t('mcp_gui_allow_observe')}</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-amber-200/90 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(inboundMcpConfig.allow_gui_control)}
                          onChange={(e) =>
                            applyInboundMcpConfig({
                              ...inboundMcpConfig,
                              allow_gui_control: e.target.checked,
                              allow_gui_observe: e.target.checked
                                ? true
                                : Boolean(inboundMcpConfig.allow_gui_observe),
                            })
                          }
                          className="w-3.5 h-3.5 rounded text-amber-500 bg-slate-800 border-slate-700 cursor-pointer"
                        />
                        <span>{t('mcp_gui_allow_control')}</span>
                      </label>
                    </div>

                    <div className="flex items-center gap-1.5 text-[11px] text-slate-300">
                      <span className="text-slate-400">{t('mcp_gui_lease_label')}</span>
                      <select
                        value={inboundMcpConfig.gui_lease_minutes ?? 5}
                        onChange={(e) =>
                          applyInboundMcpConfig({
                            ...inboundMcpConfig,
                            gui_lease_minutes: Number(e.target.value),
                          })
                        }
                        className="px-2 py-1 rounded bg-slate-900 border border-slate-700 text-[11px] text-slate-200 cursor-pointer"
                      >
                        <option value={0}>{t('mcp_gui_lease_per_action')}</option>
                        <option value={5}>{t('mcp_gui_lease_5m')}</option>
                        <option value={15}>{t('mcp_gui_lease_15m')}</option>
                        <option value={30}>{t('mcp_gui_lease_30m')}</option>
                        <option value={-1}>{t('mcp_gui_lease_unlimited')}</option>
                      </select>
                    </div>
                  </div>
                </div>

                <div className="text-[10px] text-sky-300/90 bg-sky-500/10 border border-sky-500/20 rounded-lg px-2.5 py-1.5 font-mono">
                  {t('mcp_inbound_tools_badge')}
                </div>

                {inboundMcpError && (
                  <div className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-2.5 py-1.5">
                    {inboundMcpError}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                <div>
                  <h4 className="text-xs font-semibold text-slate-100">{t('mcp_title')}</h4>
                  <p className="text-[11px] text-slate-400 mt-0.5">{t('mcp_subtitle')}</p>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setEditingMcp({
                        srv: {
                          id: `mcp-${Date.now()}`,
                          name: 'Filesystem Docs',
                          transport: 'stdio',
                          command: 'npx',
                          args: ['-y', '@modelcontextprotocol/server-filesystem', managedKbDir || '.'],
                          env: {},
                          url: '',
                          headers: {},
                          enabled: true,
                        },
                        argsText: `-y\n@modelcontextprotocol/server-filesystem\n${managedKbDir || '.'}`,
                        envText: '',
                        headersText: '',
                      })
                    }
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-sky-300 cursor-pointer"
                  >
                    {t('mcp_preset_fs')}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEditingMcp({
                        srv: {
                          id: `mcp-${Date.now()}`,
                          name: '',
                          transport: 'stdio',
                          command: 'npx',
                          args: [],
                          env: {},
                          url: '',
                          headers: {},
                          enabled: true,
                        },
                        argsText: '',
                        envText: '',
                        headersText: '',
                      })
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('mcp_new_server_btn')}</span>
                  </button>
                </div>
              </div>

              {editingMcp && (
                <div className="p-3.5 rounded-xl bg-slate-950 border border-indigo-500/50 space-y-2.5">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-[11px] text-slate-400 mb-1 block">{t('mcp_server_name')}</label>
                      <input
                        type="text"
                        value={editingMcp.srv.name}
                        onChange={(e) =>
                          setEditingMcp({
                            ...editingMcp,
                            srv: { ...editingMcp.srv, name: e.target.value },
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-slate-400 mb-1 block">{t('mcp_transport_label')}</label>
                      <select
                        value={editingMcp.srv.transport}
                        onChange={(e) =>
                          setEditingMcp({
                            ...editingMcp,
                            srv: {
                              ...editingMcp.srv,
                              transport: e.target.value as 'stdio' | 'http',
                            },
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs text-slate-200"
                      >
                        <option value="stdio">{t('mcp_transport_stdio')}</option>
                        <option value="http">{t('mcp_transport_http')}</option>
                      </select>
                    </div>
                  </div>

                  {editingMcp.srv.transport === 'stdio' ? (
                    <>
                      <div>
                        <label className="text-[11px] text-slate-400 mb-1 block">{t('mcp_command_label')}</label>
                        <input
                          type="text"
                          value={editingMcp.srv.command || ''}
                          onChange={(e) =>
                            setEditingMcp({
                              ...editingMcp,
                              srv: { ...editingMcp.srv, command: e.target.value },
                            })
                          }
                          placeholder={t('mcp_command_placeholder')}
                          className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] text-slate-400 mb-1 block">{t('mcp_args_label')}</label>
                        <textarea
                          rows={2}
                          value={editingMcp.argsText}
                          onChange={(e) => setEditingMcp({ ...editingMcp, argsText: e.target.value })}
                          placeholder={t('mcp_args_placeholder')}
                          className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200 resize-none"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] text-slate-400 mb-1 block">{t('mcp_env_label')}</label>
                        <textarea
                          rows={2}
                          value={editingMcp.envText}
                          onChange={(e) => setEditingMcp({ ...editingMcp, envText: e.target.value })}
                          placeholder="API_TOKEN=xxx"
                          className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200 resize-none"
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div>
                        <label className="text-[11px] text-slate-400 mb-1 block">{t('mcp_url_label')}</label>
                        <input
                          type="text"
                          value={editingMcp.srv.url || ''}
                          onChange={(e) =>
                            setEditingMcp({
                              ...editingMcp,
                              srv: { ...editingMcp.srv, url: e.target.value },
                            })
                          }
                          placeholder={t('mcp_url_placeholder')}
                          className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] text-slate-400 mb-1 block">{t('mcp_headers_label')}</label>
                        <textarea
                          rows={2}
                          value={editingMcp.headersText}
                          onChange={(e) =>
                            setEditingMcp({ ...editingMcp, headersText: e.target.value })
                          }
                          placeholder="Authorization=Bearer xxx"
                          className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200 resize-none"
                        />
                      </div>
                    </>
                  )}

                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingMcp(null)}
                      className="px-3 py-1 rounded bg-slate-800 text-xs text-slate-300 cursor-pointer"
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (!editingMcp.srv.name.trim()) return;
                        const parsedArgs = editingMcp.argsText
                          .split(/\r?\n|\s+/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        const built: McpServerConfig = {
                          ...editingMcp.srv,
                          args: parsedArgs,
                          env: parseKeyValueLines(editingMcp.envText),
                          headers: parseKeyValueLines(editingMcp.headersText),
                        };
                        const nextList = mcpServers.some((m) => m.id === built.id)
                          ? mcpServers.map((m) => (m.id === built.id ? built : m))
                          : [...mcpServers, built];
                        setMcpServersState(nextList);
                        saveMcpServers(nextList);
                        setEditingMcp(null);
                      }}
                      className="px-3 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-xs text-white font-medium cursor-pointer"
                    >
                      {t('confirm')}
                    </button>
                  </div>
                </div>
              )}

              {mcpServers.length === 0 ? (
                <div className="p-5 rounded-xl border border-dashed border-slate-800 text-center text-xs text-slate-500">
                  {t('mcp_empty_hint')}
                </div>
              ) : (
                <div className="space-y-2">
                  {mcpServers.map((srv) => {
                    const testInfo = mcpTestResult[srv.id];
                    return (
                      <div
                        key={srv.id}
                        className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold text-slate-200">{srv.name}</span>
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 uppercase font-mono">
                                {srv.transport}
                              </span>
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 truncate mt-0.5">
                              {srv.transport === 'stdio'
                                ? `${srv.command} ${(srv.args || []).join(' ')}`
                                : srv.url}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleTestMcpServer(srv)}
                              disabled={mcpTestingId === srv.id}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-sky-300 cursor-pointer"
                            >
                              {mcpTestingId === srv.id ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <PlayCircle className="w-3 h-3" />
                              )}
                              <span>{t('mcp_test_btn')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setEditingMcp({
                                  srv,
                                  argsText: (srv.args || []).join('\n'),
                                  envText: serializeKeyValueLines(srv.env || {}),
                                  headersText: serializeKeyValueLines(srv.headers || {}),
                                })
                              }
                              className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-indigo-300 cursor-pointer"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const nextList = mcpServers.filter((m) => m.id !== srv.id);
                                setMcpServersState(nextList);
                                saveMcpServers(nextList);
                              }}
                              className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                            <input
                              type="checkbox"
                              checked={srv.enabled}
                              onChange={(e) => {
                                const nextList = mcpServers.map((m) =>
                                  m.id === srv.id ? { ...m, enabled: e.target.checked } : m
                                );
                                setMcpServersState(nextList);
                                saveMcpServers(nextList);
                              }}
                              className="w-4 h-4 rounded text-indigo-600 bg-slate-800 border-slate-700 cursor-pointer ml-1"
                            />
                          </div>
                        </div>

                        {mcpTestingId === srv.id && (
                          <div className="text-[11px] text-slate-400">{t('mcp_testing')}</div>
                        )}
                        {testInfo && (
                          <div
                            className={`p-2 rounded-lg text-[11px] border ${
                              testInfo.ok
                                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                                : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                            }`}
                          >
                            {testInfo.ok ? (
                              <div>
                                <div className="font-semibold mb-1">
                                  {t('mcp_discovered_count', {
                                    count: testInfo.tools?.length || 0,
                                  })}
                                </div>
                                <div className="flex flex-wrap gap-1">
                                  {testInfo.tools?.map((tl) => (
                                    <code
                                      key={tl.qualified_name}
                                      className="px-1.5 py-0.5 rounded bg-slate-950/80 text-sky-300 font-mono text-[10px]"
                                      title={tl.description}
                                    >
                                      {tl.name}
                                    </code>
                                  ))}
                                </div>
                              </div>
                            ) : (
                              <span>{testInfo.error}</span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* ==================== Tab 3: Terminal Interaction ==================== */}
          {activeTab === 'terminal' && (
            <div className="space-y-3.5 animate-in fade-in-50 duration-150">
              {/* Terminal right-click behavior config */}
              <div className="border border-slate-800 rounded-lg p-3 bg-slate-950/40">
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300 mb-2">
                  <MousePointer className="w-3.5 h-3.5 text-indigo-400" />
                  {t('terminal_right_click_title')}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setRightClickAction('smart')}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      rightClickAction === 'smart'
                        ? 'bg-indigo-600/20 border-indigo-500/60 text-indigo-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-200 flex items-center justify-between">
                      <span>{t('right_click_smart')}</span>
                      {rightClickAction === 'smart' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      {t('right_click_smart_desc')}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setRightClickAction('paste')}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      rightClickAction === 'paste'
                        ? 'bg-indigo-600/20 border-indigo-500/60 text-indigo-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-200 flex items-center justify-between">
                      <span>{t('right_click_paste')}</span>
                      {rightClickAction === 'paste' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      {t('right_click_paste_desc')}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setRightClickAction('menu')}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      rightClickAction === 'menu'
                        ? 'bg-indigo-600/20 border-indigo-500/60 text-indigo-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-200 flex items-center justify-between">
                      <span>{t('right_click_menu')}</span>
                      {rightClickAction === 'menu' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      {t('right_click_menu_desc')}
                    </div>
                  </button>
                </div>
                <p className="text-[10px] text-slate-500 mt-2">
                  {t('right_click_tip')}
                </p>
              </div>

              {/* Main window close button behavior (Minimize to Tray vs Exit) */}
              <div className="border border-slate-800 rounded-lg p-3 bg-slate-950/40">
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300 mb-2">
                  <TerminalIcon className="w-3.5 h-3.5 text-sky-400" />
                  {t('window_close_behavior_title')}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setCloseToTray(true)}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      closeToTray
                        ? 'bg-indigo-600/20 border-indigo-500/60 text-indigo-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-200 flex items-center justify-between gap-1">
                      <span>{t('window_close_to_tray')}</span>
                      {closeToTray && <Check className="w-3.5 h-3.5 text-indigo-400 shrink-0" />}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      {t('window_close_to_tray_desc')}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCloseToTray(false)}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      !closeToTray
                        ? 'bg-indigo-600/20 border-indigo-500/60 text-indigo-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-200 flex items-center justify-between gap-1">
                      <span>{t('window_close_exit')}</span>
                      {!closeToTray && <Check className="w-3.5 h-3.5 text-indigo-400 shrink-0" />}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      {t('window_close_exit_desc')}
                    </div>
                  </button>
                </div>
              </div>

              {/* SSH Host Key Verification Policy (TOFU / Strict / Compatibility) */}
              <div className="border border-slate-800 rounded-lg p-3 bg-slate-950/40">
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300 mb-1">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{t('ssh_host_key_policy_title')}</span>
                </div>
                <p className="text-[10px] text-slate-400 mb-2 leading-relaxed">
                  {t('ssh_host_key_policy_desc')}
                </p>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setSshHostKeyPolicyState('accept-new')}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      sshHostKeyPolicy === 'accept-new'
                        ? 'bg-emerald-600/20 border-emerald-500/60 text-emerald-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-200 flex items-center justify-between gap-1">
                      <span>{t('ssh_host_key_accept_new')}</span>
                      {sshHostKeyPolicy === 'accept-new' && (
                        <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      )}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      {t('ssh_host_key_accept_new_desc')}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSshHostKeyPolicyState('yes')}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      sshHostKeyPolicy === 'yes'
                        ? 'bg-indigo-600/20 border-indigo-500/60 text-indigo-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-200 flex items-center justify-between gap-1">
                      <span>{t('ssh_host_key_yes')}</span>
                      {sshHostKeyPolicy === 'yes' && (
                        <Check className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                      )}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      {t('ssh_host_key_yes_desc')}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSshHostKeyPolicyState('no')}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      sshHostKeyPolicy === 'no'
                        ? 'bg-amber-600/20 border-amber-500/60 text-amber-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-200 flex items-center justify-between gap-1">
                      <span>{t('ssh_host_key_no')}</span>
                      {sshHostKeyPolicy === 'no' && (
                        <Check className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      )}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      {t('ssh_host_key_no_desc')}
                    </div>
                  </button>
                </div>
              </div>

              {/* Modern graphical progress bar toggle card */}
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                      <Sliders className="w-3.5 h-3.5 text-cyan-400" />
                      <span>{t('modern_progress_bar_title')}</span>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      {t('modern_progress_bar_desc')}
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={modernProgressBar}
                      onChange={(e) => setModernProgressBarState(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
                  </label>
                </div>
              </div>

              {/* Bottom status-bar telemetry toggle card (default ON; can disable for strict audit/bastion environments) */}
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                      <Cpu className="w-3.5 h-3.5 text-emerald-400" />
                      <span>{t('telemetry_bar_toggle_title')}</span>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      {t('telemetry_bar_toggle_desc')}
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={telemetryEnabled}
                      onChange={(e) => setTelemetryEnabledState(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
                  </label>
                </div>
              </div>

              {/* Terminal auto-wrap info card */}
              <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/40 space-y-1.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                    <WrapText className="w-3.5 h-3.5 text-emerald-400" />
                    <span>{t('auto_line_wrap_title')}</span>
                  </div>
                  <span className="text-[10px] bg-emerald-950 text-emerald-300 border border-emerald-800/60 px-1.5 py-0.2 rounded font-medium">
                    {t('status_enabled_badge')}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  {t('auto_line_wrap_desc')}
                </p>
              </div>

              {/* Sidebar resize info card */}
              <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/40 space-y-1.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                    <Sliders className="w-3.5 h-3.5 text-cyan-400" />
                    <span>{t('sidebar_resize_title')}</span>
                  </div>
                  <span className="text-[10px] bg-cyan-950 text-cyan-300 border border-cyan-800/60 px-1.5 py-0.2 rounded font-medium">
                    {t('status_resizable_badge')}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  {t('sidebar_resize_desc')}
                </p>
              </div>
            </div>
          )}

          {/* ==================== Tab 4: Session Logging ==================== */}
          {activeTab === 'logs' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              {/* Auto logging toggle */}
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                      <FileText className="w-4 h-4 text-cyan-400" />
                      <span>{t('auto_log_toggle_label')}</span>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      {t('auto_log_toggle_desc')}
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoLog}
                      onChange={(e) => setAutoLogState(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
                  </label>
                </div>
              </div>

              {/* Auto log AI toggle */}
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                      <Bot className="w-4 h-4 text-indigo-400" />
                      <span>{t('auto_log_ai_label')}</span>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      {t('auto_log_ai_desc')}
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoLogAi}
                      onChange={(e) => setAutoLogAiState(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
                  </label>
                </div>
              </div>

              {/* Log directory config */}
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <FolderOpen className="w-4 h-4 text-indigo-400" />
                    <span>{t('custom_log_dir_label')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    {t('custom_log_dir_desc')}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={logDir || defaultLogDir}
                    onChange={(e) => setLogDirState(e.target.value)}
                    placeholder={defaultLogDir || 'C:\\Users\\...\\Documents\\Atermio\\logs'}
                    className="flex-1 px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={handlePickDirectory}
                    className="px-3 py-2 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/40 text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>{t('browse_dir')}</span>
                  </button>
                </div>

                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={handleOpenFolder}
                    className="text-xs text-cyan-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>{t('open_log_dir')}</span>
                  </button>
                  {logDir && (
                    <button
                      type="button"
                      onClick={handleResetLogDir}
                      className="text-xs text-slate-400 hover:text-slate-200 flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>{t('reset_default_dir')}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Quick view logs */}
              {onOpenLogs && (
                <div className="p-3.5 rounded-xl border border-cyan-800/40 bg-cyan-950/20 flex items-center justify-between">
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold text-cyan-200">
                      {t('recent_session_logs')}
                    </div>
                    <div className="text-[11px] text-cyan-400/80">
                      {t('recent_session_logs_desc')}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={onOpenLogs}
                    className="px-3 py-1.5 rounded-lg bg-cyan-600/30 hover:bg-cyan-600/40 text-cyan-200 border border-cyan-500/40 text-xs font-medium transition-colors cursor-pointer"
                  >
                    {t('session_logs_title')}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ==================== Tab 6: Backup & Credentials ==================== */}
          {activeTab === 'backup' && (
            <SettingsBackupStorageTab
              dataStorageInfo={dataStorageInfo}
              dataDirInput={dataDirInput}
              dataStorageBusy={dataStorageBusy}
              dataStorageNotice={dataStorageNotice}
              dataStorageError={dataStorageError}
              pendingExistingDirChoice={pendingExistingDirChoice}
              prefsMirrorPath={prefsMirrorPath}
              prefsMirrorNotice={prefsMirrorNotice}
              onChangeDataDirInput={setDataDirInput}
              onPickDataStorageDir={handlePickDataStorageDir}
              onOpenDataStorageDir={handleOpenDataStorageDir}
              onApplyCustomDataDirTarget={applyCustomDataDirTarget}
              onLoadExistingFromDataDir={handleLoadExistingFromDataDir}
              onOverwriteExistingInDataDir={handleOverwriteExistingInDataDir}
              onSetPrefsMirrorPath={setPrefsMirrorPath}
              onSetPrefsMirrorNotice={setPrefsMirrorNotice}
              onPreferencesReloaded={() => {
                setSshHostKeyPolicyState(getSshHostKeyPolicy());
                setModernProgressBarState(isModernProgressBarEnabled());
                setTelemetryEnabledState(isTelemetryEnabled());
              }}
              onOpenBackup={onOpenBackup}
              onOpenImport={onOpenImport}
              onOpenCloudSync={onOpenCloudSync}
            />
          )}

          {/* ==================== Tab 7: Software Update ==================== */}
          {activeTab === 'updater' && (
            <SettingsUpdaterTab
              onOpenUpdater={onOpenUpdater}
              availableUpdateVersion={availableUpdateVersion}
            />
          )}

            </div>
            )}

            {/* Footer */}
            <div className="px-6 py-3.5 border-t border-slate-800 bg-[#070b14]/70 flex items-center justify-between flex-shrink-0">
              {activeTab === 'provider' ? (
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testStatus === 'testing'}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {testStatus === 'testing' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <PlayCircle className="w-3.5 h-3.5 text-indigo-400" />
                  )}
                  {t('test_conn_btn')}
                </button>
              ) : (
                <div className="text-[11px] text-slate-500 font-mono">
                  Atermio v{appVersion} · {t('settings_live_effect_note')}
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-slate-400 hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  {t('cancel')}
                </button>
                <button
                  type="submit"
                  className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 transition-colors shadow-md cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  {t('save')}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
