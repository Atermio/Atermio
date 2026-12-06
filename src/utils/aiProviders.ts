import { AiConfig } from '../types';
import { encryptSecret, decryptSecret } from './sessionStorage';
import { ENC_V2_PREFIX, isVaultHydrated } from './vault';
import { reportNonFatalError } from './errorHandling';

export const STORAGE_KEY_AI_PROVIDER_PROFILES = 'aiterminal_ai_provider_profiles';
export const AI_PROVIDER_PROFILES_UPDATED_EVENT = 'aiterminal_ai_provider_profiles_updated';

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
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'qwen',
    category: 'cn',
    nameKey: 'preset_qwen_name',
    descKey: 'preset_qwen_desc',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen3-coder-plus'],
  },
  {
    id: 'zhipu',
    category: 'cn',
    nameKey: 'preset_zhipu_name',
    descKey: 'preset_zhipu_desc',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    suggestedModels: ['glm-4-plus', 'glm-4-air', 'glm-4-flash'],
  },
  {
    id: 'kimi',
    category: 'cn',
    nameKey: 'preset_kimi_name',
    descKey: 'preset_kimi_desc',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0711-preview',
    suggestedModels: ['kimi-k2-0711-preview', 'moonshot-v1-32k', 'moonshot-v1-128k'],
  },
  {
    id: 'doubao',
    category: 'cn',
    nameKey: 'preset_doubao_name',
    descKey: 'preset_doubao_desc',
    baseUrl: 'https://ark.cn-beijing.volces.com/v3',
    defaultModel: 'doubao-seed-1-6-250615',
    suggestedModels: ['doubao-seed-1-6-250615', 'doubao-1-5-pro-32k-250115'],
  },
  {
    id: 'siliconflow',
    category: 'cn',
    nameKey: 'preset_siliconflow_name',
    descKey: 'preset_siliconflow_desc',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    suggestedModels: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct'],
  },
  {
    id: 'hunyuan',
    category: 'cn',
    nameKey: 'preset_hunyuan_name',
    descKey: 'preset_hunyuan_desc',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    defaultModel: 'hunyuan-turbos-latest',
    suggestedModels: ['hunyuan-turbos-latest', 'hunyuan-t1-latest'],
  },
  {
    id: 'minimax',
    category: 'cn',
    nameKey: 'preset_minimax_name',
    descKey: 'preset_minimax_desc',
    baseUrl: 'https://api.minimaxi.com/v1',
    defaultModel: 'MiniMax-Text-01',
    suggestedModels: ['MiniMax-Text-01', 'MiniMax-M1'],
  },
  {
    id: 'qianfan',
    category: 'cn',
    nameKey: 'preset_qianfan_name',
    descKey: 'preset_qianfan_desc',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    defaultModel: 'ernie-4.5-turbo-128k',
    suggestedModels: ['ernie-4.5-turbo-128k', 'ernie-x1-turbo-32k'],
  },
  // Global & Gateways
  {
    id: 'openai',
    category: 'global',
    nameKey: 'preset_openai_name',
    descKey: 'preset_openai_desc',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1', 'o4-mini'],
  },
  {
    id: 'anthropic',
    category: 'global',
    nameKey: 'preset_anthropic_name',
    descKey: 'preset_anthropic_desc',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    suggestedModels: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-3-7-sonnet-latest'],
  },
  {
    id: 'gemini',
    category: 'global',
    nameKey: 'preset_gemini_name',
    descKey: 'preset_gemini_desc',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  },
  {
    id: 'openrouter',
    category: 'global',
    nameKey: 'preset_openrouter_name',
    descKey: 'preset_openrouter_desc',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    suggestedModels: ['anthropic/claude-sonnet-4', 'openai/gpt-4o', 'deepseek/deepseek-chat-v3-0324'],
  },
  {
    id: 'xai',
    category: 'global',
    nameKey: 'preset_xai_name',
    descKey: 'preset_xai_desc',
    baseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-3-mini',
    suggestedModels: ['grok-3-mini', 'grok-3'],
  },
  {
    id: 'groq',
    category: 'global',
    nameKey: 'preset_groq_name',
    descKey: 'preset_groq_desc',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    suggestedModels: ['llama-3.3-70b-versatile', 'qwen-qwq-32b'],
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
