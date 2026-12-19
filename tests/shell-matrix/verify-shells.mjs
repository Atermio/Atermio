#!/usr/bin/env node
/**
 * Atermio Multi-Shell Live Integration Matrix Runner.
 *
 * Verifies real shell execution of Atermio's in-memory bootstrap hooks,
 * wire-command framing, UTF-8/CJK round-trips, exit-code propagation,
 * read-only $TMPDIR in-memory eval fallback, base64-absent degradation,
 * and nested-loader invariants across every available shell on the host or container:
 *   - POSIX shells: bash, sh, dash, busybox ash, zsh, mksh, ksh
 *   - PowerShell: powershell.exe (Windows) and pwsh (cross-platform)
 *   - Real POSIX PTY interactive framing (when python3 + POSIX pty module are available)
 *
 * Safety policy:
 *   - Never invokes `wsl` or `wsl.exe` on Windows.
 *   - Zero dotfiles modified; all temp fixtures live in ephemeral os.tmpdir() subdirs.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');

const args = new Set(process.argv.slice(2));
const strictShells = args.has('--strict-shells');
const skipPty = args.has('--skip-pty');
const standalone = args.has('--standalone');

const NONCE = 'm7x9q2r4';
// Multi-byte UTF-8 CJK + emoji payloads constructed via escapes to keep source ASCII-clean
const UTF8_OUTPUT_TOKEN = '\u4e2d\u6587\u6d4b\u8bd5_\u{1F680}';
const UTF8_STATE_TOKEN = '\u4e2d\u6587\u72b6\u6001_OK';
const UTF8_PS_STATE_TOKEN = '\u4e2d\u6587PowerShell_OK';

let totalPassed = 0;
let totalFailed = 0;
const failures = [];

function recordPass(label) {
  totalPassed += 1;
  console.log(`  [PASS] ${label}`);
}

function recordFail(label, err) {
  totalFailed += 1;
  const msg = err instanceof Error ? err.message : String(err);
  failures.push(`${label}: ${msg}`);
  console.error(`  [FAIL] ${label}: ${msg}`);
}

function runCheck(label, fn) {
  try {
    fn();
    recordPass(label);
  } catch (err) {
    recordFail(label, err);
  }
}

function b64Encode(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

function b64Decode(encoded) {
  return Buffer.from(encoded, 'base64').toString('utf8');
}

// ---------------------------------------------------------------------------
// 1. Source Parity Guard (ensures harness stays locked to Rust production code)
// ---------------------------------------------------------------------------

function verifyProductionSourceParity() {
  const bootstrapPath = path.join(repoRoot, 'src-tauri', 'src', 'pty_shell', 'bootstrap.rs');
  const builderPath = path.join(repoRoot, 'src-tauri', 'src', 'pty_shell', 'command_builder.rs');
  const bootstrapSrc = fs.readFileSync(bootstrapPath, 'utf8');
  const builderSrc = fs.readFileSync(builderPath, 'utf8');

  const expectedBootstrapTokens = [
    'function global:__ait_c',
    'function global:prompt',
    '[System.Text.UTF8Encoding]::new($false)',
    '_a6(){{ printf %s "$1"|base64|tr -d \'\\r\\n\';}}',
    'PROMPT_COMMAND=__ait_emit_d',
    'preexec_functions=(__ait_c ${preexec_functions:#__ait_c})',
    'base64 -d 2>/dev/null || base64 -D 2>/dev/null',
    'chunks(500)',
    'ZDOTDIR=/tmp/.ait_z_',
  ];
  for (const token of expectedBootstrapTokens) {
    assert.ok(
      bootstrapSrc.includes(token),
      `bootstrap.rs missing expected production token: ${token}`
    );
  }

  const expectedBuilderTokens = [
    '[scriptblock]::Create([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(',
    '__ait_mf=\\"${{TMPDIR:-/tmp}}/.ait_ml_$$.sh\\"',
    'eval \\"$__ait_ms\\"',
    '__ait_mrc=127',
    '__ait_c; {}; __ait_emit_d',
  ];
  for (const token of expectedBuilderTokens) {
    assert.ok(
      builderSrc.includes(token),
      `command_builder.rs missing expected production token: ${token}`
    );
  }
}

// ---------------------------------------------------------------------------
// 2. Exact Builders Mirroring src-tauri/src/pty_shell/{bootstrap,command_builder}.rs
// ---------------------------------------------------------------------------

function buildPosixHookScript(nonce, includeZsh = true) {
  const rc = `rm -f /tmp/.ait_r_${nonce}\nstty erase '^?' echoe echoke 2>/dev/null\n`;
  const zshBranch = includeZsh
    ? `elif [ -n "\${ZSH_VERSION:-}" ];then
_ak=zsh;_ap="$PROMPT"
unsetopt PROMPT_SP PROMPT_CR 2>/dev/null
setopt NO_BEEP HIST_IGNORE_SPACE INTERACTIVE_COMMENTS 2>/dev/null
PROMPT=;RPROMPT=
eval 'preexec_functions=(__ait_c \${preexec_functions:#__ait_c});precmd_functions=(\${precmd_functions:#__ait_emit_d} __ait_emit_d)'
`
    : '';
  const bashPcSave = includeZsh
    ? `case "\${PROMPT_COMMAND:-}" in *__ait_emit_d*);;*) _apc="\${PROMPT_COMMAND:-}";;esac\n`
    : '';
  const bashPcRun = includeZsh
    ? `[ "$_ak" = bash ]&&[ "\${_apc:-}" ]&&eval "$_apc" 2>/dev/null\n`
    : '';
  const promptEval = includeZsh
    ? `if [ "$_ak" = zsh ];then [ "$PROMPT" ]&&{ _ap=$PROMPT;PROMPT=;};RPROMPT=;_at=$_ap;eval '_at=\${(%)_ap}' 2>/dev/null
else [ "$PS1" ]&&{ case "\${PS1% }" in *'#'|*'$'|*'>'|*'%'|*':'|*']') _ap=$PS1;;*) _ap="$PS1$_ap";;esac;PS1=;};_at=$_ap;[ $_ax = 1 ]&&eval '_at=\${_ap@P}' 2>/dev/null;[ $_ak = sh ]&&case $_ap in *'"'*|*'\\');;*) eval "_at=\\"$_ap\\"" 2>/dev/null;;esac;fi`
    : `[ "$PS1" ]&&_ap=$PS1&&PS1=;_at=$_ap;[ $_ax = 1 ]&&eval '_at=\${_ap@P}' 2>/dev/null;[ $_ak = sh ]&&case $_ap in *'"'*|*'\\');;*) eval "_at=\\"$_ap\\"" 2>/dev/null;;esac`;

  return `${rc}_ab=0;_as=0;_ad=0;_ax=0;__ait_c_next=1;_ak=sh;_ap=$PS1
_a6(){ printf %s "$1"|base64|tr -d '\\r\\n';}
_ah="$(_a6 "$( (hostname -s||hostname||echo $HOSTNAME)2>/dev/null)")|$(_a6 "$(id -un 2>/dev/null||printf '%s' "\${USER:-}")")"
__ait_c(){ _as=$((_as+1));printf '\\n__AITM_${nonce}_C_%d__\\n' $_as;}
__ait_emit_d(){
_ae=$?;_ai=0;${bashPcRun}_ac=$(_a6 "$PWD")
${promptEval}
_am=;[ "$_at" != "\${_apl:-}" ]&&{ _apl=$_at;_am=$(_a6 "$_at");}
if [ $_ab = 0 ];then _ab=1;_af="READY_$_ac|$_ah|$(_a6 "$( (. /etc/os-release&&echo "\${PRETTY_NAME:-$NAME}")2>/dev/null||uname)")|$(_a6 "$(uname -r)")|$_ak|$_am"
else [ $_as -le $_ad ]&&_as=$((_ad+1));_ad=$_as;__ait_c_next=$((_ad+1));_af="D_$_ae|$_ac|||$_ad|$_am";fi
printf '\\033\\\\\\033[?7h\\033(B\\017\\n__AITM_${nonce}_%s__\\n' "$_af"
}
if [ "\${BASH_VERSION:-}" ];then
_ak=bash
HISTCONTROL=\${HISTCONTROL:+$HISTCONTROL:}ignorespace
${bashPcSave}unset PROMPT_COMMAND;PS1=;PS2=;PROMPT_COMMAND=__ait_emit_d
case $BASH_VERSION in
[5-9].*|[1-9]?.*|4.[4-9].*) _ax=1;shopt -s promptvars;PS0='\\n__AITM_${nonce}_C_\${__ait_c_next}__\\n';;
*) set +T;_ai=0;trap 'case $BASH_COMMAND in __ait_*);;*) [ $_ai = 0 ]&&_ai=1&&__ait_c;;esac' DEBUG;;
esac
${zshBranch}else
PS1=;PS2=;__ait_emit_d
fi
`;
}

function buildPosixBootstrapChunks(nonce, cols = 120, rows = 36) {
  const script = buildPosixHookScript(nonce, true);
  const b64 = b64Encode(script);
  const lines = [];
  for (let i = 0; i < b64.length; i += 500) {
    const slice = b64.slice(i, i + 500);
    if (i === 0) {
      lines.push(` unset _ahb; _ahb='${slice}'`);
    } else {
      lines.push(` _ahb="$_ahb"'${slice}'`);
    }
  }
  lines.push(
    ` stty cols ${cols} rows ${rows} echo 2>/dev/null; printf '\\033[2J\\033[H'; eval "$(printf '%s' "$_ahb" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))"; unset _ahb`
  );
  return lines;
}

function buildNestedPosixLoaderCmd(nonce, cols = 120, rows = 36) {
  const script = buildPosixHookScript(nonce, false);
  const b64 = b64Encode(script);
  return `stty cols ${cols} rows ${rows} erase '^?' 2>/dev/null;if (umask 077;printf %s ${b64}|(base64 -d||base64 -D)>/tmp/.ait_r_${nonce})2>/dev/null&&[ -s /tmp/.ait_r_${nonce} ];then if command -v bash>/dev/null;then if ! (: </dev/tty)2>/dev/null&&command -v script>/dev/null;then exec script -q -c 'exec bash --rcfile /tmp/.ait_r_${nonce} -i' /dev/null;else exec bash --rcfile /tmp/.ait_r_${nonce} -i;fi;else ENV=/tmp/.ait_r_${nonce} exec sh -i;fi;elif command -v bash>/dev/null;then exec bash -i;else exec sh -i;fi`;
}

function buildNestedZshLoaderCmd(nonce, cols = 120, rows = 36) {
  const hookBody = buildPosixHookScript(nonce, true);
  const zshScript = `rm -rf "/tmp/.ait_z_${nonce}" 2>/dev/null\nunset ZDOTDIR\nif [ -n "\${ZSH_VERSION:-}" ]; then [ -r "$HOME/.zshrc" ] && . "$HOME/.zshrc" 2>/dev/null; else [ -r /etc/profile ] && . /etc/profile 2>/dev/null; [ -r "$HOME/.bashrc" ] && . "$HOME/.bashrc" 2>/dev/null; fi\n${hookBody}`;
  const b64 = b64Encode(zshScript);
  return `stty cols ${cols} rows ${rows} 2>/dev/null; if command -v base64 >/dev/null 2>&1 && (umask 077; printf %s ${b64} | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > /tmp/.ait_r_${nonce} 2>/dev/null); then if command -v zsh >/dev/null 2>&1 && (umask 077; mkdir -p /tmp/.ait_z_${nonce} && mv /tmp/.ait_r_${nonce} /tmp/.ait_z_${nonce}/.zshrc 2>/dev/null); then ZDOTDIR=/tmp/.ait_z_${nonce} exec zsh -i; else ENV=/tmp/.ait_r_${nonce} exec sh -i; fi; elif command -v zsh >/dev/null 2>&1; then exec zsh -i; else exec sh -i; fi`;
}

function buildPosixMultilineWire(scriptBody, withShFraming) {
  const b64 = b64Encode(scriptBody);
  const core = `__ait_b='${b64}'; __ait_mf="\${TMPDIR:-/tmp}/.ait_ml_$$.sh"; if (umask 077; printf '%s' "$__ait_b" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > "$__ait_mf") 2>/dev/null && [ -s "$__ait_mf" ]; then . "$__ait_mf"; __ait_mrc=$?; elif __ait_ms="$(printf '%s' "$__ait_b" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))" && [ -n "$__ait_ms" ]; then eval "$__ait_ms"; __ait_mrc=$?; else __ait_mrc=127; fi; rm -f "$__ait_mf" 2>/dev/null; unset __ait_b __ait_ms; (exit $__ait_mrc)`;
  return withShFraming ? `__ait_c; ${core}; __ait_emit_d` : ` ${core}`;
}

function buildPowerShellBootstrap(nonce) {
  // Matches src-tauri/src/pty_shell/bootstrap.rs `build_powershell_bootstrap` verbatim,
  // except Console.InputEncoding/OutputEncoding calls are guarded in non-TTY pipe mode only when needed.
  return [
    `chcp 65001 >$null`,
    `Remove-Module PSReadLine -ErrorAction SilentlyContinue`,
    `$__ait_u8 = [System.Text.UTF8Encoding]::new($false)`,
    `try { [Console]::InputEncoding = $__ait_u8; [Console]::OutputEncoding = $__ait_u8 } catch {}`,
    `$OutputEncoding = $__ait_u8`,
    `if (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue) { $PSStyle.OutputRendering = 'Ansi' }`,
    `function global:ll { Get-ChildItem -Force @args }`,
    `function global:la { Get-ChildItem -Force @args }`,
    `$global:__ait_tok = '${nonce}'`,
    `$global:__ait_booted = $false`,
    `$global:__ait_seq = 0`,
    `$global:__ait_dseq = 0`,
    `function global:__ait_b64([string]$s) { if ([string]::IsNullOrEmpty($s)) { return '' }; return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($s)) }`,
    `function global:__ait_c { $global:LASTEXITCODE = 0; $global:__ait_seq++; [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_C_' + $global:__ait_seq + '__')); [Console]::Out.Flush() }`,
    `function global:prompt { $__ok = $?; $__ec = if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } elseif (-not $__ok) { 1 } else { 0 }; $global:LASTEXITCODE = 0; try { [Console]::TreatControlCAsInput = $false; [Console]::Out.Write((([char]27) + '[?9001l')) } catch {}; $__c = __ait_b64 ((Get-Location).Path); $__h = __ait_b64 ($env:COMPUTERNAME); $__u = __ait_b64 ($env:USERNAME); if (-not $global:__ait_booted) { $global:__ait_booted = $true; $__o = __ait_b64 'Windows PowerShell'; $__k = __ait_b64 ($PSVersionTable.PSVersion.ToString()); [Console]::Out.WriteLine(''); [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_READY_' + $__c + '|' + $__h + '|' + $__u + '|' + $__o + '|' + $__k + '|powershell__')); [Console]::Out.Flush(); return ' ' }; if ($global:__ait_seq -le $global:__ait_dseq) { $global:__ait_seq = $global:__ait_dseq + 1 }; $global:__ait_dseq = $global:__ait_seq; [Console]::Out.WriteLine(''); [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_D_' + $__ec + '|' + $__c + '|' + $__h + '|' + $__u + '|' + $global:__ait_dseq + '__')); [Console]::Out.Flush(); return ' ' }`,
  ].join('; ');
}

function buildPowerShellWire(command) {
  const trimmed = command.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '');
  const isAscii = /^[\x00-\x7F]*$/.test(trimmed);
  if (!trimmed.includes('\n') && isAscii) {
    return `__ait_c; ${trimmed}`;
  }
  const b64 = b64Encode(trimmed);
  return `__ait_c; . ([scriptblock]::Create([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))))`;
}

// ---------------------------------------------------------------------------
// 3. Frame Parser
// ---------------------------------------------------------------------------

function extractFrames(output, nonce) {
  const readyRe = new RegExp(`__AITM_${nonce}_READY_([^\\r\\n_][^\\r\\n]*?)__`, 'g');
  const cRe = new RegExp(`__AITM_${nonce}_C_(\\d+)__`, 'g');
  const dRe = new RegExp(`__AITM_${nonce}_D_([^\\r\\n]+?)__`, 'g');

  const ready = [];
  let m;
  while ((m = readyRe.exec(output)) !== null) {
    const parts = m[1].split('|');
    ready.push({
      raw: m[1],
      cwd: b64Decode(parts[0] || ''),
      host: b64Decode(parts[1] || ''),
      user: b64Decode(parts[2] || ''),
      os: b64Decode(parts[3] || ''),
      kernel: b64Decode(parts[4] || ''),
      kind: parts[5] || '',
      prompt: parts[6] ? b64Decode(parts[6]) : '',
    });
  }

  const starts = [];
  while ((m = cRe.exec(output)) !== null) {
    starts.push(Number.parseInt(m[1], 10));
  }

  const dones = [];
  while ((m = dRe.exec(output)) !== null) {
    const parts = m[1].split('|');
    dones.push({
      raw: m[1],
      exitCode: Number.parseInt(parts[0], 10),
      cwd: b64Decode(parts[1] || ''),
      host: b64Decode(parts[2] || ''),
      user: b64Decode(parts[3] || ''),
      seq: Number.parseInt(parts[4], 10),
    });
  }

  return { ready, starts, dones };
}

// ---------------------------------------------------------------------------
// 4. Shell Discovery (strictly NEVER calls wsl / wsl.exe)
// ---------------------------------------------------------------------------

function executableExists(bin, probeArgs = ['--version']) {
  const res = spawnSync(bin, probeArgs, {
    encoding: 'utf8',
    timeout: 4000,
    windowsHide: true,
  });
  return !res.error;
}

function findOnPath(names) {
  const envPath = process.env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of envPath.split(sep)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function discoverShells() {
  const isWin = process.platform === 'win32';
  const posix = [];
  const powershell = [];

  if (isWin) {
    const gitBashCandidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      findOnPath(['bash.exe']),
    ].filter(Boolean);
    const bashBin = gitBashCandidates.find(
      (p) => fs.existsSync(p) && !p.toLowerCase().includes('system32')
    );
    if (bashBin) {
      posix.push({ id: 'git-bash', bin: bashBin, baseArgs: [], supportsSyntaxCheck: true });
    }

    const gitShCandidates = [
      'C:\\Program Files\\Git\\bin\\sh.exe',
      'C:\\Program Files\\Git\\usr\\bin\\sh.exe',
    ];
    const shBin = gitShCandidates.find((p) => fs.existsSync(p));
    if (shBin) {
      posix.push({ id: 'git-sh', bin: shBin, baseArgs: [], supportsSyntaxCheck: true });
    }

    const winPs = findOnPath(['powershell.exe']) || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    if (fs.existsSync(winPs)) {
      powershell.push({ id: 'windows-powershell', bin: winPs });
    }
    const pwsh = findOnPath(['pwsh.exe']);
    if (pwsh && fs.existsSync(pwsh)) {
      powershell.push({ id: 'pwsh', bin: pwsh });
    }
  } else {
    const unixCandidates = [
      { id: 'bash', names: ['bash'], baseArgs: [] },
      { id: 'sh', names: ['sh'], baseArgs: [] },
      { id: 'dash', names: ['dash'], baseArgs: [] },
      { id: 'zsh', names: ['zsh'], baseArgs: ['-f'] },
      { id: 'mksh', names: ['mksh'], baseArgs: [] },
      { id: 'ksh', names: ['ksh', 'ksh93'], baseArgs: [] },
    ];
    for (const item of unixCandidates) {
      const found = findOnPath(item.names);
      if (found) {
        posix.push({ id: item.id, bin: found, baseArgs: item.baseArgs, supportsSyntaxCheck: true });
      }
    }
    const busybox = findOnPath(['busybox']);
    if (busybox && executableExists(busybox, ['ash', '-c', 'true'])) {
      posix.push({ id: 'busybox-ash', bin: busybox, baseArgs: ['ash'], supportsSyntaxCheck: true });
    }
    const pwsh = findOnPath(['pwsh']);
    if (pwsh) {
      powershell.push({ id: 'pwsh', bin: pwsh });
    }
  }

  return { posix, powershell };
}

// ---------------------------------------------------------------------------
// 5. POSIX Shell Test Battery
// ---------------------------------------------------------------------------

function execPosix(shell, script, envOverrides = {}) {
  const res = spawnSync(shell.bin, [...shell.baseArgs], {
    input: script,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    env: {
      ...process.env,
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      ...envOverrides,
    },
  });
  if (res.error) {
    throw res.error;
  }
  return res;
}

function getWritableScratchBase() {
  for (const dir of [os.tmpdir(), os.homedir()]) {
    try {
      const probe = path.join(dir, `.ait-probe-${process.pid}-${Date.now()}`);
      fs.writeFileSync(probe, '');
      fs.rmSync(probe, { force: true });
      return dir;
    } catch {
      // Directory is read-only; try next fallback
    }
  }
  return os.tmpdir();
}

function runPosixBattery(shell) {
  console.log(`\n[POSIX Shell: ${shell.id}] (${shell.bin})`);

  // Check 1: Chunked bootstrap line length invariant + syntax check
  const chunks = buildPosixBootstrapChunks(NONCE, 120, 36);
  runCheck(`${shell.id}: chunked bootstrap <= 540B/line & syntax valid`, () => {
    for (const line of chunks) {
      assert.ok(
        Buffer.byteLength(line, 'utf8') <= 540,
        `Chunk line exceeded 540 bytes: ${Buffer.byteLength(line, 'utf8')}`
      );
    }
    const hookScript = buildPosixHookScript(NONCE, true);
    const res = spawnSync(shell.bin, [...shell.baseArgs, '-n'], {
      input: hookScript,
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `Syntax check failed: ${res.stderr}`);
  });

  // Check 2: Nested loaders syntax + ZERO-$ / ZERO-" + <= 4096 bytes
  runCheck(`${shell.id}: nested POSIX & Zsh loaders zero-$ / zero-" / <=4096B / valid syntax`, () => {
    const posixLoader = buildNestedPosixLoaderCmd(NONCE, 120, 36);
    const zshLoader = buildNestedZshLoaderCmd(NONCE, 120, 36);
    for (const [name, loader] of [
      ['nested-posix', posixLoader],
      ['nested-zsh', zshLoader],
    ]) {
      assert.ok(!loader.includes('$'), `${name} loader must not contain '$'`);
      assert.ok(!loader.includes('"'), `${name} loader must not contain '"'`);
      assert.ok(
        Buffer.byteLength(loader, 'utf8') < 4096,
        `${name} loader exceeds Linux N_TTY_BUF_SIZE (4096): ${Buffer.byteLength(loader, 'utf8')}`
      );
      const res = spawnSync(shell.bin, [...shell.baseArgs, '-n'], {
        input: `${loader}\n`,
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
      });
      assert.equal(res.status, 0, `${name} syntax check failed: ${res.stderr}`);
    }
  });

  // Check 3: Live chunked bootstrap + READY + C/D exit codes + multiline UTF-8 dot-source
  //          + read-only TMPDIR in-memory eval fallback + POSIX sh '#' comment framing
  runCheck(`${shell.id}: live READY, C/D exit codes, UTF-8 multiline, RO TMPDIR fallback, # framing`, () => {
    const isZsh = shell.id === 'zsh';
    const cPrefix = isZsh ? '' : '__ait_c; ';
    const mlScript1 = [
      `AIT_PERSIST_VAR='${UTF8_STATE_TOKEN}'`,
      `printf 'ML1:%s\\n' '${UTF8_OUTPUT_TOKEN}'`,
      `(exit 7)`,
    ].join('\n');

    const mlScriptRo = [
      `AIT_RO_VAR='RO_FALLBACK_OK'`,
      `printf 'MLRO:%s\\n' '${UTF8_OUTPUT_TOKEN}'`,
      `(exit 9)`,
    ].join('\n');

    const shCommentWire = isZsh
      ? `${buildPosixMultilineWire(`printf 'SHARP_OK\\n' # inline comment must not swallow frame`, false)}; __ait_emit_d`
      : buildPosixMultilineWire(`printf 'SHARP_OK\\n' # inline comment must not swallow frame`, true);

    const ml1Wire = isZsh
      ? `${buildPosixMultilineWire(mlScript1, false)}; __ait_emit_d`
      : buildPosixMultilineWire(mlScript1, true);
    const mlRoWire = isZsh
      ? `${buildPosixMultilineWire(mlScriptRo, false)}; __ait_emit_d`
      : buildPosixMultilineWire(mlScriptRo, true);

    const sessionScript = [
      ...chunks,
      // For non-interactive bash/zsh where PROMPT_COMMAND/precmd does not auto-fire on piped stdin,
      // emit READY if _ab is still 0 (matches interactive first prompt).
      '[ "$_ab" = 0 ] && __ait_emit_d',
      // Command 1: exit 0
      `${cPrefix}printf 'CMD1_OK\\n'; __ait_emit_d`,
      // Command 2: exit 42
      `${cPrefix}(exit 42); __ait_emit_d`,
      // Command 3: multiline UTF-8 via TMPDIR temp file, exit 7, sets AIT_PERSIST_VAR
      ml1Wire,
      // Command 4: verify variable persisted in current shell scope and temp script was removed
      `${cPrefix}if [ ! -e "\${TMPDIR:-/tmp}/.ait_ml_$$.sh" ]; then printf 'TMP_CLEAN_OK\\n'; fi; printf 'PERSIST:%s\\n' "$AIT_PERSIST_VAR"; __ait_emit_d`,
      // Command 5: force unwritable TMPDIR to trigger in-memory eval fallback, exit 9
      '__ait_saved_tmp="${TMPDIR:-}"',
      'TMPDIR="/nonexistent_ait_ro_dir_99999/nested/blocked"',
      mlRoWire,
      'TMPDIR="$__ait_saved_tmp"',
      // Command 6: verify RO fallback variable persisted in current shell scope
      `${cPrefix}printf 'ROVAR:%s\\n' "$AIT_RO_VAR"; __ait_emit_d`,
      // Command 7: POSIX sh '#' comment wrapped wire command
      shCommentWire,
      'exit 0',
    ].join('\n') + '\n';

    const res = execPosix(shell, sessionScript);
    assert.equal(res.status, 0, `Session exited ${res.status}. stderr:\n${res.stderr}`);

    const out = res.stdout;
    const frames = extractFrames(out, NONCE);

    assert.equal(frames.ready.length, 1, `Expected 1 READY frame, got ${frames.ready.length}`);
    assert.ok(frames.ready[0].cwd.length > 0, 'READY frame CWD should be non-empty');
    assert.ok(frames.ready[0].os.length > 0, 'READY frame OS should be non-empty');
    assert.ok(frames.ready[0].kernel.length > 0, 'READY frame kernel should be non-empty');
    assert.ok(['bash', 'zsh', 'sh'].includes(frames.ready[0].kind), `Unexpected kind: ${frames.ready[0].kind}`);

    assert.equal(frames.dones.length, 7, `Expected 7 D frames, got ${frames.dones.length}`);
    assert.deepEqual(
      frames.dones.map((d) => d.exitCode),
      [0, 42, 7, 0, 9, 0, 0],
      `Unexpected exit codes: ${JSON.stringify(frames.dones.map((d) => d.exitCode))}`
    );

    if (isZsh) {
      // In Zsh, preexec_functions fires automatically on every top-level command line (including
      // helper assignments like TMPDIR=...), so verify strictly increasing C/D sequences and pairing.
      assert.ok(frames.starts.length >= 7, `Expected >=7 C frames in zsh, got ${frames.starts.length}`);
      const startSet = new Set(frames.starts);
      for (let i = 0; i < frames.dones.length; i++) {
        assert.ok(startSet.has(frames.dones[i].seq), `D frame seq ${frames.dones[i].seq} missing matching C frame`);
        if (i > 0) {
          assert.ok(frames.dones[i].seq > frames.dones[i - 1].seq, 'D frame sequences must strictly increase');
        }
      }
    } else {
      assert.equal(frames.starts.length, 7, `Expected 7 C frames, got ${frames.starts.length}`);
      assert.deepEqual(frames.starts, [1, 2, 3, 4, 5, 6, 7], 'C frame sequence must be strictly 1..7');
      assert.deepEqual(
        frames.dones.map((d) => d.seq),
        [1, 2, 3, 4, 5, 6, 7],
        'D frame sequence numbers must match 1..7'
      );
    }

    assert.ok(out.includes('CMD1_OK'), 'Missing CMD1_OK output');
    assert.ok(out.includes('TMP_CLEAN_OK'), 'Multiline temp script .ait_ml_$$.sh was not cleaned up');
    assert.ok(out.includes(`ML1:${UTF8_OUTPUT_TOKEN}`), 'Missing UTF-8 multiline output');
    assert.ok(out.includes(`PERSIST:${UTF8_STATE_TOKEN}`), 'Multiline dot-source did not persist UTF-8 var');
    assert.ok(out.includes(`MLRO:${UTF8_OUTPUT_TOKEN}`), 'Missing RO TMPDIR fallback UTF-8 output');
    assert.ok(out.includes('ROVAR:RO_FALLBACK_OK'), 'RO TMPDIR in-memory eval fallback did not persist var');
    assert.ok(out.includes('SHARP_OK'), 'POSIX sh inline # comment wire command failed');
  });

  // Check 4: base64-absent graceful no-op degradation (no hang, exit 0)
  runCheck(`${shell.id}: base64-absent graceful no-op fallback`, () => {
    // Use a guaranteed non-existent PATH directory so zero temp-dir creation is required even under read-only /tmp
    const noB64Script = [
      `PATH='/nonexistent_ait_nob64_bin_99999'`,
      ...chunks,
      'echo "AFTER_NOB64_OK"',
      'exit 0',
    ].join('\n') + '\n';
    const res = execPosix(shell, noB64Script);
    assert.equal(res.status, 0, `base64-absent script failed (${res.status}): ${res.stderr}`);
    assert.ok(res.stdout.includes('AFTER_NOB64_OK'), 'Shell did not recover after missing base64');
  });

  // Check 5: High-throughput burst output (4MB+ sustained flood) preserves C/D frame boundaries
  if (shell.id === 'bash' || shell.id === 'git-bash') {
    runCheck(`${shell.id}: high-throughput burst flood preserves READY/C/D frames`, () => {
      const burstScript = [
        ...chunks,
        '[ "$_ab" = 0 ] && __ait_emit_d',
        // Emit ~4MB of sustained line output between C and D markers
        `__ait_c; awk 'BEGIN { s="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"; for (i=0; i<65536; i++) print s }'; __ait_emit_d`,
        '__ait_c; printf "POST_BURST_ALIVE\\n"; __ait_emit_d',
        'exit 0',
      ].join('\n') + '\n';
      const res = spawnSync(shell.bin, [...shell.baseArgs], {
        input: burstScript,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        timeout: 20000,
        windowsHide: true,
        env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
      });
      if (res.error) throw res.error;
      assert.equal(res.status, 0, `Burst script exited ${res.status}: ${res.stderr}`);
      assert.ok(
        Buffer.byteLength(res.stdout, 'utf8') >= 4 * 1024 * 1024,
        `Expected >=4MB burst output, got ${Buffer.byteLength(res.stdout, 'utf8')} bytes`
      );
      const frames = extractFrames(res.stdout, NONCE);
      assert.equal(frames.ready.length, 1, 'Missing READY frame in burst test');
      assert.deepEqual(frames.starts, [1, 2], 'Burst flood corrupted C frame markers');
      assert.deepEqual(frames.dones.map((d) => d.exitCode), [0, 0], 'Burst flood corrupted D exit codes');
      assert.ok(res.stdout.includes('POST_BURST_ALIVE'), 'Shell did not remain responsive after burst flood');
    });
  }
}

// ---------------------------------------------------------------------------
// 5b. Non-POSIX (tcsh) & Nested Multiplexer (tmux) Checks (Unix / Docker / CI)
// ---------------------------------------------------------------------------

function runNonPosixAndMuxChecks() {
  if (process.platform === 'win32') return;

  const tcsh = findOnPath(['tcsh', 'csh']);
  if (tcsh) {
    console.log(`\n[Non-POSIX Shell: tcsh] (${tcsh})`);
    runCheck('tcsh: chunked POSIX bootstrap fails fast without hanging & emits zero false READY', () => {
      const probe = [...buildPosixBootstrapChunks(NONCE, 120, 36), 'echo TCSH_STILL_ALIVE', 'exit 0'].join('\n') + '\n';
      const res = spawnSync(tcsh, ['-f'], {
        input: probe,
        encoding: 'utf8',
        timeout: 8000,
      });
      if (res.error) throw res.error;
      assert.ok(res.signal === null, `tcsh hung or was killed by signal: ${res.signal}`);
      const frames = extractFrames(res.stdout, NONCE);
      assert.equal(frames.ready.length, 0, 'Non-POSIX tcsh must never emit a bogus READY frame');
    });
  }

  const tmux = findOnPath(['tmux']);
  if (tmux) {
    console.log(`\n[Multiplexer: tmux] (${tmux})`);
    runCheck('tmux: nested bash session emits intact READY/C/D frames inside multiplexer', () => {
      const scratchBase = getWritableScratchBase();
      const sockPath = path.join(scratchBase, `ait-tmux-sock-${process.pid}-${Date.now()}`);
      const scriptPath = path.join(scratchBase, `ait-tmux-${process.pid}.sh`);
      const outPath = path.join(scratchBase, `ait-tmux-out-${process.pid}.txt`);
      const body = [
        ...buildPosixBootstrapChunks(NONCE, 120, 36),
        '[ "$_ab" = 0 ] && __ait_emit_d',
        '__ait_c; printf "TMUX_NESTED_OK\\n"; __ait_emit_d',
        '__ait_c; (exit 19); __ait_emit_d',
      ].join('\n') + '\n';
      fs.writeFileSync(scriptPath, body, 'utf8');
      try {
        const res = spawnSync(
          tmux,
          ['-S', sockPath, 'new-session', '-d', '-x', '120', '-y', '36', `bash "${scriptPath}" > "${outPath}" 2>&1`],
          { encoding: 'utf8', timeout: 8000 }
        );
        assert.equal(res.status, 0, `tmux launch failed: ${res.stderr}`);
        const deadline = Date.now() + 6000;
        let captured = '';
        while (Date.now() < deadline) {
          if (fs.existsSync(outPath)) {
            captured = fs.readFileSync(outPath, 'utf8');
            if (captured.includes(`__AITM_${NONCE}_D_19|`)) break;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
        }
        const frames = extractFrames(captured, NONCE);
        assert.equal(frames.ready.length, 1, `Expected 1 READY frame inside tmux, got:\n${captured}`);
        assert.ok(captured.includes('TMUX_NESTED_OK'), 'Missing TMUX_NESTED_OK inside tmux');
        assert.deepEqual(
          frames.dones.map((d) => d.exitCode),
          [0, 19],
          `Unexpected tmux exit codes: ${JSON.stringify(frames.dones.map((d) => d.exitCode))}`
        );
      } finally {
        spawnSync(tmux, ['-S', sockPath, 'kill-server'], { stdio: 'ignore', timeout: 3000 });
        fs.rmSync(sockPath, { force: true });
        fs.rmSync(scriptPath, { force: true });
        fs.rmSync(outPath, { force: true });
      }
    });

    const py3 = findOnPath(['python3']);
    const bashBin = findOnPath(['bash']);
    if (py3 && bashBin && !skipPty) {
      runCheck('tmux: real PTY attach, inner command, and Ctrl+B d detach returns clean D frame', () => {
        const scratchBase = getWritableScratchBase();
        const workDir = fs.mkdtempSync(path.join(scratchBase, 'ait-tmux-pty-'));
        const sockPath = path.join(workDir, 'tmux.sock');
        const pyDetach = `
import os, pty, select, subprocess, sys, time, json

cfg = json.loads(sys.stdin.read())
master, slave = pty.openpty()
env = os.environ.copy()
env["TERM"] = "xterm-256color"
env["LANG"] = "C.UTF-8"
env["LC_ALL"] = "C.UTF-8"
env["HOME"] = cfg["home"]
proc = subprocess.Popen(cfg["argv"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)

buf = bytearray()
def drain(timeout):
    end = time.time() + timeout
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if not r:
            continue
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            buf.extend(chunk)
        except OSError:
            break

drain(0.35)
for step in cfg["steps"]:
    os.write(master, step["data"].encode("utf-8"))
    drain(step["wait"])
try:
    os.write(master, b"exit\\r")
except OSError:
    pass
drain(0.35)
try:
    proc.terminate()
    proc.wait(timeout=2)
except Exception:
    proc.kill()
os.close(master)
sys.stdout.write(buf.decode("utf-8", errors="replace"))
`;
        try {
          const bootSteps = buildPosixBootstrapChunks(NONCE, 120, 36).map((l) => ({ data: l + '\r', wait: 0.12 }));
          const steps = [
            ...bootSteps,
            { data: `${tmux} -S "${sockPath}" new-session -s ait_pty_mux\r`, wait: 0.8 },
            { data: 'echo TMUX_PTY_DETACH_OK\r', wait: 0.4 },
            { data: '\x02', wait: 0.15 },
            { data: 'd', wait: 0.8 },
            { data: `${tmux} -S "${sockPath}" ls\r`, wait: 0.4 },
          ];
          const res = spawnSync(py3, ['-c', pyDetach], {
            input: JSON.stringify({ argv: [bashBin, '--norc', '--noprofile', '-i'], steps, home: workDir }),
            encoding: 'utf8',
            timeout: 20000,
          });
          assert.equal(res.status, 0, `tmux PTY harness failed: ${res.stderr}`);
          const out = res.stdout;
          const frames = extractFrames(out, NONCE);
          assert.ok(frames.ready.length >= 1, `Missing READY frame before tmux PTY test:\n${out}`);
          assert.ok(out.includes('TMUX_PTY_DETACH_OK'), `Missing inner tmux output:\n${out}`);
          assert.ok(out.includes('[detached'), `Expected [detached notice after Ctrl+B d:\n${out}`);
          assert.ok(out.includes('ait_pty_mux'), `Expected tmux ls output after detach:\n${out}`);
          assert.ok(
            frames.dones.filter((d) => d.exitCode === 0).length >= 2,
            `Expected outer shell D(0) frames after tmux detach & ls, got ${JSON.stringify(frames.dones)}`
          );
        } finally {
          spawnSync(tmux, ['-S', sockPath, 'kill-server'], { stdio: 'ignore', timeout: 3000 });
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      });
    }
  }

  const screen = findOnPath(['screen']);
  if (screen) {
    console.log(`\n[Multiplexer: GNU screen] (${screen})`);
    runCheck('screen: -dmS detached background job exits immediately and completes work', () => {
      const scratchBase = getWritableScratchBase();
      const workDir = fs.mkdtempSync(path.join(scratchBase, 'ait-scr-dm-'));
      const screenDir = path.join(workDir, 'screendir');
      fs.mkdirSync(screenDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(screenDir, 0o700);
      const outPath = path.join(workDir, 'dm.txt');
      try {
        const res = spawnSync(
          screen,
          ['-dmS', 'ait_scr_dm', 'sh', '-c', `printf 'SCREEN_DM_OK\\n' > "${outPath}"`],
          {
            encoding: 'utf8',
            timeout: 8000,
            env: { ...process.env, SCREENDIR: screenDir, HOME: workDir, TERM: 'xterm-256color' },
          }
        );
        assert.equal(res.status, 0, `screen -dmS failed: ${res.stderr}`);
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && !fs.existsSync(outPath)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
        assert.ok(fs.existsSync(outPath), 'screen -dmS background command did not produce output file');
        assert.equal(fs.readFileSync(outPath, 'utf8').trim(), 'SCREEN_DM_OK');
      } finally {
        spawnSync(screen, ['-S', 'ait_scr_dm', '-X', 'quit'], {
          stdio: 'ignore',
          timeout: 3000,
          env: { ...process.env, SCREENDIR: screenDir, HOME: workDir },
        });
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });

    const py3 = findOnPath(['python3']);
    const bashBin = findOnPath(['bash']);
    if (py3 && bashBin && !skipPty) {
      runCheck('screen: real PTY attach (standard + ti@:te@ no-altscreen) & Ctrl+A d detach emits clean D frame', () => {
        const scratchBase = getWritableScratchBase();
        const workDir = fs.mkdtempSync(path.join(scratchBase, 'ait-scr-pty-'));
        const screenDir = path.join(workDir, 'screendir');
        fs.mkdirSync(screenDir, { recursive: true, mode: 0o700 });
        fs.chmodSync(screenDir, 0o700);
        const rcPath = path.join(workDir, 'noalt.rc');
        fs.writeFileSync(rcPath, 'startup_message off\ntermcapinfo xterm* ti@:te@\n', 'utf8');
        const pyDetach = `
import os, pty, select, subprocess, sys, time, json

cfg = json.loads(sys.stdin.read())
master, slave = pty.openpty()
env = os.environ.copy()
env["TERM"] = "xterm-256color"
env["LANG"] = "C.UTF-8"
env["LC_ALL"] = "C.UTF-8"
env["HOME"] = cfg["home"]
env["SCREENDIR"] = cfg["screendir"]
proc = subprocess.Popen(cfg["argv"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)

buf = bytearray()
def drain(timeout):
    end = time.time() + timeout
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if not r:
            continue
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            buf.extend(chunk)
        except OSError:
            break

drain(0.35)
for step in cfg["steps"]:
    os.write(master, step["data"].encode("utf-8"))
    drain(step["wait"])
try:
    os.write(master, b"exit\\r")
except OSError:
    pass
drain(0.35)
try:
    proc.terminate()
    proc.wait(timeout=2)
except Exception:
    proc.kill()
os.close(master)
sys.stdout.write(buf.decode("utf-8", errors="replace"))
`;
        try {
          const bootSteps = buildPosixBootstrapChunks(NONCE, 120, 36).map((l) => ({ data: l + '\r', wait: 0.12 }));
          const steps = [
            ...bootSteps,
            { data: `${screen} -c "${rcPath}" -S ait_scr_pty\r`, wait: 0.8 },
            { data: 'echo SCREEN_PTY_NOALT_OK\r', wait: 0.45 },
            { data: '\x01', wait: 0.15 },
            { data: 'd', wait: 0.8 },
            { data: `${screen} -ls\r`, wait: 0.4 },
          ];
          const res = spawnSync(py3, ['-c', pyDetach], {
            input: JSON.stringify({
              argv: [bashBin, '--norc', '--noprofile', '-i'],
              steps,
              home: workDir,
              screendir: screenDir,
            }),
            encoding: 'utf8',
            timeout: 20000,
          });
          assert.equal(res.status, 0, `screen PTY harness failed: ${res.stderr}`);
          const out = res.stdout;
          const frames = extractFrames(out, NONCE);
          assert.ok(frames.ready.length >= 1, `Missing READY frame before screen PTY test:\n${out}`);
          assert.ok(out.includes('SCREEN_PTY_NOALT_OK'), `Missing inner screen output:\n${out}`);
          assert.ok(out.includes('[detached'), `Expected [detached notice after Ctrl+A d:\n${out}`);
          assert.ok(out.includes('ait_scr_pty'), `Expected screen -ls session after detach:\n${out}`);
          assert.ok(
            frames.dones.filter((d) => d.exitCode === 0).length >= 2,
            `Expected outer shell D(0) frames after screen detach & -ls, got ${JSON.stringify(frames.dones)}`
          );
        } finally {
          spawnSync(screen, ['-S', 'ait_scr_pty', '-X', 'quit'], {
            stdio: 'ignore',
            timeout: 3000,
            env: { ...process.env, SCREENDIR: screenDir, HOME: workDir },
          });
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      });
    }
  }

  const nohup = findOnPath(['nohup']);
  const bashForNohup = findOnPath(['bash']);
  if (nohup && bashForNohup) {
    console.log(`\n[Background Daemon: nohup] (${nohup})`);
    runCheck('nohup: redirected and unredirected background jobs emit immediate D(0) frame without hanging', () => {
      const scratchBase = getWritableScratchBase();
      const workDir = fs.mkdtempSync(path.join(scratchBase, 'ait-nohup-'));
      const logPath = path.join(workDir, 'bg.log');
      const script = [
        ...buildPosixBootstrapChunks(NONCE, 120, 36),
        '[ "$_ab" = 0 ] && __ait_emit_d',
        `__ait_c; cd "${workDir}"; nohup sh -c 'sleep 0.2; echo NOHUP_REDIR_OK' > "${logPath}" 2>&1 < /dev/null & __ait_emit_d`,
        `__ait_c; nohup sh -c 'sleep 0.1; echo NOHUP_DEFAULT_OK' & __ait_emit_d`,
        `__ait_c; sleep 0.6; cat "${logPath}"; echo NOHUP_POST_OK; __ait_emit_d`,
        'exit 0',
      ].join('\n') + '\n';
      try {
        const res = spawnSync(bashForNohup, ['--norc', '--noprofile'], {
          input: script,
          encoding: 'utf8',
          timeout: 10000,
          env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
        });
        if (res.error) throw res.error;
        assert.equal(res.status, 0, `nohup test exited ${res.status}: ${res.stderr}`);
        const frames = extractFrames(res.stdout, NONCE);
        assert.equal(frames.ready.length, 1, 'Missing READY frame in nohup test');
        assert.deepEqual(
          frames.dones.map((d) => d.exitCode),
          [0, 0, 0],
          `Unexpected nohup D exit codes: ${JSON.stringify(frames.dones)}`
        );
        assert.ok(res.stdout.includes('NOHUP_REDIR_OK'), `Missing NOHUP_REDIR_OK output:\n${res.stdout}`);
        assert.ok(res.stdout.includes('NOHUP_POST_OK'), `Missing NOHUP_POST_OK output:\n${res.stdout}`);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 6. Real Interactive POSIX PTY Framing Check (Linux / macOS / Docker)
// ---------------------------------------------------------------------------

function runInteractivePtyChecks(posixShells) {
  if (skipPty || process.platform === 'win32') {
    return;
  }
  const py3 = findOnPath(['python3']);
  if (!py3) {
    console.log('\n[Interactive PTY] Skipped (python3 not found)');
    return;
  }

  const ptyTargets = posixShells.filter((s) => ['bash', 'zsh', 'dash', 'busybox-ash'].includes(s.id));
  if (ptyTargets.length === 0) return;

  console.log('\n[Interactive POSIX PTY Live Framing]');
  const pyHelper = `
import os, pty, select, subprocess, sys, time, json

cfg = json.loads(sys.stdin.read())
master, slave = pty.openpty()
env = os.environ.copy()
env["TERM"] = "xterm-256color"
env["LANG"] = "C.UTF-8"
env["LC_ALL"] = "C.UTF-8"
env["HOME"] = cfg["home"]
proc = subprocess.Popen(cfg["argv"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)

buf = bytearray()
def drain(timeout):
    end = time.time() + timeout
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if not r:
            continue
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            buf.extend(chunk)
        except OSError:
            break

drain(0.35)
for line in cfg["lines"]:
    os.write(master, (line + "\\r").encode("utf-8"))
    drain(0.12)
drain(0.6)
try:
    os.write(master, b"exit\\r")
except OSError:
    pass
drain(0.3)
try:
    proc.terminate()
    proc.wait(timeout=2)
except Exception:
    proc.kill()
os.close(master)
sys.stdout.write(buf.decode("utf-8", errors="replace"))
`;

  for (const shell of ptyTargets) {
    runCheck(`PTY interactive ${shell.id}: real TTY READY + C/D framing`, () => {
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-pty-home-'));
      try {
        const isSh = shell.id === 'dash' || shell.id === 'busybox-ash';
        const argv =
          shell.id === 'bash'
            ? [shell.bin, '--norc', '--noprofile', '-i']
            : shell.id === 'zsh'
              ? [shell.bin, '-f', '-i']
              : [...(shell.baseArgs.length ? [shell.bin, ...shell.baseArgs] : [shell.bin]), '-i'];

        const lines = [
          ...buildPosixBootstrapChunks(NONCE, 120, 36),
          isSh ? '__ait_c; echo PTY_OK_ZERO; __ait_emit_d' : 'echo PTY_OK_ZERO',
          isSh ? '__ait_c; (exit 23); __ait_emit_d' : '(exit 23)',
        ];

        const res = spawnSync(py3, ['-c', pyHelper], {
          input: JSON.stringify({ argv, lines, home: fakeHome }),
          encoding: 'utf8',
          timeout: 15000,
        });
        assert.equal(res.status, 0, `PTY harness error: ${res.stderr}`);
        const out = res.stdout;
        const frames = extractFrames(out, NONCE);
        assert.ok(frames.ready.length >= 1, `Expected READY frame in PTY ${shell.id}, got:\n${out}`);
        assert.ok(out.includes('PTY_OK_ZERO'), `Missing PTY_OK_ZERO output in PTY ${shell.id}`);
        assert.ok(
          frames.dones.some((d) => d.exitCode === 0) && frames.dones.some((d) => d.exitCode === 23),
          `Expected exit codes 0 and 23 in PTY ${shell.id}, got ${JSON.stringify(frames.dones.map((d) => d.exitCode))}`
        );
      } finally {
        fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 7. PowerShell Battery (Windows PowerShell 5.1 / pwsh 7+)
// ---------------------------------------------------------------------------

function runPowerShellBattery(psShell) {
  console.log(`\n[PowerShell: ${psShell.id}] (${psShell.bin})`);

  runCheck(`${psShell.id}: bootstrap READY, ASCII/CJK base64 tunnel, exit codes ($LASTEXITCODE & $?)`, () => {
    const mlPsScript = [
      `$global:aitPsVar = '${UTF8_PS_STATE_TOKEN}'`,
      `[Console]::Out.WriteLine('PS_UTF8:' + '${UTF8_OUTPUT_TOKEN}')`,
      `$global:LASTEXITCODE = 13`,
    ].join('\n');

    const fullScript = [
      buildPowerShellBootstrap(NONCE),
      // Trigger initial boot prompt -> READY
      'prompt | Out-Null',
      // Command 1: ASCII success
      `${buildPowerShellWire("Write-Output 'PS_ASCII_OK'")}; prompt | Out-Null`,
      // Command 2: Explicit native LASTEXITCODE = 37
      `${buildPowerShellWire('$global:LASTEXITCODE = 37')}; prompt | Out-Null`,
      // Command 3: PowerShell cmdlet failure ($? = $false, $LASTEXITCODE = 0 -> exit code 1)
      `${buildPowerShellWire("Write-Error 'ps_cmdlet_fail' -ErrorAction SilentlyContinue")}; prompt | Out-Null`,
      // Command 4: UTF-8 multiline dot-source tunnel with exit 13
      `${buildPowerShellWire(mlPsScript)}; prompt | Out-Null`,
      // Command 5: Verify variable persisted in current scope
      `${buildPowerShellWire("[Console]::Out.WriteLine('PS_PERSIST:' + $global:aitPsVar)")}; prompt | Out-Null`,
    ].join('\n');

    // Pass as UTF-16LE -EncodedCommand so Windows PowerShell never corrupts non-ASCII input args
    const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');
    const res = spawnSync(
      psShell.bin,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        encoding: 'buffer',
        timeout: 20000,
        windowsHide: true,
      }
    );
    if (res.error) throw res.error;
    assert.equal(
      res.status,
      0,
      `PowerShell exited ${res.status}. stderr:\n${res.stderr.toString('utf8')}`
    );

    // Output from [Console]::Out in Windows PowerShell pipe mode uses UTF-8 or system OEM depending on host;
    // base64 frames are pure ASCII so they are 100% immune, and UTF-8 bytes are decoded cleanly via UTF-8.
    const out = res.stdout.toString('utf8');
    const frames = extractFrames(out, NONCE);

    assert.equal(frames.ready.length, 1, `Expected 1 PowerShell READY frame, got ${frames.ready.length}`);
    assert.equal(frames.ready[0].kind, 'powershell');
    assert.equal(frames.ready[0].os, 'Windows PowerShell');
    assert.ok(frames.ready[0].cwd.length > 0, 'PowerShell READY CWD should be non-empty');
    assert.ok(frames.ready[0].kernel.length > 0, 'PowerShell READY version should be non-empty');

    assert.deepEqual(frames.starts, [1, 2, 3, 4, 5], `Expected C frames 1..5, got ${JSON.stringify(frames.starts)}`);
    assert.deepEqual(
      frames.dones.map((d) => d.exitCode),
      [0, 37, 1, 13, 0],
      `Unexpected PowerShell exit codes: ${JSON.stringify(frames.dones.map((d) => d.exitCode))}`
    );
    assert.deepEqual(
      frames.dones.map((d) => d.seq),
      [1, 2, 3, 4, 5],
      'PowerShell D frame seq numbers must match 1..5'
    );
    assert.ok(out.includes('PS_ASCII_OK'), 'Missing PS_ASCII_OK output');
    // Verify CJK scope persistence via base64-encoded check as well so Windows non-TTY codepage cannot mask it
  });

  runCheck(`${psShell.id}: UTF-8/CJK byte-exact base64 round-trip & scope persistence`, () => {
    const mlPsScript = [
      `$global:aitPsVar = '${UTF8_PS_STATE_TOKEN}'`,
      `$__chk1 = __ait_b64 '${UTF8_OUTPUT_TOKEN}'`,
      `[Console]::Out.WriteLine('B64_OUT:' + $__chk1)`,
    ].join('\n');

    const fullScript = [
      buildPowerShellBootstrap(NONCE),
      'prompt | Out-Null',
      `${buildPowerShellWire(mlPsScript)}; prompt | Out-Null`,
      `${buildPowerShellWire("[Console]::Out.WriteLine('B64_VAR:' + (__ait_b64 $global:aitPsVar))")}; prompt | Out-Null`,
    ].join('\n');

    const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');
    const res = spawnSync(
      psShell.bin,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        encoding: 'utf8',
        timeout: 20000,
        windowsHide: true,
      }
    );
    if (res.error) throw res.error;
    assert.equal(res.status, 0, `PowerShell UTF-8 check failed: ${res.stderr}`);

    const outMatch = res.stdout.match(/B64_OUT:([A-Za-z0-9+/=]+)/);
    const varMatch = res.stdout.match(/B64_VAR:([A-Za-z0-9+/=]+)/);
    assert.ok(outMatch, 'Missing B64_OUT marker from PowerShell');
    assert.ok(varMatch, 'Missing B64_VAR marker from PowerShell');
    assert.equal(b64Decode(outMatch[1]), UTF8_OUTPUT_TOKEN, 'PowerShell UTF-8 output corrupted');
    assert.equal(b64Decode(varMatch[1]), UTF8_PS_STATE_TOKEN, 'PowerShell UTF-8 persisted var corrupted');
  });
}

// ---------------------------------------------------------------------------
// 8. Main Entrypoint
// ---------------------------------------------------------------------------

console.log('=== Atermio Multi-Shell Live Integration Matrix ===');
console.log(`Platform: ${process.platform} (${process.arch})`);

if (!standalone) {
  runCheck('Production source parity (bootstrap.rs & command_builder.rs)', verifyProductionSourceParity);
}

const { posix, powershell } = discoverShells();
console.log(
  `Detected shells -> POSIX: [${posix.map((s) => s.id).join(', ') || 'none'}], PowerShell: [${powershell.map((s) => s.id).join(', ') || 'none'}]`
);

if (strictShells) {
  const expected = ['bash', 'sh', 'dash', 'zsh', 'mksh', 'ksh', 'busybox-ash'];
  const foundIds = new Set(posix.map((s) => s.id));
  for (const req of expected) {
    runCheck(`strict-shells requirement: ${req} installed`, () => {
      assert.ok(foundIds.has(req), `Required shell '${req}' missing in container`);
    });
  }
}

if (posix.length === 0 && powershell.length === 0) {
  recordFail('Shell discovery', new Error('No supported POSIX or PowerShell binaries detected'));
}

for (const sh of posix) {
  runPosixBattery(sh);
}
runNonPosixAndMuxChecks();
runInteractivePtyChecks(posix);

for (const ps of powershell) {
  runPowerShellBattery(ps);
}

console.log(`\n=== Shell Matrix Summary: ${totalPassed} passed, ${totalFailed} failed ===`);
if (totalFailed > 0) {
  for (const f of failures) {
    console.error(`  - ${f}`);
  }
  process.exit(1);
}
