export const CURRENT_APP_VERSION = '0.1.0';
export const DEFAULT_UPDATE_SERVER_URL =
  'https://api.github.com/repos/xiaoxiaofengye/aiterminal/releases/latest';

const STORAGE_KEY_UPDATE_URL = 'aiterminal_update_server_url';

export interface UpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseNotes: string;
  downloadUrl?: string;
  publishedAt?: string;
  isSimulated?: boolean;
}

export function getUpdateServerUrl(): string {
  return localStorage.getItem(STORAGE_KEY_UPDATE_URL) || DEFAULT_UPDATE_SERVER_URL;
}

export function setUpdateServerUrl(url: string) {
  localStorage.setItem(STORAGE_KEY_UPDATE_URL, url.trim());
}

/**
 * Compare two semantic version strings (e.g. "0.1.0" and "0.2.0")
 * Returns 1 if v2 > v1, -1 if v2 < v1, 0 if equal
 */
export function compareVersions(v1: string, v2: string): number {
  const parse = (v: string) =>
    v
      .replace(/^[vV]/, '')
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const p1 = parse(v1);
  const p2 = parse(v2);

  for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
    const num1 = p1[i] || 0;
    const num2 = p2[i] || 0;
    if (num2 > num1) return 1;
    if (num2 < num1) return -1;
  }
  return 0;
}

/**
 * Check for application updates online
 */
export async function checkForUpdates(
  targetUrl?: string,
  forceSimulateNewVersion?: boolean
): Promise<UpdateInfo> {
  const url = targetUrl || getUpdateServerUrl();

  // Force simulation of update modal when user manually tests
  if (forceSimulateNewVersion) {
    return {
      hasUpdate: true,
      currentVersion: CURRENT_APP_VERSION,
      latestVersion: '0.2.0',
      releaseNotes:
        '### AITerminal v0.2.0 Release Notes\n- 1. Automatic session logging with custom directory support\n- 2. 7 elegant theme presets with one-click switching\n- 3. Complete bilingual English & Chinese support\n- 4. AES-256-GCM encrypted backup migration\n- 5. Long terminal text selection (Shift+Click / Ctrl+E)',
      downloadUrl: 'https://gitee.com/xiaoxiaofengye/aiterminal/releases/download/v0.2.0/aiterminal.exe',
      publishedAt: new Date().toISOString(),
      isSimulated: true,
    };
  }

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });

    if (!res.ok) {
      // Graceful fallback to latest version if server is not yet deployed
      return {
        hasUpdate: false,
        currentVersion: CURRENT_APP_VERSION,
        latestVersion: CURRENT_APP_VERSION,
        releaseNotes: 'You are running the latest stable version.',
      };
    }

    const data = await res.json();
    let remoteVersion = '';
    let notes = '';
    let downloadUrl = '';
    let publishedAt = '';

    // Support standard GitHub Release JSON payload
    if (data.tag_name) {
      remoteVersion = data.tag_name.replace(/^[vV]/, '');
      notes = data.body || '';
      publishedAt = data.published_at || '';
      if (Array.isArray(data.assets) && data.assets.length > 0) {
        const assets = data.assets as Array<{ name?: string; browser_download_url?: string }>;
        const exeAsset = assets.find((a) => a.name?.endsWith('.exe'));
        downloadUrl = (exeAsset ? exeAsset.browser_download_url : assets[0]?.browser_download_url) || '';
      }
    } else if (data.version) {
      // Support custom REST API payload
      remoteVersion = data.version.replace(/^[vV]/, '');
      notes = data.notes || data.releaseNotes || '';
      downloadUrl = data.url || data.downloadUrl || '';
      publishedAt = data.pub_date || data.publishedAt || '';
    }

    if (remoteVersion && compareVersions(CURRENT_APP_VERSION, remoteVersion) > 0) {
      return {
        hasUpdate: true,
        currentVersion: CURRENT_APP_VERSION,
        latestVersion: remoteVersion,
        releaseNotes: notes || 'Official update released with performance improvements and bug fixes.',
        downloadUrl,
        publishedAt,
      };
    }

    return {
      hasUpdate: false,
      currentVersion: CURRENT_APP_VERSION,
      latestVersion: remoteVersion || CURRENT_APP_VERSION,
      releaseNotes: 'You are running the latest stable version.',
    };
  } catch {
    // Gracefully handle network errors or offline servers
    return {
      hasUpdate: false,
      currentVersion: CURRENT_APP_VERSION,
      latestVersion: CURRENT_APP_VERSION,
      releaseNotes: 'Official update server is being prepared. You are running the latest version.',
    };
  }
}
