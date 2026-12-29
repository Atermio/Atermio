#!/usr/bin/env node
/**
 * Single-source version manager for Atermio (`package.json` is the canonical source of truth).
 *
 * Usage:
 *   node scripts/version.mjs --check [--tag vX.Y.Z]   Verify all manifests & lockfiles match package.json
 *   node scripts/version.mjs --sync                   Sync all manifests & lockfiles from package.json
 *   node scripts/version.mjs <X.Y.Z|patch|minor|major> [--dry-run]
 *                                                     Bump package.json and sync all manifests & lockfiles
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function normalizeSemver(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^v/i, '');
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`Invalid semantic version "${raw}". Expected format: X.Y.Z (e.g. 0.1.7)`);
  }
  return cleaned;
}

export function computeNextVersion(currentVersion, targetArg) {
  const current = normalizeSemver(currentVersion);
  const arg = String(targetArg ?? '').trim();
  const match = current.match(SEMVER_RE);
  if (!match) {
    throw new Error(`Current version "${current}" is not valid semver`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (arg === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (arg === 'minor') return `${major}.${minor + 1}.0`;
  if (arg === 'major') return `${major + 1}.0.0`;
  return normalizeSemver(arg);
}

function readJsonVersion(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    throw new Error(`Missing string "version" field in ${filePath}`);
  }
  return parsed.version.trim();
}

function writeJsonVersion(filePath, nextVersion, dryRun) {
  const raw = fs.readFileSync(filePath, 'utf8');
  let replaced = false;
  const updated = raw.replace(
    /^([ \t]{0,2}"version"\s*:\s*")([^"]+)(")/m,
    (_m, prefix, _oldVer, suffix) => {
      replaced = true;
      return `${prefix}${nextVersion}${suffix}`;
    }
  );
  if (!replaced) {
    throw new Error(`Failed to locate top-level "version" field in ${filePath}`);
  }
  const parsed = JSON.parse(updated);
  if (parsed.version !== nextVersion) {
    throw new Error(`Post-update JSON verification failed for ${filePath}: got ${parsed.version}`);
  }
  const changed = updated !== raw;
  if (changed && !dryRun) {
    fs.writeFileSync(filePath, updated, 'utf8');
  }
  return changed;
}

function readCargoTomlPackageVersion(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  let inPackage = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inPackage = trimmed === '[package]';
      continue;
    }
    if (inPackage) {
      const m = trimmed.match(/^version\s*=\s*"([^"]+)"/);
      if (m) return m[1];
    }
  }
  throw new Error(`Missing [package] version in ${filePath}`);
}

function writeCargoTomlPackageVersion(filePath, nextVersion, dryRun) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const eol = detectEol(raw);
  const lines = raw.split(/\r?\n/);
  let inPackage = false;
  let replaced = false;
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inPackage = trimmed === '[package]';
      return line;
    }
    if (inPackage && !replaced && /^(\s*version\s*=\s*")([^"]+)(".*)$/.test(line)) {
      replaced = true;
      return line.replace(/^(\s*version\s*=\s*")([^"]+)(".*)$/, `$1${nextVersion}$3`);
    }
    return line;
  });
  if (!replaced) {
    throw new Error(`Failed to locate [package] version line in ${filePath}`);
  }
  const updated = nextLines.join(eol);
  const changed = updated !== raw;
  if (changed && !dryRun) {
    fs.writeFileSync(filePath, updated, 'utf8');
  }
  return changed;
}

function readCargoLockPackageVersions(filePath, packageNames) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const found = new Map();
  let inPkg = false;
  let currentName = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '[[package]]') {
      inPkg = true;
      currentName = null;
      continue;
    }
    if (trimmed.startsWith('[')) {
      inPkg = false;
      currentName = null;
      continue;
    }
    if (!inPkg) continue;

    const nameMatch = trimmed.match(/^name\s*=\s*"([^"]+)"/);
    if (nameMatch) {
      currentName = nameMatch[1];
      continue;
    }
    if (currentName && packageNames.includes(currentName)) {
      const verMatch = trimmed.match(/^version\s*=\s*"([^"]+)"/);
      if (verMatch && !found.has(currentName)) {
        found.set(currentName, verMatch[1]);
      }
    }
  }
  return found;
}

function writeCargoLockPackageVersions(filePath, packageNames, nextVersion, dryRun) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const eol = detectEol(raw);
  const lines = raw.split(/\r?\n/);
  const updatedPackages = new Set();
  let inPkg = false;
  let currentName = null;

  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed === '[[package]]') {
      inPkg = true;
      currentName = null;
      return line;
    }
    if (trimmed.startsWith('[')) {
      inPkg = false;
      currentName = null;
      return line;
    }
    if (!inPkg) return line;

    const nameMatch = trimmed.match(/^name\s*=\s*"([^"]+)"/);
    if (nameMatch) {
      currentName = nameMatch[1];
      return line;
    }
    if (
      currentName &&
      packageNames.includes(currentName) &&
      !updatedPackages.has(currentName) &&
      /^(\s*version\s*=\s*")([^"]+)(".*)$/.test(line)
    ) {
      updatedPackages.add(currentName);
      return line.replace(/^(\s*version\s*=\s*")([^"]+)(".*)$/, `$1${nextVersion}$3`);
    }
    return line;
  });

  for (const pkg of packageNames) {
    if (!updatedPackages.has(pkg)) {
      throw new Error(`Package "${pkg}" not found in ${filePath}`);
    }
  }

  const updated = nextLines.join(eol);
  const changed = updated !== raw;
  if (changed && !dryRun) {
    fs.writeFileSync(filePath, updated, 'utf8');
  }
  return changed;
}

function readAppDataReleaseVersion(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const m = raw.match(/<release\s+version="([^"]+)"/);
  if (!m) {
    throw new Error(`Missing <release version="..."> entry in ${filePath}`);
  }
  return m[1].trim();
}

function writeAppDataReleaseVersion(filePath, nextVersion, dryRun) {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8');
  const today = new Date().toISOString().slice(0, 10);
  let replaced = false;
  const updated = raw.replace(
    /(<release\s+version=")([^"]+)("\s+date=")([^"]+)(")/,
    (_m, p1, oldVer, p3, oldDate, p5) => {
      replaced = true;
      const nextDate = oldVer === nextVersion ? oldDate : today;
      return `${p1}${nextVersion}${p3}${nextDate}${p5}`;
    }
  );
  if (!replaced) {
    throw new Error(`Failed to locate <release version="..." date="..."> in ${filePath}`);
  }
  const changed = updated !== raw;
  if (changed && !dryRun) {
    fs.writeFileSync(filePath, updated, 'utf8');
  }
  return changed;
}

function getTargetSpecs(repoRoot) {
  return {
    packageJson: path.join(repoRoot, 'package.json'),
    tauriConf: path.join(repoRoot, 'src-tauri', 'tauri.conf.json'),
    tauriCargoToml: path.join(repoRoot, 'src-tauri', 'Cargo.toml'),
    replaykitCargoToml: path.join(repoRoot, 'replaykit', 'Cargo.toml'),
    tauriCargoLock: path.join(repoRoot, 'src-tauri', 'Cargo.lock'),
    replaykitCargoLock: path.join(repoRoot, 'replaykit', 'Cargo.lock'),
    linuxAppData: path.join(repoRoot, 'src-tauri', 'linux', 'com.atermio.app.appdata.xml'),
  };
}

export function checkVersions(repoRoot = DEFAULT_ROOT, expectedTag = null) {
  const targets = getTargetSpecs(repoRoot);
  const canonical = normalizeSemver(readJsonVersion(targets.packageJson));
  const mismatches = [];

  const records = [
    { label: 'package.json', actual: canonical },
    { label: 'src-tauri/tauri.conf.json', actual: readJsonVersion(targets.tauriConf) },
    { label: 'src-tauri/Cargo.toml [package]', actual: readCargoTomlPackageVersion(targets.tauriCargoToml) },
    { label: 'replaykit/Cargo.toml [package]', actual: readCargoTomlPackageVersion(targets.replaykitCargoToml) },
  ];

  const tauriLockVersions = readCargoLockPackageVersions(targets.tauriCargoLock, ['atermio', 'replaykit']);
  records.push({
    label: 'src-tauri/Cargo.lock (atermio)',
    actual: tauriLockVersions.get('atermio') ?? '<missing>',
  });
  records.push({
    label: 'src-tauri/Cargo.lock (replaykit)',
    actual: tauriLockVersions.get('replaykit') ?? '<missing>',
  });

  const replaykitLockVersions = readCargoLockPackageVersions(targets.replaykitCargoLock, ['replaykit']);
  records.push({
    label: 'replaykit/Cargo.lock (replaykit)',
    actual: replaykitLockVersions.get('replaykit') ?? '<missing>',
  });

  const appDataVer = readAppDataReleaseVersion(targets.linuxAppData);
  if (appDataVer !== null) {
    records.push({
      label: 'src-tauri/linux/com.atermio.app.appdata.xml',
      actual: appDataVer,
    });
  }

  for (const rec of records) {
    if (rec.actual !== canonical) {
      mismatches.push(`${rec.label}: expected ${canonical}, found ${rec.actual}`);
    }
  }

  if (expectedTag) {
    const tagVer = normalizeSemver(expectedTag);
    records.push({ label: `git tag (${expectedTag})`, actual: tagVer });
    if (tagVer !== canonical) {
      mismatches.push(`git tag "${expectedTag}" (${tagVer}) does not match package.json (${canonical})`);
    }
  }

  return { ok: mismatches.length === 0, version: canonical, records, mismatches };
}

export function syncVersions(repoRoot = DEFAULT_ROOT, targetVersionArg = null, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const targets = getTargetSpecs(repoRoot);
  const current = normalizeSemver(readJsonVersion(targets.packageJson));
  const nextVersion = targetVersionArg ? computeNextVersion(current, targetVersionArg) : current;

  const updatedFiles = [];
  if (writeJsonVersion(targets.packageJson, nextVersion, dryRun)) {
    updatedFiles.push('package.json');
  }
  if (writeJsonVersion(targets.tauriConf, nextVersion, dryRun)) {
    updatedFiles.push('src-tauri/tauri.conf.json');
  }
  if (writeCargoTomlPackageVersion(targets.tauriCargoToml, nextVersion, dryRun)) {
    updatedFiles.push('src-tauri/Cargo.toml');
  }
  if (writeCargoTomlPackageVersion(targets.replaykitCargoToml, nextVersion, dryRun)) {
    updatedFiles.push('replaykit/Cargo.toml');
  }
  if (writeCargoLockPackageVersions(targets.tauriCargoLock, ['atermio', 'replaykit'], nextVersion, dryRun)) {
    updatedFiles.push('src-tauri/Cargo.lock');
  }
  if (writeCargoLockPackageVersions(targets.replaykitCargoLock, ['replaykit'], nextVersion, dryRun)) {
    updatedFiles.push('replaykit/Cargo.lock');
  }
  if (writeAppDataReleaseVersion(targets.linuxAppData, nextVersion, dryRun)) {
    updatedFiles.push('src-tauri/linux/com.atermio.app.appdata.xml');
  }

  if (!dryRun) {
    const verification = checkVersions(repoRoot);
    if (!verification.ok) {
      throw new Error(`Version verification failed after sync:\n${verification.mismatches.join('\n')}`);
    }
  }

  return { previousVersion: current, version: nextVersion, updatedFiles, dryRun };
}

function runCli() {
  const argv = process.argv.slice(2);
  let mode = null;
  let targetArg = null;
  let tagArg = null;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      mode = 'check';
    } else if (arg === '--sync') {
      mode = 'sync';
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--tag') {
      tagArg = argv[i + 1] ?? '';
      i += 1;
    } else if (arg.startsWith('--tag=')) {
      tagArg = arg.slice('--tag='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage:',
          '  npm run version:check                     Verify all manifests & lockfiles match package.json',
          '  npm run version:sync                      Sync all manifests & lockfiles from package.json',
          '  npm run version:bump -- <X.Y.Z|patch|minor|major> [--dry-run]',
          '                                            Bump package.json and sync all manifests & lockfiles',
        ].join('\n')
      );
      process.exit(0);
    } else if (!arg.startsWith('-')) {
      targetArg = arg;
      if (!mode) mode = 'bump';
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }

  if (!mode) {
    mode = 'check';
  }

  try {
    if (mode === 'check') {
      const result = checkVersions(DEFAULT_ROOT, tagArg);
      if (!result.ok) {
        console.error('[FAIL] Version mismatch detected:');
        for (const msg of result.mismatches) {
          console.error(`  - ${msg}`);
        }
        console.error('\nRun "npm run version:sync" to align all manifests with package.json.');
        process.exit(1);
      }
      console.log(`[PASS] All ${result.records.length} version targets match ${result.version}.`);
      process.exit(0);
    }

    if (mode === 'sync') {
      const res = syncVersions(DEFAULT_ROOT, null, { dryRun });
      const prefix = res.dryRun ? '[DRY-RUN] ' : '';
      if (res.updatedFiles.length === 0) {
        console.log(`${prefix}All manifests are already synced at ${res.version}.`);
      } else {
        console.log(`${prefix}Synced version ${res.version} to: ${res.updatedFiles.join(', ')}`);
      }
      process.exit(0);
    }

    if (!targetArg) {
      console.error('Missing target version. Example: npm run version:bump -- 0.1.7 (or patch/minor/major)');
      process.exit(1);
    }
    const res = syncVersions(DEFAULT_ROOT, targetArg, { dryRun });
    const prefix = res.dryRun ? '[DRY-RUN] ' : '';
    console.log(
      `${prefix}Version bumped: ${res.previousVersion} -> ${res.version}` +
        (res.updatedFiles.length > 0 ? ` (updated: ${res.updatedFiles.join(', ')})` : ' (no changes)')
    );
    process.exit(0);
  } catch (err) {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isMain =
  process.platform === 'win32'
    ? invokedPath.toLowerCase() === __filename.toLowerCase()
    : invokedPath === __filename;
if (isMain) {
  runCli();
}
