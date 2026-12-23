export interface RemoteFileInfo {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink: boolean;
  size: number;
  modified: number;
  modified_str?: string | null;
  permissions: string;
  owner: string;
  group: string;
  target?: string | null;
}

export interface RemoteDirectoryResult {
  current_path: string;
  items: RemoteFileInfo[];
}

export interface FtpConfig {
  host: string;
  port?: number;
  user?: string;
  password?: string;
}

export type TransferStatus = 'pending' | 'transferring' | 'paused' | 'completed' | 'error' | 'cancelled';

export interface TransferTask {
  taskId: string;
  sessionId: string;
  remotePath: string;
  localPath: string;
  direction: 'download' | 'upload';
  protocol: 'sftp' | 'scp' | 'ftp';
  transferredBytes: number;
  totalBytes: number;
  speedBps: number;
  percentage: number;
  status: TransferStatus;
  error?: string | null;
  startedAt: number;
  isDir?: boolean;
}

export interface FileContentResult {
  content: string;
  size: number;
  truncated: boolean;
}
