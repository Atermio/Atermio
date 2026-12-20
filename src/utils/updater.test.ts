import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  isUpdateVersionSkipped,
  normalizeRuntimeArch,
  parseUpdateReleasePayload,
  shouldRunPeriodicUpdateCheck,
  shouldRunStartupUpdateCheck,
} from './updater';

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
      html_url: 'https://github.com/Atermio/Atermio/releases/tag/v0.2.1',
      assets: [
        {
          name: 'Atermio_0.2.1_x64-setup.exe.sig',
          browser_download_url: 'https://github.com/x/y/releases/download/v0.2.1/setup.exe.sig',
        },
        {
          name: 'Atermio_0.2.1_x64-setup.exe',
          browser_download_url: 'https://github.com/x/y/releases/download/v0.2.1/Atermio_0.2.1_x64-setup.exe',
        },
        {
          name: 'Atermio_0.2.1_aarch64.dmg',
          browser_download_url: 'https://github.com/x/y/releases/download/v0.2.1/Atermio_0.2.1_aarch64.dmg',
        },
        {
          name: 'Atermio_0.2.1_amd64.AppImage',
          browser_download_url: 'https://github.com/x/y/releases/download/v0.2.1/Atermio_0.2.1_amd64.AppImage',
        },
      ],
    };

    const win = parseUpdateReleasePayload(githubRelease, '0.1.0', 'windows');
    expect(win.hasUpdate).toBe(true);
    expect(win.latestVersion).toBe('0.2.1');
    expect(win.assetName).toBe('Atermio_0.2.1_x64-setup.exe');
    expect(win.downloadUrl).toContain('x64-setup.exe');
    expect(win.releasePageUrl).toBe('https://github.com/Atermio/Atermio/releases/tag/v0.2.1');

    const mac = parseUpdateReleasePayload(githubRelease, '0.1.0', 'macos', undefined, 'arm64');
    expect(mac.assetName).toBe('Atermio_0.2.1_aarch64.dmg');

    const linux = parseUpdateReleasePayload(githubRelease, '0.1.0', 'linux');
    expect(linux.assetName).toBe('Atermio_0.2.1_amd64.AppImage');
  });

  it('parses Gitee Releases API payload and derives release page URL when html_url is absent', () => {
    const giteeRelease = {
      tag_name: 'v0.3.0',
      body: 'Gitee release notes',
      created_at: '2026-12-11T00:00:00+08:00',
      assets: [
        {
          name: 'Source code (zip)',
          browser_download_url: 'https://gitee.com/myorg/atermio/repository/archive/v0.3.0.zip',
        },
        {
          name: 'Atermio_0.3.0_x64_en-US.msi',
          browser_download_url: 'https://gitee.com/myorg/atermio/releases/download/v0.3.0/Atermio_0.3.0_x64_en-US.msi',
        },
      ],
    };

    const parsed = parseUpdateReleasePayload(
      giteeRelease,
      '0.1.0',
      'windows',
      'https://gitee.com/api/v5/repos/myorg/atermio/releases/latest'
    );
    expect(parsed.hasUpdate).toBe(true);
    expect(parsed.latestVersion).toBe('0.3.0');
    expect(parsed.assetName).toBe('Atermio_0.3.0_x64_en-US.msi');
    expect(parsed.downloadUrl).toContain('.msi');
    expect(parsed.releasePageUrl).toBe('https://gitee.com/myorg/atermio/releases/tag/v0.3.0');
    expect(parsed.publishDate).toBe('2026-12-11T00:00:00+08:00');
  });

  it('parses custom static latest.json with per-platform URLs', () => {
    const manifest = {
      version: '0.2.5',
      releaseNotes: 'Enterprise mirror release',
      releasePageUrl: 'https://mirror.internal/atermio/',
      platforms: {
        windows: {
          url: 'https://mirror.internal/atermio/Atermio-0.2.5-setup.exe',
          fileName: 'Atermio-0.2.5-setup.exe',
        },
        linux: 'https://mirror.internal/atermio/Atermio-0.2.5.AppImage',
      },
    };

    const win = parseUpdateReleasePayload(manifest, '0.2.5', 'windows');
    expect(win.hasUpdate).toBe(false);
    expect(win.downloadUrl).toBe('https://mirror.internal/atermio/Atermio-0.2.5-setup.exe');
    expect(win.assetName).toBe('Atermio-0.2.5-setup.exe');

    const linux = parseUpdateReleasePayload(manifest, '0.1.0', 'linux');
    expect(linux.hasUpdate).toBe(true);
    expect(linux.downloadUrl).toBe('https://mirror.internal/atermio/Atermio-0.2.5.AppImage');
  });

  it('selects exact CPU architecture assets and prefers setup installer over portable binary', () => {
    const multiArchRelease = {
      tag_name: 'v0.2.0',
      body: 'Multi-arch release',
      assets: [
        {
          name: 'Atermio_0.2.0_aarch64.dmg',
          browser_download_url: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_aarch64.dmg',
        },
        {
          name: 'Atermio_0.2.0_x64.dmg',
          browser_download_url: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_x64.dmg',
        },
        {
          name: 'Atermio_0.2.0_x64_portable.exe',
          browser_download_url: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_x64_portable.exe',
        },
        {
          name: 'Atermio_0.2.0_x64-setup.exe',
          browser_download_url: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_x64-setup.exe',
        },
        {
          name: 'Atermio_0.2.0_x86_portable.exe',
          browser_download_url: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_x86_portable.exe',
        },
        {
          name: 'Atermio_0.2.0_x86-setup.exe',
          browser_download_url: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_x86-setup.exe',
        },
        {
          name: 'Atermio_0.2.0_amd64.AppImage',
          browser_download_url: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_amd64.AppImage',
        },
      ],
    };

    expect(parseUpdateReleasePayload(multiArchRelease, '0.1.0', 'macos', undefined, 'x64').assetName).toBe(
      'Atermio_0.2.0_x64.dmg'
    );
    expect(parseUpdateReleasePayload(multiArchRelease, '0.1.0', 'macos', undefined, 'arm64').assetName).toBe(
      'Atermio_0.2.0_aarch64.dmg'
    );
    expect(parseUpdateReleasePayload(multiArchRelease, '0.1.0', 'windows', undefined, 'x64').assetName).toBe(
      'Atermio_0.2.0_x64-setup.exe'
    );
    expect(parseUpdateReleasePayload(multiArchRelease, '0.1.0', 'windows', undefined, 'x86').assetName).toBe(
      'Atermio_0.2.0_x86-setup.exe'
    );
    expect(parseUpdateReleasePayload(multiArchRelease, '0.1.0', 'linux', undefined, 'x64').assetName).toBe(
      'Atermio_0.2.0_amd64.AppImage'
    );
    // Reject mismatched architecture instead of serving an unrunnable binary
    expect(parseUpdateReleasePayload(multiArchRelease, '0.1.0', 'linux', undefined, 'arm64').downloadUrl).toBeUndefined();

    // Fall back to universal macOS DMG when exact arch is absent
    const universalOnly = {
      tag_name: 'v0.2.2',
      assets: [
        {
          name: 'Atermio_0.2.2_universal.dmg',
          browser_download_url: 'https://github.com/Atermio/Atermio/releases/download/v0.2.2/Atermio_0.2.2_universal.dmg',
        },
      ],
    };
    expect(parseUpdateReleasePayload(universalOnly, '0.1.0', 'macos', undefined, 'x64').assetName).toBe(
      'Atermio_0.2.2_universal.dmg'
    );

    // Arch-qualified custom latest.json keys override generic platform keys
    const archManifest = {
      version: '0.3.0',
      platforms: {
        windows: 'https://mirror.internal/win-x64.exe',
        'windows-x86': 'https://mirror.internal/win-x86.exe',
      },
    };
    expect(parseUpdateReleasePayload(archManifest, '0.1.0', 'windows', undefined, 'x86').downloadUrl).toBe(
      'https://mirror.internal/win-x86.exe'
    );
    expect(parseUpdateReleasePayload(archManifest, '0.1.0', 'windows', undefined, 'x64').downloadUrl).toBe(
      'https://mirror.internal/win-x64.exe'
    );
  });

  it('normalizes architectures and gates startup, periodic, and skipped-version checks', () => {
    expect(normalizeRuntimeArch('aarch64')).toBe('arm64');
    expect(normalizeRuntimeArch('x86_64')).toBe('x64');
    expect(normalizeRuntimeArch('i686')).toBe('x86');
    expect(normalizeRuntimeArch('win32')).toBe('x86');

    expect(isUpdateVersionSkipped('0.2.0', '0.2.0')).toBe(true);
    expect(isUpdateVersionSkipped('0.1.9', '0.2.0')).toBe(true);
    expect(isUpdateVersionSkipped('0.2.1', '0.2.0')).toBe(false);

    const now = 1_700_000_000_000;
    expect(shouldRunStartupUpdateCheck(now, null, false)).toBe(false);
    expect(shouldRunStartupUpdateCheck(now, null, true)).toBe(true);
    expect(shouldRunStartupUpdateCheck(now, now - 60_000, true)).toBe(false);
    expect(shouldRunStartupUpdateCheck(now, now - 15 * 60_000, true)).toBe(true);

    expect(shouldRunPeriodicUpdateCheck(now, now - 25 * 3_600_000, true, 0)).toBe(false);
    expect(shouldRunPeriodicUpdateCheck(now, now - 1 * 3_600_000, true, 6)).toBe(false);
    expect(shouldRunPeriodicUpdateCheck(now, now - 6 * 3_600_000, true, 6)).toBe(true);
  });
});
