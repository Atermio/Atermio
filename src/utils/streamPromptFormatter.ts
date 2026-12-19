import type { Session } from '../types';

export interface LocalGitStatus {
  repo_name: string;
  repo_slug?: string | null;
  provider?: string | null;
  branch: string;
  dirty: boolean;
  staged: number;
  modified: number;
  untracked: number;
  ahead: number;
  behind: number;
}

export function formatGitProviderLabel(provider?: string | null): string {
  switch ((provider || '').toLowerCase()) {
    case 'github':
      return 'GitHub';
    case 'gitee':
      return 'Gitee';
    case 'gitlab':
      return 'GitLab';
    case 'bitbucket':
      return 'Bitbucket';
    default:
      return 'Git';
  }
}

export function formatGitPromptSummary(git: LocalGitStatus, compact: boolean = false): string {
  const dirtyMark = git.dirty ? '*' : '';
  const abParts: string[] = [];
  if (git.ahead > 0) abParts.push(`↑${git.ahead}`);
  if (git.behind > 0) abParts.push(`↓${git.behind}`);
  const abSuffix = abParts.length > 0 ? ` ${abParts.join(' ')}` : '';
  if (compact) {
    return `${git.branch}${dirtyMark}${abSuffix}`;
  }
  const repoDisplay = git.repo_slug || git.repo_name;
  return repoDisplay
    ? `${repoDisplay} · ${git.branch}${dirtyMark}${abSuffix}`
    : `${git.branch}${dirtyMark}${abSuffix}`;
}

/**
 * Splits a terminal prompt into its base body and trailing prompt sigil (`❯`, `$`, `#`, `>`)
 * so inline git status (`(master* ↑1)`) can sit cleanly before the sigil.
 */
export function splitPromptSigil(prompt: string): { body: string; sigil: string } {
  const trimmed = prompt.trimEnd();
  const match = trimmed.match(/^(.*?)(\s*[❯>$#])$/);
  if (!match) {
    return { body: trimmed, sigil: '' };
  }
  const body = match[1].trimEnd();
  const sigil = match[2].trim();
  if (!body) {
    return { body: trimmed, sigil: '' };
  }
  return { body, sigil };
}

export interface FormatTerminalPromptParams {
  session: Session;
  replMode?: 'blocks' | 'canvas' | null;
  replActivePrompt?: string | null;
  replPrompt?: string | null;
  activeSubshellPrompt?: string | null;
  isInteractivePasswordPrompt: boolean;
  loginPromptStage: 'idle' | 'need_user' | 'need_password' | 'need_totp' | 'need_setup_input' | 'authenticating';
  setupPromptLabel: string;
  isSwitch: boolean;
  runtimeUser: string;
  remoteHostname: string;
  currentCwd: string;
  unifiedPrompt: string;
  unifiedNestingDepth: number;
  cwdOverride?: string;
  hostOverride?: string;
}

/**
 * Pure deterministic terminal prompt formatter covering Smart REPL, active subshells,
 * login/password prompts, network switches (H3C/Huawei/Cisco), SSH/nested shells,
 * serial consoles, and local shells.
 */
export function formatTerminalPrompt(params: FormatTerminalPromptParams): string {
  const {
    session,
    replMode,
    replActivePrompt,
    replPrompt,
    activeSubshellPrompt,
    isInteractivePasswordPrompt,
    loginPromptStage,
    setupPromptLabel,
    isSwitch,
    runtimeUser,
    remoteHostname,
    currentCwd,
    unifiedPrompt,
    unifiedNestingDepth,
    cwdOverride,
    hostOverride,
  } = params;

  // Smart REPL in Blocks view: the live prompt is the REPL's own prompt (`mysql>`, `postgres=#`, `->`)
  if (replMode === 'blocks') {
    const p = (replActivePrompt || replPrompt || '>').trim();
    return `${p} `;
  }
  if (activeSubshellPrompt) {
    const p = activeSubshellPrompt.trim();
    return p.endsWith(' ') ? p : `${p} `;
  }
  if (isInteractivePasswordPrompt) {
    return remoteHostname && remoteHostname.includes('\u5bc6\u7801') ? '\u5bc6\u7801: ' : 'Password: ';
  }
  if (loginPromptStage === 'need_setup_input') {
    return setupPromptLabel ? `${setupPromptLabel.trim()} ` : '> ';
  }
  if (loginPromptStage === 'need_user') {
    if (session.type === 'telnet' || session.type === 'serial') {
      return setupPromptLabel ? `${setupPromptLabel.trim()} ` : 'Username: ';
    }
    return 'login as: ';
  }
  if (loginPromptStage === 'need_totp') {
    return setupPromptLabel ? `${setupPromptLabel.trim()} ` : 'Verification code: ';
  }
  if (loginPromptStage === 'need_password') {
    if (session.type === 'telnet' || session.type === 'serial') {
      return setupPromptLabel ? `${setupPromptLabel.trim()} ` : 'Password: ';
    }
    const u = runtimeUser || session.user || 'root';
    const h = hostOverride || remoteHostname || session.host || '127.0.0.1';
    return `${u}@${h}'s password: `;
  }
  if (loginPromptStage === 'authenticating') {
    const u = runtimeUser || session.user || 'root';
    const h = hostOverride || remoteHostname || session.host || '127.0.0.1';
    return session.type === 'telnet' || session.type === 'serial'
      ? setupPromptLabel
        ? `${setupPromptLabel.trim()} `
        : '> '
      : `${u}@${h}'s password: `;
  }

  if (session.type !== 'local' && session.connectionStatus !== 'connected') {
    if (session.connectionStatus === 'connecting') {
      return '[Connecting] ';
    }
    return '[Disconnected] ';
  }

  // Network Switch CLI appliances (H3C Comware, Huawei VRP, Cisco IOS, etc.)
  if (isSwitch) {
    let rawPrompt = (remoteHostname || session.host || 'switch').trim();
    if (
      rawPrompt.includes('More') ||
      rawPrompt.includes('----') ||
      rawPrompt === '<cr>' ||
      rawPrompt.startsWith('%')
    ) {
      rawPrompt = session.host || 'switch';
    }
    const promptName = rawPrompt.replace(/^\s+/, '');
    if (
      promptName !== '<cr>' &&
      ((promptName.startsWith('<') && promptName.endsWith('>')) ||
        (promptName.startsWith('[') && promptName.endsWith(']')))
    ) {
      return `${promptName} `;
    }
    if (promptName.endsWith('>') || promptName.endsWith('#') || promptName.endsWith('$')) {
      return `${promptName} `;
    }
    return `<${promptName.trim()}> `;
  }

  const dirRaw = cwdOverride ?? currentCwd ?? '~';
  const user = runtimeUser || session.user || (session.type === 'ssh' ? 'root' : 'user');

  // Prefer the live native shell prompt captured from PS1/PROMPT so Smart Mode matches Native Terminal 1:1.
  if (!cwdOverride && !hostOverride && unifiedPrompt) {
    return `${unifiedPrompt.trim()} `;
  }

  if (session.type === 'ssh' || unifiedNestingDepth > 0) {
    const rawHn = (hostOverride || remoteHostname || '').trim();
    // Exclude preliminary bash / sh version prompt leaks (e.g. bash-5.1#, sh-4.4$)
    const hn =
      /^bash-[0-9.]+[#$]?$/i.test(rawHn) || /^sh-[0-9.]+[#$]?$/i.test(rawHn) ? '' : rawHn;
    if (
      hn &&
      (/^\[.+\][#$]$/.test(hn) ||
        /^<.+>$/.test(hn) ||
        /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+:[^#$]*[#$]$/.test(hn) ||
        /^[a-zA-Z0-9_.-]+[#$>]$/.test(hn))
    ) {
      return hn.endsWith(' ') ? hn : `${hn} `;
    }
    const host = hn || session.host || 'localhost';
    let shortDir: string;
    if (dirRaw === '~' || dirRaw === '/root' || dirRaw === `/home/${user}`) {
      shortDir = '~';
    } else if (dirRaw === '/') {
      shortDir = '/';
    } else {
      const parts = dirRaw.replace(/\/+$/, '').split('/').filter(Boolean);
      shortDir = parts.length > 0 ? parts[parts.length - 1] : '~';
    }
    const promptChar = user === 'root' ? '#' : '$';
    return `[${user}@${host} ${shortDir}]${promptChar} `;
  }

  if (session.type === 'serial') {
    return `[${session.serialPort || 'COM1'}]> `;
  }

  // Local terminal: display user, host, and current directory
  let shortLocalDir = '~';
  if (dirRaw && dirRaw !== '~') {
    const norm = dirRaw.replace(/\\/g, '/');
    const trimmed = norm.replace(/\/+$/, '');
    if (norm === '/' || trimmed === '') {
      shortLocalDir = '/';
    } else if (
      trimmed === `/Users/${user}` ||
      trimmed === `/home/${user}` ||
      trimmed === '/root'
    ) {
      shortLocalDir = '~';
    } else if (/^[A-Za-z]:$/.test(trimmed)) {
      shortLocalDir = `${trimmed}/`;
    } else {
      const parts = trimmed.split('/').filter(Boolean);
      shortLocalDir = parts.length > 0 ? parts[parts.length - 1] : '/';
    }
  }
  const localHost = hostOverride || remoteHostname;
  return localHost ? `[${user}@${localHost} ${shortLocalDir}]❯ ` : `${user} ${shortLocalDir} ❯ `;
}
