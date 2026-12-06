import React from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Cloud,
  Download,
  FileText,
  FolderOpen,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { useI18n } from '../../utils/i18n';
import type { DataStorageInfo } from '../../utils/sessionStorage';
import {
  reloadPreferencesFromDiskMirror,
  syncPreferencesToDiskMirrorNow,
} from '../../utils/preferencesSync';

export interface SettingsBackupStorageTabProps {
  dataStorageInfo: DataStorageInfo | null;
  dataDirInput: string;
  dataStorageBusy: boolean;
  dataStorageNotice: string | null;
  dataStorageError: string | null;
  pendingExistingDirChoice: DataStorageInfo | null;
  prefsMirrorPath: string;
  prefsMirrorNotice: string;
  onChangeDataDirInput: (val: string) => void;
  onPickDataStorageDir: () => void;
  onOpenDataStorageDir: () => void;
  onApplyCustomDataDirTarget: (dir: string | null) => void;
  onLoadExistingFromDataDir: () => void;
  onOverwriteExistingInDataDir: () => void;
  onSetPrefsMirrorPath: (val: string) => void;
  onSetPrefsMirrorNotice: (val: string) => void;
  onPreferencesReloaded: () => void;
  onOpenBackup?: () => void;
  onOpenImport?: () => void;
  onOpenCloudSync?: () => void;
}

export const SettingsBackupStorageTab: React.FC<SettingsBackupStorageTabProps> = ({
  dataStorageInfo,
  dataDirInput,
  dataStorageBusy,
  dataStorageNotice,
  dataStorageError,
  pendingExistingDirChoice,
  prefsMirrorPath,
  prefsMirrorNotice,
  onChangeDataDirInput,
  onPickDataStorageDir,
  onOpenDataStorageDir,
  onApplyCustomDataDirTarget,
  onLoadExistingFromDataDir,
  onOverwriteExistingInDataDir,
  onSetPrefsMirrorPath,
  onSetPrefsMirrorNotice,
  onPreferencesReloaded,
  onOpenBackup,
  onOpenImport,
  onOpenCloudSync,
}) => {
  const { t } = useI18n();

  return (
    <div className="space-y-4 animate-in fade-in-50 duration-150">
      {/* Session persistent storage location (customizable directory for sessions.json + preferences.json) */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
            <FolderOpen className="w-4 h-4 text-emerald-400" />
            <span>{t('data_storage_path_title')}</span>
          </div>
          <span
            className={`text-[10px] px-2 py-0.5 rounded-full border font-medium ${
              dataStorageInfo?.isCustom
                ? 'bg-indigo-950/70 text-indigo-300 border-indigo-500/40'
                : 'bg-emerald-950/70 text-emerald-300 border-emerald-500/40'
            }`}
          >
            {dataStorageInfo?.isCustom
              ? t('data_storage_badge_custom')
              : t('data_storage_badge_default')}
          </span>
        </div>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          {t('data_storage_path_desc')}
        </p>

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={dataDirInput}
            onChange={(e) => onChangeDataDirInput(e.target.value)}
            placeholder={dataStorageInfo?.defaultDir || '%APPDATA%\\com.baiyong.aiterminal'}
            className="flex-1 px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-[11px] font-mono text-emerald-300 focus:outline-none focus:border-emerald-500"
          />
          <button
            type="button"
            disabled={dataStorageBusy}
            onClick={onPickDataStorageDir}
            className="px-3 py-2 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 disabled:opacity-50 text-emerald-300 border border-emerald-500/40 text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            {dataStorageBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <FolderOpen className="w-3.5 h-3.5" />
            )}
            <span>{t('data_storage_change_btn')}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={dataStorageBusy}
              onClick={onOpenDataStorageDir}
              className="text-xs text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer transition-colors"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>{t('data_storage_open_btn')}</span>
            </button>
            {dataDirInput.trim() &&
              dataDirInput.trim() !== (dataStorageInfo?.activeDir || '').trim() && (
                <button
                  type="button"
                  disabled={dataStorageBusy}
                  onClick={() => onApplyCustomDataDirTarget(dataDirInput.trim())}
                  className="px-2.5 py-1 rounded-md bg-indigo-600/25 hover:bg-indigo-600/35 text-indigo-200 border border-indigo-500/40 text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <Check className="w-3 h-3" />
                  <span>{t('data_storage_apply_btn')}</span>
                </button>
              )}
          </div>
          {dataStorageInfo?.isCustom && (
            <button
              type="button"
              disabled={dataStorageBusy}
              onClick={() => onApplyCustomDataDirTarget(null)}
              className="text-xs text-slate-400 hover:text-slate-200 flex items-center gap-1 cursor-pointer transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{t('data_storage_reset_btn')}</span>
            </button>
          )}
        </div>

        {pendingExistingDirChoice && (
          <div className="p-3 rounded-lg border border-amber-500/40 bg-amber-950/30 space-y-2">
            <div className="text-[11px] text-amber-200 flex items-start gap-1.5 leading-relaxed">
              <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <span>{t('data_storage_existing_banner')}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={dataStorageBusy}
                onClick={onLoadExistingFromDataDir}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold transition-colors cursor-pointer"
              >
                {t('data_storage_load_existing_btn')}
              </button>
              <button
                type="button"
                disabled={dataStorageBusy}
                onClick={onOverwriteExistingInDataDir}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-200 border border-amber-500/40 text-[11px] font-medium transition-colors cursor-pointer"
              >
                {t('data_storage_overwrite_existing_btn')}
              </button>
            </div>
          </div>
        )}

        {dataStorageNotice && (
          <div className="text-[11px] text-emerald-300 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>{dataStorageNotice}</span>
          </div>
        )}
        {dataStorageError && (
          <div className="text-[11px] text-rose-400 flex items-center gap-1.5 break-all">
            <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
            <span>{dataStorageError}</span>
          </div>
        )}
        <p className="text-[10px] text-slate-500 leading-relaxed">
          {t('data_storage_vault_note')}
        </p>
      </div>

      {/* Readable portable preferences mirror (preferences.json) */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-2.5">
        <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
          <FileText className="w-4 h-4 text-sky-400" />
          <span>{t('prefs_mirror_title')}</span>
        </div>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          {t('prefs_mirror_desc')}
        </p>
        <div className="p-2.5 bg-slate-900/90 rounded border border-slate-800 text-[11px] font-mono text-sky-300 break-all select-all">
          {prefsMirrorPath || '%APPDATA%\\com.baiyong.aiterminal\\preferences.json'}
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={async () => {
              const target = prefsMirrorPath || (await syncPreferencesToDiskMirrorNow()) || '';
              if (target) {
                onSetPrefsMirrorPath(target);
                invoke('open_path_in_os', { path: target }).catch((err) =>
                  console.warn('Failed opening preferences.json location:', err)
                );
              }
            }}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/80 text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5 text-sky-400" />
            <span>{t('prefs_mirror_open_btn')}</span>
          </button>
          <button
            type="button"
            onClick={async () => {
              const saved = await syncPreferencesToDiskMirrorNow();
              if (saved) {
                onSetPrefsMirrorPath(saved);
                onSetPrefsMirrorNotice(t('prefs_mirror_synced_msg'));
              }
            }}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/80 text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5 text-emerald-400" />
            <span>{t('prefs_mirror_sync_btn')}</span>
          </button>
          <button
            type="button"
            onClick={async () => {
              const res = await reloadPreferencesFromDiskMirror();
              if (res === 'applied') {
                onPreferencesReloaded();
                onSetPrefsMirrorNotice(t('prefs_mirror_reloaded_msg'));
              } else {
                onSetPrefsMirrorNotice(t('prefs_mirror_not_found_msg'));
              }
            }}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/80 text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5 text-indigo-400" />
            <span>{t('prefs_mirror_reload_btn')}</span>
          </button>
        </div>
        {prefsMirrorNotice && (
          <div className="text-[11px] text-emerald-300 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>{prefsMirrorNotice}</span>
          </div>
        )}
      </div>

      {/* Encrypted Backup, Import & Cloud Sync */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <span>{t('backup_title')}</span>
          </div>
          <p className="text-[11px] text-slate-400">{t('backup_card_desc')}</p>
        </div>

        <div className="pt-2 flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onOpenBackup}
            className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition-all shadow-md flex items-center gap-2 cursor-pointer"
          >
            <ShieldCheck className="w-4 h-4" />
            <span>{t('backup_title')}</span>
          </button>
          {onOpenImport && (
            <button
              type="button"
              onClick={onOpenImport}
              className="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition-all shadow-md flex items-center gap-2 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>{t('settings_open_import_center')}</span>
            </button>
          )}
          {onOpenCloudSync && (
            <button
              type="button"
              onClick={onOpenCloudSync}
              className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-all shadow-md flex items-center gap-2 cursor-pointer"
            >
              <Cloud className="w-4 h-4" />
              <span>{t('settings_open_cloud_sync')}</span>
            </button>
          )}
        </div>
        <p className="text-[11px] text-slate-400">{t('settings_cloud_import_desc')}</p>
      </div>

      <div className="p-3.5 rounded-lg border border-slate-800 bg-slate-950/40 text-[11px] text-slate-400 space-y-2">
        <div className="font-semibold text-slate-300">{t('backup_sec_title')}</div>
        <ul className="list-disc list-inside space-y-1 text-slate-400">
          <li>
            <strong>{t('backup_sec_enc_label')}</strong>
            {t('backup_sec_enc_desc')}
          </li>
          <li>
            <strong>{t('backup_sec_plain_label')}</strong>
            {t('backup_sec_plain_desc')}
          </li>
          <li>
            <strong>{t('backup_sec_import_label')}</strong>
            {t('backup_sec_import_desc')}
          </li>
        </ul>
      </div>
    </div>
  );
};
