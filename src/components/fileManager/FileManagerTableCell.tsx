import React from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { RemoteFileInfo } from '../../types/fileManager';
import type { I18nKey } from '../../utils/i18n';
import {
  formatBytes,
  formatFileTime,
  formatPermissions,
} from '../../utils/fileManagerHelpers';
import { ignoreNonFatal } from '../../utils/errorHandling';
import { DownloadCloud, ExternalLink, MoreVertical, UploadCloud } from 'lucide-react';
import type { FileManagerContextMenuState } from './FileManagerContextMenu';

export type FileManagerColumnKey =
  | 'name'
  | 'size'
  | 'actions'
  | 'modified'
  | 'permissions'
  | 'owner'
  | 'group';

export interface FileManagerTableCellProps {
  file: RemoteFileInfo;
  colKey: FileManagerColumnKey;
  isLocal: boolean;
  columnWidths: Record<FileManagerColumnKey, number>;
  defaultColumnWidths: Record<FileManagerColumnKey, number>;
  stagedRemoteFilesRef?: React.MutableRefObject<Map<string, string>>;
  getBackendSession?: () => Record<string, unknown> | null;
  getFileIcon: (file: RemoteFileInfo) => React.ReactNode;
  onNativeDragStart: (e: React.DragEvent<HTMLElement>, file: RemoteFileInfo, isLocal: boolean) => void | Promise<void>;
  onOpenWithLocalApp: (file: RemoteFileInfo, isLocal: boolean) => void;
  onTransferPrimary: (file: RemoteFileInfo) => void;
  onSelectForContextMenu: (file: RemoteFileInfo) => void;
  onOpenContextMenu: (menu: FileManagerContextMenuState) => void;
  t: (key: I18nKey) => string;
}

/**
 * Unified table cell renderer shared by both Remote SFTP/FTP/SCP and Local file tables
 * inside `FileManager`.
 */
export const FileManagerTableCell: React.FC<FileManagerTableCellProps> = ({
  file,
  colKey,
  isLocal,
  columnWidths,
  defaultColumnWidths,
  stagedRemoteFilesRef,
  getBackendSession,
  getFileIcon,
  onNativeDragStart,
  onOpenWithLocalApp,
  onTransferPrimary,
  onSelectForContextMenu,
  onOpenContextMenu,
  t,
}) => {
  switch (colKey) {
    case 'name': {
      const nameW = columnWidths.name || defaultColumnWidths.name;
      return (
        <td
          key="name"
          style={{ width: `${nameW}px`, maxWidth: `${nameW}px` }}
          className="py-1.5 px-2.5 overflow-hidden align-middle"
        >
          <div className="flex items-center gap-1.5 w-full min-w-0">
            <span
              data-native-drag="true"
              draggable={!file.is_dir}
              onMouseEnter={
                !isLocal && stagedRemoteFilesRef && getBackendSession
                  ? () => {
                      if (!file.is_dir && !stagedRemoteFilesRef.current.has(file.path)) {
                        invoke<string>('prepare_remote_file_for_drag', {
                          session: getBackendSession(),
                          remotePath: file.path,
                        })
                          .then((staged) => {
                            stagedRemoteFilesRef.current.set(file.path, staged);
                          })
                          .catch(ignoreNonFatal('FileManager'));
                      }
                    }
                  : undefined
              }
              onDragStart={(e) => onNativeDragStart(e, file, isLocal)}
              className="cursor-grab active:cursor-grabbing hover:scale-110 transition-transform flex-shrink-0"
              title={t('drag_to_desktop_tip')}
            >
              {getFileIcon(file)}
            </span>
            <span className="truncate min-w-0 flex-1" title={file.name}>
              {file.name}
            </span>
            {file.is_symlink && file.target && (
              <span
                className="text-[10px] text-slate-500 truncate max-w-[35%] shrink-0"
                title={file.target}
              >
                → {file.target}
              </span>
            )}
          </div>
        </td>
      );
    }
    case 'size':
      return (
        <td
          key="size"
          style={{ width: `${columnWidths.size || defaultColumnWidths.size}px` }}
          className="py-1.5 px-1.5 text-right text-slate-400 font-mono text-[11px] whitespace-nowrap overflow-hidden align-middle"
        >
          {file.is_dir ? '-' : formatBytes(file.size)}
        </td>
      );
    case 'actions': {
      const actWidth = 78;
      return (
        <td
          key="actions"
          style={{ width: `${actWidth}px` }}
          className="py-1 px-1 text-left whitespace-nowrap overflow-visible align-middle"
        >
          <div className="flex items-center justify-start gap-0.5 opacity-70 group-hover:opacity-100 transition-opacity">
            {!file.is_dir ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenWithLocalApp(file, isLocal);
                }}
                className="p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer flex-shrink-0"
                title={t('open_with_local_app')}
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            ) : (
              <div className="w-[22px] h-[22px] flex-shrink-0 pointer-events-none" />
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onTransferPrimary(file);
              }}
              className={`p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 ${
                isLocal ? 'hover:text-indigo-300' : 'hover:text-sky-300'
              } transition-colors cursor-pointer flex-shrink-0`}
              title={
                isLocal
                  ? file.is_dir
                    ? t('upload_folder')
                    : t('upload_to_remote')
                  : file.is_dir
                    ? t('download_folder')
                    : t('download_file')
              }
            >
              {isLocal ? (
                <UploadCloud className="w-3.5 h-3.5" />
              ) : (
                <DownloadCloud className="w-3.5 h-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSelectForContextMenu(file);
                onOpenContextMenu({
                  x: e.clientX,
                  y: e.clientY,
                  file,
                  isLocal,
                });
              }}
              className="p-1 w-[22px] h-[22px] flex items-center justify-center rounded hover:bg-slate-700/60 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer flex-shrink-0"
            >
              <MoreVertical className="w-3.5 h-3.5" />
            </button>
          </div>
        </td>
      );
    }
    case 'modified': {
      const w = columnWidths.modified || defaultColumnWidths.modified;
      return (
        <td
          key="modified"
          style={{ width: `${w}px`, maxWidth: `${w}px` }}
          className="py-1.5 px-2 text-slate-500 font-mono text-[11px] whitespace-nowrap overflow-hidden truncate"
        >
          {formatFileTime(file.modified, file.modified_str)}
        </td>
      );
    }
    case 'permissions': {
      const w = columnWidths.permissions || defaultColumnWidths.permissions;
      return (
        <td
          key="permissions"
          style={{ width: `${w}px`, maxWidth: `${w}px` }}
          className="py-1.5 px-2 text-slate-300 font-mono text-[11px] whitespace-nowrap overflow-hidden"
        >
          {formatPermissions(file.permissions, file.is_dir)}
        </td>
      );
    }
    case 'owner': {
      const w = columnWidths.owner || defaultColumnWidths.owner;
      return (
        <td
          key="owner"
          style={{ width: `${w}px`, maxWidth: `${w}px` }}
          className="py-1.5 px-2 text-slate-400 font-mono text-[11px] truncate overflow-hidden"
        >
          {file.owner || '-'}
        </td>
      );
    }
    case 'group': {
      const w = columnWidths.group || defaultColumnWidths.group;
      return (
        <td
          key="group"
          style={{ width: `${w}px`, maxWidth: `${w}px` }}
          className="py-1.5 px-2 text-slate-400 font-mono text-[11px] truncate overflow-hidden"
        >
          {file.group || '-'}
        </td>
      );
    }
  }
};
