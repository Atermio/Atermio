import { ApprovalMode, KbConfig, McpServerConfig, RiskLevel } from '../types';

const STORAGE_KEY_KB_CONFIG = 'aiterminal_kb_config';
const STORAGE_KEY_MCP_SERVERS = 'aiterminal_mcp_servers';
const STORAGE_KEY_APPROVAL_MODE = 'aiterminal_approval_mode';
const STORAGE_KEY_AUTO_APPROVE = 'aiterminal_auto_approve';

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
      new CustomEvent('aiterminal_approval_mode_changed', { detail: { mode } })
    );
  } catch {
    // Ignore storage quota errors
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
  } catch {
    // Fallback to default knowledge base configuration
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
    window.dispatchEvent(new CustomEvent('aiterminal_kb_updated'));
  } catch {
    // Ignore storage quota errors
  }
}

export function getSavedMcpServers(): McpServerConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_MCP_SERVERS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((srv: any) => ({
          id: String(srv.id || `mcp-${Date.now()}`),
          name: String(srv.name || 'MCP Server'),
          transport: srv.transport === 'http' ? 'http' : 'stdio',
          command: typeof srv.command === 'string' ? srv.command : '',
          args: Array.isArray(srv.args) ? srv.args.map(String) : [],
          env: srv.env && typeof srv.env === 'object' ? srv.env : {},
          url: typeof srv.url === 'string' ? srv.url : '',
          headers: srv.headers && typeof srv.headers === 'object' ? srv.headers : {},
          enabled: Boolean(srv.enabled),
        }));
      }
    }
  } catch {
    // Fallback to empty MCP server list
  }
  return [];
}

export function saveMcpServers(servers: McpServerConfig[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_MCP_SERVERS, JSON.stringify(servers));
    window.dispatchEvent(new CustomEvent('aiterminal_mcp_updated'));
  } catch {
    // Ignore storage quota errors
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
