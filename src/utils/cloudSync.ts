import { invoke } from '@tauri-apps/api/core';
import {
  AiSkill,
  CloudBackendType,
  CloudRemoteMetadata,
  CloudSyncConfig,
  CloudSyncHistoryEntry,
  CloudSyncProviderProfile,
  CloudSyncScope,
  CloudSyncTestResult,
  HubRegistrySource,
  JumpServerConfig,
  KbConfig,
  ManagedSshKeyPortable,
  McpServerConfig,
  SavedSession,
  SessionGroup,
  Snippet,
  TotpEntryPortable,
} from '../types';
import {
  decryptSecret,
  encryptSecret,
  getSavedGroups,
  getSavedSessions,
  saveAllSessions,
  saveGroups,
} from './sessionStorage';
import { getSavedAiSkills, saveAiSkills } from './aiSkills';
import { getKbConfig, getSavedMcpServers, saveKbConfig, saveMcpServers } from './aiEcosystem';
import { getSavedJumpServers, saveJumpServers } from './bastionStorage';
import {
  getHubCustomKbs,
  getHubCustomMcps,
  getHubCustomRecipes,
  getHubCustomSkills,
  getHubSources,
  saveHubCustomKbs,
  saveHubCustomMcps,
  saveHubCustomRecipes,
  saveHubCustomSkills,
  saveHubSources,
} from './hubStorage';
import {
  getEmailNotifyConfig,
  getReportTemplates,
  getScheduledTasks,
  getSchedulerGlobalAllowlist,
  saveCustomReportTemplates,
  saveEmailNotifyConfig,
  saveScheduledTasks,
  saveSchedulerGlobalAllowlist,
} from './scheduledTasks';
import {
  exportManagedSshKeysPortable,
  exportTotpPortable,
  importManagedSshKeysPortable,
  importTotpPortable,
} from './vault';
import {
  BackupData,
  applyBackupData,
  createBackupFile,
  parseBackupFile,
} from './backup';
import {
  PortablePreferences,
  applyPortableAiConfig,
  applyPortablePreferences,
  collectPortableAiConfig,
  collectPortablePreferences,
  mergePortablePreferences,
} from './preferencesSync';

const STORAGE_KEY_CLOUD_SYNC = 'atermio_cloud_sync_config';
const STORAGE_KEY_CLOUD_HISTORY = 'atermio_cloud_sync_history';
const STORAGE_KEY_DEVICE_ID = 'atermio_sync_device_id';

export interface CloudSnapshotData extends BackupData {
  preferences?: PortablePreferences;
}

export interface CloudSyncConflictPreview {
  localRevision: string;
  remoteMetadata: CloudRemoteMetadata;
  localCounts: {
    sessions: number;
    groups: number;
    snippets: number;
    skills: number;
    mcpServers: number;
  };
  remoteData: CloudSnapshotData;
}

export type CloudSyncActionResult =
  | {
      status: 'synced';
      direction: 'push' | 'pull' | 'merge' | 'noop';
      revision: string;
      etag?: string;
      uploadedAt?: string;
      message: string;
    }
  | {
      status: 'conflict';
      conflict: CloudSyncConflictPreview;
    };

export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(STORAGE_KEY_DEVICE_ID);
    if (existing && existing.trim()) return existing;
    const generated = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    localStorage.setItem(STORAGE_KEY_DEVICE_ID, generated);
    return generated;
  } catch {
    return `dev-${Math.random().toString(36).slice(2, 10)}`;
  }
}

const ALL_CLOUD_BACKENDS: CloudBackendType[] = [
  'webdav',
  's3',
  'git',
  'github_gist',
  'dropbox',
  'onedrive',
  'google_drive',
  'http_json',
];

function isValidCloudBackendType(val: unknown): val is CloudBackendType {
  return typeof val === 'string' && (ALL_CLOUD_BACKENDS as string[]).includes(val);
}

export function getDefaultProviderProfile(backend: CloudBackendType): CloudSyncProviderProfile {
  const defaultAuthType: CloudSyncProviderProfile['authType'] =
    backend === 'webdav'
      ? 'basic'
      : backend === 's3' || backend === 'http_json'
      ? 'none'
      : 'bearer';
  return {
    endpoint: '',
    namespace: 'default',
    authType: defaultAuthType,
    username: '',
    password: '',
    token: '',
    s3Bucket: '',
    s3Region: 'us-east-1',
    s3AccessKeyId: '',
    s3SecretAccessKey: '',
    s3SessionToken: '',
    gitRepository: '',
    gitBranch: 'main',
    gistId: '',
    customHeadersText: '',
    lastSyncedAt: undefined,
    lastRemoteEtag: undefined,
    lastSyncedRevision: undefined,
    lastSyncDirection: undefined,
  };
}

function extractProviderProfile(
  src: Partial<CloudSyncProviderProfile>,
  backend: CloudBackendType
): CloudSyncProviderProfile {
  const base = getDefaultProviderProfile(backend);
  return {
    endpoint: typeof src.endpoint === 'string' ? src.endpoint : base.endpoint,
    namespace: typeof src.namespace === 'string' ? src.namespace : base.namespace,
    authType:
      src.authType === 'none' || src.authType === 'basic' || src.authType === 'bearer'
        ? src.authType
        : base.authType,
    username: typeof src.username === 'string' ? src.username : base.username,
    password: typeof src.password === 'string' ? src.password : base.password,
    token: typeof src.token === 'string' ? src.token : base.token,
    s3Bucket: typeof src.s3Bucket === 'string' ? src.s3Bucket : base.s3Bucket,
    s3Region: typeof src.s3Region === 'string' ? src.s3Region : base.s3Region,
    s3AccessKeyId: typeof src.s3AccessKeyId === 'string' ? src.s3AccessKeyId : base.s3AccessKeyId,
    s3SecretAccessKey:
      typeof src.s3SecretAccessKey === 'string' ? src.s3SecretAccessKey : base.s3SecretAccessKey,
    s3SessionToken:
      typeof src.s3SessionToken === 'string' ? src.s3SessionToken : base.s3SessionToken,
    gitRepository: typeof src.gitRepository === 'string' ? src.gitRepository : base.gitRepository,
    gitBranch: typeof src.gitBranch === 'string' ? src.gitBranch : base.gitBranch,
    gistId: typeof src.gistId === 'string' ? src.gistId : base.gistId,
    customHeadersText:
      typeof src.customHeadersText === 'string' ? src.customHeadersText : base.customHeadersText,
    lastSyncedAt: typeof src.lastSyncedAt === 'number' ? src.lastSyncedAt : undefined,
    lastRemoteEtag: typeof src.lastRemoteEtag === 'string' ? src.lastRemoteEtag : undefined,
    lastSyncedRevision:
      typeof src.lastSyncedRevision === 'string' ? src.lastSyncedRevision : undefined,
    lastSyncDirection:
      src.lastSyncDirection === 'push' ||
      src.lastSyncDirection === 'pull' ||
      src.lastSyncDirection === 'merge' ||
      src.lastSyncDirection === 'noop'
        ? src.lastSyncDirection
        : undefined,
  };
}

function decryptProviderProfile(
  raw: Partial<CloudSyncProviderProfile>,
  backend: CloudBackendType
): CloudSyncProviderProfile {
  const p = extractProviderProfile(raw, backend);
  return {
    ...p,
    password: p.password ? decryptSecret(p.password) : '',
    token: p.token ? decryptSecret(p.token) : '',
    s3SecretAccessKey: p.s3SecretAccessKey ? decryptSecret(p.s3SecretAccessKey) : '',
    s3SessionToken: p.s3SessionToken ? decryptSecret(p.s3SessionToken) : '',
  };
}

function encryptProviderProfile(
  profile: CloudSyncProviderProfile,
  backend: CloudBackendType
): CloudSyncProviderProfile {
  const p = extractProviderProfile(profile, backend);
  return {
    ...p,
    password: p.password ? encryptSecret(p.password) : '',
    token: p.token ? encryptSecret(p.token) : '',
    s3SecretAccessKey: p.s3SecretAccessKey ? encryptSecret(p.s3SecretAccessKey) : '',
    s3SessionToken: p.s3SessionToken ? encryptSecret(p.s3SessionToken) : '',
  };
}

/**
 * Switches the active cloud backend while saving the outgoing provider's fields & sync cursor
 * into `config.profiles[prevBackend]` and hydrating the incoming provider from its isolated profile.
 */
export function switchCloudSyncBackend(
  config: CloudSyncConfig,
  nextBackend: CloudBackendType
): CloudSyncConfig {
  if (config.backendType === nextBackend) return config;
  const currentProfile = extractProviderProfile(config, config.backendType);
  const nextProfiles: Partial<Record<CloudBackendType, CloudSyncProviderProfile>> = {
    ...(config.profiles || {}),
    [config.backendType]: currentProfile,
  };
  const targetProfile = nextProfiles[nextBackend]
    ? extractProviderProfile(nextProfiles[nextBackend]!, nextBackend)
    : getDefaultProviderProfile(nextBackend);
  nextProfiles[nextBackend] = targetProfile;
  return {
    ...config,
    backendType: nextBackend,
    ...targetProfile,
    profiles: nextProfiles,
  };
}

export function getDefaultCloudSyncConfig(): CloudSyncConfig {
  const webdavProfile = getDefaultProviderProfile('webdav');
  return {
    enabled: false,
    backendType: 'webdav',
    ...webdavProfile,
    syncPassword: '',
    encryptSnapshot: true,
    autoSyncIntervalMinutes: 0,
    scope: {
      sessions: true,
      snippets: true,
      skills: true,
      kbConfig: true,
      mcpServers: true,
      preferences: true,
      totpEntries: true,
      managedKeys: true,
      bastionProviders: true,
      hubSources: true,
      scheduledTasks: true,
    },
    deviceId: getOrCreateDeviceId(),
    profiles: {
      webdav: webdavProfile,
    },
  };
}

export function getCloudSyncConfig(): CloudSyncConfig {
  const defaults = getDefaultCloudSyncConfig();
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CLOUD_SYNC);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const activeBackend: CloudBackendType = isValidCloudBackendType(parsed?.backendType)
      ? parsed.backendType
      : defaults.backendType;

    const decryptedProfiles: Partial<Record<CloudBackendType, CloudSyncProviderProfile>> = {};
    if (parsed?.profiles && typeof parsed.profiles === 'object' && !Array.isArray(parsed.profiles)) {
      for (const [k, v] of Object.entries(parsed.profiles)) {
        if (isValidCloudBackendType(k) && v && typeof v === 'object') {
          decryptedProfiles[k] = decryptProviderProfile(
            v as Partial<CloudSyncProviderProfile>,
            k
          );
        }
      }
    }

    // Legacy flat migration or hydration of active backend
    const activeProfile =
      decryptedProfiles[activeBackend] ||
      decryptProviderProfile(parsed as Partial<CloudSyncProviderProfile>, activeBackend);
    decryptedProfiles[activeBackend] = activeProfile;

    return {
      ...defaults,
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
      backendType: activeBackend,
      ...activeProfile,
      syncPassword: parsed.syncPassword ? decryptSecret(parsed.syncPassword) : '',
      encryptSnapshot:
        typeof parsed.encryptSnapshot === 'boolean'
          ? parsed.encryptSnapshot
          : defaults.encryptSnapshot,
      autoSyncIntervalMinutes:
        typeof parsed.autoSyncIntervalMinutes === 'number'
          ? parsed.autoSyncIntervalMinutes
          : defaults.autoSyncIntervalMinutes,
      scope: { ...defaults.scope, ...(parsed.scope || {}) },
      deviceId: parsed.deviceId || defaults.deviceId,
      profiles: decryptedProfiles,
    };
  } catch {
    return defaults;
  }
}

export function saveCloudSyncConfig(config: CloudSyncConfig): void {
  try {
    const activeProfile = extractProviderProfile(config, config.backendType);
    const mergedProfiles: Partial<Record<CloudBackendType, CloudSyncProviderProfile>> = {
      ...(config.profiles || {}),
      [config.backendType]: activeProfile,
    };
    const encryptedProfiles: Partial<Record<CloudBackendType, CloudSyncProviderProfile>> = {};
    for (const [k, v] of Object.entries(mergedProfiles)) {
      if (isValidCloudBackendType(k) && v) {
        encryptedProfiles[k] = encryptProviderProfile(v, k);
      }
    }
    const encryptedActive = encryptedProfiles[config.backendType]!;
    const secured: CloudSyncConfig = {
      ...config,
      ...encryptedActive,
      syncPassword: config.syncPassword ? encryptSecret(config.syncPassword) : '',
      profiles: encryptedProfiles,
    };
    localStorage.setItem(STORAGE_KEY_CLOUD_SYNC, JSON.stringify(secured));
  } catch (err) {
    console.error('Failed to save cloud sync config:', err);
  }
}

export function getCloudSyncHistory(): CloudSyncHistoryEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CLOUD_HISTORY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendCloudSyncHistory(entry: Omit<CloudSyncHistoryEntry, 'id' | 'timestamp'>): void {
  try {
    const list = getCloudSyncHistory();
    const next: CloudSyncHistoryEntry = {
      ...entry,
      id: `sync-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
    };
    const trimmed = [next, ...list].slice(0, 30);
    localStorage.setItem(STORAGE_KEY_CLOUD_HISTORY, JSON.stringify(trimmed));
  } catch (err) {
    console.error('Failed to record cloud sync history:', err);
  }
}

function parseCustomHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function toBackendPayloadConfig(config: CloudSyncConfig) {
  const b = config.backendType;
  const usesEndpoint = b === 'webdav' || b === 's3' || b === 'git' || b === 'http_json';
  const usesBasicOrBearer = b === 'webdav' || b === 'http_json';
  const usesToken =
    b === 'git' ||
    b === 'github_gist' ||
    b === 'dropbox' ||
    b === 'onedrive' ||
    b === 'google_drive' ||
    (usesBasicOrBearer && config.authType === 'bearer');
  const usesBasicCreds = usesBasicOrBearer && config.authType === 'basic';
  const usesS3 = b === 's3';
  const usesGit = b === 'git';
  const usesGist = b === 'github_gist';
  const usesCustomHeaders = b === 'webdav' || b === 'http_json';

  return {
    backendType: b,
    endpoint: usesEndpoint ? config.endpoint.trim() : '',
    namespace: config.namespace.trim() || 'default',
    authType: usesBasicOrBearer ? config.authType : usesToken ? 'bearer' : 'none',
    username: usesBasicCreds ? config.username.trim() : '',
    password: usesBasicCreds ? config.password : '',
    token: usesToken ? config.token.trim() : '',
    s3Bucket: usesS3 ? config.s3Bucket.trim() : '',
    s3Region: usesS3 ? config.s3Region.trim() || 'us-east-1' : '',
    s3AccessKeyId: usesS3 ? config.s3AccessKeyId.trim() : '',
    s3SecretAccessKey: usesS3 ? config.s3SecretAccessKey.trim() : '',
    s3SessionToken: usesS3 ? config.s3SessionToken.trim() : '',
    gitRepository: usesGit ? config.gitRepository.trim() : '',
    gitBranch: usesGit ? config.gitBranch.trim() || 'main' : '',
    gistId: usesGist ? config.gistId.trim() : '',
    customHeaders: usesCustomHeaders ? parseCustomHeaders(config.customHeadersText) : {},
  };
}

export function collectScopedSnapshotData(scope: CloudSyncScope): CloudSnapshotData {
  const sessions: SavedSession[] = scope.sessions ? getSavedSessions() : [];
  const groups: SessionGroup[] = scope.sessions ? getSavedGroups() : [];
  let snippets: Snippet[] = [];
  if (scope.snippets) {
    try {
      const raw = localStorage.getItem('atermio_snippets');
      if (raw) snippets = JSON.parse(raw);
    } catch {
      snippets = [];
    }
  }
  const skills: AiSkill[] | undefined = scope.skills ? getSavedAiSkills() : undefined;
  const kbConfig: KbConfig | undefined = scope.kbConfig ? getKbConfig() : undefined;
  const mcpServers: McpServerConfig[] | undefined = scope.mcpServers
    ? getSavedMcpServers()
    : undefined;
  const preferences = scope.preferences ? collectPortablePreferences() : undefined;
  const { aiConfig, aiProviderProfiles } = scope.preferences
    ? collectPortableAiConfig(false)
    : { aiConfig: undefined, aiProviderProfiles: undefined };

  const includeSched = scope.scheduledTasks !== false;
  const scheduledTasks = includeSched ? getScheduledTasks() : [];
  const customTemplates = includeSched ? getReportTemplates().filter((tp) => !tp.builtin) : [];
  const emailNotifyConfig = includeSched ? getEmailNotifyConfig(false) : undefined;
  const schedulerGlobalAllowlist = includeSched ? getSchedulerGlobalAllowlist() : [];
  const hasEmailCfg = Boolean(emailNotifyConfig && (emailNotifyConfig.smtpHost || emailNotifyConfig.enabled));

  const includeHub = scope.hubSources !== false;
  const hubSkillOverrides = includeHub ? getHubCustomSkills() : {};
  const hubMcpOverrides = includeHub ? getHubCustomMcps() : {};
  const hubRecipeOverrides = includeHub ? getHubCustomRecipes() : {};
  const hubKbOverrides = includeHub ? getHubCustomKbs() : {};

  return {
    sessions,
    groups,
    snippets,
    skills,
    kbConfig,
    mcpServers,
    bastionProviders: scope.bastionProviders !== false ? getSavedJumpServers() : undefined,
    hubSources: includeHub ? getHubSources() : undefined,
    hubSkillOverrides: Object.keys(hubSkillOverrides).length > 0 ? hubSkillOverrides : undefined,
    hubMcpOverrides: Object.keys(hubMcpOverrides).length > 0 ? hubMcpOverrides : undefined,
    hubRecipeOverrides: Object.keys(hubRecipeOverrides).length > 0 ? hubRecipeOverrides : undefined,
    hubKbOverrides: Object.keys(hubKbOverrides).length > 0 ? hubKbOverrides : undefined,
    scheduledTasks: scheduledTasks.length > 0 ? scheduledTasks : undefined,
    reportTemplates: customTemplates.length > 0 ? customTemplates : undefined,
    emailNotifyConfig: hasEmailCfg ? emailNotifyConfig : undefined,
    schedulerGlobalAllowlist:
      schedulerGlobalAllowlist.length > 0 ? schedulerGlobalAllowlist : undefined,
    preferences,
    aiConfig,
    aiProviderProfiles,
  };
}

/**
 * Collects full cross-platform snapshot including Vault-decrypted 2FA entries, Managed SSH Keys,
 * and AI provider API keys (strictly only when `allowEncryptedSecrets` is true so sensitive
 * credentials are never uploaded plaintext).
 */
export async function collectScopedSnapshotDataAsync(
  scope: CloudSyncScope,
  allowEncryptedSecrets: boolean
): Promise<CloudSnapshotData> {
  const base = collectScopedSnapshotData(scope);
  if (!allowEncryptedSecrets) {
    return base;
  }
  const [totpEntries, managedKeys] = await Promise.all([
    scope.totpEntries !== false ? exportTotpPortable() : Promise.resolve([]),
    scope.managedKeys !== false ? exportManagedSshKeysPortable() : Promise.resolve([]),
  ]);
  const { aiConfig, aiProviderProfiles } = scope.preferences
    ? collectPortableAiConfig(true)
    : { aiConfig: undefined, aiProviderProfiles: undefined };
  const emailWithSecret =
    scope.scheduledTasks !== false ? getEmailNotifyConfig(true) : undefined;
  const hasEmailWithSecret = Boolean(
    emailWithSecret && (emailWithSecret.smtpHost || emailWithSecret.enabled)
  );
  return {
    ...base,
    totpEntries: totpEntries.length > 0 ? totpEntries : undefined,
    managedKeys: managedKeys.length > 0 ? managedKeys : undefined,
    emailNotifyConfig: hasEmailWithSecret ? emailWithSecret : base.emailNotifyConfig,
    aiConfig,
    aiProviderProfiles,
  };
}

export async function computeSnapshotRevision(data: CloudSnapshotData): Promise<string> {
  const json = JSON.stringify(data);
  const bytes = new TextEncoder().encode(json);
  const digest = await window.crypto.subtle.digest('SHA-256', bytes);
  const arr = Array.from(new Uint8Array(digest));
  return arr
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 24);
}

function summarizeSnapshot(data: CloudSnapshotData) {
  return {
    sessionsCount: data.sessions?.length || 0,
    groupsCount: data.groups?.length || 0,
    snippetsCount: data.snippets?.length || 0,
    skillsCount: data.skills?.length || 0,
    mcpCount: data.mcpServers?.length || 0,
  };
}

export function applyScopedSnapshotData(
  snapshot: CloudSnapshotData,
  scope: CloudSyncScope,
  mode: 'merge' | 'overwrite'
): void {
  const filtered: BackupData = {
    sessions: scope.sessions ? snapshot.sessions || [] : getSavedSessions(),
    groups: scope.sessions ? snapshot.groups || [] : getSavedGroups(),
    snippets: scope.snippets
      ? snapshot.snippets || []
      : (() => {
          try {
            return JSON.parse(localStorage.getItem('atermio_snippets') || '[]');
          } catch {
            return [];
          }
        })(),
    skills: scope.skills ? snapshot.skills : undefined,
    kbConfig: scope.kbConfig ? snapshot.kbConfig : undefined,
    mcpServers: scope.mcpServers ? snapshot.mcpServers : undefined,
    totpEntries: scope.totpEntries !== false ? snapshot.totpEntries : undefined,
    managedKeys: scope.managedKeys !== false ? snapshot.managedKeys : undefined,
    bastionProviders: scope.bastionProviders !== false ? snapshot.bastionProviders : undefined,
    hubSources: scope.hubSources !== false ? snapshot.hubSources : undefined,
    hubSkillOverrides: scope.hubSources !== false ? snapshot.hubSkillOverrides : undefined,
    hubMcpOverrides: scope.hubSources !== false ? snapshot.hubMcpOverrides : undefined,
    hubRecipeOverrides: scope.hubSources !== false ? snapshot.hubRecipeOverrides : undefined,
    hubKbOverrides: scope.hubSources !== false ? snapshot.hubKbOverrides : undefined,
    scheduledTasks: scope.scheduledTasks !== false ? snapshot.scheduledTasks : undefined,
    reportTemplates: scope.scheduledTasks !== false ? snapshot.reportTemplates : undefined,
    emailNotifyConfig: scope.scheduledTasks !== false ? snapshot.emailNotifyConfig : undefined,
    schedulerGlobalAllowlist:
      scope.scheduledTasks !== false ? snapshot.schedulerGlobalAllowlist : undefined,
    preferences: scope.preferences ? snapshot.preferences : undefined,
    aiConfig: scope.preferences ? snapshot.aiConfig : undefined,
    aiProviderProfiles: scope.preferences ? snapshot.aiProviderProfiles : undefined,
  };

  applyBackupData(filtered, mode);
}

export function mergeCloudSnapshots(
  local: CloudSnapshotData,
  remote: CloudSnapshotData
): CloudSnapshotData {
  const sessionMap = new Map<string, SavedSession>();
  for (const s of remote.sessions || []) sessionMap.set(s.id, s);
  for (const s of local.sessions || []) {
    const existing = sessionMap.get(s.id);
    if (!existing || (s.savedAt || 0) >= (existing.savedAt || 0)) {
      sessionMap.set(s.id, s);
    }
  }

  const groupMap = new Map<string, SessionGroup>();
  for (const g of remote.groups || []) groupMap.set(g.id, g);
  for (const g of local.groups || []) groupMap.set(g.id, g);

  const snippetMap = new Map<string, Snippet>();
  for (const sn of remote.snippets || []) snippetMap.set(sn.id, sn);
  for (const sn of local.snippets || []) snippetMap.set(sn.id, sn);

  const skillMap = new Map<string, AiSkill>();
  for (const sk of remote.skills || []) skillMap.set(sk.id, sk);
  for (const sk of local.skills || []) skillMap.set(sk.id, sk);

  const mcpMap = new Map<string, McpServerConfig>();
  for (const m of remote.mcpServers || []) mcpMap.set(m.id, m);
  for (const m of local.mcpServers || []) mcpMap.set(m.id, m);

  const totpMap = new Map<string, TotpEntryPortable>();
  for (const t of remote.totpEntries || []) totpMap.set(t.id, t);
  for (const t of local.totpEntries || []) {
    const ex = totpMap.get(t.id);
    if (!ex || (t.updatedAt || 0) >= (ex.updatedAt || 0)) totpMap.set(t.id, t);
  }

  const keyMap = new Map<string, ManagedSshKeyPortable>();
  for (const k of remote.managedKeys || []) keyMap.set(k.id, k);
  for (const k of local.managedKeys || []) {
    const ex = keyMap.get(k.id);
    if (!ex || (k.updatedAt || 0) >= (ex.updatedAt || 0)) keyMap.set(k.id, k);
  }

  const bastionMap = new Map<string, JumpServerConfig>();
  for (const b of remote.bastionProviders || []) bastionMap.set(b.id, b);
  for (const b of local.bastionProviders || []) bastionMap.set(b.id, b);

  const hubMap = new Map<string, HubRegistrySource>();
  for (const h of remote.hubSources || []) hubMap.set(h.id, h);
  for (const h of local.hubSources || []) hubMap.set(h.id, h);

  const taskMap = new Map<string, NonNullable<CloudSnapshotData['scheduledTasks']>[number]>();
  for (const t of remote.scheduledTasks || []) taskMap.set(t.id, t);
  for (const t of local.scheduledTasks || []) {
    const ex = taskMap.get(t.id);
    if (!ex || (t.updatedAtMs || 0) >= (ex.updatedAtMs || 0)) taskMap.set(t.id, t);
  }

  const tplMap = new Map<string, NonNullable<CloudSnapshotData['reportTemplates']>[number]>();
  for (const tp of remote.reportTemplates || []) if (!tp.builtin) tplMap.set(tp.id, tp);
  for (const tp of local.reportTemplates || []) {
    if (tp.builtin) continue;
    const ex = tplMap.get(tp.id);
    if (!ex || (tp.updatedAtMs || 0) >= (ex.updatedAtMs || 0)) tplMap.set(tp.id, tp);
  }

  const mergedEmailConfig =
    local.emailNotifyConfig || remote.emailNotifyConfig
      ? {
          ...(remote.emailNotifyConfig || {}),
          ...(local.emailNotifyConfig || {}),
          password: local.emailNotifyConfig?.password
            ? local.emailNotifyConfig.password
            : remote.emailNotifyConfig?.password || '',
        }
      : undefined;

  const mergedKb: KbConfig | undefined =
    local.kbConfig || remote.kbConfig
      ? {
          enabled: local.kbConfig?.enabled ?? remote.kbConfig?.enabled ?? false,
          sources: Array.from(
            new Set([...(remote.kbConfig?.sources || []), ...(local.kbConfig?.sources || [])])
          ),
        }
      : undefined;

  const mergedPreferences =
    local.preferences || remote.preferences
      ? mergePortablePreferences(local.preferences, remote.preferences)
      : undefined;

  const mergedAiConfig =
    local.aiConfig || remote.aiConfig
      ? {
          ...(remote.aiConfig || {}),
          ...(local.aiConfig || {}),
          apiKey: local.aiConfig?.apiKey?.trim()
            ? local.aiConfig.apiKey
            : remote.aiConfig?.apiKey || '',
        }
      : undefined;

  const mergedAiProfiles =
    local.aiProviderProfiles || remote.aiProviderProfiles
      ? (() => {
          const out = { ...(remote.aiProviderProfiles || {}) };
          for (const [id, loc] of Object.entries(local.aiProviderProfiles || {})) {
            const rem = out[id];
            out[id] = {
              ...(rem || {}),
              ...loc,
              apiKey: loc.apiKey?.trim() ? loc.apiKey : rem?.apiKey || '',
            };
          }
          return out;
        })()
      : undefined;

  return {
    sessions: Array.from(sessionMap.values()),
    groups: Array.from(groupMap.values()),
    snippets: Array.from(snippetMap.values()),
    skills: skillMap.size > 0 ? Array.from(skillMap.values()) : undefined,
    kbConfig: mergedKb,
    mcpServers: mcpMap.size > 0 ? Array.from(mcpMap.values()) : undefined,
    totpEntries: totpMap.size > 0 ? Array.from(totpMap.values()) : undefined,
    managedKeys: keyMap.size > 0 ? Array.from(keyMap.values()) : undefined,
    bastionProviders: bastionMap.size > 0 ? Array.from(bastionMap.values()) : undefined,
    hubSources: hubMap.size > 0 ? Array.from(hubMap.values()) : undefined,
    hubSkillOverrides: (() => {
      const mergedMap = { ...(remote.hubSkillOverrides || {}), ...(local.hubSkillOverrides || {}) };
      return Object.keys(mergedMap).length > 0 ? mergedMap : undefined;
    })(),
    hubMcpOverrides: (() => {
      const mergedMap = { ...(remote.hubMcpOverrides || {}), ...(local.hubMcpOverrides || {}) };
      return Object.keys(mergedMap).length > 0 ? mergedMap : undefined;
    })(),
    hubRecipeOverrides: (() => {
      const mergedMap = { ...(remote.hubRecipeOverrides || {}), ...(local.hubRecipeOverrides || {}) };
      return Object.keys(mergedMap).length > 0 ? mergedMap : undefined;
    })(),
    hubKbOverrides: (() => {
      const mergedMap = { ...(remote.hubKbOverrides || {}), ...(local.hubKbOverrides || {}) };
      return Object.keys(mergedMap).length > 0 ? mergedMap : undefined;
    })(),
    scheduledTasks: taskMap.size > 0 ? Array.from(taskMap.values()) : undefined,
    reportTemplates: tplMap.size > 0 ? Array.from(tplMap.values()) : undefined,
    emailNotifyConfig: mergedEmailConfig as CloudSnapshotData['emailNotifyConfig'],
    schedulerGlobalAllowlist: (() => {
      const mergedRules = Array.from(
        new Set([...(remote.schedulerGlobalAllowlist || []), ...(local.schedulerGlobalAllowlist || [])])
      );
      return mergedRules.length > 0 ? mergedRules : undefined;
    })(),
    preferences: mergedPreferences,
    aiConfig: mergedAiConfig as CloudSnapshotData['aiConfig'],
    aiProviderProfiles: mergedAiProfiles,
  };
}

export async function testCloudSyncConnection(
  config: CloudSyncConfig
): Promise<CloudSyncTestResult> {
  const res = await invoke<CloudSyncTestResult>('cloud_sync_test_connection', {
    config: toBackendPayloadConfig(config),
  });
  appendCloudSyncHistory({
    backendType: config.backendType,
    action: 'test',
    status: res.ok ? 'success' : 'error',
    message: res.message,
    revision: res.metadata?.revision || undefined,
  });
  return res;
}

export async function createCloudSyncGist(token: string, namespace: string): Promise<string> {
  return await invoke<string>('cloud_sync_create_gist', {
    token: token.trim(),
    namespace: namespace.trim() || 'default',
  });
}

async function encodeSnapshotEnvelope(
  data: CloudSnapshotData,
  config: CloudSyncConfig
): Promise<string> {
  if (config.encryptSnapshot) {
    if (!config.syncPassword || config.syncPassword.trim().length < 6) {
      throw new Error('SYNC_PASSWORD_TOO_SHORT');
    }
    return await createBackupFile(data, config.syncPassword);
  }
  return await createBackupFile(data);
}

async function decodeSnapshotEnvelope(
  content: string,
  config: CloudSyncConfig
): Promise<CloudSnapshotData> {
  return (await parseBackupFile(content, config.syncPassword || undefined)) as CloudSnapshotData;
}

export async function pushSnapshotToCloud(
  config: CloudSyncConfig,
  options: { force?: boolean; customData?: CloudSnapshotData } = {}
): Promise<CloudSyncActionResult> {
  const data =
    options.customData ||
    (await collectScopedSnapshotDataAsync(config.scope, Boolean(config.encryptSnapshot)));
  const revision = await computeSnapshotRevision(data);
  const content = await encodeSnapshotEnvelope(data, config);

  const writeRes = await invoke<{ revision: string; etag?: string | null; uploadedAt: string }>(
    'cloud_sync_upload_snapshot',
    {
      config: toBackendPayloadConfig(config),
      payload: {
        content,
        revision,
        deviceId: config.deviceId,
        encrypted: config.encryptSnapshot,
        previousEtag: options.force ? null : config.lastRemoteEtag || null,
        force: Boolean(options.force),
        summary: summarizeSnapshot(data),
      },
    }
  );

  const updated: CloudSyncConfig = {
    ...config,
    lastSyncedAt: Date.now(),
    lastRemoteEtag: writeRes.etag || config.lastRemoteEtag,
    lastSyncedRevision: revision,
    lastSyncDirection: options.customData ? 'merge' : 'push',
  };
  saveCloudSyncConfig(updated);

  appendCloudSyncHistory({
    backendType: config.backendType,
    action: options.customData ? 'merge' : 'push',
    status: 'success',
    message: `Uploaded snapshot (${data.sessions.length} sessions)`,
    revision,
  });

  return {
    status: 'synced',
    direction: options.customData ? 'merge' : 'push',
    revision,
    etag: writeRes.etag || undefined,
    uploadedAt: writeRes.uploadedAt,
    message: 'Uploaded snapshot to cloud',
  };
}

export async function pullSnapshotFromCloud(
  config: CloudSyncConfig,
  mode: 'merge' | 'overwrite' = 'merge'
): Promise<CloudSyncActionResult> {
  const downloaded = await invoke<{ content: string; metadata: CloudRemoteMetadata }>(
    'cloud_sync_download_snapshot',
    {
      config: toBackendPayloadConfig(config),
    }
  );
  const remoteData = await decodeSnapshotEnvelope(downloaded.content, config);
  applyScopedSnapshotData(remoteData, config.scope, mode);
  if (config.scope.totpEntries !== false && remoteData.totpEntries?.length) {
    await importTotpPortable(remoteData.totpEntries, mode === 'overwrite').catch((err) =>
      console.warn('Failed importing cloud-synced TOTP entries:', err)
    );
  }
  if (config.scope.managedKeys !== false && remoteData.managedKeys?.length) {
    await importManagedSshKeysPortable(remoteData.managedKeys, mode === 'overwrite').catch((err) =>
      console.warn('Failed importing cloud-synced managed SSH keys:', err)
    );
  }

  const newLocalData = await collectScopedSnapshotDataAsync(
    config.scope,
    Boolean(config.encryptSnapshot)
  );
  const newRevision = await computeSnapshotRevision(newLocalData);

  const updated: CloudSyncConfig = {
    ...config,
    lastSyncedAt: Date.now(),
    lastRemoteEtag: downloaded.metadata.etag || config.lastRemoteEtag,
    lastSyncedRevision: downloaded.metadata.revision || newRevision,
    lastSyncDirection: 'pull',
  };
  saveCloudSyncConfig(updated);

  appendCloudSyncHistory({
    backendType: config.backendType,
    action: 'pull',
    status: 'success',
    message: `Pulled snapshot (${remoteData.sessions?.length || 0} sessions, mode: ${mode})`,
    revision: downloaded.metadata.revision || newRevision,
  });

  return {
    status: 'synced',
    direction: 'pull',
    revision: downloaded.metadata.revision || newRevision,
    etag: downloaded.metadata.etag || undefined,
    uploadedAt: downloaded.metadata.uploadedAt || undefined,
    message: 'Downloaded and applied cloud snapshot',
  };
}

/**
 * Smart bidirectional sync:
 * - Remote missing -> push local
 * - Same revision -> noop
 * - Only local changed -> push local
 * - Only remote changed -> pull remote (overwrite scoped data)
 * - Both changed -> download remote & return conflict preview for user choice
 */
export async function performSmartCloudSync(
  config: CloudSyncConfig
): Promise<CloudSyncActionResult> {
  const localData = await collectScopedSnapshotDataAsync(
    config.scope,
    Boolean(config.encryptSnapshot)
  );
  const localRev = await computeSnapshotRevision(localData);
  const remoteMeta = await invoke<CloudRemoteMetadata>('cloud_sync_fetch_metadata', {
    config: toBackendPayloadConfig(config),
  });

  if (!remoteMeta.exists) {
    return await pushSnapshotToCloud(config, { force: true, customData: localData });
  }

  const remoteRev = remoteMeta.revision || '';
  if (remoteRev && remoteRev === localRev) {
    const updated: CloudSyncConfig = {
      ...config,
      lastSyncedAt: Date.now(),
      lastRemoteEtag: remoteMeta.etag || config.lastRemoteEtag,
      lastSyncedRevision: localRev,
      lastSyncDirection: 'noop',
    };
    saveCloudSyncConfig(updated);
    appendCloudSyncHistory({
      backendType: config.backendType,
      action: 'sync',
      status: 'success',
      message: 'Already up to date',
      revision: localRev,
    });
    return {
      status: 'synced',
      direction: 'noop',
      revision: localRev,
      etag: remoteMeta.etag || undefined,
      uploadedAt: remoteMeta.uploadedAt || undefined,
      message: 'Already up to date',
    };
  }

  const baseRev = config.lastSyncedRevision;
  const localChanged = !baseRev || localRev !== baseRev;
  const remoteChanged = !baseRev || (Boolean(remoteRev) && remoteRev !== baseRev);

  if (localChanged && !remoteChanged) {
    return await pushSnapshotToCloud(config, { force: false, customData: localData });
  }

  if (!localChanged && remoteChanged) {
    return await pullSnapshotFromCloud(config, 'overwrite');
  }

  // Both changed (or first sync with existing remote snapshot): download remote for conflict resolution preview
  const downloaded = await invoke<{ content: string; metadata: CloudRemoteMetadata }>(
    'cloud_sync_download_snapshot',
    {
      config: toBackendPayloadConfig(config),
    }
  );
  const remoteData = await decodeSnapshotEnvelope(downloaded.content, config);

  appendCloudSyncHistory({
    backendType: config.backendType,
    action: 'sync',
    status: 'conflict',
    message: 'Both local and remote changed; waiting for conflict resolution',
    revision: remoteRev || undefined,
  });

  return {
    status: 'conflict',
    conflict: {
      localRevision: localRev,
      remoteMetadata: downloaded.metadata,
      localCounts: {
        sessions: localData.sessions.length,
        groups: localData.groups.length,
        snippets: localData.snippets.length,
        skills: localData.skills?.length || 0,
        mcpServers: localData.mcpServers?.length || 0,
      },
      remoteData,
    },
  };
}

export async function resolveCloudSyncConflict(
  config: CloudSyncConfig,
  conflict: CloudSyncConflictPreview,
  resolution: 'merge' | 'keep_local' | 'use_remote'
): Promise<CloudSyncActionResult> {
  if (resolution === 'keep_local') {
    return await pushSnapshotToCloud(config, { force: true });
  }
  if (resolution === 'use_remote') {
    applyScopedSnapshotData(conflict.remoteData, config.scope, 'overwrite');
    const rev = conflict.remoteMetadata.revision || conflict.localRevision;
    saveCloudSyncConfig({
      ...config,
      lastSyncedAt: Date.now(),
      lastRemoteEtag: conflict.remoteMetadata.etag || config.lastRemoteEtag,
      lastSyncedRevision: rev,
      lastSyncDirection: 'pull',
    });
    appendCloudSyncHistory({
      backendType: config.backendType,
      action: 'pull',
      status: 'success',
      message: 'Conflict resolved by applying remote snapshot',
      revision: rev,
    });
    return {
      status: 'synced',
      direction: 'pull',
      revision: rev,
      etag: conflict.remoteMetadata.etag || undefined,
      message: 'Applied remote snapshot',
    };
  }

  // Smart merge both sides, apply locally, and push merged snapshot
  const localData = await collectScopedSnapshotDataAsync(
    config.scope,
    Boolean(config.encryptSnapshot)
  );
  const merged = mergeCloudSnapshots(localData, conflict.remoteData);
  if (config.scope.sessions) {
    saveAllSessions(merged.sessions);
    saveGroups(merged.groups);
  }
  if (config.scope.snippets) {
    localStorage.setItem('atermio_snippets', JSON.stringify(merged.snippets));
  }
  if (config.scope.skills && merged.skills) {
    saveAiSkills(merged.skills);
  }
  if (config.scope.kbConfig && merged.kbConfig) {
    saveKbConfig(merged.kbConfig);
  }
  if (config.scope.mcpServers && merged.mcpServers) {
    saveMcpServers(merged.mcpServers);
  }
  if (config.scope.bastionProviders !== false && merged.bastionProviders) {
    saveJumpServers(merged.bastionProviders);
  }
  if (config.scope.hubSources !== false) {
    if (merged.hubSources) {
      saveHubSources(merged.hubSources);
    }
    if (merged.hubSkillOverrides) {
      saveHubCustomSkills(merged.hubSkillOverrides);
    }
    if (merged.hubMcpOverrides) {
      saveHubCustomMcps(merged.hubMcpOverrides);
    }
    if (merged.hubRecipeOverrides) {
      saveHubCustomRecipes(merged.hubRecipeOverrides);
    }
    if (merged.hubKbOverrides) {
      saveHubCustomKbs(merged.hubKbOverrides);
    }
  }
  if (config.scope.scheduledTasks !== false) {
    if (merged.scheduledTasks) {
      saveScheduledTasks(merged.scheduledTasks);
    }
    if (merged.reportTemplates) {
      saveCustomReportTemplates(merged.reportTemplates);
    }
    if (merged.emailNotifyConfig) {
      saveEmailNotifyConfig(merged.emailNotifyConfig);
    }
    if (merged.schedulerGlobalAllowlist) {
      saveSchedulerGlobalAllowlist(merged.schedulerGlobalAllowlist);
    }
  }
  if (config.scope.totpEntries !== false && merged.totpEntries?.length) {
    await importTotpPortable(merged.totpEntries, true).catch((err) =>
      console.warn('Failed importing merged TOTP entries:', err)
    );
  }
  if (config.scope.managedKeys !== false && merged.managedKeys?.length) {
    await importManagedSshKeysPortable(merged.managedKeys, true).catch((err) =>
      console.warn('Failed importing merged managed SSH keys:', err)
    );
  }
  if (config.scope.preferences) {
    if (merged.preferences) {
      applyPortablePreferences(merged.preferences, 'overwrite');
    }
    if (merged.aiConfig || merged.aiProviderProfiles) {
      applyPortableAiConfig(merged.aiConfig, merged.aiProviderProfiles, 'overwrite');
    }
  }
  window.dispatchEvent(new CustomEvent('atermio_backup_imported'));

  return await pushSnapshotToCloud(config, { force: true, customData: merged });
}

export const CLOUD_BACKEND_META: Record<
  CloudBackendType,
  {
    nameKey: string;
    descKey: string;
    badge: string;
  }
> = {
  webdav: {
    nameKey: 'cloud_backend_webdav',
    descKey: 'cloud_backend_webdav_desc',
    badge: 'DAV',
  },
  s3: {
    nameKey: 'cloud_backend_s3',
    descKey: 'cloud_backend_s3_desc',
    badge: 'S3 / OSS',
  },
  git: {
    nameKey: 'cloud_backend_git',
    descKey: 'cloud_backend_git_desc',
    badge: 'GIT',
  },
  github_gist: {
    nameKey: 'cloud_backend_gist',
    descKey: 'cloud_backend_gist_desc',
    badge: 'GIST',
  },
  dropbox: {
    nameKey: 'cloud_backend_dropbox',
    descKey: 'cloud_backend_dropbox_desc',
    badge: 'DBX',
  },
  onedrive: {
    nameKey: 'cloud_backend_onedrive',
    descKey: 'cloud_backend_onedrive_desc',
    badge: 'MS',
  },
  google_drive: {
    nameKey: 'cloud_backend_gdrive',
    descKey: 'cloud_backend_gdrive_desc',
    badge: 'GDR',
  },
  http_json: {
    nameKey: 'cloud_backend_http',
    descKey: 'cloud_backend_http_desc',
    badge: 'HTTP',
  },
};
