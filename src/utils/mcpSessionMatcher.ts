import type { SavedSession, Session } from '../types';

export interface McpOpenSessionRequestPayload {
  request_id: string;
  target: string;
  user?: string | null;
  port?: number | null;
  force_new_tab?: boolean;
  focus?: boolean;
}

export interface McpOpenSessionResponsePayload {
  session_id: string;
  saved_id: string | null;
  name: string;
  session_type: string;
  host: string | null;
  port: number | null;
  already_open: boolean;
  focused: boolean;
}

export type McpOpenSessionMatch =
  | { kind: 'reuse_open'; session: Session }
  | { kind: 'open_saved'; saved: SavedSession }
  | { kind: 'create_local' }
  | { kind: 'error'; message: string };

const CLI_SESSION_TYPES = new Set(['local', 'ssh', 'telnet', 'serial']);

function isCliSessionType(type: string | undefined): boolean {
  return Boolean(type && CLI_SESSION_TYPES.has(type));
}

function matchesUserAndPort(
  sess: { user?: string; port?: number },
  user?: string | null,
  port?: number | null
): boolean {
  const normUser = user?.trim().toLowerCase();
  if (normUser && (sess.user || '').trim().toLowerCase() !== normUser) {
    return false;
  }
  if (typeof port === 'number' && port > 0 && sess.port !== port) {
    return false;
  }
  return true;
}

function credentialReadinessBonus(sess: {
  type?: string;
  user?: string;
  password?: string;
  keyPath?: string;
  managedKeyId?: string;
}): number {
  if (sess.type !== 'ssh' && sess.type !== 'telnet') return 0;
  let bonus = 0;
  if (sess.user && sess.user.trim()) bonus += 20;
  if (
    (sess.password && sess.password.length > 0) ||
    (sess.keyPath && sess.keyPath.trim().length > 0) ||
    (sess.managedKeyId && sess.managedKeyId.trim().length > 0)
  ) {
    bonus += 40;
  }
  return bonus;
}

function matchesTargetExact(
  sess: {
    id: string;
    savedId?: string;
    type?: string;
    name?: string;
    host?: string;
    user?: string;
    password?: string;
    keyPath?: string;
    managedKeyId?: string;
    serialPort?: string;
  },
  targetLower: string
): number {
  if (sess.id.trim().toLowerCase() === targetLower) return 1000;
  if (sess.savedId && sess.savedId.trim().toLowerCase() === targetLower) return 950;
  const hostMatch = (sess.host || '').trim().toLowerCase() === targetLower;
  const nameMatch = (sess.name || '').trim().toLowerCase() === targetLower;
  const serialMatch = (sess.serialPort || '').trim().toLowerCase() === targetLower;
  if (hostMatch || nameMatch || serialMatch) {
    // When multiple saved configs share the same host/name, strongly prefer entries with
    // saved credentials (user + password/key) so automated MCP login connects immediately.
    const base = nameMatch ? 810 : hostMatch ? 805 : 800;
    return base + credentialReadinessBonus(sess);
  }
  return 0;
}

/**
 * Resolves an Inbound MCP `open_terminal_session` target (session_id, host IP/hostname, name, or 'local')
 * deterministically against currently open tabs and saved sessions.
 */
export function matchMcpOpenSessionTarget(params: {
  activeSessions: Session[];
  savedSessions: SavedSession[];
  target: string;
  user?: string | null;
  port?: number | null;
  forceNewTab?: boolean;
}): McpOpenSessionMatch {
  const rawTarget = (params.target || '').trim();
  if (!rawTarget) {
    return {
      kind: 'error',
      message: 'Target host, session name, session_id, or "local" is required.',
    };
  }
  const targetLower = rawTarget.toLowerCase();
  const forceNewTab = Boolean(params.forceNewTab);

  // Explicit Local Shell request
  if (targetLower === 'local' || targetLower === 'local-shell') {
    if (!forceNewTab) {
      const existingLocal = params.activeSessions.find((s) => s.type === 'local');
      if (existingLocal) {
        return { kind: 'reuse_open', session: existingLocal };
      }
    }
    return { kind: 'create_local' };
  }

  // 1. Reuse an already-open CLI tab when forceNewTab is false
  if (!forceNewTab) {
    let bestOpen: { session: Session; score: number } | null = null;
    for (const s of params.activeSessions) {
      if (!isCliSessionType(s.type)) continue;
      if (!matchesUserAndPort(s, params.user, params.port)) continue;
      const score = matchesTargetExact(s, targetLower);
      if (score > 0 && (!bestOpen || score > bestOpen.score)) {
        bestOpen = { session: s, score };
      }
    }
    if (bestOpen) {
      return { kind: 'reuse_open', session: bestOpen.session };
    }
  }

  // 2. Match saved CLI sessions by exact ID / name / host / serialPort
  let bestSaved: { saved: SavedSession; score: number } | null = null;
  for (const s of params.savedSessions) {
    if (!isCliSessionType(s.type)) continue;
    if (!matchesUserAndPort(s, params.user, params.port)) continue;
    const score = matchesTargetExact(s, targetLower);
    if (score > 0 && (!bestSaved || score > bestSaved.score)) {
      bestSaved = { saved: s, score };
    }
  }
  if (bestSaved) {
    return { kind: 'open_saved', saved: bestSaved.saved };
  }

  // 3. Unique case-insensitive substring fallback on saved CLI sessions
  const partialMatches = params.savedSessions.filter((s) => {
    if (!isCliSessionType(s.type)) return false;
    if (!matchesUserAndPort(s, params.user, params.port)) return false;
    const nameLower = (s.name || '').trim().toLowerCase();
    const hostLower = (s.host || '').trim().toLowerCase();
    return nameLower.includes(targetLower) || hostLower.includes(targetLower);
  });
  if (partialMatches.length === 1) {
    return { kind: 'open_saved', saved: partialMatches[0] };
  }
  if (partialMatches.length > 1) {
    const names = partialMatches
      .slice(0, 5)
      .map((s) => `${s.name}${s.host ? ` (${s.host})` : ''}`)
      .join(', ');
    return {
      kind: 'error',
      message: `Target '${rawTarget}' matched multiple saved CLI sessions (${names}). Pass exact session_id, name, or disambiguate with user/port.`,
    };
  }

  // 4. Explain clearly if target matched a graphical / SFTP-only saved session
  const nonCliMatch = params.savedSessions.find(
    (s) => !isCliSessionType(s.type) && matchesTargetExact(s, targetLower) > 0
  );
  if (nonCliMatch) {
    return {
      kind: 'error',
      message: `Matched saved session '${nonCliMatch.name}' has type '${nonCliMatch.type}', which is not a CLI terminal session (only local/ssh/telnet/serial are supported).`,
    };
  }

  return {
    kind: 'error',
    message: `No saved or open CLI session matched '${rawTarget}'. Call list_terminal_sessions first to inspect available hosts.`,
  };
}
