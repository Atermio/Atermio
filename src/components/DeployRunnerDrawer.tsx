import React, { useState, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  X,
  Play,
  CheckCircle2,
  XCircle,
  Loader2,
  Cpu,
  UploadCloud,
  Sparkles,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  RefreshCw,
} from 'lucide-react';
import {
  AiConfig,
  AiSuggestion,
  CommandOutputResult,
  HubDeployRecipe,
  RemoteHostProbeResult,
  SavedSession,
  Session,
} from '../types';
import { useI18n } from '../utils/i18n';
import { buildSshProxyPayload } from '../utils/sshProxy';
import { Z_LAYER } from '../utils/zIndex';
import { getApprovalMode, isAutoApprovedUnderRule } from '../utils/aiEcosystem';

interface DeployRunnerDrawerProps {
  recipe: HubDeployRecipe;
  sessions: (Session | SavedSession)[];
  defaultSessionId?: string;
  aiConfig?: AiConfig;
  onClose: () => void;
}

interface StepRuntimeState {
  status: 'pending' | 'running' | 'ok' | 'error';
  output?: string;
  exitCode?: number;
  durationMs?: number;
}

export const DeployRunnerDrawer: React.FC<DeployRunnerDrawerProps> = ({
  recipe,
  sessions,
  defaultSessionId,
  aiConfig,
  onClose,
}) => {
  const { t, lang } = useI18n();
  const eligibleSessions = useMemo(
    () => sessions.filter((s) => s.type === 'ssh' || s.type === 'local'),
    [sessions]
  );

  const [selectedSessionId, setSelectedSessionId] = useState<string>(() => {
    if (defaultSessionId && eligibleSessions.some((s) => s.id === defaultSessionId)) {
      return defaultSessionId;
    }
    const sshFirst = eligibleSessions.find((s) => s.type === 'ssh');
    return sshFirst?.id || eligibleSessions[0]?.id || '';
  });

  const [probe, setProbe] = useState<RemoteHostProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeErr, setProbeErr] = useState<string | null>(null);

  const [params, setParams] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const p of recipe.params) {
      init[p.key] = p.defaultValue;
    }
    return init;
  });

  // Optional offline air-gapped bundle delivery via existing SFTP uploader
  const [offlineLocalPath, setOfflineLocalPath] = useState('');
  const [offlineRemotePath, setOfflineRemotePath] = useState('');
  const [uploadingBundle, setUploadingBundle] = useState(false);

  const [stepStates, setStepStates] = useState<Record<string, StepRuntimeState>>({});
  const [verifyState, setVerifyState] = useState<StepRuntimeState | null>(null);
  const [runningStepId, setRunningStepId] = useState<string | null>(null);

  // AI Auto-Heal state when any step fails
  const [healingStepId, setHealingStepId] = useState<string | null>(null);
  const [aiHealBusy, setAiHealBusy] = useState(false);
  const [aiHealFix, setAiHealFix] = useState<AiSuggestion | null>(null);
  const [aiHealOutput, setAiHealOutput] = useState<string | null>(null);

  const approvalMode = getApprovalMode();
  const targetSession = eligibleSessions.find((s) => s.id === selectedSessionId) || null;

  const toBackendSession = (s: Session | SavedSession) => ({
    id: s.id,
    name: s.name,
    session_type: s.type,
    host: s.host || null,
    port: s.port || (s.type === 'ssh' ? 22 : null),
    user: s.user || null,
    password: s.password || null,
    key_path: s.keyPath || null,
    managed_key_id: s.managedKeyId || null,
    totp_entry_id: s.totpEntryId || null,
    jump_host: s.jumpHost || null,
    proxy_command: s.proxyCommand || null,
    ...buildSshProxyPayload(s),
    remote_command: s.remoteCommand || null,
    ssh_algorithms: s.sshAlgorithms || 'legacy',
    encoding: s.encoding || null,
  });

  const renderCommand = (template: string) => {
    const sudoPrefix = probe ? (probe.isRoot ? '' : probe.hasSudo ? 'sudo ' : '') : 'sudo ';
    let cmd = template
      .replace(/\{\{sudo\}\}/g, sudoPrefix)
      .replace(/\{\{offline_remote_path\}\}/g, offlineRemotePath);
    for (const [k, v] of Object.entries(params)) {
      cmd = cmd.split(`{{${k}}}`).join(v);
    }
    return cmd;
  };

  const handleProbeHost = async () => {
    if (!targetSession) return;
    setProbing(true);
    setProbeErr(null);
    try {
      const res = await invoke<RemoteHostProbeResult>('hub_probe_remote_host', {
        session: toBackendSession(targetSession),
      });
      setProbe(res);
    } catch (err: unknown) {
      setProbeErr(String(err));
    } finally {
      setProbing(false);
    }
  };

  const handlePickAndUploadOfflineBundle = async () => {
    if (!targetSession || targetSession.type !== 'ssh') return;
    try {
      const picked = await invoke<string | null>('pick_local_file_to_upload');
      if (!picked) return;
      setOfflineLocalPath(picked);
      const basename = picked.split(/[\\/]/).pop() || 'offline_bundle.tar.gz';
      const remoteTarget = `/tmp/${basename}`;
      setUploadingBundle(true);
      const transferId = `hub-offline-${Date.now()}`;
      await invoke('start_file_upload', {
        transferId,
        session: toBackendSession(targetSession),
        localPath: picked,
        remotePath: remoteTarget,
      });
      setOfflineRemotePath(remoteTarget);
    } catch (err: unknown) {
      setProbeErr(`Offline SFTP upload failed: ${String(err)}`);
    } finally {
      setUploadingBundle(false);
    }
  };

  const executeRemoteCommand = async (cmd: string): Promise<CommandOutputResult> => {
    if (!targetSession) throw new Error('No target session selected');
    const execId = `deploy-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (targetSession.type === 'local') {
      return await invoke<CommandOutputResult>('execute_system_command', {
        executionId: execId,
        command: cmd,
        cwd: null,
      });
    }
    return await invoke<CommandOutputResult>('execute_session_command', {
      executionId: execId,
      session: toBackendSession(targetSession),
      command: cmd,
      cwd: null,
    });
  };

  const runSingleStep = async (stepId: string, cmd: string): Promise<boolean> => {
    setRunningStepId(stepId);
    setStepStates((prev) => ({ ...prev, [stepId]: { status: 'running' } }));
    try {
      const res = await executeRemoteCommand(cmd);
      const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      const ok = res.exit_code === 0;
      setStepStates((prev) => ({
        ...prev,
        [stepId]: {
          status: ok ? 'ok' : 'error',
          output: combined || (ok ? 'OK (exit 0)' : `Failed (exit ${res.exit_code})`),
          exitCode: res.exit_code,
          durationMs: res.duration_ms,
        },
      }));
      if (!ok) {
        setHealingStepId(stepId);
        setAiHealFix(null);
        setAiHealOutput(null);
      }
      return ok;
    } catch (err: unknown) {
      setStepStates((prev) => ({
        ...prev,
        [stepId]: { status: 'error', output: String(err), exitCode: -1 },
      }));
      setHealingStepId(stepId);
      return false;
    } finally {
      setRunningStepId(null);
    }
  };

  const runVerify = async () => {
    setVerifyState({ status: 'running' });
    try {
      const res = await executeRemoteCommand(renderCommand(recipe.verifyCommand));
      const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      setVerifyState({
        status: res.exit_code === 0 ? 'ok' : 'error',
        output: combined || `Exit ${res.exit_code}`,
        exitCode: res.exit_code,
        durationMs: res.duration_ms,
      });
    } catch (err: unknown) {
      setVerifyState({ status: 'error', output: String(err), exitCode: -1 });
    }
  };

  const handleRunAllAuto = async (startFromIndex = 0) => {
    for (let i = startFromIndex; i < recipe.steps.length; i++) {
      const st = recipe.steps[i];
      if (!isAutoApprovedUnderRule(approvalMode, st.risk)) {
        // Respect tri-state approval mode: require explicit user click on non-auto-approved step
        break;
      }
      const ok = await runSingleStep(st.id, renderCommand(st.commandTemplate));
      if (!ok) return;
    }
  };

  const handleAiAutoHeal = async (stepId: string) => {
    if (!aiConfig?.apiKey) {
      setAiHealOutput(t('rec_ai_config_missing'));
      return;
    }
    const step = recipe.steps.find((s) => s.id === stepId);
    const stState = stepStates[stepId];
    if (!step || !stState) return;
    setAiHealBusy(true);
    setAiHealFix(null);
    setAiHealOutput(null);
    try {
      const failedCmd = renderCommand(step.commandTemplate);
      const prompt = lang.startsWith('en')
        ? `Deployment step "${step.title}" failed on target host (${probe?.rawSummary || 'Linux'}).\nCommand:\n${failedCmd}\nError Output:\n${(stState.output || '').slice(-3000)}\nProvide ONE concrete shell command to diagnose or fix the root cause so the deployment step can succeed on retry.`
        : `一键部署步骤「${step.titleZh}」在目标主机（${probe?.rawSummary || 'Linux'}）上执行失败。\n执行命令：\n${failedCmd}\n报错输出：\n${(stState.output || '').slice(-3000)}\n请给出一条精准可执行的修复命令，修复根因以便重新执行该部署步骤。`;
      const suggestion = await invoke<AiSuggestion>('ask_ai', {
        config: {
          api_key: aiConfig.apiKey,
          base_url: aiConfig.baseUrl,
          model: aiConfig.model,
          system_prompt: null,
        },
        prompt,
        context: stState.output || '',
        language: lang,
        session: targetSession ? toBackendSession(targetSession) : null,
      });
      setAiHealFix(suggestion);
    } catch (err: unknown) {
      setAiHealOutput(String(err));
    } finally {
      setAiHealBusy(false);
    }
  };

  const handleExecuteAiFix = async () => {
    if (!aiHealFix?.command) return;
    setAiHealBusy(true);
    try {
      const res = await executeRemoteCommand(aiHealFix.command);
      setAiHealOutput(
        `[Exit ${res.exit_code}]\n${[res.stdout, res.stderr].filter(Boolean).join('\n').trim()}`
      );
    } catch (err: unknown) {
      setAiHealOutput(String(err));
    } finally {
      setAiHealBusy(false);
    }
  };

  return (
    <div className={`fixed inset-0 ${Z_LAYER.POPOVER} flex items-center justify-end bg-black/70 backdrop-blur-sm`}>
      <div className="w-full max-w-2xl h-full bg-[#0c1220] border-l border-slate-800 shadow-2xl flex flex-col overflow-hidden text-slate-100">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3 bg-slate-950/60">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-white truncate">
              {t('deploy_runner_title')}: {lang === 'zh-CN' ? recipe.nameZh : recipe.name}
            </h3>
            <p className="text-[11px] text-slate-400 mt-0.5 truncate">
              {lang === 'zh-CN' ? recipe.descriptionZh : recipe.description}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {/* 1. Target Host & Pre-flight Probe */}
          <div className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-sky-300 flex items-center gap-1.5">
                <Cpu className="w-4 h-4" />
                {t('deploy_step_target')}
              </span>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300">
                {t('deploy_approval_mode')}: {approvalMode.toUpperCase()}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              <select
                value={selectedSessionId}
                onChange={(e) => {
                  setSelectedSessionId(e.target.value);
                  setProbe(null);
                  setProbeErr(null);
                }}
                className="flex-1 min-w-[200px] px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200"
              >
                {eligibleSessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} {s.host ? `(${s.user ? `${s.user}@` : ''}${s.host})` : '(Local)'}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={probing || !targetSession}
                onClick={() => void handleProbeHost()}
                className="px-3 py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-300 text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {probing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                {t('deploy_probe_btn')}
              </button>
            </div>
            {probe && (
              <div className="px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-200 font-mono">
                {probe.rawSummary} · docker: {probe.hasDocker ? 'yes' : 'no'} · systemd:{' '}
                {probe.hasSystemd ? 'yes' : 'no'}
              </div>
            )}
            {probeErr && (
              <div className="px-3 py-2 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-300">
                {probeErr}
              </div>
            )}
          </div>

          {/* 2. Dynamic Parameters & Optional Offline SFTP Bundle */}
          {(recipe.params.length > 0 || recipe.supportsOfflineBundle) && (
            <div className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 space-y-3">
              <div className="text-xs font-semibold text-white">{t('deploy_params_title')}</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {recipe.params.map((p) => (
                  <div key={p.key}>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {lang === 'zh-CN' ? p.labelZh : p.label}
                    </label>
                    {p.type === 'select' ? (
                      <select
                        value={params[p.key] ?? p.defaultValue}
                        onChange={(e) => setParams((prev) => ({ ...prev, [p.key]: e.target.value }))}
                        className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                      >
                        {(p.options || []).map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {lang === 'zh-CN' ? opt.labelZh : opt.label}
                          </option>
                        ))}
                      </select>
                    ) : p.type === 'boolean' ? (
                      <select
                        value={params[p.key] ?? p.defaultValue}
                        onChange={(e) => setParams((prev) => ({ ...prev, [p.key]: e.target.value }))}
                        className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                      >
                        <option value="true">Yes</option>
                        <option value="false">No</option>
                      </select>
                    ) : (
                      <input
                        type={p.type === 'password' ? 'password' : p.type === 'number' ? 'number' : 'text'}
                        value={params[p.key] ?? ''}
                        onChange={(e) => setParams((prev) => ({ ...prev, [p.key]: e.target.value }))}
                        placeholder={p.placeholder}
                        className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white"
                      />
                    )}
                  </div>
                ))}
              </div>

              {recipe.supportsOfflineBundle && targetSession?.type === 'ssh' && (
                <div className="pt-3 border-t border-slate-800/80 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-medium text-amber-300 flex items-center gap-1.5">
                        <UploadCloud className="w-3.5 h-3.5" />
                        {t('deploy_offline_title')}
                      </div>
                      <p className="text-[11px] text-slate-400">
                        {lang === 'zh-CN' ? recipe.offlineHintZh : recipe.offlineHint}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={uploadingBundle}
                      onClick={() => void handlePickAndUploadOfflineBundle()}
                      className="px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 text-xs font-medium flex items-center gap-1.5 cursor-pointer flex-shrink-0"
                    >
                      {uploadingBundle ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <UploadCloud className="w-3.5 h-3.5" />
                      )}
                      {t('deploy_offline_upload_btn')}
                    </button>
                  </div>
                  {offlineRemotePath && (
                    <div className="text-[11px] font-mono text-emerald-300">
                      SFTP Ready: {offlineLocalPath} → {offlineRemotePath}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 3. Transparent Steps Preview & Execution */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-white flex items-center gap-1.5">
                <Terminal className="w-4 h-4 text-indigo-400" />
                {t('deploy_steps_preview')}
              </span>
              {approvalMode === 'full' && (
                <button
                  type="button"
                  disabled={runningStepId !== null || !targetSession}
                  onClick={() => void handleRunAllAuto(0)}
                  className="px-3 py-1 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 text-white text-xs font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <Play className="w-3 h-3" />
                  {t('deploy_run_all_btn')}
                </button>
              )}
            </div>

            {recipe.steps.map((step, idx) => {
              const renderedCmd = renderCommand(step.commandTemplate);
              const st = stepStates[step.id];
              return (
                <div
                  key={step.id}
                  className={`p-3.5 rounded-2xl border space-y-2 ${
                    st?.status === 'ok'
                      ? 'border-emerald-500/40 bg-emerald-500/5'
                      : st?.status === 'error'
                      ? 'border-rose-500/40 bg-rose-500/5'
                      : 'border-slate-800 bg-slate-900/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-5 h-5 rounded-full bg-slate-800 text-[11px] font-mono flex items-center justify-center text-slate-300 flex-shrink-0">
                        {idx + 1}
                      </span>
                      <span className="text-xs font-medium text-white truncate">
                        {lang === 'zh-CN' ? step.titleZh : step.title}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                          step.risk === 'safe'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : step.risk === 'warning'
                            ? 'bg-amber-500/15 text-amber-300'
                            : 'bg-rose-500/15 text-rose-300'
                        }`}
                      >
                        {step.risk.toUpperCase()}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={runningStepId !== null || !targetSession}
                      onClick={() => void runSingleStep(step.id, renderedCmd)}
                      className="px-3 py-1 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50 flex-shrink-0"
                    >
                      {runningStepId === step.id ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Play className="w-3 h-3" />
                      )}
                      {t('deploy_approve_run_btn')}
                    </button>
                  </div>

                  <pre className="p-2.5 rounded-xl bg-slate-950 border border-slate-800/80 text-[11px] font-mono text-sky-300 overflow-x-auto whitespace-pre-wrap break-all select-text">
                    {renderedCmd}
                  </pre>

                  {st?.output && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-[11px]">
                        <span
                          className={`flex items-center gap-1 font-medium ${
                            st.status === 'ok' ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {st.status === 'ok' ? (
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          ) : (
                            <XCircle className="w-3.5 h-3.5" />
                          )}
                          Exit {st.exitCode} {st.durationMs ? `(${st.durationMs}ms)` : ''}
                        </span>
                        {st.status === 'error' && (
                          <button
                            type="button"
                            disabled={aiHealBusy}
                            onClick={() => void handleAiAutoHeal(step.id)}
                            className="px-2.5 py-1 rounded-lg bg-gradient-to-r from-indigo-500 to-sky-500 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                          >
                            {aiHealBusy && healingStepId === step.id ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Sparkles className="w-3 h-3" />
                            )}
                            {t('deploy_ai_autoheal_btn')}
                          </button>
                        )}
                      </div>
                      <pre className="max-h-36 overflow-auto p-2.5 rounded-xl bg-black/50 text-[11px] font-mono text-slate-300 whitespace-pre-wrap select-text">
                        {st.output}
                      </pre>
                    </div>
                  )}

                  {/* AI Auto-Heal Remediation Card */}
                  {healingStepId === step.id && (aiHealFix || aiHealOutput) && (
                    <div className="p-3 rounded-xl border border-indigo-500/40 bg-indigo-950/30 space-y-2">
                      <div className="text-xs font-semibold text-indigo-300 flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5" />
                        {t('deploy_ai_autoheal_title')}
                      </div>
                      {aiHealFix && (
                        <>
                          <p className="text-xs text-slate-300">{aiHealFix.explanation}</p>
                          <pre className="p-2 rounded-lg bg-slate-950 text-[11px] font-mono text-emerald-300 overflow-x-auto whitespace-pre-wrap">
                            {aiHealFix.command}
                          </pre>
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              disabled={aiHealBusy}
                              onClick={() => void handleExecuteAiFix()}
                              className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
                            >
                              {t('deploy_run_ai_fix_btn')}
                            </button>
                            <button
                              type="button"
                              disabled={runningStepId !== null}
                              onClick={() => void runSingleStep(step.id, renderedCmd)}
                              className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                            >
                              {t('deploy_retry_step_btn')}
                            </button>
                          </div>
                        </>
                      )}
                      {aiHealOutput && (
                        <pre className="max-h-28 overflow-auto p-2 rounded-lg bg-black/50 text-[11px] font-mono text-slate-300 whitespace-pre-wrap">
                          {aiHealOutput}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {/* Post-Deploy Health Check */}
            <div className="p-3.5 rounded-2xl border border-slate-800 bg-slate-900/40 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-emerald-300 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4" />
                  {t('deploy_verify_title')}
                </span>
                <button
                  type="button"
                  disabled={!targetSession || verifyState?.status === 'running'}
                  onClick={() => void runVerify()}
                  className="px-3 py-1 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-300 text-xs font-medium flex items-center gap-1 cursor-pointer"
                >
                  {verifyState?.status === 'running' ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3 h-3" />
                  )}
                  {t('deploy_verify_btn')}
                </button>
              </div>
              <pre className="p-2 rounded-lg bg-slate-950 text-[11px] font-mono text-slate-300 overflow-x-auto">
                {renderCommand(recipe.verifyCommand)}
              </pre>
              {verifyState?.output && (
                <pre className="max-h-32 overflow-auto p-2 rounded-lg bg-black/50 text-[11px] font-mono text-emerald-200 whitespace-pre-wrap">
                  {verifyState.output}
                </pre>
              )}
            </div>
          </div>

          <div className="p-3 rounded-xl bg-slate-900/40 border border-slate-800 text-[11px] text-slate-400 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
            <span>{t('deploy_safety_notice')}</span>
          </div>
        </div>
      </div>
    </div>
  );
};
