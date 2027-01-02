import { SessionGroup, SavedSession } from '../types';
import {
  ENC_V2_PREFIX,
  getCachedCipherForPlaintext,
  getCachedDecryptedSecret,
  hydrateVaultSecretsFromStorage,
  isVaultHydrated,
  vaultEncryptSecret,
} from './vault';
import { UI_TIMINGS } from './timings';
import { getDefaultLocalSessionName } from './localShell';

const STORAGE_KEY_GROUPS = 'atermio_session_groups';
const STORAGE_KEY_SESSIONS = 'atermio_saved_sessions';
const STORAGE_KEY_CUSTOM_DATA_DIR = 'atermio_custom_data_dir';

export const SESSIONS_STORAGE_SYNCED_EVENT = 'atermio_sessions_storage_synced';

export interface DataStorageInfo {
  activeDir: string;
  defaultDir: string;
  customDir: string | null;
  isCustom: boolean;
  sessionsFilePath: string;
  preferencesFilePath: string;
  hasSessionsFile: boolean;
  hasPreferencesFile: boolean;
}

export interface PortableSessionsFile {
  version: number;
  updatedAt: string;
  groups: SessionGroup[];
  sessions: SavedSession[];
}

const ENC_PREFIX = 'enc:v1:';

/**
 * Persistent sensitive credential protection.
 * Prefers Vault AES-256-GCM (`enc:v2:`) via in-memory cache + async background upgrade,
 * falling back to legacy `enc:v1:` only before the Vault finishes its first async encrypt.
 */
export function encryptSecret(secret: string): string {
  if (!secret) return secret;
  if (secret.startsWith(ENC_V2_PREFIX) || secret.startsWith(ENC_PREFIX)) return secret;
  const cachedV2 = getCachedCipherForPlaintext(secret);
  if (cachedV2) return cachedV2;
  // Trigger async Vault encryption in background so next write/hydration uses AES-256-GCM enc:v2:
  void vaultEncryptSecret(secret);
  try {
    const encoded = encodeURIComponent(secret);
    let cipher = '';
    const key = 0x5a;
    for (let i = 0; i < encoded.length; i++) {
      cipher += String.fromCharCode(encoded.charCodeAt(i) ^ (key + (i % 7)));
    }
    return `${ENC_PREFIX}${btoa(cipher)}`;
  } catch {
    return secret;
  }
}

export function decryptSecret(cipherText: string): string {
  if (!cipherText) return cipherText;
  if (cipherText.startsWith(ENC_V2_PREFIX)) {
    const cached = getCachedDecryptedSecret(cipherText);
    return cached !== undefined ? cached : '';
  }
  if (!cipherText.startsWith(ENC_PREFIX)) return cipherText;
  try {
    const rawCipher = atob(cipherText.slice(ENC_PREFIX.length));
    let decoded = '';
    const key = 0x5a;
    for (let i = 0; i < rawCipher.length; i++) {
      decoded += String.fromCharCode(rawCipher.charCodeAt(i) ^ (key + (i % 7)));
    }
    return decodeURIComponent(decoded);
  } catch {
    return cipherText;
  }
}

export function getCustomDataDir(): string {
  return localStorage.getItem(STORAGE_KEY_CUSTOM_DATA_DIR) || '';
}

export function setCustomDataDir(dir: string): void {
  localStorage.setItem(STORAGE_KEY_CUSTOM_DATA_DIR, dir.trim());
}

export const DEFAULT_GROUPS: SessionGroup[] = [
  { id: 'default', name: 'Default Group', isDefault: true, collapsed: false },
  { id: 'linux-servers', name: 'Linux Servers (SSH)', isDefault: false, collapsed: false },
  { id: 'network-devices', name: 'Network Switches (Telnet)', isDefault: false, collapsed: false },
  { id: 'serial-consoles', name: 'Serial Console Direct', isDefault: false, collapsed: false },
];

export const DEFAULT_LOCAL_SAVED_SESSION_ID = 'saved-local-powershell';

export const DEFAULT_SAVED_SESSIONS: SavedSession[] = [
  {
    id: DEFAULT_LOCAL_SAVED_SESSION_ID,
    name: getDefaultLocalSessionName(),
    type: 'local',
    groupId: 'default',
    savedAt: Date.now(),
  },
  {
    id: 'saved-ssh-demo',
    name: 'Demo Linux Server (SSH)',
    type: 'ssh',
    groupId: 'linux-servers',
    host: '192.168.1.100',
    port: 22,
    user: 'root',
    authType: 'password',
    savedAt: Date.now(),
  },
  {
    id: 'saved-switch-demo',
    name: 'Core Switch Console (Serial)',
    type: 'serial',
    groupId: 'serial-consoles',
    serialPort: 'COM1',
    baudRate: 9600,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    savedAt: Date.now(),
  },
];

export function getSavedGroups(): SessionGroup[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_GROUPS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.error('Failed to load groups:', err);
  }
  saveGroups(DEFAULT_GROUPS);
  return DEFAULT_GROUPS;
}

export function saveGroups(groups: SessionGroup[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_GROUPS, JSON.stringify(groups));
    scheduleSessionsMirrorSync();
  } catch (err) {
    console.error('Failed to save groups:', err);
  }
}

export function addGroup(name: string, parentId?: string | null): SessionGroup {
  const groups = getSavedGroups();
  const newGroup: SessionGroup = {
    id: `group-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim() || 'New Group',
    collapsed: false,
    parentId: parentId || null,
  };
  groups.push(newGroup);
  saveGroups(groups);
  return newGroup;
}

export function renameGroup(id: string, newName: string): void {
  const groups = getSavedGroups();
  const idx = groups.findIndex((g) => g.id === id);
  if (idx !== -1) {
    groups[idx].name = newName.trim();
    saveGroups(groups);
  }
}

export function updateGroupColor(id: string, color?: string): void {
  const groups = getSavedGroups();
  const idx = groups.findIndex((g) => g.id === id);
  if (idx !== -1) {
    const trimmed = (color || '').trim();
    if (trimmed) {
      groups[idx].color = trimmed;
    } else {
      delete groups[idx].color;
    }
    saveGroups(groups);
  }
}

export function toggleGroupCollapse(id: string): void {
  const groups = getSavedGroups();
  const idx = groups.findIndex((g) => g.id === id);
  if (idx !== -1) {
    groups[idx].collapsed = !groups[idx].collapsed;
    saveGroups(groups);
  }
}

/**
 * Collects the group ID itself together with all descendant subgroup IDs.
 */
export function getGroupDescendantIds(
  groupId: string,
  allGroups: SessionGroup[] = getSavedGroups()
): Set<string> {
  const result = new Set<string>([groupId]);
  let added = true;
  while (added) {
    added = false;
    for (const g of allGroups) {
      if (g.parentId && result.has(g.parentId) && !result.has(g.id)) {
        result.add(g.id);
        added = true;
      }
    }
  }
  return result;
}

/**
 * Checks whether `groupId` can safely be moved under `targetParentId` (`null` = top-level root)
 * without violating default-group immutability, no-op moves, or creating parent-child cycles.
 */
export function canMoveGroup(
  groupId: string,
  targetParentId: string | null,
  allGroups: SessionGroup[] = getSavedGroups()
): boolean {
  const group = allGroups.find((g) => g.id === groupId);
  if (!group || group.isDefault || group.id === 'default') return false;

  const normalizedTarget = targetParentId || null;
  const currentParent = group.parentId || null;
  if (normalizedTarget === currentParent) return false;

  if (normalizedTarget !== null) {
    if (!allGroups.some((g) => g.id === normalizedTarget)) return false;
    const descendants = getGroupDescendantIds(groupId, allGroups);
    if (descendants.has(normalizedTarget)) return false;
  }

  return true;
}

/**
 * Moves a session group (and its entire subtree) under another group or to top-level root (`null`).
 * Automatically expands the destination parent group so the moved group remains visible.
 */
export function moveGroup(groupId: string, targetParentId: string | null): boolean {
  const groups = getSavedGroups();
  if (!canMoveGroup(groupId, targetParentId, groups)) return false;

  const normalizedTarget = targetParentId || null;
  const idx = groups.findIndex((g) => g.id === groupId);
  if (idx === -1) return false;

  groups[idx] = { ...groups[idx], parentId: normalizedTarget };
  if (normalizedTarget) {
    const parentIdx = groups.findIndex((g) => g.id === normalizedTarget);
    if (parentIdx !== -1 && groups[parentIdx].collapsed) {
      groups[parentIdx] = { ...groups[parentIdx], collapsed: false };
    }
  }
  saveGroups(groups);
  return true;
}

export function deleteGroup(id: string): void {
  const groups = getSavedGroups();
  // Recursively collect group and descendant IDs
  const toDelete = new Set<string>([id]);
  let added = true;
  while (added) {
    added = false;
    for (const g of groups) {
      if (g.parentId && toDelete.has(g.parentId) && !toDelete.has(g.id)) {
        toDelete.add(g.id);
        added = true;
      }
    }
  }

  const remaining = groups.filter((g) => !toDelete.has(g.id));
  saveGroups(remaining);

  // Relocate sessions in deleted groups to default group (preserve raw encrypted secrets untouched)
  const rawSessions = readRawStoredSessions();
  const updated = rawSessions.map((s) => (s.groupId && toDelete.has(s.groupId) ? { ...s, groupId: 'default' } : s));
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(updated));
    scheduleSessionsMirrorSync();
  } catch (err) {
    console.error('Failed to persist sessions:', err);
  }
}

/**
 * Returns full breadcrumb path of nested groups (e.g. Production / Web / Gateway)
 */
export function getGroupFullPath(groupId: string, allGroups: SessionGroup[]): string {
  const groupMap = new Map(allGroups.map((g) => [g.id, g]));
  const names: string[] = [];
  let current: SessionGroup | undefined = groupMap.get(groupId);
  const visited = new Set<string>();

  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    names.unshift(current.name);
    current = current.parentId ? groupMap.get(current.parentId) : undefined;
  }

  return names.join(' / ') || 'Default Group';
}

function readRawStoredSessions(): SavedSession[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SESSIONS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.error('Failed to read raw saved sessions:', err);
  }
  return [];
}

export function getSavedSessions(): SavedSession[] {
  const rawList = readRawStoredSessions();
  if (rawList.length > 0) {
    return rawList.map((s: SavedSession) => ({
      ...s,
      password: s.password ? decryptSecret(s.password) : undefined,
      jumpHostPassword: s.jumpHostPassword ? decryptSecret(s.jumpHostPassword) : undefined,
      proxyPassword: s.proxyPassword ? decryptSecret(s.proxyPassword) : undefined,
    }));
  }
  saveAllSessions(DEFAULT_SAVED_SESSIONS);
  return DEFAULT_SAVED_SESSIONS;
}

/**
 * Resolves the configured default terminal mode for local terminals (`type === 'local'`).
 * Checks the canonical saved local session (`saved-local-powershell`) first, then falls back
 * to the first saved local session carrying an explicit `defaultMode`.
 * Multi-host protocols (SSH / Telnet / Serial) remain strictly per-session.
 */
export function resolveDefaultLocalMode(
  sessions?: SavedSession[]
): SavedSession['defaultMode'] {
  const list = sessions ?? getSavedSessions();
  const primary = list.find(
    (s) => s.id === DEFAULT_LOCAL_SAVED_SESSION_ID && s.type === 'local'
  );
  if (primary?.defaultMode) return primary.defaultMode;
  const fallbackLocal = list.find((s) => s.type === 'local' && s.defaultMode);
  return fallbackLocal?.defaultMode;
}

export function saveAllSessions(sessions: SavedSession[]): void {
  try {
    // Guard against wiping un-hydrated `enc:v2:` secrets if a write occurs before startup vault hydration finishes.
    const rawById = new Map<string, SavedSession>();
    if (!isVaultHydrated()) {
      for (const existing of readRawStoredSessions()) {
        rawById.set(existing.id, existing);
      }
    }
    const secured = sessions.map((s) => {
      const prevRaw = rawById.get(s.id);
      const nextPwd = s.password
        ? encryptSecret(s.password)
        : prevRaw?.password && prevRaw.password.startsWith(ENC_V2_PREFIX)
        ? prevRaw.password
        : undefined;
      const nextJumpPwd = s.jumpHostPassword
        ? encryptSecret(s.jumpHostPassword)
        : prevRaw?.jumpHostPassword && prevRaw.jumpHostPassword.startsWith(ENC_V2_PREFIX)
        ? prevRaw.jumpHostPassword
        : undefined;
      const nextProxyPwd = s.proxyPassword
        ? encryptSecret(s.proxyPassword)
        : prevRaw?.proxyPassword && prevRaw.proxyPassword.startsWith(ENC_V2_PREFIX)
        ? prevRaw.proxyPassword
        : undefined;
      return {
        ...s,
        password: nextPwd,
        jumpHostPassword: nextJumpPwd,
        proxyPassword: nextProxyPwd,
      };
    });
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(secured));
    scheduleSessionsMirrorSync();
  } catch (err) {
    console.error('Failed to persist sessions:', err);
  }
}

export function addSavedSession(session: Omit<SavedSession, 'id' | 'savedAt'>): SavedSession {
  const rawSessions = readRawStoredSessions();
  const base = rawSessions.length > 0 ? rawSessions : DEFAULT_SAVED_SESSIONS;
  const newSession: SavedSession = {
    ...session,
    id: `saved-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    savedAt: Date.now(),
  };
  const securedNew: SavedSession = {
    ...newSession,
    password: newSession.password ? encryptSecret(newSession.password) : undefined,
    jumpHostPassword: newSession.jumpHostPassword ? encryptSecret(newSession.jumpHostPassword) : undefined,
    proxyPassword: newSession.proxyPassword ? encryptSecret(newSession.proxyPassword) : undefined,
  };
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify([...base, securedNew]));
    scheduleSessionsMirrorSync();
  } catch (err) {
    console.error('Failed to persist added session:', err);
  }
  return newSession;
}

export function updateSavedSession(session: SavedSession): void {
  const rawSessions = readRawStoredSessions();
  const idx = rawSessions.findIndex((s) => s.id === session.id);
  if (idx !== -1) {
    const prevRaw = rawSessions[idx];
    const nextPwd = session.password
      ? encryptSecret(session.password)
      : !isVaultHydrated() && prevRaw.password?.startsWith(ENC_V2_PREFIX)
      ? prevRaw.password
      : undefined;
    const nextJumpPwd = session.jumpHostPassword
      ? encryptSecret(session.jumpHostPassword)
      : !isVaultHydrated() && prevRaw.jumpHostPassword?.startsWith(ENC_V2_PREFIX)
      ? prevRaw.jumpHostPassword
      : undefined;
    const nextProxyPwd = session.proxyPassword
      ? encryptSecret(session.proxyPassword)
      : !isVaultHydrated() && prevRaw.proxyPassword?.startsWith(ENC_V2_PREFIX)
      ? prevRaw.proxyPassword
      : undefined;
    rawSessions[idx] = {
      ...session,
      password: nextPwd,
      jumpHostPassword: nextJumpPwd,
      proxyPassword: nextProxyPwd,
      savedAt: Date.now(),
    };
    try {
      localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(rawSessions));
      scheduleSessionsMirrorSync();
    } catch (err) {
      console.error('Failed to persist updated session:', err);
    }
  }
}

export function updateSavedSessionDetectedOs(savedId: string, detectedOs: string): boolean {
  const cleanOs = detectedOs.trim();
  if (!savedId || !cleanOs) return false;
  const rawSessions = readRawStoredSessions();
  const idx = rawSessions.findIndex((s) => s.id === savedId);
  if (idx === -1) return false;
  if (rawSessions[idx].detectedOs === cleanOs) return false;
  rawSessions[idx] = {
    ...rawSessions[idx],
    detectedOs: cleanOs,
  };
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(rawSessions));
    scheduleSessionsMirrorSync();
    return true;
  } catch {
    return false;
  }
}

export function deleteSavedSession(id: string): void {
  const remaining = readRawStoredSessions().filter((s) => s.id !== id);
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(remaining));
    scheduleSessionsMirrorSync();
  } catch (err) {
    console.error('Failed to persist deleted session:', err);
  }
}

export function batchDeleteSavedSessions(ids: string[]): void {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const remaining = readRawStoredSessions().filter((s) => !idSet.has(s.id));
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(remaining));
    scheduleSessionsMirrorSync();
  } catch (err) {
    console.error('Failed to persist batch deleted sessions:', err);
  }
}

export function batchMoveSessionsToGroup(ids: string[], targetGroupId: string): void {
  if (ids.length === 0 || !targetGroupId) return;
  const idSet = new Set(ids);
  const updated = readRawStoredSessions().map((s) =>
    idSet.has(s.id) ? { ...s, groupId: targetGroupId } : s
  );
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(updated));
    scheduleSessionsMirrorSync();
  } catch (err) {
    console.error('Failed to persist batch moved sessions:', err);
  }
}

let sessionsMirrorDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Collects the current saved groups and Vault-encrypted sessions payload (never plaintext passwords)
 * suitable for atomic mirroring to `<active_data_dir>/sessions.json`.
 */
export function collectPortableSessionsSnapshot(): PortableSessionsFile {
  let groups: SessionGroup[] = [];
  try {
    const rawGroups = localStorage.getItem(STORAGE_KEY_GROUPS);
    if (rawGroups) {
      const parsed = JSON.parse(rawGroups);
      if (Array.isArray(parsed)) groups = parsed;
    }
  } catch {
    groups = [];
  }
  const sessions = readRawStoredSessions();
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    groups: groups.length > 0 ? groups : DEFAULT_GROUPS,
    sessions,
  };
}

/**
 * Immediately mirrors saved groups & Vault-encrypted sessions to `<active_data_dir>/sessions.json`.
 */
export async function syncSessionsToDiskMirrorNow(): Promise<string | null> {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return null;
  try {
    const payload = collectPortableSessionsSnapshot();
    const json = JSON.stringify(payload, null, 2);
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('save_portable_sessions_file', { json });
  } catch {
    return null;
  }
}

/**
 * Debounced mirror write so rapid session/group operations coalesce into one atomic disk write.
 */
export function scheduleSessionsMirrorSync(
  delayMs: number = UI_TIMINGS.SESSIONS_MIRROR_DEBOUNCE_MS
): void {
  if (typeof window === 'undefined') return;
  if (sessionsMirrorDebounceTimer) {
    clearTimeout(sessionsMirrorDebounceTimer);
  }
  sessionsMirrorDebounceTimer = setTimeout(() => {
    sessionsMirrorDebounceTimer = null;
    void syncSessionsToDiskMirrorNow();
  }, delayMs);
}

/**
 * Returns active/default persistent data directory metadata from Rust (`sessions.json` + `preferences.json`).
 */
export async function getDataStorageInfo(): Promise<DataStorageInfo | null> {
  if (typeof window === 'undefined') return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const info = await invoke<DataStorageInfo>('get_data_storage_info');
    if (info) {
      setCustomDataDir(info.customDir || '');
    }
    return info;
  } catch {
    return null;
  }
}

/**
 * Persists a custom persistent data directory (or resets to default when `dir` is null/empty).
 */
export async function setCustomDataDirectory(dir: string | null): Promise<DataStorageInfo> {
  const { invoke } = await import('@tauri-apps/api/core');
  const info = await invoke<DataStorageInfo>('set_custom_data_directory', {
    dir: dir && dir.trim() ? dir.trim() : null,
  });
  setCustomDataDir(info.customDir || '');
  return info;
}

/**
 * Opens the native OS folder picker dialog for choosing a custom session & preferences storage directory.
 */
export async function pickCustomDataDirectory(title?: string): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string | null>('pick_directory', { title: title || null });
  } catch {
    return null;
  }
}

/**
 * Loads `<active_data_dir>/sessions.json` from disk, applies groups and Vault-encrypted sessions
 * into localStorage, re-hydrates Vault cache, and notifies listeners to refresh live UI state.
 */
export async function reloadSessionsFromDiskMirror(): Promise<'applied' | 'not_found' | 'invalid'> {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return 'not_found';
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const raw = await invoke<string | null>('load_portable_sessions_file');
    if (!raw || !raw.trim()) return 'not_found';
    const parsed = JSON.parse(raw) as Partial<PortableSessionsFile>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'invalid';

    let appliedAny = false;
    if (Array.isArray(parsed.groups) && parsed.groups.length > 0) {
      localStorage.setItem(STORAGE_KEY_GROUPS, JSON.stringify(parsed.groups));
      appliedAny = true;
    }
    if (Array.isArray(parsed.sessions)) {
      localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(parsed.sessions));
      appliedAny = true;
    }
    if (!appliedAny) return 'invalid';

    await hydrateVaultSecretsFromStorage();
    window.dispatchEvent(new CustomEvent(SESSIONS_STORAGE_SYNCED_EVENT));
    return 'applied';
  } catch {
    return 'invalid';
  }
}

function hasOnlyFactoryDefaultSessions(list: SavedSession[]): boolean {
  if (list.length === 0) return true;
  const defaultIds = new Set(DEFAULT_SAVED_SESSIONS.map((s) => s.id));
  return list.length <= defaultIds.size && list.every((s) => defaultIds.has(s.id));
}

/**
 * Startup hydration & mirror synchronization for `<active_data_dir>/sessions.json`:
 * - If localStorage has no user sessions yet (fresh install or cleared WebView2 cache) and
 *   `<active_data_dir>/sessions.json` exists, restores groups & sessions automatically.
 * - Otherwise ensures `<active_data_dir>/sessions.json` stays mirrored to current state.
 */
export async function initSessionsDiskMirror(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return false;
  try {
    const info = await getDataStorageInfo();
    const localRaw = readRawStoredSessions();
    if (info?.hasSessionsFile && hasOnlyFactoryDefaultSessions(localRaw)) {
      const res = await reloadSessionsFromDiskMirror();
      if (res === 'applied') return true;
    }
    await syncSessionsToDiskMirrorNow();
    return false;
  } catch {
    return false;
  }
}
