import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { openUrl } from '@tauri-apps/plugin-opener';
import { getErrorMessage } from './errorHandling';

export const CURRENT_APP_VERSION = '0.1.0';
export const DEFAULT_UPDATE_SERVER_URL =
  'https://api.github.com/repos/xiaoxiaofengye/aiterminal/releases/latest';
export const GITEE_UPDATE_URL_TEMPLATE =
  'https://gitee.com/api/v5/repos/<owner>/<repo>/releases/latest';
export const CUSTOM_JSON_UPDATE_URL_TEMPLATE =
  'https://example.com/aiterminal/latest.json';

const STORAGE_KEY_UPDATE_URL = 'aiterminal_update_server_url';

export type UpdatePlatform = 'windows' | 'macos' | 'linux';

export interface UpdateDownloadProgressPayload {
  downloaded: number;
  total?: number | null;
  percent: number;
}

export interface UpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseNotes: string;
  downloadUrl?: string;
  assetName?: string;
  releasePageUrl?: string;
  publishDate?: string;
  isSimulated?: boolean;
  error?: string;
}

interface ReleaseAssetLike {
  name?: string;
  browser_download_url?: string;
}

interface ReleasePayloadLike {
  tag_name?: string;
  version?: string;
  name?: string;
  body?: string;
  releaseNotes?: string;
  notes?: string;
  published_at?: string;
  created_at?: string;
  publishDate?: string;
  html_url?: string;
  releasePageUrl?: string;
  downloadUrl?: string;
  url?: string;
  assets?: ReleaseAssetLike[];
  platforms?: Partial<Record<UpdatePlatform, string | { url?: string; fileName?: string }>>;
}

let cachedAppVersion: string | null = null;

export async function getCurrentAppVersion(): Promise<string> {
  if (cachedAppVersion) return cachedAppVersion;
  try {
    const v = await getVersion();
    if (v && v.trim()) {
      cachedAppVersion = v.trim();
      return cachedAppVersion;
    }
  } catch {
    // Non-Tauri browser preview fallback
  }
  return CURRENT_APP_VERSION;
}

export function detectRuntimePlatform(): UpdatePlatform {
  if (typeof navigator === 'undefined') return 'windows';
  const raw = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
  if (raw.includes('mac') || raw.includes('darwin')) return 'macos';
  if (raw.includes('linux') || raw.includes('x11')) return 'linux';
  return 'windows';
}

export function getUpdateServerUrl(): string {
  try {
    const saved = localStorage.getItem(STORAGE_KEY_UPDATE_URL);
    return saved?.trim() ? saved.trim() : DEFAULT_UPDATE_SERVER_URL;
  } catch {
    return DEFAULT_UPDATE_SERVER_URL;
  }
}

export function setUpdateServerUrl(url: string): void {
  try {
    const trimmed = url.trim();
    if (!trimmed) {
      localStorage.removeItem(STORAGE_KEY_UPDATE_URL);
    } else {
      localStorage.setItem(STORAGE_KEY_UPDATE_URL, trimmed);
    }
  } catch (err) {
    console.error('Failed to save update server URL:', err);
  }
}

/**
 * Compares two SemVer strings (`v0.2.0` vs `0.1.0`, ignoring optional `-prerelease` / `+build` suffix).
 * Returns 1 if v1 > v2, -1 if v1 < v2, 0 if equal.
 */
export function compareVersions(v1: string, v2: string): number {
  const normalize = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split(/[+-]/)[0]
      .split('.')
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const p1 = normalize(v1);
  const p2 = normalize(v2);
  const len = Math.max(p1.length, p2.length);
  for (let i = 0; i < len; i++) {
    const n1 = p1[i] || 0;
    const n2 = p2[i] || 0;
    if (n1 > n2) return 1;
    if (n1 < n2) return -1;
  }
  return 0;
}

function isIgnoredAsset(nameLower: string): boolean {
  return (
    nameLower.endsWith('.sig') ||
    nameLower.endsWith('.asc') ||
    nameLower.endsWith('.sha256') ||
    nameLower.endsWith('.sha512') ||
    nameLower.endsWith('.txt') ||
    nameLower.endsWith('.json') ||
    nameLower.includes('source code')
  );
}

function pickPlatformAsset(
  assets: ReleaseAssetLike[],
  platform: UpdatePlatform
): { downloadUrl: string; assetName?: string } | null {
  const valid = assets.filter(
    (a): a is { name?: string; browser_download_url: string } =>
      typeof a?.browser_download_url === 'string' && a.browser_download_url.trim().length > 0
  );
  if (valid.length === 0) return null;

  const rankedExtensions: Record<UpdatePlatform, string[]> = {
    windows: ['.exe', '.msi', '.zip'],
    macos: ['.dmg', '.app.tar.gz', '.pkg'],
    linux: ['.appimage', '.deb', '.rpm', '.tar.gz'],
  };

  for (const ext of rankedExtensions[platform]) {
    const match = valid.find((a) => {
      const label = (a.name || a.browser_download_url).toLowerCase();
      return !isIgnoredAsset(label) && label.endsWith(ext);
    });
    if (match) {
      return {
        downloadUrl: match.browser_download_url.trim(),
        assetName: match.name?.trim() || undefined,
      };
    }
  }

  return null;
}

function deriveReleasePageUrl(
  payload: ReleasePayloadLike,
  tagName: string,
  sourceUrl?: string
): string | undefined {
  if (typeof payload.html_url === 'string' && payload.html_url.trim()) {
    return payload.html_url.trim();
  }
  if (typeof payload.releasePageUrl === 'string' && payload.releasePageUrl.trim()) {
    return payload.releasePageUrl.trim();
  }
  if (!sourceUrl) return undefined;
  // Gitee API `/api/v5/repos/{owner}/{repo}/releases/latest` omits `html_url`; construct it cleanly.
  const giteeMatch = sourceUrl.match(
    /^https?:\/\/gitee\.com\/api\/v5\/repos\/([^/]+)\/([^/]+)\/releases/i
  );
  if (giteeMatch && tagName) {
    return `https://gitee.com/${giteeMatch[1]}/${giteeMatch[2]}/releases/tag/${encodeURIComponent(tagName)}`;
  }
  const ghMatch = sourceUrl.match(
    /^https?:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/releases/i
  );
  if (ghMatch && tagName) {
    return `https://github.com/${ghMatch[1]}/${ghMatch[2]}/releases/tag/${encodeURIComponent(tagName)}`;
  }
  return undefined;
}

/**
 * Pure parser supporting GitHub Releases API, Gitee Releases API, and custom static `latest.json`.
 */
export function parseUpdateReleasePayload(
  rawData: unknown,
  currentVersion: string,
  platform: UpdatePlatform = detectRuntimePlatform(),
  sourceUrl?: string
): UpdateInfo {
  const normalizedObj: ReleasePayloadLike | null = Array.isArray(rawData)
    ? ((rawData[0] as ReleasePayloadLike | undefined) ?? null)
    : rawData && typeof rawData === 'object'
    ? (rawData as ReleasePayloadLike)
    : null;

  if (!normalizedObj) {
    throw new Error('Release manifest JSON is empty or malformed');
  }

  const rawTag = (normalizedObj.tag_name || normalizedObj.version || '').trim();
  const latestVersion = rawTag.replace(/^v/i, '');
  if (!latestVersion) {
    throw new Error('Release manifest missing version / tag_name field');
  }

  const hasUpdate = compareVersions(latestVersion, currentVersion) > 0;
  const releaseNotes = (
    normalizedObj.body ||
    normalizedObj.releaseNotes ||
    normalizedObj.notes ||
    ''
  ).trim();
  const publishDate =
    normalizedObj.published_at || normalizedObj.created_at || normalizedObj.publishDate;
  const releasePageUrl = deriveReleasePageUrl(normalizedObj, rawTag || latestVersion, sourceUrl);

  let downloadUrl: string | undefined;
  let assetName: string | undefined;

  // 1. Custom `platforms.<os>` override in static `latest.json`
  const platformEntry = normalizedObj.platforms?.[platform];
  if (typeof platformEntry === 'string' && platformEntry.trim()) {
    downloadUrl = platformEntry.trim();
  } else if (platformEntry && typeof platformEntry === 'object' && platformEntry.url?.trim()) {
    downloadUrl = platformEntry.url.trim();
    assetName = platformEntry.fileName?.trim() || undefined;
  }

  // 2. GitHub / Gitee `assets[]` platform matching
  if (!downloadUrl && Array.isArray(normalizedObj.assets)) {
    const picked = pickPlatformAsset(normalizedObj.assets, platform);
    if (picked) {
      downloadUrl = picked.downloadUrl;
      assetName = picked.assetName;
    }
  }

  // 3. Direct top-level `downloadUrl` / `url` in simple custom manifests
  if (!downloadUrl) {
    const direct = (normalizedObj.downloadUrl || normalizedObj.url || '').trim();
    if (direct && !direct.includes('/api/v5/repos/') && !direct.includes('api.github.com/repos/')) {
      downloadUrl = direct;
    }
  }

  return {
    hasUpdate,
    currentVersion,
    latestVersion,
    releaseNotes,
    downloadUrl,
    assetName,
    releasePageUrl,
    publishDate,
    isSimulated: false,
  };
}

/**
 * Checks for software updates against GitHub Releases API, Gitee Releases API, or a custom JSON endpoint.
 */
export async function checkForUpdates(
  customUrl?: string,
  forceSimulateNewVersion: boolean = false
): Promise<UpdateInfo> {
  const currentVersion = await getCurrentAppVersion();
  const targetUrl = (customUrl?.trim() || getUpdateServerUrl()).trim();

  if (forceSimulateNewVersion) {
    await new Promise((resolve) => setTimeout(resolve, 450));
    return {
      hasUpdate: true,
      currentVersion,
      latestVersion: '0.2.0',
      releaseNotes:
        '### v0.2.0 (Simulated Preview)\n' +
        '- Verified GitHub Releases / Gitee Releases / static latest.json update workflow\n' +
        '- Real streaming installer download with progress bar and one-click installer launch\n' +
        '- Cross-platform asset selection for Windows (.exe/.msi), macOS (.dmg), and Linux (.AppImage/.deb)',
      downloadUrl: 'https://github.com/xiaoxiaofengye/aiterminal/releases/download/v0.2.0/AITerminal_0.2.0_x64-setup.exe',
      assetName: 'AITerminal_0.2.0_x64-setup.exe',
      releasePageUrl: 'https://github.com/xiaoxiaofengye/aiterminal/releases/tag/v0.2.0',
      publishDate: new Date().toISOString().split('T')[0],
      isSimulated: true,
    };
  }

  try {
    const isTauriRuntime =
      typeof window !== 'undefined' &&
      Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
    let bodyText: string;
    if (isTauriRuntime) {
      bodyText = await invoke<string>('fetch_update_manifest', { url: targetUrl });
    } else {
      const res = await fetch(targetUrl, {
        headers: { Accept: 'application/vnd.github+json, application/json' },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      bodyText = await res.text();
    }

    const parsed = JSON.parse(bodyText) as unknown;
    return parseUpdateReleasePayload(
      parsed,
      currentVersion,
      detectRuntimePlatform(),
      targetUrl
    );
  } catch (err) {
    return {
      hasUpdate: false,
      currentVersion,
      latestVersion: currentVersion,
      releaseNotes: '',
      error: getErrorMessage(err),
      isSimulated: false,
    };
  }
}

export async function downloadUpdatePackage(
  downloadUrl: string,
  fileName?: string
): Promise<string> {
  return await invoke<string>('download_update_installer', {
    url: downloadUrl,
    fileName: fileName || null,
  });
}

export async function launchDownloadedInstaller(filePath: string): Promise<void> {
  await invoke('open_path_in_os', { path: filePath });
}

export async function openReleasePageInBrowser(url: string): Promise<void> {
  try {
    await openUrl(url);
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
