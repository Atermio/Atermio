import { AiConfig } from '../types';
import { AiProviderProfile, getSavedProviderProfiles, saveAllProviderProfiles } from './aiProviders';
import { decryptSecret, encryptSecret } from './sessionStorage';
import { setLanguage, type LanguagePreference } from './i18n';
import { normalizeThemeId, setTheme, type ThemePreference } from './theme';
import {
  APPEARANCE_STORAGE_KEY,
  normalizeAppearanceSettings,
  setAppearance,
  type AppearanceSettings,
} from './appearance';
import {
  PROMPT_STYLE_STORAGE_KEY,
  normalizePromptStyle,
  setPromptStyle,
  type PromptStyle,
} from './promptStyle';
import { STRUCTURED_CARD_PREFS_EVENT, STRUCTURED_CARD_PREFS_KEY } from './structuredOutput';
import { TERMINAL_PREFS_UPDATED_EVENT } from './terminalProgressBar';
import { UI_TIMINGS } from './timings';
import { ignoreNonFatal, reportNonFatalError } from './errorHandling';

export type SshHostKeyPolicy = 'accept-new' | 'yes' | 'no';

export const SSH_HOST_KEY_POLICY_KEY = 'atermio_ssh_host_key_policy';
export const PREFERENCES_SYNCED_EVENT = 'atermio_preferences_synced';
export const AI_CONFIG_UPDATED_EVENT = 'atermio_ai_config_updated';

/**
 * Cross-platform portable behavior preferences safe to replicate across Windows/macOS/Linux.
 * Strictly excludes machine-local paths (`atermio_log_dir`, `atermio_custom_data_dir`),
 * device identifiers (`atermio_sync_device_id`), cloud sync credentials, local inbound MCP tokens,
 * and Vault-protected secrets (passwords, API keys, TOTP secrets, private keys).
 */
export interface PortablePreferences {
  version: number;
  themeId?: string;
  promptStyle?: PromptStyle;
  appearance?: AppearanceSettings;
  language?: string;
  sshHostKeyPolicy?: SshHostKeyPolicy;
  rightClickAction?: 'smart' | 'paste' | 'menu';
  closeToTray?: boolean;
  modernProgressBar?: boolean;
  telemetryEnabled?: boolean;
  approvalMode?: string;
  privacyMaskingEnabled?: boolean;
  autoLog?: boolean;
  autoLogAi?: boolean;
  aiToolsEnabled?: boolean;
  showAiProcess?: boolean;
  ghostListAuto?: boolean;
  ghostCommandPacks?: unknown;
  sftpAutoOpen?: boolean;
  sftpFollowCwd?: boolean;
  sftpColOrder?: unknown;
  sftpColWidths?: unknown;
  localColOrder?: unknown;
  localColWidths?: unknown;
  structuredCardPrefs?: Record<string, 'card' | 'raw'>;
  hostViewPrefs?: Record<string, string>;
  interactiveModePrefs?: Record<string, unknown>;
  dynamicInteractiveCommands?: string[];
  pinnedSnippetIds?: string[];
  pinnedBarCollapsed?: boolean;
  pinnedBarRows?: number;
  snippetCategories?: unknown;
  snippetTitleOverrides?: Record<string, string>;
  sidebarWidth?: number;
  copilotWidth?: number;
  sessionManagerView?: string;
  tabWidthMode?: string;
  telemetryPrimaryIps?: Record<string, string>;
  inboundMcpPolicy?: {
    enabled: boolean;
    port: number;
    require_auth: boolean;
    skip_approval: boolean;
    allow_gui_observe: boolean;
    allow_gui_control: boolean;
    gui_lease_minutes: number;
  };
  splitLayout?: {
    colRatio?: string;
    rowRatio?: string;
    topCol?: string;
    bottomCol?: string;
    leftRow?: string;
    rightRow?: string;
    gridAxis?: string;
  };
}

export function normalizeSshHostKeyPolicy(raw: unknown): SshHostKeyPolicy {
  if (raw === 'yes' || raw === 'no' || raw === 'accept-new') {
    return raw;
  }
  return 'accept-new';
}

export function getSshHostKeyPolicy(): SshHostKeyPolicy {
  try {
    if (typeof localStorage === 'undefined') return 'accept-new';
    return normalizeSshHostKeyPolicy(localStorage.getItem(SSH_HOST_KEY_POLICY_KEY));
  } catch {
    return 'accept-new';
  }
}

export function syncSshHostKeyPolicyToBackend(policy: SshHostKeyPolicy): void {
  if (typeof window === 'undefined') return;
  import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('set_ssh_host_key_policy', { policy }))
    .catch(ignoreNonFatal('preferencesSync'));
}

export function setSshHostKeyPolicy(policy: SshHostKeyPolicy): void {
  const normalized = normalizeSshHostKeyPolicy(policy);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SSH_HOST_KEY_POLICY_KEY, normalized);
    }
  } catch (nonFatalErr) {
    reportNonFatalError('preferencesSync', nonFatalErr);
  }
  syncSshHostKeyPolicyToBackend(normalized);
  schedulePreferencesMirrorSync();
}

function readRawString(key: string): string | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    const val = localStorage.getItem(key);
    return val !== null && val !== '' ? val : undefined;
  } catch {
    return undefined;
  }
}

function readBoolPref(key: string): boolean | undefined {
  const raw = readRawString(key);
  if (raw === undefined) return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return undefined;
}

function readNumberPref(key: string): number | undefined {
  const raw = readRawString(key);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readJsonPref<T>(key: string): T | undefined {
  const raw = readRawString(key);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Collects all safe, cross-platform portable behavior preferences from localStorage.
 */
export function collectPortablePreferences(): PortablePreferences {
  const rightClickRaw = readRawString('atermio_right_click_action');
  const rightClickAction =
    rightClickRaw === 'smart' || rightClickRaw === 'paste' || rightClickRaw === 'menu'
      ? rightClickRaw
      : undefined;

  const splitLayout: NonNullable<PortablePreferences['splitLayout']> = {};
  const colRatio = readRawString('atermio_split_col_ratio');
  const rowRatio = readRawString('atermio_split_row_ratio');
  const topCol = readRawString('atermio_split_top_col');
  const bottomCol = readRawString('atermio_split_bottom_col');
  const leftRow = readRawString('atermio_split_left_row');
  const rightRow = readRawString('atermio_split_right_row');
  const gridAxis = readRawString('atermio_split_grid_axis');
  if (colRatio !== undefined) splitLayout.colRatio = colRatio;
  if (rowRatio !== undefined) splitLayout.rowRatio = rowRatio;
  if (topCol !== undefined) splitLayout.topCol = topCol;
  if (bottomCol !== undefined) splitLayout.bottomCol = bottomCol;
  if (leftRow !== undefined) splitLayout.leftRow = leftRow;
  if (rightRow !== undefined) splitLayout.rightRow = rightRow;
  if (gridAxis !== undefined) splitLayout.gridAxis = gridAxis;

  const structuredCardPrefs = readJsonPref<Record<string, 'card' | 'raw'>>(STRUCTURED_CARD_PREFS_KEY);
  const hostViewPrefs = readJsonPref<Record<string, string>>('atermio_host_view_prefs');
  const interactiveModePrefs = readJsonPref<Record<string, unknown>>('atermio_interactive_mode_prefs');
  const dynamicInteractiveCommands = readJsonPref<string[]>('atermio_dynamic_interactive_commands');
  const pinnedSnippetIds = readJsonPref<string[]>('atermio_pinned_snippet_ids');
  const snippetTitleOverrides = readJsonPref<Record<string, string>>('atermio_snippet_title_overrides');
  const telemetryPrimaryIps = readJsonPref<Record<string, string>>('atermio_telemetry_primary_ips');
  const rawInboundMcp = readJsonPref<Record<string, unknown>>('atermio_inbound_mcp_config');
  const inboundMcpPolicy = isPlainObject(rawInboundMcp)
    ? {
        enabled: Boolean(rawInboundMcp.enabled),
        port:
          typeof rawInboundMcp.port === 'number' &&
          rawInboundMcp.port >= 1024 &&
          rawInboundMcp.port <= 65535
            ? Math.floor(rawInboundMcp.port)
            : 17380,
        require_auth:
          typeof rawInboundMcp.require_auth === 'boolean' ? rawInboundMcp.require_auth : true,
        skip_approval: Boolean(rawInboundMcp.skip_approval),
        allow_gui_observe: Boolean(rawInboundMcp.allow_gui_observe),
        allow_gui_control: Boolean(rawInboundMcp.allow_gui_control),
        gui_lease_minutes:
          typeof rawInboundMcp.gui_lease_minutes === 'number' &&
          rawInboundMcp.gui_lease_minutes >= 0 &&
          rawInboundMcp.gui_lease_minutes <= 60
            ? Math.floor(rawInboundMcp.gui_lease_minutes)
            : 5,
      }
    : undefined;

  const rawTheme = readRawString('atermio_theme');
  const prefs: PortablePreferences = {
    version: 1,
    themeId: rawTheme
      ? rawTheme.trim().toLowerCase() === 'system'
        ? 'system'
        : normalizeThemeId(rawTheme)
      : undefined,
    promptStyle: readRawString(PROMPT_STYLE_STORAGE_KEY)
      ? normalizePromptStyle(readRawString(PROMPT_STYLE_STORAGE_KEY))
      : undefined,
    appearance: readJsonPref<AppearanceSettings>(APPEARANCE_STORAGE_KEY)
      ? normalizeAppearanceSettings(readJsonPref<AppearanceSettings>(APPEARANCE_STORAGE_KEY))
      : undefined,
    language: readRawString('atermio_language'),
    sshHostKeyPolicy: getSshHostKeyPolicy(),
    rightClickAction,
    closeToTray: readBoolPref('atermio_close_to_tray'),
    modernProgressBar: readBoolPref('atermio_modern_progress_bar'),
    telemetryEnabled: readBoolPref('atermio_telemetry_enabled'),
    approvalMode: readRawString('atermio_approval_mode'),
    privacyMaskingEnabled: readBoolPref('atermio_privacy_masking_enabled'),
    autoLog: readBoolPref('atermio_auto_log'),
    autoLogAi: readBoolPref('atermio_auto_log_ai'),
    aiToolsEnabled: readBoolPref('atermio_ai_tools_enabled'),
    showAiProcess: readBoolPref('atermio_show_ai_process'),
    ghostListAuto: readBoolPref('atermio_ghost_list_auto'),
    ghostCommandPacks: readJsonPref('atermio_ghost_command_packs'),
    sftpAutoOpen: readBoolPref('atermio_sftp_auto_open'),
    sftpFollowCwd: readBoolPref('atermio_sftp_follow_cwd'),
    sftpColOrder: readJsonPref('atermio_sftp_col_order_v2'),
    sftpColWidths: readJsonPref('atermio_sftp_col_widths_v2'),
    localColOrder: readJsonPref('atermio_local_col_order_v2'),
    localColWidths: readJsonPref('atermio_local_col_widths_v2'),
    structuredCardPrefs: isPlainObject(structuredCardPrefs) ? structuredCardPrefs : undefined,
    hostViewPrefs: isPlainObject(hostViewPrefs) ? hostViewPrefs : undefined,
    interactiveModePrefs: isPlainObject(interactiveModePrefs) ? interactiveModePrefs : undefined,
    dynamicInteractiveCommands: Array.isArray(dynamicInteractiveCommands)
      ? dynamicInteractiveCommands
      : undefined,
    pinnedSnippetIds: Array.isArray(pinnedSnippetIds) ? pinnedSnippetIds : undefined,
    pinnedBarCollapsed: readBoolPref('atermio_pinned_bar_collapsed'),
    pinnedBarRows: readNumberPref('atermio_pinned_bar_rows'),
    snippetCategories: readJsonPref('atermio_snippet_categories'),
    snippetTitleOverrides: isPlainObject(snippetTitleOverrides) ? snippetTitleOverrides : undefined,
    sidebarWidth: readNumberPref('atermio_sidebar_width'),
    copilotWidth: readNumberPref('atermio_copilot_width'),
    sessionManagerView: readRawString('atermio_session_manager_view'),
    tabWidthMode: readRawString('atermio_tab_width_mode'),
    telemetryPrimaryIps: isPlainObject(telemetryPrimaryIps) ? telemetryPrimaryIps : undefined,
    inboundMcpPolicy,
    splitLayout: Object.keys(splitLayout).length > 0 ? splitLayout : undefined,
  };

  // Strip undefined properties for clean deterministic JSON & SHA-256 revisions
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(prefs)) {
    if (v !== undefined) {
      cleaned[k] = v;
    }
  }
  return cleaned as unknown as PortablePreferences;
}

/**
 * Merges two PortablePreferences snapshots (local takes precedence on scalars,
 * nested maps and string lists are unioned cleanly).
 */
export function mergePortablePreferences(
  local?: Partial<PortablePreferences>,
  remote?: Partial<PortablePreferences>
): PortablePreferences {
  const merged: PortablePreferences = {
    version: 1,
    ...(remote || {}),
    ...(local || {}),
  };
  if (typeof merged.themeId === 'string' && merged.themeId.trim()) {
    merged.themeId =
      merged.themeId.trim().toLowerCase() === 'system'
        ? 'system'
        : normalizeThemeId(merged.themeId);
  }

  if (isPlainObject(remote?.structuredCardPrefs) || isPlainObject(local?.structuredCardPrefs)) {
    merged.structuredCardPrefs = {
      ...(isPlainObject(remote?.structuredCardPrefs) ? remote?.structuredCardPrefs : {}),
      ...(isPlainObject(local?.structuredCardPrefs) ? local?.structuredCardPrefs : {}),
    };
  }
  if (isPlainObject(remote?.hostViewPrefs) || isPlainObject(local?.hostViewPrefs)) {
    merged.hostViewPrefs = {
      ...(isPlainObject(remote?.hostViewPrefs) ? remote?.hostViewPrefs : {}),
      ...(isPlainObject(local?.hostViewPrefs) ? local?.hostViewPrefs : {}),
    };
  }
  if (isPlainObject(remote?.interactiveModePrefs) || isPlainObject(local?.interactiveModePrefs)) {
    merged.interactiveModePrefs = {
      ...(isPlainObject(remote?.interactiveModePrefs) ? remote?.interactiveModePrefs : {}),
      ...(isPlainObject(local?.interactiveModePrefs) ? local?.interactiveModePrefs : {}),
    };
  }
  if (isPlainObject(remote?.snippetTitleOverrides) || isPlainObject(local?.snippetTitleOverrides)) {
    merged.snippetTitleOverrides = {
      ...(isPlainObject(remote?.snippetTitleOverrides) ? remote?.snippetTitleOverrides : {}),
      ...(isPlainObject(local?.snippetTitleOverrides) ? local?.snippetTitleOverrides : {}),
    };
  }
  if (Array.isArray(remote?.dynamicInteractiveCommands) || Array.isArray(local?.dynamicInteractiveCommands)) {
    merged.dynamicInteractiveCommands = Array.from(
      new Set([
        ...(Array.isArray(remote?.dynamicInteractiveCommands) ? remote.dynamicInteractiveCommands : []),
        ...(Array.isArray(local?.dynamicInteractiveCommands) ? local.dynamicInteractiveCommands : []),
      ])
    );
  }
  if (Array.isArray(remote?.pinnedSnippetIds) || Array.isArray(local?.pinnedSnippetIds)) {
    merged.pinnedSnippetIds = Array.from(
      new Set([
        ...(Array.isArray(local?.pinnedSnippetIds) ? local.pinnedSnippetIds : []),
        ...(Array.isArray(remote?.pinnedSnippetIds) ? remote.pinnedSnippetIds : []),
      ])
    );
  }
  if (isPlainObject(remote?.splitLayout) || isPlainObject(local?.splitLayout)) {
    merged.splitLayout = {
      ...(isPlainObject(remote?.splitLayout) ? remote?.splitLayout : {}),
      ...(isPlainObject(local?.splitLayout) ? local?.splitLayout : {}),
    };
  }
  if (isPlainObject(remote?.telemetryPrimaryIps) || isPlainObject(local?.telemetryPrimaryIps)) {
    merged.telemetryPrimaryIps = {
      ...(isPlainObject(remote?.telemetryPrimaryIps) ? remote?.telemetryPrimaryIps : {}),
      ...(isPlainObject(local?.telemetryPrimaryIps) ? local?.telemetryPrimaryIps : {}),
    };
  }
  if (isPlainObject(remote?.inboundMcpPolicy) || isPlainObject(local?.inboundMcpPolicy)) {
    merged.inboundMcpPolicy = {
      enabled: false,
      port: 17380,
      require_auth: true,
      skip_approval: false,
      allow_gui_observe: false,
      allow_gui_control: false,
      gui_lease_minutes: 5,
      ...(isPlainObject(remote?.inboundMcpPolicy) ? remote.inboundMcpPolicy : {}),
      ...(isPlainObject(local?.inboundMcpPolicy) ? local.inboundMcpPolicy : {}),
    };
  }

  return merged;
}

/**
 * Applies portable preferences into localStorage, live React/DOM state, and Rust backend.
 */
export function applyPortablePreferences(
  prefs: Partial<PortablePreferences> | undefined,
  mode: 'merge' | 'overwrite' = 'merge',
  options?: { skipMirrorWrite?: boolean }
): void {
  if (!prefs || typeof prefs !== 'object' || typeof localStorage === 'undefined') return;

  const safeSet = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch (nonFatalErr) {
      reportNonFatalError('preferencesSync', nonFatalErr);
    }
  };

  if (typeof prefs.themeId === 'string' && prefs.themeId.trim()) {
    const targetTheme: ThemePreference =
      prefs.themeId.trim().toLowerCase() === 'system'
        ? 'system'
        : normalizeThemeId(prefs.themeId);
    setTheme(targetTheme);
  }
  if (prefs.promptStyle === 'ribbon' || prefs.promptStyle === 'pills' || prefs.promptStyle === 'classic') {
    setPromptStyle(prefs.promptStyle);
  }
  if (isPlainObject(prefs.appearance)) {
    setAppearance(normalizeAppearanceSettings(prefs.appearance));
  }
  if (prefs.language === 'zh-CN' || prefs.language === 'en-US' || prefs.language === 'system') {
    setLanguage(prefs.language as LanguagePreference);
  }
  if (prefs.sshHostKeyPolicy !== undefined) {
    const normalized = normalizeSshHostKeyPolicy(prefs.sshHostKeyPolicy);
    safeSet(SSH_HOST_KEY_POLICY_KEY, normalized);
    syncSshHostKeyPolicyToBackend(normalized);
  }
  if (
    prefs.rightClickAction === 'smart' ||
    prefs.rightClickAction === 'paste' ||
    prefs.rightClickAction === 'menu'
  ) {
    safeSet('atermio_right_click_action', prefs.rightClickAction);
  }
  if (typeof prefs.closeToTray === 'boolean') {
    safeSet('atermio_close_to_tray', prefs.closeToTray ? 'true' : 'false');
    if (typeof window !== 'undefined') {
      import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('set_close_to_tray', { enabled: prefs.closeToTray }))
        .catch((err) => {
          console.debug('[PreferencesSync] Skipping close-to-tray backend sync:', err);
        });
    }
  }
  if (typeof prefs.modernProgressBar === 'boolean') {
    safeSet('atermio_modern_progress_bar', prefs.modernProgressBar ? 'true' : 'false');
  }
  if (typeof prefs.telemetryEnabled === 'boolean') {
    safeSet('atermio_telemetry_enabled', prefs.telemetryEnabled ? 'true' : 'false');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('atermio-telemetry-prefs-updated', {
          detail: { enabled: prefs.telemetryEnabled },
        })
      );
    }
  }
  if (typeof prefs.approvalMode === 'string' && prefs.approvalMode.trim()) {
    safeSet('atermio_approval_mode', prefs.approvalMode);
  }
  if (typeof prefs.privacyMaskingEnabled === 'boolean') {
    safeSet('atermio_privacy_masking_enabled', prefs.privacyMaskingEnabled ? 'true' : 'false');
  }
  if (typeof prefs.autoLog === 'boolean') {
    safeSet('atermio_auto_log', prefs.autoLog ? 'true' : 'false');
  }
  if (typeof prefs.autoLogAi === 'boolean') {
    safeSet('atermio_auto_log_ai', prefs.autoLogAi ? 'true' : 'false');
  }
  if (typeof prefs.aiToolsEnabled === 'boolean') {
    safeSet('atermio_ai_tools_enabled', prefs.aiToolsEnabled ? 'true' : 'false');
  }
  if (typeof prefs.showAiProcess === 'boolean') {
    safeSet('atermio_show_ai_process', prefs.showAiProcess ? 'true' : 'false');
  }
  if (typeof prefs.ghostListAuto === 'boolean') {
    safeSet('atermio_ghost_list_auto', prefs.ghostListAuto ? 'true' : 'false');
  }
  if (prefs.ghostCommandPacks !== undefined) {
    safeSet('atermio_ghost_command_packs', JSON.stringify(prefs.ghostCommandPacks));
  }
  if (typeof prefs.sftpAutoOpen === 'boolean') {
    safeSet('atermio_sftp_auto_open', prefs.sftpAutoOpen ? 'true' : 'false');
  }
  if (typeof prefs.sftpFollowCwd === 'boolean') {
    safeSet('atermio_sftp_follow_cwd', prefs.sftpFollowCwd ? 'true' : 'false');
  }
  if (prefs.sftpColOrder !== undefined) {
    safeSet('atermio_sftp_col_order_v2', JSON.stringify(prefs.sftpColOrder));
  }
  if (prefs.sftpColWidths !== undefined) {
    safeSet('atermio_sftp_col_widths_v2', JSON.stringify(prefs.sftpColWidths));
  }
  if (prefs.localColOrder !== undefined) {
    safeSet('atermio_local_col_order_v2', JSON.stringify(prefs.localColOrder));
  }
  if (prefs.localColWidths !== undefined) {
    safeSet('atermio_local_col_widths_v2', JSON.stringify(prefs.localColWidths));
  }

  // Map-like preferences: deep-merge in merge mode, replace in overwrite mode
  if (isPlainObject(prefs.structuredCardPrefs)) {
    const cur =
      mode === 'merge'
        ? readJsonPref<Record<string, 'card' | 'raw'>>(STRUCTURED_CARD_PREFS_KEY) || {}
        : {};
    safeSet(STRUCTURED_CARD_PREFS_KEY, JSON.stringify({ ...cur, ...prefs.structuredCardPrefs }));
  }
  if (isPlainObject(prefs.hostViewPrefs)) {
    const cur =
      mode === 'merge' ? readJsonPref<Record<string, string>>('atermio_host_view_prefs') || {} : {};
    safeSet('atermio_host_view_prefs', JSON.stringify({ ...cur, ...prefs.hostViewPrefs }));
  }
  if (isPlainObject(prefs.interactiveModePrefs)) {
    const cur =
      mode === 'merge'
        ? readJsonPref<Record<string, unknown>>('atermio_interactive_mode_prefs') || {}
        : {};
    safeSet(
      'atermio_interactive_mode_prefs',
      JSON.stringify({ ...cur, ...prefs.interactiveModePrefs })
    );
  }
  if (Array.isArray(prefs.dynamicInteractiveCommands)) {
    const cur =
      mode === 'merge'
        ? readJsonPref<string[]>('atermio_dynamic_interactive_commands') || []
        : [];
    const next =
      mode === 'merge'
        ? Array.from(new Set([...cur, ...prefs.dynamicInteractiveCommands]))
        : prefs.dynamicInteractiveCommands;
    safeSet('atermio_dynamic_interactive_commands', JSON.stringify(next));
  }
  if (Array.isArray(prefs.pinnedSnippetIds)) {
    const cur =
      mode === 'merge' ? readJsonPref<string[]>('atermio_pinned_snippet_ids') || [] : [];
    const next =
      mode === 'merge'
        ? Array.from(new Set([...cur, ...prefs.pinnedSnippetIds]))
        : prefs.pinnedSnippetIds;
    safeSet('atermio_pinned_snippet_ids', JSON.stringify(next));
  }
  if (typeof prefs.pinnedBarCollapsed === 'boolean') {
    safeSet('atermio_pinned_bar_collapsed', prefs.pinnedBarCollapsed ? 'true' : 'false');
  }
  if (typeof prefs.pinnedBarRows === 'number' && Number.isFinite(prefs.pinnedBarRows)) {
    const clampedRows = Math.min(6, Math.max(1, Math.round(prefs.pinnedBarRows)));
    safeSet('atermio_pinned_bar_rows', String(clampedRows));
  }
  if (prefs.snippetCategories !== undefined) {
    safeSet('atermio_snippet_categories', JSON.stringify(prefs.snippetCategories));
  }
  if (isPlainObject(prefs.snippetTitleOverrides)) {
    const cur =
      mode === 'merge'
        ? readJsonPref<Record<string, string>>('atermio_snippet_title_overrides') || {}
        : {};
    safeSet(
      'atermio_snippet_title_overrides',
      JSON.stringify({ ...cur, ...prefs.snippetTitleOverrides })
    );
  }
  if (typeof prefs.sidebarWidth === 'number' && Number.isFinite(prefs.sidebarWidth)) {
    safeSet('atermio_sidebar_width', String(prefs.sidebarWidth));
  }
  if (typeof prefs.copilotWidth === 'number' && Number.isFinite(prefs.copilotWidth)) {
    safeSet('atermio_copilot_width', String(prefs.copilotWidth));
  }
  if (typeof prefs.sessionManagerView === 'string' && prefs.sessionManagerView.trim()) {
    safeSet('atermio_session_manager_view', prefs.sessionManagerView);
  }
  if (typeof prefs.tabWidthMode === 'string' && prefs.tabWidthMode.trim()) {
    safeSet('atermio_tab_width_mode', prefs.tabWidthMode);
  }
  if (isPlainObject(prefs.telemetryPrimaryIps)) {
    const cur =
      mode === 'merge'
        ? readJsonPref<Record<string, string>>('atermio_telemetry_primary_ips') || {}
        : {};
    safeSet('atermio_telemetry_primary_ips', JSON.stringify({ ...cur, ...prefs.telemetryPrimaryIps }));
  }
  if (isPlainObject(prefs.inboundMcpPolicy)) {
    // Preserve this device's existing encrypted bearer_token while syncing portable MCP policy switches
    const existing = readJsonPref<Record<string, unknown>>('atermio_inbound_mcp_config') || {};
    const mergedMcp = {
      ...existing,
      enabled: Boolean(prefs.inboundMcpPolicy.enabled),
      port:
        typeof prefs.inboundMcpPolicy.port === 'number' &&
        prefs.inboundMcpPolicy.port >= 1024 &&
        prefs.inboundMcpPolicy.port <= 65535
          ? Math.floor(prefs.inboundMcpPolicy.port)
          : typeof existing.port === 'number'
          ? existing.port
          : 17380,
      require_auth:
        typeof prefs.inboundMcpPolicy.require_auth === 'boolean'
          ? prefs.inboundMcpPolicy.require_auth
          : true,
      skip_approval: Boolean(prefs.inboundMcpPolicy.skip_approval),
      allow_gui_observe: Boolean(prefs.inboundMcpPolicy.allow_gui_observe),
      allow_gui_control: Boolean(prefs.inboundMcpPolicy.allow_gui_control),
      gui_lease_minutes:
        typeof prefs.inboundMcpPolicy.gui_lease_minutes === 'number'
          ? Math.max(0, Math.min(60, Math.floor(prefs.inboundMcpPolicy.gui_lease_minutes)))
          : 5,
    };
    safeSet('atermio_inbound_mcp_config', JSON.stringify(mergedMcp));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('atermio_inbound_mcp_updated'));
    }
  }
  if (isPlainObject(prefs.splitLayout)) {
    const sl = prefs.splitLayout;
    if (typeof sl.colRatio === 'string') safeSet('atermio_split_col_ratio', sl.colRatio);
    if (typeof sl.rowRatio === 'string') safeSet('atermio_split_row_ratio', sl.rowRatio);
    if (typeof sl.topCol === 'string') safeSet('atermio_split_top_col', sl.topCol);
    if (typeof sl.bottomCol === 'string') safeSet('atermio_split_bottom_col', sl.bottomCol);
    if (typeof sl.leftRow === 'string') safeSet('atermio_split_left_row', sl.leftRow);
    if (typeof sl.rightRow === 'string') safeSet('atermio_split_right_row', sl.rightRow);
    if (typeof sl.gridAxis === 'string') safeSet('atermio_split_grid_axis', sl.gridAxis);
  }

  // Notify live UI components so changes take effect immediately without restarting
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(STRUCTURED_CARD_PREFS_EVENT));
    window.dispatchEvent(new CustomEvent(TERMINAL_PREFS_UPDATED_EVENT));
    window.dispatchEvent(new CustomEvent('atermio_approval_mode_changed'));
    window.dispatchEvent(new CustomEvent('atermio_pinned_snippets_updated'));
    window.dispatchEvent(new CustomEvent('atermio_ghost_sources_updated'));
    window.dispatchEvent(new CustomEvent('atermio_ghost_list_auto_changed'));
    window.dispatchEvent(new CustomEvent(PREFERENCES_SYNCED_EVENT));
  }

  if (!options?.skipMirrorWrite) {
    schedulePreferencesMirrorSync();
  }
}

/**
 * Collects AI configuration & provider profiles for backup/cloud sync.
 * Strictly strips all API keys when `includeSecrets` is false (plaintext export).
 */
export function collectPortableAiConfig(includeSecrets: boolean): {
  aiConfig?: AiConfig;
  aiProviderProfiles?: Record<string, AiProviderProfile>;
} {
  let aiConfig: AiConfig | undefined;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('atermio_ai_config') : null;
    if (raw) {
      const parsed = JSON.parse(raw) as AiConfig;
      if (parsed && typeof parsed === 'object') {
        const decryptedKey = typeof parsed.apiKey === 'string' ? decryptSecret(parsed.apiKey) : '';
        aiConfig = {
          ...parsed,
          apiKey: includeSecrets ? decryptedKey : '',
        };
      }
    }
  } catch {
    aiConfig = undefined;
  }

  let aiProviderProfiles: Record<string, AiProviderProfile> | undefined;
  try {
    const saved = getSavedProviderProfiles();
    const entries = Object.entries(saved);
    if (entries.length > 0) {
      const out: Record<string, AiProviderProfile> = {};
      for (const [id, profile] of entries) {
        out[id] = {
          ...profile,
          apiKey: includeSecrets ? profile.apiKey || '' : '',
        };
      }
      aiProviderProfiles = out;
    }
  } catch {
    aiProviderProfiles = undefined;
  }

  return { aiConfig, aiProviderProfiles };
}

/**
 * Restores AI configuration & provider profiles, re-encrypting API keys via the local Vault.
 * Never overwrites a valid existing local API key with a blank stripped string in merge mode.
 */
export function applyPortableAiConfig(
  aiConfig: AiConfig | undefined,
  aiProviderProfiles: Record<string, AiProviderProfile> | undefined,
  mode: 'merge' | 'overwrite' = 'merge'
): void {
  if (typeof localStorage === 'undefined') return;
  let updated = false;

  if (aiConfig && typeof aiConfig === 'object') {
    try {
      let existingDecryptedKey = '';
      const existingRaw = localStorage.getItem('atermio_ai_config');
      if (existingRaw) {
        const existingParsed = JSON.parse(existingRaw);
        if (typeof existingParsed?.apiKey === 'string') {
          existingDecryptedKey = decryptSecret(existingParsed.apiKey);
        }
      }
      const nextPlainKey =
        aiConfig.apiKey && aiConfig.apiKey.trim()
          ? aiConfig.apiKey
          : mode === 'merge'
            ? existingDecryptedKey
            : '';
      const storedKey = nextPlainKey ? encryptSecret(nextPlainKey) : '';
      localStorage.setItem(
        'atermio_ai_config',
        JSON.stringify({
          ...aiConfig,
          apiKey: storedKey,
        })
      );
      updated = true;
    } catch (nonFatalErr) {
      reportNonFatalError('preferencesSync', nonFatalErr);
    }
  }

  if (aiProviderProfiles && typeof aiProviderProfiles === 'object' && !Array.isArray(aiProviderProfiles)) {
    try {
      const current = getSavedProviderProfiles();
      const nextMap: Record<string, AiProviderProfile> = mode === 'overwrite' ? {} : { ...current };
      for (const [id, incoming] of Object.entries(aiProviderProfiles)) {
        if (!incoming || typeof incoming !== 'object') continue;
        const prev = current[id];
        const mergedKey =
          incoming.apiKey && incoming.apiKey.trim()
            ? incoming.apiKey
            : mode === 'merge'
              ? prev?.apiKey || ''
              : '';
        nextMap[id] = {
          ...(mode === 'merge' ? prev : undefined),
          ...incoming,
          providerId: incoming.providerId || id,
          apiKey: mergedKey,
        };
      }
      saveAllProviderProfiles(nextMap);
      updated = true;
    } catch (nonFatalErr) {
      reportNonFatalError('preferencesSync', nonFatalErr);
    }
  }

  if (updated && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AI_CONFIG_UPDATED_EVENT));
  }
}

let mirrorDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Immediately mirrors non-sensitive portable preferences to `<app_data_dir>/preferences.json`.
 */
export async function syncPreferencesToDiskMirrorNow(): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  try {
    const prefs = collectPortablePreferences();
    const json = JSON.stringify(prefs, null, 2);
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('save_portable_preferences_file', { json });
  } catch {
    return null;
  }
}

/**
 * Returns the canonical disk path of `<app_data_dir>/preferences.json`.
 */
export async function getPortablePreferencesFilePath(): Promise<string> {
  if (typeof window === 'undefined') return '';
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('get_portable_preferences_path');
  } catch {
    return '';
  }
}

/**
 * Explicitly reloads `<app_data_dir>/preferences.json` from disk and applies it live
 * (for users who manually edited or copied `preferences.json` via dotfiles/Git/team baselines).
 */
export async function reloadPreferencesFromDiskMirror(): Promise<'applied' | 'not_found' | 'invalid'> {
  if (typeof window === 'undefined') return 'not_found';
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const raw = await invoke<string | null>('load_portable_preferences_file');
    if (!raw || !raw.trim()) return 'not_found';
    const parsed = JSON.parse(raw) as Partial<PortablePreferences>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'invalid';
    applyPortablePreferences(parsed, 'overwrite', { skipMirrorWrite: true });
    return 'applied';
  } catch {
    return 'invalid';
  }
}

/**
 * Debounced mirror write so rapid UI preference adjustments coalesce into one atomic disk write.
 */
export function schedulePreferencesMirrorSync(
  delayMs: number = UI_TIMINGS.PREFS_MIRROR_DEBOUNCE_MS
): void {
  if (typeof window === 'undefined') return;
  if (mirrorDebounceTimer) {
    clearTimeout(mirrorDebounceTimer);
  }
  mirrorDebounceTimer = setTimeout(() => {
    mirrorDebounceTimer = null;
    void syncPreferencesToDiskMirrorNow();
  }, delayMs);
}

/**
 * On startup:
 * - If localStorage has no core portable preferences yet (fresh machine where user copied
 *   `preferences.json` into `app_data_dir`), hydrates preferences from `<app_data_dir>/preferences.json`.
 * - Otherwise syncs current localStorage preferences out to `preferences.json` so the disk file stays current.
 */
export async function initPreferencesDiskMirror(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return false;
  try {
    const hasCoreLocalPrefs = Boolean(
      localStorage.getItem('atermio_theme') ||
        localStorage.getItem('atermio_language') ||
        localStorage.getItem(STRUCTURED_CARD_PREFS_KEY) ||
        localStorage.getItem('atermio_right_click_action') ||
        localStorage.getItem(SSH_HOST_KEY_POLICY_KEY)
    );

    if (!hasCoreLocalPrefs) {
      const { invoke } = await import('@tauri-apps/api/core');
      const raw = await invoke<string | null>('load_portable_preferences_file');
      if (raw && raw.trim()) {
        const parsed = JSON.parse(raw) as Partial<PortablePreferences>;
        if (parsed && typeof parsed === 'object') {
          applyPortablePreferences(parsed, 'overwrite', { skipMirrorWrite: true });
          return true;
        }
      }
    }

    // Ensure backend SSH policy is synced and disk mirror exists / stays up to date
    syncSshHostKeyPolicyToBackend(getSshHostKeyPolicy());
    await syncPreferencesToDiskMirrorNow();
    return false;
  } catch {
    syncSshHostKeyPolicyToBackend(getSshHostKeyPolicy());
    return false;
  }
}
