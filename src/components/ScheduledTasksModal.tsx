import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import {
  Bell,
  Bot,
  Check,
  Clock,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  History,
  Loader2,
  Mail,
  Play,
  Plus,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AiSkill,
  EmailNotifyConfig,
  HubDeployRecipe,
  HubSkillItem,
  McpServerConfig,
  ReportTemplate,
  RiskLevel,
  SavedSession,
  ScheduledRemediationAction,
  ScheduledRunRecord,
  ScheduledTask,
} from '../types';
import { useI18n } from '../utils/i18n';
import { MarkdownRenderer } from './MarkdownRenderer';
import {
  createDefaultScheduledTask,
  createScheduledTaskFromRecipe,
  createScheduledTaskFromSkill,
  getEmailNotifyConfig,
  getReportTemplates,
  getScheduledTasks,
  getSchedulerGlobalAllowlist,
  saveCustomReportTemplates,
  saveEmailNotifyConfig,
  saveScheduledTasks,
} from '../utils/scheduledTasks';
import { getSavedAiSkills } from '../utils/aiSkills';
import { BUILTIN_HUB_SKILLS } from '../data/builtinHubCatalog';
import { getHubCustomSkills } from '../utils/hubStorage';
import { getApprovalMode, getSavedMcpServers } from '../utils/aiEcosystem';
import { getErrorMessage, ignoreNonFatal } from '../utils/errorHandling';
import { Z_LAYER } from '../utils/zIndex';

interface ScheduledTasksModalProps {
  isOpen: boolean;
  onClose: () => void;
  savedSessions: SavedSession[];
  initialTaskId?: string | null;
  initialSkill?: HubSkillItem | null;
  onConsumedInitialSkill?: () => void;
  initialRecipe?: HubDeployRecipe | null;
  onConsumedInitialRecipe?: () => void;
  onOpenGlobalSafetySettings?: () => void;
}

type LeftSection = 'tasks' | 'templates' | 'email';

export const ScheduledTasksModal: React.FC<ScheduledTasksModalProps> = ({
  isOpen,
  onClose,
  savedSessions,
  initialTaskId,
  initialSkill,
  onConsumedInitialSkill,
  initialRecipe,
  onConsumedInitialRecipe,
  onOpenGlobalSafetySettings,
}) => {
  const { t, lang } = useI18n();

  const [section, setSection] = useState<LeftSection>('tasks');
  const [tasks, setTasks] = useState<ScheduledTask[]>(() => getScheduledTasks());
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    () => initialTaskId || getScheduledTasks()[0]?.id || null
  );
  const [taskSubTab, setTaskSubTab] = useState<'config' | 'history'>('config');

  const [templates, setTemplates] = useState<ReportTemplate[]>(() => getReportTemplates(lang));
  const [selectedTplId, setSelectedTplId] = useState<string>(
    () => getReportTemplates(lang)[0]?.id || 'tpl-linux-patrol'
  );

  const [globalAllowlist, setGlobalAllowlist] = useState<string[]>(() => getSchedulerGlobalAllowlist());
  const [globalApprovalMode, setGlobalApprovalMode] = useState<'manual' | 'safe' | 'full'>(() => getApprovalMode());
  const [enabledMcpServers, setEnabledMcpServers] = useState<McpServerConfig[]>(() =>
    getSavedMcpServers().filter((m) => m.enabled)
  );
  const [promptPreviewMd, setPromptPreviewMd] = useState<boolean>(false);

  const [emailCfg, setEmailCfg] = useState<EmailNotifyConfig>(() => getEmailNotifyConfig(true));
  const [showSmtpPass, setShowSmtpPass] = useState(false);
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailFeedback, setEmailFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  const [runs, setRuns] = useState<ScheduledRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);
  const [remediationRunning, setRemediationRunning] = useState<string | null>(null);
  const [remediationResult, setRemediationResult] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [assessedRisk, setAssessedRisk] = useState<RiskLevel>('safe');
  const [targetSearch, setTargetSearch] = useState<string>('');

  const cliSessions = useMemo(
    () =>
      savedSessions.filter(
        (s) => s.type === 'ssh' || s.type === 'telnet' || s.type === 'serial' || s.type === 'local'
      ),
    [savedSessions]
  );

  const filteredTargetOptions = useMemo(() => {
    const all = [
      { id: 'local', label: t('sched_target_local'), searchText: 'local localhost 宿主机' },
      ...cliSessions.map((s) => ({
        id: s.id,
        label: `${s.name}${s.host ? ` (${s.host})` : ''}`,
        searchText: `${s.name || ''} ${s.host || ''} ${s.user || ''} ${s.type || ''} ${s.serialPort || ''}`.toLowerCase(),
      })),
    ];
    const q = targetSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter((opt) => opt.searchText.includes(q));
  }, [cliSessions, targetSearch, t]);

  const availableSkills = useMemo(() => {
    if (!isOpen) return [];
    const map = new Map<
      string,
      Pick<
        AiSkill,
        'id' | 'name' | 'nameZh' | 'slashCommand' | 'instructions' | 'defaultCommands' | 'recommendedCron' | 'executionModeHint'
      >
    >();
    const hubOverrides = getHubCustomSkills();
    for (const s of getSavedAiSkills()) {
      map.set(s.id, s);
    }
    for (const h of BUILTIN_HUB_SKILLS) {
      const effective = hubOverrides[h.id] ? { ...h, ...hubOverrides[h.id] } : h;
      if (!map.has(h.id)) {
        map.set(h.id, effective);
      } else {
        const cur = map.get(h.id)!;
        map.set(h.id, {
          ...cur,
          defaultCommands: cur.defaultCommands || effective.defaultCommands,
          recommendedCron: cur.recommendedCron || effective.recommendedCron,
          executionModeHint: cur.executionModeHint || effective.executionModeHint,
          instructions: hubOverrides[h.id]
            ? effective.instructions
            : cur.instructions && cur.instructions.length >= effective.instructions.length
            ? cur.instructions
            : effective.instructions,
        });
      }
    }
    for (const [id, custom] of Object.entries(hubOverrides)) {
      if (!map.has(id)) {
        map.set(id, custom);
      }
    }
    return Array.from(map.values());
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const loadedTasks = getScheduledTasks();
    setTemplates(getReportTemplates(lang));
    setEmailCfg(getEmailNotifyConfig(true));
    setGlobalAllowlist(getSchedulerGlobalAllowlist());
    setGlobalApprovalMode(getApprovalMode());
    setEnabledMcpServers(getSavedMcpServers().filter((m) => m.enabled));

    if (initialSkill) {
      const created = createScheduledTaskFromSkill(initialSkill, lang === 'zh-CN');
      const next = [created, ...loadedTasks];
      setTasks(next);
      saveScheduledTasks(next);
      setSelectedTaskId(created.id);
      setSection('tasks');
      setTaskSubTab('config');
      onConsumedInitialSkill?.();
      return;
    }

    if (initialRecipe) {
      const created = createScheduledTaskFromRecipe(initialRecipe, lang === 'zh-CN');
      const next = [created, ...loadedTasks];
      setTasks(next);
      saveScheduledTasks(next);
      setSelectedTaskId(created.id);
      setSection('tasks');
      setTaskSubTab('config');
      onConsumedInitialRecipe?.();
      return;
    }

    setTasks(loadedTasks);
    if (initialTaskId && loadedTasks.some((tk) => tk.id === initialTaskId)) {
      setSelectedTaskId(initialTaskId);
      setSection('tasks');
      setTaskSubTab('history');
    } else if (loadedTasks.length > 0) {
      setSelectedTaskId((prev) =>
        prev && loadedTasks.some((tk) => tk.id === prev) ? prev : loadedTasks[0].id
      );
    }
  }, [isOpen, initialTaskId, initialSkill, initialRecipe, lang, onConsumedInitialSkill, onConsumedInitialRecipe]);

  const activeTask = useMemo(
    () => tasks.find((tk) => tk.id === selectedTaskId) || null,
    [tasks, selectedTaskId]
  );

  const activeTemplate = useMemo(
    () => templates.find((tp) => tp.id === selectedTplId) || templates[0] || null,
    [templates, selectedTplId]
  );

  // Assess risk of activeTask.command via Rust backend whenever command changes
  useEffect(() => {
    if (!isOpen || !activeTask?.command.trim()) {
      setAssessedRisk('safe');
      return;
    }
    let cancelled = false;
    invoke<{ level: RiskLevel }>('assess_command_risk', { command: activeTask.command })
      .then((res) => {
        if (!cancelled && res?.level) {
          setAssessedRisk(res.level);
        }
      })
      .catch(() => {
        if (!cancelled) setAssessedRisk('safe');
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, activeTask?.command]);

  const loadRunsForTask = async (taskId: string) => {
    setRunsLoading(true);
    try {
      const list = await invoke<ScheduledRunRecord[]>('list_scheduled_task_runs', { taskId });
      setRuns(Array.isArray(list) ? list : []);
    } catch {
      setRuns([]);
    } finally {
      setRunsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen && section === 'tasks' && taskSubTab === 'history' && selectedTaskId) {
      void loadRunsForTask(selectedTaskId);
    }
  }, [isOpen, section, taskSubTab, selectedTaskId]);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2600);
  };

  if (!isOpen) return null;

  const updateActiveTask = (patch: Partial<ScheduledTask>, invalidateAuth = false) => {
    if (!activeTask) return;
    setTasks((prev) =>
      prev.map((item) => {
        if (item.id !== activeTask.id) return item;
        const updated: ScheduledTask = {
          ...item,
          ...patch,
          updatedAtMs: Date.now(),
        };
        if (invalidateAuth) {
          updated.authorizationHash = null;
          updated.allowUnattendedHighRisk = false;
        }
        return updated;
      })
    );
  };

  const handleCreateTask = () => {
    const created = createDefaultScheduledTask(`${t('sched_tab_tasks')} #${tasks.length + 1}`);
    const next = [created, ...tasks];
    setTasks(next);
    saveScheduledTasks(next);
    setSelectedTaskId(created.id);
    setSection('tasks');
    setTaskSubTab('config');
  };

  const handleSaveTasks = () => {
    const normalized = tasks.map((item) =>
      item.id === activeTask?.id ? { ...item, riskLevel: assessedRisk } : item
    );
    setTasks(normalized);
    saveScheduledTasks(normalized);
    showToast(t('sched_saved_toast'));
  };

  const handleSignHighRiskTask = async () => {
    if (!activeTask) return;
    try {
      const hash = await invoke<string>('compute_scheduled_task_auth_hash', {
        targetSessionIds: activeTask.targetSessionIds,
        command: activeTask.command,
        precheckCommand: activeTask.precheckCommand || null,
      });
      const next = tasks.map((item) =>
        item.id === activeTask.id
          ? {
              ...item,
              riskLevel: assessedRisk,
              allowUnattendedHighRisk: true,
              authorizationHash: hash,
              updatedAtMs: Date.now(),
            }
          : item
      );
      setTasks(next);
      saveScheduledTasks(next);
      showToast(t('sched_high_risk_signed_badge'));
    } catch (err: unknown) {
      showToast(getErrorMessage(err));
    }
  };

  const handleDeleteTask = (id: string) => {
    const next = tasks.filter((item) => item.id !== id);
    setTasks(next);
    saveScheduledTasks(next);
    invoke('delete_scheduled_task_runs', { taskId: id }).catch(ignoreNonFatal('ScheduledTasksModal'));
    if (selectedTaskId === id) {
      setSelectedTaskId(next[0]?.id || null);
    }
  };

  const handleRunNow = async (taskId: string) => {
    handleSaveTasks();
    setRunningTaskId(taskId);
    try {
      // Allow brief tick for App.tsx sync_scheduler_state
      await new Promise((r) => setTimeout(r, 150));
      await invoke<ScheduledRunRecord>('run_scheduled_task_now', { taskId });
      setTaskSubTab('history');
      await loadRunsForTask(taskId);
    } catch (err: unknown) {
      showToast(getErrorMessage(err));
    } finally {
      setRunningTaskId(null);
    }
  };

  const handleAddAllowlistAction = async () => {
    if (!activeTask) return;
    const newAction: ScheduledRemediationAction = {
      id: `rem-${Date.now()}`,
      label: '',
      command: '',
      verifyCommand: '',
      authHash: '',
    };
    updateActiveTask({
      onFailure: {
        ...activeTask.onFailure,
        allowlistedRemediations: [...activeTask.onFailure.allowlistedRemediations, newAction],
      },
    });
  };

  const handleUpdateAllowlistAction = async (
    idx: number,
    patch: Partial<ScheduledRemediationAction>
  ) => {
    if (!activeTask) return;
    const copy = activeTask.onFailure.allowlistedRemediations.map((r, i) =>
      i === idx ? { ...r, ...patch } : r
    );
    const target = copy[idx];
    if (target && target.command.trim()) {
      try {
        target.authHash = await invoke<string>('compute_scheduled_remediation_hash', {
          command: target.command,
          verifyCommand: target.verifyCommand || null,
        });
      } catch {
        target.authHash = '';
      }
    }
    updateActiveTask({
      onFailure: {
        ...activeTask.onFailure,
        allowlistedRemediations: copy,
      },
    });
  };

  const handleCreateTemplate = () => {
    const tpl: ReportTemplate = {
      id: `tpl-custom-${Date.now()}`,
      name: `Custom Report #${templates.filter((x) => !x.builtin).length + 1}`,
      format: 'markdown',
      builtin: false,
      updatedAtMs: Date.now(),
      content:
        '# {{task.name}}\n\n- Date: {{run.date}}\n- Status: {{run.status}}\n\n{{hosts_table}}\n\n## AI Summary\n{{ai.summary}}\n\n## Output\n```text\n{{raw_output}}\n```\n',
    };
    const next = [...templates, tpl];
    setTemplates(next);
    saveCustomReportTemplates(next);
    setSelectedTplId(tpl.id);
    setSection('templates');
  };

  const handleSaveTemplate = () => {
    saveCustomReportTemplates(templates);
    showToast(t('sched_saved_toast'));
  };

  const handleDeleteTemplate = (id: string) => {
    const next = templates.filter((tp) => tp.id !== id || tp.builtin);
    setTemplates(next);
    saveCustomReportTemplates(next);
    setSelectedTplId(next[0]?.id || 'tpl-linux-patrol');
  };

  const handleSaveEmail = () => {
    saveEmailNotifyConfig(emailCfg);
    setEmailFeedback({ ok: true, msg: t('sched_saved_toast') });
  };

  const handleTestEmail = async () => {
    saveEmailNotifyConfig(emailCfg);
    setEmailBusy(true);
    setEmailFeedback(null);
    try {
      await invoke('test_email_notification', { config: emailCfg, language: lang });
      setEmailFeedback({ ok: true, msg: t('sched_email_test_ok') });
    } catch (err: unknown) {
      setEmailFeedback({ ok: false, msg: getErrorMessage(err) });
    } finally {
      setEmailBusy(false);
    }
  };

  const handleApproveProposedRemediation = async (sessionId: string, command: string) => {
    const key = `${sessionId}:${command}`;
    setRemediationRunning(key);
    setRemediationResult(null);
    try {
      const out = await invoke<string>('execute_proposed_remediation', {
        sessionId,
        command,
      });
      setRemediationResult(out);
    } catch (err: unknown) {
      setRemediationResult(`Error: ${getErrorMessage(err)}`);
    } finally {
      setRemediationRunning(null);
    }
  };

  const isHighRisk = assessedRisk === 'warning' || assessedRisk === 'critical';

  const modalContent = (
    <div className={`fixed inset-0 bg-black/75 backdrop-blur-md flex items-center justify-center p-4 ${Z_LAYER.MODAL}`}>
      <div
        className="w-full max-w-5xl h-[740px] max-h-[90vh] rounded-2xl border border-slate-800/90 bg-[#0c1220] shadow-2xl flex flex-col overflow-hidden text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-800/80 bg-slate-950/70 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500/25 to-sky-500/25 border border-indigo-500/40 flex items-center justify-center text-indigo-300 shrink-0">
              <Clock className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white truncate">{t('sched_title')}</h2>
              <p className="text-[11px] text-slate-400 truncate">{t('sched_subtitle')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {toast && (
              <span className="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-[11px] text-emerald-300">
                {toast}
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Two-Column Body */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left Navigation & List Column */}
          <div className="w-64 border-r border-slate-800/80 bg-slate-950/40 flex flex-col shrink-0">
            <div className="p-2.5 space-y-1 border-b border-slate-800/80">
              {(
                [
                  { id: 'tasks' as LeftSection, label: t('sched_tab_tasks'), icon: Clock },
                  { id: 'templates' as LeftSection, label: t('sched_tab_templates'), icon: FileText },
                  { id: 'email' as LeftSection, label: t('sched_tab_email'), icon: Mail },
                ] as const
              ).map((nav) => {
                const Icon = nav.icon;
                const active = section === nav.id;
                return (
                  <button
                    key={nav.id}
                    type="button"
                    onClick={() => setSection(nav.id)}
                    className={`w-full px-3 py-2 rounded-xl flex items-center gap-2.5 text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-indigo-500/18 text-indigo-200 border border-indigo-500/40'
                        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900/60 border border-transparent'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{nav.label}</span>
                  </button>
                );
              })}
            </div>

            {section === 'tasks' && (
              <div className="flex-1 min-h-0 flex flex-col p-2.5 gap-2">
                <button
                  type="button"
                  onClick={handleCreateTask}
                  className="w-full py-1.5 px-3 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('sched_new_task')}</span>
                </button>
                <div className="flex-1 overflow-y-auto space-y-1 pr-0.5">
                  {tasks.length === 0 ? (
                    <div className="text-[11px] text-slate-500 p-3 text-center">
                      {t('sched_empty_tasks')}
                    </div>
                  ) : (
                    tasks.map((tk) => {
                      const isSel = tk.id === selectedTaskId;
                      const dotColor =
                        tk.lastStatus === 'success'
                          ? 'bg-emerald-400'
                          : tk.lastStatus
                          ? 'bg-rose-400'
                          : tk.enabled
                          ? 'bg-sky-400'
                          : 'bg-slate-600';
                      return (
                        <button
                          key={tk.id}
                          type="button"
                          onClick={() => setSelectedTaskId(tk.id)}
                          className={`w-full text-left px-2.5 py-2 rounded-lg border transition-colors cursor-pointer ${
                            isSel
                              ? 'bg-slate-800/80 border-indigo-500/50 text-white'
                              : 'bg-slate-900/40 border-slate-800/60 text-slate-300 hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center gap-1.5">
                            <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} />
                            <span className="text-xs font-medium truncate flex-1">{tk.name}</span>
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400 font-mono">
                            <span>{tk.schedule.kind}</span>
                            <span>{tk.enabled ? 'ON' : 'OFF'}</span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {section === 'templates' && (
              <div className="flex-1 min-h-0 flex flex-col p-2.5 gap-2">
                <button
                  type="button"
                  onClick={handleCreateTemplate}
                  className="w-full py-1.5 px-3 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('sched_new_template')}</span>
                </button>
                <div className="flex-1 overflow-y-auto space-y-1">
                  {templates.map((tp) => (
                    <button
                      key={tp.id}
                      type="button"
                      onClick={() => setSelectedTplId(tp.id)}
                      className={`w-full text-left px-2.5 py-2 rounded-lg border text-xs transition-colors cursor-pointer ${
                        tp.id === selectedTplId
                          ? 'bg-slate-800/80 border-indigo-500/50 text-white'
                          : 'bg-slate-900/40 border-slate-800/60 text-slate-300 hover:border-slate-700'
                      }`}
                    >
                      <div className="font-medium truncate">{tp.name}</div>
                      <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                        {tp.format} {tp.builtin ? '· builtin' : ''}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Right Detail Panel */}
          <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
            {section === 'tasks' && activeTask && (
              <>
                <div className="px-5 py-2.5 border-b border-slate-800/80 flex items-center justify-between gap-2 shrink-0 bg-slate-950/30">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setTaskSubTab('config')}
                      className={`px-3 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                        taskSubTab === 'config'
                          ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-500/40'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {t('sched_subtab_config')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setTaskSubTab('history')}
                      className={`px-3 py-1 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors ${
                        taskSubTab === 'history'
                          ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-500/40'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <History className="w-3.5 h-3.5" />
                      <span>{t('sched_subtab_history')}</span>
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={runningTaskId === activeTask.id}
                      onClick={() => handleRunNow(activeTask.id)}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600/90 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                    >
                      {runningTaskId === activeTask.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Play className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {runningTaskId === activeTask.id ? t('sched_running') : t('sched_run_now')}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveTasks}
                      className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>{t('sched_save_task')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteTask(activeTask.id)}
                      className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                      title={t('sched_delete_task')}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {taskSubTab === 'config' ? (
                  <div className="flex-1 overflow-y-auto p-5 space-y-5">
                    {/* Basic Name & Flags */}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">
                          {t('sched_field_name')}
                        </label>
                        <input
                          type="text"
                          value={activeTask.name}
                          onChange={(e) => updateActiveTask({ name: e.target.value })}
                          className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                        />
                      </div>
                      <div className="flex items-end gap-4 pb-1.5">
                        <label className="inline-flex items-center gap-1.5 text-xs text-slate-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={activeTask.enabled}
                            onChange={(e) => updateActiveTask({ enabled: e.target.checked })}
                            className="w-3.5 h-3.5 rounded text-indigo-500 bg-slate-800 border-slate-700"
                          />
                          <span>{t('sched_field_enabled')}</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 text-xs text-sky-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={activeTask.mcpTriggerable}
                            onChange={(e) =>
                              updateActiveTask({ mcpTriggerable: e.target.checked })
                            }
                            className="w-3.5 h-3.5 rounded text-sky-500 bg-slate-800 border-slate-700"
                          />
                          <span>{t('sched_field_mcp_trigger')}</span>
                        </label>
                      </div>
                    </div>

                    {/* Target Sessions */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-[11px] text-slate-400">
                          {t('sched_field_targets')} ({activeTask.targetSessionIds.length})
                        </label>
                        <div className="relative w-56">
                          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                          <input
                            type="text"
                            value={targetSearch}
                            onChange={(e) => setTargetSearch(e.target.value)}
                            placeholder={t('sched_target_search_ph')}
                            className="w-full pl-8 pr-7 py-1 rounded-lg bg-slate-900 border border-slate-700/90 text-[11px] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500/70"
                          />
                          {targetSearch && (
                            <button
                              type="button"
                              onClick={() => setTargetSearch('')}
                              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200 cursor-pointer"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>
                      {activeTask.targetSessionIds.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 px-0.5">
                          {activeTask.targetSessionIds.map((sid) => {
                            const matched =
                              sid === 'local'
                                ? { label: t('sched_target_local') }
                                : cliSessions.find((s) => s.id === sid);
                            const chipLabel = matched
                              ? 'label' in matched
                                ? matched.label
                                : `${matched.name}${matched.host ? ` (${matched.host})` : ''}`
                              : sid;
                            return (
                              <span
                                key={sid}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/50 text-[11px] text-indigo-100"
                              >
                                <span className="truncate max-w-[200px]">{chipLabel}</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateActiveTask(
                                      {
                                        targetSessionIds: activeTask.targetSessionIds.filter(
                                          (x) => x !== sid
                                        ),
                                      },
                                      true
                                    )
                                  }
                                  className="text-indigo-300 hover:text-white cursor-pointer"
                                  aria-label="Remove target"
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              </span>
                            );
                          })}
                        </div>
                      )}
                      <div className="max-h-36 overflow-y-auto p-2 rounded-xl bg-slate-950/70 border border-slate-800/80 flex flex-wrap gap-1.5">
                        {filteredTargetOptions.length === 0 ? (
                          <div className="w-full py-3 text-center text-[11px] text-slate-500">
                            {t('sched_target_no_match')}
                          </div>
                        ) : (
                          filteredTargetOptions.map((opt) => {
                            const checked = activeTask.targetSessionIds.includes(opt.id);
                            return (
                              <label
                                key={opt.id}
                                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] cursor-pointer transition-colors ${
                                  checked
                                    ? 'bg-indigo-500/20 border-indigo-400/50 text-indigo-100'
                                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(e) => {
                                    const nextIds = e.target.checked
                                      ? Array.from(new Set([...activeTask.targetSessionIds, opt.id]))
                                      : activeTask.targetSessionIds.filter((x) => x !== opt.id);
                                    updateActiveTask({ targetSessionIds: nextIds }, true);
                                  }}
                                  className="w-3 h-3 rounded"
                                />
                                <span className="truncate max-w-[200px]">{opt.label}</span>
                              </label>
                            );
                          })
                        )}
                      </div>
                    </div>

                    {/* Schedule */}
                    <div className="p-3.5 rounded-xl bg-slate-950/50 border border-slate-800/80 space-y-3">
                      <div className="grid grid-cols-3 gap-3">
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_field_schedule_kind')}
                          </label>
                          <select
                            value={activeTask.schedule.kind}
                            onChange={(e) =>
                              updateActiveTask({
                                schedule: {
                                  ...activeTask.schedule,
                                  kind: e.target.value as ScheduledTask['schedule']['kind'],
                                },
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                          >
                            <option value="interval">{t('sched_kind_interval')}</option>
                            <option value="daily">{t('sched_kind_daily')}</option>
                            <option value="weekly">{t('sched_kind_weekly')}</option>
                            <option value="once">{t('sched_kind_once')}</option>
                            <option value="cron">{t('sched_kind_cron')}</option>
                          </select>
                        </div>

                        {activeTask.schedule.kind === 'interval' && (
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">
                              {t('sched_field_interval_min')}
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={1440}
                              value={activeTask.schedule.intervalMinutes}
                              onChange={(e) =>
                                updateActiveTask({
                                  schedule: {
                                    ...activeTask.schedule,
                                    intervalMinutes: Math.max(1, Number(e.target.value) || 1),
                                  },
                                })
                              }
                              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                            />
                          </div>
                        )}

                        {(activeTask.schedule.kind === 'daily' ||
                          activeTask.schedule.kind === 'weekly') && (
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">
                              {t('sched_field_time_of_day')}
                            </label>
                            <input
                              type="time"
                              value={activeTask.schedule.timeOfDay}
                              onChange={(e) =>
                                updateActiveTask({
                                  schedule: { ...activeTask.schedule, timeOfDay: e.target.value },
                                })
                              }
                              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                            />
                          </div>
                        )}

                        {activeTask.schedule.kind === 'once' && (
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">
                              {t('sched_field_run_at')}
                            </label>
                            <input
                              type="datetime-local"
                              value={
                                activeTask.schedule.runAtIso
                                  ? activeTask.schedule.runAtIso.slice(0, 16)
                                  : ''
                              }
                              onChange={(e) =>
                                updateActiveTask({
                                  schedule: {
                                    ...activeTask.schedule,
                                    runAtIso: e.target.value
                                      ? new Date(e.target.value).toISOString()
                                      : null,
                                  },
                                })
                              }
                              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                            />
                          </div>
                        )}

                        {activeTask.schedule.kind === 'cron' && (
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">
                              {t('sched_field_cron')}
                            </label>
                            <input
                              type="text"
                              value={activeTask.schedule.cronExpr}
                              onChange={(e) =>
                                updateActiveTask({
                                  schedule: { ...activeTask.schedule, cronExpr: e.target.value },
                                })
                              }
                              placeholder="0 9 * * *"
                              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-cyan-300"
                            />
                          </div>
                        )}

                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_field_missed')}
                          </label>
                          <select
                            value={activeTask.missedRunPolicy}
                            onChange={(e) =>
                              updateActiveTask({
                                missedRunPolicy: e.target.value as 'skip' | 'catch_up_once',
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                          >
                            <option value="skip">{t('sched_missed_skip')}</option>
                            <option value="catch_up_once">{t('sched_missed_catchup')}</option>
                          </select>
                        </div>
                      </div>

                      {activeTask.schedule.kind === 'weekly' && (
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] text-slate-400 mr-1">
                            {t('sched_field_weekdays')}:
                          </span>
                          {[0, 1, 2, 3, 4, 5, 6].map((d) => {
                            const active = activeTask.schedule.weekdays.includes(d);
                            const lbl = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d];
                            return (
                              <button
                                key={d}
                                type="button"
                                onClick={() => {
                                  const nextDays = active
                                    ? activeTask.schedule.weekdays.filter((x) => x !== d)
                                    : [...activeTask.schedule.weekdays, d].sort();
                                  updateActiveTask({
                                    schedule: { ...activeTask.schedule, weekdays: nextDays },
                                  });
                                }}
                                className={`px-2 py-0.5 rounded text-[11px] border cursor-pointer ${
                                  active
                                    ? 'bg-indigo-500/25 border-indigo-400/50 text-indigo-100'
                                    : 'bg-slate-900 border-slate-800 text-slate-400'
                                }`}
                              >
                                {lbl}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_field_timeout')}
                          </label>
                          <input
                            type="number"
                            min={5}
                            max={600}
                            value={Math.round((activeTask.timeoutMs || 60000) / 1000)}
                            onChange={(e) =>
                              updateActiveTask({
                                timeoutMs: Math.max(5, Number(e.target.value) || 60) * 1000,
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_field_max_runs')}
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={activeTask.maxRuns || 0}
                            onChange={(e) => {
                              const v = Math.max(0, Number(e.target.value) || 0);
                              updateActiveTask({ maxRuns: v > 0 ? v : null });
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                          />
                        </div>
                      </div>
                    </div>

                    {/* Execution Mode & Skill Linkage & Command / AI Prompt */}
                    <div className="p-3.5 rounded-xl bg-slate-950/50 border border-slate-800/80 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="inline-flex rounded-lg bg-slate-900 border border-slate-800 p-0.5">
                          <button
                            type="button"
                            onClick={() => updateActiveTask({ executionMode: 'command' })}
                            className={`px-2.5 py-1 rounded-md text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                              (activeTask.executionMode || 'command') === 'command'
                                ? 'bg-indigo-600 text-white'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            <Terminal className="w-3.5 h-3.5" />
                            <span>{t('sched_mode_command')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              updateActiveTask({
                                executionMode: 'ai_prompt',
                                output: { ...activeTask.output, enableAiSummary: true },
                              })
                            }
                            className={`px-2.5 py-1 rounded-md text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                              activeTask.executionMode === 'ai_prompt'
                                ? 'bg-gradient-to-r from-indigo-600 to-sky-600 text-white'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            <Sparkles className="w-3.5 h-3.5" />
                            <span>{t('sched_mode_ai_prompt')}</span>
                          </button>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] text-slate-400">{t('sched_skill_picker_label')}</span>
                          <select
                            value={activeTask.skillId || ''}
                            onChange={(e) => {
                              const sid = e.target.value || null;
                              if (!sid) {
                                updateActiveTask({ skillId: null });
                                return;
                              }
                              const sk = availableSkills.find((item) => item.id === sid);
                              if (!sk) return;
                              const isCommandMode = (activeTask.executionMode || 'command') === 'command';
                              updateActiveTask(
                                {
                                  skillId: sk.id,
                                  aiPrompt: sk.instructions,
                                  command: sk.defaultCommands || activeTask.command,
                                  executionMode: isCommandMode ? 'ai_prompt' : activeTask.executionMode,
                                  output: {
                                    ...activeTask.output,
                                    enableAiSummary: true,
                                    aiPromptExtra: sk.instructions,
                                  },
                                },
                                true
                              );
                            }}
                            className="max-w-[240px] px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-200 cursor-pointer"
                          >
                            <option value="">{t('sched_skill_none')}</option>
                            {availableSkills.map((sk) => (
                              <option key={sk.id} value={sk.id}>
                                {sk.slashCommand} · {lang === 'zh-CN' && sk.nameZh ? sk.nameZh : sk.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      {activeTask.executionMode === 'ai_prompt' ? (
                        <div className="space-y-3">
                          <div>
                            <div className="flex items-center justify-between gap-2 mb-1">
                              <label className="text-[11px] text-slate-400">
                                {t('sched_field_ai_prompt')}
                              </label>
                              <div className="inline-flex rounded-md bg-slate-900 border border-slate-800 p-0.5 text-[10px]">
                                <button
                                  type="button"
                                  onClick={() => setPromptPreviewMd(false)}
                                  className={`px-2 py-0.5 rounded cursor-pointer ${
                                    !promptPreviewMd
                                      ? 'bg-indigo-600 text-white'
                                      : 'text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  {t('hub_md_edit_tab')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPromptPreviewMd(true)}
                                  className={`px-2 py-0.5 rounded cursor-pointer ${
                                    promptPreviewMd
                                      ? 'bg-indigo-600 text-white'
                                      : 'text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  {t('hub_md_preview_tab')}
                                </button>
                              </div>
                            </div>
                            {promptPreviewMd ? (
                              <div className="p-3 rounded-lg bg-slate-900/90 border border-slate-700 text-xs text-slate-200 max-h-56 overflow-y-auto leading-relaxed">
                                {activeTask.aiPrompt?.trim() ? (
                                  <MarkdownRenderer content={activeTask.aiPrompt} />
                                ) : (
                                  <span className="text-slate-500">{t('sched_ai_prompt_placeholder')}</span>
                                )}
                              </div>
                            ) : (
                              <textarea
                                rows={5}
                                value={activeTask.aiPrompt || ''}
                                onChange={(e) => updateActiveTask({ aiPrompt: e.target.value })}
                                placeholder={t('sched_ai_prompt_placeholder')}
                                className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100 leading-relaxed"
                              />
                            )}
                          </div>

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            <div>
                              <label className="block text-[11px] text-slate-400 mb-1">
                                {t('sched_field_ai_risk_policy')}
                              </label>
                              <select
                                value={activeTask.aiRiskPolicy || 'follow_global'}
                                onChange={(e) =>
                                  updateActiveTask({
                                    aiRiskPolicy: e.target.value as
                                      | 'follow_global'
                                      | 'safe'
                                      | 'standard',
                                  })
                                }
                                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                              >
                                <option value="follow_global">
                                  {t('sched_ai_policy_follow_global').replace(
                                    '{mode}',
                                    globalApprovalMode === 'full'
                                      ? t('global_approval_full_short')
                                      : globalApprovalMode === 'safe'
                                      ? t('global_approval_safe_short')
                                      : t('global_approval_manual_short')
                                  )}
                                </option>
                                <option value="standard">{t('sched_ai_policy_standard')}</option>
                                <option value="safe">{t('sched_ai_policy_safe')}</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-[11px] text-slate-400 mb-1">
                                {t('sched_field_ai_max_steps')}
                              </label>
                              <input
                                type="number"
                                min={0}
                                max={100}
                                value={activeTask.aiMaxSteps ?? 30}
                                onChange={(e) =>
                                  updateActiveTask({
                                    aiMaxSteps: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                                  })
                                }
                                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                              />
                            </div>
                          </div>

                          <div className="p-2.5 rounded-xl bg-slate-900/60 border border-slate-800 space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-medium text-slate-300">
                                {t('sched_mcp_tools_label')}
                              </span>
                              <span className="text-[10px] text-slate-500">
                                {t('sched_mcp_tools_hint')}
                              </span>
                            </div>
                            {enabledMcpServers.length === 0 ? (
                              <div className="text-[11px] text-slate-500">
                                {t('sched_mcp_tools_empty')}
                              </div>
                            ) : (
                              <div className="flex flex-wrap gap-1.5">
                                {enabledMcpServers.map((srv) => {
                                  const selected = (activeTask.mcpServerIds || []).includes(srv.id);
                                  return (
                                    <label
                                      key={srv.id}
                                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] cursor-pointer transition-colors ${
                                        selected
                                          ? 'bg-sky-500/20 border-sky-400/50 text-sky-100'
                                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                                      }`}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={selected}
                                        onChange={(e) => {
                                          const cur = activeTask.mcpServerIds || [];
                                          const next = e.target.checked
                                            ? Array.from(new Set([...cur, srv.id]))
                                            : cur.filter((id) => id !== srv.id);
                                          updateActiveTask({ mcpServerIds: next });
                                        }}
                                        className="w-3 h-3 rounded"
                                      />
                                      <span className="truncate max-w-[180px]">{srv.name}</span>
                                      <span className="text-[9px] font-mono opacity-70 uppercase">
                                        {srv.transport}
                                      </span>
                                    </label>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          <div className="text-[11px] text-sky-300/85 bg-sky-950/25 border border-sky-500/25 rounded-lg px-3 py-2 flex items-center justify-between gap-2">
                            <span>{t('sched_ai_allowlist_hint')}</span>
                            {onOpenGlobalSafetySettings && (
                              <button
                                type="button"
                                onClick={onOpenGlobalSafetySettings}
                                className="text-sky-300 hover:underline font-medium shrink-0 cursor-pointer"
                              >
                                {t('sched_open_global_safety_btn')} ({globalAllowlist.length})
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <div>
                            <div className="flex items-center justify-between mb-1">
                              <label className="text-[11px] text-slate-400">
                                {t('sched_field_command')}
                              </label>
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                                  assessedRisk === 'critical'
                                    ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                    : assessedRisk === 'warning'
                                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                                    : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                }`}
                              >
                                {assessedRisk}
                              </span>
                            </div>
                            <textarea
                              rows={3}
                              value={activeTask.command}
                              onChange={(e) => updateActiveTask({ command: e.target.value }, true)}
                              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-cyan-200"
                            />
                          </div>

                          {isHighRisk && (
                            <div className="p-3.5 rounded-xl bg-amber-950/30 border border-amber-500/40 space-y-2">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
                                  <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
                                  <span>{t('sched_high_risk_box_title')}</span>
                                </div>
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                                    activeTask.allowUnattendedHighRisk && activeTask.authorizationHash
                                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                      : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                  }`}
                                >
                                  {activeTask.allowUnattendedHighRisk && activeTask.authorizationHash
                                    ? t('sched_high_risk_signed_badge')
                                    : t('sched_high_risk_unsigned_badge')}
                                </span>
                              </div>
                              <p className="text-[11px] text-amber-100/80 leading-relaxed">
                                {t('sched_high_risk_box_desc')}
                              </p>
                              <button
                                type="button"
                                onClick={handleSignHighRiskTask}
                                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                              >
                                <ShieldCheck className="w-3.5 h-3.5" />
                                <span>{t('sched_high_risk_confirm_btn')}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">
                          {t('sched_field_precheck')}
                        </label>
                        <input
                          type="text"
                          value={activeTask.precheckCommand || ''}
                          onChange={(e) =>
                            updateActiveTask(
                              { precheckCommand: e.target.value || null },
                              true
                            )
                          }
                          placeholder={t('sched_precheck_placeholder')}
                          className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200"
                        />
                      </div>
                    </div>

                    {/* Output & Report Modes */}
                    <div className="p-3.5 rounded-xl bg-slate-950/50 border border-slate-800/80 space-y-3">
                      <div className="text-xs font-semibold text-indigo-300 flex items-center gap-1.5">
                        <FileText className="w-3.5 h-3.5" />
                        <span>{t('sched_section_output')}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-4">
                        <label className="inline-flex items-center gap-1.5 text-xs text-slate-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={activeTask.output.saveRawLog}
                            onChange={(e) =>
                              updateActiveTask({
                                output: { ...activeTask.output, saveRawLog: e.target.checked },
                              })
                            }
                            className="w-3.5 h-3.5 rounded"
                          />
                          <span>{t('sched_opt_raw_log')}</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 text-xs text-sky-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={activeTask.output.enableAiSummary}
                            onChange={(e) =>
                              updateActiveTask({
                                output: {
                                  ...activeTask.output,
                                  enableAiSummary: e.target.checked,
                                },
                              })
                            }
                            className="w-3.5 h-3.5 rounded"
                          />
                          <span>{t('sched_opt_ai_summary')}</span>
                        </label>
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_opt_template')}
                          </label>
                          <select
                            value={activeTask.output.templateId || ''}
                            onChange={(e) =>
                              updateActiveTask({
                                output: {
                                  ...activeTask.output,
                                  templateId: e.target.value || null,
                                },
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                          >
                            <option value="">{t('sched_opt_template_none')}</option>
                            {templates.map((tp) => (
                              <option key={tp.id} value={tp.id}>
                                {tp.name} ({tp.format})
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_opt_report_dir')}
                          </label>
                          <input
                            type="text"
                            value={activeTask.output.reportDir || ''}
                            onChange={(e) =>
                              updateActiveTask({
                                output: {
                                  ...activeTask.output,
                                  reportDir: e.target.value || null,
                                },
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200"
                          />
                        </div>
                      </div>
                      {activeTask.output.enableAiSummary && (
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_opt_ai_focus')}
                          </label>
                          <input
                            type="text"
                            value={activeTask.output.aiPromptExtra || ''}
                            onChange={(e) =>
                              updateActiveTask({
                                output: {
                                  ...activeTask.output,
                                  aiPromptExtra: e.target.value || null,
                                },
                              })
                            }
                            placeholder={t('sched_opt_ai_focus_placeholder')}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200"
                          />
                        </div>
                      )}
                    </div>

                    {/* Failure AI Policy (4-tier + customizable / unlimited read-only steps) */}
                    <div className="p-3.5 rounded-xl bg-slate-950/50 border border-slate-800/80 space-y-3">
                      <div className="text-xs font-semibold text-sky-300 flex items-center gap-1.5">
                        <Bot className="w-3.5 h-3.5" />
                        <span>{t('sched_section_failure_ai')}</span>
                      </div>
                      <select
                        value={activeTask.onFailure.aiPolicy}
                        onChange={(e) =>
                          updateActiveTask({
                            onFailure: {
                              ...activeTask.onFailure,
                              aiPolicy: e.target.value as ScheduledTask['onFailure']['aiPolicy'],
                            },
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                      >
                        <option value="off">{t('sched_ai_policy_off')}</option>
                        <option value="diagnose_only">{t('sched_ai_policy_diagnose')}</option>
                        <option value="propose_approval">{t('sched_ai_policy_propose')}</option>
                        <option value="auto_remediate_allowlisted">
                          {t('sched_ai_policy_allowlist')}
                        </option>
                      </select>

                      {activeTask.onFailure.aiPolicy !== 'off' && (
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">
                              {t('sched_diag_steps_label')}
                            </label>
                            <input
                              type="number"
                              min={0}
                              max={100}
                              value={activeTask.onFailure.maxDiagSteps}
                              onChange={(e) =>
                                updateActiveTask({
                                  onFailure: {
                                    ...activeTask.onFailure,
                                    maxDiagSteps: Math.max(0, Number(e.target.value) || 0),
                                  },
                                })
                              }
                              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                            />
                          </div>
                          {activeTask.onFailure.aiPolicy === 'auto_remediate_allowlisted' && (
                            <div>
                              <label className="block text-[11px] text-slate-400 mb-1">
                                {t('sched_cooldown_label')}
                              </label>
                              <input
                                type="number"
                                min={1}
                                max={1440}
                                value={activeTask.onFailure.cooldownMinutes}
                                onChange={(e) =>
                                  updateActiveTask({
                                    onFailure: {
                                      ...activeTask.onFailure,
                                      cooldownMinutes: Math.max(1, Number(e.target.value) || 60),
                                    },
                                  })
                                }
                                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                              />
                            </div>
                          )}
                        </div>
                      )}

                      {activeTask.onFailure.aiPolicy === 'auto_remediate_allowlisted' && (
                        <div className="space-y-2 pt-1">
                          <div className="flex items-center justify-between">
                            <span className="text-[11px] font-medium text-amber-300">
                              {t('sched_allowlist_title')}
                            </span>
                            <button
                              type="button"
                              onClick={handleAddAllowlistAction}
                              className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 cursor-pointer"
                            >
                              + {t('sched_allowlist_add')}
                            </button>
                          </div>
                          {activeTask.onFailure.allowlistedRemediations.map((rem, idx) => (
                            <div
                              key={rem.id}
                              className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 grid grid-cols-12 gap-2 items-center"
                            >
                              <input
                                type="text"
                                value={rem.label}
                                onChange={(e) =>
                                  handleUpdateAllowlistAction(idx, { label: e.target.value })
                                }
                                placeholder={t('sched_allowlist_label_ph')}
                                className="col-span-3 px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] text-slate-200"
                              />
                              <input
                                type="text"
                                value={rem.command}
                                onChange={(e) =>
                                  handleUpdateAllowlistAction(idx, { command: e.target.value })
                                }
                                placeholder={t('sched_allowlist_cmd_ph')}
                                className="col-span-5 px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] font-mono text-cyan-200"
                              />
                              <input
                                type="text"
                                value={rem.verifyCommand || ''}
                                onChange={(e) =>
                                  handleUpdateAllowlistAction(idx, {
                                    verifyCommand: e.target.value,
                                  })
                                }
                                placeholder={t('sched_allowlist_verify_ph')}
                                className="col-span-3 px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] font-mono text-slate-300"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  updateActiveTask({
                                    onFailure: {
                                      ...activeTask.onFailure,
                                      allowlistedRemediations:
                                        activeTask.onFailure.allowlistedRemediations.filter(
                                          (_, i) => i !== idx
                                        ),
                                    },
                                  })
                                }
                                className="col-span-1 p-1 text-rose-400 hover:bg-rose-500/15 rounded cursor-pointer justify-self-center"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Notifications */}
                    <div className="p-3.5 rounded-xl bg-slate-950/50 border border-slate-800/80 space-y-3">
                      <div className="text-xs font-semibold text-emerald-300 flex items-center gap-1.5">
                        <Bell className="w-3.5 h-3.5" />
                        <span>{t('sched_section_notify')}</span>
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_notify_desktop')}
                          </label>
                          <select
                            value={activeTask.notify.desktop}
                            onChange={(e) =>
                              updateActiveTask({
                                notify: {
                                  ...activeTask.notify,
                                  desktop: e.target.value as ScheduledTask['notify']['desktop'],
                                },
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                          >
                            <option value="never">{t('sched_notify_never')}</option>
                            <option value="on_failure">{t('sched_notify_on_failure')}</option>
                            <option value="always">{t('sched_notify_always')}</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_notify_email')}
                          </label>
                          <select
                            value={activeTask.notify.email}
                            onChange={(e) =>
                              updateActiveTask({
                                notify: {
                                  ...activeTask.notify,
                                  email: e.target.value as ScheduledTask['notify']['email'],
                                },
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                          >
                            <option value="never">{t('sched_notify_never')}</option>
                            <option value="on_failure">{t('sched_notify_on_failure')}</option>
                            <option value="always">{t('sched_notify_always')}</option>
                          </select>
                        </div>
                      </div>
                      {activeTask.notify.email !== 'never' && (
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('sched_notify_custom_to')}
                          </label>
                          <input
                            type="text"
                            value={activeTask.notify.emailRecipients || ''}
                            onChange={(e) =>
                              updateActiveTask({
                                notify: {
                                  ...activeTask.notify,
                                  emailRecipients: e.target.value || null,
                                },
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  /* Run History & Reports */
                  <div className="flex-1 overflow-y-auto p-5 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-slate-400 font-mono">
                        {runs.length} runs
                      </span>
                      <div className="flex items-center gap-3">
                        {(() => {
                          const sampleFile = runs[0]?.reportFilePath || runs[0]?.rawLogPath || '';
                          const derivedDir = sampleFile
                            ? sampleFile.replace(/[/\\][^/\\]+$/, '')
                            : (activeTask.output.reportDir || '').trim();
                          if (!derivedDir) return null;
                          return (
                            <button
                              type="button"
                              onClick={() => {
                                invoke('open_log_folder', { path: derivedDir }).catch((err) => {
                                  console.error('Failed to open task directory:', err);
                                });
                              }}
                              className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 hover:underline cursor-pointer"
                            >
                              <FolderOpen className="w-3.5 h-3.5" />
                              <span>{t('sched_history_open_dir')}</span>
                            </button>
                          );
                        })()}
                        {runs.length > 0 && (
                          <button
                            type="button"
                            onClick={async () => {
                              await invoke('delete_scheduled_task_runs', { taskId: activeTask.id });
                              setRuns([]);
                            }}
                            className="text-[11px] text-rose-400 hover:underline cursor-pointer"
                          >
                            {t('sched_history_clear')}
                          </button>
                        )}
                      </div>
                    </div>
                    {remediationResult && (
                      <pre className="p-3 rounded-xl bg-slate-950 border border-indigo-500/40 text-[11px] font-mono text-indigo-200 whitespace-pre-wrap max-h-40 overflow-auto">
                        {remediationResult}
                      </pre>
                    )}
                    {runsLoading ? (
                      <div className="py-12 flex justify-center">
                        <Loader2 className="w-5 h-5 text-indigo-400 animate-spin" />
                      </div>
                    ) : runs.length === 0 ? (
                      <div className="py-12 text-center text-xs text-slate-500">
                        {t('sched_history_empty')}
                      </div>
                    ) : (
                      runs.map((run) => (
                        <div
                          key={run.runId}
                          className="p-3.5 rounded-xl bg-slate-950/70 border border-slate-800/90 space-y-2.5"
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-2">
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                                  run.status === 'success'
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : run.status === 'warning' || run.status === 'partial_failure'
                                    ? 'bg-amber-500/20 text-amber-300'
                                    : 'bg-rose-500/20 text-rose-300'
                                }`}
                              >
                                {run.status}
                              </span>
                              <span className="text-xs font-mono text-slate-300">
                                {new Date(run.startedAtMs).toLocaleString()}
                              </span>
                              <span className="text-[11px] text-slate-500 font-mono">
                                {run.durationMs}ms · {run.trigger}
                              </span>
                            </div>
                            <div className="text-[10px] font-mono text-slate-400 flex items-center gap-2">
                              {run.emailSent && <span className="text-emerald-400">SMTP OK</span>}
                              {run.emailError && (
                                <span className="text-rose-400" title={run.emailError}>
                                  SMTP ERR
                                </span>
                              )}
                            </div>
                          </div>

                          {(run.reportFilePath || run.rawLogPath) && (
                            <div className="text-[10px] font-mono text-slate-400 space-y-0.5 break-all">
                              {run.reportFilePath && (
                                <div>
                                  {t('sched_history_report_file')}: {run.reportFilePath}
                                </div>
                              )}
                              {run.rawLogPath && (
                                <div>
                                  {t('sched_history_raw_log')}: {run.rawLogPath}
                                </div>
                              )}
                            </div>
                          )}

                          {run.aiSummary && (
                            <div className="p-2.5 rounded-lg bg-indigo-950/35 border border-indigo-500/30 space-y-1">
                              <div className="text-[11px] font-semibold text-indigo-300">
                                {t('sched_history_ai_summary')}
                              </div>
                              <div className="text-[11px] text-slate-200 leading-relaxed">
                                <MarkdownRenderer content={run.aiSummary} />
                              </div>
                            </div>
                          )}

                          {run.aiDiagnosis && (
                            <div className="p-2.5 rounded-lg bg-amber-950/30 border border-amber-500/30 space-y-1">
                              <div className="text-[11px] font-semibold text-amber-300">
                                {t('sched_history_ai_diag').replace(
                                  '{steps}',
                                  String(run.diagStepsRun || 0)
                                )}
                              </div>
                              <div className="text-[11px] text-amber-100/90 leading-relaxed">
                                <MarkdownRenderer content={run.aiDiagnosis} />
                              </div>
                            </div>
                          )}

                          {run.proposedRemediation && run.proposedRemediation.length > 0 && (
                            <div className="p-2.5 rounded-lg bg-sky-950/30 border border-sky-500/40 space-y-1.5">
                              <div className="text-[11px] font-semibold text-sky-300">
                                {t('sched_history_proposed')}
                              </div>
                              {run.proposedRemediation.map((cmd, i) => {
                                const firstSid = run.hostResults[0]?.sessionId || 'local';
                                const rKey = `${firstSid}:${cmd}`;
                                return (
                                  <div
                                    key={i}
                                    className="flex items-center justify-between gap-2 bg-slate-950/80 px-2.5 py-1.5 rounded border border-slate-800"
                                  >
                                    <code className="text-[11px] font-mono text-cyan-200 truncate">
                                      {cmd}
                                    </code>
                                    <button
                                      type="button"
                                      disabled={remediationRunning === rKey}
                                      onClick={() =>
                                        handleApproveProposedRemediation(firstSid, cmd)
                                      }
                                      className="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[10px] font-medium shrink-0 cursor-pointer"
                                    >
                                      {remediationRunning === rKey
                                        ? '...'
                                        : t('sched_history_approve_run')}
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {run.remediationExecuted && (
                            <div className="p-2.5 rounded-lg bg-emerald-950/30 border border-emerald-500/30 space-y-1">
                              <div className="text-[11px] font-semibold text-emerald-300">
                                {t('sched_history_remediation')}
                              </div>
                              <pre className="text-[11px] font-mono text-emerald-100/90 whitespace-pre-wrap">
                                {run.remediationExecuted}
                              </pre>
                            </div>
                          )}

                          {run.renderedReport ? (
                            <div className="p-3 rounded-lg bg-slate-900/90 border border-slate-800 text-[11px] text-slate-200 max-h-72 overflow-auto leading-relaxed">
                              <MarkdownRenderer content={run.renderedReport} />
                            </div>
                          ) : (
                            run.hostResults.map((h, hi) => (
                              <div
                                key={hi}
                                className="p-2 rounded-lg bg-slate-900/80 border border-slate-800/80 text-[11px] font-mono"
                              >
                                <div className="text-slate-300">
                                  {h.sessionName} ({h.hostLabel}) · exit={h.exitCode} ·{' '}
                                  {h.durationMs}ms
                                </div>
                                {h.error && <div className="text-rose-400 mt-0.5">{h.error}</div>}
                                {h.output && (
                                  <pre className="mt-1 text-slate-400 whitespace-pre-wrap max-h-36 overflow-auto">
                                    {h.output}
                                  </pre>
                                )}
                              </div>
                            ))
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </>
            )}

            {section === 'tasks' && !activeTask && (
              <div className="flex-1 flex items-center justify-center text-xs text-slate-500">
                {t('sched_empty_tasks')}
              </div>
            )}

            {section === 'templates' && activeTemplate && (
              <div className="flex-1 flex flex-col p-5 space-y-3 overflow-y-auto">
                <div className="flex items-center justify-between gap-2">
                  <div className="grid grid-cols-3 gap-2 flex-1">
                    <input
                      type="text"
                      disabled={activeTemplate.builtin}
                      value={activeTemplate.name}
                      onChange={(e) =>
                        setTemplates((prev) =>
                          prev.map((tp) =>
                            tp.id === activeTemplate.id
                              ? { ...tp, name: e.target.value, updatedAtMs: Date.now() }
                              : tp
                          )
                        )
                      }
                      placeholder={t('sched_tpl_name')}
                      className="col-span-2 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100 disabled:opacity-60"
                    />
                    <select
                      disabled={activeTemplate.builtin}
                      value={activeTemplate.format}
                      onChange={(e) =>
                        setTemplates((prev) =>
                          prev.map((tp) =>
                            tp.id === activeTemplate.id
                              ? {
                                  ...tp,
                                  format: e.target.value as ReportTemplate['format'],
                                  updatedAtMs: Date.now(),
                                }
                              : tp
                          )
                        )
                      }
                      className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100 disabled:opacity-60"
                    >
                      <option value="markdown">Markdown (.md)</option>
                      <option value="html">HTML (.html)</option>
                      <option value="json">JSON (.json)</option>
                    </select>
                  </div>
                  {!activeTemplate.builtin && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={handleSaveTemplate}
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                      >
                        {t('sched_tpl_save')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteTemplate(activeTemplate.id)}
                        className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                        title={t('sched_tpl_delete')}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>
                <div className="text-[11px] font-mono text-slate-400 bg-slate-950/70 border border-slate-800/80 rounded-lg px-3 py-1.5">
                  {t('sched_tpl_vars_hint')}
                </div>
                <textarea
                  readOnly={Boolean(activeTemplate.builtin)}
                  value={activeTemplate.content}
                  onChange={(e) =>
                    setTemplates((prev) =>
                      prev.map((tp) =>
                        tp.id === activeTemplate.id
                          ? { ...tp, content: e.target.value, updatedAtMs: Date.now() }
                          : tp
                      )
                    )
                  }
                  className="flex-1 min-h-[380px] p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 resize-none"
                />
              </div>
            )}

            {section === 'email' && (
              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-100 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={emailCfg.enabled}
                    onChange={(e) => setEmailCfg({ ...emailCfg, enabled: e.target.checked })}
                    className="w-4 h-4 rounded text-indigo-500 bg-slate-800 border-slate-700"
                  />
                  <span>{t('sched_email_enable')}</span>
                </label>

                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('sched_email_host')}
                    </label>
                    <input
                      type="text"
                      value={emailCfg.smtpHost}
                      onChange={(e) => setEmailCfg({ ...emailCfg, smtpHost: e.target.value })}
                      placeholder="smtp.qq.com / smtp.gmail.com"
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('sched_email_port')}
                    </label>
                    <input
                      type="number"
                      value={emailCfg.smtpPort}
                      onChange={(e) =>
                        setEmailCfg({ ...emailCfg, smtpPort: Number(e.target.value) || 587 })
                      }
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('sched_email_security')}
                    </label>
                    <select
                      value={emailCfg.security}
                      onChange={(e) => {
                        const sec = e.target.value as EmailNotifyConfig['security'];
                        const defaultPort = sec === 'tls' ? 465 : sec === 'none' ? 25 : 587;
                        setEmailCfg({
                          ...emailCfg,
                          security: sec,
                          smtpPort: defaultPort,
                        });
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                    >
                      <option value="starttls">STARTTLS (587)</option>
                      <option value="tls">SSL / TLS (465)</option>
                      <option value="none">Plain (25)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('sched_email_user')}
                    </label>
                    <input
                      type="text"
                      value={emailCfg.username}
                      onChange={(e) => setEmailCfg({ ...emailCfg, username: e.target.value })}
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('sched_email_pass')}
                    </label>
                    <div className="relative">
                      <input
                        type={showSmtpPass ? 'text' : 'password'}
                        value={emailCfg.password}
                        onChange={(e) => setEmailCfg({ ...emailCfg, password: e.target.value })}
                        className="w-full px-3 py-1.5 pr-8 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                      />
                      <button
                        type="button"
                        onClick={() => setShowSmtpPass((v) => !v)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                      >
                        {showSmtpPass ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('sched_email_from')}
                    </label>
                    <input
                      type="email"
                      value={emailCfg.fromAddress}
                      onChange={(e) => setEmailCfg({ ...emailCfg, fromAddress: e.target.value })}
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('sched_email_prefix')}
                    </label>
                    <input
                      type="text"
                      value={emailCfg.subjectPrefix}
                      onChange={(e) => setEmailCfg({ ...emailCfg, subjectPrefix: e.target.value })}
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">
                    {t('sched_email_to')}
                  </label>
                  <input
                    type="text"
                    value={emailCfg.toAddresses}
                    onChange={(e) => setEmailCfg({ ...emailCfg, toAddresses: e.target.value })}
                    placeholder="ops@company.com, oncall@company.com"
                    className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100"
                  />
                </div>

                {emailFeedback && (
                  <div
                    className={`p-2.5 rounded-lg text-xs border ${
                      emailFeedback.ok
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                        : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                    }`}
                  >
                    {emailFeedback.msg}
                  </div>
                )}

                <div className="flex items-center gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={handleSaveEmail}
                    className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                  >
                    {t('sched_email_save')}
                  </button>
                  <button
                    type="button"
                    disabled={emailBusy}
                    onClick={handleTestEmail}
                    className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {emailBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                    <span>{t('sched_email_test')}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
};
