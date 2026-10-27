import React, { useState } from 'react';
import { AiConfig } from '../types';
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
  Languages,
  ShieldCheck,
  ArrowUpCircle,
  RotateCcw,
} from 'lucide-react';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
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

interface SettingsModalProps {
  config: AiConfig;
  isOpen: boolean;
  onClose: () => void;
  onSave: (config: AiConfig) => void;
  onOpenBackup?: () => void;
  onOpenUpdater?: () => void;
  onOpenLogs?: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  config,
  isOpen,
  onClose,
  onSave,
  onOpenBackup,
  onOpenUpdater,
  onOpenLogs,
}) => {
  const { lang, setLanguage, t } = useI18n();
  const { theme, setTheme, allThemes } = useTheme();

  const [formData, setFormData] = useState<AiConfig>({ ...config });
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResult, setTestResult] = useState<string>('');
  const [showPromptDetails, setShowPromptDetails] = useState(false);
  const [rightClickAction, setRightClickAction] = useState<'smart' | 'paste' | 'menu'>('smart');

  // Session logging configuration state
  const [autoLog, setAutoLogState] = useState<boolean>(true);
  const [autoLogAi, setAutoLogAiState] = useState<boolean>(true);
  const [logDir, setLogDirState] = useState<string>('');
  const [defaultLogDir, setDefaultLogDirState] = useState<string>('');
  const [privacyMasking, setPrivacyMasking] = useState<boolean>(true);

  // Settings category tab state
  type SettingsTab = 'provider' | 'ai_features' | 'terminal' | 'logs' | 'appearance' | 'backup' | 'updater';
  const [activeTab, setActiveTab] = useState<SettingsTab>('provider');

  // Sync latest configuration whenever modal opens
  React.useEffect(() => {
    if (isOpen) {
      setFormData({
        ...config,
        autoReviewResult: config.autoReviewResult ?? true,
        agentMode: config.agentMode ?? false,
        maxAgentSteps: config.maxAgentSteps || 5,
      });
      setTestStatus('idle');
      setTestResult('');
      const savedAction = (localStorage.getItem('aiterminal_right_click_action') as any) || 'smart';
      setRightClickAction(savedAction);

      setAutoLogState(isAutoLogEnabled());
      setAutoLogAiState(isAutoLogAiEnabled());
      setLogDirState(getCustomLogDir());
      setPrivacyMasking(isPrivacyMaskingEnabled());
      getDefaultLogDir().then((d) => setDefaultLogDirState(d));
    }
  }, [isOpen, config]);

  if (!isOpen) return null;

  const presets = [
    {
      id: 'deepseek',
      name: lang === 'zh-CN' ? 'DeepSeek (官方)' : 'DeepSeek (Official)',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      desc: lang === 'zh-CN' ? '官方 API' : 'Official API',
    },
    {
      id: 'qwen',
      name: lang === 'zh-CN' ? '阿里云通义千问' : 'Alibaba Cloud Qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      desc: lang === 'zh-CN' ? '阿里兼容端点' : 'Compatible endpoint',
    },
    {
      id: 'openai',
      name: lang === 'zh-CN' ? 'OpenAI (官方)' : 'OpenAI (Official)',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      desc: lang === 'zh-CN' ? '官方端点' : 'Official endpoint',
    },
    {
      id: 'ollama',
      name: lang === 'zh-CN' ? '本地 Ollama' : 'Local Ollama',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5-coder:7b',
      desc: lang === 'zh-CN' ? '完全离线断网' : 'Fully offline',
    },
    {
      id: 'custom',
      name: lang === 'zh-CN' ? '自定义渠道' : 'Custom Provider',
      baseUrl: '',
      model: '',
      desc: lang === 'zh-CN' ? 'OneAPI/第三方中转' : 'OneAPI / Third-party relay',
    },
  ];

  const applyPreset = (preset: (typeof presets)[0]) => {
    setFormData((prev) => ({
      ...prev,
      baseUrl: preset.baseUrl,
      model: preset.model,
    }));
    setTestStatus('idle');
  };

  const handleTestConnection = async () => {
    if (!formData.apiKey && !formData.baseUrl.includes('localhost') && !formData.baseUrl.includes('11434')) {
      setTestStatus('error');
      setTestResult(lang === 'zh-CN' ? '测试失败: 请先填写 API Key (本地 Ollama 除外)' : 'Test failed: Please provide API Key first (except for local Ollama)');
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
    } catch (err: unknown) {
      setTestStatus('error');
      setTestResult(String(err));
    }
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    localStorage.setItem('aiterminal_right_click_action', rightClickAction);
    setAutoLogEnabled(autoLog);
    setAutoLogAiEnabled(autoLogAi);
    setCustomLogDir(logDir);
    setPrivacyMaskingEnabled(privacyMasking);
    onSave(formData);
    onClose();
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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl w-full max-w-3xl overflow-hidden text-slate-100 h-[600px] max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 flex-shrink-0 bg-[#070b14]/50">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-semibold text-sm text-slate-100">{t('settings_title')}</h3>
              <p className="text-xs text-slate-400">
                {lang === 'zh-CN' ? '大模型接入 · AI 智能特性 · 终端交互体验偏好' : 'AI Models · Agent Features · Terminal Preferences'}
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
          <div className="w-48 bg-[#070b14] border-r border-slate-800 p-2.5 space-y-1 flex flex-col overflow-y-auto flex-shrink-0 select-none">
            <button
              type="button"
              onClick={() => setActiveTab('provider')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'provider'
                  ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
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
                  ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <Bot className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{t('ai_agent_features')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('terminal')}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                activeTab === 'terminal'
                  ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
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
                  ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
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
                  ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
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
                  ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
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
                  ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
                  : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <ArrowUpCircle className="w-4 h-4 flex-shrink-0 text-amber-400" />
              <span className="truncate">{t('check_update')}</span>
            </button>
          </div>

          {/* Right settings form */}
          <form onSubmit={handleSave} className="flex-1 flex flex-col overflow-hidden bg-slate-900/60">
            <div className="flex-1 p-6 space-y-4 overflow-y-auto custom-scrollbar">
          {/* ==================== Tab 1: AI Provider ==================== */}
          {activeTab === 'provider' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              {/* Quick Presets */}
              <div>
                <label className="text-xs font-medium text-slate-400 mb-2 block">{t('ai_model_select')}</label>
                <div className="grid grid-cols-3 gap-2">
                  {presets.map((preset) => {
                    const isSelected =
                      (preset.baseUrl && formData.baseUrl === preset.baseUrl) ||
                      (preset.id === 'custom' && !presets.slice(0, 4).some((p) => p.baseUrl === formData.baseUrl));
                    return (
                      <button
                        type="button"
                        key={preset.name}
                        onClick={() => applyPreset(preset)}
                        className={`px-2.5 py-2 rounded-lg text-xs font-medium text-left border transition-all flex flex-col justify-between cursor-pointer ${
                          isSelected
                            ? 'bg-indigo-600/20 border-indigo-500 text-indigo-300 shadow-xs'
                            : 'bg-slate-800/80 hover:bg-slate-800 border-slate-700 text-slate-300'
                        }`}
                      >
                        <span className="font-semibold text-slate-200 truncate">{preset.name}</span>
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
                  onChange={(e) => {
                    setFormData({ ...formData, baseUrl: e.target.value });
                    setTestStatus('idle');
                  }}
                  placeholder="https://api.openai.com/v1"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  {lang === 'zh-CN'
                    ? (lang === 'zh-CN' ? '智能兼容：支持直接填域名、带 /v1 或完整端点，后台具备自动候选端点探测与容错回退机制' : 'Smart compatibility: supports domain root, /v1, or full endpoint with candidate probing fallback')
                    : 'Smart fallback: Automatically resolves endpoints, detects /v1 routes and protocol compatibility'}
                </p>
              </div>

              {/* Model Name */}
              <div>
                <label className="text-xs font-medium text-slate-300 mb-1 flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-slate-400" />
                  {t('api_model_name')}
                </label>
                <input
                  type="text"
                  value={formData.model}
                  onChange={(e) => {
                    setFormData({ ...formData, model: e.target.value });
                    setTestStatus('idle');
                  }}
                  placeholder="gpt-4o-mini / deepseek-chat / qwen-plus"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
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
                  onChange={(e) => {
                    setFormData({ ...formData, apiKey: e.target.value });
                    setTestStatus('idle');
                  }}
                  placeholder="sk-..."
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  {lang === 'zh-CN'
                    ? (lang === 'zh-CN' ? '留空将自动使用本地智能离线启发式规则（支持常见进程、磁盘、端口、目录导航）' : 'Leave empty to use built-in offline heuristic rules for common ops')
                    : 'Leave blank to use local intelligent offline heuristics (processes, disk, ports, directories)'}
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
                    {testStatus === 'testing' ? (lang === 'zh-CN' ? '正在连接模型接口进行握手测试...' : 'Testing connection to model endpoint...') : testResult}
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
                    checked={formData.agentMode ?? false}
                    onChange={(e) => setFormData({ ...formData, agentMode: e.target.checked })}
                    className="w-4 h-4 rounded text-indigo-600 bg-slate-800 border-slate-700 focus:ring-indigo-500 cursor-pointer"
                  />
                </div>
                {formData.agentMode && (
                  <div className="pt-2 border-t border-indigo-900/40 flex items-center justify-between text-xs text-slate-300">
                    <span>{lang === 'zh-CN' ? '自动化最大循环步骤上限:' : 'Max Agent Autonomous Steps:'}</span>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={1}
                        max={15}
                        value={formData.maxAgentSteps || 5}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            maxAgentSteps: Math.max(1, Math.min(15, parseInt(e.target.value) || 5)),
                          })
                        }
                        className="w-16 px-2 py-1 bg-slate-900 border border-indigo-700/50 rounded text-center text-xs font-mono text-indigo-200"
                      />
                      <span className="text-slate-500 text-[11px]">{lang === 'zh-CN' ? '步' : 'steps'}</span>
                    </div>
                  </div>
                )}
              </div>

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
                    {showPromptDetails ? (lang === 'zh-CN' ? '收起配置' : 'Collapse') : (lang === 'zh-CN' ? '展开自定义' : 'Expand')}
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

              {/* Terminal auto-wrap info card */}
              <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/40 space-y-1.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                    <WrapText className="w-3.5 h-3.5 text-emerald-400" />
                    <span>{t('auto_line_wrap_title')}</span>
                  </div>
                  <span className="text-[10px] bg-emerald-950 text-emerald-300 border border-emerald-800/60 px-1.5 py-0.2 rounded font-medium">
                    {lang === 'zh-CN' ? '已启用' : 'Enabled'}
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
                    {lang === 'zh-CN' ? '实时拖拽' : 'Resizable'}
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
                    placeholder={defaultLogDir || 'C:\\Users\\...\\Documents\\AITerminal\\logs'}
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

          {/* ==================== Tab 5: Theme & Language ==================== */}
          {activeTab === 'appearance' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              {/* UI Language Switcher */}
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <Languages className="w-4 h-4 text-indigo-400" />
                    <span>{t('lang_switch')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    {lang === 'zh-CN' ? '采用纯中文或纯英文本地化文案，杜绝中英夹杂与生硬翻译' : 'Pure localized UI without mixed or raw translations'}
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setLanguage('zh-CN')}
                    className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${
                      lang === 'zh-CN'
                        ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-200">简体中文 (zh-CN)</span>
                      {lang === 'zh-CN' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    </div>
                    <p className="text-[10px] text-slate-400 mt-1">{lang === 'zh-CN' ? '纯中文界面与原生操作指引' : 'Simplified Chinese Interface'}</p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setLanguage('en-US')}
                    className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${
                      lang === 'en-US'
                        ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-200">English (en-US)</span>
                      {lang === 'en-US' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    </div>
                    <p className="text-[10px] text-slate-400 mt-1">Pure English UI and hints</p>
                  </button>
                </div>
              </div>

              {/* Theme Switcher */}
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <Palette className="w-4 h-4 text-purple-400" />
                    <span>{t('theme_switch')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    {lang === 'zh-CN' ? '内置 7 款精选专业终端主题，主窗体与全屏 TUI 终端色彩无缝同步' : '7 curated themes with synchronized window and terminal colors'}
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-2 max-h-[220px] overflow-y-auto pr-1">
                  {allThemes.map((thm) => {
                    const isCurrent = theme.id === thm.id;
                    return (
                      <button
                        type="button"
                        key={thm.id}
                        onClick={() => setTheme(thm.id)}
                        className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer flex flex-col justify-between ${
                          isCurrent
                            ? 'bg-purple-600/20 border-purple-500 text-purple-200 shadow-xs'
                            : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-slate-200 truncate">
                            {lang === 'zh-CN' ? thm.name : thm.enName}
                          </span>
                          {isCurrent && <Check className="w-3.5 h-3.5 text-purple-400" />}
                        </div>
                        <div className="flex items-center gap-1.5 mt-2">
                          <span
                            className="w-3 h-3 rounded-full border border-white/20"
                            style={{ backgroundColor: thm.terminal.background }}
                            title="Terminal Background"
                          />
                          <span
                            className="w-3 h-3 rounded-full border border-white/20"
                            style={{ backgroundColor: thm.terminal.foreground }}
                            title="Foreground"
                          />
                          <span
                            className="w-3 h-3 rounded-full border border-white/20"
                            style={{ backgroundColor: thm.terminal.green }}
                            title="Accent Green"
                          />
                          <span
                            className="w-3 h-3 rounded-full border border-white/20"
                            style={{ backgroundColor: thm.terminal.blue }}
                            title="Accent Blue"
                          />
                          <span
                            className="w-3 h-3 rounded-full border border-white/20"
                            style={{ backgroundColor: thm.terminal.cyan }}
                            title="Accent Cyan"
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* ==================== Tab 6: Backup & Credentials ==================== */}
          {activeTab === 'backup' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              {/* Session persistent storage location */}
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-2">
                <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                  <FolderOpen className="w-4 h-4 text-emerald-400" />
                  <span>{t('data_storage_path_title')}</span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  {t('data_storage_path_desc')}
                </p>
                <div className="p-2.5 bg-slate-900/90 rounded border border-slate-800 text-[11px] font-mono text-emerald-300 break-all select-all">
                  %LOCALAPPDATA%\aiterminal\EBWebView\Default\Local Storage\leveldb\
                </div>
              </div>

              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    <span>{t('backup_title')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    {lang === 'zh-CN'
                      ? (lang === 'zh-CN' ? '会话配置包含服务器 IP、SSH 账号密码及认证私钥。系统提供高强度 AES-256-GCM + PBKDF2 加密保护，严防凭据外泄。' : 'Session configs contain host IPs, passwords, and private keys. AES-256-GCM + PBKDF2 encryption protects against data leakage.')
                      : 'Session configurations include hosts, SSH credentials, and private keys. High-strength AES-256-GCM + PBKDF2 encryption is supported.'}
                  </p>
                </div>

                <div className="pt-2 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={onOpenBackup}
                    className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition-all shadow-md flex items-center gap-2 cursor-pointer"
                  >
                    <ShieldCheck className="w-4 h-4" />
                    <span>{lang === 'zh-CN' ? '打开会话与凭据备份中心' : 'Open Credential Backup Center'}</span>
                  </button>
                </div>
              </div>

              <div className="p-3.5 rounded-lg border border-slate-800 bg-slate-950/40 text-[11px] text-slate-400 space-y-2">
                <div className="font-semibold text-slate-300">{lang === 'zh-CN' ? '安全设计说明：' : 'Security Architecture:'}</div>
                <ul className="list-disc list-inside space-y-1 text-slate-400">
                  <li><strong>{lang === 'zh-CN' ? '加密导出：' : 'Encrypted Export: '}</strong>{lang === 'zh-CN' ? '使用主密码作为密钥派生源，经 100,000 次 PBKDF2 迭代派生密钥，以 AES-256-GCM 封装输出。' : 'Derives key from master password via 100,000 PBKDF2 iterations and encrypts using AES-256-GCM.'}</li>
                  <li><strong>{lang === 'zh-CN' ? '明文导出：' : 'Plain Export: '}</strong>{lang === 'zh-CN' ? '适合在纯本地隔离环境内批量阅读、审查或通过脚本生成配置。' : 'Suitable for offline isolated environments or automation scripts.'}</li>
                  <li><strong>{lang === 'zh-CN' ? '导入还原：' : 'Import: '}</strong>{lang === 'zh-CN' ? '支持增量合并或全量覆盖已有会话配置。' : 'Supports merge or full overwrite modes.'}</li>
                </ul>
              </div>
            </div>
          )}

          {/* ==================== Tab 7: Software Update ==================== */}
          {activeTab === 'updater' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <ArrowUpCircle className="w-4 h-4 text-amber-400" />
                    <span>{t('check_update')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    {lang === 'zh-CN'
                      ? (lang === 'zh-CN' ? '预先实现程序在线升级更新的能力。支持配置自定义升级服务器端点，在发布新版本时即刻获得新特性与安全补丁。' : 'Software online updates. Supports custom endpoints to receive updates and security patches.')
                      : 'Built-in software update system. Supports custom update server endpoints to retrieve latest features and patches.'}
                  </p>
                </div>

                <div className="pt-2 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={onOpenUpdater}
                    className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-all shadow-md flex items-center gap-2 cursor-pointer"
                  >
                    <ArrowUpCircle className="w-4 h-4" />
                    <span>{lang === 'zh-CN' ? '立即检查新版本' : 'Check for Updates Now'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

            </div>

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
                  AITerminal v0.1.0 · {lang === 'zh-CN' ? '设置实时生效' : 'Settings take effect immediately'}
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
