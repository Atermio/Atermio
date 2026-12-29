import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { openUrl } from '@tauri-apps/plugin-opener';
import { version as PACKAGE_APP_VERSION } from '../../package.json';
import { getErrorMessage } from './errorHandling';

export const CURRENT_APP_VERSION: string = PACKAGE_APP_VERSION;
export const DEFAULT_UPDATE_SERVER_URL =
  'https://api.github.com/repos/Atermio/Atermio/releases/latest';
export const GITEE_UPDATE_URL_TEMPLATE =
  'https://gitee.com/api/v5/repos/<owner>/<repo>/releases/latest';
export const CUSTOM_JSON_UPDATE_URL_TEMPLATE =
  'https://example.com/atermio/latest.json';

const STORAGE_KEY_UPDATE_URL = 'atermio_update_server_url';
const STORAGE_KEY_AUTO_CHECK = 'atermio_update_auto_check';
const STORAGE_KEY_CHECK_INTERVAL_HOURS = 'atermio_update_check_interval_hours';
const STORAGE_KEY_LAST_CHECKED_AT = 'atermio_update_last_checked_at';
const STORAGE_KEY_SKIPPED_VERSION = 'atermio_update_skipped_version';

export const UPDATE_PREFS_UPDATED_EVENT = 'atermio-update-prefs-updated';
export const DEFAULT_CHECK_INTERVAL_HOURS = 24;
export const STARTUP_CHECK_DELAY_MS = 8_000;
export const STARTUP_CHECK_DEBOUNCE_MS = 10 * 60_000;
export const BACKGROUND_POLL_TICK_MS = 30 * 60_000;
export const BACKGROUND_ERROR_RETRY_MS = 10 * 60_000;

export type UpdatePlatform = 'windows' | 'macos' | 'linux';
export type UpdateArch = 'x64' | 'x86' | 'arm64';
export type UpdatePlatformArchKey = `${UpdatePlatform}-${UpdateArch}`;

export interface UpdateDownloadProgressPayload {
  url?: string;
  downloaded: number;
  total?: number | null;
  percent: number;
}

export interface UpdateDownloadSnapshot {
  status: 'idle' | 'downloading' | 'completed' | 'error';
  url?: string | null;
  fileName?: string | null;
  downloaded: number;
  total?: number | null;
  percent: number;
  filePath?: string | null;
  error?: string | null;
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
  platforms?: Partial<
    Record<UpdatePlatform | UpdatePlatformArchKey, string | { url?: string; fileName?: string }>
  >;
}

let cachedAppVersion: string | null = null;
let cachedRuntimeArch: UpdateArch | null = null;
let inflightRealCheckPromise: Promise<UpdateInfo> | null = null;
let inflightRealCheckUrl: string | null = null;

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

export function normalizeRuntimeArch(raw?: string | null): UpdateArch {
  const s = (raw || '').trim().toLowerCase();
  if (s === 'aarch64' || s === 'arm64' || s.includes('aarch64') || s.includes('arm64')) {
    return 'arm64';
  }
  if (
    s === 'x86_64' ||
    s === 'x64' ||
    s === 'amd64' ||
    s === 'win64' ||
    s.includes('x86_64') ||
    s.includes('x86-64') ||
    s.includes('amd64') ||
    s.includes('win64') ||
    s.includes('wow64')
  ) {
    return 'x64';
  }
  if (s === 'x86' || s === 'i686' || s === 'i386' || s === 'ia32' || s === 'win32') {
    return 'x86';
  }
  return 'x64';
}

function isTauriEnvironment(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

/**
 * Resolves the exact CPU architecture of the running binary via Rust `std::env::consts::ARCH`
 * (avoiding inaccurate browser hints such as `MacIntel` on Apple Silicon or `Win32` on x64 Windows).
 */
export async function detectRuntimeArch(): Promise<UpdateArch> {
  if (cachedRuntimeArch) return cachedRuntimeArch;
  if (isTauriEnvironment()) {
    try {
      const arch = await invoke<string>('get_runtime_arch');
      if (arch && arch.trim()) {
        cachedRuntimeArch = normalizeRuntimeArch(arch);
        return cachedRuntimeArch;
      }
    } catch {
      // Fall back to browser heuristic if command unavailable in an older shell
    }
  }
  if (typeof navigator !== 'undefined') {
    const ua = (navigator.userAgent || '').toLowerCase();
    const plat = (navigator.platform || '').toLowerCase();
    if (ua.includes('arm64') || ua.includes('aarch64')) {
      cachedRuntimeArch = 'arm64';
      return cachedRuntimeArch;
    }
    if (ua.includes('win64') || ua.includes('wow64') || ua.includes('x86_64') || ua.includes('amd64') || plat.includes('x86_64') || plat.includes('win64')) {
      cachedRuntimeArch = 'x64';
      return cachedRuntimeArch;
    }
    if (ua.includes('i686') || ua.includes('i386') || plat === 'win32') {
      cachedRuntimeArch = 'x86';
      return cachedRuntimeArch;
    }
  }
  return 'x64';
}

function emitUpdatePrefsChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(UPDATE_PREFS_UPDATED_EVENT));
  }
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
    emitUpdatePrefsChanged();
  } catch (err) {
    console.error('Failed to save update server URL:', err);
  }
}

export function getUpdateAutoCheck(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_AUTO_CHECK);
    if (raw === null) return true;
    return raw !== 'false' && raw !== '0';
  } catch {
    return true;
  }
}

export function setUpdateAutoCheck(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY_AUTO_CHECK, enabled ? 'true' : 'false');
    emitUpdatePrefsChanged();
  } catch (err) {
    console.error('Failed to save update auto-check setting:', err);
  }
}

const VALID_CHECK_INTERVALS = new Set([0, 6, 12, 24, 168]);

export function getUpdateCheckIntervalHours(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CHECK_INTERVAL_HOURS);
    if (!raw) return DEFAULT_CHECK_INTERVAL_HOURS;
    const parsed = Number.parseInt(raw, 10);
    return VALID_CHECK_INTERVALS.has(parsed) ? parsed : DEFAULT_CHECK_INTERVAL_HOURS;
  } catch {
    return DEFAULT_CHECK_INTERVAL_HOURS;
  }
}

export function setUpdateCheckIntervalHours(hours: number): void {
  try {
    const normalized = VALID_CHECK_INTERVALS.has(hours) ? hours : DEFAULT_CHECK_INTERVAL_HOURS;
    localStorage.setItem(STORAGE_KEY_CHECK_INTERVAL_HOURS, String(normalized));
    emitUpdatePrefsChanged();
  } catch (err) {
    console.error('Failed to save update check interval:', err);
  }
}

export function getLastUpdateCheckedAt(): number | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_LAST_CHECKED_AT);
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function recordUpdateCheckedAt(ts: number = Date.now()): void {
  try {
    localStorage.setItem(STORAGE_KEY_LAST_CHECKED_AT, String(Math.floor(ts)));
  } catch {
    // Non-fatal storage error
  }
}

export function getSkippedUpdateVersion(): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SKIPPED_VERSION);
    return raw?.trim() ? raw.trim().replace(/^v/i, '') : null;
  } catch {
    return null;
  }
}

export function setSkippedUpdateVersion(version: string | null): void {
  try {
    const trimmed = version?.trim().replace(/^v/i, '') || '';
    if (!trimmed) {
      localStorage.removeItem(STORAGE_KEY_SKIPPED_VERSION);
    } else {
      localStorage.setItem(STORAGE_KEY_SKIPPED_VERSION, trimmed);
    }
    emitUpdatePrefsChanged();
  } catch (err) {
    console.error('Failed to save skipped update version:', err);
  }
}

export function isUpdateVersionSkipped(latestVersion: string, skippedVersion: string | null): boolean {
  if (!skippedVersion || !latestVersion) return false;
  return compareVersions(latestVersion, skippedVersion) <= 0;
}

export function shouldRunStartupUpdateCheck(
  nowMs: number,
  lastCheckedAt: number | null,
  autoCheck: boolean
): boolean {
  if (!autoCheck) return false;
  if (!lastCheckedAt) return true;
  return nowMs - lastCheckedAt >= STARTUP_CHECK_DEBOUNCE_MS;
}

export function shouldRunPeriodicUpdateCheck(
  nowMs: number,
  lastCheckedAt: number | null,
  autoCheck: boolean,
  intervalHours: number
): boolean {
  if (!autoCheck || intervalHours <= 0) return false;
  if (!lastCheckedAt) return true;
  return nowMs - lastCheckedAt >= intervalHours * 3_600_000;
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

type ClassifiedAssetArch = UpdateArch | 'universal' | 'unknown';

/**
 * Classifies an installer asset's CPU architecture from its filename/URL tokens.
 * Checks `arm64`/`aarch64` and `x86_64`/`x64`/`amd64` before `x86` so `x86_64` is never
 * misclassified as 32-bit `x86`.
 */
function classifyAssetArch(labelLower: string): ClassifiedAssetArch {
  if (/(?:^|[^a-z0-9])(universal|fat)(?:[^a-z0-9]|$)/.test(labelLower)) {
    return 'universal';
  }
  if (/(?:^|[^a-z0-9])(aarch64|arm64)(?:[^a-z0-9]|$)/.test(labelLower)) {
    return 'arm64';
  }
  if (/(?:^|[^a-z0-9])(x86_64|x86-64|amd64|x64|win64)(?:[^a-z0-9]|$)/.test(labelLower)) {
    return 'x64';
  }
  if (/(?:^|[^a-z0-9])(x86|i686|i386|ia32|win32)(?:[^a-z0-9]|$)/.test(labelLower)) {
    return 'x86';
  }
  return 'unknown';
}

function scoreAssetArch(assetArch: ClassifiedAssetArch, targetArch: UpdateArch): number {
  if (assetArch === targetArch) return 3;
  if (assetArch === 'universal') return 2;
  if (assetArch === 'unknown') return 1;
  // Explicitly mismatched architecture (e.g. aarch64.dmg on Intel Mac or x64.exe on 32-bit Windows)
  return -1;
}

function pickPlatformAsset(
  assets: ReleaseAssetLike[],
  platform: UpdatePlatform,
  arch: UpdateArch = 'x64'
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

  let best: { downloadUrl: string; assetName?: string; score: number } | null = null;

  for (let extIdx = 0; extIdx < rankedExtensions[platform].length; extIdx++) {
    const ext = rankedExtensions[platform][extIdx];
    const extScore = (rankedExtensions[platform].length - extIdx) * 100;

    for (const asset of valid) {
      const label = (asset.name || asset.browser_download_url).toLowerCase();
      if (isIgnoredAsset(label) || !label.endsWith(ext)) continue;

      const archScore = scoreAssetArch(classifyAssetArch(label), arch);
      if (archScore < 0) continue;

      // On Windows `.exe`, prefer standard installer (`-setup.exe`) over standalone portable binary
      const isPortable = platform === 'windows' && ext === '.exe' && label.includes('portable');
      const isSetup = platform === 'windows' && ext === '.exe' && (label.includes('setup') || label.includes('installer'));
      const flavorScore = isSetup ? 5 : isPortable ? 0 : 2;

      const totalScore = extScore + archScore * 10 + flavorScore;
      if (!best || totalScore > best.score) {
        best = {
          downloadUrl: asset.browser_download_url.trim(),
          assetName: asset.name?.trim() || undefined,
          score: totalScore,
        };
      }
    }
  }

  return best ? { downloadUrl: best.downloadUrl, assetName: best.assetName } : null;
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
  sourceUrl?: string,
  arch: UpdateArch = 'x64'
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

  // 1. Custom `platforms.<os>-<arch>` or `platforms.<os>` override in static `latest.json`
  const archPlatformKey: UpdatePlatformArchKey = `${platform}-${arch}`;
  const platformEntry =
    normalizedObj.platforms?.[archPlatformKey] ?? normalizedObj.platforms?.[platform];
  if (typeof platformEntry === 'string' && platformEntry.trim()) {
    downloadUrl = platformEntry.trim();
  } else if (platformEntry && typeof platformEntry === 'object' && platformEntry.url?.trim()) {
    downloadUrl = platformEntry.url.trim();
    assetName = platformEntry.fileName?.trim() || undefined;
  }

  // 2. GitHub / Gitee `assets[]` platform + architecture matching
  if (!downloadUrl && Array.isArray(normalizedObj.assets)) {
    const picked = pickPlatformAsset(normalizedObj.assets, platform, arch);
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
      downloadUrl: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_x64-setup.exe',
      assetName: 'Atermio_0.2.0_x64-setup.exe',
      releasePageUrl: 'https://github.com/Atermio/Atermio/releases/tag/v0.2.0',
      publishDate: new Date().toISOString().split('T')[0],
      isSimulated: true,
    };
  }

  // Deduplicate concurrent real update checks targeting the same endpoint
  if (inflightRealCheckPromise && inflightRealCheckUrl === targetUrl) {
    return inflightRealCheckPromise;
  }

  const runCheck = (async (): Promise<UpdateInfo> => {
    try {
      const [bodyText, arch] = await Promise.all([
        (async () => {
          if (isTauriEnvironment()) {
            return await invoke<string>('fetch_update_manifest', { url: targetUrl });
          }
          const res = await fetch(targetUrl, {
            headers: { Accept: 'application/vnd.github+json, application/json' },
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          return await res.text();
        })(),
        detectRuntimeArch(),
      ]);

      const parsed = JSON.parse(bodyText) as unknown;
      const result = parseUpdateReleasePayload(
        parsed,
        currentVersion,
        detectRuntimePlatform(),
        targetUrl,
        arch
      );
      recordUpdateCheckedAt();
      emitUpdatePrefsChanged();
      return result;
    } catch (err) {
      return {
        hasUpdate: false,
        currentVersion,
        latestVersion: currentVersion,
        releaseNotes: '',
        error: getErrorMessage(err),
        isSimulated: false,
      };
    } finally {
      if (inflightRealCheckUrl === targetUrl) {
        inflightRealCheckPromise = null;
        inflightRealCheckUrl = null;
      }
    }
  })();

  inflightRealCheckPromise = runCheck;
  inflightRealCheckUrl = targetUrl;
  return runCheck;
}

export async function getUpdateDownloadState(): Promise<UpdateDownloadSnapshot> {
  if (!isTauriEnvironment()) {
    return {
      status: 'idle',
      url: null,
      fileName: null,
      downloaded: 0,
      total: null,
      percent: 0,
      filePath: null,
      error: null,
    };
  }
  try {
    return await invoke<UpdateDownloadSnapshot>('get_update_download_state');
  } catch {
    return {
      status: 'idle',
      url: null,
      fileName: null,
      downloaded: 0,
      total: null,
      percent: 0,
      filePath: null,
      error: null,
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
  await invoke('launch_update_installer', { path: filePath });
}

export async function revealDownloadedInstallerFolder(filePath: string): Promise<void> {
  await invoke('open_path_in_os', { path: filePath });
}

export async function openReleasePageInBrowser(url: string): Promise<void> {
  try {
    await openUrl(url);
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
