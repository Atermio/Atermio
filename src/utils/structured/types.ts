import { reportNonFatalError } from '../errorHandling';
import type { I18nKey } from '../i18n';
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

export const STRUCTURED_CARD_PREFS_KEY = 'atermio_structured_card_prefs';
export const STRUCTURED_CARD_PREFS_EVENT = 'atermio-structured-card-prefs-updated';
export const STRUCTURED_CARD_HINT_DISMISSED_KEY = 'atermio_structured_card_hint_dismissed';
export const STRUCTURED_CARD_HINT_DISMISSED_EVENT = 'atermio-structured-card-hint-dismissed-updated';

const STRUCTURED_CARD_TITLE_KEYS: Record<StructuredCardKind, I18nKey> = {
  df: 'structured_card_df',
  free: 'structured_card_free',
  docker_ps: 'structured_card_docker',
  docker_images: 'structured_card_docker_images',
  docker_stats: 'structured_card_docker_stats',
  docker_networks: 'structured_card_docker_networks',
  docker_volumes: 'structured_card_docker_volumes',
  kubectl: 'structured_card_kubectl',
  kube_top: 'structured_card_kube_top',
  helm_releases: 'structured_card_helm',
  sockets: 'structured_card_sockets',
  switch_if: 'structured_card_switch_if',
  switch_vlan: 'structured_card_switch_vlan',
  switch_mac: 'structured_card_switch_mac',
  switch_arp: 'structured_card_switch_arp',
  switch_route: 'structured_card_switch_route',
  switch_lldp: 'structured_card_switch_lldp',
  switch_neighbors: 'structured_card_switch_neighbors',
  ps: 'structured_card_ps',
  systemctl: 'structured_card_systemctl',
  win_services: 'structured_card_win_services',
  win_processes: 'structured_card_win_processes',
  ip_addr: 'structured_card_ip_addr',
  lsblk: 'structured_card_lsblk',
  mount_points: 'structured_card_mount_points',
  sql_table: 'structured_card_sql_table',
};

/** Returns the localized dictionary key for a structured card kind. */
export function getStructuredCardTitleKey(kind: StructuredCardKind): I18nKey {
  return STRUCTURED_CARD_TITLE_KEYS[kind];
}

/**
 * Checks whether the inline "Switch to Smart Table" hint bar has been dismissed for a kind.
 */
export function isStructuredCardHintDismissed(kind: StructuredCardKind): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const raw = localStorage.getItem(STRUCTURED_CARD_HINT_DISMISSED_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Boolean(parsed && parsed[kind] === true);
  } catch {
    return false;
  }
}

/**
 * Persists dismissal of the inline Smart Table hint bar for a specific command kind and notifies
 * active terminal blocks so sibling outputs of the same kind hide the hint immediately.
 */
export function dismissStructuredCardHint(kind: StructuredCardKind): void {
  try {
    if (typeof localStorage === 'undefined') return;
    let current: Record<string, boolean> = {};
    const raw = localStorage.getItem(STRUCTURED_CARD_HINT_DISMISSED_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        current = parsed as Record<string, boolean>;
      }
    }
    current[kind] = true;
    localStorage.setItem(STRUCTURED_CARD_HINT_DISMISSED_KEY, JSON.stringify(current));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(STRUCTURED_CARD_HINT_DISMISSED_EVENT, { detail: { kind } })
      );
    }
  } catch (nonFatalErr) {
    reportNonFatalError('types', nonFatalErr);
  }
}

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
  /**
   * Optional untrimmed-display raw CLI cell text preserved before empty-cell `'—'` normalization
   * (used by SQL Smart Tables to distinguish `NULL`, empty strings, and display placeholders).
   */
  rawCells?: string[];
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
  /** Optional table framing format for `sql_table` (`box` = MySQL/SQLite/ClickHouse, `psql` = PostgreSQL/DuckDB). */
  sqlTableFormat?: 'box' | 'psql';
  /** Optional summary gauge cards (used by `free -h` / `df -h` high-usage alerts). */
  metrics?: StructuredMetricSummary[];
  /** Number of warning/critical rows surfaced in header badge. */
  alertCount: number;
}
