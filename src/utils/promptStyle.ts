import { useEffect, useState } from 'react';
import { reportNonFatalError } from './errorHandling';

export type PromptStyle = 'ribbon' | 'pills' | 'classic';

export const PROMPT_STYLE_STORAGE_KEY = 'atermio_prompt_style';
export const DEFAULT_PROMPT_STYLE: PromptStyle = 'ribbon';

const listeners = new Set<(style: PromptStyle) => void>();

export function normalizePromptStyle(raw: unknown): PromptStyle {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'ribbon' || val === 'pills' || val === 'classic') {
    return val;
  }
  return DEFAULT_PROMPT_STYLE;
}

function readStoredPromptStyle(): PromptStyle {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_PROMPT_STYLE;
    return normalizePromptStyle(localStorage.getItem(PROMPT_STYLE_STORAGE_KEY));
  } catch (nonFatalErr) {
    reportNonFatalError('promptStyle', nonFatalErr);
    return DEFAULT_PROMPT_STYLE;
  }
}

let currentPromptStyle: PromptStyle = readStoredPromptStyle();

export function getPromptStyle(): PromptStyle {
  return currentPromptStyle;
}

export function setPromptStyle(style: PromptStyle): void {
  const normalized = normalizePromptStyle(style);
  currentPromptStyle = normalized;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PROMPT_STYLE_STORAGE_KEY, normalized);
    }
  } catch (nonFatalErr) {
    reportNonFatalError('promptStyle', nonFatalErr);
  }
  listeners.forEach((fn) => fn(normalized));
}

export function usePromptStyle(): {
  promptStyle: PromptStyle;
  setPromptStyle: (style: PromptStyle) => void;
} {
  const [promptStyle, setStyleState] = useState<PromptStyle>(() => readStoredPromptStyle());

  useEffect(() => {
    const onUpdate = (next: PromptStyle) => setStyleState(next);
    listeners.add(onUpdate);
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === PROMPT_STYLE_STORAGE_KEY) {
        const next = normalizePromptStyle(ev.newValue);
        currentPromptStyle = next;
        setStyleState(next);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage);
    }
    return () => {
      listeners.delete(onUpdate);
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage);
      }
    };
  }, []);

  return { promptStyle, setPromptStyle };
}

/**
 * Smart middle-path abbreviation for narrow/split panes while keeping short paths verbatim.
 * Examples:
 * - `E:\AITerminal` -> `E:\AITerminal`
 * - `E:\Projects\Work\Atermio\src-tauri\src` -> `E:\...\src-tauri\src`
 * - `/var/lib/docker/overlay2/abc/etc/nginx` -> `/var/.../etc/nginx`
 */
export function abbreviatePromptPath(rawPath: string, maxLen: number = 28): string {
  const trimmed = (rawPath || '').trim();
  if (!trimmed || trimmed.length <= maxLen) return trimmed;

  const isWin = trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed);
  const sep = isWin ? '\\' : '/';
  const normalized = trimmed.replace(/[\\/]+/g, sep);

  // Windows drive path: e.g. E:\a\b\c\d
  const winDriveMatch = normalized.match(/^([A-Za-z]:\\)(.+)$/);
  if (winDriveMatch) {
    const root = winDriveMatch[1];
    const parts = winDriveMatch[2].split('\\').filter(Boolean);
    if (parts.length >= 3) {
      const twoTail = `${root}...\\${parts.slice(-2).join('\\')}`;
      if (twoTail.length <= maxLen + 4) return twoTail;
      return `${root}...\\${parts[parts.length - 1]}`;
    }
    return trimmed;
  }

  // POSIX home-relative path: ~/a/b/c/d
  if (normalized.startsWith('~/')) {
    const parts = normalized.slice(2).split('/').filter(Boolean);
    if (parts.length >= 3) {
      const twoTail = `~/.../${parts.slice(-2).join('/')}`;
      if (twoTail.length <= maxLen + 4) return twoTail;
      return `~/.../${parts[parts.length - 1]}`;
    }
    return trimmed;
  }

  // POSIX absolute path: /a/b/c/d
  if (normalized.startsWith('/')) {
    const parts = normalized.slice(1).split('/').filter(Boolean);
    if (parts.length >= 3) {
      const twoTail = `/${parts[0]}/.../${parts.slice(-2).join('/')}`;
      if (twoTail.length <= maxLen + 4) return twoTail;
      return `/.../${parts[parts.length - 1]}`;
    }
    return trimmed;
  }

  return trimmed;
}

export type ParsedPrompt =
  | {
      kind: 'shell';
      identity: string;
      cwd: string;
      sigil: string;
      isRoot: boolean;
      isRemote: boolean;
      raw: string;
    }
  | {
      kind: 'special';
      badge?: string;
      label: string;
      raw: string;
    }
  | {
      kind: 'plain';
      raw: string;
    };

export interface ParsePromptOptions {
  isSwitch?: boolean;
  isRemote?: boolean;
  isRepl?: boolean;
  isPlainInteractive?: boolean;
}

const INTERACTIVE_PLAIN_RE =
  /^(?:\[Connecting\]|\[Disconnected\]|Password:|密码:|Username:|login as:|Verification code:|\[Y\/N\]|›|>|\.{3})$/i;

const REPL_PROMPT_RE =
  /^(?:mysql(?:\s*\[[^\]]*\])?|mariadb(?:\s*\[[^\]]*\])?|postgres(?:ql)?|sqlite3?|redis|mongo(?:sh)?|python\d*|irb|node|psql|lua|ghci|>>>|\.\.\.|->|=>|\d{1,3}(?:\.\d{1,3}){3}:\d+)[\s=#>-]*$/i;

function isRootIdentity(identity: string, sigil: string): boolean {
  const lower = identity.toLowerCase();
  if (lower === 'root' || lower.startsWith('root@')) return true;
  if (sigil === '#' && identity.includes('@')) return true;
  return false;
}

/**
 * Parses a raw terminal prompt string into structured segments for layered ribbon/pill rendering,
 * gracefully degrading interactive prompts, switch CLIs, REPLs, and custom PS1s without breaking.
 */
export function parsePromptForDisplay(
  rawPrompt: string,
  options: ParsePromptOptions = {}
): ParsedPrompt {
  const raw = (rawPrompt || '').trim();
  if (!raw) {
    return { kind: 'plain', raw: '' };
  }

  if (
    options.isPlainInteractive ||
    INTERACTIVE_PLAIN_RE.test(raw) ||
    /'s\s+password\s*:$/i.test(raw) ||
    /\b(?:password|passphrase|passcode|verification code|otp)\s*:$/i.test(raw)
  ) {
    return { kind: 'plain', raw };
  }

  if (options.isSwitch) {
    return { kind: 'plain', raw };
  }

  if (options.isRepl || REPL_PROMPT_RE.test(raw)) {
    return { kind: 'special', label: raw, raw };
  }

  // Serial console prompt: `[COM1]>` or `[/dev/ttyUSB0]>`
  const serialMatch = raw.match(/^\[(COM\d+|\/dev\/[^\]]+)\]>$/i);
  if (serialMatch) {
    return { kind: 'special', badge: serialMatch[1], label: '>', raw };
  }

  // Copilot / MCP mirror tag: `[AI 副驾驶审批执行] $` or `[MCP] $`
  const mirrorMatch = raw.match(/^\[([^\]]+)\]\s*([$#❯>])$/);
  if (mirrorMatch && !mirrorMatch[1].includes('@') && !mirrorMatch[1].includes(' ')) {
    // Single-word bracketed tag without user@host (e.g. [MCP] $)
    return { kind: 'special', badge: mirrorMatch[1], label: mirrorMatch[2], raw };
  }
  if (mirrorMatch && /\b(?:MCP|AI|Copilot)\b|副驾驶/i.test(mirrorMatch[1])) {
    return { kind: 'special', badge: mirrorMatch[1], label: mirrorMatch[2], raw };
  }

  // 1. Windows PowerShell: `PS E:\AITerminal>`
  const psMatch = raw.match(/^PS\s+(.+?)>$/);
  if (psMatch) {
    return {
      kind: 'shell',
      identity: 'PS',
      cwd: psMatch[1].trim(),
      sigil: '>',
      isRoot: false,
      isRemote: Boolean(options.isRemote),
      raw,
    };
  }

  // 2. Windows CMD: `C:\Users\baiyong>`
  const cmdMatch = raw.match(/^([A-Za-z]:\\.*)>$/);
  if (cmdMatch) {
    return {
      kind: 'shell',
      identity: 'CMD',
      cwd: cmdMatch[1].trim(),
      sigil: '>',
      isRoot: false,
      isRemote: Boolean(options.isRemote),
      raw,
    };
  }

  // 3. Bracketed POSIX / CentOS / Rocky / Atermio prompt: `[user@host dir]#`, `[user@host dir]$`, `[user@host dir]❯`
  const bracketedMatch = raw.match(/^\[([^\s\]]+)\s+([^\]]+)\]\s*([#$❯>%])?$/);
  if (bracketedMatch) {
    const identity = bracketedMatch[1].trim();
    const cwd = bracketedMatch[2].trim();
    const sigil = (bracketedMatch[3] || '').trim();
    return {
      kind: 'shell',
      identity,
      cwd,
      sigil,
      isRoot: isRootIdentity(identity, sigil),
      isRemote: Boolean(options.isRemote) || (identity.includes('@') && (sigil === '#' || sigil === '$')),
      raw,
    };
  }

  // 4. Standard Debian / Ubuntu / Bash colon prompt: `root@prod-web-01:/etc/nginx#` or `ops@host:~/app$`
  const colonMatch = raw.match(/^([a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+):([^\s#$%>]+(?:\s+[^\s#$%>]+)*?)\s*([#$%>❯])$/);
  if (colonMatch) {
    const identity = colonMatch[1].trim();
    const cwd = colonMatch[2].trim();
    const sigil = colonMatch[3].trim();
    return {
      kind: 'shell',
      identity,
      cwd,
      sigil,
      isRoot: isRootIdentity(identity, sigil),
      isRemote: Boolean(options.isRemote) || true,
      raw,
    };
  }

  // 5. Zsh / macOS / space-separated prompt: `aestro@AestrodeiMac ~ %` or `baiyong AITerminal ❯`
  const spaceShellMatch = raw.match(/^([a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?)\s+([^\s]+)\s*([%#$❯>])$/);
  if (spaceShellMatch) {
    const identity = spaceShellMatch[1].trim();
    const cwd = spaceShellMatch[2].trim();
    const sigil = spaceShellMatch[3].trim();
    return {
      kind: 'shell',
      identity,
      cwd,
      sigil,
      isRoot: isRootIdentity(identity, sigil),
      isRemote: Boolean(options.isRemote),
      raw,
    };
  }

  return { kind: 'plain', raw };
}
