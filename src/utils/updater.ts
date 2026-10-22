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
 * 比较两个语义化版本号 (例如 "0.1.0" 与 "0.2.0")
 * 若 v2 > v1 返回 1，v2 < v1 返回 -1，相等返回 0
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
 * 检查软件在线升级版本
 */
export async function checkForUpdates(
  targetUrl?: string,
  forceSimulateNewVersion?: boolean
): Promise<UpdateInfo> {
  const url = targetUrl || getUpdateServerUrl();

  // 若用户手动测试模拟升级展示
  if (forceSimulateNewVersion) {
    return {
      hasUpdate: true,
      currentVersion: CURRENT_APP_VERSION,
      latestVersion: '0.2.0',
      releaseNotes:
        '### AITerminal v0.2.0 发布特性\n- 1. 支持会话日志自动存档与目录自定义\n- 2. 新增 7 套精美主题与一键切换\n- 3. 完整中英多语言纯净支持\n- 4. 凭据 AES-256-GCM 高强度加密备份与迁移\n- 5. 跨屏长文本快速选区（Shift+点击 / Ctrl+E）',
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
      // 预留服务器未部署时友好回退为当前最新
      return {
        hasUpdate: false,
        currentVersion: CURRENT_APP_VERSION,
        latestVersion: CURRENT_APP_VERSION,
        releaseNotes: '当前运行的已是最新稳定版本。',
      };
    }

    const data = await res.json();
    let remoteVersion = '';
    let notes = '';
    let downloadUrl = '';
    let publishedAt = '';

    // 支持标准 GitHub Release JSON 结构
    if (data.tag_name) {
      remoteVersion = data.tag_name.replace(/^[vV]/, '');
      notes = data.body || '';
      publishedAt = data.published_at || '';
      if (Array.isArray(data.assets) && data.assets.length > 0) {
        const exeAsset = data.assets.find((a: any) => a.name?.endsWith('.exe'));
        downloadUrl = exeAsset ? exeAsset.browser_download_url : data.assets[0].browser_download_url;
      }
    } else if (data.version) {
      // 支持自定义 REST API 结构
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
        releaseNotes: notes || '官方发布了更新，包含了性能优化与缺陷修复。',
        downloadUrl,
        publishedAt,
      };
    }

    return {
      hasUpdate: false,
      currentVersion: CURRENT_APP_VERSION,
      latestVersion: remoteVersion || CURRENT_APP_VERSION,
      releaseNotes: '当前运行的已是最新稳定版本。',
    };
  } catch {
    // 网络不通或升级服务器尚未启动时，优雅返回无更新状态
    return {
      hasUpdate: false,
      currentVersion: CURRENT_APP_VERSION,
      latestVersion: CURRENT_APP_VERSION,
      releaseNotes: '当前官方在线升级服务器正处于预备接入阶段。当前已是最新版。',
    };
  }
}
