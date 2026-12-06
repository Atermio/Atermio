import { reportNonFatalError } from '../errorHandling';
/**
 * Shared types and persisted per-kind display preferences for Smart Terminal structured cards.
 */

export type StructuredCardKind =
  | 'df'
  | 'free'
  | 'docker_ps'
  | 'docker_images'
  | 'docker_stats'
  | 'docker_networks'
  | 'docker_volumes'
  | 'kubectl'
  | 'kube_top'
  | 'helm_releases'
  | 'sockets'
  | 'switch_if'
  | 'switch_vlan'
  | 'switch_mac'
  | 'switch_arp'
  | 'switch_route'
  | 'switch_lldp'
  | 'switch_neighbors'
  | 'ps'
  | 'systemctl'
  | 'win_services'
  | 'win_processes'
  | 'ip_addr'
  | 'lsblk'
  | 'mount_points'
  | 'sql_table';

export type StructuredViewMode = 'card' | 'raw';

export const STRUCTURED_CARD_PREFS_KEY = 'aiterminal_structured_card_prefs';
export const STRUCTURED_CARD_PREFS_EVENT = 'aiterminal-structured-card-prefs-updated';

/**
 * Reads the user's saved display preference (`card` or `raw`) for a given structured command kind.
 * Uses safe storage access so Node/Vitest and restricted webviews never throw.
 */
export function getStructuredCardPreference(kind: StructuredCardKind): StructuredViewMode {
  try {
    if (typeof localStorage === 'undefined') return 'raw';
    const raw = localStorage.getItem(STRUCTURED_CARD_PREFS_KEY);
    if (!raw) return 'raw';
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return parsed && parsed[kind] === 'card' ? 'card' : 'raw';
  } catch {
    return 'raw';
  }
}

/**
 * Persists the user's preferred view (`card` or `raw`) for a structured command kind
 * so future runs of the same command open automatically in their chosen format.
 */
export function setStructuredCardPreference(
  kind: StructuredCardKind,
  mode: StructuredViewMode
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    let current: Record<string, StructuredViewMode> = {};
    const raw = localStorage.getItem(STRUCTURED_CARD_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        current = parsed as Record<string, StructuredViewMode>;
      }
    }
    current[kind] = mode;
    localStorage.setItem(STRUCTURED_CARD_PREFS_KEY, JSON.stringify(current));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(STRUCTURED_CARD_PREFS_EVENT, { detail: { kind, mode } })
      );
    }
  } catch (nonFatalErr) {
    reportNonFatalError('types', nonFatalErr);
  }
}

export type CellTone = 'default' | 'ok' | 'warn' | 'error' | 'info' | 'muted';

export interface StructuredRow {
  cells: string[];
  /** Optional 0..100 utilization metric rendered as an inline progress bar (e.g. `df` Use% or `free` Mem%). */
  usagePercent?: number;
  /** Semantic row health tone used for status pills & alert highlighting. */
  tone?: CellTone;
  /** Column index that holds the semantic status pill (if any). */
  statusCol?: number;
}

export interface StructuredMetricSummary {
  label: string;
  usedText: string;
  totalText: string;
  availText?: string;
  usagePercent: number;
  tone: CellTone;
}

export interface StructuredOutputData {
  kind: StructuredCardKind;
  headers: string[];
  rows: StructuredRow[];
  /** Optional summary gauge cards (used by `free -h` / `df -h` high-usage alerts). */
  metrics?: StructuredMetricSummary[];
  /** Number of warning/critical rows surfaced in header badge. */
  alertCount: number;
}
