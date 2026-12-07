import React from 'react';
import { createPortal } from 'react-dom';
import { Server, X } from 'lucide-react';
import { useI18n } from '../../utils/i18n';
import { Z_LAYER } from '../../utils/zIndex';
import type { FtpConfig } from '../../types/fileManager';

export interface SftpOverrideConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  keyPath: string;
}

export interface SftpDraftConfig {
  host: string;
  port: string;
  user: string;
  password: string;
  keyPath: string;
}

export interface FtpSettingsModalProps {
  ftpConfig: FtpConfig;
  ftpPortInput: string;
  onChangeFtpConfig: React.Dispatch<React.SetStateAction<FtpConfig>>;
  onChangeFtpPortInput: (val: string) => void;
  onClose: () => void;
  onConnect: (nextFtp: FtpConfig) => void;
}

export const FtpSettingsModal: React.FC<FtpSettingsModalProps> = ({
  ftpConfig,
  ftpPortInput,
  onChangeFtpConfig,
  onChangeFtpPortInput,
  onClose,
  onConnect,
}) => {
  const { t } = useI18n();

  return createPortal(
    <div className={`fixed inset-0 ${Z_LAYER.POPOVER} bg-black/70 backdrop-blur-sm flex items-center justify-center p-4`}>
      <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl p-5 flex flex-col gap-4 animate-scale-up">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2 font-semibold text-slate-100 text-sm">
            <Server className="w-4 h-4 text-indigo-400" />
            <span>{t('ftp_settings')}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">{t('ftp_host')}</label>
            <input
              type="text"
              value={ftpConfig.host}
              onChange={(e) => onChangeFtpConfig({ ...ftpConfig, host: e.target.value })}
              placeholder="192.168.1.100"
              className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">{t('ftp_port')}</label>
            <input
              type="number"
              min={1}
              max={65535}
              value={ftpPortInput}
              placeholder="21"
              onChange={(e) => {
                const cleaned = e.target.value.replace(/[^\d]/g, '');
                onChangeFtpPortInput(cleaned);
                const parsed = parseInt(cleaned, 10);
                if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 65535) {
                  onChangeFtpConfig((prev) => ({ ...prev, port: parsed }));
                }
              }}
              onBlur={() => {
                const parsed = parseInt(ftpPortInput, 10);
                const resolved = !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 21;
                onChangeFtpPortInput(String(resolved));
                onChangeFtpConfig((prev) => ({ ...prev, port: resolved }));
              }}
              className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">{t('ftp_user')}</label>
            <input
              type="text"
              value={ftpConfig.user || ''}
              onChange={(e) => onChangeFtpConfig({ ...ftpConfig, user: e.target.value })}
              placeholder="anonymous"
              className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">{t('ftp_password')}</label>
            <input
              type="password"
              value={ftpConfig.password || ''}
              onChange={(e) => onChangeFtpConfig({ ...ftpConfig, password: e.target.value })}
              className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 text-xs"
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            onClick={() => {
              const parsed = parseInt(ftpPortInput, 10);
              const resolvedPort = !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 21;
              const nextFtp = { ...ftpConfig, port: resolvedPort };
              onChangeFtpPortInput(String(resolvedPort));
              onConnect(nextFtp);
            }}
            className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shadow-md shadow-indigo-600/30 cursor-pointer"
          >
            {t('connect_ftp')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};

export interface SftpSettingsModalProps {
  sftpDraft: SftpDraftConfig;
  canResetToSessionDefaults: boolean;
  onChangeSftpDraft: React.Dispatch<React.SetStateAction<SftpDraftConfig>>;
  onResetToDefaults: () => void;
  onClose: () => void;
  onConnect: (nextSftp: SftpOverrideConfig) => void;
}

export const SftpSettingsModal: React.FC<SftpSettingsModalProps> = ({
  sftpDraft,
  canResetToSessionDefaults,
  onChangeSftpDraft,
  onResetToDefaults,
  onClose,
  onConnect,
}) => {
  const { t } = useI18n();

  return createPortal(
    <div className={`fixed inset-0 ${Z_LAYER.POPOVER} bg-black/70 backdrop-blur-md flex items-center justify-center p-4`}>
      <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-800/90 shadow-2xl p-5 flex flex-col gap-4 animate-scale-up">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2 font-semibold text-slate-100 text-sm">
            <Server className="w-4 h-4 text-indigo-400" />
            <span>{t('sftp_settings')}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-3 gap-2.5">
            <div className="col-span-2">
              <label className="block text-slate-400 mb-1">{t('sftp_host')}</label>
              <input
                type="text"
                value={sftpDraft.host}
                onChange={(e) => onChangeSftpDraft((prev) => ({ ...prev, host: e.target.value }))}
                placeholder="192.168.1.100"
                className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">{t('sftp_port')}</label>
              <input
                type="number"
                min={1}
                max={65535}
                value={sftpDraft.port}
                placeholder="22"
                onChange={(e) =>
                  onChangeSftpDraft((prev) => ({
                    ...prev,
                    port: e.target.value.replace(/[^\d]/g, ''),
                  }))
                }
                className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">{t('ftp_user')}</label>
            <input
              type="text"
              value={sftpDraft.user}
              onChange={(e) => onChangeSftpDraft((prev) => ({ ...prev, user: e.target.value }))}
              placeholder="root"
              className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">{t('ftp_password')}</label>
            <input
              type="password"
              value={sftpDraft.password}
              onChange={(e) => onChangeSftpDraft((prev) => ({ ...prev, password: e.target.value }))}
              className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">{t('sftp_key_path')}</label>
            <input
              type="text"
              value={sftpDraft.keyPath}
              onChange={(e) => onChangeSftpDraft((prev) => ({ ...prev, keyPath: e.target.value }))}
              placeholder={t('sftp_key_path_placeholder')}
              className="w-full px-3 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800">
          <div>
            {canResetToSessionDefaults && (
              <button
                type="button"
                onClick={onResetToDefaults}
                className="px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-cyan-300 text-xs cursor-pointer"
              >
                {t('reset_to_session_defaults')}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 text-xs cursor-pointer"
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              onClick={() => {
                const parsed = parseInt(sftpDraft.port, 10);
                const resolvedPort = !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 22;
                onConnect({
                  host: sftpDraft.host.trim(),
                  port: resolvedPort,
                  user: sftpDraft.user.trim(),
                  password: sftpDraft.password,
                  keyPath: sftpDraft.keyPath.trim(),
                });
              }}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shadow-md shadow-indigo-600/30 cursor-pointer"
            >
              {t('connect_sftp')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
