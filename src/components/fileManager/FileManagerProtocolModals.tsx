import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Eye,
  EyeOff,
  FileKey2,
  Globe,
  HardDrive,
  Hash,
  KeyRound,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  User,
  X,
} from 'lucide-react';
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
  onSwitchProtocol?: (proto: 'sftp' | 'ftp') => void;
  onClose: () => void;
  onConnect: (nextFtp: FtpConfig) => void;
}

const INPUT_CLASS =
  'w-full h-9 pl-8 pr-3 rounded-lg bg-[#070b14] border border-slate-800 text-slate-100 placeholder:text-slate-600 font-mono text-xs focus:outline-none focus:border-indigo-500/80 focus:ring-1 focus:ring-indigo-500/30 transition-colors';

const ProtocolSwitchTabs: React.FC<{
  active: 'sftp' | 'ftp';
  onSwitch?: (proto: 'sftp' | 'ftp') => void;
}> = ({ active, onSwitch }) => {
  const { t } = useI18n();
  if (!onSwitch) return null;
  return (
    <div className="px-5 pt-3.5">
      <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#070b14] border border-slate-800/90">
        <button
          type="button"
          onClick={() => onSwitch('sftp')}
          className={`flex items-center justify-center gap-1.5 h-8 rounded-lg text-xs font-medium transition-all cursor-pointer ${
            active === 'sftp'
              ? 'bg-indigo-600/25 border border-indigo-500/50 text-indigo-200 shadow-xs'
              : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
          }`}
        >
          <ShieldCheck className="w-3.5 h-3.5 text-indigo-400" />
          <span>SFTP (SSH)</span>
        </button>
        <button
          type="button"
          onClick={() => onSwitch('ftp')}
          className={`flex items-center justify-center gap-1.5 h-8 rounded-lg text-xs font-medium transition-all cursor-pointer ${
            active === 'ftp'
              ? 'bg-sky-500/20 border border-sky-500/50 text-sky-200 shadow-xs'
              : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
          }`}
        >
          <HardDrive className="w-3.5 h-3.5 text-sky-400" />
          <span>{t('protocol_ftp').split(' ')[0]}</span>
        </button>
      </div>
    </div>
  );
};

export const FtpSettingsModal: React.FC<FtpSettingsModalProps> = ({
  ftpConfig,
  ftpPortInput,
  onChangeFtpConfig,
  onChangeFtpPortInput,
  onSwitchProtocol,
  onClose,
  onConnect,
}) => {
  const { t } = useI18n();
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseInt(ftpPortInput, 10);
    const resolvedPort = !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 21;
    const nextFtp = { ...ftpConfig, host: ftpConfig.host.trim(), port: resolvedPort };
    onChangeFtpPortInput(String(resolvedPort));
    onConnect(nextFtp);
  };

  return createPortal(
    <div
      className={`fixed inset-0 ${Z_LAYER.POPOVER} bg-black/70 backdrop-blur-md flex items-center justify-center p-4`}
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[460px] rounded-2xl bg-[#0c1220] border border-slate-800/90 shadow-2xl overflow-hidden flex flex-col animate-scale-up"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-800/80 bg-slate-900/40">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500/20 to-sky-500/20 border border-sky-500/30 flex items-center justify-center flex-shrink-0">
              <HardDrive className="w-4 h-4 text-sky-400" />
            </div>
            <div className="min-w-0">
              <h3 className="font-semibold text-slate-100 text-sm leading-tight">
                {t('ftp_settings')}
              </h3>
              <p className="text-[11px] text-slate-400 mt-0.5 leading-snug">
                {t('ftp_settings_subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('cancel')}
            className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer flex-shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <ProtocolSwitchTabs active="ftp" onSwitch={onSwitchProtocol} />

        {/* Form Body */}
        <div className="px-5 py-4 space-y-3.5 text-xs">
          <div className="grid grid-cols-12 gap-3">
            <div className="col-span-8">
              <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                {t('ftp_host')}
              </label>
              <div className="relative">
                <Globe className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={ftpConfig.host}
                  onChange={(e) => onChangeFtpConfig({ ...ftpConfig, host: e.target.value })}
                  placeholder="192.168.1.100"
                  autoFocus
                  className={INPUT_CLASS}
                />
              </div>
            </div>
            <div className="col-span-4">
              <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                {t('ftp_port')}
              </label>
              <div className="relative">
                <Hash className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  inputMode="numeric"
                  value={ftpPortInput}
                  placeholder="21"
                  onChange={(e) => {
                    const cleaned = e.target.value.replace(/[^\d]/g, '').slice(0, 5);
                    onChangeFtpPortInput(cleaned);
                    const parsed = parseInt(cleaned, 10);
                    if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 65535) {
                      onChangeFtpConfig((prev) => ({ ...prev, port: parsed }));
                    }
                  }}
                  onBlur={() => {
                    const parsed = parseInt(ftpPortInput, 10);
                    const resolved =
                      !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 21;
                    onChangeFtpPortInput(String(resolved));
                    onChangeFtpConfig((prev) => ({ ...prev, port: resolved }));
                  }}
                  className={INPUT_CLASS}
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                {t('ftp_user')}
              </label>
              <div className="relative">
                <User className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={ftpConfig.user || ''}
                  onChange={(e) => onChangeFtpConfig({ ...ftpConfig, user: e.target.value })}
                  placeholder="anonymous"
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                {t('ftp_password')}
              </label>
              <div className="relative">
                <KeyRound className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={ftpConfig.password || ''}
                  onChange={(e) => onChangeFtpConfig({ ...ftpConfig, password: e.target.value })}
                  className={`${INPUT_CLASS} pr-9`}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  title={showPassword ? t('hide_password') : t('show_password')}
                  aria-label={showPassword ? t('hide_password') : t('show_password')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-slate-500 hover:text-slate-200 transition-colors cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
          </div>

          <div className="flex items-start gap-2 rounded-xl bg-amber-500/10 border border-amber-500/25 px-3 py-2 text-[11px] text-amber-200/90 leading-relaxed">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400 flex-shrink-0 mt-0.5" />
            <span>{t('ftp_plaintext_notice')}</span>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3.5 bg-slate-900/60 border-t border-slate-800/80">
          <button
            type="button"
            onClick={onClose}
            className="h-8 px-3.5 rounded-lg border border-slate-700/80 bg-slate-800/60 hover:bg-slate-800 text-slate-300 hover:text-white text-xs font-medium transition-colors cursor-pointer"
          >
            {t('cancel')}
          </button>
          <button
            type="submit"
            disabled={!ftpConfig.host.trim()}
            className="h-8 px-4 rounded-lg bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-medium shadow-md shadow-indigo-600/25 transition-all cursor-pointer"
          >
            {t('connect_ftp')}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
};

export interface SftpSettingsModalProps {
  sftpDraft: SftpDraftConfig;
  canResetToSessionDefaults: boolean;
  onChangeSftpDraft: React.Dispatch<React.SetStateAction<SftpDraftConfig>>;
  onResetToDefaults: () => void;
  onSwitchProtocol?: (proto: 'sftp' | 'ftp') => void;
  onClose: () => void;
  onConnect: (nextSftp: SftpOverrideConfig) => void;
}

export const SftpSettingsModal: React.FC<SftpSettingsModalProps> = ({
  sftpDraft,
  canResetToSessionDefaults,
  onChangeSftpDraft,
  onResetToDefaults,
  onSwitchProtocol,
  onClose,
  onConnect,
}) => {
  const { t } = useI18n();
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseInt(sftpDraft.port, 10);
    const resolvedPort = !Number.isNaN(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 22;
    onConnect({
      host: sftpDraft.host.trim(),
      port: resolvedPort,
      user: sftpDraft.user.trim(),
      password: sftpDraft.password,
      keyPath: sftpDraft.keyPath.trim(),
    });
  };

  return createPortal(
    <div
      className={`fixed inset-0 ${Z_LAYER.POPOVER} bg-black/70 backdrop-blur-md flex items-center justify-center p-4`}
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[460px] rounded-2xl bg-[#0c1220] border border-slate-800/90 shadow-2xl overflow-hidden flex flex-col animate-scale-up"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-800/80 bg-slate-900/40">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500/20 to-sky-500/20 border border-indigo-500/30 flex items-center justify-center flex-shrink-0">
              <Server className="w-4 h-4 text-indigo-400" />
            </div>
            <div className="min-w-0">
              <h3 className="font-semibold text-slate-100 text-sm leading-tight">
                {t('sftp_settings')}
              </h3>
              <p className="text-[11px] text-slate-400 mt-0.5 leading-snug">
                {t('sftp_settings_subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('cancel')}
            className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer flex-shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <ProtocolSwitchTabs active="sftp" onSwitch={onSwitchProtocol} />

        {/* Form Body */}
        <div className="px-5 py-4 space-y-3.5 text-xs">
          <div className="grid grid-cols-12 gap-3">
            <div className="col-span-8">
              <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                {t('sftp_host')}
              </label>
              <div className="relative">
                <Globe className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={sftpDraft.host}
                  onChange={(e) => onChangeSftpDraft((prev) => ({ ...prev, host: e.target.value }))}
                  placeholder="192.168.1.100"
                  autoFocus
                  className={INPUT_CLASS}
                />
              </div>
            </div>
            <div className="col-span-4">
              <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                {t('sftp_port')}
              </label>
              <div className="relative">
                <Hash className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  inputMode="numeric"
                  value={sftpDraft.port}
                  placeholder="22"
                  onChange={(e) =>
                    onChangeSftpDraft((prev) => ({
                      ...prev,
                      port: e.target.value.replace(/[^\d]/g, '').slice(0, 5),
                    }))
                  }
                  className={INPUT_CLASS}
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                {t('ftp_user')}
              </label>
              <div className="relative">
                <User className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={sftpDraft.user}
                  onChange={(e) => onChangeSftpDraft((prev) => ({ ...prev, user: e.target.value }))}
                  placeholder="root"
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                {t('ftp_password')}
              </label>
              <div className="relative">
                <KeyRound className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={sftpDraft.password}
                  onChange={(e) =>
                    onChangeSftpDraft((prev) => ({ ...prev, password: e.target.value }))
                  }
                  className={`${INPUT_CLASS} pr-9`}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  title={showPassword ? t('hide_password') : t('show_password')}
                  aria-label={showPassword ? t('hide_password') : t('show_password')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-slate-500 hover:text-slate-200 transition-colors cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
              {t('sftp_key_path')}
            </label>
            <div className="relative">
              <FileKey2 className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={sftpDraft.keyPath}
                onChange={(e) =>
                  onChangeSftpDraft((prev) => ({ ...prev, keyPath: e.target.value }))
                }
                placeholder={t('sftp_key_path_placeholder')}
                className={INPUT_CLASS}
              />
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 px-5 py-3.5 bg-slate-900/60 border-t border-slate-800/80">
          <div>
            {canResetToSessionDefaults && (
              <button
                type="button"
                onClick={onResetToDefaults}
                className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-sky-300 text-xs transition-colors cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{t('reset_to_session_defaults')}</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-8 px-3.5 rounded-lg border border-slate-700/80 bg-slate-800/60 hover:bg-slate-800 text-slate-300 hover:text-white text-xs font-medium transition-colors cursor-pointer"
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              disabled={!sftpDraft.host.trim()}
              className="h-8 px-4 rounded-lg bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-medium shadow-md shadow-indigo-600/25 transition-all cursor-pointer"
            >
              {t('connect_sftp')}
            </button>
          </div>
        </div>
      </form>
    </div>,
    document.body
  );
};
