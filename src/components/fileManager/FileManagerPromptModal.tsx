import React from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import type { RemoteSessionPayload } from '../../types';
import type { FtpConfig, RemoteFileInfo } from '../../types/fileManager';
import { useI18n } from '../../utils/i18n';
import { Z_LAYER } from '../../utils/zIndex';
import type { FileManagerPromptState } from './FileManagerContextMenu';

export interface FileManagerPromptModalProps {
  promptDialog: FileManagerPromptState;
  protocol: 'sftp' | 'ftp';
  ftpConfig: FtpConfig;
  currentPath: string;
  localCurrentPath: string;
  files: RemoteFileInfo[];
  localFiles: RemoteFileInfo[];
  getBackendSession: () => RemoteSessionPayload | null;
  onChangeDialog: React.Dispatch<React.SetStateAction<FileManagerPromptState | null>>;
  onLoadLocalDirectory: (path: string, force?: boolean) => void;
  onLoadRemoteDirectory: (path: string, force?: boolean) => void;
  onClearLocalSelection: () => void;
  onClearRemoteSelection: () => void;
  onShowToast: (msg: string) => void;
}

/**
 * Portaled confirmation / input modal for New Folder, New File, Rename, and Delete in `FileManager`.
 */
export const FileManagerPromptModal: React.FC<FileManagerPromptModalProps> = ({
  promptDialog,
  protocol,
  ftpConfig,
  currentPath,
  localCurrentPath,
  files,
  localFiles,
  getBackendSession,
  onChangeDialog,
  onLoadLocalDirectory,
  onLoadRemoteDirectory,
  onClearLocalSelection,
  onClearRemoteSelection,
  onShowToast,
}) => {
  const { t } = useI18n();

  return createPortal(
    <div
      className={`fixed inset-0 ${Z_LAYER.POPOVER} bg-black/70 backdrop-blur-sm flex items-center justify-center p-4`}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const btn = document.getElementById(
            'aiterminal-prompt-confirm-btn'
          ) as HTMLButtonElement | null;
          btn?.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          onChangeDialog(null);
        }
      }}
    >
      <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl p-5 flex flex-col gap-4 animate-scale-up">
        <div className="font-semibold text-slate-100 text-sm">{promptDialog.title}</div>

        {promptDialog.type === 'delete' ? (
          <p className="text-xs text-slate-400">{t('delete_confirm_desc')}</p>
        ) : (
          <input
            type="text"
            value={promptDialog.value}
            onChange={(e) =>
              onChangeDialog((prev) => (prev ? { ...prev, value: e.target.value } : null))
            }
            autoFocus
            placeholder={
              promptDialog.type === 'new_folder'
                ? t('folder_name_placeholder')
                : promptDialog.type === 'new_file'
                ? t('file_name_placeholder')
                : t('new_name_placeholder')
            }
            className="w-full px-3 py-2 rounded-lg bg-[#070b14] border border-slate-700 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 font-mono"
          />
        )}

        <div className="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={() => onChangeDialog(null)}
            className="px-3 py-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200 text-xs transition-colors"
          >
            {t('cancel')}
          </button>
          <button
            id="aiterminal-prompt-confirm-btn"
            type="button"
            autoFocus={promptDialog.type === 'delete'}
            onClick={async () => {
              const sess = getBackendSession();
              try {
                if (promptDialog.type === 'new_folder') {
                  const newDirPath = currentPath.endsWith('/')
                    ? `${currentPath}${promptDialog.value}`
                    : `${currentPath}/${promptDialog.value}`;
                  await invoke('create_remote_directory', {
                    session: sess,
                    ftpConfig: protocol === 'ftp' ? ftpConfig : null,
                    path: newDirPath,
                    protocol,
                  });
                } else if (promptDialog.type === 'new_file') {
                  const newFilePath = currentPath.endsWith('/')
                    ? `${currentPath}${promptDialog.value}`
                    : `${currentPath}/${promptDialog.value}`;
                  await invoke('create_remote_file', {
                    session: sess,
                    path: newFilePath,
                  });
                } else if (promptDialog.type === 'rename' && promptDialog.targetPath) {
                  if (promptDialog.isLocal) {
                    const normalized = promptDialog.targetPath.replace(/\\/g, '/');
                    const lastSlash = normalized.lastIndexOf('/');
                    const parent = lastSlash >= 0 ? normalized.substring(0, lastSlash) : '';
                    const sep = promptDialog.targetPath.includes('/') ? '/' : '\\';
                    const newTarget = parent
                      ? `${parent}${sep}${promptDialog.value}`
                      : promptDialog.value;
                    await invoke('rename_local_item', {
                      oldPath: promptDialog.targetPath,
                      newPath: newTarget,
                    });
                    onLoadLocalDirectory(localCurrentPath, true);
                  } else {
                    const parent = promptDialog.targetPath.substring(
                      0,
                      promptDialog.targetPath.lastIndexOf('/')
                    );
                    const newTarget = `${parent}/${promptDialog.value}`;
                    await invoke('rename_remote_item', {
                      session: sess,
                      ftpConfig: protocol === 'ftp' ? ftpConfig : null,
                      oldPath: promptDialog.targetPath,
                      newPath: newTarget,
                      protocol,
                    });
                    onLoadRemoteDirectory(currentPath, true);
                  }
                } else if (promptDialog.type === 'delete') {
                  const pathsToDelete =
                    promptDialog.targetPaths && promptDialog.targetPaths.length > 0
                      ? promptDialog.targetPaths
                      : promptDialog.targetPath
                      ? [promptDialog.targetPath]
                      : [];

                  if (promptDialog.isLocal) {
                    for (const p of pathsToDelete) {
                      const fileObj = localFiles.find((f) => f.path === p);
                      const isDir = fileObj ? fileObj.is_dir : !!promptDialog.isDir;
                      await invoke('delete_local_item', {
                        path: p,
                        isDir,
                      });
                    }
                    onClearLocalSelection();
                    onLoadLocalDirectory(localCurrentPath, true);
                  } else {
                    for (const p of pathsToDelete) {
                      const fileObj = files.find((f) => f.path === p);
                      const isDir = fileObj ? fileObj.is_dir : !!promptDialog.isDir;
                      await invoke('delete_remote_item', {
                        session: sess,
                        ftpConfig: protocol === 'ftp' ? ftpConfig : null,
                        path: p,
                        isDir,
                        protocol,
                      });
                    }
                    onClearRemoteSelection();
                    onLoadRemoteDirectory(currentPath, true);
                  }
                }
                onShowToast(t('success'));
              } catch (err) {
                onShowToast(`${t('failed')}: ${err}`);
              }
              onChangeDialog(null);
            }}
            className={`px-3 py-1.5 rounded-lg text-white text-xs font-medium transition-all ${
              promptDialog.type === 'delete'
                ? 'bg-rose-600 hover:bg-rose-500 shadow-md shadow-rose-600/30'
                : 'bg-indigo-600 hover:bg-indigo-500 shadow-md shadow-indigo-600/30'
            }`}
          >
            {t('confirm')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
