import { invoke } from '@tauri-apps/api/core';
import {
  ManagedSshKeyPortable,
  ManagedSshKeySummary,
  ParsedOtpDraft,
  TotpEntryInput,
  TotpEntryPortable,
  TotpEntrySummary,
  TotpLiveCode,
  VaultStatus,
} from '../types';
import { reportNonFatalError } from './errorHandling';

export const ENC_V2_PREFIX = 'enc:v2:';

// In-memory decrypted secret cache (wiped immediately when vault locks)
const decryptedCache = new Map<string, string>();
const reverseCipherCache = new Map<string, string>();
let vaultHydrated = false;

export function isVaultHydrated(): boolean {
  return vaultHydrated;
}

let cachedVaultStatus: VaultStatus = {
  mode: 'os_keyring',
  unlocked: true,
  keyringAvailable: true,
  autoLockMinutes: 0,
  managedKeysCount: 0,
};

export function getCachedVaultStatus(): VaultStatus {
  return cachedVaultStatus;
}

export function clearVaultMemoryCache(): void {
  decryptedCache.clear();
  reverseCipherCache.clear();
  vaultHydrated = false;
}

export function getCachedDecryptedSecret(cipher: string): string | undefined {
  return decryptedCache.get(cipher);
}

export function getCachedCipherForPlaintext(plain: string): string | undefined {
  return reverseCipherCache.get(plain);
}

export function rememberVaultPair(cipher: string, plain: string): void {
  if (cipher.startsWith(ENC_V2_PREFIX) && plain) {
    decryptedCache.set(cipher, plain);
    reverseCipherCache.set(plain, cipher);
  }
}

export async function fetchVaultStatus(): Promise<VaultStatus> {
  try {
    const status = await invoke<VaultStatus>('vault_get_status');
    cachedVaultStatus = status;
    if (!status.unlocked) {
      clearVaultMemoryCache();
    }
    return status;
  } catch {
    return cachedVaultStatus;
  }
}

export async function unlockVault(password: string): Promise<VaultStatus> {
  const status = await invoke<VaultStatus>('vault_unlock', { password });
  cachedVaultStatus = status;
  await hydrateVaultSecretsFromStorage();
  window.dispatchEvent(new CustomEvent('aiterminal_vault_changed', { detail: status }));
  return status;
}

export async function lockVault(): Promise<VaultStatus> {
  const status = await invoke<VaultStatus>('vault_lock');
  cachedVaultStatus = status;
  clearVaultMemoryCache();
  window.dispatchEvent(new CustomEvent('aiterminal_vault_changed', { detail: status }));
  return status;
}

export async function setVaultMasterPassword(
  password: string,
  autoLockMinutes = 15
): Promise<VaultStatus> {
  const status = await invoke<VaultStatus>('vault_set_master_password', {
    password,
    autoLockMinutes,
  });
  cachedVaultStatus = status;
  window.dispatchEvent(new CustomEvent('aiterminal_vault_changed', { detail: status }));
  return status;
}

export async function disableVaultMasterPassword(): Promise<VaultStatus> {
  const status = await invoke<VaultStatus>('vault_disable_master_password');
  cachedVaultStatus = status;
  window.dispatchEvent(new CustomEvent('aiterminal_vault_changed', { detail: status }));
  return status;
}

export async function vaultEncryptSecret(plaintext: string): Promise<string> {
  if (!plaintext) return '';
  if (plaintext.startsWith(ENC_V2_PREFIX)) return plaintext;
  const cached = reverseCipherCache.get(plaintext);
  if (cached) return cached;
  try {
    const cipher = await invoke<string>('vault_encrypt_secret', { plaintext });
    rememberVaultPair(cipher, plaintext);
    return cipher;
  } catch {
    return plaintext;
  }
}

export async function vaultDecryptSecret(ciphertext: string): Promise<string> {
  if (!ciphertext) return '';
  if (!ciphertext.startsWith(ENC_V2_PREFIX)) return ciphertext;
  const cached = decryptedCache.get(ciphertext);
  if (cached !== undefined) return cached;
  const plain = await invoke<string>('vault_decrypt_secret', { ciphertext });
  rememberVaultPair(ciphertext, plain);
  return plain;
}

/**
 * Hydrates the in-memory plaintext cache for all `enc:v2:` values stored in localStorage
 * and transparently upgrades legacy `enc:v1:` secrets to AES-256-GCM `enc:v2:` when unlocked.
 */
export async function hydrateVaultSecretsFromStorage(): Promise<void> {
  try {
    const status = await fetchVaultStatus();
    if (!status.unlocked) return;

    const toDecrypt = new Set<string>();
    const collectFromObj = (obj: unknown) => {
      if (!obj || typeof obj !== 'object') return;
      for (const val of Object.values(obj as Record<string, unknown>)) {
        if (typeof val === 'string' && val.startsWith(ENC_V2_PREFIX)) {
          toDecrypt.add(val);
        } else if (val && typeof val === 'object') {
          collectFromObj(val);
        }
      }
    };

    const keysToInspect = [
      'aiterminal_saved_sessions',
      'aiterminal_cloud_sync_config',
      'aiterminal_bastion_jumpservers',
      'aiterminal_ai_config',
      'aiterminal_ai_provider_profiles',
      'aiterminal_inbound_mcp_config',
    ];
    for (const k of keysToInspect) {
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try {
        collectFromObj(JSON.parse(raw));
      } catch (nonFatalErr) {
        reportNonFatalError('vault', nonFatalErr);
      }
    }

    if (toDecrypt.size > 0) {
      const cipherList = Array.from(toDecrypt);
      const plainList = await invoke<string[]>('vault_decrypt_batch', { values: cipherList });
      for (let i = 0; i < cipherList.length; i++) {
        if (plainList[i]) {
          rememberVaultPair(cipherList[i], plainList[i]);
        }
      }
    }

    vaultHydrated = true;

    // Transparently upgrade any legacy enc:v1: secrets in saved sessions to enc:v2:
    const rawSessions = localStorage.getItem('aiterminal_saved_sessions');
    if (rawSessions && rawSessions.includes('enc:v1:')) {
      try {
        const parsed = JSON.parse(rawSessions);
        if (Array.isArray(parsed)) {
          const legacyVals: string[] = [];
          for (const s of parsed) {
            if (typeof s.password === 'string' && s.password.startsWith('enc:v1:')) {
              legacyVals.push(s.password);
            }
            if (typeof s.jumpHostPassword === 'string' && s.jumpHostPassword.startsWith('enc:v1:')) {
              legacyVals.push(s.jumpHostPassword);
            }
            if (typeof s.proxyPassword === 'string' && s.proxyPassword.startsWith('enc:v1:')) {
              legacyVals.push(s.proxyPassword);
            }
          }
          if (legacyVals.length > 0) {
            const plains = await invoke<string[]>('vault_decrypt_batch', { values: legacyVals });
            const ciphers = await invoke<string[]>('vault_encrypt_batch', { values: plains });
            const upgradeMap = new Map<string, string>();
            for (let i = 0; i < legacyVals.length; i++) {
              upgradeMap.set(legacyVals[i], ciphers[i]);
              rememberVaultPair(ciphers[i], plains[i]);
            }
            // Re-read CURRENT storage after async IPC calls so any session added or edited
            // concurrently during startup hydration is never clobbered.
            const latestRaw = localStorage.getItem('aiterminal_saved_sessions');
            const latestParsed = latestRaw ? JSON.parse(latestRaw) : parsed;
            if (Array.isArray(latestParsed)) {
              const upgraded = latestParsed.map((item: unknown) => {
                const s = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
                const pwd = typeof s.password === 'string' ? s.password : undefined;
                const jumpPwd = typeof s.jumpHostPassword === 'string' ? s.jumpHostPassword : undefined;
                const proxyPwd = typeof s.proxyPassword === 'string' ? s.proxyPassword : undefined;
                return {
                  ...s,
                  password: (pwd && upgradeMap.get(pwd)) || s.password,
                  jumpHostPassword: (jumpPwd && upgradeMap.get(jumpPwd)) || s.jumpHostPassword,
                  proxyPassword: (proxyPwd && upgradeMap.get(proxyPwd)) || s.proxyPassword,
                };
              });
              localStorage.setItem('aiterminal_saved_sessions', JSON.stringify(upgraded));
            }
          }
        }
      } catch (nonFatalErr) {
        reportNonFatalError('vault', nonFatalErr);
      }
    }

    // Transparently upgrade any legacy enc:v1: or plaintext AI / MCP secrets to AES-256-GCM enc:v2:
    try {
      const candidates = new Set<string>();
      const collectUpgradeable = (val: unknown) => {
        if (typeof val === 'string' && val.trim().length > 0 && !val.startsWith(ENC_V2_PREFIX)) {
          candidates.add(val);
        }
      };

      const rawAiCfg = localStorage.getItem('aiterminal_ai_config');
      if (rawAiCfg) {
        try {
          collectUpgradeable(JSON.parse(rawAiCfg)?.apiKey);
        } catch (nonFatalErr) {
          reportNonFatalError('vault', nonFatalErr);
        }
      }

      const rawProfiles = localStorage.getItem('aiterminal_ai_provider_profiles');
      if (rawProfiles) {
        try {
          const parsedProfiles = JSON.parse(rawProfiles);
          if (parsedProfiles && typeof parsedProfiles === 'object' && !Array.isArray(parsedProfiles)) {
            for (const prof of Object.values(parsedProfiles as Record<string, { apiKey?: unknown } | null>)) {
              collectUpgradeable(prof?.apiKey);
            }
          }
        } catch (nonFatalErr) {
          reportNonFatalError('vault', nonFatalErr);
        }
      }

      const rawMcpCfg = localStorage.getItem('aiterminal_inbound_mcp_config');
      if (rawMcpCfg) {
        try {
          collectUpgradeable(JSON.parse(rawMcpCfg)?.bearer_token);
        } catch (nonFatalErr) {
          reportNonFatalError('vault', nonFatalErr);
        }
      }

      if (candidates.size > 0) {
        const rawList = Array.from(candidates);
        const legacyV1 = rawList.filter((v) => v.startsWith('enc:v1:'));
        const legacyPlainMap = new Map<string, string>();
        if (legacyV1.length > 0) {
          const decodedV1 = await invoke<string[]>('vault_decrypt_batch', { values: legacyV1 });
          for (let i = 0; i < legacyV1.length; i++) {
            if (decodedV1[i]) {
              legacyPlainMap.set(legacyV1[i], decodedV1[i]);
            }
          }
        }

        const encryptInputs: { raw: string; plain: string }[] = [];
        for (const rawVal of rawList) {
          const plain = rawVal.startsWith('enc:v1:') ? legacyPlainMap.get(rawVal) || '' : rawVal;
          if (plain) {
            encryptInputs.push({ raw: rawVal, plain });
          }
        }

        if (encryptInputs.length > 0) {
          const ciphers = await invoke<string[]>('vault_encrypt_batch', {
            values: encryptInputs.map((x) => x.plain),
          });
          const upgradeMap = new Map<string, string>();
          for (let i = 0; i < encryptInputs.length; i++) {
            if (ciphers[i]) {
              upgradeMap.set(encryptInputs[i].raw, ciphers[i]);
              rememberVaultPair(ciphers[i], encryptInputs[i].plain);
            }
          }

          // Re-read CURRENT storage after async IPC calls so concurrent user edits are never clobbered.
          const latestAiCfg = localStorage.getItem('aiterminal_ai_config');
          if (latestAiCfg) {
            try {
              const parsed = JSON.parse(latestAiCfg);
              if (parsed && typeof parsed.apiKey === 'string' && upgradeMap.has(parsed.apiKey)) {
                parsed.apiKey = upgradeMap.get(parsed.apiKey);
                localStorage.setItem('aiterminal_ai_config', JSON.stringify(parsed));
              }
            } catch (nonFatalErr) {
              reportNonFatalError('vault', nonFatalErr);
            }
          }

          const latestProfiles = localStorage.getItem('aiterminal_ai_provider_profiles');
          if (latestProfiles) {
            try {
              const parsed = JSON.parse(latestProfiles);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                let changed = false;
                for (const prof of Object.values(parsed as Record<string, { apiKey?: unknown } | null>)) {
                  if (prof && typeof prof.apiKey === 'string' && upgradeMap.has(prof.apiKey)) {
                    prof.apiKey = upgradeMap.get(prof.apiKey);
                    changed = true;
                  }
                }
                if (changed) {
                  localStorage.setItem('aiterminal_ai_provider_profiles', JSON.stringify(parsed));
                }
              }
            } catch (nonFatalErr) {
              reportNonFatalError('vault', nonFatalErr);
            }
          }

          const latestMcpCfg = localStorage.getItem('aiterminal_inbound_mcp_config');
          if (latestMcpCfg) {
            try {
              const parsed = JSON.parse(latestMcpCfg);
              if (
                parsed &&
                typeof parsed.bearer_token === 'string' &&
                upgradeMap.has(parsed.bearer_token)
              ) {
                parsed.bearer_token = upgradeMap.get(parsed.bearer_token);
                localStorage.setItem('aiterminal_inbound_mcp_config', JSON.stringify(parsed));
              }
            } catch (nonFatalErr) {
              reportNonFatalError('vault', nonFatalErr);
            }
          }
        }
      }
    } catch (nonFatalErr) {
      reportNonFatalError('vault', nonFatalErr);
    }

    window.dispatchEvent(new CustomEvent('aiterminal_vault_hydrated'));
    window.dispatchEvent(new CustomEvent('aiterminal_ai_provider_profiles_updated'));
  } catch (err) {
    console.warn('Vault hydration skipped:', err);
  }
}

// ==================== Managed SSH Keys API ====================

export async function listManagedSshKeys(): Promise<ManagedSshKeySummary[]> {
  try {
    return await invoke<ManagedSshKeySummary[]>('vault_list_managed_keys');
  } catch {
    return [];
  }
}

export async function saveManagedSshKey(input: {
  id?: string;
  name: string;
  privateKey: string;
  passphrase?: string;
}): Promise<ManagedSshKeySummary> {
  return await invoke<ManagedSshKeySummary>('vault_save_managed_key', { input });
}

export async function deleteManagedSshKey(id: string): Promise<void> {
  await invoke('vault_delete_managed_key', { id });
}

export async function materializeManagedSshKey(id: string): Promise<string> {
  return await invoke<string>('vault_materialize_managed_key', { id });
}

export async function exportManagedSshKeysPortable(): Promise<ManagedSshKeyPortable[]> {
  try {
    return await invoke<ManagedSshKeyPortable[]>('vault_export_managed_keys');
  } catch {
    return [];
  }
}

export async function importManagedSshKeysPortable(
  keys: ManagedSshKeyPortable[],
  replace = false
): Promise<number> {
  return await invoke<number>('vault_import_managed_keys', { keys, replace });
}

// ==================== 2FA TOTP / HOTP API ====================

export async function listTotpEntries(): Promise<TotpEntrySummary[]> {
  try {
    return await invoke<TotpEntrySummary[]>('totp_list_entries');
  } catch {
    return [];
  }
}

export async function saveTotpEntry(input: TotpEntryInput): Promise<TotpEntrySummary> {
  const res = await invoke<TotpEntrySummary>('totp_save_entry', { input });
  window.dispatchEvent(new CustomEvent('aiterminal_totp_updated'));
  return res;
}

export async function deleteTotpEntry(id: string): Promise<void> {
  await invoke('totp_delete_entry', { id });
  window.dispatchEvent(new CustomEvent('aiterminal_totp_updated'));
}

export async function parseTotpUri(uri: string): Promise<ParsedOtpDraft[]> {
  return await invoke<ParsedOtpDraft[]>('totp_parse_uri', { uri });
}

export async function previewTotpSecret(params: {
  secret: string;
  kind?: 'totp' | 'hotp';
  algorithm?: 'SHA1' | 'SHA256' | 'SHA512';
  digits?: number;
  period?: number;
  counter?: number;
}): Promise<TotpLiveCode> {
  return await invoke<TotpLiveCode>('totp_preview_secret', params);
}

export async function generateAllTotpCodes(): Promise<TotpLiveCode[]> {
  try {
    return await invoke<TotpLiveCode[]>('totp_generate_codes');
  } catch {
    return [];
  }
}

export async function generateSingleTotpCode(
  id: string,
  waitIfExpiringUnderSecs = 3
): Promise<TotpLiveCode> {
  return await invoke<TotpLiveCode>('totp_generate_single_code', {
    id,
    waitIfExpiringUnderSecs,
  });
}

export async function incrementHotpCounter(id: string): Promise<TotpLiveCode> {
  return await invoke<TotpLiveCode>('totp_increment_hotp_counter', { id });
}

export async function exportTotpPortable(): Promise<TotpEntryPortable[]> {
  try {
    return await invoke<TotpEntryPortable[]>('totp_export_portable');
  } catch {
    return [];
  }
}

export async function importTotpPortable(
  entries: TotpEntryPortable[],
  replace = false
): Promise<number> {
  const n = await invoke<number>('totp_import_portable', { entries, replace });
  window.dispatchEvent(new CustomEvent('aiterminal_totp_updated'));
  return n;
}
