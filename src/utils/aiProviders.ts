import { AiConfig } from '../types';
import { encryptSecret, decryptSecret } from './sessionStorage';
import { ENC_V2_PREFIX, hydrateVaultSecretsFromStorage, isVaultHydrated } from './vault';
import { reportNonFatalError } from './errorHandling';

export const STORAGE_KEY_AI_CONFIG = 'atermio_ai_config';
export const STORAGE_KEY_AI_PROVIDER_PROFILES = 'atermio_ai_provider_profiles';
export const AI_PROVIDER_PROFILES_UPDATED_EVENT = 'atermio_ai_provider_profiles_updated';
export const AI_CONFIG_STORAGE_SYNCED_EVENT = 'atermio_ai_config_storage_synced';

export interface AiProviderPreset {
  id: string;
  category: 'cn' | 'global' | 'local';
  nameKey: string;
  descKey: string;
  baseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
}

export interface AiProviderProfile {
  providerId: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  models?: string[];
  /** Explicitly true once the user saves, tests, or fetches models on this channel */
  configured?: boolean;
  updatedAt?: number;
}

export const AI_PROVIDER_PRESETS: AiProviderPreset[] = [
  // China Domestic Mainstream
  {
    id: 'deepseek',
    category: 'cn',
    nameKey: 'preset_deepseek_name',
    descKey: 'preset_deepseek_desc',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-v4.1-flash-1214',
    suggestedModels: ['deepseek-v4.1-flash-1214'],
  },
  {
    id: 'qwen',
    category: 'cn',
    nameKey: 'preset_qwen_name',
    descKey: 'preset_qwen_desc',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen4-max',
    suggestedModels: ['qwen4-max'],
  },
  {
    id: 'zhipu',
    category: 'cn',
    nameKey: 'preset_zhipu_name',
    descKey: 'preset_zhipu_desc',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-5.4',
    suggestedModels: ['glm-5.4'],
  },
  {
    id: 'kimi',
    category: 'cn',
    nameKey: 'preset_kimi_name',
    descKey: 'preset_kimi_desc',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3.2-flash',
    suggestedModels: ['kimi-k3.2-flash'],
  },
  {
    id: 'doubao',
    category: 'cn',
    nameKey: 'preset_doubao_name',
    descKey: 'preset_doubao_desc',
    baseUrl: 'https://ark.cn-beijing.volces.com/v3',
    defaultModel: 'doubao-seed-2-2-turbo-261215',
    suggestedModels: ['doubao-seed-2-2-turbo-261215'],
  },
  {
    id: 'siliconflow',
    category: 'cn',
    nameKey: 'preset_siliconflow_name',
    descKey: 'preset_siliconflow_desc',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    suggestedModels: ['deepseek-ai/DeepSeek-V4.1-Flash-1214'],
  },
  {
    id: 'hunyuan',
    category: 'cn',
    nameKey: 'preset_hunyuan_name',
    descKey: 'preset_hunyuan_desc',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    defaultModel: 'hy4.1-flash',
    suggestedModels: ['hy4.1-flash'],
  },
  {
    id: 'minimax',
    category: 'cn',
    nameKey: 'preset_minimax_name',
    descKey: 'preset_minimax_desc',
    baseUrl: 'https://api.minimaxi.com/v1',
    defaultModel: 'MiniMax-M4',
    suggestedModels: ['MiniMax-M4'],
  },
  {
    id: 'qianfan',
    category: 'cn',
    nameKey: 'preset_qianfan_name',
    descKey: 'preset_qianfan_desc',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    defaultModel: 'ernie-5.5-flash-preview',
    suggestedModels: ['ernie-5.5-flash-preview'],
  },
  // Global & Gateways
  {
    id: 'openai',
    category: 'global',
    nameKey: 'preset_openai_name',
    descKey: 'preset_openai_desc',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6.3-astra',
    suggestedModels: ['gpt-6.3-astra'],
  },
  {
    id: 'anthropic',
    category: 'global',
    nameKey: 'preset_anthropic_name',
    descKey: 'preset_anthropic_desc',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-5-6',
    suggestedModels: ['claude-sonnet-5-6'],
  },
  {
    id: 'gemini',
    category: 'global',
    nameKey: 'preset_gemini_name',
    descKey: 'preset_gemini_desc',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-helium',
    suggestedModels: ['gemini-helium'],
  },
  {
    id: 'openrouter',
    category: 'global',
    nameKey: 'preset_openrouter_name',
    descKey: 'preset_openrouter_desc',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'deepseek/deepseek-v4.1-flash-1214',
    suggestedModels: ['deepseek/deepseek-v4.1-flash-1214'],
  },
  {
    id: 'xai',
    category: 'global',
    nameKey: 'preset_xai_name',
    descKey: 'preset_xai_desc',
    baseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-4.7',
    suggestedModels: ['grok-4.7'],
  },
  {
    id: 'groq',
    category: 'global',
    nameKey: 'preset_groq_name',
    descKey: 'preset_groq_desc',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'qwen/qwen3.8-27b',
    suggestedModels: ['qwen/qwen3.8-27b'],
  },
  // Local Offline & Custom (never guess uninstalled local models)
  {
    id: 'ollama',
    category: 'local',
    nameKey: 'preset_ollama_name',
    descKey: 'preset_ollama_desc',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5-coder:7b',
    suggestedModels: [],
  },
  {
    id: 'lmstudio',
    category: 'local',
    nameKey: 'preset_lmstudio_name',
    descKey: 'preset_lmstudio_desc',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    suggestedModels: [],
  },
  {
    id: 'custom',
    category: 'local',
    nameKey: 'preset_custom_name',
    descKey: 'preset_custom_desc',
    baseUrl: '',
    defaultModel: '',
    suggestedModels: [],
  },
];

export function isLocalKeylessUrl(url?: string): boolean {
  const lower = (url || '').trim().toLowerCase();
  return (
    lower.includes('localhost') ||
    lower.includes('127.0.0.1') ||
    lower.includes('0.0.0.0') ||
    lower.includes(':11434') ||
    lower.includes(':1234') ||
    lower.includes(':8000')
  );
}

export function normalizeProviderUrl(url?: string): string {
  return (url || '').trim().replace(/\/+$/, '').toLowerCase();
}

export function resolveProviderId(config: Pick<AiConfig, 'providerId' | 'baseUrl'>): string {
  if (config.providerId && AI_PROVIDER_PRESETS.some((p) => p.id === config.providerId)) {
    return config.providerId;
  }
  const normalized = normalizeProviderUrl(config.baseUrl);
  if (!normalized) return 'custom';
  const matched = AI_PROVIDER_PRESETS.find(
    (p) => p.baseUrl && normalizeProviderUrl(p.baseUrl) === normalized
  );
  return matched ? matched.id : 'custom';
}

export function getSavedProviderProfiles(): Record<string, AiProviderProfile> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_AI_PROVIDER_PROFILES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const decrypted: Record<string, AiProviderProfile> = {};
      for (const [id, profile] of Object.entries(parsed as Record<string, AiProviderProfile>)) {
        if (!profile || typeof profile !== 'object') continue;
        decrypted[id] = {
          ...profile,
          apiKey: typeof profile.apiKey === 'string' ? decryptSecret(profile.apiKey) : '',
        };
      }
      return decrypted;
    }
  } catch (nonFatalErr) {
    reportNonFatalError('aiProviders', nonFatalErr);
  }
  return {};
}

export function saveAllProviderProfiles(profiles: Record<string, AiProviderProfile>): void {
  try {
    let existingRawMap: Record<string, Partial<AiProviderProfile>> = {};
    if (!isVaultHydrated()) {
      try {
        const existingRaw = localStorage.getItem(STORAGE_KEY_AI_PROVIDER_PROFILES);
        if (existingRaw) {
          const parsed = JSON.parse(existingRaw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            existingRawMap = parsed;
          }
        }
      } catch (nonFatalErr) {
        reportNonFatalError('aiProviders', nonFatalErr);
      }
    }
    const encrypted: Record<string, AiProviderProfile> = {};
    for (const [id, profile] of Object.entries(profiles)) {
      if (!profile || typeof profile !== 'object') continue;
      let storedKey = profile.apiKey ? encryptSecret(profile.apiKey) : '';
      if (!profile.apiKey && !isVaultHydrated()) {
        const prevRawKey = existingRawMap[id]?.apiKey;
        if (typeof prevRawKey === 'string' && prevRawKey.startsWith(ENC_V2_PREFIX)) {
          storedKey = prevRawKey;
        }
      }
      encrypted[id] = {
        ...profile,
        apiKey: storedKey,
      };
    }
    localStorage.setItem(STORAGE_KEY_AI_PROVIDER_PROFILES, JSON.stringify(encrypted));
    scheduleAiConfigMirrorSync();
  } catch (nonFatalErr) {
    reportNonFatalError('aiProviders', nonFatalErr);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AI_PROVIDER_PROFILES_UPDATED_EVENT));
  }
}

export function upsertProviderProfile(profile: AiProviderProfile): Record<string, AiProviderProfile> {
  const all = getSavedProviderProfiles();
  const prev = all[profile.providerId];
  const mergedBaseUrl = profile.baseUrl ?? prev?.baseUrl ?? '';
  const mergedModel = profile.model ?? prev?.model ?? '';
  const mergedKey = profile.apiKey ?? prev?.apiKey ?? '';
  const hasCompleteFields =
    mergedBaseUrl.trim().length > 0 &&
    mergedModel.trim().length > 0 &&
    (mergedKey.trim().length > 0 || isLocalKeylessUrl(mergedBaseUrl));

  all[profile.providerId] = {
    ...prev,
    ...profile,
    models: profile.models && profile.models.length > 0 ? profile.models : prev?.models,
    configured: profile.configured !== undefined ? profile.configured : hasCompleteFields,
    updatedAt: Date.now(),
  };
  saveAllProviderProfiles(all);
  return all;
}

/**
 * Returns true ONLY when a provider channel has complete, usable configuration:
 * - Non-empty Base URL AND non-empty Model Name
 * - Non-empty API Key (for remote/cloud channels), OR explicitly saved/verified (`configured: true`)
 *   for local keyless channels (Ollama / LM Studio / localhost).
 * Simply clicking a preset card to preview its default URL never counts as configured.
 */
export function isProviderProfileConfigured(
  providerId: string,
  profile?: AiProviderProfile
): boolean {
  if (!profile) return false;
  const hasUrl = Boolean(profile.baseUrl?.trim());
  const hasModel = Boolean(profile.model?.trim());
  if (!hasUrl || !hasModel) return false;

  const hasKey = Boolean(profile.apiKey?.trim());
  if (hasKey) return true;

  // Keyless local endpoints (Ollama / LM Studio / localhost) require explicit user confirmation
  // (saved as active, passed connection test, or fetched models) rather than mere preset browsing
  if (providerId === 'ollama' || providerId === 'lmstudio' || isLocalKeylessUrl(profile.baseUrl)) {
    return profile.configured === true;
  }
  return false;
}

interface PortableAiConfigFile {
  version: number;
  updatedAt: number;
  aiConfig?: Record<string, unknown> | null;
  providerProfiles?: Record<string, Partial<AiProviderProfile>> | null;
}

let aiConfigMirrorTimer: ReturnType<typeof setTimeout> | null = null;

function readRawJsonObject(key: string): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasAnyConfiguredRawAiState(
  aiCfg: Record<string, unknown> | null,
  profiles: Record<string, unknown> | null
): boolean {
  if (aiCfg && typeof aiCfg.apiKey === 'string' && aiCfg.apiKey.trim().length > 0) {
    return true;
  }
  if (profiles) {
    for (const val of Object.values(profiles)) {
      if (!val || typeof val !== 'object') continue;
      const p = val as Partial<AiProviderProfile>;
      if (typeof p.apiKey === 'string' && p.apiKey.trim().length > 0) return true;
      if (p.configured === true) return true;
    }
  }
  return false;
}

/**
 * Mirrors Vault-encrypted `atermio_ai_config` and `atermio_ai_provider_profiles` from localStorage
 * to `<active_data_dir>/ai_config.json` so AI settings survive portable-to-setup upgrades.
 */
export async function syncAiConfigToDiskMirrorNow(): Promise<string | null> {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return null;
  try {
    const aiConfig = readRawJsonObject(STORAGE_KEY_AI_CONFIG);
    const providerProfiles = readRawJsonObject(STORAGE_KEY_AI_PROVIDER_PROFILES) as Record<
      string,
      Partial<AiProviderProfile>
    > | null;
    if (!aiConfig && !providerProfiles) return null;
    const payload: PortableAiConfigFile = {
      version: 1,
      updatedAt: Date.now(),
      aiConfig,
      providerProfiles,
    };
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('save_portable_ai_config_file', {
      json: JSON.stringify(payload, null, 2),
    });
  } catch {
    return null;
  }
}

export function scheduleAiConfigMirrorSync(delayMs: number = 400): void {
  if (typeof window === 'undefined') return;
  if (aiConfigMirrorTimer) {
    clearTimeout(aiConfigMirrorTimer);
  }
  aiConfigMirrorTimer = setTimeout(() => {
    aiConfigMirrorTimer = null;
    void syncAiConfigToDiskMirrorNow();
  }, delayMs);
}

/**
 * Restores `atermio_ai_config` and `atermio_ai_provider_profiles` from `<active_data_dir>/ai_config.json`
 * when localStorage has no configured AI channel (e.g. fresh install or portable-to-setup switch).
 */
export async function initAiConfigDiskMirror(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return false;
  try {
    const localCfg = readRawJsonObject(STORAGE_KEY_AI_CONFIG);
    const localProfiles = readRawJsonObject(STORAGE_KEY_AI_PROVIDER_PROFILES);
    if (!hasAnyConfiguredRawAiState(localCfg, localProfiles)) {
      const { invoke } = await import('@tauri-apps/api/core');
      const raw = await invoke<string | null>('load_portable_ai_config_file');
      if (raw && raw.trim()) {
        const parsed = JSON.parse(raw) as Partial<PortableAiConfigFile>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          let restored = false;
          if (parsed.aiConfig && typeof parsed.aiConfig === 'object' && !Array.isArray(parsed.aiConfig)) {
            localStorage.setItem(STORAGE_KEY_AI_CONFIG, JSON.stringify(parsed.aiConfig));
            restored = true;
          }
          if (
            parsed.providerProfiles &&
            typeof parsed.providerProfiles === 'object' &&
            !Array.isArray(parsed.providerProfiles)
          ) {
            localStorage.setItem(
              STORAGE_KEY_AI_PROVIDER_PROFILES,
              JSON.stringify(parsed.providerProfiles)
            );
            restored = true;
          }
          if (restored) {
            await hydrateVaultSecretsFromStorage();
            window.dispatchEvent(new CustomEvent(AI_CONFIG_STORAGE_SYNCED_EVENT));
            window.dispatchEvent(new CustomEvent(AI_PROVIDER_PROFILES_UPDATED_EVENT));
            return true;
          }
        }
      }
    }
    if (hasAnyConfiguredRawAiState(localCfg, localProfiles)) {
      await syncAiConfigToDiskMirrorNow();
    }
    return false;
  } catch {
    return false;
  }
}
