import { HubRegistrySource } from '../types';
import { reportNonFatalError } from './errorHandling';

const STORAGE_KEY_HUB_SOURCES = 'aiterminal_hub_sources';
const STORAGE_KEY_HUB_INSTALLED = 'aiterminal_hub_installed';

export const DEFAULT_HUB_SOURCES: HubRegistrySource[] = [
  {
    id: 'builtin-official',
    name: 'AITerminal Official Built-in Catalog',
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
    window.dispatchEvent(new CustomEvent('aiterminal_hub_updated'));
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
    window.dispatchEvent(new CustomEvent('aiterminal_hub_updated'));
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
}

export function unmarkHubItemInstalled(id: string, kind: HubInstalledRecord['kind']): void {
  const list = getHubInstalledRecords().filter((r) => !(r.id === id && r.kind === kind));
  try {
    localStorage.setItem(STORAGE_KEY_HUB_INSTALLED, JSON.stringify(list));
    window.dispatchEvent(new CustomEvent('aiterminal_hub_updated'));
  } catch (nonFatalErr) {
    reportNonFatalError('hubStorage', nonFatalErr);
  }
}
