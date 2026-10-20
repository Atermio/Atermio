import { SessionGroup, SavedSession } from '../types';

const STORAGE_KEY_GROUPS = 'aiterminal_session_groups';
const STORAGE_KEY_SESSIONS = 'aiterminal_saved_sessions';

export const DEFAULT_GROUPS: SessionGroup[] = [
  { id: 'default', name: '默认分组', isDefault: true, collapsed: false },
  { id: 'linux-servers', name: 'Linux 服务器 (SSH)', isDefault: false, collapsed: false },
  { id: 'network-devices', name: '网络交换机 (Telnet)', isDefault: false, collapsed: false },
  { id: 'serial-consoles', name: '串口 Console 直连', isDefault: false, collapsed: false },
];

export const DEFAULT_SAVED_SESSIONS: SavedSession[] = [
  {
    id: 'saved-local-powershell',
    name: '本地 PowerShell 控制台',
    type: 'local',
    groupId: 'default',
    savedAt: Date.now(),
  },
  {
    id: 'saved-ssh-demo',
    name: '测试 Linux 服务器 (SSH)',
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
    name: '核心交换机 Console (Serial)',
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
    console.error('加载分组失败:', err);
  }
  saveGroups(DEFAULT_GROUPS);
  return DEFAULT_GROUPS;
}

export function saveGroups(groups: SessionGroup[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_GROUPS, JSON.stringify(groups));
  } catch (err) {
    console.error('保存分组失败:', err);
  }
}

export function addGroup(name: string): SessionGroup {
  const groups = getSavedGroups();
  const newGroup: SessionGroup = {
    id: `group-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim() || '新建分组',
    collapsed: false,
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

export function toggleGroupCollapse(id: string): void {
  const groups = getSavedGroups();
  const idx = groups.findIndex((g) => g.id === id);
  if (idx !== -1) {
    groups[idx].collapsed = !groups[idx].collapsed;
    saveGroups(groups);
  }
}

export function deleteGroup(id: string): void {
  const groups = getSavedGroups().filter((g) => g.id !== id);
  saveGroups(groups);
  // 将该分组下的会话移入默认分组
  const sessions = getSavedSessions();
  const updated = sessions.map((s) => (s.groupId === id ? { ...s, groupId: 'default' } : s));
  saveAllSessions(updated);
}

export function getSavedSessions(): SavedSession[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SESSIONS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.error('加载保存的会话失败:', err);
  }
  saveAllSessions(DEFAULT_SAVED_SESSIONS);
  return DEFAULT_SAVED_SESSIONS;
}

export function saveAllSessions(sessions: SavedSession[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(sessions));
  } catch (err) {
    console.error('持久化会话失败:', err);
  }
}

export function addSavedSession(session: Omit<SavedSession, 'id' | 'savedAt'>): SavedSession {
  const sessions = getSavedSessions();
  const newSession: SavedSession = {
    ...session,
    id: `saved-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    savedAt: Date.now(),
  };
  sessions.push(newSession);
  saveAllSessions(sessions);
  return newSession;
}

export function updateSavedSession(session: SavedSession): void {
  const sessions = getSavedSessions();
  const idx = sessions.findIndex((s) => s.id === session.id);
  if (idx !== -1) {
    sessions[idx] = { ...session, savedAt: Date.now() };
    saveAllSessions(sessions);
  }
}

export function deleteSavedSession(id: string): void {
  const sessions = getSavedSessions().filter((s) => s.id !== id);
  saveAllSessions(sessions);
}
