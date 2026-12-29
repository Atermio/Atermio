import { describe, expect, it } from 'vitest';
// @ts-expect-error project omits @types/node in browser tsconfig
import fs from 'node:fs';
// @ts-expect-error project omits @types/node in browser tsconfig
import os from 'node:os';
// @ts-expect-error project omits @types/node in browser tsconfig
import path from 'node:path';
import { CURRENT_APP_VERSION } from '../updater';
import pkg from '../../../package.json';
// @ts-expect-error Node ESM utility script without .d.ts
import { checkVersions, computeNextVersion, normalizeSemver, syncVersions } from '../../../scripts/version.mjs';

function createFixtureRepo(initialVersion: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atermio-ver-test-'));
  fs.mkdirSync(path.join(dir, 'src-tauri', 'linux'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'replaykit'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `{\r\n  "name": "atermio",\r\n  "version": "${initialVersion}",\r\n  "dependencies": {\r\n    "foo": "1.0.0"\r\n  }\r\n}\r\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'tauri.conf.json'),
    `{\r\n  "productName": "Atermio",\r\n  "version": "${initialVersion}"\r\n}\r\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'Cargo.toml'),
    `[package]\r\nname = "atermio"\r\nversion = "${initialVersion}"\r\n\r\n[dependencies]\r\nsome_crate = { version = "${initialVersion}" }\r\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'replaykit', 'Cargo.toml'),
    `[package]\nname = "replaykit"\nversion = "${initialVersion}"\n\n[dependencies]\nserde = { version = "1" }\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'Cargo.lock'),
    [
      '[[package]]',
      'name = "unrelated-crate"',
      `version = "${initialVersion}"`,
      '',
      '[[package]]',
      'name = "atermio"',
      `version = "${initialVersion}"`,
      '',
      '[[package]]',
      'name = "replaykit"',
      `version = "${initialVersion}"`,
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'replaykit', 'Cargo.lock'),
    [
      '[[package]]',
      'name = "replaykit"',
      `version = "${initialVersion}"`,
      '',
      '[[package]]',
      'name = "vt100"',
      'version = "0.18.1"',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'linux', 'com.atermio.app.appdata.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<component type="desktop-application">\n  <releases>\n    <release version="${initialVersion}" date="2026-12-29" />\n  </releases>\n</component>\n`,
    'utf8'
  );

  return dir;
}

describe('Single-source version management', () => {
  it('derives CURRENT_APP_VERSION directly from package.json and keeps all repo manifests aligned', () => {
    expect(CURRENT_APP_VERSION).toBe(pkg.version);

    const repoCheck = checkVersions();
    expect(repoCheck.ok).toBe(true);
    expect(repoCheck.version).toBe(pkg.version);

    const tagOk = checkVersions(undefined, `v${pkg.version}`);
    expect(tagOk.ok).toBe(true);

    const tagMismatch = checkVersions(undefined, 'v99.99.99');
    expect(tagMismatch.ok).toBe(false);
    expect(tagMismatch.mismatches.length).toBe(1);
  });

  it('computes patch/minor/major bumps and rejects invalid semver inputs', () => {
    expect(computeNextVersion('0.1.6', 'patch')).toBe('0.1.7');
    expect(computeNextVersion('0.1.6', 'minor')).toBe('0.2.0');
    expect(computeNextVersion('0.1.6', 'major')).toBe('1.0.0');
    expect(computeNextVersion('0.1.6', 'v0.2.3')).toBe('0.2.3');
    expect(() => normalizeSemver('not-a-version')).toThrow();
    expect(() => normalizeSemver('1.2')).toThrow();
  });

  it('bumps and syncs only Atermio/replaykit versions without mutating third-party crates or line endings', () => {
    const dir = createFixtureRepo('0.1.6');
    try {
      // Dry run must not mutate files on disk
      const dryRes = syncVersions(dir, 'patch', { dryRun: true });
      expect(dryRes.version).toBe('0.1.7');
      expect(dryRes.updatedFiles.length).toBe(7);
      expect(checkVersions(dir).version).toBe('0.1.6');

      // Real bump to 0.1.7
      const res = syncVersions(dir, 'patch');
      expect(res.previousVersion).toBe('0.1.6');
      expect(res.version).toBe('0.1.7');
      expect(checkVersions(dir).ok).toBe(true);
      expect(checkVersions(dir).version).toBe('0.1.7');

      // Third-party crate with identical initial version 0.1.6 must remain untouched
      const tauriCargo = fs.readFileSync(path.join(dir, 'src-tauri', 'Cargo.toml'), 'utf8');
      expect(tauriCargo).toContain('some_crate = { version = "0.1.6" }');
      expect(tauriCargo.includes('\r\n')).toBe(true);

      const tauriLock = fs.readFileSync(path.join(dir, 'src-tauri', 'Cargo.lock'), 'utf8');
      expect(tauriLock).toContain('name = "unrelated-crate"\nversion = "0.1.6"');
      expect(tauriLock).toContain('name = "atermio"\nversion = "0.1.7"');
      expect(tauriLock).toContain('name = "replaykit"\nversion = "0.1.7"');

      // Direct edit to package.json followed by --sync realigns all other manifests
      const pkgPath = path.join(dir, 'package.json');
      fs.writeFileSync(pkgPath, fs.readFileSync(pkgPath, 'utf8').replace('0.1.7', '0.2.0'), 'utf8');
      expect(checkVersions(dir).ok).toBe(false);

      const synced = syncVersions(dir);
      expect(synced.version).toBe('0.2.0');
      expect(checkVersions(dir).ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
