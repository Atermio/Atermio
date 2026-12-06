#!/usr/bin/env node
/**
 * Docker orchestrator for the AITerminal Multi-Shell Integration Matrix.
 * Builds `tests/shell-matrix/Dockerfile` and executes the matrix under:
 *   1. Standard writable /tmp across bash, sh, dash, zsh, mksh, ksh, busybox ash (+ real PTY).
 *   2. Read-only /tmp (`--read-only --tmpfs /tmp:ro,size=1m`) simulating hardened K8s pods.
 *   3. Optional `--netem` high-latency / packet-loss simulation via `tc qdisc netem` (requires NET_ADMIN).
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');

const IMAGE_TAG = 'aiterminal-shell-matrix:latest';
const args = new Set(process.argv.slice(2));
const withNetem = args.has('--netem');

function runDocker(dockerArgs, label) {
  console.log(`\n=== ${label} ===`);
  const res = spawnSync('docker', dockerArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (res.error) {
    console.error(`[FAIL] ${label}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[FAIL] ${label} exited with code ${res.status}`);
    process.exit(res.status ?? 1);
  }
  console.log(`[PASS] ${label}`);
}

const probe = spawnSync('docker', ['version'], { stdio: 'ignore' });
if (probe.error || probe.status !== 0) {
  console.error('[ERROR] Docker CLI is not available or daemon is not running.');
  console.error('Run `npm run test:shells` for host-native shell matrix verification without Docker.');
  process.exit(1);
}

runDocker(
  ['build', '-f', 'tests/shell-matrix/Dockerfile', '-t', IMAGE_TAG, '.'],
  'Build multi-shell matrix Docker image'
);

runDocker(
  ['run', '--rm', IMAGE_TAG],
  'Matrix Run 1: Standard container (bash, sh, dash, zsh, mksh, ksh, busybox ash + PTY)'
);

runDocker(
  [
    'run',
    '--rm',
    '--read-only',
    '--tmpfs',
    '/tmp:ro,size=1m',
    '--tmpfs',
    '/home/aitest:rw,uid=1000,gid=1000,size=8m',
    IMAGE_TAG,
    'node',
    '/workspace/tests/shell-matrix/verify-shells.mjs',
    '--strict-shells',
    '--skip-pty',
  ],
  'Matrix Run 2: Hardened read-only /tmp container (in-memory eval fallback)'
);

if (withNetem) {
  runDocker(
    [
      'run',
      '--rm',
      '--user',
      'root',
      '--cap-add',
      'NET_ADMIN',
      IMAGE_TAG,
      'sh',
      '-c',
      'tc qdisc add dev lo root netem delay 150ms 30ms loss 1% && su -s /bin/sh aitest -c "node /workspace/tests/shell-matrix/verify-shells.mjs --strict-shells"',
    ],
    'Matrix Run 3: High-latency tc netem loopback simulation (150ms +/- 30ms, 1% loss)'
  );
}

console.log('\nALL DOCKER MULTI-SHELL MATRIX RUNS PASSED.');
