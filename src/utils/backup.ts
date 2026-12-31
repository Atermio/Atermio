import {
  SavedSession,
  SessionGroup,
  Snippet,
  AiConfig,
  AiSkill,
  KbConfig,
  McpServerConfig,
  TotpEntryPortable,
  ManagedSshKeyPortable,
  JumpServerConfig,
  HubDeployRecipe,
  HubKbPack,
  HubMcpItem,
  HubRegistrySource,
  HubSkillItem,
  ScheduledTask,
  ReportTemplate,
  EmailNotifyConfig,
} from '../types';
import type { AiProviderProfile } from './aiProviders';
import {
  PortablePreferences,
  applyPortableAiConfig,
  applyPortablePreferences,
  collectPortableAiConfig,
  collectPortablePreferences,
} from './preferencesSync';
import { getErrorMessage } from './errorHandling';
import { getSavedSessions, saveAllSessions, getSavedGroups, saveGroups } from './sessionStorage';
import { getSavedAiSkills, saveAiSkills } from './aiSkills';
import { getKbConfig, saveKbConfig, getSavedMcpServers, saveMcpServers } from './aiEcosystem';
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

export interface BackupData {
  sessions: SavedSession[];
  groups: SessionGroup[];
  snippets: Snippet[];
  skills?: AiSkill[];
  kbConfig?: KbConfig;
  mcpServers?: McpServerConfig[];
  totpEntries?: TotpEntryPortable[];
  managedKeys?: ManagedSshKeyPortable[];
  bastionProviders?: JumpServerConfig[];
  hubSources?: HubRegistrySource[];
  hubSkillOverrides?: Record<string, HubSkillItem>;
  hubMcpOverrides?: Record<string, HubMcpItem>;
  hubRecipeOverrides?: Record<string, HubDeployRecipe>;
  hubKbOverrides?: Record<string, HubKbPack>;
  scheduledTasks?: ScheduledTask[];
  reportTemplates?: ReportTemplate[];
  emailNotifyConfig?: EmailNotifyConfig;
  schedulerGlobalAllowlist?: string[];
  preferences?: PortablePreferences;
  aiConfig?: AiConfig;
  aiProviderProfiles?: Record<string, AiProviderProfile>;
}

export interface EncryptedBackupEnvelope {
  app: 'Atermio';
  version: number;
  encrypted: true;
  exportedAt: number;
  kdf: {
    algorithm: 'PBKDF2';
    hash: 'SHA-256';
    iterations: number;
    salt: string; // base64
  };
  cipher: {
    algorithm: 'AES-GCM';
    iv: string; // base64
    data: string; // base64
  };
}

export interface PlainBackupEnvelope {
  app: 'Atermio';
  version: number;
  encrypted: false;
  exportedAt: number;
  data: BackupData;
}

export type BackupFile = EncryptedBackupEnvelope | PlainBackupEnvelope;

// Base64 helper functions
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

// PBKDF2 derive AES-GCM key
async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const passwordBuffer = encoder.encode(password);
  const baseKey = await window.crypto.subtle.importKey(
    'raw',
    passwordBuffer,
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  return await window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: 100000,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Collect all sessions, groups, snippets, skills, preferences, and AI settings from the system.
 * When `includeSecrets` is false, all AI API keys are stripped before export.
 */
export function collectCurrentBackupData(includeSecrets = false): BackupData {
  const sessions = getSavedSessions();
  const groups = getSavedGroups();
  const skills = getSavedAiSkills();
  const kbConfig = getKbConfig();
  const mcpServers = getSavedMcpServers();
  let snippets: Snippet[] = [];
  try {
    const rawSnippets = localStorage.getItem('atermio_snippets');
    if (rawSnippets) snippets = JSON.parse(rawSnippets);
  } catch {
    snippets = [];
  }
  const { aiConfig, aiProviderProfiles } = collectPortableAiConfig(includeSecrets);
  const scheduledTasks = getScheduledTasks();
  const customTemplates = getReportTemplates().filter((tp) => !tp.builtin);
  const emailNotifyConfig = getEmailNotifyConfig(includeSecrets);
  const schedulerGlobalAllowlist = getSchedulerGlobalAllowlist();
  const hasEmailCfg = Boolean(emailNotifyConfig.smtpHost || emailNotifyConfig.enabled);
  const hubSkillOverrides = getHubCustomSkills();
  const hubMcpOverrides = getHubCustomMcps();
  const hubRecipeOverrides = getHubCustomRecipes();
  const hubKbOverrides = getHubCustomKbs();
  return {
    sessions,
    groups,
    snippets,
    skills,
    kbConfig,
    mcpServers,
    bastionProviders: getSavedJumpServers(),
    hubSources: getHubSources(),
    hubSkillOverrides: Object.keys(hubSkillOverrides).length > 0 ? hubSkillOverrides : undefined,
    hubMcpOverrides: Object.keys(hubMcpOverrides).length > 0 ? hubMcpOverrides : undefined,
    hubRecipeOverrides: Object.keys(hubRecipeOverrides).length > 0 ? hubRecipeOverrides : undefined,
    hubKbOverrides: Object.keys(hubKbOverrides).length > 0 ? hubKbOverrides : undefined,
    scheduledTasks: scheduledTasks.length > 0 ? scheduledTasks : undefined,
    reportTemplates: customTemplates.length > 0 ? customTemplates : undefined,
    emailNotifyConfig: hasEmailCfg ? emailNotifyConfig : undefined,
    schedulerGlobalAllowlist:
      schedulerGlobalAllowlist.length > 0 ? schedulerGlobalAllowlist : undefined,
    preferences: collectPortablePreferences(),
    aiConfig,
    aiProviderProfiles,
  };
}

/**
 * Async full backup collector including Vault-protected TOTP entries, Managed SSH Keys,
 * and decrypted AI provider credentials when `includeSecrets` is true (encrypted export/sync).
 */
export async function collectFullBackupDataAsync(includeSecrets = true): Promise<BackupData> {
  const base = collectCurrentBackupData(includeSecrets);
  if (!includeSecrets) {
    return base;
  }
  const [totpEntries, managedKeys] = await Promise.all([
    exportTotpPortable(),
    exportManagedSshKeysPortable(),
  ]);
  return {
    ...base,
    totpEntries: totpEntries.length > 0 ? totpEntries : undefined,
    managedKeys: managedKeys.length > 0 ? managedKeys : undefined,
  };
}

function sanitizeBackupForPlaintext(data: BackupData): BackupData {
  const sanitizedProfiles = data.aiProviderProfiles
    ? Object.fromEntries(
        Object.entries(data.aiProviderProfiles).map(([id, p]) => [
          id,
          { ...p, apiKey: '' },
        ])
      )
    : undefined;
  const scrubSecretMap = (m?: Record<string, string>) =>
    m
      ? Object.fromEntries(
          Object.entries(m).map(([k, v]) => [
            k,
            /auth|token|secret|key|pass/i.test(k) ? '' : v,
          ])
        )
      : undefined;
  const sanitizedHubMcps = data.hubMcpOverrides
    ? Object.fromEntries(
        Object.entries(data.hubMcpOverrides).map(([id, item]) => [
          id,
          { ...item, headers: scrubSecretMap(item.headers) },
        ])
      )
    : undefined;
  return {
    ...data,
    totpEntries: undefined,
    managedKeys: undefined,
    hubMcpOverrides: sanitizedHubMcps,
    emailNotifyConfig: data.emailNotifyConfig
      ? { ...data.emailNotifyConfig, password: '' }
      : undefined,
    aiConfig: data.aiConfig ? { ...data.aiConfig, apiKey: '' } : undefined,
    aiProviderProfiles: sanitizedProfiles,
  };
}

/**
 * Export backup file (supports encrypted and plaintext)
 */
export async function createBackupFile(
  data: BackupData,
  password?: string
): Promise<string> {
  const isEncrypted = Boolean(password && password.trim().length >= 6);

  if (isEncrypted && password) {
    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt);

    const encoder = new TextEncoder();
    const plainJson = JSON.stringify(data);
    const plainBuffer = encoder.encode(plainJson);

    const cipherBuffer = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      plainBuffer
    );

    const envelope: EncryptedBackupEnvelope = {
      app: 'Atermio',
      version: 1,
      encrypted: true,
      exportedAt: Date.now(),
      kdf: {
        algorithm: 'PBKDF2',
        hash: 'SHA-256',
        iterations: 100000,
        salt: arrayBufferToBase64(salt.buffer),
      },
      cipher: {
        algorithm: 'AES-GCM',
        iv: arrayBufferToBase64(iv.buffer),
        data: arrayBufferToBase64(cipherBuffer),
      },
    };

    return JSON.stringify(envelope, null, 2);
  } else {
    const envelope: PlainBackupEnvelope = {
      app: 'Atermio',
      version: 1,
      encrypted: false,
      exportedAt: Date.now(),
      data: sanitizeBackupForPlaintext(data),
    };
    return JSON.stringify(envelope, null, 2);
  }
}

export interface ExportFileResult {
  success: boolean;
  filePath?: string;
  cancelled?: boolean;
  error?: string;
}

/**
 * Trigger browser download for backup file (web/fallback)
 */
export function downloadBackupFile(content: string, isEncrypted: boolean, customFilename?: string) {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const ext = isEncrypted ? 'aiterm' : 'json';
  const filename = customFilename || `atermio_backup_${dateStr}.${ext}`;

  const blob = new Blob([content], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Export backup file using native OS SaveFileDialog, falling back to browser download if unavailable
 */
export async function exportBackupFile(
  content: string,
  isEncrypted: boolean,
  dialogTitle?: string
): Promise<ExportFileResult> {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const ext = isEncrypted ? 'aiterm' : 'json';
  const defaultFilename = `atermio_backup_${dateStr}.${ext}`;
  const filter = isEncrypted
    ? 'Atermio Backup (*.aiterm)|*.aiterm|JSON Backup (*.json)|*.json|All Files (*.*)|*.*'
    : 'JSON Backup (*.json)|*.json|Atermio Backup (*.aiterm)|*.aiterm|All Files (*.*)|*.*';

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const chosenPath = await invoke<string | null>('pick_local_save_path', {
      defaultName: defaultFilename,
      title: dialogTitle || 'Save Backup File',
      filter,
      isDir: false,
    });

    if (!chosenPath) {
      return { success: false, cancelled: true };
    }

    const savedPath = await invoke<string>('save_local_text_file', {
      path: chosenPath,
      content,
    });

    return { success: true, filePath: savedPath };
  } catch (err: unknown) {
    console.warn('Native save dialog failed or unavailable, falling back to browser download:', err);
    try {
      downloadBackupFile(content, isEncrypted, defaultFilename);
      return { success: true };
    } catch (fallbackErr: unknown) {
      return { success: false, error: getErrorMessage(fallbackErr) };
    }
  }
}

/**
 * Check if file is encrypted backup envelope
 */
export function checkIsEncryptedBackup(parsedJson: unknown): boolean {
  if (!parsedJson || typeof parsedJson !== 'object') return false;
  const obj = parsedJson as { app?: unknown; encrypted?: unknown };
  const legacyApp = ['AI', 'Terminal'].join('');
  return (obj.app === 'Atermio' || obj.app === legacyApp) && obj.encrypted === true;
}

/**
 * Parse and decrypt backup file
 */
export async function parseBackupFile(
  fileContent: string,
  password?: string
): Promise<BackupData> {
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(fileContent);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid JSON backup file format');
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    throw new Error('Invalid JSON backup file format');
  }

  const legacyApp = ['AI', 'Terminal'].join('');
  if (parsed.app !== 'Atermio' && parsed.app !== legacyApp) {
    throw new Error('Unsupported backup file: missing Atermio signature');
  }

  if (parsed.encrypted === false) {
    const plainData = parsed.data as { sessions?: unknown } | undefined;
    if (!plainData || !Array.isArray(plainData.sessions)) {
      throw new Error('Corrupt backup file: missing session data');
    }
    return parsed.data as BackupData;
  }

  if (parsed.encrypted === true) {
    if (!password) {
      throw new Error('NEEDS_PASSWORD');
    }

    try {
      const kdf = parsed.kdf as { salt: string };
      const cipher = parsed.cipher as { iv: string; data: string };
      const salt = new Uint8Array(base64ToArrayBuffer(kdf.salt));
      const iv = new Uint8Array(base64ToArrayBuffer(cipher.iv));
      const cipherData = base64ToArrayBuffer(cipher.data);

      const key = await deriveKey(password, salt);
      const decryptedBuffer = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource },
        key,
        cipherData
      );

      const decoder = new TextDecoder();
      const plainJson = decoder.decode(decryptedBuffer);
      const data = JSON.parse(plainJson);

      if (!data || !Array.isArray(data.sessions)) {
        throw new Error('Invalid decrypted data format');
      }
      return data as BackupData;
    } catch {
      throw new Error('Decryption failed: incorrect password or corrupt backup file');
    }
  }

  throw new Error('Unknown backup file version or format');
}

/**
 * Apply imported backup data (incremental merge or overwrite)
 */
export function applyBackupData(
  backup: BackupData,
  mode: 'merge' | 'overwrite' = 'merge'
): { sessionsAdded: number; groupsAdded: number; snippetsAdded: number } {
  let finalSessions: SavedSession[];
  let finalGroups: SessionGroup[];
  let finalSnippets: Snippet[];

  if (mode === 'overwrite') {
    finalSessions = backup.sessions || [];
    finalGroups = backup.groups || [];
    finalSnippets = backup.snippets || [];
  } else {
    // Incremental merge
    const curSessions = getSavedSessions();
    const sessionMap = new Map<string, SavedSession>();
    curSessions.forEach((s) => sessionMap.set(s.id, s));
    (backup.sessions || []).forEach((s) => sessionMap.set(s.id, s));
    finalSessions = Array.from(sessionMap.values());

    const curGroups = getSavedGroups();
    const groupMap = new Map<string, SessionGroup>();
    curGroups.forEach((g: SessionGroup) => groupMap.set(g.id, g));
    (backup.groups || []).forEach((g: SessionGroup) => groupMap.set(g.id, g));
    finalGroups = Array.from(groupMap.values());

    let curSnippets: Snippet[] = [];
    try {
      const raw = localStorage.getItem('atermio_snippets');
      if (raw) curSnippets = JSON.parse(raw);
    } catch {
      curSnippets = [];
    }
    const snippetMap = new Map<string, Snippet>();
    curSnippets.forEach((s) => snippetMap.set(s.id, s));
    (backup.snippets || []).forEach((s) => snippetMap.set(s.id, s));
    finalSnippets = Array.from(snippetMap.values());
  }

  saveAllSessions(finalSessions);
  saveGroups(finalGroups);
  localStorage.setItem('atermio_snippets', JSON.stringify(finalSnippets));
  if (Array.isArray(backup.skills) && backup.skills.length > 0) {
    if (mode === 'overwrite') {
      saveAiSkills(backup.skills);
    } else {
      const skillMap = new Map<string, AiSkill>();
      getSavedAiSkills().forEach((sk) => skillMap.set(sk.id, sk));
      backup.skills.forEach((sk) => skillMap.set(sk.id, sk));
      saveAiSkills(Array.from(skillMap.values()));
    }
  }
  if (backup.kbConfig && typeof backup.kbConfig === 'object') {
    if (mode === 'overwrite') {
      saveKbConfig(backup.kbConfig);
    } else {
      const curKb = getKbConfig();
      saveKbConfig({
        enabled: backup.kbConfig.enabled,
        sources: Array.from(new Set([...(curKb.sources || []), ...(backup.kbConfig.sources || [])])),
      });
    }
  }
  if (Array.isArray(backup.mcpServers) && backup.mcpServers.length > 0) {
    if (mode === 'overwrite') {
      saveMcpServers(backup.mcpServers);
    } else {
      const mcpMap = new Map<string, McpServerConfig>();
      getSavedMcpServers().forEach((m) => mcpMap.set(m.id, m));
      backup.mcpServers.forEach((m) => mcpMap.set(m.id, m));
      saveMcpServers(Array.from(mcpMap.values()));
    }
  }
  if (Array.isArray(backup.bastionProviders) && backup.bastionProviders.length > 0) {
    if (mode === 'overwrite') {
      saveJumpServers(backup.bastionProviders);
    } else {
      const bMap = new Map<string, JumpServerConfig>();
      getSavedJumpServers().forEach((b) => bMap.set(b.id, b));
      backup.bastionProviders.forEach((b) => bMap.set(b.id, b));
      saveJumpServers(Array.from(bMap.values()));
    }
  }
  if (Array.isArray(backup.hubSources) && backup.hubSources.length > 0) {
    if (mode === 'overwrite') {
      saveHubSources(backup.hubSources);
    } else {
      const hMap = new Map<string, HubRegistrySource>();
      getHubSources().forEach((h) => hMap.set(h.id, h));
      backup.hubSources.forEach((h) => hMap.set(h.id, h));
      saveHubSources(Array.from(hMap.values()));
    }
  }
  if (backup.hubSkillOverrides && typeof backup.hubSkillOverrides === 'object') {
    saveHubCustomSkills(
      mode === 'overwrite'
        ? backup.hubSkillOverrides
        : { ...getHubCustomSkills(), ...backup.hubSkillOverrides }
    );
  }
  if (backup.hubMcpOverrides && typeof backup.hubMcpOverrides === 'object') {
    saveHubCustomMcps(
      mode === 'overwrite'
        ? backup.hubMcpOverrides
        : { ...getHubCustomMcps(), ...backup.hubMcpOverrides }
    );
  }
  if (backup.hubRecipeOverrides && typeof backup.hubRecipeOverrides === 'object') {
    saveHubCustomRecipes(
      mode === 'overwrite'
        ? backup.hubRecipeOverrides
        : { ...getHubCustomRecipes(), ...backup.hubRecipeOverrides }
    );
  }
  if (backup.hubKbOverrides && typeof backup.hubKbOverrides === 'object') {
    saveHubCustomKbs(
      mode === 'overwrite'
        ? backup.hubKbOverrides
        : { ...getHubCustomKbs(), ...backup.hubKbOverrides }
    );
  }
  if (Array.isArray(backup.scheduledTasks) && backup.scheduledTasks.length > 0) {
    if (mode === 'overwrite') {
      saveScheduledTasks(backup.scheduledTasks);
    } else {
      const tMap = new Map<string, ScheduledTask>();
      getScheduledTasks().forEach((tk) => tMap.set(tk.id, tk));
      backup.scheduledTasks.forEach((tk) => tMap.set(tk.id, tk));
      saveScheduledTasks(Array.from(tMap.values()));
    }
  }
  if (Array.isArray(backup.reportTemplates) && backup.reportTemplates.length > 0) {
    if (mode === 'overwrite') {
      saveCustomReportTemplates(backup.reportTemplates);
    } else {
      const tplMap = new Map<string, ReportTemplate>();
      getReportTemplates()
        .filter((tp) => !tp.builtin)
        .forEach((tp) => tplMap.set(tp.id, tp));
      backup.reportTemplates
        .filter((tp) => !tp.builtin)
        .forEach((tp) => tplMap.set(tp.id, tp));
      saveCustomReportTemplates(Array.from(tplMap.values()));
    }
  }
  if (backup.emailNotifyConfig && typeof backup.emailNotifyConfig === 'object') {
    const curEmail = getEmailNotifyConfig(true);
    saveEmailNotifyConfig({
      ...curEmail,
      ...backup.emailNotifyConfig,
      password: backup.emailNotifyConfig.password
        ? backup.emailNotifyConfig.password
        : curEmail.password,
    });
  }
  if (Array.isArray(backup.schedulerGlobalAllowlist) && backup.schedulerGlobalAllowlist.length > 0) {
    if (mode === 'overwrite') {
      saveSchedulerGlobalAllowlist(backup.schedulerGlobalAllowlist);
    } else {
      saveSchedulerGlobalAllowlist([
        ...getSchedulerGlobalAllowlist(),
        ...backup.schedulerGlobalAllowlist,
      ]);
    }
  }
  // Re-encrypt Vault-protected TOTP & Managed SSH Keys into this device's local Vault
  if (Array.isArray(backup.totpEntries) && backup.totpEntries.length > 0) {
    void importTotpPortable(backup.totpEntries, mode === 'overwrite').catch((err) =>
      console.warn('Failed importing synced TOTP entries:', err)
    );
  }
  if (Array.isArray(backup.managedKeys) && backup.managedKeys.length > 0) {
    void importManagedSshKeysPortable(backup.managedKeys, mode === 'overwrite').catch((err) =>
      console.warn('Failed importing synced managed SSH keys:', err)
    );
  }

  // Apply full cross-platform portable behavior preferences (backward compatible with legacy backups)
  if (backup.preferences && typeof backup.preferences === 'object') {
    applyPortablePreferences(backup.preferences, mode);
  }
  // Restore AI configuration & provider profiles, re-encrypting API keys into this device's Vault
  if (backup.aiConfig || backup.aiProviderProfiles) {
    applyPortableAiConfig(backup.aiConfig, backup.aiProviderProfiles, mode);
  }

  // Dispatch custom event to notify components to refresh
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('atermio_backup_imported'));
  }

  return {
    sessionsAdded: backup.sessions?.length || 0,
    groupsAdded: backup.groups?.length || 0,
    snippetsAdded: backup.snippets?.length || 0,
  };
}
