import { reportNonFatalError } from './errorHandling';
/**
 * TypeScript protocol DTOs for the Unified Real PTY + Shell Integration execution engine.
 *
 * Local PowerShell/Bash/Zsh and Linux/macOS SSH sessions run unconditionally on a single
 * persistent Real PTY per session with stacked launch-time nested shell hooks, neutral live
 * stdin, and same-PTY Native/Alt-Screen canvas support.
 * Network switches (Huawei VRP, H3C Comware, Cisco IOS, Ruijie), Telnet, and Serial COM sessions
 * remain isolated on the independent DeviceSessionManager engine.
 */

export interface UnifiedShellFrameInfo {
  depth: number;
  host_key: string;
  user: string;
  hostname: string;
  cwd: string;
  os_name: string;
  os_kernel: string;
  shell_kind: string;
  /** Live rendered native shell prompt (e.g. `<toptst:/u1/toptst>`, `ubuntu@web:~$`), empty to use structured fallback */
  prompt?: string;
}

export interface UnifiedSessionStateEvent {
  session_id: string;
  phase: 'idle' | 'running' | 'native_canvas' | 'alt_screen';
  stack: UnifiedShellFrameInfo[];
  active_depth: number;
  session_chain: string;
  is_fullscreen_tui?: boolean;
  canvas_epoch?: number;
}

export interface UnifiedSessionInfo {
  session_id: string;
  cwd: string;
  hostname: string;
  user: string;
  os_name: string;
  os_kernel: string;
  welcome_banner: string;
  shell_kind: string;
  is_switch: boolean;
  prompt?: string;
}

export interface UnifiedCommandResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
  cwd?: string;
  hostname?: string;
  user?: string;
  os_name?: string;
  host_key?: string;
  nesting_depth?: number;
  used_interactive_canvas?: boolean;
  prompt?: string;
}

export interface UnifiedStreamUpdate {
  session_id: string;
  execution_id: string;
  output: string;
  active_line: string;
  is_password_hint: boolean;
  waiting_for_input?: boolean;
}

export interface UnifiedAltScreenEvent {
  session_id: string;
  active: boolean;
  mode?: 'alt_screen' | 'native';
  allow_hook_inject?: boolean;
  is_fullscreen_tui?: boolean;
  canvas_epoch?: number;
  initial_data?: string | null;
}

export interface UnifiedAltDataChunk {
  data: string;
  seq: number;
}

export interface UnifiedSessionExitEvent {
  session_id: string;
}

/** Smart REPL view mode: statement-level blocks or raw same-PTY canvas. */
export type ReplViewMode = 'blocks' | 'canvas';

/** Payload of `unified-pty-repl` (REPL entered / exited / view mode or prompt changed). */
export interface UnifiedReplEvent {
  session_id: string;
  active: boolean;
  mode: ReplViewMode;
  /** `mysql` | `postgres` | `oracle` | `sqlserver` | `sqlite` | `clickhouse` | `duckdb` | `redis` | `mongo` | `python` | `node` | `generic` | `shell` */
  dialect: string;
  prompt: string;
  launch_command: string;
  program_key: string;
  banner: string;
  banner_version?: string | null;
  outer_exec_id: string;
  is_shell_fallback: boolean;
  archived_transcript?: string | null;
}

/** Result of one Smart REPL submission (`unified_pty_repl_execute`). */
export interface ReplStatementResult {
  exec_id: string;
  stdout: string;
  stdout_plain: string;
  error_line?: string | null;
  rows?: number | null;
  elapsed?: string | null;
  prompt_after: string;
  continuation: boolean;
  repl_exited: boolean;
  pager_partial: boolean;
  cancelled: boolean;
  duration_ms: number;
  dialect: string;
}

/** Payload of `unified-pty-repl-stmt` (statement lifecycle; mirrors Copilot / MCP origins). */
export interface UnifiedReplStmtEvent {
  session_id: string;
  exec_id: string;
  origin: 'user' | 'ai' | 'copilot' | 'mcp' | string;
  statement: string;
  prompt: string;
  phase: 'started' | 'completed';
  result?: ReplStatementResult | null;
}

/** Payload of `unified-pty-shell-offer` (unverified POSIX shell prompt; offer one-click blocks). */
export interface UnifiedShellOfferEvent {
  session_id: string;
  prompt: string;
}

/**
 * Single atomic backend state frame (`unified-pty-frame`) bundling shell stack state,
 * ordered canvas transitions, and Smart REPL updates under a strictly monotonic sequence number.
 */
export interface UnifiedAtomicStateFrame {
  session_id: string;
  seq: number;
  state?: UnifiedSessionStateEvent | null;
  canvas_transitions: UnifiedAltScreenEvent[];
  repl?: UnifiedReplEvent | null;
}

/** Payload of `unified-pty-async-output` (background/detached process output arriving while shell is idle, or raw shell archive). */
export interface UnifiedAsyncOutputEvent {
  session_id: string;
  block_id: string;
  output: string;
  is_archive?: boolean;
}

/** Rendered live snapshot (`unified_pty_live_snapshot`). */
export interface UnifiedLiveSnapshot {
  is_busy: boolean;
  active_command: string;
  is_password_hint: boolean;
  in_alt_screen: boolean;
  in_native_canvas: boolean;
  pending_native_canvas: boolean;
  active_line: string;
  live_output: string;
  recent_screen: string;
  repl_active?: boolean;
  repl_dialect?: string | null;
  repl_prompt?: string | null;
  repl_view_mode?: string | null;
  repl_in_continuation?: boolean;
}

const STORAGE_KEY_REPL_VIEW_PREFS = 'aiterminal_interactive_mode_prefs';
const STORAGE_KEY_HOST_VIEW_PREFS = 'aiterminal_host_view_prefs';

export type HostViewPreference = 'blocks' | 'canvas';

/** Builds a stable per-host storage key for remembering raw-terminal vs block-stream view mode. */
export function buildHostViewPrefKey(session: {
  type?: string;
  user?: string;
  host?: string;
  port?: number;
  id?: string;
}): string {
  if (session.type === 'ssh') {
    const user = (session.user || '').trim().toLowerCase();
    const host = (session.host || '').trim().toLowerCase();
    const port = session.port || 22;
    if (host) {
      return `ssh:${user}@${host}:${port}`;
    }
  }
  if (session.type === 'local') {
    return 'local';
  }
  return `${session.type || 'session'}:${session.id || 'default'}`;
}

/** Reads the user's remembered view mode (`blocks` or `canvas`) for a given host key. */
export function getHostViewPreference(hostKey: string): HostViewPreference | null {
  if (!hostKey) return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HOST_VIEW_PREFS);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const val = parsed && typeof parsed === 'object' ? parsed[hostKey] : null;
    return val === 'blocks' || val === 'canvas' ? val : null;
  } catch {
    return null;
  }
}

/** Persists the user's explicit view mode (`blocks` or `canvas`) for a given host key. */
export function setHostViewPreference(hostKey: string, mode: HostViewPreference): void {
  if (!hostKey) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HOST_VIEW_PREFS);
    const parsed = raw ? JSON.parse(raw) : {};
    const map = parsed && typeof parsed === 'object' ? parsed : {};
    map[hostKey] = mode;
    localStorage.setItem(STORAGE_KEY_HOST_VIEW_PREFS, JSON.stringify(map));
  } catch (nonFatalErr) {
    reportNonFatalError('unifiedPty', nonFatalErr);
  }
}

/** Reads the REPL programs the user explicitly chose to view as raw canvas (never written implicitly). */
export function getReplCanvasPrograms(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_REPL_VIEW_PREFS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.canvasPrograms) ? parsed.canvasPrograms : [];
    return list.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0);
  } catch {
    return [];
  }
}

/** Persists a user-initiated view preference for one REPL program and returns the new list. */
export function setReplCanvasPreference(programKey: string, preferCanvas: boolean): string[] {
  const key = (programKey || '').trim().toLowerCase();
  const current = new Set(getReplCanvasPrograms());
  if (key) {
    if (preferCanvas) current.add(key);
    else current.delete(key);
  }
  const next = Array.from(current);
  try {
    localStorage.setItem(STORAGE_KEY_REPL_VIEW_PREFS, JSON.stringify({ canvasPrograms: next }));
  } catch (nonFatalErr) {
    reportNonFatalError('unifiedPty', nonFatalErr);
  }
  return next;
}

/** Maps a backend REPL dialect id to the frontend sub-CLI kind used by intent routing. */
export function replDialectToSubCli(
  dialect: string | null | undefined
): 'sql' | 'redis' | 'mongo' | 'python' | 'node' | null {
  switch ((dialect || '').toLowerCase()) {
    case 'mysql':
    case 'postgres':
    case 'oracle':
    case 'sqlserver':
    case 'sqlite':
    case 'clickhouse':
    case 'duckdb':
      return 'sql';
    case 'redis':
      return 'redis';
    case 'mongo':
      return 'mongo';
    case 'python':
      return 'python';
    case 'node':
      return 'node';
    default:
      return null;
  }
}

/** Human readable (language neutral) client label passed into LLM environment strings. */
export function replDialectLabel(dialect: string | null | undefined): string {
  switch ((dialect || '').toLowerCase()) {
    case 'mysql':
      return 'MySQL / MariaDB client';
    case 'postgres':
      return 'PostgreSQL psql';
    case 'oracle':
      return 'Oracle SQL*Plus / DM disql';
    case 'sqlserver':
      return 'SQL Server sqlcmd';
    case 'sqlite':
      return 'SQLite sqlite3';
    case 'clickhouse':
      return 'ClickHouse client';
    case 'duckdb':
      return 'DuckDB CLI';
    case 'redis':
      return 'Redis CLI';
    case 'mongo':
      return 'MongoDB Shell (mongosh)';
    case 'python':
      return 'Python REPL';
    case 'node':
      return 'Node.js REPL';
    case 'shell':
      return 'Unhooked POSIX shell';
    default:
      return 'Interactive line-oriented program';
  }
}
