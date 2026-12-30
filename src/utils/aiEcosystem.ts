import { ApprovalMode, InboundMcpConfig, KbConfig, McpServerConfig, RiskLevel } from '../types';
import { encryptSecret, decryptSecret } from './sessionStorage';
import { ENC_V2_PREFIX, getCachedDecryptedSecret, isVaultHydrated } from './vault';
import { reportNonFatalError } from './errorHandling';

const STORAGE_KEY_KB_CONFIG = 'atermio_kb_config';
const STORAGE_KEY_MCP_SERVERS = 'atermio_mcp_servers';
const STORAGE_KEY_INBOUND_MCP = 'atermio_inbound_mcp_config';
const STORAGE_KEY_APPROVAL_MODE = 'atermio_approval_mode';
const STORAGE_KEY_AUTO_APPROVE = 'atermio_auto_approve';

export function getApprovalMode(): ApprovalMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY_APPROVAL_MODE);
    if (saved === 'manual' || saved === 'safe' || saved === 'full') {
      return saved;
    }
    return localStorage.getItem(STORAGE_KEY_AUTO_APPROVE) === 'true' ? 'full' : 'manual';
  } catch {
    return 'manual';
  }
}

export function setGlobalApprovalMode(mode: ApprovalMode): void {
  try {
    localStorage.setItem(STORAGE_KEY_APPROVAL_MODE, mode);
    localStorage.setItem(STORAGE_KEY_AUTO_APPROVE, mode === 'full' ? 'true' : 'false');
    window.dispatchEvent(
      new CustomEvent('atermio_approval_mode_changed', { detail: { mode } })
    );
  } catch (nonFatalErr) {
    reportNonFatalError('aiEcosystem', nonFatalErr);
  }
}

export function isAutoApprovedUnderRule(mode: ApprovalMode, risk: RiskLevel): boolean {
  if (risk === 'critical') return false;
  if (mode === 'full') return true;
  if (mode === 'safe' && risk === 'safe') return true;
  return false;
}

/**
 * Strips pure comment lines (`# ...`) and blank lines when dispatching multi-line shell snippets
 * so comments do not interfere with command execution or risk checks while preserving runnable lines.
 */
export function extractRunnableCommandText(rawBlock: string): string {
  const lines = rawBlock
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  return lines.length > 0 ? lines.join('\n') : rawBlock.trim();
}

export const DEFAULT_KB_CONFIG: KbConfig = {
  enabled: true,
  sources: [],
};

export function getKbConfig(): KbConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_KB_CONFIG);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
          sources: Array.isArray(parsed.sources)
            ? parsed.sources.filter((s: unknown) => typeof s === 'string' && s.trim().length > 0)
            : [],
        };
      }
    }
  } catch (nonFatalErr) {
    reportNonFatalError('aiEcosystem', nonFatalErr);
  }
  return { ...DEFAULT_KB_CONFIG };
}

export function saveKbConfig(config: KbConfig): void {
  try {
    const normalized: KbConfig = {
      enabled: Boolean(config.enabled),
      sources: Array.from(
        new Set((config.sources || []).map((s) => s.trim()).filter(Boolean))
      ),
    };
    localStorage.setItem(STORAGE_KEY_KB_CONFIG, JSON.stringify(normalized));
    window.dispatchEvent(new CustomEvent('atermio_kb_updated'));
  } catch (nonFatalErr) {
    reportNonFatalError('aiEcosystem', nonFatalErr);
  }
}

export function getSavedMcpServers(): McpServerConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_MCP_SERVERS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((rawSrv: unknown) => {
          const srv = (rawSrv && typeof rawSrv === 'object' ? rawSrv : {}) as Record<string, unknown>;
          return {
            id: String(srv.id || `mcp-${Date.now()}`),
            name: String(srv.name || 'MCP Server'),
            transport: srv.transport === 'http' ? 'http' : 'stdio',
            command: typeof srv.command === 'string' ? srv.command : '',
            args: Array.isArray(srv.args) ? srv.args.map(String) : [],
            env: srv.env && typeof srv.env === 'object' ? (srv.env as Record<string, string>) : {},
            url: typeof srv.url === 'string' ? srv.url : '',
            headers: srv.headers && typeof srv.headers === 'object' ? (srv.headers as Record<string, string>) : {},
            enabled: Boolean(srv.enabled),
          };
        });
      }
    }
  } catch (nonFatalErr) {
    reportNonFatalError('aiEcosystem', nonFatalErr);
  }
  return [];
}

export function saveMcpServers(servers: McpServerConfig[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_MCP_SERVERS, JSON.stringify(servers));
    window.dispatchEvent(new CustomEvent('atermio_mcp_updated'));
  } catch (nonFatalErr) {
    reportNonFatalError('aiEcosystem', nonFatalErr);
  }
}

export function parseKeyValueLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    const colonIdx = trimmed.indexOf(':');
    const sep =
      eqIdx !== -1 && (colonIdx === -1 || eqIdx < colonIdx)
        ? eqIdx
        : colonIdx;
    if (sep > 0) {
      const k = trimmed.slice(0, sep).trim();
      const v = trimmed.slice(sep + 1).trim();
      if (k) out[k] = v;
    }
  }
  return out;
}

export function serializeKeyValueLines(map: Record<string, string>): string {
  return Object.entries(map || {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

export function generateInboundMcpToken(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return 'ait_mcp_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function getInboundMcpConfig(): InboundMcpConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_INBOUND_MCP);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const rawToken =
          typeof parsed.bearer_token === 'string' ? parsed.bearer_token.trim() : '';
        let token = '';
        if (rawToken) {
          if (rawToken.startsWith(ENC_V2_PREFIX) && getCachedDecryptedSecret(rawToken) === undefined) {
            // Vault has not hydrated yet: preserve the encrypted token on disk instead of
            // overwriting it with a newly generated random token.
            token = '';
          } else {
            token = decryptSecret(rawToken).trim();
          }
        } else {
          token = generateInboundMcpToken();
        }
        return {
          enabled: Boolean(parsed.enabled),
          port:
            typeof parsed.port === 'number' && parsed.port >= 1024 && parsed.port <= 65535
              ? Math.floor(parsed.port)
              : 17380,
          bearer_token: token,
          require_auth: typeof parsed.require_auth === 'boolean' ? parsed.require_auth : true,
          skip_approval: typeof parsed.skip_approval === 'boolean' ? parsed.skip_approval : false,
          allow_gui_observe:
            typeof parsed.allow_gui_observe === 'boolean' ? parsed.allow_gui_observe : false,
          allow_gui_control:
            typeof parsed.allow_gui_control === 'boolean' ? parsed.allow_gui_control : false,
          gui_lease_minutes:
            typeof parsed.gui_lease_minutes === 'number' &&
            parsed.gui_lease_minutes >= -1 &&
            parsed.gui_lease_minutes <= 60
              ? Math.floor(parsed.gui_lease_minutes)
              : 5,
        };
      }
    }
  } catch (nonFatalErr) {
    reportNonFatalError('aiEcosystem', nonFatalErr);
  }
  const initial: InboundMcpConfig = {
    enabled: false,
    port: 17380,
    bearer_token: generateInboundMcpToken(),
    require_auth: true,
    skip_approval: false,
    allow_gui_observe: false,
    allow_gui_control: false,
    gui_lease_minutes: 5,
  };
  saveInboundMcpConfig(initial);
  return initial;
}

export function saveInboundMcpConfig(config: InboundMcpConfig): void {
  try {
    let storedToken = config.bearer_token ? encryptSecret(config.bearer_token) : '';
    if (!config.bearer_token && !isVaultHydrated()) {
      try {
        const existingRaw = localStorage.getItem(STORAGE_KEY_INBOUND_MCP);
        if (existingRaw) {
          const existingParsed = JSON.parse(existingRaw);
          if (
            typeof existingParsed?.bearer_token === 'string' &&
            existingParsed.bearer_token.startsWith(ENC_V2_PREFIX)
          ) {
            storedToken = existingParsed.bearer_token;
          }
        }
      } catch (nonFatalErr) {
        reportNonFatalError('aiEcosystem', nonFatalErr);
      }
    }
    localStorage.setItem(
      STORAGE_KEY_INBOUND_MCP,
      JSON.stringify({ ...config, bearer_token: storedToken })
    );
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('atermio_inbound_mcp_updated', { detail: config }));
      import('./preferencesSync')
        .then(({ schedulePreferencesMirrorSync }) => schedulePreferencesMirrorSync())
        .catch(() => {});
    }
  } catch (nonFatalErr) {
    reportNonFatalError('aiEcosystem', nonFatalErr);
  }
}
