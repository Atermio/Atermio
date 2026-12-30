import React, { useState, useEffect } from 'react';
import {
  X,
  Cloud,
  HardDrive,
  GitBranch,
  FileCode2,
  Globe,
  Lock,
  Eye,
  EyeOff,
  RefreshCw,
  Upload,
  Download,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Shield,
  History,
  Plus,
  Save,
  SlidersHorizontal,
  GitMerge,
} from 'lucide-react';
import {
  CloudBackendType,
  CloudSyncConfig,
  CloudSyncHistoryEntry,
} from '../types';
import { useI18n, type I18nKey } from '../utils/i18n';
import { getErrorMessage } from '../utils/errorHandling';
import {
  CLOUD_BACKEND_META,
  CloudSyncConflictPreview,
  createCloudSyncGist,
  getCloudSyncConfig,
  getCloudSyncHistory,
  performSmartCloudSync,
  pullSnapshotFromCloud,
  pushSnapshotToCloud,
  resolveCloudSyncConflict,
  saveCloudSyncConfig,
  switchCloudSyncBackend,
  testCloudSyncConnection,
} from '../utils/cloudSync';

interface CloudSyncModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSyncComplete: () => void;
  onConfigSaved?: (config: CloudSyncConfig) => void;
}

type CloudTabId = CloudBackendType | 'scope_history';

const BACKEND_LIST: CloudBackendType[] = [
  'webdav',
  's3',
  'git',
  'github_gist',
  'dropbox',
  'onedrive',
  'google_drive',
  'http_json',
];

export const CloudSyncModal: React.FC<CloudSyncModalProps> = ({
  isOpen,
  onClose,
  onSyncComplete,
  onConfigSaved,
}) => {
  const { t } = useI18n();
  const [config, setConfig] = useState<CloudSyncConfig>(() => getCloudSyncConfig());
  const [activeTab, setActiveTab] = useState<CloudTabId>(() => getCloudSyncConfig().backendType);
  const [history, setHistory] = useState<CloudSyncHistoryEntry[]>(() => getCloudSyncHistory());
  const [showSecrets, setShowSecrets] = useState(false);

  const [busyAction, setBusyAction] = useState<
    null | 'test' | 'sync' | 'push' | 'pull' | 'gist' | 'resolve'
  >(null);
  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );
  const [conflict, setConflict] = useState<CloudSyncConflictPreview | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const loaded = getCloudSyncConfig();
    setConfig(loaded);
    setActiveTab(loaded.backendType);
    setHistory(getCloudSyncHistory());
    setStatusMsg(null);
    setConflict(null);

    const handleBackgroundUpdated = () => {
      setHistory(getCloudSyncHistory());
      const fresh = getCloudSyncConfig();
      setConfig((prev) => ({
        ...prev,
        lastSyncedAt: fresh.lastSyncedAt,
        lastRemoteEtag: fresh.lastRemoteEtag,
        lastSyncedRevision: fresh.lastSyncedRevision,
        lastSyncDirection: fresh.lastSyncDirection,
      }));
    };
    window.addEventListener('atermio_cloud_sync_updated', handleBackgroundUpdated);
    return () => {
      window.removeEventListener('atermio_cloud_sync_updated', handleBackgroundUpdated);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const updateField = <K extends keyof CloudSyncConfig>(key: K, val: CloudSyncConfig[K]) => {
    setConfig((prev) => ({ ...prev, [key]: val }));
  };

  const handleSelectBackend = (backend: CloudBackendType) => {
    setActiveTab(backend);
    setConfig((prev) => switchCloudSyncBackend(prev, backend));
    setStatusMsg(null);
    setConflict(null);
  };

  const persistCurrentConfig = (override?: CloudSyncConfig): CloudSyncConfig => {
    const toSave = override || config;
    saveCloudSyncConfig(toSave);
    onConfigSaved?.(toSave);
    return toSave;
  };

  const handleSaveConfig = () => {
    persistCurrentConfig();
    setStatusMsg({ type: 'success', text: t('cloud_saved_toast') });
  };

  const validateEncryptionPassword = (): boolean => {
    if (config.encryptSnapshot && config.syncPassword.trim().length < 6) {
      setStatusMsg({ type: 'error', text: t('cloud_err_pwd_short') });
      return false;
    }
    return true;
  };

  const formatError = (err: unknown): string => {
    const raw = getErrorMessage(err);
    if (raw === 'SYNC_PASSWORD_TOO_SHORT') return t('cloud_err_pwd_short');
    return raw;
  };

  const handleTest = async () => {
    setBusyAction('test');
    setStatusMsg(null);
    const saved = persistCurrentConfig();
    try {
      const res = await testCloudSyncConnection(saved);
      setStatusMsg({ type: 'success', text: res.message });
    } catch (err) {
      setStatusMsg({ type: 'error', text: formatError(err) });
    } finally {
      setHistory(getCloudSyncHistory());
      setBusyAction(null);
    }
  };

  const handleSmartSync = async () => {
    if (!validateEncryptionPassword()) return;
    setBusyAction('sync');
    setStatusMsg(null);
    setConflict(null);
    const saved = persistCurrentConfig();
    try {
      const res = await performSmartCloudSync(saved);
      if (res.status === 'conflict') {
        setConflict(res.conflict);
      } else {
        setConfig(getCloudSyncConfig());
        setStatusMsg({ type: 'success', text: `${res.message} (${res.revision.slice(0, 8)})` });
        onSyncComplete();
      }
    } catch (err) {
      setStatusMsg({ type: 'error', text: formatError(err) });
    } finally {
      setHistory(getCloudSyncHistory());
      setBusyAction(null);
    }
  };

  const handlePush = async () => {
    if (!validateEncryptionPassword()) return;
    setBusyAction('push');
    setStatusMsg(null);
    setConflict(null);
    const saved = persistCurrentConfig();
    try {
      const res = await pushSnapshotToCloud(saved, { force: true });
      if (res.status === 'synced') {
        setConfig(getCloudSyncConfig());
        setStatusMsg({ type: 'success', text: `${res.message} (${res.revision.slice(0, 8)})` });
      }
    } catch (err) {
      setStatusMsg({ type: 'error', text: formatError(err) });
    } finally {
      setHistory(getCloudSyncHistory());
      setBusyAction(null);
    }
  };

  const handlePull = async (mode: 'merge' | 'overwrite' = 'merge') => {
    if (!validateEncryptionPassword()) return;
    setBusyAction('pull');
    setStatusMsg(null);
    setConflict(null);
    const saved = persistCurrentConfig();
    try {
      const res = await pullSnapshotFromCloud(saved, mode);
      if (res.status === 'synced') {
        setConfig(getCloudSyncConfig());
        setStatusMsg({ type: 'success', text: `${res.message} (${res.revision.slice(0, 8)})` });
        onSyncComplete();
      }
    } catch (err) {
      setStatusMsg({ type: 'error', text: formatError(err) });
    } finally {
      setHistory(getCloudSyncHistory());
      setBusyAction(null);
    }
  };

  const handleResolveConflict = async (resolution: 'merge' | 'keep_local' | 'use_remote') => {
    if (!conflict) return;
    setBusyAction('resolve');
    setStatusMsg(null);
    const saved = persistCurrentConfig();
    try {
      const res = await resolveCloudSyncConflict(saved, conflict, resolution);
      if (res.status === 'synced') {
        setConflict(null);
        setConfig(getCloudSyncConfig());
        setStatusMsg({ type: 'success', text: `${res.message} (${res.revision.slice(0, 8)})` });
        onSyncComplete();
      }
    } catch (err) {
      setStatusMsg({ type: 'error', text: formatError(err) });
    } finally {
      setHistory(getCloudSyncHistory());
      setBusyAction(null);
    }
  };

  const handleCreatePrivateGist = async () => {
    setBusyAction('gist');
    setStatusMsg(null);
    try {
      const gistId = await createCloudSyncGist(config.token, config.namespace);
      const next = { ...config, gistId };
      setConfig(next);
      persistCurrentConfig(next);
      setStatusMsg({ type: 'success', text: `Gist created: ${gistId}` });
    } catch (err) {
      setStatusMsg({ type: 'error', text: formatError(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const renderBackendIcon = (b: CloudBackendType) => {
    switch (b) {
      case 's3':
        return <HardDrive className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
      case 'git':
        return <GitBranch className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
      case 'github_gist':
        return <FileCode2 className="w-3.5 h-3.5 text-purple-400 shrink-0" />;
      case 'http_json':
        return <Globe className="w-3.5 h-3.5 text-cyan-400 shrink-0" />;
      default:
        return <Cloud className="w-3.5 h-3.5 text-sky-400 shrink-0" />;
    }
  };

  const isBackendTab = activeTab !== 'scope_history';
  const activeMeta = isBackendTab ? CLOUD_BACKEND_META[activeTab] : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md animate-in fade-in duration-150"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-[940px] max-w-[95vw] h-[680px] max-h-[92vh] bg-[#0c1220] border border-slate-800/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="h-14 px-6 border-b border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-indigo-500/20 to-sky-500/20 border border-indigo-500/40 flex items-center justify-center text-sky-400">
              <Cloud className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">{t('cloud_modal_title')}</h2>
              <p className="text-[11px] text-slate-400">{t('cloud_modal_desc')}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Two-Column Body */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          {/* Left Navigation */}
          <div className="w-56 border-r border-slate-800/80 bg-[#080d18]/70 p-3 overflow-y-auto flex-shrink-0 space-y-4 custom-scrollbar select-none">
            <div className="space-y-1">
              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {t('cloud_section_backends')}
              </div>
              {BACKEND_LIST.map((b) => {
                const meta = CLOUD_BACKEND_META[b];
                const isSelected = activeTab === b;
                const isActiveBackend = config.backendType === b;
                return (
                  <button
                    key={b}
                    type="button"
                    onClick={() => handleSelectBackend(b)}
                    className={`w-full px-2.5 py-2 rounded-xl text-left text-xs flex items-center justify-between gap-2 transition-all cursor-pointer border ${
                      isSelected
                        ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200 font-medium shadow-sm'
                        : 'border-transparent text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {renderBackendIcon(b)}
                      <span className="truncate">{t(meta.nameKey as I18nKey)}</span>
                    </div>
                    <span
                      className={`text-[9px] font-mono px-1.5 py-0.5 rounded shrink-0 ${
                        isActiveBackend
                          ? 'bg-indigo-500/25 text-indigo-300'
                          : 'bg-slate-800/80 text-slate-500'
                      }`}
                    >
                      {meta.badge}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="space-y-1">
              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {t('cloud_section_management')}
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('scope_history')}
                className={`w-full px-2.5 py-2 rounded-xl text-left text-xs flex items-center gap-2 transition-all cursor-pointer border ${
                  activeTab === 'scope_history'
                    ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200 font-medium shadow-sm'
                    : 'border-transparent text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
                }`}
              >
                <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                <span>{t('cloud_nav_scope_history')}</span>
              </button>
            </div>
          </div>

          {/* Right Panel */}
          <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#0c1220]">
            {isBackendTab && activeMeta ? (
              <div className="flex-1 overflow-y-auto p-5 space-y-4 custom-scrollbar">
                {/* Backend Header + Last Sync */}
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                      {renderBackendIcon(activeTab)}
                      <span>{t(activeMeta.nameKey as I18nKey)}</span>
                    </h3>
                    <p className="text-[11px] text-slate-400 mt-1">
                      {t(activeMeta.descKey as I18nKey)}
                    </p>
                  </div>
                  <div className="text-right text-[11px] text-slate-400 shrink-0 font-mono">
                    <div>
                      {t('cloud_status_last_sync')}:{' '}
                      <span className="text-slate-200">
                        {config.lastSyncedAt
                          ? new Date(config.lastSyncedAt).toLocaleString()
                          : t('cloud_status_never')}
                      </span>
                    </div>
                    {config.lastSyncedRevision && (
                      <div className="text-[10px] text-slate-500">
                        {t('cloud_status_revision')}: {config.lastSyncedRevision.slice(0, 10)}
                      </div>
                    )}
                  </div>
                </div>

                {/* Backend-specific Form */}
                <div className="p-4 rounded-xl bg-[#080d18] border border-slate-800/80 space-y-3 text-xs">
                  {/* Show/Hide secrets toggle + isolation notice */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] text-slate-500">
                      {t('cloud_sync_isolated_hint')}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowSecrets((s) => !s)}
                      className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      {showSecrets ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>

                  {/* WebDAV */}
                  {activeTab === 'webdav' && (
                    <>
                      <div className="grid grid-cols-3 gap-3">
                        <div className="col-span-2">
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_endpoint')}
                          </label>
                          <input
                            type="text"
                            value={config.endpoint}
                            onChange={(e) => updateField('endpoint', e.target.value)}
                            placeholder="https://dav.jianguoyun.com/dav/Atermio"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_namespace')}
                          </label>
                          <input
                            type="text"
                            value={config.namespace}
                            onChange={(e) => updateField('namespace', e.target.value)}
                            placeholder="default"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-3 gap-3">
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_auth_type')}
                          </label>
                          <select
                            value={config.authType}
                            onChange={(e) => updateField('authType', e.target.value as 'basic' | 'bearer' | 'none')}
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value="basic">{t('cloud_auth_basic')}</option>
                            <option value="bearer">{t('cloud_auth_bearer')}</option>
                            <option value="none">{t('cloud_auth_none')}</option>
                          </select>
                        </div>
                        {config.authType === 'basic' && (
                          <>
                            <div>
                              <label className="text-[11px] text-slate-400 block mb-1">
                                {t('cloud_field_username')}
                              </label>
                              <input
                                type="text"
                                value={config.username}
                                onChange={(e) => updateField('username', e.target.value)}
                                className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                              />
                            </div>
                            <div>
                              <label className="text-[11px] text-slate-400 block mb-1">
                                {t('cloud_field_password')}
                              </label>
                              <input
                                type={showSecrets ? 'text' : 'password'}
                                value={config.password}
                                onChange={(e) => updateField('password', e.target.value)}
                                className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                              />
                            </div>
                          </>
                        )}
                        {config.authType === 'bearer' && (
                          <div className="col-span-2">
                            <label className="text-[11px] text-slate-400 block mb-1">
                              {t('cloud_field_token')}
                            </label>
                            <input
                              type={showSecrets ? 'text' : 'password'}
                              value={config.token}
                              onChange={(e) => updateField('token', e.target.value)}
                              className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            />
                          </div>
                        )}
                      </div>
                    </>
                  )}

                  {/* S3 / Alibaba Cloud OSS */}
                  {activeTab === 's3' && (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_endpoint')}
                          </label>
                          <input
                            type="text"
                            value={config.endpoint}
                            onChange={(e) => updateField('endpoint', e.target.value)}
                            placeholder="https://oss-cn-hangzhou.aliyuncs.com"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="text-[11px] text-slate-400 block mb-1">
                              {t('cloud_field_s3_bucket')}
                            </label>
                            <input
                              type="text"
                              value={config.s3Bucket}
                              onChange={(e) => updateField('s3Bucket', e.target.value)}
                              placeholder="my-sync-bucket"
                              className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-slate-400 block mb-1">
                              {t('cloud_field_s3_region')}
                            </label>
                            <input
                              type="text"
                              value={config.s3Region}
                              onChange={(e) => updateField('s3Region', e.target.value)}
                              placeholder="oss-cn-hangzhou"
                              className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            />
                          </div>
                        </div>
                      </div>
                      <div className="grid grid-cols-3 gap-3">
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_s3_ak')}
                          </label>
                          <input
                            type="text"
                            value={config.s3AccessKeyId}
                            onChange={(e) => updateField('s3AccessKeyId', e.target.value)}
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_s3_sk')}
                          </label>
                          <input
                            type={showSecrets ? 'text' : 'password'}
                            value={config.s3SecretAccessKey}
                            onChange={(e) => updateField('s3SecretAccessKey', e.target.value)}
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_namespace')}
                          </label>
                          <input
                            type="text"
                            value={config.namespace}
                            onChange={(e) => updateField('namespace', e.target.value)}
                            placeholder="default"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="text-[11px] text-slate-400 block mb-1">
                          {t('cloud_field_s3_sts')}
                        </label>
                        <input
                          type={showSecrets ? 'text' : 'password'}
                          value={config.s3SessionToken}
                          onChange={(e) => updateField('s3SessionToken', e.target.value)}
                          className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                      <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-200/90 leading-relaxed">
                        {t('cloud_s3_oss_tip')}
                      </div>
                    </>
                  )}

                  {/* Git Repository */}
                  {activeTab === 'git' && (
                    <>
                      <div className="grid grid-cols-3 gap-3">
                        <div className="col-span-2">
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_git_repo')}
                          </label>
                          <input
                            type="text"
                            value={config.gitRepository}
                            onChange={(e) => updateField('gitRepository', e.target.value)}
                            placeholder="username/atermio-sync"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_git_branch')}
                          </label>
                          <input
                            type="text"
                            value={config.gitBranch}
                            onChange={(e) => updateField('gitBranch', e.target.value)}
                            placeholder="main"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_token')}
                          </label>
                          <input
                            type={showSecrets ? 'text' : 'password'}
                            value={config.token}
                            onChange={(e) => updateField('token', e.target.value)}
                            placeholder="ghp_..."
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_namespace')}
                          </label>
                          <input
                            type="text"
                            value={config.namespace}
                            onChange={(e) => updateField('namespace', e.target.value)}
                            placeholder="default"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="text-[11px] text-slate-400 block mb-1">
                          {t('cloud_field_git_api')}
                        </label>
                        <input
                          type="text"
                          value={config.endpoint}
                          onChange={(e) => updateField('endpoint', e.target.value)}
                          placeholder="https://api.github.com"
                          className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                    </>
                  )}

                  {/* GitHub Gist */}
                  {activeTab === 'github_gist' && (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_token')}
                          </label>
                          <input
                            type={showSecrets ? 'text' : 'password'}
                            value={config.token}
                            onChange={(e) => updateField('token', e.target.value)}
                            placeholder="ghp_... (gist scope)"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_namespace')}
                          </label>
                          <input
                            type="text"
                            value={config.namespace}
                            onChange={(e) => updateField('namespace', e.target.value)}
                            placeholder="default"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      </div>
                      <div className="flex items-end gap-2">
                        <div className="flex-1">
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_gist_id')}
                          </label>
                          <input
                            type="text"
                            value={config.gistId}
                            onChange={(e) => updateField('gistId', e.target.value)}
                            placeholder="a1b2c3d4e5f6..."
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={handleCreatePrivateGist}
                          disabled={busyAction !== null || !config.token.trim()}
                          className="px-3 py-1.5 rounded-lg bg-purple-600/20 hover:bg-purple-600/30 border border-purple-500/40 text-purple-200 text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                        >
                          {busyAction === 'gist' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Plus className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {busyAction === 'gist'
                              ? t('cloud_creating_gist')
                              : t('cloud_create_gist_btn')}
                          </span>
                        </button>
                      </div>
                    </>
                  )}

                  {/* Dropbox / OneDrive / Google Drive */}
                  {(activeTab === 'dropbox' ||
                    activeTab === 'onedrive' ||
                    activeTab === 'google_drive') && (
                    <div className="grid grid-cols-3 gap-3">
                      <div className="col-span-2">
                        <label className="text-[11px] text-slate-400 block mb-1">
                          {t('cloud_field_token')}
                        </label>
                        <input
                          type={showSecrets ? 'text' : 'password'}
                          value={config.token}
                          onChange={(e) => updateField('token', e.target.value)}
                          placeholder="OAuth 2.0 Bearer Access Token"
                          className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] text-slate-400 block mb-1">
                          {t('cloud_field_namespace')}
                        </label>
                        <input
                          type="text"
                          value={config.namespace}
                          onChange={(e) => updateField('namespace', e.target.value)}
                          placeholder="default"
                          className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                    </div>
                  )}

                  {/* HTTP JSON */}
                  {activeTab === 'http_json' && (
                    <>
                      <div className="grid grid-cols-3 gap-3">
                        <div className="col-span-2">
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_endpoint')}
                          </label>
                          <input
                            type="text"
                            value={config.endpoint}
                            onChange={(e) => updateField('endpoint', e.target.value)}
                            placeholder="https://sync.example.com"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_namespace')}
                          </label>
                          <input
                            type="text"
                            value={config.namespace}
                            onChange={(e) => updateField('namespace', e.target.value)}
                            placeholder="default"
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-3 gap-3">
                        <div>
                          <label className="text-[11px] text-slate-400 block mb-1">
                            {t('cloud_field_auth_type')}
                          </label>
                          <select
                            value={config.authType}
                            onChange={(e) => updateField('authType', e.target.value as 'basic' | 'bearer' | 'none')}
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value="bearer">{t('cloud_auth_bearer')}</option>
                            <option value="basic">{t('cloud_auth_basic')}</option>
                            <option value="none">{t('cloud_auth_none')}</option>
                          </select>
                        </div>
                        {config.authType === 'bearer' && (
                          <div className="col-span-2">
                            <label className="text-[11px] text-slate-400 block mb-1">
                              {t('cloud_field_token')}
                            </label>
                            <input
                              type={showSecrets ? 'text' : 'password'}
                              value={config.token}
                              onChange={(e) => updateField('token', e.target.value)}
                              className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                            />
                          </div>
                        )}
                        {config.authType === 'basic' && (
                          <>
                            <div>
                              <label className="text-[11px] text-slate-400 block mb-1">
                                {t('cloud_field_username')}
                              </label>
                              <input
                                type="text"
                                value={config.username}
                                onChange={(e) => updateField('username', e.target.value)}
                                className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                              />
                            </div>
                            <div>
                              <label className="text-[11px] text-slate-400 block mb-1">
                                {t('cloud_field_password')}
                              </label>
                              <input
                                type={showSecrets ? 'text' : 'password'}
                                value={config.password}
                                onChange={(e) => updateField('password', e.target.value)}
                                className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                              />
                            </div>
                          </>
                        )}
                      </div>
                      <div>
                        <label className="text-[11px] text-slate-400 block mb-1">
                          {t('cloud_field_custom_headers')}
                        </label>
                        <textarea
                          rows={2}
                          value={config.customHeadersText}
                          onChange={(e) => updateField('customHeadersText', e.target.value)}
                          placeholder="X-API-Key: your-key"
                          className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                    </>
                  )}
                </div>

                {/* End-to-End Encryption & Auto Sync */}
                <div className="p-4 rounded-xl bg-[#080d18] border border-slate-800/80 space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <label className="flex items-start gap-2.5 cursor-pointer flex-1">
                      <input
                        type="checkbox"
                        checked={config.encryptSnapshot}
                        onChange={(e) => updateField('encryptSnapshot', e.target.checked)}
                        className="mt-0.5 rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-0"
                      />
                      <div>
                        <div className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                          <Shield className="w-3.5 h-3.5 text-emerald-400" />
                          <span>{t('cloud_encryption_title')}</span>
                        </div>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          {t('cloud_encryption_desc')}
                        </p>
                      </div>
                    </label>

                    <div className="w-40 shrink-0">
                      <label className="text-[11px] text-slate-400 block mb-1">
                        {t('cloud_auto_sync_label')}
                      </label>
                      <select
                        value={config.autoSyncIntervalMinutes}
                        onChange={(e) =>
                          updateField('autoSyncIntervalMinutes', Number(e.target.value))
                        }
                        className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                      >
                        <option value={0}>{t('cloud_auto_sync_off')}</option>
                        <option value={5}>{t('cloud_auto_sync_5m')}</option>
                        <option value={15}>{t('cloud_auto_sync_15m')}</option>
                        <option value={30}>{t('cloud_auto_sync_30m')}</option>
                        <option value={60}>{t('cloud_auto_sync_60m')}</option>
                      </select>
                    </div>
                  </div>

                  {config.encryptSnapshot && (
                    <div>
                      <label className="text-[11px] text-slate-400 block mb-1 flex items-center gap-1">
                        <Lock className="w-3 h-3 text-indigo-400" />
                        <span>{t('cloud_sync_password_label')}</span>
                      </label>
                      <input
                        type={showSecrets ? 'text' : 'password'}
                        value={config.syncPassword}
                        onChange={(e) => updateField('syncPassword', e.target.value)}
                        placeholder={t('cloud_sync_password_placeholder')}
                        className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                  )}

                  {config.autoSyncIntervalMinutes > 0 && (
                    <div className="pt-2 border-t border-slate-800/70 space-y-1">
                      {config.encryptSnapshot && config.syncPassword.trim().length < 6 ? (
                        <div className="flex items-start gap-1.5 text-[11px] text-amber-300">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                          <span>{t('cloud_auto_sync_pwd_required_hint')}</span>
                        </div>
                      ) : (
                        <div className="flex items-start gap-1.5 text-[11px] text-emerald-300">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-400" />
                          <span>
                            {t('cloud_auto_sync_active_badge').replace(
                              '{minutes}',
                              String(config.autoSyncIntervalMinutes)
                            )}
                          </span>
                        </div>
                      )}
                      <p className="text-[10px] text-slate-400 leading-relaxed pl-5">
                        {t('cloud_auto_sync_conflict_note')}
                      </p>
                    </div>
                  )}
                </div>

                {/* Conflict Resolution Card */}
                {conflict && (
                  <div className="p-4 rounded-xl bg-amber-950/25 border border-amber-500/40 space-y-3">
                    <div className="flex items-start gap-2.5">
                      <GitMerge className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                      <div>
                        <div className="text-xs font-semibold text-amber-200">
                          {t('cloud_conflict_title')}
                        </div>
                        <p className="text-[11px] text-amber-200/80 mt-0.5">
                          {t('cloud_conflict_desc')}
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3 text-xs font-mono">
                      <div className="p-2.5 rounded-lg bg-[#080d18] border border-slate-800">
                        <div className="text-[11px] font-semibold text-indigo-300 mb-1">
                          {t('cloud_conflict_local')} ({conflict.localRevision.slice(0, 8)})
                        </div>
                        <div className="text-[11px] text-slate-300">
                          {t('sessions_count')}: {conflict.localCounts.sessions} ·{' '}
                          {t('groups_count')}: {conflict.localCounts.groups} ·{' '}
                          {t('snippets_count')}: {conflict.localCounts.snippets}
                        </div>
                      </div>
                      <div className="p-2.5 rounded-lg bg-[#080d18] border border-slate-800">
                        <div className="text-[11px] font-semibold text-sky-300 mb-1">
                          {t('cloud_conflict_remote')} (
                          {(conflict.remoteMetadata.revision || 'remote').slice(0, 8)})
                        </div>
                        <div className="text-[11px] text-slate-300">
                          {t('sessions_count')}: {conflict.remoteData.sessions?.length || 0} ·{' '}
                          {t('groups_count')}: {conflict.remoteData.groups?.length || 0} ·{' '}
                          {t('snippets_count')}: {conflict.remoteData.snippets?.length || 0}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleResolveConflict('merge')}
                        disabled={busyAction !== null}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
                      >
                        {t('cloud_conflict_merge_btn')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleResolveConflict('keep_local')}
                        disabled={busyAction !== null}
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs cursor-pointer"
                      >
                        {t('cloud_conflict_keep_local_btn')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleResolveConflict('use_remote')}
                        disabled={busyAction !== null}
                        className="px-3 py-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900/60 border border-rose-500/40 text-rose-200 text-xs cursor-pointer"
                      >
                        {t('cloud_conflict_use_remote_btn')}
                      </button>
                    </div>
                  </div>
                )}

                {/* Status Message */}
                {statusMsg && (
                  <div
                    className={`p-2.5 rounded-lg border text-xs flex items-center gap-2 ${
                      statusMsg.type === 'success'
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                        : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                    }`}
                  >
                    {statusMsg.type === 'success' ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                    )}
                    <span className="break-all">{statusMsg.text}</span>
                  </div>
                )}
              </div>
            ) : (
              /* ==================== Sync Scope & History Panel ==================== */
              <div className="flex-1 overflow-y-auto p-5 space-y-5 custom-scrollbar">
                {/* Sync Scope */}
                <div className="p-4 rounded-xl bg-[#080d18] border border-slate-800/80 space-y-3">
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <SlidersHorizontal className="w-4 h-4 text-indigo-400" />
                    <span>{t('cloud_scope_title')}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5 text-xs">
                    {(
                      [
                        ['sessions', 'cloud_scope_sessions'],
                        ['snippets', 'cloud_scope_snippets'],
                        ['skills', 'cloud_scope_skills'],
                        ['kbConfig', 'cloud_scope_kb'],
                        ['mcpServers', 'cloud_scope_mcp'],
                        ['preferences', 'cloud_scope_prefs'],
                        ['totpEntries', 'cloud_scope_totp'],
                        ['managedKeys', 'cloud_scope_managed_keys'],
                        ['bastionProviders', 'cloud_scope_bastion'],
                        ['hubSources', 'cloud_scope_hub'],
                        ['scheduledTasks', 'cloud_scope_scheduled_tasks'],
                      ] as const
                    ).map(([key, labelKey]) => (
                      <label
                        key={key}
                        className="flex items-center gap-2 p-2.5 rounded-lg bg-[#0c1220] border border-slate-800 hover:border-slate-700 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={config.scope[key] !== false}
                          onChange={(e) => {
                            const next: CloudSyncConfig = {
                              ...config,
                              scope: { ...config.scope, [key]: e.target.checked },
                            };
                            setConfig(next);
                            persistCurrentConfig(next);
                          }}
                          className="rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-0"
                        />
                        <span className="text-slate-300">{t(labelKey)}</span>
                      </label>
                    ))}
                  </div>
                </div>

                {/* Recent Sync History */}
                <div className="p-4 rounded-xl bg-[#080d18] border border-slate-800/80 space-y-3">
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <History className="w-4 h-4 text-sky-400" />
                    <span>{t('cloud_history_title')}</span>
                  </div>
                  {history.length === 0 ? (
                    <div className="text-xs text-slate-500 py-6 text-center">
                      {t('cloud_history_empty')}
                    </div>
                  ) : (
                    <div className="space-y-1.5 max-h-[280px] overflow-y-auto custom-scrollbar">
                      {history.map((item) => (
                        <div
                          key={item.id}
                          className="px-3 py-2 rounded-lg bg-[#0c1220] border border-slate-800/80 flex items-center justify-between gap-3 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`w-2 h-2 rounded-full shrink-0 ${
                                item.status === 'success'
                                  ? 'bg-emerald-400'
                                  : item.status === 'conflict'
                                  ? 'bg-amber-400'
                                  : 'bg-rose-400'
                              }`}
                            />
                            <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 shrink-0">
                              {item.backendType} · {item.action}
                            </span>
                            <span className="text-slate-300 truncate">{item.message}</span>
                          </div>
                          <span className="text-[10px] font-mono text-slate-500 shrink-0">
                            {new Date(item.timestamp).toLocaleString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Footer Action Toolbar */}
            <div className="h-14 px-5 border-t border-slate-800/80 bg-[#080d18] flex items-center justify-between gap-2 flex-shrink-0 select-none">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveConfig}
                  disabled={busyAction !== null}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Save className="w-3.5 h-3.5 text-indigo-400" />
                  <span>{t('cloud_btn_save_cfg')}</span>
                </button>
                <button
                  type="button"
                  onClick={handleTest}
                  disabled={busyAction !== null}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-40"
                >
                  {busyAction === 'test' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  )}
                  <span>{t('cloud_btn_test')}</span>
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handlePull('merge')}
                  disabled={busyAction !== null}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-40"
                >
                  {busyAction === 'pull' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5 text-sky-400" />
                  )}
                  <span>{t('cloud_btn_pull')}</span>
                </button>
                <button
                  type="button"
                  onClick={handlePush}
                  disabled={busyAction !== null}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-40"
                >
                  {busyAction === 'push' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Upload className="w-3.5 h-3.5 text-amber-400" />
                  )}
                  <span>{t('cloud_btn_push')}</span>
                </button>
                <button
                  type="button"
                  onClick={handleSmartSync}
                  disabled={busyAction !== null}
                  className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-all shadow-sm disabled:opacity-40"
                >
                  {busyAction === 'sync' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>{t('cloud_btn_smart_sync')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
