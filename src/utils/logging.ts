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

import { stripTerminalEscapes } from './terminalColorizer';

export function stripAnsi(text: string): string {
  if (!text) return '';
  // 1. Comprehensive terminal escape code removal (OSC, DEC, CSI, and control characters)
  let res = stripTerminalEscapes(text, false);
  // 2. Extra safety pass for orphaned or corrupted CSI sequences (e.g. 0[0m, 0[1m, 0[01;34m, 0[K, 0[H, 0[2J, 0[?25h, 0[?2004l, [0m, [1;32m)
  // Carefully preserve normal bracketed text such as `[MCP]`, `10[MCP]`, `[AI PROMPT]`, `[MSC v.1929]`, `[INFO]`, `[==== 100%]`.
  res = res
    .replace(/(?:\x00|0)?\[\?\d+(?:;\d+)*[hl]/g, '')
    .replace(/(?:\x00|0)?\[\d+(?:;\d+)*[mKHJABCDfsu](?!\])/g, '')
    .replace(/(?:\x00|0)\[[mKHJ](?![a-zA-Z0-9_\]])/g, '')
    .replace(/\[[KHJ](?![a-zA-Z0-9_\]])/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  return res;
}

export async function appendSessionLog(
  sessionId: string,
  sessionName: string,
  host?: string,
  content: string = ''
): Promise<void> {
  const cleaned = stripAnsi(content);
  if (!isAutoLogEnabled() || !cleaned.trim()) return;
  const customDir = getCustomLogDir() || undefined;
  try {
    await invoke('append_session_log', {
      sessionId,
      sessionName,
      host: host || null,
      customDir: customDir || null,
      content: cleaned,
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
    const raw = await invoke<string>('read_session_log_content', {
      path,
      maxBytes: maxBytes || null,
    });
    return stripAnsi(raw);
  } catch (err) {
    throw new Error(String(err), { cause: err });
  }
}

export async function deleteSessionLog(path: string): Promise<void> {
  try {
    await invoke('delete_session_log', { path });
  } catch (err) {
    throw new Error(String(err), { cause: err });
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
