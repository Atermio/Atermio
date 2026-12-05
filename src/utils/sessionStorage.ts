import { SessionGroup, SavedSession } from '../types';
import {
  ENC_V2_PREFIX,
  getCachedCipherForPlaintext,
  getCachedDecryptedSecret,
  isVaultHydrated,
  vaultEncryptSecret,
} from './vault';

const STORAGE_KEY_GROUPS = 'aiterminal_session_groups';
const STORAGE_KEY_SESSIONS = 'aiterminal_saved_sessions';
const STORAGE_KEY_CUSTOM_DATA_DIR = 'aiterminal_custom_data_dir';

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

export const DEFAULT_SAVED_SESSIONS: SavedSession[] = [
  {
    id: 'saved-local-powershell',
    name: 'Local Terminal (PowerShell)',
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
    }));
  }
  saveAllSessions(DEFAULT_SAVED_SESSIONS);
  return DEFAULT_SAVED_SESSIONS;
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
      return {
        ...s,
        password: nextPwd,
        jumpHostPassword: nextJumpPwd,
      };
    });
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(secured));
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
  };
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify([...base, securedNew]));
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
    rawSessions[idx] = {
      ...session,
      password: nextPwd,
      jumpHostPassword: nextJumpPwd,
      savedAt: Date.now(),
    };
    try {
      localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(rawSessions));
    } catch (err) {
      console.error('Failed to persist updated session:', err);
    }
  }
}

export function deleteSavedSession(id: string): void {
  const remaining = readRawStoredSessions().filter((s) => s.id !== id);
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(remaining));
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
  } catch (err) {
    console.error('Failed to persist batch moved sessions:', err);
  }
}
