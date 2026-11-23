import { SavedSession, SessionGroup, SshConfigHost, SshConfigSyncSettings } from '../types';
import { getSavedGroups, getSavedSessions, saveAllSessions, saveGroups } from './sessionStorage';

const STORAGE_KEY_SSH_CONFIG_SYNC = 'aiterminal_ssh_config_sync_settings';
export const SSH_CONFIG_DEFAULT_GROUP_ID = 'group-ssh-config';
export const SSH_CONFIG_DEFAULT_GROUP_NAME = 'SSH Config (~/.ssh/config)';

export function getDefaultSshConfigSyncSettings(): SshConfigSyncSettings {
  return {
    enabled: false,
    autoImportNew: true,
    customPath: '',
    targetGroupId: SSH_CONFIG_DEFAULT_GROUP_ID,
  };
}

export function getSshConfigSyncSettings(): SshConfigSyncSettings {
  const defaults = getDefaultSshConfigSyncSettings();
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SSH_CONFIG_SYNC);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      ...defaults,
      ...parsed,
    };
  } catch {
    return defaults;
  }
}

export function saveSshConfigSyncSettings(settings: SshConfigSyncSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY_SSH_CONFIG_SYNC, JSON.stringify(settings));
  } catch (err) {
    console.error('Failed to persist SSH config sync settings:', err);
  }
}

export function ensureSshConfigGroup(targetGroupId?: string): string {
  const groups = getSavedGroups();
  if (targetGroupId && groups.some((g) => g.id === targetGroupId)) {
    return targetGroupId;
  }
  const existing = groups.find(
    (g) => g.id === SSH_CONFIG_DEFAULT_GROUP_ID || g.name === SSH_CONFIG_DEFAULT_GROUP_NAME
  );
  if (existing) {
    return existing.id;
  }
  const newGroup: SessionGroup = {
    id: SSH_CONFIG_DEFAULT_GROUP_ID,
    name: SSH_CONFIG_DEFAULT_GROUP_NAME,
    collapsed: false,
    parentId: null,
  };
  saveGroups([...groups, newGroup]);
  return newGroup.id;
}

export interface SshConfigSyncApplyOptions {
  targetGroupId?: string;
  selectedAliases?: string[]; // If provided, import only selected aliases (manual import)
  importNew?: boolean; // Whether to import aliases not yet present
  sourceConfigPath?: string;
}

export interface SshConfigSyncOutcome {
  imported: string[];
  updated: string[];
  skippedManual: string[];
  unchanged: string[];
}

function buildSessionFromSshHost(
  host: SshConfigHost,
  groupId: string,
  configPath?: string
): SavedSession {
  const tags = ['ssh-config'];
  if (host.proxyChain.length > 0) tags.push('proxy-jump');
  if (host.proxyCommand) tags.push('proxy-command');
  if (host.remoteCommandDefined) tags.push('remote-command');
  if (host.matchedByMatchBlock) tags.push('match-block');

  return {
    id: `sshcfg-${host.alias.toLowerCase().replace(/[^a-z0-9_-]/g, '_')}-${Date.now().toString(36)}`,
    name: host.alias,
    type: 'ssh',
    groupId,
    host: host.hostname || host.alias,
    port: host.port || 22,
    user: host.user || undefined,
    authType: host.identityFile ? 'key' : 'password',
    keyPath: host.identityFile || undefined,
    jumpHost: host.jumpHost || undefined,
    proxyCommand: host.proxyCommand || undefined,
    remoteCommand: host.remoteCommand || undefined,
    x11Forwarding: host.forwardX11 || undefined,
    defaultMode: 'native',
    sshAlgorithms: 'legacy',
    tags,
    sshConfigAlias: host.alias,
    sshConfigManaged: true,
    sshConfigSourcePath: configPath || host.sourceFile,
    sshConfigRemoteCommandManaged: host.remoteCommandDefined,
    savedAt: Date.now(),
  };
}

function sshConfigManagedFieldsEqual(existing: SavedSession, incoming: SshConfigHost): boolean {
  const nextAuthType = incoming.identityFile ? 'key' : existing.password ? 'password' : 'password';
  const sameCore =
    (existing.host || '') === (incoming.hostname || incoming.alias) &&
    (existing.port || 22) === (incoming.port || 22) &&
    (existing.user || '') === (incoming.user || '') &&
    (existing.keyPath || '') === (incoming.identityFile || '') &&
    (existing.jumpHost || '') === (incoming.jumpHost || '') &&
    (existing.proxyCommand || '') === (incoming.proxyCommand || '') &&
    Boolean(existing.x11Forwarding) === Boolean(incoming.forwardX11) &&
    (existing.authType || 'password') === (incoming.identityFile ? 'key' : nextAuthType);

  if (!sameCore) return false;

  const existingRcManaged = Boolean(existing.sshConfigRemoteCommandManaged);
  const incomingRcManaged = Boolean(incoming.remoteCommandDefined);
  if (existingRcManaged !== incomingRcManaged) return false;
  if (incomingRcManaged && (existing.remoteCommand || '') !== (incoming.remoteCommand || '')) {
    return false;
  }
  return true;
}

/**
 * Synchronize parsed ~/.ssh/config hosts into AITerminal's saved sessions.
 * - Updates existing sessions managed by SSH config while preserving user group/mode/password customizations.
 * - Never overwrites same-name manually created sessions.
 * - Imports new aliases when importNew is true or alias is in selectedAliases.
 */
export function applySshConfigHostsSync(
  hosts: SshConfigHost[],
  options: SshConfigSyncApplyOptions = {}
): SshConfigSyncOutcome {
  const sessions = getSavedSessions();
  const groupId = ensureSshConfigGroup(options.targetGroupId);
  const selectedSet = options.selectedAliases
    ? new Set(options.selectedAliases.map((a) => a.toLowerCase()))
    : null;
  const allowImportNew = options.importNew ?? true;

  const outcome: SshConfigSyncOutcome = {
    imported: [],
    updated: [],
    skippedManual: [],
    unchanged: [],
  };

  let dirty = false;

  for (const host of hosts) {
    const aliasLower = host.alias.toLowerCase();
    if (selectedSet && !selectedSet.has(aliasLower)) {
      continue;
    }

    const existingIdx = sessions.findIndex((s) => {
      if (s.sshConfigManaged && s.sshConfigAlias) {
        return s.sshConfigAlias.toLowerCase() === aliasLower;
      }
      return s.name.trim().toLowerCase() === aliasLower;
    });

    if (existingIdx === -1) {
      if (!allowImportNew && !selectedSet) {
        continue;
      }
      sessions.push(buildSessionFromSshHost(host, groupId, options.sourceConfigPath));
      outcome.imported.push(host.alias);
      dirty = true;
      continue;
    }

    const existing = sessions[existingIdx];
    if (!existing.sshConfigManaged) {
      // Never overwrite a same-name manual connection
      outcome.skippedManual.push(host.alias);
      continue;
    }

    if (sshConfigManagedFieldsEqual(existing, host)) {
      outcome.unchanged.push(host.alias);
      continue;
    }

    // Merge updated OpenSSH config fields while preserving user-managed metadata (groupId, password, defaultMode, etc.)
    const nextTags = new Set(
      (existing.tags || []).filter(
        (t) => !['proxy-jump', 'proxy-command', 'remote-command', 'match-block'].includes(t)
      )
    );
    nextTags.add('ssh-config');
    if (host.proxyChain.length > 0) nextTags.add('proxy-jump');
    if (host.proxyCommand) nextTags.add('proxy-command');
    if (host.remoteCommandDefined) nextTags.add('remote-command');
    if (host.matchedByMatchBlock) nextTags.add('match-block');

    const manageRemoteCmd =
      Boolean(existing.sshConfigRemoteCommandManaged) || Boolean(host.remoteCommandDefined);

    sessions[existingIdx] = {
      ...existing,
      host: host.hostname || host.alias,
      port: host.port || 22,
      user: host.user || undefined,
      keyPath: host.identityFile || undefined,
      authType: host.identityFile ? 'key' : existing.authType || 'password',
      jumpHost: host.jumpHost || undefined,
      proxyCommand: host.proxyCommand || undefined,
      x11Forwarding: host.forwardX11 || undefined,
      remoteCommand: manageRemoteCmd ? host.remoteCommand || undefined : existing.remoteCommand,
      sshConfigRemoteCommandManaged: host.remoteCommandDefined,
      sshConfigSourcePath: options.sourceConfigPath || host.sourceFile,
      tags: Array.from(nextTags),
      savedAt: Date.now(),
    };
    outcome.updated.push(host.alias);
    dirty = true;
  }

  if (dirty) {
    saveAllSessions(sessions);
    window.dispatchEvent(new CustomEvent('aiterminal_backup_imported'));
  }

  // Persist last sync summary
  const settings = getSshConfigSyncSettings();
  saveSshConfigSyncSettings({
    ...settings,
    lastSyncedAt: Date.now(),
    lastImportedCount: outcome.imported.length,
    lastUpdatedCount: outcome.updated.length,
  });

  return outcome;
}
