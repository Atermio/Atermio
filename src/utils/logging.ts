import { invoke } from '@tauri-apps/api/core';

export interface LogFileInfo {
  name: string;
  path: string;
  size_bytes: number;
  modified_ts: number;
}

const STORAGE_KEY_AUTO_LOG = 'aiterminal_auto_log';
const STORAGE_KEY_AUTO_LOG_AI = 'aiterminal_auto_log_ai';
const STORAGE_KEY_LOG_DIR = 'aiterminal_log_dir';

export function isAutoLogEnabled(): boolean {
  const val = localStorage.getItem(STORAGE_KEY_AUTO_LOG);
  return val === null ? true : val === 'true';
}

export function setAutoLogEnabled(enabled: boolean) {
  localStorage.setItem(STORAGE_KEY_AUTO_LOG, String(enabled));
}

export function isAutoLogAiEnabled(): boolean {
  const val = localStorage.getItem(STORAGE_KEY_AUTO_LOG_AI);
  return val === null ? true : val === 'true';
}

export function setAutoLogAiEnabled(enabled: boolean) {
  localStorage.setItem(STORAGE_KEY_AUTO_LOG_AI, String(enabled));
}

export function getCustomLogDir(): string {
  return localStorage.getItem(STORAGE_KEY_LOG_DIR) || '';
}

export function setCustomLogDir(dir: string) {
  localStorage.setItem(STORAGE_KEY_LOG_DIR, dir.trim());
}

export async function getDefaultLogDir(): Promise<string> {
  try {
    return await invoke<string>('get_default_log_dir');
  } catch {
    return 'C:\\Users\\...\\Documents\\AITerminal\\logs';
  }
}

export async function appendSessionLog(
  sessionId: string,
  sessionName: string,
  host?: string,
  content: string = ''
): Promise<void> {
  if (!isAutoLogEnabled() || !content.trim()) return;
  const customDir = getCustomLogDir() || undefined;
  try {
    await invoke('append_session_log', {
      sessionId,
      sessionName,
      host: host || null,
      customDir: customDir || null,
      content,
    });
  } catch (err) {
    console.error('Failed to append session log:', err);
  }
}

export async function listSessionLogs(
  sessionId: string,
  sessionName: string,
  host?: string
): Promise<LogFileInfo[]> {
  const customDir = getCustomLogDir() || undefined;
  try {
    return await invoke<LogFileInfo[]>('list_session_logs', {
      sessionId,
      sessionName,
      host: host || null,
      customDir: customDir || null,
    });
  } catch (err) {
    console.error('Failed to list session logs:', err);
    return [];
  }
}

export async function listAllSessionLogs(): Promise<LogFileInfo[]> {
  const customDir = getCustomLogDir() || undefined;
  try {
    return await invoke<LogFileInfo[]>('list_all_session_logs', {
      customDir: customDir || null,
    });
  } catch (err) {
    console.error('Failed to list all session logs:', err);
    return [];
  }
}

export async function readSessionLogContent(path: string, maxBytes?: number): Promise<string> {
  try {
    return await invoke<string>('read_session_log_content', {
      path,
      maxBytes: maxBytes || null,
    });
  } catch (err) {
    throw new Error(String(err));
  }
}

export async function deleteSessionLog(path: string): Promise<void> {
  try {
    await invoke('delete_session_log', { path });
  } catch (err) {
    throw new Error(String(err));
  }
}

export async function openLogFolder(path?: string): Promise<void> {
  const target = path || getCustomLogDir() || undefined;
  try {
    await invoke('open_log_folder', { path: target || null });
  } catch (err) {
    console.error('Failed to open log folder:', err);
  }
}

export async function pickLogDirectory(): Promise<string | null> {
  try {
    return await invoke<string | null>('pick_log_directory');
  } catch (err) {
    console.error('Failed to pick directory:', err);
    return null;
  }
}
