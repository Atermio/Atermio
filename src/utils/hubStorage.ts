import {
  HubDeployRecipe,
  HubKbPack,
  HubMcpItem,
  HubRegistrySource,
  HubSkillItem,
} from '../types';
import { reportNonFatalError } from './errorHandling';

const STORAGE_KEY_HUB_SOURCES = 'atermio_hub_sources';
const STORAGE_KEY_HUB_INSTALLED = 'atermio_hub_installed';
const STORAGE_KEY_HUB_SKILL_OVERRIDES = 'atermio_hub_skill_overrides';
const STORAGE_KEY_HUB_MCP_OVERRIDES = 'atermio_hub_mcp_overrides';
const STORAGE_KEY_HUB_RECIPE_OVERRIDES = 'atermio_hub_recipe_overrides';
const STORAGE_KEY_HUB_KB_OVERRIDES = 'atermio_hub_kb_overrides';

export const DEFAULT_HUB_SOURCES: HubRegistrySource[] = [
  {
    id: 'builtin-official',
    name: 'Atermio Official Built-in Catalog',
    url: 'builtin://official',
    trust: 'official',
    enabled: true,
  },
];

export function getHubSources(): HubRegistrySource[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HUB_SOURCES);
    if (!raw) return DEFAULT_HUB_SOURCES;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_HUB_SOURCES;
    const hasBuiltin = parsed.some(
      (s: unknown) => Boolean(s && typeof s === 'object' && (s as { id?: unknown }).id === 'builtin-official')
    );
    return hasBuiltin ? parsed : [...DEFAULT_HUB_SOURCES, ...parsed];
  } catch {
    return DEFAULT_HUB_SOURCES;
  }
}

export function saveHubSources(sources: HubRegistrySource[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_HUB_SOURCES, JSON.stringify(sources));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('atermio_hub_updated'));
    }
  } catch (err) {
    console.error('Failed saving Hub sources:', err);
  }
}

export interface HubInstalledRecord {
  id: string;
  kind: 'skill' | 'mcp' | 'recipe' | 'kb';
  version: string;
  installedAt: number;
}

export function getHubInstalledRecords(): HubInstalledRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HUB_INSTALLED);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function markHubItemInstalled(
  id: string,
  kind: HubInstalledRecord['kind'],
  version: string
): void {
  const list = getHubInstalledRecords().filter((r) => !(r.id === id && r.kind === kind));
  list.push({ id, kind, version, installedAt: Date.now() });
  try {
    localStorage.setItem(STORAGE_KEY_HUB_INSTALLED, JSON.stringify(list));
    window.dispatchEvent(new CustomEvent('atermio_hub_updated'));
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
}

export function unmarkHubItemInstalled(id: string, kind: HubInstalledRecord['kind']): void {
  const list = getHubInstalledRecords().filter((r) => !(r.id === id && r.kind === kind));
  try {
    localStorage.setItem(STORAGE_KEY_HUB_INSTALLED, JSON.stringify(list));
    window.dispatchEvent(new CustomEvent('atermio_hub_updated'));
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
}

export function getHubCustomSkills(): Record<string, HubSkillItem> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HUB_SKILL_OVERRIDES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, HubSkillItem>;
    }
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
  return {};
}

export function saveHubCustomSkills(map: Record<string, HubSkillItem>): void {
  try {
    localStorage.setItem(STORAGE_KEY_HUB_SKILL_OVERRIDES, JSON.stringify(map));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('atermio_hub_updated'));
      window.dispatchEvent(new CustomEvent('atermio_scheduler_updated'));
    }
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
}

export function getHubCustomMcps(): Record<string, HubMcpItem> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HUB_MCP_OVERRIDES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, HubMcpItem>;
    }
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
  return {};
}

export function saveHubCustomMcps(map: Record<string, HubMcpItem>): void {
  try {
    localStorage.setItem(STORAGE_KEY_HUB_MCP_OVERRIDES, JSON.stringify(map));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('atermio_hub_updated'));
    }
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
}

export function getHubCustomRecipes(): Record<string, HubDeployRecipe> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HUB_RECIPE_OVERRIDES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, HubDeployRecipe>;
    }
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
  return {};
}

export function saveHubCustomRecipes(map: Record<string, HubDeployRecipe>): void {
  try {
    localStorage.setItem(STORAGE_KEY_HUB_RECIPE_OVERRIDES, JSON.stringify(map));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('atermio_hub_updated'));
    }
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
}

export function getHubCustomKbs(): Record<string, HubKbPack> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HUB_KB_OVERRIDES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, HubKbPack>;
    }
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
  return {};
}

export function saveHubCustomKbs(map: Record<string, HubKbPack>): void {
  try {
    localStorage.setItem(STORAGE_KEY_HUB_KB_OVERRIDES, JSON.stringify(map));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('atermio_hub_updated'));
    }
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
}
