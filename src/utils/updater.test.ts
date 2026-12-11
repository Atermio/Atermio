import { describe, expect, it } from 'vitest';
import { compareVersions, parseUpdateReleasePayload } from './updater';

describe('updater version comparison and manifest parsing', () => {
  it('compares SemVer strings accurately across prefixes and multi-digit segments', () => {
    expect(compareVersions('v0.2.0', '0.1.0')).toBe(1);
    expect(compareVersions('0.1.10', '0.1.2')).toBe(1);
    expect(compareVersions('v0.1.0', '0.1.0')).toBe(0);
    expect(compareVersions('0.1.0-beta.1', '0.1.0')).toBe(0);
    expect(compareVersions('0.0.9', '0.1.0')).toBe(-1);
  });

  it('parses GitHub Releases API payload and picks matching OS installer', () => {
    const githubRelease = {
      tag_name: 'v0.2.1',
      body: 'Bug fixes and performance improvements.',
      published_at: '2026-12-10T08:00:00Z',
      html_url: 'https://github.com/xiaoxiaofengye/aiterminal/releases/tag/v0.2.1',
      assets: [
        {
          name: 'AITerminal_0.2.1_x64-setup.exe.sig',
          browser_download_url: 'https://github.com/x/y/releases/download/v0.2.1/setup.exe.sig',
        },
        {
          name: 'AITerminal_0.2.1_x64-setup.exe',
          browser_download_url: 'https://github.com/x/y/releases/download/v0.2.1/AITerminal_0.2.1_x64-setup.exe',
        },
        {
          name: 'AITerminal_0.2.1_aarch64.dmg',
          browser_download_url: 'https://github.com/x/y/releases/download/v0.2.1/AITerminal_0.2.1_aarch64.dmg',
        },
        {
          name: 'AITerminal_0.2.1_amd64.AppImage',
          browser_download_url: 'https://github.com/x/y/releases/download/v0.2.1/AITerminal_0.2.1_amd64.AppImage',
        },
      ],
    };

    const win = parseUpdateReleasePayload(githubRelease, '0.1.0', 'windows');
    expect(win.hasUpdate).toBe(true);
    expect(win.latestVersion).toBe('0.2.1');
    expect(win.assetName).toBe('AITerminal_0.2.1_x64-setup.exe');
    expect(win.downloadUrl).toContain('x64-setup.exe');
    expect(win.releasePageUrl).toBe('https://github.com/xiaoxiaofengye/aiterminal/releases/tag/v0.2.1');

    const mac = parseUpdateReleasePayload(githubRelease, '0.1.0', 'macos');
    expect(mac.assetName).toBe('AITerminal_0.2.1_aarch64.dmg');

    const linux = parseUpdateReleasePayload(githubRelease, '0.1.0', 'linux');
    expect(linux.assetName).toBe('AITerminal_0.2.1_amd64.AppImage');
  });

  it('parses Gitee Releases API payload and derives release page URL when html_url is absent', () => {
    const giteeRelease = {
      tag_name: 'v0.3.0',
      body: 'Gitee release notes',
      created_at: '2026-12-11T00:00:00+08:00',
      assets: [
        {
          name: 'Source code (zip)',
          browser_download_url: 'https://gitee.com/myorg/aiterminal/repository/archive/v0.3.0.zip',
        },
        {
          name: 'AITerminal_0.3.0_x64_en-US.msi',
          browser_download_url: 'https://gitee.com/myorg/aiterminal/releases/download/v0.3.0/AITerminal_0.3.0_x64_en-US.msi',
        },
      ],
    };

    const parsed = parseUpdateReleasePayload(
      giteeRelease,
      '0.1.0',
      'windows',
      'https://gitee.com/api/v5/repos/myorg/aiterminal/releases/latest'
    );
    expect(parsed.hasUpdate).toBe(true);
    expect(parsed.latestVersion).toBe('0.3.0');
    expect(parsed.assetName).toBe('AITerminal_0.3.0_x64_en-US.msi');
    expect(parsed.downloadUrl).toContain('.msi');
    expect(parsed.releasePageUrl).toBe('https://gitee.com/myorg/aiterminal/releases/tag/v0.3.0');
    expect(parsed.publishDate).toBe('2026-12-11T00:00:00+08:00');
  });

  it('parses custom static latest.json with per-platform URLs', () => {
    const manifest = {
      version: '0.2.5',
      releaseNotes: 'Enterprise mirror release',
      releasePageUrl: 'https://mirror.internal/aiterminal/',
      platforms: {
        windows: {
          url: 'https://mirror.internal/aiterminal/AITerminal-0.2.5-setup.exe',
          fileName: 'AITerminal-0.2.5-setup.exe',
        },
        linux: 'https://mirror.internal/aiterminal/AITerminal-0.2.5.AppImage',
      },
    };

    const win = parseUpdateReleasePayload(manifest, '0.2.5', 'windows');
    expect(win.hasUpdate).toBe(false);
    expect(win.downloadUrl).toBe('https://mirror.internal/aiterminal/AITerminal-0.2.5-setup.exe');
    expect(win.assetName).toBe('AITerminal-0.2.5-setup.exe');

    const linux = parseUpdateReleasePayload(manifest, '0.1.0', 'linux');
    expect(linux.hasUpdate).toBe(true);
    expect(linux.downloadUrl).toBe('https://mirror.internal/aiterminal/AITerminal-0.2.5.AppImage');
  });
});
