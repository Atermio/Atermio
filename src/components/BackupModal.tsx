import React, { useState, useRef } from 'react';
import {
  X,
  Shield,
  Download,
  Upload,
  Lock,
  Unlock,
  AlertTriangle,
  CheckCircle2,
  FileCheck,
  FolderOpen,
  Loader2,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { useI18n } from '../utils/i18n';
import {
  collectCurrentBackupData,
  collectFullBackupDataAsync,
  createBackupFile,
  exportBackupFile,
  parseBackupFile,
  applyBackupData,
  BackupData,
} from '../utils/backup';
import { getErrorMessage } from '../utils/errorHandling';

interface BackupModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImportComplete?: () => void;
}

export const BackupModal: React.FC<BackupModalProps> = ({
  isOpen,
  onClose,
  onImportComplete,
}) => {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<'export' | 'import'>('export');

  // Export state
  const [isEncryptedExport, setIsEncryptedExport] = useState(true);
  const [exportPassword, setExportPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [exportError, setExportError] = useState('');
  const [exportSuccess, setExportSuccess] = useState(false);
  const [exportedFilePath, setExportedFilePath] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  // Import state
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importFileContent, setImportFileContent] = useState<string | null>(null);
  const [importFileName, setImportFileName] = useState('');
  const [needsPassword, setNeedsPassword] = useState(false);
  const [decryptPassword, setDecryptPassword] = useState('');
  const [parsedBackup, setParsedBackup] = useState<BackupData | null>(null);
  const [importMode, setImportMode] = useState<'merge' | 'overwrite'>('merge');
  const [importError, setImportError] = useState('');
  const [importSuccess, setImportSuccess] = useState(false);

  if (!isOpen) return null;

  const currentData = collectCurrentBackupData();

  // Execute export
  const handleExport = async () => {
    setExportError('');
    setExportSuccess(false);
    setExportedFilePath(null);

    if (isEncryptedExport) {
      if (!exportPassword || exportPassword.length < 6) {
        setExportError(t('pwd_min_length_err'));
        return;
      }
      if (exportPassword !== confirmPassword) {
        setExportError(t('pwd_mismatch_err'));
        return;
      }
    }

    setIsExporting(true);
    try {
      const exportPayload = await collectFullBackupDataAsync(isEncryptedExport);
      const content = await createBackupFile(
        exportPayload,
        isEncryptedExport ? exportPassword : undefined
      );
      const res = await exportBackupFile(
        content,
        isEncryptedExport,
        t('export_dialog_title')
      );
      if (res.cancelled) {
        setIsExporting(false);
        return;
      }
      if (!res.success) {
        throw new Error(res.error || t('backup_import_err'));
      }
      if (res.filePath) {
        setExportedFilePath(res.filePath);
      }
      setExportSuccess(true);
    } catch (e: unknown) {
      setExportError(getErrorMessage(e));
    } finally {
      setIsExporting(false);
    }
  };

  // Process text content for import
  const processImportText = async (text: string, fileName: string) => {
    setImportFileName(fileName);
    setImportError('');
    setImportSuccess(false);
    setParsedBackup(null);
    setNeedsPassword(false);
    setDecryptPassword('');
    setImportFileContent(text);

    try {
      const data = await parseBackupFile(text);
      setParsedBackup(data);
    } catch (err: unknown) {
      if (getErrorMessage(err) === 'NEEDS_PASSWORD') {
        setNeedsPassword(true);
      } else {
        setImportError(getErrorMessage(err) || t('backup_parse_err'));
      }
    }
  };

  // Open native picker or fallback to HTML input
  const handleSelectImportFile = async () => {
    try {
      const paths = await invoke<string[]>('pick_import_paths', {
        mode: 'file',
        title: t('import_backup_dialog_title'),
        filter: 'AITerminal Backup (*.aiterm;*.json)|*.aiterm;*.json|All Files (*.*)|*.*',
      });
      if (paths && paths.length > 0 && paths[0]) {
        const filePath = paths[0];
        const filename = filePath.split(/[/\\]/).pop() || filePath;
        const text = await invoke<string>('read_local_text_file', { path: filePath });
        await processImportText(text, filename);
        return;
      }
    } catch {
      fileInputRef.current?.click();
    }
  };

  // Handle HTML file input selection
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (event) => {
      const text = event.target?.result as string;
      await processImportText(text, file.name);
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  // Decrypt and parse
  const handleDecrypt = async () => {
    if (!importFileContent) return;
    setImportError('');
    try {
      const data = await parseBackupFile(importFileContent, decryptPassword);
      setParsedBackup(data);
      setNeedsPassword(false);
    } catch (err: unknown) {
      setImportError(getErrorMessage(err) || t('decrypt_failed'));
    }
  };

  // Confirm import application
  const handleApplyImport = () => {
    if (!parsedBackup) return;
    try {
      applyBackupData(parsedBackup, importMode);
      setImportSuccess(true);
      onImportComplete?.();
    } catch (err: unknown) {
      setImportError(getErrorMessage(err) || t('backup_import_err'));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="w-[620px] max-w-[92vw] bg-[#0c1220] border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Top title bar */}
        <div className="h-14 px-6 border-b border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <Shield className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">{t('backup_title')}</h2>
              <p className="text-[11px] text-slate-400">{t('backup_desc')}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab switch */}
        <div className="h-11 px-6 border-b border-slate-800/80 bg-[#090f1d] flex items-center gap-4 select-none flex-shrink-0">
          <button
            onClick={() => setActiveTab('export')}
            className={`h-full flex items-center gap-2 border-b-2 text-xs font-medium transition-colors ${
              activeTab === 'export'
                ? 'border-indigo-500 text-indigo-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Download className="w-3.5 h-3.5" />
            <span>{t('export_credentials_btn')}</span>
          </button>
          <button
            onClick={() => setActiveTab('import')}
            className={`h-full flex items-center gap-2 border-b-2 text-xs font-medium transition-colors ${
              activeTab === 'import'
                ? 'border-indigo-500 text-indigo-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Upload className="w-3.5 h-3.5" />
            <span>{t('import_credentials_btn')}</span>
          </button>
        </div>

        {/* Main body */}
        <div className="p-6 space-y-4 text-xs overflow-y-auto max-h-[60vh] custom-scrollbar">
          {activeTab === 'export' ? (
            <div className="space-y-4">
              {/* Current data summary */}
              <div className="p-3 rounded-xl bg-[#080d18] border border-slate-800/80">
                <span className="text-slate-400 text-[11px] font-medium">{t('export_summary_title')}</span>
                <div className="grid grid-cols-3 gap-3 mt-2 text-center font-mono">
                  <div className="p-2 rounded-lg bg-[#0f172a]/60 border border-slate-800">
                    <div className="text-sm font-bold text-slate-200">{currentData.sessions.length}</div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{t('sessions_count')}</div>
                  </div>
                  <div className="p-2 rounded-lg bg-[#0f172a]/60 border border-slate-800">
                    <div className="text-sm font-bold text-slate-200">{currentData.groups.length}</div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{t('groups_count')}</div>
                  </div>
                  <div className="p-2 rounded-lg bg-[#0f172a]/60 border border-slate-800">
                    <div className="text-sm font-bold text-slate-200">{currentData.snippets.length}</div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{t('snippets_count')}</div>
                  </div>
                </div>
              </div>

              {/* Encryption options */}
              <div className="space-y-2">
                <label className="text-slate-300 font-medium">{t('export_mode_label')}</label>
                <div className="space-y-2">
                  <label
                    onClick={() => setIsEncryptedExport(true)}
                    className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition-colors ${
                      isEncryptedExport
                        ? 'bg-indigo-950/20 border-indigo-500/40 text-slate-200'
                        : 'bg-[#0f172a]/40 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <input
                      type="radio"
                      checked={isEncryptedExport}
                      onChange={() => setIsEncryptedExport(true)}
                      className="mt-0.5 text-indigo-500 focus:ring-0"
                    />
                    <div className="flex-1">
                      <div className="flex items-center gap-1.5 font-medium text-xs text-slate-200">
                        <Lock className="w-3.5 h-3.5 text-indigo-400" />
                        <span>{t('export_encrypted_option')}</span>
                      </div>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        {t('export_encrypted_desc')}
                      </p>
                    </div>
                  </label>

                  <label
                    onClick={() => setIsEncryptedExport(false)}
                    className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition-colors ${
                      !isEncryptedExport
                        ? 'bg-amber-950/20 border-amber-500/40 text-slate-200'
                        : 'bg-[#0f172a]/40 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <input
                      type="radio"
                      checked={!isEncryptedExport}
                      onChange={() => setIsEncryptedExport(false)}
                      className="mt-0.5 text-amber-500 focus:ring-0"
                    />
                    <div className="flex-1">
                      <div className="flex items-center gap-1.5 font-medium text-xs text-amber-400">
                        <Unlock className="w-3.5 h-3.5" />
                        <span>{t('export_plain_option')}</span>
                      </div>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        {t('export_plain_desc')}
                      </p>
                    </div>
                  </label>
                </div>
              </div>

              {/* Encryption password settings */}
              {isEncryptedExport && (
                <div className="p-3.5 rounded-xl bg-[#090f1d] border border-slate-800/80 space-y-3">
                  <div>
                    <label className="text-slate-300 text-[11px] font-medium block mb-1">
                      {t('master_password_label')}
                    </label>
                    <input
                      type="password"
                      value={exportPassword}
                      onChange={(e) => setExportPassword(e.target.value)}
                      placeholder={t('master_password_placeholder')}
                      className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>

                  <div>
                    <label className="text-slate-300 text-[11px] font-medium block mb-1">
                      {t('confirm_password_label')}
                    </label>
                    <input
                      type="password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder={t('confirm_password_placeholder')}
                      className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>
              )}

              {exportError && (
                <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                  <span>{exportError}</span>
                </div>
              )}

              {exportSuccess && (
                <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs space-y-2">
                  <div className="flex items-center gap-2 font-medium">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                    <span>{exportedFilePath ? t('export_save_success') : t('export_download_started')}</span>
                  </div>
                  {exportedFilePath && (
                    <div className="flex items-center justify-between gap-2 bg-[#060a14]/70 p-2 rounded-lg border border-emerald-500/20">
                      <span className="font-mono text-[11px] text-slate-300 break-all select-all flex-1">
                        {exportedFilePath}
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await invoke('open_path_in_os', { path: exportedFilePath });
                          } catch (err) {
                            console.error('Failed to open path in OS:', err);
                          }
                        }}
                        className="flex-shrink-0 flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600/30 hover:bg-emerald-600/50 text-emerald-200 border border-emerald-500/30 text-[11px] transition-colors"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        <span>{t('open_in_folder')}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {/* File upload dropzone */}
              <input
                ref={fileInputRef}
                type="file"
                accept=".aiterm,.json"
                onChange={handleFileChange}
                className="hidden"
              />

              <div
                onClick={handleSelectImportFile}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const file = e.dataTransfer.files?.[0];
                  if (file) {
                    const reader = new FileReader();
                    reader.onload = async (event) => {
                      const text = event.target?.result as string;
                      await processImportText(text, file.name);
                    };
                    reader.readAsText(file);
                  }
                }}
                className="p-6 rounded-xl border-2 border-dashed border-slate-700 hover:border-indigo-500/60 bg-[#090f1d] cursor-pointer text-center space-y-2 transition-colors"
              >
                <div className="w-10 h-10 rounded-full bg-indigo-500/10 border border-indigo-500/30 text-indigo-400 flex items-center justify-center mx-auto">
                  <Upload className="w-5 h-5" />
                </div>
                <div>
                  <span className="text-xs font-medium text-slate-200">
                    {importFileName ? `${t('file_selected')}${importFileName}` : t('click_select_backup_file')}
                  </span>
                  <p className="text-[11px] text-slate-500 mt-0.5">{t('backup_format_tip')}</p>
                </div>
              </div>

              {/* Decrypt password input */}
              {needsPassword && (
                <div className="p-3.5 rounded-xl bg-indigo-950/20 border border-indigo-500/30 space-y-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-300">
                    <Lock className="w-3.5 h-3.5" />
                    <span>{t('backup_encrypted_tip')}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="password"
                      value={decryptPassword}
                      onChange={(e) => setDecryptPassword(e.target.value)}
                      placeholder={t('decrypt_password_placeholder')}
                      className="flex-1 bg-[#060a14] border border-slate-700/80 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      type="button"
                      onClick={handleDecrypt}
                      className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors"
                    >
                      {t('decrypt_btn')}
                    </button>
                  </div>
                </div>
              )}

              {/* Import preview */}
              {parsedBackup && (
                <div className="p-4 rounded-xl bg-[#080d18] border border-slate-800/80 space-y-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-400">
                    <FileCheck className="w-4 h-4" />
                    <span>{t('backup_preview')}</span>
                  </div>

                  <div className="grid grid-cols-3 gap-2.5 text-center font-mono">
                    <div className="p-2 rounded-lg bg-[#0f172a]/60 border border-slate-800">
                      <div className="text-sm font-bold text-slate-200">
                        {parsedBackup.sessions?.length || 0}
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">{t('sessions_count')}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-[#0f172a]/60 border border-slate-800">
                      <div className="text-sm font-bold text-slate-200">
                        {parsedBackup.groups?.length || 0}
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">{t('groups_count')}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-[#0f172a]/60 border border-slate-800">
                      <div className="text-sm font-bold text-slate-200">
                        {parsedBackup.snippets?.length || 0}
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">{t('snippets_count')}</div>
                    </div>
                  </div>

                  {/* Import mode selection */}
                  <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
                    <label className="text-slate-300 font-medium text-[11px]">{t('import_mode_label')}</label>
                    <div className="flex items-center gap-4">
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-300">
                        <input
                          type="radio"
                          name="importMode"
                          checked={importMode === 'merge'}
                          onChange={() => setImportMode('merge')}
                          className="text-indigo-500 focus:ring-0"
                        />
                        <span>{t('import_mode_merge')}</span>
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer text-rose-400">
                        <input
                          type="radio"
                          name="importMode"
                          checked={importMode === 'overwrite'}
                          onChange={() => setImportMode('overwrite')}
                          className="text-rose-500 focus:ring-0"
                        />
                        <span>{t('import_mode_overwrite')}</span>
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {importError && (
                <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                  <span>{importError}</span>
                </div>
              )}

              {importSuccess && (
                <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                  <span>{t('import_success')}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer buttons */}
        <div className="h-14 px-6 border-t border-slate-800/80 flex items-center justify-end gap-2 bg-[#080d18] select-none flex-shrink-0">
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition-colors"
          >
            {t('cancel')}
          </button>

          {activeTab === 'export' ? (
            <button
              onClick={handleExport}
              disabled={isExporting}
              className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isExporting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{t('exporting_backup')}</span>
                </>
              ) : (
                <>
                  <Download className="w-3.5 h-3.5" />
                  <span>{t('export_credentials_btn')}</span>
                </>
              )}
            </button>
          ) : (
            <button
              onClick={handleApplyImport}
              disabled={!parsedBackup}
              className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-sm"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>{t('confirm_restore_import')}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
