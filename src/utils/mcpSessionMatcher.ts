import type { SavedSession, Session } from '../types';

export interface McpOpenSessionRequestPayload {
  request_id: string;
  target: string;
  user?: string | null;
  port?: number | null;
  force_new_tab?: boolean;
  focus?: boolean;
  allow_graphical?: boolean;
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

export interface McpCloseSessionRequestPayload {
  request_id: string;
  target: string;
  user?: string | null;
  port?: number | null;
}

export type McpOpenSessionMatch =
  | { kind: 'reuse_open'; session: Session }
  | { kind: 'open_saved'; saved: SavedSession }
  | { kind: 'create_local' }
  | { kind: 'error'; message: string };

export type McpCloseSessionMatch =
  | { kind: 'close_open'; session: Session }
  | { kind: 'error'; message: string };

const CLI_SESSION_TYPES = new Set(['local', 'ssh', 'telnet', 'serial']);
const GRAPHICAL_MCP_SESSION_TYPES = new Set(['rdp', 'vnc']);

function isAllowedSessionType(type: string | undefined, allowGraphical: boolean): boolean {
  if (!type) return false;
  if (allowGraphical) {
    return GRAPHICAL_MCP_SESSION_TYPES.has(type);
  }
  return CLI_SESSION_TYPES.has(type);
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

function endpointKey(sess: {
  type?: string;
  host?: string;
  port?: number;
  user?: string;
  serialPort?: string;
}): string {
  const defaultPort = sess.type === 'ssh' ? 22 : sess.type === 'telnet' ? 23 : 0;
  return [
    (sess.type || '').trim().toLowerCase(),
    (sess.host || '').trim().toLowerCase(),
    String(sess.port ?? defaultPort),
    (sess.user || '').trim().toLowerCase(),
    (sess.serialPort || '').trim().toLowerCase(),
  ].join('|');
}

function formatCandidateLabel(sess: {
  id: string;
  name?: string;
  type?: string;
  host?: string;
  port?: number;
  user?: string;
  serialPort?: string;
}): string {
  const name = (sess.name || sess.host || sess.id).trim();
  if (sess.host) {
    const userPart = sess.user ? `${sess.user}@` : '';
    const portPart = sess.port ? `:${sess.port}` : '';
    return `${name} (${userPart}${sess.host}${portPart}) [id:${sess.id}]`;
  }
  if (sess.serialPort) {
    return `${name} (${sess.serialPort}) [id:${sess.id}]`;
  }
  return `${name} [id:${sess.id}]`;
}

function pickUniqueTopScored<
  T extends {
    id: string;
    name?: string;
    type?: string;
    host?: string;
    port?: number;
    user?: string;
    serialPort?: string;
  },
>(
  candidates: Array<{ item: T; score: number }>,
  rawTarget: string,
  scopeLabel: string
): { kind: 'match'; item: T } | { kind: 'none' } | { kind: 'ambiguous'; message: string } {
  if (candidates.length === 0) return { kind: 'none' };
  let topScore = -1;
  let topItems: T[] = [];
  for (const c of candidates) {
    if (c.score > topScore) {
      topScore = c.score;
      topItems = [c.item];
    } else if (c.score === topScore) {
      topItems.push(c.item);
    }
  }
  if (topItems.length > 1) {
    const firstKey = endpointKey(topItems[0]);
    const hasDistinctEndpoints = topItems.slice(1).some((item) => endpointKey(item) !== firstKey);
    if (hasDistinctEndpoints) {
      const desc = topItems.slice(0, 5).map(formatCandidateLabel).join(', ');
      return {
        kind: 'ambiguous',
        message: `Ambiguous target '${rawTarget}' matched multiple distinct ${scopeLabel}: ${desc}. Specify an exact session_id or disambiguate with host/user/port.`,
      };
    }
  }
  return { kind: 'match', item: topItems[0] };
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
  allowGraphical?: boolean;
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
  const allowGraphical = Boolean(params.allowGraphical);
  const kindLabel = allowGraphical ? 'RDP/VNC graphical' : 'CLI';

  // Explicit Local Shell request (CLI mode only)
  if (!allowGraphical && (targetLower === 'local' || targetLower === 'local-shell')) {
    if (!forceNewTab) {
      const existingLocal = params.activeSessions.find((s) => s.type === 'local');
      if (existingLocal) {
        return { kind: 'reuse_open', session: existingLocal };
      }
    }
    return { kind: 'create_local' };
  }

  // 1. Reuse an already-open tab when forceNewTab is false
  if (!forceNewTab) {
    const openCandidates: Array<{ item: Session; score: number }> = [];
    for (const s of params.activeSessions) {
      if (!isAllowedSessionType(s.type, allowGraphical)) continue;
      if (!matchesUserAndPort(s, params.user, params.port)) continue;
      const score = matchesTargetExact(s, targetLower);
      if (score > 0) {
        openCandidates.push({ item: s, score });
      }
    }
    const openPicked = pickUniqueTopScored(openCandidates, rawTarget, `open ${kindLabel} tabs`);
    if (openPicked.kind === 'ambiguous') {
      return { kind: 'error', message: openPicked.message };
    }
    if (openPicked.kind === 'match') {
      return { kind: 'reuse_open', session: openPicked.item };
    }
  }

  // 2. Match saved sessions by exact ID / name / host / serialPort
  const savedCandidates: Array<{ item: SavedSession; score: number }> = [];
  for (const s of params.savedSessions) {
    if (!isAllowedSessionType(s.type, allowGraphical)) continue;
    if (!matchesUserAndPort(s, params.user, params.port)) continue;
    const score = matchesTargetExact(s, targetLower);
    if (score > 0) {
      savedCandidates.push({ item: s, score });
    }
  }
  const savedPicked = pickUniqueTopScored(savedCandidates, rawTarget, `saved ${kindLabel} sessions`);
  if (savedPicked.kind === 'ambiguous') {
    return { kind: 'error', message: savedPicked.message };
  }
  if (savedPicked.kind === 'match') {
    return { kind: 'open_saved', saved: savedPicked.item };
  }

  // 3. Unique case-insensitive substring fallback on saved sessions
  const partialMatches = params.savedSessions.filter((s) => {
    if (!isAllowedSessionType(s.type, allowGraphical)) return false;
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
      .map(formatCandidateLabel)
      .join(', ');
    return {
      kind: 'error',
      message: `Target '${rawTarget}' matched multiple saved ${kindLabel} sessions (${names}). Pass exact session_id, name, or disambiguate with user/port.`,
    };
  }

  // 4. Explain clearly if target matched a different protocol category
  const otherTypeMatch = params.savedSessions.find(
    (s) => !isAllowedSessionType(s.type, allowGraphical) && matchesTargetExact(s, targetLower) > 0
  );
  if (otherTypeMatch) {
    return {
      kind: 'error',
      message: allowGraphical
        ? `Matched saved session '${otherTypeMatch.name}' has type '${otherTypeMatch.type}', which is not a supported graphical remote desktop session (only rdp/vnc are supported by open_remote_desktop).`
        : `Matched saved session '${otherTypeMatch.name}' has type '${otherTypeMatch.type}', which is not a CLI terminal session (use open_remote_desktop for rdp/vnc, or open_terminal_session for local/ssh/telnet/serial).`,
    };
  }

  return {
    kind: 'error',
    message: `No saved or open ${kindLabel} session matched '${rawTarget}'. Call list_terminal_sessions first to inspect available hosts.`,
  };
}

/**
 * Resolves an Inbound MCP `close_terminal_session` target strictly against currently open tabs.
 */
export function matchMcpCloseSessionTarget(params: {
  activeSessions: Session[];
  target: string;
  user?: string | null;
  port?: number | null;
}): McpCloseSessionMatch {
  const rawTarget = (params.target || '').trim();
  if (!rawTarget) {
    return {
      kind: 'error',
      message: 'Target session_id, host, or name is required to close a terminal session.',
    };
  }
  const targetLower = rawTarget.toLowerCase();
  const candidates: Array<{ item: Session; score: number }> = [];
  for (const s of params.activeSessions) {
    if (!matchesUserAndPort(s, params.user, params.port)) continue;
    const score = matchesTargetExact(s, targetLower);
    if (score > 0) {
      candidates.push({ item: s, score });
    }
  }
  const picked = pickUniqueTopScored(candidates, rawTarget, 'open terminal tabs');
  if (picked.kind === 'ambiguous') {
    return { kind: 'error', message: picked.message };
  }
  if (picked.kind === 'match') {
    return { kind: 'close_open', session: picked.item };
  }
  return {
    kind: 'error',
    message: `No open terminal session matched '${rawTarget}'. Call list_terminal_sessions to inspect open tabs.`,
  };
}
