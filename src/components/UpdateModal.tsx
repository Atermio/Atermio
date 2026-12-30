import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  X,
  Minus,
  RefreshCw,
  CheckCircle2,
  Download,
  ArrowUpCircle,
  Sparkles,
  AlertTriangle,
  ExternalLink,
  FolderOpen,
  Play,
  RotateCcw,
} from 'lucide-react';
import { useI18n } from '../utils/i18n';
import { useTauriEvent } from '../hooks/useTauriEvent';
import { getErrorMessage } from '../utils/errorHandling';
import { MarkdownRenderer } from './MarkdownRenderer';
import {
  CURRENT_APP_VERSION,
  DEFAULT_UPDATE_SERVER_URL,
  GITEE_UPDATE_URL_TEMPLATE,
  CUSTOM_JSON_UPDATE_URL_TEMPLATE,
  getCurrentAppVersion,
  getUpdateServerUrl,
  setUpdateServerUrl,
  checkForUpdates,
  getUpdateDownloadState,
  downloadUpdatePackage,
  launchDownloadedInstaller,
  revealDownloadedInstallerFolder,
  openReleasePageInBrowser,
  UpdateInfo,
  UpdateDownloadProgressPayload,
  UpdateDownloadSnapshot,
} from '../utils/updater';

interface UpdateModalProps {
  isOpen: boolean;
  onClose: () => void;
  onMinimize?: () => void;
  initialUpdateInfo?: UpdateInfo | null;
  onUpdateResult?: (info: UpdateInfo) => void;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const UpdateModal: React.FC<UpdateModalProps> = ({
  isOpen,
  onClose,
  onMinimize,
  initialUpdateInfo = null,
  onUpdateResult,
}) => {
  const { t } = useI18n();
  const [appVersion, setAppVersion] = useState(CURRENT_APP_VERSION);
  const [serverUrl, setServerUrlState] = useState('');
  const serverUrlRef = useRef(serverUrl);
  serverUrlRef.current = serverUrl;
  const [isEditingUrl, setIsEditingUrl] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<number>(0);
  const [downloadBytes, setDownloadBytes] = useState<{ downloaded: number; total?: number | null }>({
    downloaded: 0,
    total: null,
  });
  const [downloadStatus, setDownloadStatus] = useState<'idle' | 'downloading' | 'completed' | 'error'>(
    'idle'
  );
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadedFilePath, setDownloadedFilePath] = useState<string | null>(null);
  const [isLaunchingInstaller, setIsLaunchingInstaller] = useState(false);

  const applyDownloadSnapshot = useCallback(
    (snap: UpdateDownloadSnapshot, targetUrl?: string) => {
      if (snap.status === 'idle') return false;
      // Only hydrate when URL matches current release asset (or current release URL not loaded yet)
      if (targetUrl && snap.url && snap.url !== targetUrl) {
        return false;
      }
      if (snap.status === 'downloading') {
        setDownloadStatus('downloading');
        setDownloadProgress(Math.max(0, Math.min(100, snap.percent || 0)));
        setDownloadBytes({
          downloaded: snap.downloaded || 0,
          total: snap.total ?? null,
        });
        setDownloadError(null);
        setDownloadedFilePath(null);
        return true;
      }
      if (snap.status === 'completed' && snap.filePath) {
        setDownloadStatus('completed');
        setDownloadProgress(100);
        setDownloadBytes({
          downloaded: snap.downloaded || 0,
          total: snap.total ?? snap.downloaded ?? null,
        });
        setDownloadError(null);
        setDownloadedFilePath(snap.filePath);
        return true;
      }
      if (snap.status === 'error' && snap.error) {
        setDownloadStatus('error');
        setDownloadError(snap.error);
        return true;
      }
      return false;
    },
    []
  );

  useTauriEvent<UpdateDownloadProgressPayload>(
    'update-download-progress',
    (payload) => {
      if (!payload) return;
      if (updateInfo?.downloadUrl && payload.url && payload.url !== updateInfo.downloadUrl) {
        return;
      }
      setDownloadBytes({
        downloaded: payload.downloaded || 0,
        total: payload.total ?? null,
      });
      if (typeof payload.percent === 'number') {
        const clamped = Math.max(0, Math.min(100, payload.percent));
        setDownloadProgress(clamped);
        if (clamped >= 100) {
          void getUpdateDownloadState().then((snap) => {
            applyDownloadSnapshot(snap, updateInfo?.downloadUrl);
          });
        } else {
          setDownloadStatus('downloading');
        }
      }
    },
    { enabled: isOpen, scope: 'UpdateModal' }
  );

  const handleCheck = useCallback(
    async (urlOverride?: string) => {
      setIsChecking(true);
      const targetUrl = urlOverride ?? serverUrlRef.current;
      try {
        const [info, snap] = await Promise.all([
          checkForUpdates(targetUrl, false),
          getUpdateDownloadState(),
        ]);
        setAppVersion(info.currentVersion);
        setUpdateInfo(info);
        if (applyDownloadSnapshot(snap, info.downloadUrl)) {
          // Preserved active/completed download for this release asset
        } else {
          setDownloadProgress(0);
          setDownloadBytes({ downloaded: 0, total: null });
          setDownloadStatus('idle');
          setDownloadError(null);
          setDownloadedFilePath(null);
        }
        onUpdateResult?.(info);
      } catch (err) {
        const ver = await getCurrentAppVersion();
        setAppVersion(ver);
        setUpdateInfo({
          hasUpdate: false,
          currentVersion: ver,
          latestVersion: ver,
          releaseNotes: '',
          error: getErrorMessage(err) || t('update_server_timeout'),
        });
      } finally {
        setIsChecking(false);
      }
    },
    [applyDownloadSnapshot, onUpdateResult, t]
  );

  const initialUpdateInfoRef = useRef<UpdateInfo | null>(initialUpdateInfo);
  initialUpdateInfoRef.current = initialUpdateInfo;

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    let cancelled = false;
    const freshUrl = getUpdateServerUrl();
    setServerUrlState(freshUrl);
    setIsEditingUrl(false);

    const cached = initialUpdateInfoRef.current;
    if (cached && cached.hasUpdate && !cached.isSimulated) {
      setAppVersion(cached.currentVersion);
      setUpdateInfo(cached);
      setIsChecking(false);
      void getUpdateDownloadState().then((snap) => {
        if (cancelled) return;
        if (!applyDownloadSnapshot(snap, cached.downloadUrl)) {
          setDownloadProgress(0);
          setDownloadBytes({ downloaded: 0, total: null });
          setDownloadStatus('idle');
          setDownloadError(null);
          setDownloadedFilePath(null);
        }
      });
      return () => {
        cancelled = true;
      };
    }

    void getCurrentAppVersion().then((v) => {
      if (!cancelled) setAppVersion(v);
    });
    void handleCheck(freshUrl);
    return () => {
      cancelled = true;
    };
  }, [isOpen, handleCheck, applyDownloadSnapshot]);

  if (!isOpen) return null;

  const handleSaveUrl = () => {
    const trimmed = serverUrl.trim() || DEFAULT_UPDATE_SERVER_URL;
    setServerUrlState(trimmed);
    setUpdateServerUrl(trimmed);
    setIsEditingUrl(false);
    void handleCheck(trimmed);
  };

  const handleStartDownload = async () => {
    if (!updateInfo || downloadStatus === 'downloading') return;
    setDownloadError(null);
    setDownloadedFilePath(null);

    if (!updateInfo.downloadUrl) {
      if (updateInfo.releasePageUrl) {
        await openReleasePageInBrowser(updateInfo.releasePageUrl);
      }
      return;
    }

    setDownloadStatus('downloading');
    setDownloadProgress(0);
    setDownloadBytes({ downloaded: 0, total: null });
    try {
      const savedPath = await downloadUpdatePackage(updateInfo.downloadUrl, updateInfo.assetName);
      setDownloadedFilePath(savedPath);
      setDownloadProgress(100);
      setDownloadStatus('completed');
    } catch (err) {
      setDownloadError(getErrorMessage(err));
      setDownloadStatus('error');
    }
  };

  const handleLaunchInstaller = async () => {
    if (!downloadedFilePath || isLaunchingInstaller) return;
    setIsLaunchingInstaller(true);
    setDownloadError(null);
    try {
      await launchDownloadedInstaller(downloadedFilePath);
    } catch (err) {
      setDownloadError(getErrorMessage(err));
      setIsLaunchingInstaller(false);
    }
  };

  const handleRevealInstallerFolder = async () => {
    if (!downloadedFilePath) return;
    try {
      await revealDownloadedInstallerFolder(downloadedFilePath);
    } catch (err) {
      setDownloadError(getErrorMessage(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="w-[580px] max-w-[92vw] max-h-[88vh] bg-[#0c1220] border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Title Header */}
        <div className="h-14 px-6 border-b border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <ArrowUpCircle className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">{t('update_title')}</h2>
              <p className="text-[11px] text-slate-400">{t('update_subtitle')}</p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            {onMinimize && (
              <button
                type="button"
                onClick={onMinimize}
                title={t('update_minimize_btn')}
                aria-label={t('update_minimize_btn')}
                data-testid="update-modal-minimize"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors cursor-pointer"
              >
                <Minus className="w-4 h-4" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              title={t('close')}
              aria-label={t('close')}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Area */}
        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-6 space-y-4 text-xs">
          {/* Version Comparison Card */}
          <div className="grid grid-cols-2 gap-3">
            <div className="p-3 rounded-xl bg-[#090e1a] border border-slate-800/80">
              <span className="text-slate-500 text-[11px]">{t('current_version')}</span>
              <div className="text-sm font-mono font-bold text-slate-200 mt-1">
                v{appVersion}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#090e1a] border border-slate-800/80">
              <span className="text-slate-500 text-[11px]">{t('latest_version')}</span>
              <div className="text-sm font-mono font-bold text-indigo-400 mt-1 flex items-center gap-2 flex-wrap">
                <span>
                  {updateInfo && !updateInfo.error ? `v${updateInfo.latestVersion}` : '---'}
                </span>
                {updateInfo && !updateInfo.error && !updateInfo.hasUpdate && (
                  <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 font-sans">
                    {t('latest_tag')}
                  </span>
                )}
                {updateInfo?.isSimulated && (
                  <span className="text-[10px] px-1.5 py-0.2 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 font-sans">
                    {t('update_simulated_badge')}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Status Display */}
          {isChecking ? (
            <div className="py-8 flex flex-col items-center justify-center gap-2 text-slate-400">
              <RefreshCw className="w-5 h-5 animate-spin text-indigo-400" />
              <span>{t('checking_update')}</span>
            </div>
          ) : updateInfo?.error ? (
            <div className="p-3.5 rounded-xl bg-amber-950/20 border border-amber-500/35 flex items-start gap-2.5 text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
              <div className="space-y-1 min-w-0">
                <div className="font-semibold text-xs">{t('update_error_title')}</div>
                <p className="text-[11px] text-amber-200/85 font-mono break-all">
                  {updateInfo.error}
                </p>
              </div>
            </div>
          ) : updateInfo?.hasUpdate ? (
            <div className="space-y-3">
              <div className="p-3 rounded-xl bg-indigo-950/20 border border-indigo-500/30 flex items-start justify-between gap-2.5">
                <div className="flex items-start gap-2.5 min-w-0">
                  <Sparkles className="w-4 h-4 text-indigo-400 flex-shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <h4 className="text-slate-200 font-semibold text-xs">
                      {t('new_version_found')} (v{updateInfo.latestVersion})
                    </h4>
                    <p className="text-slate-400 text-[11px] mt-0.5">
                      {updateInfo.assetName
                        ? `${t('update_recommendation')} · ${updateInfo.assetName}`
                        : t('update_recommendation')}
                    </p>
                  </div>
                </div>
                {updateInfo.releasePageUrl && !updateInfo.isSimulated && (
                  <button
                    type="button"
                    onClick={() => void openReleasePageInBrowser(updateInfo.releasePageUrl!)}
                    className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-900/90 border border-slate-700/80 text-[11px] text-sky-300 hover:border-sky-500/50 transition-colors cursor-pointer"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>{t('update_open_release_page')}</span>
                  </button>
                )}
              </div>

              {/* Release Notes (rendered as GitHub-Flavored Markdown) */}
              {updateInfo.releaseNotes && (
                <div>
                  <span className="text-slate-400 text-[11px] font-medium">
                    {t('release_notes')}:
                  </span>
                  <div
                    data-testid="update-release-notes-md"
                    className="mt-1 p-3.5 rounded-xl bg-[#070b14] border border-slate-800/90 text-slate-300 text-xs max-h-56 overflow-y-auto custom-scrollbar"
                  >
                    <MarkdownRenderer content={updateInfo.releaseNotes} />
                  </div>
                </div>
              )}

              {!updateInfo.downloadUrl && !updateInfo.isSimulated && (
                <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-700/80 text-slate-300 text-[11px]">
                  {t('update_no_direct_asset_hint')}
                </div>
              )}

              {/* Download Progress Bar */}
              {downloadStatus === 'downloading' && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>{t('update_in_progress')}</span>
                    <span className="font-mono text-indigo-400">
                      {downloadBytes.total
                        ? `${formatByteSize(downloadBytes.downloaded)} / ${formatByteSize(downloadBytes.total)} (${downloadProgress}%)`
                        : downloadBytes.downloaded > 0
                        ? formatByteSize(downloadBytes.downloaded)
                        : `${downloadProgress}%`}
                    </span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className="h-full bg-indigo-500 transition-all duration-150"
                      style={{ width: `${Math.max(downloadProgress, downloadBytes.downloaded > 0 ? 8 : 0)}%` }}
                    />
                  </div>
                </div>
              )}

              {downloadStatus === 'error' && downloadError && (
                <div className="p-2.5 rounded-lg bg-rose-950/30 border border-rose-500/35 text-rose-200 text-[11px] flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="font-semibold">{t('update_download_error_title')}</div>
                    <div className="font-mono break-all opacity-90 mt-0.5">{downloadError}</div>
                  </div>
                </div>
              )}

              {downloadStatus === 'completed' && (
                <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs space-y-1.5">
                  <div className="flex items-center gap-2 font-medium">
                    <CheckCircle2 className="w-4 h-4 flex-shrink-0 text-emerald-400" />
                    <span>
                      {updateInfo.isSimulated
                        ? t('update_simulated_done_hint')
                        : t('update_ready_restart')}
                    </span>
                  </div>
                  {downloadedFilePath && (
                    <div className="text-[11px] font-mono text-emerald-200/80 break-all pl-6">
                      {t('update_downloaded_to')}: {downloadedFilePath}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="py-6 flex flex-col items-center justify-center gap-2 text-slate-400">
              <CheckCircle2 className="w-6 h-6 text-emerald-400" />
              <span className="text-xs text-slate-300">{t('is_latest_version')}</span>
            </div>
          )}

          {/* Update Source Config */}
          <div className="pt-2 border-t border-slate-800/80 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-slate-400 font-medium">{t('update_server_url')}</span>
              <button
                type="button"
                onClick={() => setIsEditingUrl(!isEditingUrl)}
                className="text-[11px] text-indigo-400 hover:text-indigo-300 transition-colors cursor-pointer"
              >
                {isEditingUrl ? t('cancel_config') : t('config_update_source')}
              </button>
            </div>
            {!isEditingUrl && (
              <div className="text-[10px] font-mono text-slate-500 truncate" title={serverUrl}>
                {serverUrl}
              </div>
            )}
            {isEditingUrl && (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={serverUrl}
                    onChange={(e) => setServerUrlState(e.target.value)}
                    placeholder="https://api.github.com/repos/owner/repo/releases/latest"
                    className="flex-1 min-w-0 bg-[#060a14] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={handleSaveUrl}
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs hover:bg-indigo-500 transition-colors shrink-0 cursor-pointer"
                  >
                    {t('save')}
                  </button>
                </div>
                <div className="flex items-center flex-wrap gap-1.5 text-[10px]">
                  <span className="text-slate-500">{t('update_source_presets_label')}:</span>
                  <button
                    type="button"
                    onClick={() => setServerUrlState(DEFAULT_UPDATE_SERVER_URL)}
                    className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700/80 text-slate-300 hover:border-indigo-500/50 cursor-pointer"
                  >
                    {t('update_preset_github')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setServerUrlState(GITEE_UPDATE_URL_TEMPLATE)}
                    className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700/80 text-slate-300 hover:border-indigo-500/50 cursor-pointer"
                  >
                    {t('update_preset_gitee')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setServerUrlState(CUSTOM_JSON_UPDATE_URL_TEMPLATE)}
                    className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700/80 text-slate-300 hover:border-indigo-500/50 cursor-pointer"
                  >
                    {t('update_preset_custom_json')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setServerUrlState(DEFAULT_UPDATE_SERVER_URL);
                      setUpdateServerUrl('');
                    }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                    <span>{t('update_reset_default_url')}</span>
                  </button>
                </div>
              </div>
            )}
            <p className="text-[10px] text-slate-500 leading-relaxed">{t('update_source_help')}</p>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="h-14 px-6 border-t border-slate-800/80 flex items-center justify-end bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCheck()}
              disabled={isChecking || downloadStatus === 'downloading' || isLaunchingInstaller}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${isChecking ? 'animate-spin' : ''}`} />
              <span>{t('recheck')}</span>
            </button>

            {downloadStatus === 'completed' && downloadedFilePath ? (
              <>
                <button
                  type="button"
                  onClick={() => void handleRevealInstallerFolder()}
                  title={t('update_reveal_installer_folder')}
                  aria-label={t('update_reveal_installer_folder')}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs transition-colors flex items-center gap-1 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleLaunchInstaller()}
                  disabled={isLaunchingInstaller}
                  data-testid="update-launch-installer-btn"
                  className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-sm cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{t('update_launch_installer')}</span>
                </button>
              </>
            ) : updateInfo?.hasUpdate &&
              (downloadStatus === 'idle' || downloadStatus === 'error') &&
              updateInfo.downloadUrl ? (
              <button
                type="button"
                onClick={() => void handleStartDownload()}
                className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-sm cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{t('download_and_install')}</span>
              </button>
            ) : updateInfo?.hasUpdate && updateInfo.releasePageUrl ? (
              <button
                type="button"
                onClick={() => void openReleasePageInBrowser(updateInfo.releasePageUrl!)}
                className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-sm cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>{t('update_open_release_page')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors cursor-pointer"
              >
                {t('close')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
