import React from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import {
  Copy,
  DownloadCloud,
  Edit3,
  ExternalLink,
  FilePlus,
  FolderOpen,
  FolderPlus,
  FolderUp,
  MonitorDown,
  RefreshCw,
  Terminal,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import type { RemoteFileInfo } from '../../types/fileManager';
import { useI18n } from '../../utils/i18n';
import { Z_LAYER } from '../../utils/zIndex';

export interface FileManagerPromptState {
  type: 'new_folder' | 'new_file' | 'rename' | 'delete';
  title: string;
  value: string;
  targetPath?: string;
  targetPaths?: string[];
  isDir?: boolean;
  isLocal?: boolean;
}

export interface FileManagerContextMenuState {
  x: number;
  y: number;
  file?: RemoteFileInfo | null;
  isLocal: boolean;
}

export interface FileManagerContextMenuProps {
  contextMenu: FileManagerContextMenuState;
  currentPath: string;
  localCurrentPath: string;
  selectedRemoteFiles: RemoteFileInfo[];
  selectedLocalFiles: RemoteFileInfo[];
  onClose: () => void;
  onOpenPromptDialog: (dialog: FileManagerPromptState) => void;
  onLoadLocalDirectory: (path: string) => void;
  onLoadRemoteDirectory: (path: string) => void;
  onOpenFileEditor: (file: RemoteFileInfo) => void;
  onOpenWithLocalApp: (file: RemoteFileInfo, isLocal: boolean) => void;
  onDownloadToDesktop: (file: RemoteFileInfo) => void;
  onDownloadBatch: () => void;
  onStartDownloadTask: (file: RemoteFileInfo) => void;
  onUploadBatch: () => void;
  onStartUploadTask: (file: RemoteFileInfo, overrideDestPath?: string) => void;
  onSendTerminalCommand?: (cmd: string) => void;
  onShowToast: (msg: string) => void;
}

/**
 * Portaled right-click context menu for local and remote panes in `FileManager`.
 */
export const FileManagerContextMenu: React.FC<FileManagerContextMenuProps> = ({
  contextMenu,
  currentPath,
  localCurrentPath,
  selectedRemoteFiles,
  selectedLocalFiles,
  onClose,
  onOpenPromptDialog,
  onLoadLocalDirectory,
  onLoadRemoteDirectory,
  onOpenFileEditor,
  onOpenWithLocalApp,
  onDownloadToDesktop,
  onDownloadBatch,
  onStartDownloadTask,
  onUploadBatch,
  onStartUploadTask,
  onSendTerminalCommand,
  onShowToast,
}) => {
  const { t } = useI18n();

  return createPortal(
    <div
      className={`fixed ${Z_LAYER.POPOVER} py-1.5 rounded-xl bg-slate-900/98 border border-slate-700/80 shadow-2xl backdrop-blur-md text-xs text-slate-200 min-w-[180px] max-h-[80vh] overflow-y-auto animate-fade-in`}
      style={{
        top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 360)),
        left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 205)),
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {!contextMenu.file ? (
        <>
          <button
            type="button"
            onClick={() => {
              if (contextMenu.isLocal) onLoadLocalDirectory(localCurrentPath);
              else onLoadRemoteDirectory(currentPath);
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5 text-slate-400" />
            <span>{t('refresh')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onOpenPromptDialog({
                type: 'new_folder',
                title: t('new_folder'),
                value: '',
                isLocal: contextMenu.isLocal,
              });
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
          >
            <FolderPlus className="w-3.5 h-3.5 text-amber-400" />
            <span>{t('new_folder')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onOpenPromptDialog({
                type: 'new_file',
                title: t('new_file'),
                value: '',
                isLocal: contextMenu.isLocal,
              });
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
          >
            <FilePlus className="w-3.5 h-3.5 text-indigo-400" />
            <span>{t('new_file')}</span>
          </button>
          {!contextMenu.isLocal && (
            <>
              <div className="h-[1px] bg-slate-800 my-1" />
              <button
                type="button"
                onClick={async () => {
                  onClose();
                  const localFile = await invoke<string | null>('pick_local_file_to_upload');
                  if (localFile) {
                    const fileName = localFile.split(/[/\\]/).pop() || 'uploaded_file';
                    const target = currentPath.endsWith('/')
                      ? `${currentPath}${fileName}`
                      : `${currentPath}/${fileName}`;
                    onStartUploadTask(
                      {
                        name: fileName,
                        path: localFile,
                        is_dir: false,
                        is_symlink: false,
                        size: 0,
                        modified: 0,
                        permissions: '-rw-r--r--',
                        owner: 'local',
                        group: 'local',
                      },
                      target
                    );
                  }
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
              >
                <UploadCloud className="w-3.5 h-3.5 text-indigo-400" />
                <span>{t('upload_file')}</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  onClose();
                  const localFolder = await invoke<string | null>('pick_local_folder_to_upload');
                  if (localFolder) {
                    const folderName =
                      localFolder.split(/[/\\]/).filter(Boolean).pop() || 'uploaded_folder';
                    const target = currentPath.endsWith('/')
                      ? `${currentPath}${folderName}`
                      : `${currentPath}/${folderName}`;
                    onStartUploadTask(
                      {
                        name: folderName,
                        path: localFolder,
                        is_dir: true,
                        is_symlink: false,
                        size: 0,
                        modified: 0,
                        permissions: 'drwxr-xr-x',
                        owner: 'local',
                        group: 'local',
                      },
                      target
                    );
                  }
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
              >
                <FolderUp className="w-3.5 h-3.5 text-indigo-400" />
                <span>{t('upload_folder')}</span>
              </button>
            </>
          )}
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={() => {
              if (contextMenu.file!.is_dir) {
                if (contextMenu.isLocal) {
                  onLoadLocalDirectory(contextMenu.file!.path);
                } else {
                  onLoadRemoteDirectory(contextMenu.file!.path);
                }
              } else {
                onOpenFileEditor(contextMenu.file!);
              }
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors"
          >
            {contextMenu.file.is_dir ? (
              <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
            ) : (
              <Edit3 className="w-3.5 h-3.5 text-indigo-400" />
            )}
            <span>{contextMenu.file.is_dir ? t('open_folder') : t('edit_file')}</span>
          </button>

          {!contextMenu.file.is_dir && (
            <button
              type="button"
              onClick={() => {
                onOpenWithLocalApp(contextMenu.file!, contextMenu.isLocal);
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
            >
              <ExternalLink className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('open_with_local_app')}</span>
            </button>
          )}

          {!contextMenu.isLocal && !contextMenu.file.is_dir && (
            <button
              type="button"
              onClick={() => {
                onDownloadToDesktop(contextMenu.file!);
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-emerald-300"
            >
              <MonitorDown className="w-3.5 h-3.5 text-emerald-400" />
              <span>{t('download_to_desktop')}</span>
            </button>
          )}

          {!contextMenu.isLocal && selectedRemoteFiles.length > 1 && (
            <button
              type="button"
              onClick={() => {
                onDownloadBatch();
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors font-medium text-sky-300"
            >
              <DownloadCloud className="w-3.5 h-3.5 text-sky-400" />
              <span>
                {t('download_file')} ({selectedRemoteFiles.length})
              </span>
            </button>
          )}
          {!contextMenu.isLocal && selectedRemoteFiles.length <= 1 && (
            <button
              type="button"
              onClick={() => {
                onStartDownloadTask(contextMenu.file!);
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors"
            >
              <DownloadCloud className="w-3.5 h-3.5 text-sky-400" />
              <span>{contextMenu.file.is_dir ? t('download_folder') : t('download_file')}</span>
            </button>
          )}

          {contextMenu.isLocal && selectedLocalFiles.length > 1 && (
            <button
              type="button"
              onClick={() => {
                onUploadBatch();
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors font-medium text-indigo-300"
            >
              <UploadCloud className="w-3.5 h-3.5 text-indigo-400" />
              <span>
                {t('upload_to_remote')} ({selectedLocalFiles.length})
              </span>
            </button>
          )}
          {contextMenu.isLocal && selectedLocalFiles.length <= 1 && (
            <button
              type="button"
              onClick={() => {
                onStartUploadTask(contextMenu.file!);
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors"
            >
              <UploadCloud className="w-3.5 h-3.5 text-indigo-400" />
              <span>{contextMenu.file.is_dir ? t('upload_folder') : t('upload_to_remote')}</span>
            </button>
          )}

          {!contextMenu.isLocal && (
            <>
              <button
                type="button"
                onClick={async () => {
                  const destDir = contextMenu.file!.is_dir ? contextMenu.file!.path : currentPath;
                  onClose();
                  const localFile = await invoke<string | null>('pick_local_file_to_upload');
                  if (localFile) {
                    const fileName = localFile.split(/[/\\]/).pop() || 'uploaded_file';
                    const target = destDir.endsWith('/')
                      ? `${destDir}${fileName}`
                      : `${destDir}/${fileName}`;
                    onStartUploadTask(
                      {
                        name: fileName,
                        path: localFile,
                        is_dir: false,
                        is_symlink: false,
                        size: 0,
                        modified: 0,
                        permissions: '-rw-r--r--',
                        owner: 'local',
                        group: 'local',
                      },
                      target
                    );
                  }
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
              >
                <UploadCloud className="w-3.5 h-3.5 text-indigo-400" />
                <span>{t('upload_file')}</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  const destDir = contextMenu.file!.is_dir ? contextMenu.file!.path : currentPath;
                  onClose();
                  const localFolder = await invoke<string | null>('pick_local_folder_to_upload');
                  if (localFolder) {
                    const folderName =
                      localFolder.split(/[/\\]/).filter(Boolean).pop() || 'uploaded_folder';
                    const target = destDir.endsWith('/')
                      ? `${destDir}${folderName}`
                      : `${destDir}/${folderName}`;
                    onStartUploadTask(
                      {
                        name: folderName,
                        path: localFolder,
                        is_dir: true,
                        is_symlink: false,
                        size: 0,
                        modified: 0,
                        permissions: 'drwxr-xr-x',
                        owner: 'local',
                        group: 'local',
                      },
                      target
                    );
                  }
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors text-indigo-300"
              >
                <FolderUp className="w-3.5 h-3.5 text-indigo-400" />
                <span>{t('upload_folder')}</span>
              </button>
            </>
          )}

          {!contextMenu.isLocal && contextMenu.file.is_dir && onSendTerminalCommand && (
            <button
              type="button"
              onClick={() => {
                onSendTerminalCommand(`cd "${contextMenu.file!.path}"\n`);
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-indigo-600/30 text-left transition-colors"
            >
              <Terminal className="w-3.5 h-3.5 text-emerald-400" />
              <span>{t('cd_in_terminal')}</span>
            </button>
          )}

          <div className="h-[1px] bg-slate-800 my-1" />

          <button
            type="button"
            onClick={() => {
              navigator.clipboard.writeText(contextMenu.file!.path);
              onShowToast(t('path_copied'));
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
          >
            <Copy className="w-3.5 h-3.5 text-slate-400" />
            <span>{t('copy_path')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              onOpenPromptDialog({
                type: 'rename',
                title: t('rename_item'),
                value: contextMenu.file!.name,
                targetPath: contextMenu.file!.path,
                isLocal: contextMenu.isLocal,
              });
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-slate-800 text-left transition-colors"
          >
            <Edit3 className="w-3.5 h-3.5 text-slate-400" />
            <span>{t('rename_item')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const selectedList = contextMenu.isLocal ? selectedLocalFiles : selectedRemoteFiles;
              const hasMultiple =
                selectedList.length > 1 &&
                selectedList.some((f) => f.path === contextMenu.file!.path);
              if (hasMultiple) {
                onOpenPromptDialog({
                  type: 'delete',
                  title: `${t('delete_selected_items')} (${selectedList.length} ${t('file_count')})`,
                  value: selectedList.map((f) => f.name).join(', '),
                  targetPaths: selectedList.map((f) => f.path),
                  isLocal: contextMenu.isLocal,
                });
              } else {
                onOpenPromptDialog({
                  type: 'delete',
                  title: t('delete_confirm'),
                  value: contextMenu.file!.name,
                  targetPath: contextMenu.file!.path,
                  isDir: contextMenu.file!.is_dir,
                  isLocal: contextMenu.isLocal,
                });
              }
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-rose-500/20 text-rose-400 text-left transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5 text-rose-400" />
            <span>{t('delete')}</span>
          </button>
        </>
      )}
    </div>,
    document.body
  );
};
