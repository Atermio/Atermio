import type { SavedSession, Session } from '../types';

/**
 * Unified target descriptor for AI Copilot `@` multi-session targeting.
 * Covers both currently open terminal tabs and unopened saved sessions from Session Manager
 * while preserving strict session-ID isolation to prevent cross-talk during batch execution.
 */
export interface CopilotTargetSession {
  /** Stable target key: runtime `session.id` for open tabs, or `saved.id` for unopened saved hosts. */
  id: string;
  savedId?: string;
  name: string;
  type: Session['type'];
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  keyPath?: string;
  jumpHost?: string;
  jumpHostAuthType?: Session['jumpHostAuthType'];
  jumpHostPassword?: string;
  jumpHostKeyPath?: string;
  proxyCommand?: string;
  proxyType?: Session['proxyType'];
  proxyHost?: string;
  proxyPort?: number;
  proxyUser?: string;
  proxyPassword?: string;
  groupId?: string;
  isOpen: boolean;
  openSession?: Session;
  savedSession?: SavedSession;
}

const COMMAND_CAPABLE_TYPES = new Set<Session['type']>(['local', 'ssh', 'telnet', 'serial']);

/** Returns true if a session type supports CLI / shell AI execution in Copilot. */
export function isCopilotCommandCapableType(type: Session['type']): boolean {
  return COMMAND_CAPABLE_TYPES.has(type);
}

/**
 * Merges open sessions and unopened saved sessions into a deduplicated target catalog.
 * Already-open sessions take precedence (preserving live PTY / REPL state & recent buffer context),
 * while unopened saved sessions remain directly addressable for headless SSH execution.
 */
export function buildCopilotTargetCatalog(
  openSessions: Session[],
  savedSessions: SavedSession[]
): CopilotTargetSession[] {
  const result: CopilotTargetSession[] = [];
  const openSavedIds = new Set<string>();
  const openIds = new Set<string>();

  for (const s of openSessions) {
    if (!isCopilotCommandCapableType(s.type)) continue;
    openIds.add(s.id);
    if (s.savedId) openSavedIds.add(s.savedId);
    result.push({
      id: s.id,
      savedId: s.savedId,
      name: s.name || s.host || s.type,
      type: s.type,
      host: s.host,
      port: s.port,
      user: s.user,
      password: s.password,
      keyPath: s.keyPath,
      jumpHost: s.jumpHost,
      jumpHostAuthType: s.jumpHostAuthType,
      jumpHostPassword: s.jumpHostPassword,
      jumpHostKeyPath: s.jumpHostKeyPath,
      proxyCommand: s.proxyCommand,
      proxyType: s.proxyType,
      proxyHost: s.proxyHost,
      proxyPort: s.proxyPort,
      proxyUser: s.proxyUser,
      proxyPassword: s.proxyPassword,
      isOpen: true,
      openSession: s,
    });
  }

  for (const saved of savedSessions) {
    if (!isCopilotCommandCapableType(saved.type)) continue;
    if (openSavedIds.has(saved.id) || openIds.has(saved.id)) continue;
    // Unopened telnet/serial cannot execute headless SSH commands without an active interactive channel
    if (saved.type !== 'ssh' && saved.type !== 'local') continue;
    result.push({
      id: saved.id,
      savedId: saved.id,
      name: saved.name || saved.host || saved.type,
      type: saved.type,
      host: saved.host,
      port: saved.port,
      user: saved.user,
      password: saved.password,
      keyPath: saved.keyPath,
      jumpHost: saved.jumpHost,
      jumpHostAuthType: saved.jumpHostAuthType,
      jumpHostPassword: saved.jumpHostPassword,
      jumpHostKeyPath: saved.jumpHostKeyPath,
      proxyCommand: saved.proxyCommand,
      proxyType: saved.proxyType,
      proxyHost: saved.proxyHost,
      proxyPort: saved.proxyPort,
      proxyUser: saved.proxyUser,
      proxyPassword: saved.proxyPassword,
      groupId: saved.groupId,
      isOpen: false,
      savedSession: saved,
    });
  }

  return result;
}

/** Converts a `CopilotTargetSession` into a `Session` descriptor for backend payloads and masking. */
export function copilotTargetToSession(target: CopilotTargetSession): Session {
  if (target.openSession) return target.openSession;
  return {
    id: target.id,
    savedId: target.savedId || target.id,
    name: target.name,
    type: target.type,
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    keyPath: target.keyPath,
    jumpHost: target.jumpHost,
    jumpHostAuthType: target.jumpHostAuthType,
    jumpHostPassword: target.jumpHostPassword,
    jumpHostKeyPath: target.jumpHostKeyPath,
    proxyCommand: target.proxyCommand,
    proxyType: target.proxyType,
    proxyHost: target.proxyHost,
    proxyPort: target.proxyPort,
    proxyUser: target.proxyUser,
    proxyPassword: target.proxyPassword,
    active: false,
    connectionStatus: 'connected',
  };
}

/**
 * Extracts an active `@<query>` mention immediately preceding `cursorPos` in the Copilot composer.
 * Only triggers when `@` is at index 0 or preceded by whitespace (avoiding email addresses like `ops@host`).
 */
export function extractAtMentionQuery(
  input: string,
  cursorPos?: number
): { query: string; start: number; end: number } | null {
  const pos = cursorPos ?? input.length;
  const before = input.slice(0, pos);
  const match = before.match(/(?:^|\s)(@([^\s@]*))$/);
  if (!match) return null;
  const fullMention = match[1];
  const query = match[2] || '';
  const start = before.length - fullMention.length;
  return { query, start, end: pos };
}

/** Filters target sessions for `@` autocomplete or the target picker dropdown. */
export function filterCopilotTargets(
  catalog: CopilotTargetSession[],
  query: string,
  excludeIds?: Set<string>
): CopilotTargetSession[] {
  const q = (query || '').trim().toLowerCase();
  const filtered = catalog.filter((item) => {
    if (excludeIds?.has(item.id)) return false;
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      (item.host || '').toLowerCase().includes(q) ||
      (item.user || '').toLowerCase().includes(q) ||
      item.type.toLowerCase().includes(q)
    );
  });

  if (!q) return filtered;

  return filtered.sort((a, b) => {
    const aPrefix =
      a.name.toLowerCase().startsWith(q) || (a.host || '').toLowerCase().startsWith(q) ? 0 : 1;
    const bPrefix =
      b.name.toLowerCase().startsWith(q) || (b.host || '').toLowerCase().startsWith(q) ? 0 : 1;
    if (aPrefix !== bPrefix) return aPrefix - bPrefix;
    if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** Formats a concise badge label for a Copilot target session. */
export function formatCopilotTargetLabel(target: Pick<CopilotTargetSession, 'name' | 'host'>): string {
  if (target.host && !target.name.includes(target.host)) {
    return `${target.name} (${target.host})`;
  }
  return target.name;
}
