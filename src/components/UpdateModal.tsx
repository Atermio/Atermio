import React, { useState, useEffect, useCallback, useRef } from 'react';
import { X, RefreshCw, CheckCircle2, Download, ArrowUpCircle, Sparkles } from 'lucide-react';
import { useI18n } from '../utils/i18n';
import {
  CURRENT_APP_VERSION,
  getUpdateServerUrl,
  setUpdateServerUrl,
  checkForUpdates,
  UpdateInfo,
} from '../utils/updater';

interface UpdateModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const UpdateModal: React.FC<UpdateModalProps> = ({ isOpen, onClose }) => {
  const { t } = useI18n();
  const [serverUrl, setServerUrlState] = useState('');
  const serverUrlRef = useRef(serverUrl);
  serverUrlRef.current = serverUrl;
  const [isEditingUrl, setIsEditingUrl] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [downloadStatus, setDownloadStatus] = useState<'idle' | 'downloading' | 'completed'>('idle');

  const handleCheck = useCallback(
    async (simulate: boolean = false, urlOverride?: string) => {
      setIsChecking(true);
      setDownloadProgress(null);
      setDownloadStatus('idle');
      const targetUrl = urlOverride ?? serverUrlRef.current;
      try {
        const info = await checkForUpdates(targetUrl, simulate);
        setUpdateInfo(info);
      } catch {
        setUpdateInfo({
          hasUpdate: false,
          currentVersion: CURRENT_APP_VERSION,
          latestVersion: CURRENT_APP_VERSION,
          releaseNotes: t('update_server_timeout'),
        });
      } finally {
        setIsChecking(false);
      }
    },
    [t]
  );

  useEffect(() => {
    if (isOpen) {
      const freshUrl = getUpdateServerUrl();
      setServerUrlState(freshUrl);
      setIsEditingUrl(false);
      setDownloadProgress(null);
      setDownloadStatus('idle');
      handleCheck(false, freshUrl);
    }
  }, [isOpen, handleCheck]);

  if (!isOpen) return null;

  const handleSaveUrl = () => {
    setUpdateServerUrl(serverUrl);
    setIsEditingUrl(false);
    handleCheck(false);
  };

  const handleStartDownload = () => {
    setDownloadStatus('downloading');
    setDownloadProgress(0);
    let progress = 0;
    const timer = setInterval(() => {
      progress += Math.floor(Math.random() * 15) + 10;
      if (progress >= 100) {
        progress = 100;
        clearInterval(timer);
        setDownloadProgress(100);
        setDownloadStatus('completed');
      } else {
        setDownloadProgress(progress);
      }
    }, 200);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="w-[560px] max-w-[92vw] bg-[#0c1220] border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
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
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content Area */}
        <div className="p-6 space-y-4 text-xs">
          {/* Version Comparison Card */}
          <div className="grid grid-cols-2 gap-3">
            <div className="p-3 rounded-xl bg-[#090e1a] border border-slate-800/80">
              <span className="text-slate-500 text-[11px]">{t('current_version')}</span>
              <div className="text-sm font-mono font-bold text-slate-200 mt-1">
                v{CURRENT_APP_VERSION}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#090e1a] border border-slate-800/80">
              <span className="text-slate-500 text-[11px]">{t('latest_version')}</span>
              <div className="text-sm font-mono font-bold text-indigo-400 mt-1 flex items-center gap-2">
                <span>{updateInfo ? `v${updateInfo.latestVersion}` : '---'}</span>
                {updateInfo && !updateInfo.hasUpdate && (
                  <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 font-sans">
                    {t('latest_tag')}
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
          ) : updateInfo?.hasUpdate ? (
            <div className="space-y-3">
              <div className="p-3 rounded-xl bg-indigo-950/20 border border-indigo-500/30 flex items-start gap-2.5">
                <Sparkles className="w-4 h-4 text-indigo-400 flex-shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-slate-200 font-semibold text-xs">
                    {t('new_version_found')} (v{updateInfo.latestVersion})
                  </h4>
                  <p className="text-slate-400 text-[11px] mt-0.5">
                    {t('update_recommendation')}
                  </p>
                </div>
              </div>

              {/* Release Notes */}
              <div>
                <span className="text-slate-400 text-[11px] font-medium">{t('release_notes')}:</span>
                <div className="mt-1 p-3 rounded-xl bg-[#070b14] border border-slate-800/90 text-slate-300 font-mono text-[11px] whitespace-pre-wrap max-h-36 overflow-y-auto custom-scrollbar">
                  {updateInfo.releaseNotes}
                </div>
              </div>

              {/* Download Progress Bar */}
              {downloadStatus === 'downloading' && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>{t('update_in_progress')}</span>
                    <span className="font-mono text-indigo-400">{downloadProgress}%</span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className="h-full bg-indigo-500 transition-all duration-150"
                      style={{ width: `${downloadProgress}%` }}
                    />
                  </div>
                </div>
              )}

              {downloadStatus === 'completed' && (
                <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                  <span>{t('update_ready_restart')}</span>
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
          <div className="pt-2 border-t border-slate-800/80">
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-slate-400 font-medium">{t('update_server_url')}</span>
              <button
                type="button"
                onClick={() => setIsEditingUrl(!isEditingUrl)}
                className="text-[11px] text-indigo-400 hover:text-indigo-300 transition-colors"
              >
                {isEditingUrl ? t('cancel_config') : t('config_update_source')}
              </button>
            </div>
            {isEditingUrl && (
              <div className="mt-2 flex items-center gap-2">
                <input
                  type="text"
                  value={serverUrl}
                  onChange={(e) => setServerUrlState(e.target.value)}
                  placeholder="https://your-server.com/releases/latest"
                  className="flex-1 bg-[#060a14] border border-slate-700/80 rounded-lg px-2.5 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  onClick={handleSaveUrl}
                  className="px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-xs hover:bg-indigo-500 transition-colors"
                >
                  {t('save')}
                </button>
              </div>
            )}
            <p className="text-[10px] text-slate-500 mt-1">{t('update_server_tip')}</p>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="h-14 px-6 border-t border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <button
            type="button"
            onClick={() => handleCheck(true)}
            className="text-[11px] text-slate-500 hover:text-indigo-400 transition-colors"
            title="Simulate update test"
          >
            {t('simulate_update_btn')}
          </button>

          <div className="flex items-center gap-2">
            <button
              onClick={() => handleCheck(false)}
              disabled={isChecking || downloadStatus === 'downloading'}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors disabled:opacity-50 flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3 h-3 ${isChecking ? 'animate-spin' : ''}`} />
              <span>{t('recheck')}</span>
            </button>

            {updateInfo?.hasUpdate && downloadStatus === 'idle' ? (
              <button
                onClick={handleStartDownload}
                className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-sm"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{t('download_and_install')}</span>
              </button>
            ) : (
              <button
                onClick={onClose}
                className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors"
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
