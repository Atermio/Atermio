import type { Session } from '../types';
import type { UnifiedShellFrameInfo } from './unifiedPty';
import { replDialectLabel } from './unifiedPty';
import { detectSubCliKind, detectSubCliEnvironmentLabel } from './aiIntent';
import { stripTerminalEscapes } from './terminalColorizer';

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function stripAnsiForPrompt(str: string): string {
  return stripTerminalEscapes(str, false);
}

export function cleanSubshellVtLines(rawLines: string[], cmd?: string, prompt?: string): string {
  let lines = rawLines.slice();

  if (cmd && lines.length > 0) {
    const firstClean = stripTerminalEscapes(lines[0], false).trim();
    const cmdClean = cmd.trim();
    if (cmdClean && (firstClean === cmdClean || firstClean.endsWith(cmdClean))) {
      lines.shift();
    }
  }

  if (prompt && lines.length > 0) {
    const lastClean = stripTerminalEscapes(lines[lines.length - 1], false).trim();
    const promptClean = stripTerminalEscapes(prompt, false).trim();
    if (promptClean && (lastClean === promptClean || lastClean.endsWith(promptClean))) {
      lines.pop();
    }
  }

  lines = lines
    .filter((line) => {
      if (line.includes('export LINES=') && (line.includes('stty sane') || line.includes('HISTFILE'))) {
        return false;
      }
      const clean = stripTerminalEscapes(line, false).trim();
      if (!clean && (line.includes('\x1b') || line.trim() === '[m' || line.trim() === '[0m')) {
        return false;
      }
      return true;
    })
    .map((line) => line.replace(/[ \t]+$/, ''));

  while (lines.length > 0 && !stripTerminalEscapes(lines[0], false).trim()) {
    lines.shift();
  }
  while (lines.length > 0 && !stripTerminalEscapes(lines[lines.length - 1], false).trim()) {
    lines.pop();
  }

  return lines.join('\n');
}

export function cleanSubshellStreamText(raw: string, cmd?: string, prompt?: string): string {
  // Preserve horizontal spacing when Windows ConPTY optimizes space/tab runs
  // into CSI Cursor Forward (`\x1b[nC`) before stripping non-SGR escape codes.
  const expanded = raw.replace(/\x1b\[(\d*)C/g, (_m, n) => {
    const count = Math.min(Math.max(parseInt(n || '1', 10) || 1, 1), 200);
    return ' '.repeat(count);
  });
  const text = stripTerminalEscapes(expanded, true)
    .replace(/\r\r\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  let lines = text.split('\n');

  if (cmd && lines.length > 0) {
    const firstClean = stripTerminalEscapes(lines[0], false).trim();
    const cmdClean = cmd.trim();
    if (firstClean === cmdClean || firstClean.endsWith(cmdClean)) {
      lines.shift();
    }
  }

  if (prompt && lines.length > 0) {
    const lastClean = stripTerminalEscapes(lines[lines.length - 1], false).trim();
    const promptClean = stripTerminalEscapes(prompt, false).trim();
    if (lastClean === promptClean || lastClean.endsWith(promptClean)) {
      lines.pop();
    }
  }

  // Filter out stray lines that contain ONLY ANSI color resets or internal shell startup lines
  lines = lines
    .filter((line) => {
      if (line.includes('export LINES=') && (line.includes('stty sane') || line.includes('HISTFILE'))) {
        return false;
      }
      const clean = stripTerminalEscapes(line, false).trim();
      if (!clean && (line.includes('\x1b') || line.trim() === '[m' || line.trim() === '[0m')) {
        return false;
      }
      return true;
    })
    // Trim trailing padding spaces so padded table rows never wrap onto spurious blank lines
    .map((line) => line.replace(/[ \t]+$/, ''));

  return lines.join('\n').trim();
}

/**
 * Display-only helper: when an interactive prompt (e.g. `API Key:`, `Password:`,
 * Cisco setup `[yes/no]:`, or 3-step switch `save` prompts) is actively shown in-place
 * on the live command input bar right below, omit the matching trailing line from the
 * preceding block's rendered text so the prompt never appears twice.
 * Underlying `block.data.output`, logs, and state-machine detection remain untouched.
 */
export function stripTrailingDuplicatePromptLine(
  output: string,
  activePrompt: string | null | undefined
): string {
  if (!output || !activePrompt) return output;
  const target = stripAnsiForPrompt(activePrompt).trim();
  if (!target) return output;
  const lines = output.replace(/\r\n/g, '\n').split('\n');
  let lastIdx = lines.length - 1;
  while (lastIdx >= 0 && !stripAnsiForPrompt(lines[lastIdx]).trim()) {
    lastIdx--;
  }
  if (lastIdx < 0) return output;
  const lastClean = stripAnsiForPrompt(lines[lastIdx]).trim();
  if (
    lastClean === target ||
    (target.length >= 4 && lastClean.endsWith(target) && lastClean.length - target.length <= 4)
  ) {
    return lines.slice(0, lastIdx).join('\n');
  }
  return output;
}

export function extractProgressPercent(output?: string): number | null {
  if (!output) return null;
  const tail = output.slice(-800);
  const lines = tail.split('\n').filter((l) => l.trim().length > 0);
  const scanCount = Math.min(3, lines.length);
  for (let i = 0; i < scanCount; i++) {
    const stripped = stripTerminalEscapes(lines[lines.length - 1 - i] || '', false);
    const matches = stripped.match(/(?:^|\s|\[|\()(\d{1,3}(?:\.\d+)?)%/g);
    if (matches && matches.length > 0) {
      const rawNum = parseFloat(matches[matches.length - 1].replace(/[^\d.]/g, ''));
      if (!Number.isNaN(rawNum) && rawNum >= 0 && rawNum <= 100) {
        return Math.round(rawNum);
      }
    }
  }
  return null;
}

export interface TargetEnvironmentContext {
  session: Session;
  runtimeUser: string;
  remoteHostname: string;
  currentCwd: string;
  unifiedOsName: string;
  unifiedNestingDepth: number;
  unifiedShellStack: UnifiedShellFrameInfo[];
  unifiedSessionChain: string;
  replSession: {
    dialect: string;
    prompt: string;
    launchCommand: string;
    bannerVersion?: string | null;
  } | null;
  activeInteractiveSession: {
    command: string;
  } | null;
  interactivePromptLabel: string;
  isWindowsPlatform?: boolean;
}

/**
 * Produces an accurate, shell-aware target environment description for AI Copilot planning,
 * risk assessment, and execution review (supporting local PowerShell/Bash/Zsh/Fish/Nushell,
 * remote SSH hosts, nested shell stacks, Smart REPLs, Telnet switches, and Serial consoles).
 */
export function buildTargetEnvironmentDescription(ctx: TargetEnvironmentContext): string {
  const {
    session,
    runtimeUser,
    remoteHostname,
    currentCwd,
    unifiedOsName,
    unifiedNestingDepth,
    unifiedShellStack,
    unifiedSessionChain,
    replSession,
    activeInteractiveSession,
    interactivePromptLabel,
  } = ctx;

  const rootShellKind = unifiedShellStack[0]?.shell_kind?.trim();

  const baseEnv = (() => {
    if (session.type === 'ssh') {
      const u = runtimeUser || session.user || 'root';
      const hn = remoteHostname || session.host || '127.0.0.1';
      const osLabel = unifiedOsName || 'Linux / Unix Server';
      const shellLabel =
        rootShellKind && rootShellKind !== 'bash' && rootShellKind !== 'sh'
          ? rootShellKind
          : 'Bash/sh';
      return `${osLabel} (${shellLabel}, Remote SSH Host: ${hn}:${session.port || 22}, User: ${u})`;
    }
    if (session.type === 'telnet') {
      const p = (remoteHostname || session.host || '127.0.0.1').trim();
      const cliHint =
        p.startsWith('<') || p.startsWith('[')
          ? 'H3C Comware / Huawei VRP CLI (use display / system-view / tftp <ip> put)'
          : p.endsWith('#') || p.endsWith('>')
            ? 'Cisco IOS / Ruijie RGOS CLI (use show / configure terminal / copy running-config tftp://<ip>/<file>; DO NOT use H3C display or tftp put)'
            : 'H3C Comware / Huawei VRP / Cisco IOS';
      return `Network Appliance / Switch Console (Telnet, CLI: ${cliHint}, Remote Host: ${session.host || '127.0.0.1'}:${session.port || 23}, Device Prompt: ${p})`;
    }
    if (session.type === 'serial') {
      const p = (remoteHostname || '').trim();
      const cliHint =
        p.startsWith('<') || p.startsWith('[')
          ? ', CLI: H3C Comware / Huawei VRP (use display / system-view / tftp <ip> put)'
          : p.endsWith('#') || p.endsWith('>')
            ? ', CLI: Cisco IOS / Ruijie RGOS (use show / configure terminal / copy running-config tftp://<ip>/<file>; DO NOT use H3C display or tftp put)'
            : '';
      return `Hardware Device Console (Serial COM Port: ${session.serialPort || 'COM1'}, Baud: ${session.baudRate || 9600}${cliHint}${p ? `, Device Prompt: ${p}` : ''})`;
    }
    const isWindows =
      ctx.isWindowsPlatform !== undefined
        ? ctx.isWindowsPlatform
        : typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent);
    if (isWindows) {
      if (rootShellKind === 'fish' || rootShellKind === 'nushell') {
        return `Windows 11 (${rootShellKind})`;
      }
      return 'Windows 11 (PowerShell UTF-8)';
    }
    if (rootShellKind && rootShellKind !== 'bash' && rootShellKind !== 'zsh' && rootShellKind !== 'sh') {
      return `Linux / macOS (${rootShellKind})`;
    }
    return 'Linux / macOS (Bash/Zsh)';
  })();

  // Smart REPL in the foreground: the AI must generate statements for that client, not host shell commands
  if (replSession) {
    const top = unifiedShellStack.length > 0 ? unifiedShellStack[unifiedShellStack.length - 1] : null;
    const hostNote = top
      ? `${top.user || runtimeUser || 'root'}@${top.hostname || remoteHostname || 'host'}`
      : baseEnv;
    const versionNote = replSession.bannerVersion ? `, Version: ${replSession.bannerVersion}` : '';
    return `${replDialectLabel(replSession.dialect)} Interactive Session (Prompt: ${replSession.prompt || '>'}${versionNote}, dialect:${replSession.dialect}, Launched by: ${replSession.launchCommand}, Host: ${hostNote})`;
  }

  // When nested inside another POSIX/OSC-133 host/container via Unified Real PTY, report exact top-of-stack host & full chain
  if (unifiedNestingDepth > 0 && unifiedShellStack.length > 0) {
    const top = unifiedShellStack[unifiedShellStack.length - 1];
    const targetOs = top.os_name || unifiedOsName || 'Linux / Unix';
    const targetUser = top.user || runtimeUser || 'root';
    const targetHost = top.hostname || remoteHostname || 'nested-host';
    const chainNote = unifiedSessionChain ? `, Session Chain: ${unifiedSessionChain}` : '';
    return `${targetOs} (${top.shell_kind || 'bash'}, Active Nested Target: ${targetUser}@${targetHost}, CWD: ${top.cwd || currentCwd}${chainNote})`;
  }

  if (activeInteractiveSession) {
    const kind = detectSubCliKind(activeInteractiveSession.command, interactivePromptLabel);
    const subLabel = detectSubCliEnvironmentLabel(
      kind,
      activeInteractiveSession.command,
      interactivePromptLabel
    );
    if (subLabel) return `${subLabel} (Host: ${baseEnv})`;
  }
  return baseEnv;
}
