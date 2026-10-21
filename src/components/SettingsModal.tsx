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
} from 'lucide-react';

interface SettingsModalProps {
  config: AiConfig;
  isOpen: boolean;
  onClose: () => void;
  onSave: (config: AiConfig) => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  config,
  isOpen,
  onClose,
  onSave,
}) => {
  const [formData, setFormData] = useState<AiConfig>({ ...config });
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResult, setTestResult] = useState<string>('');
  const [showPromptDetails, setShowPromptDetails] = useState(false);
  const [rightClickAction, setRightClickAction] = useState<'smart' | 'paste' | 'menu'>('smart');

  // 需求 3: 分内容块设置标签状态
  type SettingsTab = 'provider' | 'ai_features' | 'terminal';
  const [activeTab, setActiveTab] = useState<SettingsTab>('provider');

  // 确保每次打开设置时同步最新配置 (React Hook 必须在任何 return 之前执行)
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
    }
  }, [isOpen, config]);

  if (!isOpen) return null;

  const presets = [
    {
      name: 'DeepSeek (官方)',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      desc: '官方 API',
    },
    {
      name: '阿里云通义千问',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      desc: '阿里兼容端点',
    },
    {
      name: 'OpenAI (官方)',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      desc: '官方端点',
    },
    {
      name: '本地 Ollama',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5-coder:7b',
      desc: '完全离线断网',
    },
    {
      name: '自定义渠道',
      baseUrl: '',
      model: '',
      desc: 'OneAPI/第三方中转',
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
      setTestResult('测试失败: 请先填写 API Key (本地 Ollama 除外)');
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
    onSave(formData);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in">
      <div className="bg-slate-900 border border-slate-700 rounded-xl shadow-2xl w-full max-w-xl overflow-hidden text-slate-100 max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 flex-shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-semibold text-sm text-slate-100">系统与终端设置 (Settings)</h3>
              <p className="text-xs text-slate-400">大模型接入 · AI 智能特性 · 终端交互体验偏好</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 内容块分类导航标签栏 (需求 3: 分内容块设置) */}
        <div className="flex items-center px-5 border-b border-slate-800 bg-[#070b14] gap-2 flex-shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('provider')}
            className={`flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium border-b-2 transition-all cursor-pointer ${
              activeTab === 'provider'
                ? 'border-indigo-500 text-indigo-300 font-semibold bg-indigo-500/5'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Globe className="w-3.5 h-3.5" />
            <span>大模型接入</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('ai_features')}
            className={`flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium border-b-2 transition-all cursor-pointer ${
              activeTab === 'ai_features'
                ? 'border-indigo-500 text-indigo-300 font-semibold bg-indigo-500/5'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            <span>AI 与 Agent 特性</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('terminal')}
            className={`flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium border-b-2 transition-all cursor-pointer ${
              activeTab === 'terminal'
                ? 'border-indigo-500 text-indigo-300 font-semibold bg-indigo-500/5'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <TerminalIcon className="w-3.5 h-3.5" />
            <span>终端交互与行为</span>
          </button>
        </div>

        {/* Form Body - 根据所选内容块渲染对应设置项 */}
        <form onSubmit={handleSave} className="p-5 space-y-4 overflow-y-auto flex-1 custom-scrollbar">
          {/* ==================== 内容块 1: 大模型接入 ==================== */}
          {activeTab === 'provider' && (
            <div className="space-y-4 animate-in fade-in-50 duration-150">
              {/* Quick Presets */}
              <div>
                <label className="text-xs font-medium text-slate-400 mb-2 block">快捷模型与渠道选择</label>
                <div className="grid grid-cols-3 gap-2">
                  {presets.map((preset) => {
                    const isSelected =
                      (preset.baseUrl && formData.baseUrl === preset.baseUrl) ||
                      (preset.name === '自定义渠道' && !presets.slice(0, 4).some((p) => p.baseUrl === formData.baseUrl));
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
                  API 接口地址 (Base URL)
                </label>
                <input
                  type="text"
                  value={formData.baseUrl}
                  onChange={(e) => {
                    setFormData({ ...formData, baseUrl: e.target.value });
                    setTestStatus('idle');
                  }}
                  placeholder="https://api.openai.com/v1 或 自定义端点"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  智能兼容：支持直接填域名、带 /v1 或完整端点，后台具备自动候选端点探测与容错回退机制
                </p>
              </div>

              {/* Model Name */}
              <div>
                <label className="text-xs font-medium text-slate-300 mb-1 flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-slate-400" />
                  模型名称 (Model Name)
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
                  API Key 密钥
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
                  留空将自动使用本地智能离线启发式规则（支持常见进程、磁盘、端口、目录导航）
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
                    {testStatus === 'testing' ? '正在连接模型接口进行握手测试...' : testResult}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* ==================== 内容块 2: AI 特性与 Agent ==================== */}
          {activeTab === 'ai_features' && (
            <div className="space-y-3.5 animate-in fade-in-50 duration-150">
              {/* Enable AI Interaction Toggle */}
              <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/40 flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4 text-indigo-400" />
                    <span className="text-xs font-semibold text-slate-200">启用终端原生 AI 交互</span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">在终端直接输入自然语言或 # 唤起 Workbench 命令审批流</p>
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
                    <span className="text-xs font-semibold text-slate-200">启用命令执行结果智能复盘与追问</span>
                    <span className="text-[10px] bg-cyan-950/80 text-cyan-300 border border-cyan-800/60 px-1.5 py-0.2 rounded">Workbench 特性</span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">执行完命令后自动感知终端输出，大模型总结结果、诊断分析并建议下一步</p>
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
                      <span className="text-xs font-semibold text-indigo-200">【Agent 任务自动化模式】</span>
                      <span className="text-[10px] bg-indigo-900/80 text-indigo-300 border border-indigo-700/60 px-1.5 py-0.2 rounded font-mono">自主循环</span>
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      赋予 AI 自主循环排查能力：安全只读命令自动规划并连续执行，直到总体目标达成
                    </p>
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
                    <span>自动化最大循环步骤上限:</span>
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
                      <span className="text-slate-500 text-[11px]">步 (防无限死循环)</span>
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
                    终端预置系统提示词 (System Prompt)
                  </div>
                  <span className="text-[11px] text-indigo-400 hover:text-indigo-300">
                    {showPromptDetails ? '收起配置' : '展开自定义'}
                  </span>
                </div>

                {showPromptDetails && (
                  <div className="mt-2.5 space-y-2">
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      系统已预置精通终端运维的高级专家角色，自动感知宿主操作系统（PowerShell / Linux Bash）并结合终端上下文。如需为大模型补充专属指令习惯，可在下方自定义追加。
                    </p>
                    <textarea
                      rows={3}
                      value={formData.systemPrompt || ''}
                      onChange={(e) => setFormData({ ...formData, systemPrompt: e.target.value })}
                      placeholder="留空则使用默认预置运维专家提示词。例如：优先使用 PowerShell 管道命令，或偏好简写别名..."
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 resize-none leading-relaxed"
                    />
                    {formData.systemPrompt && (
                      <button
                        type="button"
                        onClick={() => setFormData({ ...formData, systemPrompt: '' })}
                        className="text-[10px] text-slate-400 hover:text-slate-200 underline"
                      >
                        恢复默认预置提示词
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ==================== 内容块 3: 终端交互与行为 ==================== */}
          {activeTab === 'terminal' && (
            <div className="space-y-3.5 animate-in fade-in-50 duration-150">
              {/* 终端鼠标右键交互行为配置 */}
              <div className="border border-slate-800 rounded-lg p-3 bg-slate-950/40">
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300 mb-2">
                  <MousePointer className="w-3.5 h-3.5 text-indigo-400" />
                  终端鼠标右键交互行为 (Right-Click Action)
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
                      <span>智能模式 (推荐)</span>
                      {rightClickAction === 'smart' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      无选区时快速粘贴，有选区时弹出菜单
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
                      <span>快速粘贴</span>
                      {rightClickAction === 'paste' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      右键直接粘贴剪贴板，Shift+右键呼出菜单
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
                      <span>上下文菜单</span>
                      {rightClickAction === 'menu' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1 leading-normal">
                      右键始终弹出菜单 (含复制、粘贴、分屏等)
                    </div>
                  </button>
                </div>
                <p className="text-[10px] text-slate-500 mt-2">
                  提示：在任何模式下，按住 <span className="text-slate-400 font-mono">Shift + 鼠标右键</span> 均可随时呼出完整上下文菜单。
                </p>
              </div>

              {/* 终端命令超宽自动折行说明卡片 */}
              <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/40 space-y-1.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                    <WrapText className="w-3.5 h-3.5 text-emerald-400" />
                    <span>终端命令与回显自适应折行 (Auto Line Wrap)</span>
                  </div>
                  <span className="text-[10px] bg-emerald-950 text-emerald-300 border border-emerald-800/60 px-1.5 py-0.2 rounded font-medium">
                    已启用
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  终端命令行输入框与历史回显流已全面支持超长命令自适应折行。当输入或执行超长指令时，内容会在超出屏幕边缘时平滑换行，绝无横向滚动条阻碍。
                </p>
              </div>

              {/* 会话导航栏宽度调整说明卡片 */}
              <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/40 space-y-1.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                    <Sliders className="w-3.5 h-3.5 text-cyan-400" />
                    <span>会话导航栏横向宽度调整 (Sidebar Resizing)</span>
                  </div>
                  <span className="text-[10px] bg-cyan-950 text-cyan-300 border border-cyan-800/60 px-1.5 py-0.2 rounded font-medium">
                    实时拖拽
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  可在左侧会话导航栏右边缘直接横向拖动鼠标自由调整宽度（范围 180px ~ 600px），配置会自动保存，双击边缘手柄可一键恢复为默认 256px 宽度。
                </p>
              </div>
            </div>
          )}

          {/* Footer */}
          <div className="pt-3 border-t border-slate-800 flex items-center justify-between">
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
                测试连接
              </button>
            ) : (
              <div className="text-[11px] text-slate-500 font-mono">
                AITerminal v0.1.0 · 设置实时生效
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-slate-400 hover:bg-slate-800 transition-colors cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 transition-colors shadow-md cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                保存配置
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
