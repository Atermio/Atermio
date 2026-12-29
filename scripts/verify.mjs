#!/usr/bin/env node
/**
 * Unified cross-platform verification script for Atermio.
 * Runs all mandatory per-round automated gates sequentially and fails fast:
 *   GATE-06: ESLint static analysis & React Hooks rules (`npm run lint`)
 *   GATE-01: TypeScript & Vite production bundle (`npm run build`)
 *   GATE-02: Frontend Vitest & React Testing Library suites (`npm test`)
 *   GATE-04a: replaykit deterministic fixture tests (`cargo test --manifest-path replaykit/Cargo.toml`)
 *   GATE-03: Rust backend strict compile check (`cargo check --manifest-path src-tauri/Cargo.toml`)
 *   GATE-04b: Rust backend unit + shell-syntax + proptest suites (`cargo test --manifest-path src-tauri/Cargo.toml --lib`)
 *   GATE-07: Multi-shell live integration matrix (`node tests/shell-matrix/verify-shells.mjs`)
 *   Optional `--release`: Rust Release profile check (`cargo check --manifest-path src-tauri/Cargo.toml --release`)
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const includeRelease = args.has('--release');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const strictRustEnv = {
  ...process.env,
  RUSTFLAGS: [process.env.RUSTFLAGS, '-D warnings'].filter(Boolean).join(' '),
};

const steps = [
  { name: 'GATE-00: Version Consistency Check', cmd: process.execPath, argv: ['scripts/version.mjs', '--check'] },
  { name: 'GATE-06: ESLint', cmd: npmCmd, argv: ['run', 'lint'] },
  { name: 'GATE-01: TypeScript + Vite Build', cmd: npmCmd, argv: ['run', 'build'] },
  { name: 'GATE-02: Vitest + RTL Suites', cmd: npmCmd, argv: ['test'] },
  { name: 'GATE-04a: replaykit Crate Tests', cmd: 'cargo', argv: ['test', '--manifest-path', 'replaykit/Cargo.toml'] },
  { name: 'GATE-03: Rust Backend Check (dev, -D warnings)', cmd: 'cargo', argv: ['check', '--manifest-path', 'src-tauri/Cargo.toml'], env: strictRustEnv },
  { name: 'GATE-04b: Rust Backend Lib Tests', cmd: 'cargo', argv: ['test', '--manifest-path', 'src-tauri/Cargo.toml', '--lib'] },
  { name: 'GATE-07: Multi-Shell Live Integration Matrix', cmd: process.execPath, argv: ['tests/shell-matrix/verify-shells.mjs'] },
];

if (includeRelease) {
  steps.push({
    name: 'GATE-03R: Rust Release Profile Check (-D warnings)',
    cmd: 'cargo',
    argv: ['check', '--manifest-path', 'src-tauri/Cargo.toml', '--release'],
    env: strictRustEnv,
  });
}

const startedAt = Date.now();
for (const step of steps) {
  console.log(`\n=== ${step.name} ===`);
  const t0 = Date.now();
  const res = spawnSync(step.cmd, step.argv, {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: isWin && step.cmd.endsWith('.cmd'),
    env: step.env ?? process.env,
  });
  if (res.error) {
    console.error(`[FAIL] ${step.name}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[FAIL] ${step.name} exited with code ${res.status}`);
    process.exit(res.status ?? 1);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`[PASS] ${step.name} (${secs}s)`);
}

const totalSecs = ((Date.now() - startedAt) / 1000).toFixed(2);
console.log(`\nALL ${steps.length} VERIFICATION GATES PASSED in ${totalSecs}s.`);
