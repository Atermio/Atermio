import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  X,
  FileCode2,
  FolderOpen,
  FileUp,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Search,
  Server,
  KeyRound,
  Lock,
  Shield,
  Terminal,
  GitFork,
  Radio,
  Plus,
  Trash2,
  Check,
  Download,
  Layers,
  Loader2,
} from 'lucide-react';
import {
  ConnectionImportPreview,
  ResolvedImportSession,
  SavedSession,
  SessionGroup,
  SshConfigHost,
  SshConfigParseResult,
  SshConfigSyncSettings,
  SshConfigWatchStatus,
  ThirdPartyImportSource,
} from '../types';
import { useI18n } from '../utils/i18n';
import { getGroupFullPath } from '../utils/sessionStorage';
import {
  applySshConfigHostsSync,
  getSshConfigSyncSettings,
  saveSshConfigSyncSettings,
  SSH_CONFIG_DEFAULT_GROUP_ID,
} from '../utils/sshConfigSync';
import {
  applyThirdPartyImportSessions,
  DuplicateStrategy,
} from '../utils/sessionImport';
import { getErrorMessage } from '../utils/errorHandling';

interface ImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  groups: SessionGroup[];
  savedSessions: SavedSession[];
  onImportComplete: () => void;
  onSshWatchConfigChange?: (settings: SshConfigSyncSettings) => void;
}

type ImportTabId = 'ssh_config' | ThirdPartyImportSource;

interface ClientSourceMeta {
  id: ThirdPartyImportSource;
  label: string;
  extLabel: string;
  supportsFolder: boolean;
  supportsFiles: boolean;
  multiFile: boolean;
  filter: string;
  hintKey:
    | 'import_src_securecrt_hint'
    | 'import_src_xshell_hint'
    | 'import_src_termius_hint'
    | 'import_src_mobaxterm_hint'
    | 'import_src_windterm_hint'
    | 'import_src_electerm_hint'
    | 'import_src_finalshell_hint'
    | 'import_src_xterminal_hint';
}

const THIRD_PARTY_SOURCES: ClientSourceMeta[] = [
  {
    id: 'securecrt',
    label: 'SecureCRT',
    extLabel: '.ini / .xml / dir',
    supportsFolder: true,
    supportsFiles: true,
    multiFile: true,
    filter: 'SecureCRT (*.ini;*.xml)|*.ini;*.xml|All Files (*.*)|*.*',
    hintKey: 'import_src_securecrt_hint',
  },
  {
    id: 'xshell',
    label: 'Xshell',
    extLabel: '.xsh / .xts / dir',
    supportsFolder: true,
    supportsFiles: true,
    multiFile: true,
    filter: 'Xshell (*.xsh;*.xts)|*.xsh;*.xts|All Files (*.*)|*.*',
    hintKey: 'import_src_xshell_hint',
  },
  {
    id: 'termius',
    label: 'Termius',
    extLabel: '.json / dir',
    supportsFolder: true,
    supportsFiles: true,
    multiFile: true,
    filter: 'Termius JSON (*.json)|*.json|All Files (*.*)|*.*',
    hintKey: 'import_src_termius_hint',
  },
  {
    id: 'mobaxterm',
    label: 'MobaXterm',
    extLabel: '.mxtsessions / dir',
    supportsFolder: true,
    supportsFiles: true,
    multiFile: true,
    filter: 'MobaXterm (*.mxtsessions;*.ini)|*.mxtsessions;*.ini|All Files (*.*)|*.*',
    hintKey: 'import_src_mobaxterm_hint',
  },
  {
    id: 'windterm',
    label: 'WindTerm',
    extLabel: 'user.sessions / dir',
    supportsFolder: true,
    supportsFiles: true,
    multiFile: true,
    filter: 'WindTerm (*.sessions;*.json)|*.sessions;*.json|All Files (*.*)|*.*',
    hintKey: 'import_src_windterm_hint',
  },
  {
    id: 'electerm',
    label: 'Electerm',
    extLabel: 'bookmarks.json / dir',
    supportsFolder: true,
    supportsFiles: true,
    multiFile: true,
    filter: 'Electerm JSON (*.json)|*.json|All Files (*.*)|*.*',
    hintKey: 'import_src_electerm_hint',
  },
  {
    id: 'finalshell',
    label: 'FinalShell',
    extLabel: 'conn/ / .json',
    supportsFolder: true,
    supportsFiles: true,
    multiFile: true,
    filter: 'FinalShell (*.json)|*.json|All Files (*.*)|*.*',
    hintKey: 'import_src_finalshell_hint',
  },
  {
    id: 'xterminal',
    label: 'XTerminal (SSH)',
    extLabel: 'SSH.txt / dir',
    supportsFolder: true,
    supportsFiles: true,
    multiFile: true,
    filter: 'XTerminal SSH (*.txt;*.pem;*.key;*.*)|*.txt;*.pem;*.key;*.*|All Files (*.*)|*.*',
    hintKey: 'import_src_xterminal_hint',
  },
];

export const ImportModal: React.FC<ImportModalProps> = ({
  isOpen,
  onClose,
  groups,
  savedSessions,
  onImportComplete,
  onSshWatchConfigChange,
}) => {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<ImportTabId>('ssh_config');

  // ==================== ~/.ssh/config State ====================
  const [sshSettings, setSshSettings] = useState<SshConfigSyncSettings>(() =>
    getSshConfigSyncSettings()
  );
  const [defaultSshPath, setDefaultSshPath] = useState<string>('~/.ssh/config');
  const [sshResult, setSshResult] = useState<SshConfigParseResult | null>(null);
  const [sshLoading, setSshLoading] = useState(false);
  const [sshError, setSshError] = useState('');
  const [sshMessage, setSshMessage] = useState('');
  const [sshWatchStatus, setSshWatchStatus] = useState<SshConfigWatchStatus | null>(null);
  const [sshSelectedAliases, setSshSelectedAliases] = useState<Set<string>>(new Set());
  const [sshSearch, setSshSearch] = useState('');

  // ==================== Third-Party State ====================
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [manualPathInput, setManualPathInput] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<ConnectionImportPreview | null>(null);
  const [selectedDraftIds, setSelectedDraftIds] = useState<Set<string>>(new Set());
  const [previewSearch, setPreviewSearch] = useState('');
  const [duplicateStrategy, setDuplicateStrategy] = useState<DuplicateStrategy>('skip');
  const [targetGroupMode, setTargetGroupMode] = useState<string>('__preserve__');
  const [thirdPartyError, setThirdPartyError] = useState('');
  const [thirdPartySuccess, setThirdPartySuccess] = useState('');
  const [applyingImport, setApplyingImport] = useState(false);

  const activeClientMeta = useMemo(
    () => THIRD_PARTY_SOURCES.find((s) => s.id === activeTab) || null,
    [activeTab]
  );

  const sshCustomPathRef = useRef(sshSettings.customPath);
  sshCustomPathRef.current = sshSettings.customPath;

  const loadSshConfig = useCallback(async (customPathOverride?: string) => {
    setSshLoading(true);
    setSshError('');
    try {
      const defPath = await invoke<string>('get_default_ssh_config_path');
      setDefaultSshPath(defPath);
      const pathArg =
        customPathOverride !== undefined ? customPathOverride : sshCustomPathRef.current;
      const res = await invoke<SshConfigParseResult>('parse_ssh_config_hosts', {
        customPath: pathArg.trim() ? pathArg.trim() : null,
      });
      setSshResult(res);
      setSshSelectedAliases(new Set(res.hosts.map((h) => h.alias)));
      const ws = await invoke<SshConfigWatchStatus>('get_ssh_config_watch_status');
      setSshWatchStatus(ws);
    } catch (err: unknown) {
      setSshError(getErrorMessage(err));
    } finally {
      setSshLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const freshSettings = getSshConfigSyncSettings();
    setSshSettings(freshSettings);
    setSshMessage('');
    setThirdPartyError('');
    setThirdPartySuccess('');
    loadSshConfig(freshSettings.customPath);
  }, [isOpen, loadSshConfig]);

  // Reset third-party preview when switching client source tabs
  const handleSelectTab = (tab: ImportTabId) => {
    setActiveTab(tab);
    setSelectedPaths([]);
    setManualPathInput('');
    setPreview(null);
    setSelectedDraftIds(new Set());
    setPreviewSearch('');
    setThirdPartyError('');
    setThirdPartySuccess('');
  };

  // ==================== SSH Config Handlers ====================
  const getSshHostStatus = (host: SshConfigHost): 'new' | 'synced' | 'manual' => {
    const lower = host.alias.toLowerCase();
    const match = savedSessions.find((s) =>
      s.sshConfigManaged && s.sshConfigAlias
        ? s.sshConfigAlias.toLowerCase() === lower
        : s.name.trim().toLowerCase() === lower
    );
    if (!match) return 'new';
    return match.sshConfigManaged ? 'synced' : 'manual';
  };

  const filteredSshHosts = useMemo(() => {
    if (!sshResult) return [];
    const q = sshSearch.trim().toLowerCase();
    if (!q) return sshResult.hosts;
    return sshResult.hosts.filter(
      (h) =>
        h.alias.toLowerCase().includes(q) ||
        h.hostname.toLowerCase().includes(q) ||
        (h.user || '').toLowerCase().includes(q) ||
        (h.jumpHost || '').toLowerCase().includes(q) ||
        (h.remoteCommand || '').toLowerCase().includes(q)
    );
  }, [sshResult, sshSearch]);

  const handleToggleSshWatch = async (nextEnabled: boolean, nextAutoNew?: boolean) => {
    const nextSettings: SshConfigSyncSettings = {
      ...sshSettings,
      enabled: nextEnabled,
      autoImportNew: nextAutoNew !== undefined ? nextAutoNew : sshSettings.autoImportNew,
    };
    setSshSettings(nextSettings);
    saveSshConfigSyncSettings(nextSettings);
    try {
      const ws = await invoke<SshConfigWatchStatus>('set_ssh_config_watch', {
        enabled: nextSettings.enabled,
        customPath: nextSettings.customPath.trim() ? nextSettings.customPath.trim() : null,
      });
      setSshWatchStatus(ws);
      onSshWatchConfigChange?.(nextSettings);
    } catch (err: unknown) {
      setSshError(getErrorMessage(err));
    }
  };

  const handleBrowseSshConfig = async () => {
    try {
      const picked = await invoke<string[]>('pick_import_paths', {
        mode: 'file',
        title: t('import_ssh_config_path_label'),
        filter: 'SSH Config (*.*)|*.*',
      });
      if (picked && picked.length > 0) {
        const nextPath = picked[0];
        const nextSettings = { ...sshSettings, customPath: nextPath };
        setSshSettings(nextSettings);
        saveSshConfigSyncSettings(nextSettings);
        await loadSshConfig(nextPath);
        if (nextSettings.enabled) {
          const ws = await invoke<SshConfigWatchStatus>('set_ssh_config_watch', {
            enabled: true,
            customPath: nextPath,
          });
          setSshWatchStatus(ws);
        }
      }
    } catch (err: unknown) {
      setSshError(getErrorMessage(err));
    }
  };

  const handleSyncSshHosts = (onlySelected: boolean) => {
    if (!sshResult) return;
    setSshMessage('');
    setSshError('');
    const outcome = applySshConfigHostsSync(sshResult.hosts, {
      targetGroupId:
        sshSettings.targetGroupId === SSH_CONFIG_DEFAULT_GROUP_ID
          ? undefined
          : sshSettings.targetGroupId,
      selectedAliases: onlySelected ? Array.from(sshSelectedAliases) : undefined,
      importNew: true,
      sourceConfigPath: sshResult.configPath,
    });
    setSshSettings(getSshConfigSyncSettings());
    setSshMessage(
      t('import_ssh_sync_done', {
        imported: outcome.imported.length,
        updated: outcome.updated.length,
        skipped: outcome.skippedManual.length,
      })
    );
    onImportComplete();
  };

  // ==================== Third-Party Handlers ====================
  const runPreviewScan = async (source: ThirdPartyImportSource, paths: string[]) => {
    if (paths.length === 0) {
      setThirdPartyError(t('import_third_party_empty_paths'));
      return;
    }
    setPreviewLoading(true);
    setThirdPartyError('');
    setThirdPartySuccess('');
    try {
      const existingNames = savedSessions.map((s) => s.name);
      const res = await invoke<ConnectionImportPreview>('preview_third_party_import', {
        source,
        paths,
        existingNames,
      });
      setPreview(res);
      setSelectedDraftIds(new Set(res.drafts.filter((d) => d.importable).map((d) => d.id)));
    } catch (err: unknown) {
      setThirdPartyError(getErrorMessage(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handlePickThirdParty = async (mode: 'file' | 'files' | 'folder') => {
    if (!activeClientMeta) return;
    setThirdPartyError('');
    try {
      const picked = await invoke<string[]>('pick_import_paths', {
        mode,
        title: `${activeClientMeta.label} - ${
          mode === 'folder' ? t('import_third_party_select_folder') : t('import_third_party_select_files')
        }`,
        filter: activeClientMeta.filter,
      });
      if (picked && picked.length > 0) {
        const merged = Array.from(new Set([...selectedPaths, ...picked]));
        setSelectedPaths(merged);
        await runPreviewScan(activeClientMeta.id, merged);
      }
    } catch (err: unknown) {
      setThirdPartyError(getErrorMessage(err));
    }
  };

  const handleAddManualPath = async () => {
    if (!activeClientMeta) return;
    const trimmed = manualPathInput.trim().replace(/^["']|["']$/g, '');
    if (!trimmed) return;
    const merged = Array.from(new Set([...selectedPaths, trimmed]));
    setSelectedPaths(merged);
    setManualPathInput('');
    await runPreviewScan(activeClientMeta.id, merged);
  };

  const handleRemovePath = (pathToRemove: string) => {
    const next = selectedPaths.filter((p) => p !== pathToRemove);
    setSelectedPaths(next);
    if (next.length === 0) {
      setPreview(null);
      setSelectedDraftIds(new Set());
    } else if (activeClientMeta) {
      runPreviewScan(activeClientMeta.id, next);
    }
  };

  const filteredDrafts = useMemo(() => {
    if (!preview) return [];
    const q = previewSearch.trim().toLowerCase();
    if (!q) return preview.drafts;
    return preview.drafts.filter(
      (d) =>
        d.name.toLowerCase().includes(q) ||
        d.host.toLowerCase().includes(q) ||
        d.username.toLowerCase().includes(q) ||
        (d.group || '').toLowerCase().includes(q)
    );
  }, [preview, previewSearch]);

  const handleConfirmThirdPartyImport = async () => {
    if (!activeClientMeta || !preview || selectedDraftIds.size === 0) return;
    setApplyingImport(true);
    setThirdPartyError('');
    setThirdPartySuccess('');
    try {
      const resolved = await invoke<ResolvedImportSession[]>('resolve_third_party_import_apply', {
        source: activeClientMeta.id,
        paths: selectedPaths,
        selectedIds: Array.from(selectedDraftIds),
        existingNames: savedSessions.map((s) => s.name),
      });

      const result = applyThirdPartyImportSessions({
        source: activeClientMeta.id,
        items: resolved,
        duplicateStrategy,
        preserveFolderHierarchy: targetGroupMode === '__preserve__',
        targetGroupId: targetGroupMode === '__preserve__' ? undefined : targetGroupMode,
      });

      setThirdPartySuccess(
        t('import_apply_success', {
          imported: result.imported,
          updated: result.updated,
          renamed: result.renamed,
          skipped: result.skipped,
          groups: result.groupsCreated,
        })
      );
      onImportComplete();
    } catch (err: unknown) {
      setThirdPartyError(getErrorMessage(err));
    } finally {
      setApplyingImport(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md animate-in fade-in duration-150"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-[960px] max-w-[95vw] h-[660px] max-h-[90vh] bg-[#0c1220] border border-slate-800/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="h-14 px-6 border-b border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-indigo-500/20 to-sky-500/20 border border-indigo-500/40 flex items-center justify-center text-indigo-400">
              <Download className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">{t('import_modal_title')}</h2>
              <p className="text-[11px] text-slate-400">{t('import_modal_desc')}</p>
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
          {/* Left Navigation Sidebar */}
          <div className="w-60 border-r border-slate-800/80 bg-[#080d18]/70 p-3 overflow-y-auto flex-shrink-0 space-y-4 custom-scrollbar select-none">
            {/* OpenSSH Config */}
            <div className="space-y-1">
              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {t('import_section_openssh')}
              </div>
              <button
                type="button"
                onClick={() => handleSelectTab('ssh_config')}
                title={t('import_ssh_config_nav')}
                className={`w-full px-2.5 py-2 rounded-xl text-left text-xs flex items-center justify-between gap-2 transition-all cursor-pointer border ${
                  activeTab === 'ssh_config'
                    ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200 font-medium shadow-sm'
                    : 'border-transparent text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <FileCode2 className="w-4 h-4 text-sky-400 shrink-0" />
                  <span className="truncate font-mono">{t('import_ssh_config_nav')}</span>
                </div>
                {sshSettings.enabled && (
                  <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" title={t('import_ssh_live_sync_title')} />
                )}
              </button>
            </div>

            {/* Third-Party Clients */}
            <div className="space-y-1">
              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {t('import_section_clients')}
              </div>
              {THIRD_PARTY_SOURCES.map((src) => {
                const isActive = activeTab === src.id;
                return (
                  <button
                    key={src.id}
                    type="button"
                    onClick={() => handleSelectTab(src.id)}
                    title={`${src.label} (${src.extLabel})`}
                    className={`w-full px-2.5 py-2 rounded-xl text-left transition-all cursor-pointer border flex items-start gap-2.5 ${
                      isActive
                        ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200 shadow-sm'
                        : 'border-transparent text-slate-300 hover:bg-slate-800/50 hover:text-slate-100'
                    }`}
                  >
                    <Terminal
                      className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                        isActive ? 'text-sky-400' : 'text-indigo-400/80'
                      }`}
                    />
                    <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                      <span className="text-xs font-medium leading-tight truncate">
                        {src.label}
                      </span>
                      <span className="text-[10px] font-mono text-slate-500 leading-tight truncate">
                        {src.extLabel}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Content Detail Panel */}
          <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#0c1220]">
            {activeTab === 'ssh_config' ? (
              <div className="flex-1 flex flex-col min-h-0 p-5 space-y-4 overflow-y-auto custom-scrollbar">
                {/* Title & description */}
                <div>
                  <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                    <FileCode2 className="w-4 h-4 text-sky-400" />
                    <span>{t('import_ssh_config_title')}</span>
                  </h3>
                  <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                    {t('import_ssh_config_desc')}
                  </p>
                </div>

                {/* Config Path + Reload */}
                <div className="p-3.5 rounded-xl bg-[#080d18] border border-slate-800/80 space-y-3">
                  <div className="flex items-center gap-2">
                    <div className="flex-1">
                      <label className="text-[11px] font-medium text-slate-400 block mb-1">
                        {t('import_ssh_config_path_label')}
                      </label>
                      <input
                        type="text"
                        value={sshSettings.customPath}
                        onChange={(e) => {
                          const next = { ...sshSettings, customPath: e.target.value };
                          setSshSettings(next);
                          saveSshConfigSyncSettings(next);
                        }}
                        placeholder={defaultSshPath}
                        className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                    <div className="pt-5 flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={handleBrowseSshConfig}
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-sky-400" />
                        <span>{t('import_ssh_config_browse')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => loadSshConfig()}
                        disabled={sshLoading}
                        className="px-3 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-200 text-xs flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${sshLoading ? 'animate-spin' : ''}`} />
                        <span>{t('import_ssh_config_reload')}</span>
                      </button>
                    </div>
                  </div>

                  {/* Live Sync Controls */}
                  <div className="pt-2.5 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
                    <label className="flex items-start gap-2.5 cursor-pointer flex-1 min-w-[260px]">
                      <input
                        type="checkbox"
                        checked={sshSettings.enabled}
                        onChange={(e) => handleToggleSshWatch(e.target.checked)}
                        className="mt-0.5 rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-0"
                      />
                      <div>
                        <div className="text-xs font-medium text-slate-200 flex items-center gap-2">
                          <span>{t('import_ssh_live_sync_title')}</span>
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded font-mono flex items-center gap-1 ${
                              sshSettings.enabled
                                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                : 'bg-slate-800 text-slate-400 border border-slate-700'
                            }`}
                          >
                            <Radio className="w-2.5 h-2.5" />
                            {sshSettings.enabled
                              ? t('import_ssh_watch_active', {
                                  count:
                                    sshWatchStatus?.watchingFiles ||
                                    sshResult?.includedFiles.length ||
                                    1,
                                })
                              : t('import_ssh_watch_inactive')}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          {t('import_ssh_live_sync_desc')}
                        </p>
                      </div>
                    </label>

                    <div className="flex items-center gap-3">
                      <label className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={sshSettings.autoImportNew}
                          onChange={(e) =>
                            handleToggleSshWatch(sshSettings.enabled, e.target.checked)
                          }
                          className="rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-0"
                        />
                        <span>{t('import_ssh_auto_import_new')}</span>
                      </label>
                    </div>
                  </div>

                  {/* Target Group */}
                  <div className="flex items-center justify-between gap-3 pt-2 border-t border-slate-800/60">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-slate-400">{t('import_ssh_target_group')}:</span>
                      <select
                        value={sshSettings.targetGroupId}
                        onChange={(e) => {
                          const next = { ...sshSettings, targetGroupId: e.target.value };
                          setSshSettings(next);
                          saveSshConfigSyncSettings(next);
                        }}
                        className="bg-[#060a14] border border-slate-700/80 rounded-lg px-2.5 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                      >
                        <option value={SSH_CONFIG_DEFAULT_GROUP_ID}>
                          SSH Config (~/.ssh/config)
                        </option>
                        {groups.map((g) => (
                          <option key={g.id} value={g.id}>
                            {getGroupFullPath(g.id, groups)}
                          </option>
                        ))}
                      </select>
                    </div>
                    {sshResult && sshResult.exists && (
                      <span className="text-[11px] text-slate-400 font-mono">
                        {t('import_ssh_config_included_files')}: {sshResult.includedFiles.length}
                      </span>
                    )}
                  </div>
                </div>

                {sshError && (
                  <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{sshError}</span>
                  </div>
                )}

                {sshMessage && (
                  <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{sshMessage}</span>
                  </div>
                )}

                {/* Parsed SSH Config Hosts Preview Table */}
                {sshResult && !sshResult.exists ? (
                  <div className="flex-1 flex flex-col items-center justify-center p-8 rounded-xl border border-dashed border-slate-800 bg-[#080d18]/50 text-center space-y-2">
                    <AlertTriangle className="w-7 h-7 text-amber-400" />
                    <div className="text-xs font-medium text-slate-200">
                      {t('import_ssh_config_not_found')}
                    </div>
                    <div className="text-[11px] font-mono text-slate-500">{sshResult.configPath}</div>
                  </div>
                ) : (
                  <div className="flex-1 flex flex-col min-h-[220px] rounded-xl border border-slate-800/80 bg-[#080d18] overflow-hidden">
                    <div className="px-3 py-2 border-b border-slate-800/80 flex items-center justify-between gap-2 bg-[#090f1d]">
                      <div className="relative flex-1 max-w-xs">
                        <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={sshSearch}
                          onChange={(e) => setSshSearch(e.target.value)}
                          placeholder={t('import_third_party_search_placeholder')}
                          className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg pl-8 pr-2.5 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                      <div className="flex items-center gap-2 text-[11px]">
                        <button
                          type="button"
                          onClick={() =>
                            setSshSelectedAliases(
                              new Set((sshResult?.hosts || []).map((h) => h.alias))
                            )
                          }
                          className="text-indigo-400 hover:text-indigo-300 cursor-pointer"
                        >
                          {t('import_third_party_select_all')}
                        </button>
                        <span className="text-slate-700">|</span>
                        <button
                          type="button"
                          onClick={() => setSshSelectedAliases(new Set())}
                          className="text-slate-400 hover:text-slate-200 cursor-pointer"
                        >
                          {t('import_third_party_deselect_all')}
                        </button>
                      </div>
                    </div>

                    <div className="flex-1 overflow-y-auto custom-scrollbar">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead className="sticky top-0 bg-[#090f1d] text-[10px] uppercase text-slate-400 border-b border-slate-800">
                          <tr>
                            <th className="py-2 px-3 w-8"></th>
                            <th className="py-2 px-2">{t('import_col_name')}</th>
                            <th className="py-2 px-2">{t('import_col_host')}</th>
                            <th className="py-2 px-2">{t('import_col_user')}</th>
                            <th className="py-2 px-2">{t('import_col_status')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/60">
                          {filteredSshHosts.map((host) => {
                            const status = getSshHostStatus(host);
                            const checked = sshSelectedAliases.has(host.alias);
                            return (
                              <tr
                                key={host.alias}
                                onClick={() => {
                                  const next = new Set(sshSelectedAliases);
                                  if (next.has(host.alias)) next.delete(host.alias);
                                  else next.add(host.alias);
                                  setSshSelectedAliases(next);
                                }}
                                className="hover:bg-slate-800/40 cursor-pointer transition-colors"
                              >
                                <td className="py-2 px-3">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => {}}
                                    className="rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-0"
                                  />
                                </td>
                                <td className="py-2 px-2 font-medium text-slate-200">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span>{host.alias}</span>
                                    {host.matchedByMatchBlock && (
                                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-purple-500/15 border border-purple-500/30 text-purple-300 font-mono">
                                        {t('import_ssh_badge_match')}
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td className="py-2 px-2 font-mono text-slate-300">
                                  <div>
                                    {host.hostname}:{host.port}
                                  </div>
                                  {host.proxyChain.length > 0 && (
                                    <div className="text-[10px] text-sky-400 flex items-center gap-1 mt-0.5">
                                      <GitFork className="w-3 h-3 shrink-0" />
                                      <span className="truncate max-w-[230px]" title={host.jumpHost || ''}>
                                        {host.proxyChain.map((hop) => hop.alias).join(' → ')}
                                      </span>
                                    </div>
                                  )}
                                  {host.remoteCommand && (
                                    <div
                                      className="text-[10px] text-amber-300/90 truncate max-w-[230px] mt-0.5"
                                      title={host.remoteCommand}
                                    >
                                      $ {host.remoteCommand}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2 px-2 text-slate-300 font-mono">
                                  <div>{host.user || '-'}</div>
                                  {host.identityFile && (
                                    <div
                                      className="text-[10px] text-slate-500 truncate max-w-[140px] flex items-center gap-1"
                                      title={host.identityFile}
                                    >
                                      <KeyRound className="w-2.5 h-2.5 shrink-0" />
                                      <span>{host.identityFile.split('/').pop()}</span>
                                    </div>
                                  )}
                                </td>
                                <td className="py-2 px-2">
                                  {status === 'synced' ? (
                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                                      {t('import_ssh_status_synced')}
                                    </span>
                                  ) : status === 'manual' ? (
                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300">
                                      {t('import_ssh_status_manual')}
                                    </span>
                                  ) : (
                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/30 text-indigo-300">
                                      {t('import_ssh_status_new')}
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* SSH Config Footer Actions */}
                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => handleSyncSshHosts(true)}
                    disabled={!sshResult || sshSelectedAliases.size === 0}
                    className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium disabled:opacity-40 cursor-pointer transition-colors flex items-center gap-1.5"
                  >
                    <Check className="w-3.5 h-3.5 text-indigo-400" />
                    <span>
                      {t('import_ssh_import_selected')} ({sshSelectedAliases.size})
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSyncSshHosts(false)}
                    disabled={!sshResult || sshResult.hosts.length === 0}
                    className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium disabled:opacity-40 cursor-pointer transition-all shadow-sm flex items-center gap-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{t('import_ssh_sync_now')}</span>
                  </button>
                </div>
              </div>
            ) : activeClientMeta ? (
              /* ==================== Third-Party Client Import Panel ==================== */
              <div className="flex-1 flex flex-col min-h-0 p-5 space-y-3.5 overflow-y-auto custom-scrollbar">
                {/* Source Title & Hint */}
                <div>
                  <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                    <Server className="w-4 h-4 text-indigo-400" />
                    <span>{activeClientMeta.label}</span>
                    <span className="text-[10px] px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-400 font-mono">
                      {activeClientMeta.extLabel}
                    </span>
                  </h3>
                  <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                    {t(activeClientMeta.hintKey)}
                  </p>
                </div>

                {/* File / Folder Picker Controls */}
                <div className="p-3.5 rounded-xl bg-[#080d18] border border-slate-800/80 space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {activeClientMeta.supportsFiles && (
                      <button
                        type="button"
                        onClick={() =>
                          handlePickThirdParty(activeClientMeta.multiFile ? 'files' : 'file')
                        }
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <FileUp className="w-3.5 h-3.5" />
                        <span>{t('import_third_party_select_files')}</span>
                      </button>
                    )}
                    {activeClientMeta.supportsFolder && (
                      <button
                        type="button"
                        onClick={() => handlePickThirdParty('folder')}
                        className="px-3 py-1.5 rounded-lg bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/40 text-sky-200 text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-sky-400" />
                        <span>{t('import_third_party_select_folder')}</span>
                      </button>
                    )}

                    <div className="flex-1 flex items-center gap-1.5 min-w-[220px]">
                      <input
                        type="text"
                        value={manualPathInput}
                        onChange={(e) => setManualPathInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddManualPath();
                          }
                        }}
                        placeholder={t('import_third_party_add_path_placeholder')}
                        className="flex-1 bg-[#060a14] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                      />
                      <button
                        type="button"
                        onClick={handleAddManualPath}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>{t('import_third_party_add_path_btn')}</span>
                      </button>
                    </div>
                  </div>

                  {/* Selected Paths List */}
                  {selectedPaths.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {selectedPaths.map((p) => (
                        <span
                          key={p}
                          className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700/80 text-[11px] font-mono text-slate-300 max-w-full"
                        >
                          <span className="truncate max-w-[360px]" title={p}>
                            {p}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleRemovePath(p)}
                            className="text-slate-500 hover:text-rose-400 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                      <button
                        type="button"
                        onClick={() => {
                          const pending = manualPathInput.trim().replace(/^["']|["']$/g, '');
                          const nextPaths = pending
                            ? Array.from(new Set([...selectedPaths, pending]))
                            : selectedPaths;
                          if (pending) {
                            setSelectedPaths(nextPaths);
                            setManualPathInput('');
                          }
                          runPreviewScan(activeClientMeta.id, nextPaths);
                        }}
                        disabled={previewLoading}
                        className="px-2.5 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-500/40 text-indigo-200 text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                      >
                        {previewLoading ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <RefreshCw className="w-3 h-3" />
                        )}
                        <span>{t('import_third_party_scan_btn')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedPaths([]);
                          setPreview(null);
                          setSelectedDraftIds(new Set());
                        }}
                        className="text-[11px] text-slate-400 hover:text-slate-200 px-1.5 cursor-pointer"
                      >
                        {t('import_third_party_clear_paths')}
                      </button>
                    </div>
                  )}
                </div>

                {thirdPartyError && (
                  <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{thirdPartyError}</span>
                  </div>
                )}

                {thirdPartySuccess && (
                  <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{thirdPartySuccess}</span>
                  </div>
                )}

                {/* Preview Summary + Interactive Table */}
                {!preview ? (
                  <div className="flex-1 flex flex-col items-center justify-center p-8 rounded-xl border border-dashed border-slate-800 bg-[#080d18]/40 text-center space-y-2">
                    <Layers className="w-8 h-8 text-slate-600" />
                    <p className="text-xs text-slate-400 max-w-md">
                      {t('import_third_party_no_preview')}
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Stats Bar */}
                    <div className="grid grid-cols-5 gap-2 text-center font-mono">
                      <div className="p-2 rounded-lg bg-[#080d18] border border-slate-800">
                        <div className="text-sm font-bold text-slate-200">{preview.total}</div>
                        <div className="text-[10px] text-slate-500">{t('import_stat_total')}</div>
                      </div>
                      <div className="p-2 rounded-lg bg-[#080d18] border border-slate-800">
                        <div className="text-sm font-bold text-emerald-400">
                          {preview.importable}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {t('import_stat_importable')}
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-[#080d18] border border-slate-800">
                        <div className="text-sm font-bold text-amber-400">{preview.duplicates}</div>
                        <div className="text-[10px] text-slate-500">
                          {t('import_stat_duplicates')}
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-[#080d18] border border-slate-800">
                        <div className="text-sm font-bold text-sky-400">{preview.warnings}</div>
                        <div className="text-[10px] text-slate-500">
                          {t('import_stat_warnings')}
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-[#080d18] border border-slate-800">
                        <div className="text-sm font-bold text-rose-400">
                          {preview.errors.length}
                        </div>
                        <div className="text-[10px] text-slate-500">{t('import_stat_errors')}</div>
                      </div>
                    </div>

                    {/* Parse Errors Box */}
                    {preview.errors.length > 0 && (
                      <div className="p-2.5 rounded-lg bg-rose-950/30 border border-rose-500/30 text-[11px] text-rose-300 space-y-1 max-h-20 overflow-y-auto custom-scrollbar">
                        {preview.errors.map((err, idx) => (
                          <div key={idx} className="font-mono">
                            • {err.message}
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Preview Table */}
                    <div className="flex-1 flex flex-col min-h-[190px] rounded-xl border border-slate-800/80 bg-[#080d18] overflow-hidden">
                      <div className="px-3 py-2 border-b border-slate-800/80 flex items-center justify-between gap-2 bg-[#090f1d]">
                        <div className="relative flex-1 max-w-xs">
                          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                          <input
                            type="text"
                            value={previewSearch}
                            onChange={(e) => setPreviewSearch(e.target.value)}
                            placeholder={t('import_third_party_search_placeholder')}
                            className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg pl-8 pr-2.5 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div className="flex items-center gap-2 text-[11px]">
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedDraftIds(
                                new Set(preview.drafts.filter((d) => d.importable).map((d) => d.id))
                              )
                            }
                            className="text-indigo-400 hover:text-indigo-300 cursor-pointer"
                          >
                            {t('import_third_party_select_all')}
                          </button>
                          <span className="text-slate-700">|</span>
                          <button
                            type="button"
                            onClick={() => setSelectedDraftIds(new Set())}
                            className="text-slate-400 hover:text-slate-200 cursor-pointer"
                          >
                            {t('import_third_party_deselect_all')}
                          </button>
                        </div>
                      </div>

                      <div className="flex-1 overflow-y-auto custom-scrollbar">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead className="sticky top-0 bg-[#090f1d] text-[10px] uppercase text-slate-400 border-b border-slate-800">
                            <tr>
                              <th className="py-2 px-3 w-8"></th>
                              <th className="py-2 px-2">{t('import_col_name')}</th>
                              <th className="py-2 px-2">{t('import_col_host')}</th>
                              <th className="py-2 px-2">{t('import_col_user')}</th>
                              <th className="py-2 px-2">{t('import_col_auth')}</th>
                              <th className="py-2 px-2">{t('import_col_group')}</th>
                              <th className="py-2 px-2">{t('import_col_status')}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/60">
                            {filteredDrafts.map((draft) => {
                              const checked = selectedDraftIds.has(draft.id);
                              return (
                                <tr
                                  key={draft.id}
                                  onClick={() => {
                                    if (!draft.importable) return;
                                    const next = new Set(selectedDraftIds);
                                    if (next.has(draft.id)) next.delete(draft.id);
                                    else next.add(draft.id);
                                    setSelectedDraftIds(next);
                                  }}
                                  className={`transition-colors ${
                                    draft.importable
                                      ? 'hover:bg-slate-800/40 cursor-pointer'
                                      : 'opacity-50 cursor-not-allowed'
                                  }`}
                                >
                                  <td className="py-2 px-3">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      disabled={!draft.importable}
                                      onChange={() => {}}
                                      className="rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-0"
                                    />
                                  </td>
                                  <td className="py-2 px-2 font-medium text-slate-200 max-w-[140px] truncate">
                                    {draft.name}
                                  </td>
                                  <td className="py-2 px-2 font-mono text-slate-300">
                                    {draft.host}:{draft.port}
                                  </td>
                                  <td className="py-2 px-2 font-mono text-slate-300">
                                    {draft.username}
                                  </td>
                                  <td className="py-2 px-2">
                                    <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono">
                                      {draft.authType === 'key' || draft.authType === 'certificate' ? (
                                        <KeyRound className="w-2.5 h-2.5 text-amber-400" />
                                      ) : draft.authType === 'agent' ? (
                                        <Shield className="w-2.5 h-2.5 text-sky-400" />
                                      ) : (
                                        <Lock className="w-2.5 h-2.5 text-indigo-400" />
                                      )}
                                      {draft.authType}
                                    </span>
                                  </td>
                                  <td className="py-2 px-2 text-slate-400 text-[11px] max-w-[120px] truncate">
                                    {draft.group || '-'}
                                  </td>
                                  <td className="py-2 px-2">
                                    <div className="flex items-center gap-1 flex-wrap">
                                      {!draft.importable && (
                                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/30 text-rose-300">
                                          {t('import_badge_invalid')}
                                        </span>
                                      )}
                                      {draft.duplicate && (
                                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300">
                                          {t('import_badge_duplicate')}
                                        </span>
                                      )}
                                      {draft.warnings.length > 0 && (
                                        <span
                                          className="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 cursor-help"
                                          title={draft.warnings.join('\n')}
                                        >
                                          {draft.warnings.length} !
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    {/* Import Options + Confirm Button */}
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <div className="flex flex-wrap items-center gap-3 text-xs">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] text-slate-400">
                            {t('import_dup_strategy_label')}:
                          </span>
                          <select
                            value={duplicateStrategy}
                            onChange={(e) =>
                              setDuplicateStrategy(e.target.value as DuplicateStrategy)
                            }
                            className="bg-[#060a14] border border-slate-700/80 rounded-lg px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          >
                            <option value="skip">{t('import_dup_skip')}</option>
                            <option value="rename">{t('import_dup_rename')}</option>
                            <option value="overwrite">{t('import_dup_overwrite')}</option>
                          </select>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] text-slate-400">
                            {t('import_group_mode_label')}:
                          </span>
                          <select
                            value={targetGroupMode}
                            onChange={(e) => setTargetGroupMode(e.target.value)}
                            className="bg-[#060a14] border border-slate-700/80 rounded-lg px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 max-w-[200px]"
                          >
                            <option value="__preserve__">{t('import_group_preserve')}</option>
                            {groups.map((g) => (
                              <option key={g.id} value={g.id}>
                                {getGroupFullPath(g.id, groups)}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={handleConfirmThirdPartyImport}
                        disabled={applyingImport || selectedDraftIds.size === 0}
                        className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium disabled:opacity-40 cursor-pointer transition-all shadow-sm flex items-center gap-1.5"
                      >
                        {applyingImport ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {t('import_confirm_save_btn', { count: selectedDraftIds.size })}
                        </span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
