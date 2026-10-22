import React, { useState, useEffect } from 'react';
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
  const [isEditingUrl, setIsEditingUrl] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [downloadStatus, setDownloadStatus] = useState<'idle' | 'downloading' | 'completed'>('idle');

  useEffect(() => {
    if (isOpen) {
      setServerUrlState(getUpdateServerUrl());
      setIsEditingUrl(false);
      setDownloadProgress(null);
      setDownloadStatus('idle');
      handleCheck(false);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleCheck = async (simulate: boolean = false) => {
    setIsChecking(true);
    setDownloadProgress(null);
    setDownloadStatus('idle');
    try {
      const info = await checkForUpdates(serverUrl, simulate);
      setUpdateInfo(info);
    } catch {
      setUpdateInfo({
        hasUpdate: false,
        currentVersion: CURRENT_APP_VERSION,
        latestVersion: CURRENT_APP_VERSION,
        releaseNotes: '升级服务器连接超时或尚未部署。',
      });
    } finally {
      setIsChecking(false);
    }
  };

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
        {/* 标题 */}
        <div className="h-14 px-6 border-b border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <ArrowUpCircle className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">{t('update_title')}</h2>
              <p className="text-[11px] text-slate-400">检查官方发布并进行增量更新</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 内容区 */}
        <div className="p-6 space-y-4 text-xs">
          {/* 版本对比信息卡 */}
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
                    最新
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* 状态展示 */}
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
                    建议更新以获得最新的功能优化与系统安全性。
                  </p>
                </div>
              </div>

              {/* 发布说明 */}
              <div>
                <span className="text-slate-400 text-[11px] font-medium">{t('release_notes')}:</span>
                <div className="mt-1 p-3 rounded-xl bg-[#070b14] border border-slate-800/90 text-slate-300 font-mono text-[11px] whitespace-pre-wrap max-h-36 overflow-y-auto custom-scrollbar">
                  {updateInfo.releaseNotes}
                </div>
              </div>

              {/* 下载进度条 */}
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
                  <span>更新包已准备就绪，正在准备热替换重启应用...</span>
                </div>
              )}
            </div>
          ) : (
            <div className="py-6 flex flex-col items-center justify-center gap-2 text-slate-400">
              <CheckCircle2 className="w-6 h-6 text-emerald-400" />
              <span className="text-xs text-slate-300">{t('is_latest_version')}</span>
            </div>
          )}

          {/* 更新源配置 */}
          <div className="pt-2 border-t border-slate-800/80">
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-slate-400 font-medium">{t('update_server_url')}</span>
              <button
                type="button"
                onClick={() => setIsEditingUrl(!isEditingUrl)}
                className="text-[11px] text-indigo-400 hover:text-indigo-300 transition-colors"
              >
                {isEditingUrl ? '取消配置' : '配置更新源'}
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
                  保存
                </button>
              </div>
            )}
            <p className="text-[10px] text-slate-500 mt-1">{t('update_server_tip')}</p>
          </div>
        </div>

        {/* 底部按钮栏 */}
        <div className="h-14 px-6 border-t border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <button
            type="button"
            onClick={() => handleCheck(true)}
            className="text-[11px] text-slate-500 hover:text-indigo-400 transition-colors"
            title="模拟触发一次新版本升级界面"
          >
            模拟测试新版本推送
          </button>

          <div className="flex items-center gap-2">
            <button
              onClick={() => handleCheck(false)}
              disabled={isChecking || downloadStatus === 'downloading'}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors disabled:opacity-50 flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3 h-3 ${isChecking ? 'animate-spin' : ''}`} />
              <span>重新检查</span>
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
