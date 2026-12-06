import { stripTerminalEscapes } from './terminalColorizer';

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
  } catch {
    // Ignore storage quota or private mode restrictions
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

/**
 * Parses human-readable byte sizes such as `16Gi`, `512M`, `1.4T`, `8064.0`, `256KiB` into numeric bytes
 * for accurate utilization bar percentages.
 */
export function parseHumanSizeToBytes(raw: string): number | null {
  const cleaned = raw.trim().replace(/,/g, '');
  const m = cleaned.match(/^(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b?)?$/i);
  if (!m) return null;
  const val = parseFloat(m[1]);
  if (Number.isNaN(val)) return null;
  const unit = (m[2] || '').toLowerCase();
  if (!unit || unit === 'b') return val;
  if (unit.startsWith('k')) return val * 1024;
  if (unit.startsWith('m')) return val * 1024 ** 2;
  if (unit.startsWith('g')) return val * 1024 ** 3;
  if (unit.startsWith('t')) return val * 1024 ** 4;
  if (unit.startsWith('p')) return val * 1024 ** 5;
  return val;
}

const HUMAN_SIZE_WITH_UNIT_RE = /^(\d+(?:\.\d+)?)\s*([kmgtpe]i?b?|b)$/i;

/**
 * Extracts a numeric byte size when a cell holds a human-readable size (e.g. `1.1GB`, `419MB`,
 * `21.8kB`, `16Gi`) or a compound `used / limit` pair (e.g. `412MiB / 2GiB`).
 */
function extractComparableBytes(raw: string): number | null {
  const first = raw.trim().split(/\s*\/\s*/)[0]?.trim() || '';
  if (!HUMAN_SIZE_WITH_UNIT_RE.test(first)) return null;
  return parseHumanSizeToBytes(first);
}

/**
 * Type-aware comparator for structured table columns:
 * - VLAN member port columns sort by distinct port count
 * - Human-readable byte sizes (`21.8kB` < `419MB` < `1.1GB`, `412MiB / 2GiB`) sort by exact bytes
 * - Pure numeric / percentage cells (`5.1%`, `1024`) sort numerically
 * - Everything else uses natural locale sorting (`GE1/0/2` < `GE1/0/10`, IPv4 octets, text)
 */
export function compareStructuredCells(
  av: string,
  bv: string,
  header: string | undefined,
  kind: StructuredCardKind
): number {
  if (kind === 'switch_vlan' && isVlanPortsHeader(header)) {
    return countVlanPorts(av) - countVlanPorts(bv);
  }
  const aBytes = extractComparableBytes(av);
  const bBytes = extractComparableBytes(bv);
  if (aBytes !== null && bBytes !== null) {
    return aBytes - bBytes;
  }
  const COMMA_OR_PLAIN_NUM_RE = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/;
  const aTrim = av.trim();
  const bTrim = bv.trim();
  if (COMMA_OR_PLAIN_NUM_RE.test(aTrim) && COMMA_OR_PLAIN_NUM_RE.test(bTrim)) {
    return (
      parseFloat(aTrim.replace(/%$/, '').replace(/,/g, '')) -
      parseFloat(bTrim.replace(/%$/, '').replace(/,/g, ''))
    );
  }
  return av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Formats structured table headers and rows into RFC-4180 compliant CSV suitable for pasting
 * directly into Excel, Numbers, or Sheets.
 */
export function formatStructuredAsCsv(headers: string[], rows: StructuredRow[]): string {
  const escapeCell = (raw: string): string => {
    const val = raw === '—' ? '' : raw;
    if (/[",\r\n]/.test(val)) {
      return `"${val.replace(/"/g, '""')}"`;
    }
    return val;
  };
  const lines = [headers.map(escapeCell).join(',')];
  for (const row of rows) {
    lines.push(row.cells.map(escapeCell).join(','));
  }
  return lines.join('\n');
}

function usagePercentToTone(pct: number): CellTone {
  if (pct >= 90) return 'error';
  if (pct >= 75) return 'warn';
  return 'ok';
}

function parseDfOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex((l) => /^Filesystem\s+/i.test(l.trim()) && /Mounted on/i.test(l));
  if (headerIdx < 0) return null;

  const headerLine = lines[headerIdx].trim();
  const hasType = /\bType\b/i.test(headerLine);
  const headers = hasType
    ? ['Filesystem', 'Type', 'Size', 'Used', 'Avail', 'Use%', 'Mounted on']
    : ['Filesystem', 'Size', 'Used', 'Avail', 'Use%', 'Mounted on'];
  const minCols = headers.length;
  const pctCol = hasType ? 5 : 4;

  const rows: StructuredRow[] = [];
  let alertCount = 0;

  // Handle wrapped filesystem lines (long LVM/NFS paths split across 2 lines)
  for (let i = headerIdx + 1; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line) continue;
    let parts = line.split(/\s+/);
    if (parts.length === 1 && i + 1 < lines.length) {
      const nextTrim = lines[i + 1].trim();
      if (nextTrim && nextTrim.split(/\s+/).length >= minCols - 1) {
        line = `${line} ${nextTrim}`;
        parts = line.split(/\s+/);
        i++;
      }
    }
    if (parts.length < minCols) continue;
    // Preserve spaces in mount point by joining remaining tokens
    const fixed = parts.slice(0, minCols - 1);
    fixed.push(parts.slice(minCols - 1).join(' '));

    const pctMatch = fixed[pctCol].match(/^(\d+(?:\.\d+)?)%$/);
    const pct = pctMatch ? Math.min(100, Math.max(0, parseFloat(pctMatch[1]))) : undefined;
    const tone: CellTone = pct !== undefined ? usagePercentToTone(pct) : 'default';
    if (tone === 'error' || tone === 'warn') alertCount++;

    rows.push({
      cells: fixed,
      usagePercent: pct,
      tone,
    });
  }

  if (rows.length === 0) return null;
  return {
    kind: 'df',
    headers,
    rows,
    alertCount,
  };
}

function parseFreeOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /\btotal\b/i.test(l) && /\bused\b/i.test(l) && /\bfree\b/i.test(l)
  );
  if (headerIdx < 0) return null;

  const headerTokens = lines[headerIdx].trim().split(/\s+/);
  const headers = ['Resource', ...headerTokens];
  const rows: StructuredRow[] = [];
  const metrics: StructuredMetricSummary[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([A-Za-z]+):\s+(.+)$/);
    if (!m) continue;
    const label = m[1];
    const values = m[2].split(/\s+/);
    if (values.length < 2) continue;

    const padded = [label, ...values];
    while (padded.length < headers.length) padded.push('—');

    const totalB = parseHumanSizeToBytes(values[0]);
    const usedB = parseHumanSizeToBytes(values[1]);
    let pct = 0;
    if (totalB && totalB > 0 && usedB !== null) {
      pct = Math.min(100, Math.max(0, Math.round((usedB / totalB) * 100)));
    }
    const tone: CellTone = totalB && totalB > 0 ? usagePercentToTone(pct) : 'muted';
    if (tone === 'error' || tone === 'warn') alertCount++;

    const availIdx = headerTokens.findIndex((h) => /^avail/i.test(h));
    metrics.push({
      label,
      totalText: values[0],
      usedText: values[1],
      availText: availIdx >= 0 && values[availIdx] ? values[availIdx] : values[2],
      usagePercent: pct,
      tone,
    });

    rows.push({
      cells: padded.slice(0, headers.length),
      usagePercent: totalB && totalB > 0 ? pct : undefined,
      tone,
    });
  }

  if (rows.length === 0) return null;
  return {
    kind: 'free',
    headers,
    rows,
    metrics,
    alertCount,
  };
}

function parseFixedWidthColumns(headerLine: string): Array<{ name: string; start: number }> {
  const colRegex = /\S+(?:\s\S+)*/g;
  const cols: Array<{ name: string; start: number }> = [];
  let match: RegExpExecArray | null;
  // Separate columns strictly where 2+ spaces separate headers
  const spans = headerLine.split(/ {2,}/).filter((s) => s.trim().length > 0);
  if (spans.length < 3) {
    while ((match = colRegex.exec(headerLine)) !== null) {
      cols.push({ name: match[0].trim(), start: match.index });
    }
  } else {
    let cursor = 0;
    for (const span of spans) {
      const idx = headerLine.indexOf(span, cursor);
      if (idx >= 0) {
        cols.push({ name: span.trim(), start: idx });
        cursor = idx + span.length;
      }
    }
  }
  return cols;
}

/**
 * Splits fixed-width tabular lines (such as `docker ps` / `podman ps`) using header column start offsets,
 * preserving spaces inside values like `Up 3 days (healthy)` or `0.0.0.0:80->80/tcp`.
 */
function parseFixedWidthTable(
  headerLine: string,
  bodyLines: string[]
): { headers: string[]; rawRows: string[][] } | null {
  const cols = parseFixedWidthColumns(headerLine);
  if (cols.length < 3) return null;

  const rawRows: string[][] = [];
  for (const line of bodyLines) {
    if (!line.trim()) continue;
    const cells: string[] = [];
    for (let c = 0; c < cols.length; c++) {
      const start = cols[c].start;
      const end = c + 1 < cols.length ? cols[c + 1].start : line.length;
      const slice = start < line.length ? line.slice(start, Math.min(end, line.length)).trim() : '';
      cells.push(slice || '—');
    }
    if (cells.some((v) => v !== '—')) {
      rawRows.push(cells);
    }
  }

  if (rawRows.length === 0) return null;
  return {
    headers: cols.map((c) => c.name),
    rawRows,
  };
}

function parseDockerPsOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) =>
      (/CONTAINER\s+ID/i.test(l) && /\bIMAGE\b/i.test(l) && /\bSTATUS\b/i.test(l)) ||
      (/^NAME\s+/i.test(l.trim()) &&
        /\bIMAGE\b/i.test(l) &&
        /\bSTATUS\b/i.test(l) &&
        (/\bSERVICE\b/i.test(l) || /\bCREATED\b/i.test(l) || /\bPORTS\b/i.test(l)))
  );
  if (headerIdx < 0) return null;

  const parsed = parseFixedWidthTable(lines[headerIdx], lines.slice(headerIdx + 1));
  if (!parsed) return null;

  const statusCol = parsed.headers.findIndex((h) => /^STATUS$/i.test(h));
  let alertCount = 0;

  const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
    const statusText = statusCol >= 0 ? (cells[statusCol] || '') : '';
    const lower = statusText.toLowerCase();
    let tone: CellTone = 'default';
    if (lower.startsWith('up')) {
      tone = lower.includes('unhealthy') ? 'error' : 'ok';
    } else if (lower.includes('restarting') || lower.includes('paused')) {
      tone = 'warn';
    } else if (lower.startsWith('exited (0)') || lower.startsWith('created')) {
      tone = 'muted';
    } else if (lower.startsWith('exited') || lower.includes('dead')) {
      tone = 'error';
    }
    if (tone === 'error' || tone === 'warn') alertCount++;
    return {
      cells,
      tone,
      statusCol: statusCol >= 0 ? statusCol : undefined,
    };
  });

  return {
    kind: 'docker_ps',
    headers: parsed.headers,
    rows,
    alertCount,
  };
}

function parseKubectlGetOutput(lines: string[], cmdLower: string): StructuredOutputData | null {
  const headerIdx = lines.findIndex((l) => {
    const trimmed = l.trim();
    return (
      /^(?:NAMESPACE\s+)?NAME\s+/i.test(trimmed) &&
      (/\bREADY\b/i.test(trimmed) ||
        /\bSTATUS\b/i.test(trimmed) ||
        /\bCLUSTER-IP\b/i.test(trimmed) ||
        /\bROLES\b/i.test(trimmed) ||
        /\bAGE\b/i.test(trimmed))
    );
  });
  if (headerIdx < 0) return null;
  // Guard: require kubectl/oc/k9s/k3s command OR strong Kubernetes columns so unrelated tables never mis-trigger
  const headerLine = lines[headerIdx];
  const strongK8sHeader =
    /\bRESTARTS\b/i.test(headerLine) ||
    /\bCLUSTER-IP\b/i.test(headerLine) ||
    /\bROLES\b/i.test(headerLine) ||
    (/\bREADY\b/i.test(headerLine) && /\bSTATUS\b/i.test(headerLine));
  if (!strongK8sHeader && !/\b(kubectl|oc|k3s|microk8s)\b/.test(cmdLower)) {
    return null;
  }

  const parsed = parseFixedWidthTable(headerLine, lines.slice(headerIdx + 1));
  if (!parsed) return null;

  const statusCol = parsed.headers.findIndex((h) => /^STATUS$/i.test(h));
  let alertCount = 0;

  const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
    const st = statusCol >= 0 ? (cells[statusCol] || '').toLowerCase() : '';
    let tone: CellTone = 'default';
    if (
      st === 'running' ||
      st === 'ready' ||
      st === 'active' ||
      st === 'bound' ||
      st === 'completed' ||
      st === 'succeeded'
    ) {
      tone = 'ok';
    } else if (
      st.includes('pending') ||
      st.includes('creating') ||
      st.includes('init') ||
      st.includes('terminating')
    ) {
      tone = 'warn';
    } else if (
      st.includes('error') ||
      st.includes('crash') ||
      st.includes('backoff') ||
      st.includes('oom') ||
      st.includes('evicted') ||
      st.includes('failed') ||
      st.includes('notready') ||
      st.includes('unknown')
    ) {
      tone = 'error';
    }
    if (tone === 'error' || tone === 'warn') alertCount++;
    return {
      cells,
      tone,
      statusCol: statusCol >= 0 ? statusCol : undefined,
    };
  });

  return {
    kind: 'kubectl',
    headers: parsed.headers,
    rows,
    alertCount,
  };
}

function parseSocketsOutput(lines: string[]): StructuredOutputData | null {
  const ssHeaderIdx = lines.findIndex(
    (l) => /\bNetid\b/i.test(l) && /\bState\b/i.test(l) && /Local Address/i.test(l)
  );
  if (ssHeaderIdx >= 0) {
    const headers = ['Netid', 'State', 'Local Address:Port', 'Peer Address:Port', 'Process'];
    const rows: StructuredRow[] = [];
    for (let i = ssHeaderIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 5) continue;
      // Standard `ss -tulnp`: Netid State Recv-Q Send-Q Local Peer [Process...]
      const netid = parts[0];
      const state = parts[1];
      const localAddr = parts[4];
      const peerAddr = parts[5] || '*:*';
      const processInfo = parts.length > 6 ? parts.slice(6).join(' ') : '—';
      const tone: CellTone =
        state.toUpperCase() === 'LISTEN'
          ? 'ok'
          : state.toUpperCase().startsWith('ESTAB')
          ? 'info'
          : 'muted';
      rows.push({
        cells: [netid, state, localAddr, peerAddr, processInfo],
        tone,
        statusCol: 1,
      });
    }
    if (rows.length > 0) {
      return { kind: 'sockets', headers, rows, alertCount: 0 };
    }
  }

  const netstatHeaderIdx = lines.findIndex(
    (l) => /^Proto\s+/i.test(l.trim()) && /Local Address/i.test(l)
  );
  if (netstatHeaderIdx >= 0) {
    const headerLine = lines[netstatHeaderIdx];
    const isWindowsNetstat = !/Recv-Q/i.test(headerLine);
    const hasPidCol = /\bPID\b/i.test(headerLine);
    const headers = isWindowsNetstat
      ? hasPidCol
        ? ['Proto', 'Local Address', 'Foreign Address', 'State', 'PID']
        : ['Proto', 'Local Address', 'Foreign Address', 'State']
      : ['Proto', 'Local Address', 'Foreign Address', 'State', 'PID / Program'];
    const rows: StructuredRow[] = [];
    for (let i = netstatHeaderIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 3) continue;
      const proto = parts[0];
      if (!/^(tcp|udp|raw)/i.test(proto)) continue;

      let localAddr: string;
      let foreignAddr: string;
      let state = '—';
      let proc = '—';

      if (isWindowsNetstat) {
        localAddr = parts[1] || '—';
        foreignAddr = parts[2] || '—';
        if (parts.length >= 5) {
          state = parts[3];
          proc = parts[4];
        } else if (parts.length === 4) {
          if (/^\d+$/.test(parts[3])) {
            proc = parts[3];
          } else {
            state = parts[3];
          }
        }
      } else {
        if (parts.length < 5) continue;
        localAddr = parts[3];
        foreignAddr = parts[4];
        if (parts.length >= 7) {
          state = parts[5];
          proc = parts.slice(6).join(' ');
        } else if (parts.length === 6) {
          if (/^[A-Z_]+$/.test(parts[5])) {
            state = parts[5];
          } else {
            proc = parts[5];
          }
        }
      }

      const stU = state.toUpperCase();
      const tone: CellTone =
        stU === 'LISTEN' || stU === 'LISTENING'
          ? 'ok'
          : stU.startsWith('ESTAB')
          ? 'info'
          : stU === 'CLOSE_WAIT' || stU === 'SYN_RECV'
          ? 'warn'
          : 'muted';
      rows.push({
        cells: headers.length === 4 ? [proto, localAddr, foreignAddr, state] : [proto, localAddr, foreignAddr, state, proc],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'sockets', headers, rows, alertCount: 0 };
    }
  }

  return null;
}

function parseSwitchInterfaceBriefOutput(lines: string[]): StructuredOutputData | null {
  // 1. Cisco IOS / Ruijie RGOS `show ip interface brief`
  const ciscoHeaderIdx = lines.findIndex(
    (l) => /^Interface\s+/i.test(l.trim()) && /IP-Address/i.test(l) && /\bStatus\b/i.test(l)
  );
  if (ciscoHeaderIdx >= 0) {
    const headers = ['Interface', 'IP-Address', 'OK?', 'Method', 'Status', 'Protocol'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = ciscoHeaderIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      // Preserve multi-word "administratively down" status token
      const normalized = trimmed.replace(/administratively\s+down/i, 'admin-down');
      const parts = normalized.split(/\s+/);
      if (parts.length < 6) continue;
      const iface = parts[0];
      const ip = parts[1];
      const ok = parts[2];
      const method = parts[3];
      const status = parts[4] === 'admin-down' ? 'admin down' : parts[4];
      const proto = parts[5];
      const stL = status.toLowerCase();
      const prL = proto.toLowerCase();
      let tone: CellTone;
      if (stL === 'up' && prL === 'up') {
        tone = 'ok';
      } else if (stL === 'admin down') {
        tone = 'muted';
      } else if (stL === 'up' && prL !== 'up') {
        tone = 'error';
        alertCount++;
      } else {
        tone = 'warn';
        alertCount++;
      }
      rows.push({
        cells: [iface, ip, ok, method, status, proto],
        tone,
        statusCol: 4,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_if', headers, rows, alertCount };
    }
  }

  // 2. H3C Comware / Huawei VRP `display interface brief`
  const h3cHeaderIdx = lines.findIndex((l) => {
    const t = l.trim();
    return (
      /^Interface\s+/i.test(t) &&
      (/\bLink\b/i.test(t) || (/\bPHY\b/i.test(t) && /\bProtocol\b/i.test(t)))
    );
  });
  if (h3cHeaderIdx >= 0) {
    const headerLine = lines[h3cHeaderIdx].trim();
    const isHuaweiPhy = /\bPHY\b/i.test(headerLine) && /\bProtocol\b/i.test(headerLine);
    const hasRouteSection = lines.some((l) => /^Interface\s+Link\s+Protocol\b/i.test(l.trim()));
    const hasBridgeSection = lines.some((l) => /^Interface\s+Link\s+Speed\b/i.test(l.trim()));
    const isDualMode = !isHuaweiPhy && hasRouteSection && hasBridgeSection;
    const isRouteOnly = !isHuaweiPhy && hasRouteSection && !hasBridgeSection;

    const headers = isHuaweiPhy
      ? ['Interface', 'PHY', 'Protocol', 'InUti', 'OutUti', 'inErrors', 'outErrors']
      : isRouteOnly
      ? ['Interface', 'Link', 'Protocol', 'Primary IP', 'Description']
      : isDualMode
      ? ['Interface', 'Link', 'Speed / Proto', 'Duplex / IP', 'Type', 'PVID', 'Description']
      : ['Interface', 'Link', 'Speed', 'Duplex', 'Type', 'PVID', 'Description'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    let sectionMode: 'route' | 'bridge' =
      /^Interface\s+Link\s+Protocol\b/i.test(headerLine) ? 'route' : 'bridge';

    for (let i = h3cHeaderIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^Interface\s+Link\s+Protocol\b/i.test(trimmed)) {
        sectionMode = 'route';
        continue;
      }
      if (/^Interface\s+Link\s+Speed\b/i.test(trimmed)) {
        sectionMode = 'bridge';
        continue;
      }
      if (
        !trimmed ||
        /^[-=]+$/.test(trimmed) ||
        /^Interface\s+/i.test(trimmed) ||
        /^Brief information/i.test(trimmed) ||
        /^(Link:|Protocol:|Speed:|Duplex:|Type:|PHY:|InUti|\*down:)/i.test(trimmed)
      ) {
        continue;
      }
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      // Guard: interface name normally contains a digit, slash, or hyphen (GE1/0/1, Vlan10, Eth-Trunk1, BAGG1, InLoop0)
      if (!/[0-9/]/.test(parts[0])) continue;

      if (isHuaweiPhy) {
        if (parts.length < 3) continue;
        const phy = parts[1];
        const proto = parts[2];
        const phyL = phy.toLowerCase();
        const protoL = proto.toLowerCase();
        let tone: CellTone;
        if (phyL === 'up' && protoL === 'up') {
          tone = 'ok';
        } else if (phyL.startsWith('*') || phyL.includes('adm')) {
          tone = 'muted';
        } else if (phyL === 'up' && protoL !== 'up') {
          tone = 'error';
          alertCount++;
        } else {
          tone = 'warn';
          alertCount++;
        }
        const cells = [
          parts[0],
          phy,
          proto,
          parts[3] || '—',
          parts[4] || '—',
          parts[5] || '—',
          parts[6] || '—',
        ];
        rows.push({ cells, tone, statusCol: 1 });
      } else if (sectionMode === 'route') {
        const link = parts[1];
        const proto = parts[2] || '—';
        const ip = parts[3] || '—';
        const desc = parts.length > 4 ? parts.slice(4).join(' ') : '—';
        const linkL = link.toLowerCase();
        const protoL = proto.toLowerCase();
        let tone: CellTone;
        if (linkL === 'up' && protoL.startsWith('up')) {
          tone = 'ok';
        } else if (linkL === 'adm' || linkL.startsWith('*')) {
          tone = 'muted';
        } else if (linkL === 'up' && !protoL.startsWith('up')) {
          tone = 'error';
          alertCount++;
        } else {
          tone = 'warn';
          alertCount++;
        }
        const cells = isRouteOnly
          ? [parts[0], link, proto, ip, desc]
          : [parts[0], link, proto, ip, 'Route', '—', desc];
        rows.push({ cells, tone, statusCol: 1 });
      } else {
        const link = parts[1];
        const linkL = link.toLowerCase();
        let tone: CellTone;
        if (linkL === 'up') {
          tone = 'ok';
        } else if (linkL === 'adm' || linkL.startsWith('*')) {
          tone = 'muted';
        } else {
          tone = 'warn';
          alertCount++;
        }
        const speed = parts[2] || '—';
        const duplex = parts[3] || '—';
        const type = parts[4] || '—';
        const pvid = parts[5] || '—';
        const desc = parts.length > 6 ? parts.slice(6).join(' ') : '—';
        rows.push({
          cells: [parts[0], link, speed, duplex, type, pvid, desc],
          tone,
          statusCol: 1,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_if', headers, rows, alertCount };
    }
  }

  return null;
}

/**
 * Identifies the member-ports column header across switch vendors:
 * H3C Comware (`Port`), Cisco IOS / Huawei VRP (`Ports`), newer V7 / Arista (`Interfaces`),
 * Dell / Aruba (`Members`), or `Port(s)`.
 */
export function isVlanPortsHeader(header: string | undefined): boolean {
  const h = (header || '').trim();
  return (
    /^(?:Ports?(?:\(s\))?|Interfaces?|Members?)$/i.test(h) ||
    /\b(?:port|interface|member)/i.test(h)
  );
}

/**
 * Counts distinct switch member ports in a VLAN's Interfaces/Ports cell across H3C, Huawei,
 * and Cisco formats (handles `UT:`/`TG:` prefixes, `(U)`/`(D)` link suffixes, and comma/space delimiters).
 */
export function countVlanPorts(portsText: string): number {
  if (!portsText || portsText === '—') return 0;
  const tokens = portsText.split(/[\s,]+/);
  const uniquePorts = new Set<string>();
  for (const raw of tokens) {
    const cleaned = raw
      .trim()
      .replace(/^(?:UT|TG):/i, '')
      .replace(/\([UDud*#]+\)$/, '');
    if (!cleaned || !/\d/.test(cleaned)) continue;
    uniquePorts.add(cleaned.toUpperCase());
  }
  return uniquePorts.size;
}

const VLAN_FOOTER_OR_PROMPT_RE =
  /^(?:Total\b|Note\s*:|VID\s*:|U\s*:\s*Up|D\s*:\s*Down|UT\s*:\s*Untagged|TG\s*:\s*Tagged|The total number|Supported\s+(?:Minimum|Maximum)|Default\s+VLAN|Brief\s+information|[<[][^\s\]>]+[>\]])/i;

function parseSwitchVlanOutput(lines: string[], cmdLower: string): StructuredOutputData | null {
  // Cisco / Ruijie `show vlan brief`
  const ciscoVlanIdx = lines.findIndex(
    (l) => /^VLAN\s+Name\s+Status/i.test(l.trim())
  );
  if (ciscoVlanIdx >= 0) {
    const headers = ['VLAN', 'Name', 'Status', 'Ports'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = ciscoVlanIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^VLAN\s+Type\s+SAID/i.test(trimmed) || VLAN_FOOTER_OR_PROMPT_RE.test(trimmed)) break;
      const m = trimmed.match(/^(\d{1,4})\s+(\S+)\s+(\S+)(?:\s+(.*))?$/);
      if (m) {
        const status = m[3];
        const stL = status.toLowerCase();
        const tone: CellTone =
          stL === 'active' ? 'ok' : stL.includes('suspend') ? 'warn' : 'muted';
        if (tone === 'warn') alertCount++;
        const ports = (m[4] || '').trim().replace(/\s+/g, ' ');
        rows.push({
          cells: [m[1], m[2], status, ports || '—'],
          tone,
          statusCol: 2,
        });
      } else if (rows.length > 0 && !/^\d/.test(trimmed)) {
        // Continuation port list line for previous VLAN
        const prev = rows[rows.length - 1];
        const cont = trimmed.replace(/\s+/g, ' ');
        prev.cells[3] = prev.cells[3] === '—' ? cont : `${prev.cells[3]} ${cont}`;
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_vlan', headers, rows, alertCount };
    }
  }

  // H3C Comware `display vlan brief` / Huawei VRP `display vlan` tabular summary
  const h3cVlanIdx = lines.findIndex(
    (l) => /^VLAN\s+ID\s+/i.test(l.trim()) || /^VID\s+(?:Type|Status)\b/i.test(l.trim())
  );
  if (h3cVlanIdx >= 0 || /\b(dis|display)\s+vlan\b/.test(cmdLower)) {
    if (h3cVlanIdx >= 0) {
      const cols = parseFixedWidthColumns(lines[h3cVlanIdx]);
      if (cols.length >= 3) {
        const headers = cols.map((c) => c.name);
        const portsCol = headers.findIndex((h) => isVlanPortsHeader(h));
        const statusCol = headers.findIndex((h) => /^status$/i.test(h));
        const mergedRows: string[][] = [];

        for (let i = h3cVlanIdx + 1; i < lines.length; i++) {
          const line = lines[i];
          const trimmed = line.trim();
          if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
          if (
            VLAN_FOOTER_OR_PROMPT_RE.test(trimmed) ||
            /^(?:VID|VLAN\s+ID)\s+/i.test(trimmed)
          ) {
            break;
          }

          const col0End = cols.length > 1 ? cols[1].start : line.length;
          const col0 =
            cols[0].start < line.length
              ? line.slice(cols[0].start, Math.min(col0End, line.length)).trim()
              : '';

          if (/^\d{1,4}$/.test(col0)) {
            const cells: string[] = [];
            for (let c = 0; c < cols.length; c++) {
              const start = cols[c].start;
              const end = c + 1 < cols.length ? cols[c + 1].start : line.length;
              let slice =
                start < line.length ? line.slice(start, Math.min(end, line.length)).trim() : '';
              if (c === portsCol && slice) {
                slice = slice.replace(/\s+/g, ' ');
              }
              cells.push(slice || '—');
            }
            mergedRows.push(cells);
          } else if (mergedRows.length > 0 && !col0 && portsCol >= 0) {
            // Merge indented continuation port lines directly into the preceding VLAN's ports column
            // using the full trimmed line so slight vendor column shifts never bisect a port name.
            const leadSpaces = line.length - line.trimStart().length;
            const contText = trimmed.replace(/\s+/g, ' ');
            const prev = mergedRows[mergedRows.length - 1];
            const looksLikePortLine =
              leadSpaces >= Math.max(4, cols[portsCol].start - 8) ||
              /(?:^(?:UT|TG):|[0-9/])/i.test(contText);
            if (looksLikePortLine) {
              prev[portsCol] = prev[portsCol] === '—' ? contText : `${prev[portsCol]} ${contText}`;
            } else if (cols.length >= 2) {
              prev[1] = prev[1] === '—' ? contText : `${prev[1]} ${contText}`;
            }
          }
        }

        if (mergedRows.length > 0) {
          let alertCount = 0;
          const rows: StructuredRow[] = mergedRows.map((cells) => {
            const st = statusCol >= 0 ? (cells[statusCol] || '').toLowerCase() : '';
            const tone: CellTone =
              st === 'enable' || st === 'active' || st === 'up'
                ? 'ok'
                : st === 'disable' || st === 'down'
                ? 'warn'
                : 'info';
            if (tone === 'warn') alertCount++;
            return { cells, tone, statusCol: statusCol >= 0 ? statusCol : undefined };
          });
          return { kind: 'switch_vlan', headers, rows, alertCount };
        }
      }
    }
  }

  return null;
}

function parsePsOutput(lines: string[]): StructuredOutputData | null {
  // 1. BSD-style `ps aux`
  const auxIdx = lines.findIndex((l) => /^USER\s+PID\s+%CPU\s+%MEM\b/i.test(l.trim()));
  if (auxIdx >= 0) {
    const headers = ['USER', 'PID', '%CPU', '%MEM', 'RSS', 'STAT', 'TIME', 'COMMAND'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = auxIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 11 || !/^\d+$/.test(parts[1])) continue;
      const user = parts[0];
      const pid = parts[1];
      const cpu = parts[2];
      const mem = parts[3];
      const rss = parts[5];
      const stat = parts[7];
      const time = parts[9];
      const commandText = parts.slice(10).join(' ');
      const cpuNum = parseFloat(cpu);
      const memNum = parseFloat(mem);
      let tone: CellTone = 'default';
      if (stat.startsWith('Z') || (!Number.isNaN(cpuNum) && cpuNum >= 80) || (!Number.isNaN(memNum) && memNum >= 50)) {
        tone = 'error';
        alertCount++;
      } else if (
        stat.startsWith('D') ||
        (!Number.isNaN(cpuNum) && cpuNum >= 40) ||
        (!Number.isNaN(memNum) && memNum >= 25)
      ) {
        tone = 'warn';
        alertCount++;
      } else if (stat.startsWith('R')) {
        tone = 'ok';
      }
      rows.push({
        cells: [user, pid, cpu, mem, rss, stat, time, commandText],
        tone,
        statusCol: 5,
      });
    }
    if (rows.length > 0) {
      return { kind: 'ps', headers, rows, alertCount };
    }
  }

  // 2. SysV-style `ps -ef`
  const efIdx = lines.findIndex(
    (l) => /^UID\s+PID\s+PPID\s+C\b/i.test(l.trim()) && /\bCMD\b/i.test(l)
  );
  if (efIdx >= 0) {
    const headers = ['UID', 'PID', 'PPID', 'C', 'STIME', 'TIME', 'CMD'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = efIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 8 || !/^\d+$/.test(parts[1])) continue;
      const uid = parts[0];
      const pid = parts[1];
      const ppid = parts[2];
      const cpu = parts[3];
      const stime = parts[4];
      const time = parts[6];
      const cmd = parts.slice(7).join(' ');
      const cpuNum = parseFloat(cpu);
      let tone: CellTone = 'default';
      if (/<defunct>/i.test(cmd) || (!Number.isNaN(cpuNum) && cpuNum >= 80)) {
        tone = 'error';
        alertCount++;
      } else if (!Number.isNaN(cpuNum) && cpuNum >= 40) {
        tone = 'warn';
        alertCount++;
      }
      rows.push({
        cells: [uid, pid, ppid, cpu, stime, time, cmd],
        tone,
      });
    }
    if (rows.length > 0) {
      return { kind: 'ps', headers, rows, alertCount };
    }
  }

  return null;
}

const SYSTEMD_LOAD_STATES = new Set([
  'loaded',
  'not-found',
  'bad-setting',
  'error',
  'masked',
  'stub',
  'merged',
]);

function parseSystemctlOutput(lines: string[]): StructuredOutputData | null {
  // 1. `systemctl list-timers` (`NEXT  LEFT  LAST  PASSED  UNIT  ACTIVATES`)
  const timerHeaderIdx = lines.findIndex(
    (l) => /^NEXT\s+LEFT\s+LAST\s+PASSED\s+UNIT\b/i.test(l.trim())
  );
  if (timerHeaderIdx >= 0) {
    const bodyLines: string[] = [];
    for (let i = timerHeaderIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      if (/^(?:\d+\s+timers\s+listed|Pass\s+--all)/i.test(trimmed)) break;
      bodyLines.push(lines[i]);
    }
    const parsed = parseFixedWidthTable(lines[timerHeaderIdx], bodyLines);
    if (parsed) {
      const nextIdx = parsed.headers.findIndex((h) => /^NEXT$/i.test(h));
      const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
        const nextVal = (nextIdx >= 0 ? cells[nextIdx] : '').trim().toLowerCase();
        const isScheduled = Boolean(nextVal && nextVal !== 'n/a' && nextVal !== '-' && nextVal !== '—');
        return {
          cells,
          tone: isScheduled ? 'ok' : 'muted',
          statusCol: nextIdx >= 0 ? nextIdx : undefined,
        };
      });
      if (rows.length > 0) {
        return { kind: 'systemctl', headers: parsed.headers, rows, alertCount: 0 };
      }
    }
  }

  // 2. `systemctl list-units` / `systemctl --failed`
  const headerIdx = lines.findIndex((l) => /^UNIT\s+LOAD\s+ACTIVE\s+SUB\b/i.test(l.trim()));
  if (headerIdx < 0) return null;

  const headers = ['UNIT', 'LOAD', 'ACTIVE', 'SUB', 'DESCRIPTION'];
  const rows: StructuredRow[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (
      /^(?:Legend:|LOAD\s*=|ACTIVE\s*=|SUB\s*=|\d+\s+loaded\s+units\s+listed|To show all)/i.test(
        trimmed
      )
    ) {
      break;
    }
    const cleaned = trimmed.replace(/^[●×*•]\s*/, '');
    const parts = cleaned.split(/\s+/);
    if (parts.length < 4) continue;
    const loadLower = parts[1].toLowerCase();
    if (!SYSTEMD_LOAD_STATES.has(loadLower)) continue;

    const unit = parts[0];
    const load = parts[1];
    const active = parts[2];
    const sub = parts[3];
    const desc = parts.slice(4).join(' ') || '—';

    const activeL = active.toLowerCase();
    const subL = sub.toLowerCase();
    let tone: CellTone;
    if (
      activeL === 'failed' ||
      subL === 'failed' ||
      loadLower === 'error' ||
      loadLower === 'not-found' ||
      loadLower === 'bad-setting'
    ) {
      tone = 'error';
      alertCount++;
    } else if (
      activeL === 'activating' ||
      activeL === 'deactivating' ||
      activeL === 'reloading' ||
      subL === 'auto-restart'
    ) {
      tone = 'warn';
      alertCount++;
    } else if (activeL === 'active') {
      tone = 'ok';
    } else {
      tone = 'muted';
    }

    rows.push({
      cells: [unit, load, active, sub, desc],
      tone,
      statusCol: 2,
    });
  }

  if (rows.length === 0) return null;
  return { kind: 'systemctl', headers, rows, alertCount };
}

function parseIpAddrOutput(lines: string[], cmdLower: string): StructuredOutputData | null {
  // 1. Full `ip addr` / `ip a` multi-line interface stanzas (`1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 ...`)
  const hasFullStanzas = lines.some((l) => /^\d+:\s+[^:\s]+:\s+<[^>]*>/.test(l.trim()));
  if (hasFullStanzas) {
    const headers = ['Interface', 'State', 'IPv4', 'IPv6', 'MAC / MTU'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;

    let curName = '';
    let curState = 'UNKNOWN';
    let curMtu = '';
    let curMac = '';
    let curIpv4: string[] = [];
    let curIpv6: string[] = [];

    const flush = () => {
      if (!curName) return;
      const stU = curState.toUpperCase();
      let tone: CellTone = 'muted';
      if (stU === 'UP') {
        tone = 'ok';
      } else if (stU === 'DOWN' || stU === 'LOWERLAYERDOWN') {
        tone = 'warn';
        alertCount++;
      } else if (stU === 'UNKNOWN' && curName === 'lo') {
        tone = 'info';
      }
      const macMtu = [curMac, curMtu ? `mtu ${curMtu}` : ''].filter(Boolean).join(' · ') || '—';
      rows.push({
        cells: [
          curName,
          curState,
          curIpv4.length > 0 ? curIpv4.join(', ') : '—',
          curIpv6.length > 0 ? curIpv6.join(', ') : '—',
          macMtu,
        ],
        tone,
        statusCol: 1,
      });
    };

    for (const line of lines) {
      const trimmed = line.trim();
      const hdr = trimmed.match(/^\d+:\s+([^:\s]+):\s+<([^>]*)>(.*)$/);
      if (hdr) {
        flush();
        curName = hdr[1];
        const rest = hdr[3] || '';
        const stM = rest.match(/\bstate\s+(\S+)/i);
        curState = stM ? stM[1] : /\bUP\b/.test(hdr[2]) ? 'UP' : 'DOWN';
        const mtuM = rest.match(/\bmtu\s+(\d+)/i);
        curMtu = mtuM ? mtuM[1] : '';
        curMac = '';
        curIpv4 = [];
        curIpv6 = [];
        continue;
      }
      if (!curName) continue;
      const linkM = trimmed.match(/^link\/\S+\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i);
      if (linkM && !curMac) {
        curMac = linkM[1];
        continue;
      }
      const inet4M = trimmed.match(/^inet\s+(\S+)/);
      if (inet4M) {
        curIpv4.push(inet4M[1]);
        continue;
      }
      const inet6M = trimmed.match(/^inet6\s+(\S+)/);
      if (inet6M) {
        curIpv6.push(inet6M[1]);
      }
    }
    flush();

    if (rows.length > 0) {
      return { kind: 'ip_addr', headers, rows, alertCount };
    }
  }

  // 2. Brief `ip -br addr` / `ip -br a` / `ip -br link`
  if (/\bip\b/.test(cmdLower) && /(?:-br\b|--brief\b)/.test(cmdLower)) {
    const headers = ['Interface', 'State', 'IPv4', 'IPv6 / MAC'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      const m = trimmed.match(
        /^([A-Za-z0-9_.:@-]+)\s+(UP|DOWN|UNKNOWN|LOWERLAYERDOWN|DORMANT|TESTING|NOTPRESENT)(?:\s+(.*))?$/
      );
      if (!m) continue;
      const iface = m[1];
      const state = m[2];
      const extras = (m[3] || '').trim() ? (m[3] || '').trim().split(/\s+/) : [];
      const ipv4s: string[] = [];
      const others: string[] = [];
      for (const tok of extras) {
        if (/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d+)?$/.test(tok)) {
          ipv4s.push(tok);
        } else if (!tok.startsWith('<')) {
          others.push(tok);
        }
      }
      let tone: CellTone = 'muted';
      if (state === 'UP') {
        tone = 'ok';
      } else if (state === 'DOWN' || state === 'LOWERLAYERDOWN') {
        tone = 'warn';
        alertCount++;
      } else if (state === 'UNKNOWN' && iface === 'lo') {
        tone = 'info';
      }
      rows.push({
        cells: [
          iface,
          state,
          ipv4s.length > 0 ? ipv4s.join(', ') : '—',
          others.length > 0 ? others.join(', ') : '—',
        ],
        tone,
        statusCol: 1,
      });
    }
    if (rows.length > 0) {
      return { kind: 'ip_addr', headers, rows, alertCount };
    }
  }

  return null;
}

function parseLsblkOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex((l) => {
    const t = l.trim();
    return (
      /^NAME\s+/i.test(t) &&
      (/\bMAJ:MIN\b/i.test(t) || /\bFSTYPE\b/i.test(t) || (/\bSIZE\b/i.test(t) && /\bTYPE\b/i.test(t)))
    );
  });
  if (headerIdx < 0) return null;

  const headerLine = lines[headerIdx];

  // 1. Standard `lsblk` (`NAME MAJ:MIN RM SIZE RO TYPE MOUNTPOINT(S)`)
  if (/\bMAJ:MIN\b/i.test(headerLine) && /\bTYPE\b/i.test(headerLine)) {
    const headers = ['NAME', 'MAJ:MIN', 'RM', 'SIZE', 'RO', 'TYPE', 'MOUNTPOINT'];
    const rows: StructuredRow[] = [];
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const m = lines[i].match(
        /^([\s│├└─|`+-]*\S+)\s+(\d+:\d+)\s+([01])\s+(\S+)\s+([01])\s+(\S+)(?:\s+(.*))?$/
      );
      if (!m) continue;
      const devType = m[6].toLowerCase();
      const tone: CellTone =
        devType === 'disk'
          ? 'info'
          : devType === 'lvm' || devType === 'crypt' || devType.startsWith('raid')
          ? 'ok'
          : devType === 'loop' || devType === 'rom'
          ? 'muted'
          : 'default';
      rows.push({
        cells: [m[1].trimEnd(), m[2], m[3], m[4], m[5], m[6], (m[7] || '').trim() || '—'],
        tone,
        statusCol: 5,
      });
    }
    if (rows.length > 0) {
      return { kind: 'lsblk', headers, rows, alertCount: 0 };
    }
  }

  // 2. `lsblk -f` / custom fixed-width `lsblk -o ...`
  const headerCols: Array<{ name: string; start: number }> = [];
  const tokenRe = /\S+/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(headerLine)) !== null) {
    headerCols.push({ name: tm[0], start: tm.index });
  }
  if (headerCols.length < 3) return null;

  const headers = headerCols.map((c) => c.name);
  const pctCol = headers.findIndex((h) => /^FSUSE%$/i.test(h));
  const typeCol = headers.findIndex((h) => /^TYPE$/i.test(h));
  const rows: StructuredRow[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells: string[] = [];
    for (let c = 0; c < headerCols.length; c++) {
      const start = headerCols[c].start;
      const end = c + 1 < headerCols.length ? headerCols[c + 1].start : line.length;
      const raw = start < line.length ? line.slice(start, Math.min(end, line.length)) : '';
      cells.push(c === 0 ? raw.trimEnd() || '—' : raw.trim() || '—');
    }
    if (!cells.some((v) => v !== '—')) continue;
    let tone: CellTone = 'default';
    let usagePercent: number | undefined;
    if (pctCol >= 0) {
      const pm = (cells[pctCol] || '').match(/^(\d+(?:\.\d+)?)%$/);
      if (pm) {
        usagePercent = Math.min(100, Math.max(0, parseFloat(pm[1])));
        tone = usagePercentToTone(usagePercent);
        if (tone === 'error' || tone === 'warn') alertCount++;
      }
    } else if (typeCol >= 0) {
      const dt = (cells[typeCol] || '').toLowerCase();
      tone = dt === 'disk' ? 'info' : dt === 'lvm' ? 'ok' : dt === 'loop' ? 'muted' : 'default';
    }
    rows.push({
      cells,
      usagePercent,
      tone,
      statusCol: typeCol >= 0 ? typeCol : undefined,
    });
  }

  if (rows.length === 0) return null;
  return { kind: 'lsblk', headers, rows, alertCount };
}

const MAC_TOKEN_RE =
  /^(?:[0-9a-f]{4}[-.][0-9a-f]{4}[-.][0-9a-f]{4}|[0-9a-f]{2}(?::[0-9a-f]{2}){5})$/i;

function parseSwitchMacOutput(lines: string[]): StructuredOutputData | null {
  // 1. H3C Comware / Huawei VRP `display mac-address`
  const hwIdx = lines.findIndex(
    (l) => /^MAC\s+Address\s+/i.test(l.trim()) && /\bVLAN/i.test(l)
  );
  if (hwIdx >= 0) {
    const headerLine = lines[hwIdx].trim();
    const isHuawei = /\bLearned-From\b/i.test(headerLine) || /\bVLAN\/VSI\b/i.test(headerLine);
    const headers = isHuawei
      ? ['MAC Address', 'VLAN/VSI', 'Learned-From', 'Type']
      : ['MAC Address', 'VLAN ID', 'State', 'Port', 'Aging'];
    const rows: StructuredRow[] = [];
    for (let i = hwIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Total|---|\s*\[|\s*<)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !MAC_TOKEN_RE.test(parts[0])) continue;
      if (isHuawei) {
        const typeVal = parts[3] || '—';
        const tl = typeVal.toLowerCase();
        const tone: CellTone =
          tl.includes('blackhole')
            ? 'error'
            : tl.includes('static') || tl.includes('sticky')
            ? 'info'
            : 'ok';
        rows.push({
          cells: [parts[0], parts[1], parts[2], typeVal],
          tone,
          statusCol: 3,
        });
      } else {
        const state = parts[2] || '—';
        const sl = state.toLowerCase();
        const tone: CellTone =
          sl.includes('blackhole')
            ? 'error'
            : sl.includes('static') || sl.includes('config')
            ? 'info'
            : 'ok';
        rows.push({
          cells: [parts[0], parts[1], state, parts[3] || '—', parts[4] || '—'],
          tone,
          statusCol: 2,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_mac', headers, rows, alertCount: 0 };
    }
  }

  // 2. Cisco IOS / Ruijie `show mac address-table`
  const ciscoIdx = lines.findIndex(
    (l) => /^Vlan\s+Mac\s+Address\s+Type\s+Ports/i.test(l.trim())
  );
  if (ciscoIdx >= 0) {
    const headers = ['VLAN', 'MAC Address', 'Type', 'Ports'];
    const rows: StructuredRow[] = [];
    for (let i = ciscoIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim().replace(/^\*\s+/, '');
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^Total\s+Mac/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !MAC_TOKEN_RE.test(parts[1])) continue;
      const typeVal = parts[2];
      const tl = typeVal.toLowerCase();
      const tone: CellTone = tl === 'static' ? 'info' : 'ok';
      rows.push({
        cells: [parts[0], parts[1], typeVal, parts.slice(3).join(' ')],
        tone,
        statusCol: 2,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_mac', headers, rows, alertCount: 0 };
    }
  }

  return null;
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function parseSwitchArpOutput(lines: string[]): StructuredOutputData | null {
  // 1. H3C Comware / Huawei VRP `display arp`
  const h3cIdx = lines.findIndex(
    (l) => /^IP\s+address\s+MAC\s+address\b/i.test(l.trim())
  );
  if (h3cIdx >= 0) {
    const headerLine = lines[h3cIdx].trim();
    const hasVlan = /\bVLAN/i.test(headerLine);
    const headers = hasVlan
      ? ['IP Address', 'MAC Address', 'VLAN', 'Interface', 'Aging', 'Type']
      : ['IP Address', 'MAC Address', 'Expire', 'Type', 'Interface', 'VPN/VLAN'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = h3cIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Total\b|Type:|---)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !IPV4_RE.test(parts[0])) continue;
      if (hasVlan) {
        const mac = parts[1];
        const isIncomplete = !MAC_TOKEN_RE.test(mac);
        const typeVal = parts[5] || parts[4] || '—';
        const tone: CellTone = isIncomplete
          ? 'warn'
          : /^S/i.test(typeVal)
          ? 'info'
          : 'ok';
        if (tone === 'warn') alertCount++;
        rows.push({
          cells: [
            parts[0],
            mac,
            parts[2] || '—',
            parts[3] || '—',
            parts.length >= 6 ? parts[4] : '—',
            typeVal,
          ],
          tone,
          statusCol: 5,
        });
      } else {
        const mac = parts[1];
        const isIncomplete = !MAC_TOKEN_RE.test(mac);
        const typeVal = parts[3] || '—';
        const tone: CellTone = isIncomplete
          ? 'warn'
          : /^S/i.test(typeVal)
          ? 'info'
          : 'ok';
        if (tone === 'warn') alertCount++;
        rows.push({
          cells: [
            parts[0],
            mac,
            parts[2] || '—',
            typeVal,
            parts[4] || '—',
            parts[5] || '—',
          ],
          tone,
          statusCol: 3,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_arp', headers, rows, alertCount };
    }
  }

  // 2. Cisco IOS `show ip arp`
  const ciscoIdx = lines.findIndex(
    (l) => /^Protocol\s+Address\s+Age/i.test(l.trim()) && /Hardware\s+Addr/i.test(l)
  );
  if (ciscoIdx >= 0) {
    const headers = ['Protocol', 'Address', 'Age (min)', 'MAC Address', 'Type', 'Interface'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = ciscoIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 6 || !IPV4_RE.test(parts[1])) continue;
      const mac = parts[3];
      const incomplete = /incomplete/i.test(mac);
      const tone: CellTone = incomplete ? 'warn' : 'ok';
      if (tone === 'warn') alertCount++;
      rows.push({
        cells: [parts[0], parts[1], parts[2], mac, parts[4], parts[5]],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_arp', headers, rows, alertCount };
    }
  }

  // 3. Linux `arp -n`
  const linuxIdx = lines.findIndex(
    (l) => /^Address\s+HWtype\s+HWaddress\b/i.test(l.trim())
  );
  if (linuxIdx >= 0) {
    const headers = ['Address', 'HWtype', 'HWaddress', 'Flags', 'Interface'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = linuxIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 3 || !IPV4_RE.test(parts[0])) continue;
      if (parts[1] === '(incomplete)') {
        alertCount++;
        rows.push({
          cells: [parts[0], '—', '(incomplete)', '—', parts[parts.length - 1] || '—'],
          tone: 'warn',
          statusCol: 2,
        });
      } else if (parts.length >= 5) {
        rows.push({
          cells: [parts[0], parts[1], parts[2], parts[3], parts[parts.length - 1]],
          tone: 'ok',
          statusCol: 3,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_arp', headers, rows, alertCount };
    }
  }

  // 4. Modern Linux `ip neigh` / `ip n` (`10.0.2.1 dev eth0 lladdr 00:50:... REACHABLE`)
  const neighLines = lines.filter((l) =>
    /^(?:[0-9a-f:.]+)\s+dev\s+\S+\s+/i.test(l.trim())
  );
  if (neighLines.length >= 1) {
    const headers = ['IP Address', 'MAC Address', 'State', 'Interface'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (const line of neighLines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const ip = parts[0];
      const devIdx = parts.indexOf('dev');
      const iface = devIdx >= 0 && parts[devIdx + 1] ? parts[devIdx + 1] : '—';
      const llIdx = parts.indexOf('lladdr');
      const mac = llIdx >= 0 && parts[llIdx + 1] ? parts[llIdx + 1] : '—';
      const state = parts[parts.length - 1];
      if (!/^(?:REACHABLE|STALE|DELAY|PROBE|FAILED|INCOMPLETE|PERMANENT|NOARP|NONE)$/i.test(state)) {
        continue;
      }
      const stUpper = state.toUpperCase();
      let tone: CellTone = 'info';
      if (stUpper === 'REACHABLE' || stUpper === 'PERMANENT') {
        tone = 'ok';
      } else if (stUpper === 'FAILED' || stUpper === 'INCOMPLETE') {
        tone = 'warn';
        alertCount++;
      }
      rows.push({
        cells: [ip, mac, state, iface],
        tone,
        statusCol: 2,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_arp', headers, rows, alertCount };
    }
  }

  return null;
}

function parseDockerStatsOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) =>
      (/\bCONTAINER\s+ID\b/i.test(l) || /^NAME\s+/i.test(l.trim())) &&
      /\bCPU\s*%/i.test(l) &&
      /\bMEM\s*%/i.test(l)
  );
  if (headerIdx < 0) return null;

  const parsed = parseFixedWidthTable(lines[headerIdx], lines.slice(headerIdx + 1));
  if (!parsed) return null;

  const cpuIdx = parsed.headers.findIndex((h) => /^CPU\s*%$/i.test(h));
  const memIdx = parsed.headers.findIndex((h) => /^MEM\s*%$/i.test(h));
  let alertCount = 0;

  const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
    const cpuVal = cpuIdx >= 0 ? parseFloat((cells[cpuIdx] || '').replace('%', '')) : NaN;
    const memVal = memIdx >= 0 ? parseFloat((cells[memIdx] || '').replace('%', '')) : NaN;
    const memPct = Number.isNaN(memVal) ? undefined : Math.min(100, Math.max(0, memVal));
    const peak = Math.max(Number.isNaN(cpuVal) ? 0 : cpuVal, Number.isNaN(memVal) ? 0 : memVal);
    const tone: CellTone = usagePercentToTone(peak);
    if (tone === 'error' || tone === 'warn') alertCount++;
    return {
      cells,
      usagePercent: memPct,
      tone,
    };
  });

  return { kind: 'docker_stats', headers: parsed.headers, rows, alertCount };
}

function parseDockerNetworksOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /^NETWORK\s+ID\s+NAME\s+DRIVER\b/i.test(l.trim())
  );
  if (headerIdx < 0) return null;
  const parsed = parseFixedWidthTable(lines[headerIdx], lines.slice(headerIdx + 1));
  if (!parsed) return null;
  const driverIdx = parsed.headers.findIndex((h) => /^DRIVER$/i.test(h));
  const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
    const drv = (driverIdx >= 0 ? cells[driverIdx] : '').toLowerCase();
    const tone: CellTone =
      drv === 'overlay' || drv === 'macvlan' || drv === 'ipvlan'
        ? 'info'
        : drv === 'bridge' || drv === 'host'
        ? 'ok'
        : 'muted';
    return {
      cells,
      tone,
      statusCol: driverIdx >= 0 ? driverIdx : undefined,
    };
  });
  return { kind: 'docker_networks', headers: parsed.headers, rows, alertCount: 0 };
}

function parseDockerVolumesOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /^DRIVER\s+VOLUME\s+NAME\b/i.test(l.trim())
  );
  if (headerIdx < 0) return null;
  const headers = ['DRIVER', 'VOLUME NAME'];
  const rows: StructuredRow[] = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(/\s+/);
    if (parts.length < 2) continue;
    const drv = parts[0];
    const name = parts.slice(1).join(' ');
    rows.push({
      cells: [drv, name],
      tone: drv.toLowerCase() === 'local' ? 'ok' : 'info',
      statusCol: 0,
    });
  }
  if (rows.length === 0) return null;
  return { kind: 'docker_volumes', headers, rows, alertCount: 0 };
}

function parseWinServicesOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /^Status\s+Name\s+DisplayName\b/i.test(l.trim())
  );
  if (headerIdx < 0) return null;
  const bodyLines = lines
    .slice(headerIdx + 1)
    .filter((l) => !/^[-=\s]+$/.test(l.trim()));
  const parsed = parseFixedWidthTable(lines[headerIdx], bodyLines);
  if (!parsed) return null;
  const statusIdx = parsed.headers.findIndex((h) => /^Status$/i.test(h));
  let alertCount = 0;
  const rows: StructuredRow[] = [];
  for (const cells of parsed.rawRows) {
    const st = (statusIdx >= 0 ? cells[statusIdx] : '').trim();
    const stL = st.toLowerCase();
    if (!st || !/^(?:running|stopped|paused|startpending|stoppending|continuepending|pausepending)$/i.test(st)) {
      continue;
    }
    const tone: CellTone =
      stL === 'running'
        ? 'ok'
        : stL === 'stopped'
        ? 'muted'
        : 'warn';
    if (tone === 'warn') alertCount++;
    rows.push({
      cells,
      tone,
      statusCol: statusIdx >= 0 ? statusIdx : undefined,
    });
  }
  if (rows.length === 0) return null;
  return { kind: 'win_services', headers: parsed.headers, rows, alertCount };
}

function parseWinProcessesOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /\bHandles\b/i.test(l) && /\bWS\(K\)/i.test(l) && /\bId\b/.test(l) && /\bProcessName\b/i.test(l)
  );
  if (headerIdx < 0) return null;

  // PowerShell right-aligned table separator (`-------  ------  ----- ...`) defines exact column bounds
  const sepLine = lines[headerIdx + 1] || '';
  const hasDashes = /^[\s-]+$/.test(sepLine) && sepLine.includes('--');
  const colBounds: Array<{ name: string; start: number; end: number }> = [];

  if (hasDashes) {
    const headerLine = lines[headerIdx];
    const dashRe = /-+/g;
    let m: RegExpExecArray | null;
    const rawSpans: Array<{ start: number; end: number }> = [];
    while ((m = dashRe.exec(sepLine)) !== null) {
      rawSpans.push({ start: m.index, end: m.index + m[0].length });
    }
    for (let i = 0; i < rawSpans.length; i++) {
      const start = i === 0 ? 0 : rawSpans[i - 1].end;
      const end = i === rawSpans.length - 1 ? Math.max(headerLine.length, rawSpans[i].end) : rawSpans[i].end;
      const name = headerLine.slice(start, Math.min(end, headerLine.length)).trim();
      if (name) {
        colBounds.push({ name, start, end: i === rawSpans.length - 1 ? Number.MAX_SAFE_INTEGER : end });
      }
    }
  }
  if (colBounds.length < 4) return null;

  const headers = colBounds.map((c) => c.name);
  const wsIdx = headers.findIndex((h) => /^WS\(K\)$/i.test(h));
  const idIdx = headers.findIndex((h) => /^Id$/i.test(h));
  const rows: StructuredRow[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 2; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = colBounds.map((col, idx) => {
      const slice =
        col.start < line.length
          ? line.slice(col.start, idx === colBounds.length - 1 ? line.length : Math.min(col.end, line.length)).trim()
          : '';
      return slice || '—';
    });
    const pid = idIdx >= 0 ? cells[idIdx] : '';
    if (idIdx >= 0 && !/^\d+$/.test(pid)) continue;

    const wsK = wsIdx >= 0 ? parseFloat(cells[wsIdx].replace(/,/g, '')) : NaN;
    let tone: CellTone = 'default';
    if (!Number.isNaN(wsK)) {
      if (wsK >= 2_097_152) {
        tone = 'error';
        alertCount++;
      } else if (wsK >= 1_048_576) {
        tone = 'warn';
        alertCount++;
      } else if (wsK >= 262_144) {
        tone = 'info';
      }
    }
    rows.push({
      cells,
      tone,
      statusCol: wsIdx >= 0 && (tone === 'warn' || tone === 'error') ? wsIdx : undefined,
    });
  }

  if (rows.length === 0) return null;
  return { kind: 'win_processes', headers, rows, alertCount };
}

function parseKubeTopOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) =>
      /^(?:NAMESPACE\s+)?NAME\s+CPU\(cores\)\s+/i.test(l.trim()) &&
      /MEMORY\(bytes\)/i.test(l)
  );
  if (headerIdx < 0) return null;

  const headerTokens = lines[headerIdx].trim().split(/\s+/);
  const cpuPctIdx = headerTokens.findIndex((h) => /^CPU%$/i.test(h));
  const memPctIdx = headerTokens.findIndex((h) => /^MEMORY%$/i.test(h));
  const cpuCoreIdx = headerTokens.findIndex((h) => /^CPU\(cores\)$/i.test(h));
  const memByteIdx = headerTokens.findIndex((h) => /^MEMORY\(bytes\)$/i.test(h));

  const rows: StructuredRow[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(/\s+/);
    if (parts.length < headerTokens.length) continue;
    const cells = parts.slice(0, headerTokens.length);

    let tone: CellTone = 'ok';
    let usagePercent: number | undefined;

    if (memPctIdx >= 0 || cpuPctIdx >= 0) {
      const cpuP = cpuPctIdx >= 0 ? parseFloat((cells[cpuPctIdx] || '').replace('%', '')) : NaN;
      const memP = memPctIdx >= 0 ? parseFloat((cells[memPctIdx] || '').replace('%', '')) : NaN;
      if (!Number.isNaN(memP)) usagePercent = Math.min(100, Math.max(0, memP));
      const peak = Math.max(Number.isNaN(cpuP) ? 0 : cpuP, Number.isNaN(memP) ? 0 : memP);
      tone = usagePercentToTone(peak);
    } else {
      const cpuStr = cpuCoreIdx >= 0 ? cells[cpuCoreIdx] : '';
      const memStr = memByteIdx >= 0 ? cells[memByteIdx] : '';
      const cpuM = cpuStr.match(/^(\d+)m$/i);
      const cpuMilli = cpuM ? parseInt(cpuM[1], 10) : parseFloat(cpuStr) * 1000;
      const memBytes = parseHumanSizeToBytes(memStr) ?? 0;
      if (cpuMilli >= 2000 || memBytes >= 4 * 1024 ** 3) {
        tone = 'error';
      } else if (cpuMilli >= 1000 || memBytes >= 2 * 1024 ** 3) {
        tone = 'warn';
      }
    }
    if (tone === 'error' || tone === 'warn') alertCount++;
    rows.push({
      cells,
      usagePercent,
      tone,
      statusCol: usagePercent === undefined && cpuCoreIdx >= 0 ? cpuCoreIdx : undefined,
    });
  }

  if (rows.length === 0) return null;
  return { kind: 'kube_top', headers: headerTokens, rows, alertCount };
}

const PSEUDO_FSTYPES = new Set([
  'proc',
  'sysfs',
  'tmpfs',
  'devtmpfs',
  'devpts',
  'cgroup',
  'cgroup2',
  'securityfs',
  'pstore',
  'efivarfs',
  'bpf',
  'tracefs',
  'debugfs',
  'hugetlbfs',
  'mqueue',
  'autofs',
  'configfs',
  'fusectl',
  'overlay',
  'nsfs',
  'ramfs',
  'rpc_pipefs',
]);

function gradeMountTone(fstype: string, options: string): CellTone {
  const fsL = fstype.toLowerCase();
  const opts = options.toLowerCase().split(',');
  if (opts.includes('ro') && !PSEUDO_FSTYPES.has(fsL) && fsL !== 'squashfs' && fsL !== 'iso9660') {
    return 'warn';
  }
  if (/^(?:nfs|nfs4|cifs|smb|smb3|sshfs|glusterfs|ceph|fuse\.sshfs)/.test(fsL)) {
    return 'info';
  }
  if (PSEUDO_FSTYPES.has(fsL) || fsL === 'squashfs') {
    return 'muted';
  }
  return 'ok';
}

function parseMountPointsOutput(lines: string[]): StructuredOutputData | null {
  // 1. Linux `findmnt` (`TARGET  SOURCE  FSTYPE  OPTIONS`)
  const fmIdx = lines.findIndex(
    (l) => /^TARGET\s+SOURCE\s+FSTYPE\b/i.test(l.trim())
  );
  if (fmIdx >= 0) {
    const headerLine = lines[fmIdx];
    const cols = parseFixedWidthColumns(headerLine);
    if (cols.length >= 3) {
      const headers = cols.map((c) => c.name);
      const fsIdx = headers.findIndex((h) => /^FSTYPE$/i.test(h));
      const optIdx = headers.findIndex((h) => /^OPTIONS$/i.test(h));
      const rows: StructuredRow[] = [];
      let alertCount = 0;
      for (let i = fmIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        // Preserve leading tree glyphs on TARGET (col 0) while splitting cleanly on col offsets
        const cells: string[] = [];
        for (let c = 0; c < cols.length; c++) {
          const start = cols[c].start;
          const end = c + 1 < cols.length ? cols[c + 1].start : line.length;
          const raw = start < line.length ? line.slice(start, Math.min(end, line.length)) : '';
          cells.push(c === 0 ? raw.trimEnd() || '—' : raw.trim() || '—');
        }
        if (cells[0] === '—') continue;
        const fstype = fsIdx >= 0 ? cells[fsIdx] : '';
        const options = optIdx >= 0 ? cells[optIdx] : '';
        const tone = gradeMountTone(fstype, options);
        if (tone === 'warn') alertCount++;
        rows.push({
          cells,
          tone,
          statusCol: fsIdx >= 0 ? fsIdx : undefined,
        });
      }
      if (rows.length > 0) {
        return { kind: 'mount_points', headers, rows, alertCount };
      }
    }
  }

  // 2. Classic POSIX `mount` (`<source> on <target> type <fstype> (<options>)`)
  const mountRe = /^(\S+)\s+on\s+(\/\S*)\s+type\s+(\S+)\s+\(([^)]*)\)$/;
  const matchedLines = lines.map((l) => l.trim().match(mountRe)).filter((m): m is RegExpMatchArray => Boolean(m));
  if (matchedLines.length >= 2) {
    const headers = ['TARGET', 'SOURCE', 'FSTYPE', 'OPTIONS'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (const m of matchedLines) {
      const tone = gradeMountTone(m[3], m[4]);
      if (tone === 'warn') alertCount++;
      rows.push({
        cells: [m[2], m[1], m[3], m[4]],
        tone,
        statusCol: 2,
      });
    }
    return { kind: 'mount_points', headers, rows, alertCount };
  }

  return null;
}

function parseHelmReleasesOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) =>
      /^NAME\s+NAMESPACE\s+REVISION\b/i.test(l.trim()) &&
      /\bSTATUS\b/i.test(l) &&
      /\bCHART\b/i.test(l)
  );
  if (headerIdx < 0) return null;

  const headerLine = lines[headerIdx];
  let headers: string[];
  let rawRows: string[][];

  if (headerLine.includes('\t')) {
    headers = headerLine
      .split('\t')
      .map((s) => s.trim())
      .filter(Boolean);
    rawRows = [];
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const cols = lines[i].split('\t').map((s) => s.trim() || '—');
      if (cols.length >= 4) {
        while (cols.length < headers.length) cols.push('—');
        rawRows.push(cols.slice(0, headers.length));
      }
    }
  } else {
    const parsed = parseFixedWidthTable(headerLine, lines.slice(headerIdx + 1));
    if (!parsed) return null;
    headers = parsed.headers;
    rawRows = parsed.rawRows;
  }

  if (rawRows.length === 0) return null;
  const statusCol = headers.findIndex((h) => /^STATUS$/i.test(h));
  let alertCount = 0;

  const rows: StructuredRow[] = rawRows.map((cells) => {
    const st = (statusCol >= 0 ? cells[statusCol] : '').toLowerCase();
    let tone: CellTone = 'default';
    if (st === 'deployed') {
      tone = 'ok';
    } else if (st === 'failed') {
      tone = 'error';
      alertCount++;
    } else if (st.startsWith('pending') || st === 'uninstalling') {
      tone = 'warn';
      alertCount++;
    } else if (st === 'superseded' || st === 'uninstalled') {
      tone = 'muted';
    }
    return {
      cells,
      tone,
      statusCol: statusCol >= 0 ? statusCol : undefined,
    };
  });

  return { kind: 'helm_releases', headers, rows, alertCount };
}

function parseSwitchNeighborsOutput(lines: string[]): StructuredOutputData | null {
  // 1. H3C / Huawei OSPF `display ospf peer brief`
  const hwOspfIdx = lines.findIndex((l) =>
    /^Area\s+Id\s+Interface\s+Neighbor\s+id\s+State\b/i.test(l.trim())
  );
  if (hwOspfIdx >= 0) {
    const headers = ['Area ID', 'Interface', 'Neighbor ID', 'State'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = hwOspfIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Total|OSPF\s+Process)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !IPV4_RE.test(parts[0]) || !IPV4_RE.test(parts[2])) continue;
      const state = parts.slice(3).join(' ');
      const stLower = state.toLowerCase();
      const tone: CellTone =
        stLower.startsWith('full') || stLower.startsWith('2-way') || stLower.startsWith('2way')
          ? 'ok'
          : stLower.includes('down') || stLower.includes('init')
          ? 'error'
          : 'warn';
      if (tone === 'error' || tone === 'warn') alertCount++;
      rows.push({
        cells: [parts[0], parts[1], parts[2], state],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_neighbors', headers, rows, alertCount };
    }
  }

  // 2. Cisco OSPF `show ip ospf neighbor`
  const ciscoOspfIdx = lines.findIndex((l) =>
    /^Neighbor\s+ID\s+Pri\s+State\s+Dead\s+Time\s+Address\s+Interface\b/i.test(l.trim())
  );
  if (ciscoOspfIdx >= 0) {
    const parsed = parseFixedWidthTable(lines[ciscoOspfIdx], lines.slice(ciscoOspfIdx + 1));
    if (parsed) {
      const stateIdx = parsed.headers.findIndex((h) => /^State$/i.test(h));
      let alertCount = 0;
      const rows: StructuredRow[] = [];
      for (const cells of parsed.rawRows) {
        if (!IPV4_RE.test(cells[0] || '')) continue;
        const stLower = (stateIdx >= 0 ? cells[stateIdx] : '').toLowerCase();
        const tone: CellTone =
          stLower.startsWith('full') || stLower.startsWith('2way') || stLower.startsWith('2-way')
            ? 'ok'
            : stLower.includes('down') || stLower.includes('init')
            ? 'error'
            : 'warn';
        if (tone === 'error' || tone === 'warn') alertCount++;
        rows.push({
          cells,
          tone,
          statusCol: stateIdx >= 0 ? stateIdx : undefined,
        });
      }
      if (rows.length > 0) {
        return { kind: 'switch_neighbors', headers: parsed.headers, rows, alertCount };
      }
    }
  }

  // 3. H3C / Huawei BGP `display bgp peer`
  const hwBgpIdx = lines.findIndex(
    (l) => /^Peer\s+(?:V\s+)?AS\s+MsgRcvd\s+MsgSent\b/i.test(l.trim()) && /\bState\b/i.test(l)
  );
  if (hwBgpIdx >= 0) {
    const headerTokens = lines[hwBgpIdx].trim().split(/\s+/);
    const stateIdx = headerTokens.findIndex((h) => /^State$/i.test(h));
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = hwBgpIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Total|BGP\s+local)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < headerTokens.length || !/^[0-9a-f:.]+$/i.test(parts[0])) continue;
      const cells = parts.slice(0, headerTokens.length);
      const st = stateIdx >= 0 ? cells[stateIdx] : '';
      const stLower = st.toLowerCase();
      const tone: CellTone =
        stLower === 'established'
          ? 'ok'
          : stLower.includes('idle') || stLower.includes('active')
          ? 'error'
          : 'warn';
      if (tone === 'error' || tone === 'warn') alertCount++;
      rows.push({
        cells,
        tone,
        statusCol: stateIdx >= 0 ? stateIdx : undefined,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_neighbors', headers: headerTokens, rows, alertCount };
    }
  }

  // 4. Cisco BGP `show ip bgp summary`
  const ciscoBgpIdx = lines.findIndex(
    (l) => /^Neighbor\s+V\s+AS\s+MsgRcvd\s+MsgSent\b/i.test(l.trim()) && /State\/PfxRcd/i.test(l)
  );
  if (ciscoBgpIdx >= 0) {
    const headers = ['Neighbor', 'V', 'AS', 'MsgRcvd', 'MsgSent', 'TblVer', 'InQ', 'OutQ', 'Up/Down', 'State/PfxRcd'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = ciscoBgpIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 10 || !/^[0-9a-f:.]+$/i.test(parts[0])) continue;
      const stateVal = parts.slice(9).join(' ');
      let tone: CellTone;
      if (/^\d+$/.test(stateVal)) {
        tone = 'ok';
      } else if (/\(Admin\)/i.test(stateVal)) {
        tone = 'muted';
      } else if (/Idle|Active/i.test(stateVal)) {
        tone = 'error';
        alertCount++;
      } else {
        tone = 'warn';
        alertCount++;
      }
      rows.push({
        cells: [...parts.slice(0, 9), stateVal],
        tone,
        statusCol: 9,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_neighbors', headers, rows, alertCount };
    }
  }

  return null;
}

function parseDockerImagesOutput(lines: string[]): StructuredOutputData | null {
  // 1. Classic Docker / Podman / nerdctl (`REPOSITORY  TAG  IMAGE ID  CREATED  SIZE`)
  const classicIdx = lines.findIndex(
    (l) => /^REPOSITORY\s+/i.test(l.trim()) && /\bTAG\b/i.test(l) && /IMAGE\s+ID/i.test(l)
  );
  if (classicIdx >= 0) {
    const parsed = parseFixedWidthTable(lines[classicIdx], lines.slice(classicIdx + 1));
    if (!parsed) return null;

    const repoIdx = parsed.headers.findIndex((h) => /^REPOSITORY$/i.test(h));
    const tagIdx = parsed.headers.findIndex((h) => /^TAG$/i.test(h));
    let alertCount = 0;

    const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
      const repo = repoIdx >= 0 ? cells[repoIdx] || '' : '';
      const tag = tagIdx >= 0 ? cells[tagIdx] || '' : '';
      const isDangling = repo === '<none>' || tag === '<none>';
      const tone: CellTone = isDangling ? 'warn' : 'ok';
      if (isDangling) alertCount++;
      return {
        cells,
        tone,
        statusCol: tagIdx >= 0 ? tagIdx : undefined,
      };
    });

    return { kind: 'docker_images', headers: parsed.headers, rows, alertCount };
  }

  // 2. Modern Docker CLI v28/v29 containerd image store (`IMAGE  ID  DISK USAGE  CONTENT SIZE  EXTRA`)
  const modernIdx = lines.findIndex(
    (l) =>
      /^IMAGE\s+ID\s+DISK\s+USAGE\b/i.test(l.trim()) ||
      (/^IMAGE\s+ID\s+/i.test(l.trim()) && /CONTENT\s+SIZE/i.test(l))
  );
  if (modernIdx >= 0) {
    const parsed = parseFixedWidthTable(lines[modernIdx], lines.slice(modernIdx + 1));
    if (!parsed) return null;

    const imgIdx = parsed.headers.findIndex((h) => /^IMAGE$/i.test(h));
    const idIdx = parsed.headers.findIndex((h) => /^ID$/i.test(h));
    const extraIdx = parsed.headers.findIndex((h) => /^EXTRA$/i.test(h));
    let alertCount = 0;

    const rows: StructuredRow[] = [];
    for (const cells of parsed.rawRows) {
      const image = imgIdx >= 0 ? cells[imgIdx] || '' : '';
      const idVal = idIdx >= 0 ? (cells[idIdx] || '').trim() : '';
      // Skip any non-row footer or legend lines (valid Docker IDs are hex digests)
      if (idIdx >= 0 && !/^(?:sha256:)?[0-9a-f]{6,}$/i.test(idVal)) continue;
      const extra = extraIdx >= 0 ? (cells[extraIdx] || '').trim() : '';
      const isDangling = image === '<none>' || image.startsWith('<none>:') || image.endsWith(':<none>');
      const inUse = /\bU\b/.test(extra);
      const tone: CellTone = isDangling ? 'warn' : inUse ? 'ok' : 'muted';
      if (isDangling) alertCount++;
      rows.push({
        cells,
        tone,
        statusCol: extraIdx >= 0 && extra && extra !== '—' ? extraIdx : undefined,
      });
    }

    if (rows.length === 0) return null;
    return { kind: 'docker_images', headers: parsed.headers, rows, alertCount };
  }

  return null;
}

function parseSwitchRouteOutput(lines: string[], cmdLower: string): StructuredOutputData | null {
  // 1. H3C Comware / Huawei VRP `display ip routing-table`
  const hwIdx = lines.findIndex(
    (l) => /^Destination\/Mask\s+Proto\s+Pre\b/i.test(l.trim()) && /\bNextHop\b/i.test(l)
  );
  if (hwIdx >= 0) {
    const headerLine = lines[hwIdx].trim();
    const hasFlags = /\bFlags\b/i.test(headerLine);
    const headers = hasFlags
      ? ['Destination/Mask', 'Proto', 'Pre', 'Cost', 'Flags', 'NextHop', 'Interface']
      : ['Destination/Mask', 'Proto', 'Pre', 'Cost', 'NextHop', 'Interface'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;

    for (let i = hwIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Summary|Total|Flags:|Routing Tables:)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (hasFlags && parts.length >= 7 && /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(parts[0])) {
        const proto = parts[1];
        const pl = proto.toLowerCase();
        const isBlackhole = /null0/i.test(parts[6]) || pl.includes('blackhole');
        const tone: CellTone = isBlackhole
          ? 'warn'
          : pl === 'direct'
          ? 'info'
          : 'ok';
        if (tone === 'warn') alertCount++;
        rows.push({
          cells: [parts[0], proto, parts[2], parts[3], parts[4], parts[5], parts[6]],
          tone,
          statusCol: 1,
        });
      } else if (!hasFlags && parts.length >= 6 && /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(parts[0])) {
        const proto = parts[1];
        const pl = proto.toLowerCase();
        const isBlackhole = /null0/i.test(parts[5]) || pl.includes('blackhole');
        const tone: CellTone = isBlackhole
          ? 'warn'
          : pl === 'direct'
          ? 'info'
          : 'ok';
        if (tone === 'warn') alertCount++;
        rows.push({
          cells: [parts[0], proto, parts[2], parts[3], parts[4], parts[5]],
          tone,
          statusCol: 1,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_route', headers, rows, alertCount };
    }
  }

  // 2. Linux `route -n`
  const routeNIdx = lines.findIndex(
    (l) => /^Destination\s+Gateway\s+Genmask\s+Flags\b/i.test(l.trim())
  );
  if (routeNIdx >= 0) {
    const headers = ['Destination', 'Gateway', 'Genmask', 'Flags', 'Metric', 'Interface'];
    const rows: StructuredRow[] = [];
    for (let i = routeNIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 8 || !IPV4_RE.test(parts[0])) continue;
      const flags = parts[3];
      const tone: CellTone = flags.includes('G') ? 'ok' : 'info';
      rows.push({
        cells: [parts[0], parts[1], parts[2], flags, parts[4], parts[7]],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_route', headers, rows, alertCount: 0 };
    }
  }

  // 3. Linux `ip route` / `ip r`
  const looksLikeIpRoute =
    (/\bip\b/.test(cmdLower) && /\b(?:r|ro|route)\b/.test(cmdLower)) ||
    lines.every((l) =>
      /^(?:default|\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?|blackhole|unreachable|prohibit|local|broadcast)\s+/.test(
        l.trim()
      )
    );
  if (looksLikeIpRoute) {
    const headers = ['Destination', 'NextHop / Via', 'Interface', 'Proto', 'Src / Metric'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      let dest = parts[0];
      let idx = 1;
      let routeType = '';
      if (/^(?:blackhole|unreachable|prohibit|local|broadcast)$/i.test(dest) && parts.length >= 2) {
        routeType = dest;
        dest = parts[1];
        idx = 2;
      }
      if (dest !== 'default' && !/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(dest)) continue;
      let via = '—';
      let dev = '—';
      let proto = routeType || '—';
      const extras: string[] = [];
      while (idx < parts.length) {
        const key = parts[idx];
        const val = parts[idx + 1];
        if (key === 'via' && val) {
          via = val;
          idx += 2;
        } else if (key === 'dev' && val) {
          dev = val;
          idx += 2;
        } else if (key === 'proto' && val) {
          proto = val;
          idx += 2;
        } else if ((key === 'src' || key === 'metric') && val) {
          extras.push(`${key} ${val}`);
          idx += 2;
        } else {
          idx += 1;
        }
      }
      if (via === '—' && dev === '—' && !routeType) continue;
      const isAlert = /^(?:blackhole|unreachable|prohibit)$/i.test(routeType);
      const tone: CellTone = isAlert ? 'warn' : dest === 'default' ? 'ok' : 'info';
      if (isAlert) alertCount++;
      rows.push({
        cells: [dest, via, dev, proto, extras.join(' · ') || '—'],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_route', headers, rows, alertCount };
    }
  }

  return null;
}

const LLDP_KNOWN_HEADER_RE =
  /System\s+Name|Local\s+Interface|Local\s+Intf|Chassis\s+ID|Port\s+ID|Neighbor\s+Dev|Neighbor\s+Intf|Exptime\(s\)|Holdtime|Capability/gi;

function parseSwitchLldpOutput(lines: string[]): StructuredOutputData | null {
  // 1. H3C `display lldp neighbor-information list` or Huawei `display lldp neighbor brief`
  const hwIdx = lines.findIndex((l) => {
    const t = l.trim();
    return (
      (/^System\s+Name\s+Local\s+Interface\b/i.test(t) && /\bPort\s+ID\b/i.test(t)) ||
      (/^Local\s+Interface\s+Chassis\s+ID\b/i.test(t) && /\bPort\s+ID\b/i.test(t)) ||
      (/^Local\s+Intf\s+Neighbor\s+Dev\b/i.test(t) && /\bNeighbor\s+Intf\b/i.test(t))
    );
  });
  if (hwIdx >= 0) {
    // Match known multi-word LLDP column headers explicitly so adjacent columns separated by a
    // single space (e.g. H3C `Local Interface Chassis ID`) never merge into one column.
    const headerLine = lines[hwIdx];
    const cols: Array<{ name: string; start: number }> = [];
    LLDP_KNOWN_HEADER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LLDP_KNOWN_HEADER_RE.exec(headerLine)) !== null) {
      cols.push({ name: m[0].replace(/\s+/g, ' ').trim(), start: m.index });
    }
    if (cols.length >= 3) {
      const headers = cols.map((c) => c.name);
      const rows: StructuredRow[] = [];
      for (let i = hwIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
        if (/^Total\b/i.test(trimmed)) break;
        const cells: string[] = [];
        for (let c = 0; c < cols.length; c++) {
          const start = cols[c].start;
          const end = c + 1 < cols.length ? cols[c + 1].start : line.length;
          const slice =
            start < line.length ? line.slice(start, Math.min(end, line.length)).trim() : '';
          cells.push(slice || '—');
        }
        if (cells.some((v) => v !== '—')) {
          rows.push({ cells, tone: 'ok' });
        }
      }
      if (rows.length > 0) {
        return { kind: 'switch_lldp', headers, rows, alertCount: 0 };
      }
    }
  }

  // 2. Cisco `show lldp neighbors` / `show cdp neighbors`
  const ciscoIdx = lines.findIndex(
    (l) => /^Device\s+ID\s+Local\s+Intrfce\b/i.test(l.trim()) && /\bPort\s+ID\b/i.test(l)
  );
  if (ciscoIdx >= 0) {
    const headers = ['Device ID', 'Local Interface', 'Holdtime', 'Capability', 'Port ID'];
    const rows: StructuredRow[] = [];
    for (let i = ciscoIdx + 1; i < lines.length; i++) {
      let trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^Total\s+(?:entries|cdp)/i.test(trimmed)) break;
      let parts = trimmed.split(/\s+/);
      // Cisco wraps long Device ID onto its own line before Local Intrfce on the next line
      if (parts.length === 1 && i + 1 < lines.length) {
        const nextTrim = lines[i + 1].trim();
        if (nextTrim && nextTrim.split(/\s+/).length >= 4) {
          trimmed = `${trimmed} ${nextTrim}`;
          parts = trimmed.split(/\s+/);
          i++;
        }
      }
      if (parts.length < 5) continue;
      const deviceId = parts[0];
      let localIf = parts[1];
      let idx = 2;
      if (/^[A-Za-z]+$/.test(localIf) && parts[idx] && /^\d/.test(parts[idx])) {
        localIf = `${localIf}${parts[idx]}`;
        idx++;
      }
      const hold = parts[idx] || '—';
      const portId = parts[parts.length - 1] || '—';
      const cap = parts.slice(idx + 1, parts.length - 1).join(' ') || '—';
      rows.push({
        cells: [deviceId, localIf, hold, cap, portId],
        tone: 'ok',
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_lldp', headers, rows, alertCount: 0 };
    }
  }

  return null;
}

/**
 * Pure detector & parser converting high-frequency DevOps & Network Switch command outputs
 * (`df -h`, `free -h`, `docker ps`, `kubectl get`, `ss`/`netstat`, `ps aux`/`ps -ef`,
 * `systemctl list-units`/`--failed`, `display/show interface brief`, `display/show vlan brief`)
 * into structured interactive card data. Returns `null` for non-matching outputs.
 */
export function parseStructuredCommandOutput(
  command: string | undefined,
  rawOutput: string
): StructuredOutputData | null {
  if (!rawOutput || rawOutput.length > 300_000) return null;
  const clean = stripTerminalEscapes(rawOutput, false).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 2 || lines.length > 1500) return null;

  const cmdLower = (command || '').trim().toLowerCase();

  // Order fast, unambiguous structural detectors first
  if (/\bdf\b/.test(cmdLower) || lines.some((l) => /^Filesystem\s+/i.test(l.trim()))) {
    const df = parseDfOutput(lines);
    if (df) return df;
  }
  if (/\bfree\b/.test(cmdLower) || lines.some((l) => /^Mem:\s+/i.test(l.trim()))) {
    const freeRes = parseFreeOutput(lines);
    if (freeRes) return freeRes;
  }
  if (
    /\b(docker|podman|nerdctl)\s+images?\b/.test(cmdLower) ||
    lines.some(
      (l) =>
        /^REPOSITORY\s+.*\bTAG\b.*IMAGE\s+ID/i.test(l.trim()) ||
        /^IMAGE\s+ID\s+DISK\s+USAGE\b/i.test(l.trim())
    )
  ) {
    const imgs = parseDockerImagesOutput(lines);
    if (imgs) return imgs;
  }
  if (
    /\b(docker|podman|nerdctl)\s+network\s+(?:ls|list)\b/.test(cmdLower) ||
    lines.some((l) => /^NETWORK\s+ID\s+NAME\s+DRIVER\b/i.test(l.trim()))
  ) {
    const nets = parseDockerNetworksOutput(lines);
    if (nets) return nets;
  }
  if (
    /\b(docker|podman|nerdctl)\s+volume\s+(?:ls|list)\b/.test(cmdLower) ||
    lines.some((l) => /^DRIVER\s+VOLUME\s+NAME\b/i.test(l.trim()))
  ) {
    const vols = parseDockerVolumesOutput(lines);
    if (vols) return vols;
  }
  if (
    /\b(docker|podman|nerdctl)\s+stats\b/.test(cmdLower) ||
    lines.some(
      (l) =>
        (/\bCONTAINER\s+ID\b/i.test(l) || /^NAME\s+/i.test(l.trim())) &&
        /\bCPU\s*%/i.test(l) &&
        /\bMEM\s*%/i.test(l)
    )
  ) {
    const stats = parseDockerStatsOutput(lines);
    if (stats) return stats;
  }
  if (
    /\b(docker|podman|nerdctl)\s+(?:compose\s+)?ps\b|\bdocker-compose\s+ps\b/.test(cmdLower) ||
    lines.some(
      (l) =>
        /CONTAINER\s+ID/i.test(l) ||
        (/^NAME\s+/i.test(l.trim()) && /\bIMAGE\b/i.test(l) && /\bSERVICE\b/i.test(l) && /\bSTATUS\b/i.test(l))
    )
  ) {
    const docker = parseDockerPsOutput(lines);
    if (docker) return docker;
  }
  if (
    /\bhelm\s+(?:list|ls)\b/.test(cmdLower) ||
    lines.some((l) => /^NAME\s+NAMESPACE\s+REVISION\b/i.test(l.trim()) && /\bCHART\b/i.test(l))
  ) {
    const helmRes = parseHelmReleasesOutput(lines);
    if (helmRes) return helmRes;
  }
  if (/\b(ss|netstat)\b/.test(cmdLower) || lines.some((l) => /\bNetid\b.*\bState\b/i.test(l))) {
    const sockets = parseSocketsOutput(lines);
    if (sockets) return sockets;
  }
  if (
    /\b(?:get-service|gsv)\b/i.test(cmdLower) ||
    lines.some((l) => /^Status\s+Name\s+DisplayName\b/i.test(l.trim()))
  ) {
    const winSvc = parseWinServicesOutput(lines);
    if (winSvc) return winSvc;
  }
  if (
    /\b(?:get-process|gps)\b/i.test(cmdLower) ||
    lines.some((l) => /\bHandles\b/i.test(l) && /\bWS\(K\)/i.test(l) && /\bProcessName\b/i.test(l))
  ) {
    const winProc = parseWinProcessesOutput(lines);
    if (winProc) return winProc;
  }
  if (
    /\b(?:kubectl|oc|k3s)\s+top\b/.test(cmdLower) ||
    lines.some((l) => /^(?:NAMESPACE\s+)?NAME\s+CPU\(cores\)\s+/i.test(l.trim()) && /MEMORY\(bytes\)/i.test(l))
  ) {
    const kTop = parseKubeTopOutput(lines);
    if (kTop) return kTop;
  }
  if (
    /\b(?:findmnt|mount)\b/.test(cmdLower) ||
    lines.some((l) => /^TARGET\s+SOURCE\s+FSTYPE\b/i.test(l.trim()))
  ) {
    const mnt = parseMountPointsOutput(lines);
    if (mnt) return mnt;
  }
  if (
    /\bsystemctl\b/.test(cmdLower) ||
    lines.some(
      (l) =>
        /^UNIT\s+LOAD\s+ACTIVE\s+SUB\b/i.test(l.trim()) ||
        /^NEXT\s+LEFT\s+LAST\s+PASSED\s+UNIT\b/i.test(l.trim())
    )
  ) {
    const sys = parseSystemctlOutput(lines);
    if (sys) return sys;
  }
  if (
    /\bps\b/.test(cmdLower) ||
    lines.some((l) => /^(?:USER\s+PID\s+%CPU|UID\s+PID\s+PPID\s+C)\b/i.test(l.trim()))
  ) {
    const ps = parsePsOutput(lines);
    if (ps) return ps;
  }
  if (
    /\blsblk\b/.test(cmdLower) ||
    lines.some((l) => /^NAME\s+(?:MAJ:MIN|FSTYPE)\b/i.test(l.trim()))
  ) {
    const blk = parseLsblkOutput(lines);
    if (blk) return blk;
  }
  if (
    /\b(?:lldp|cdp)\b/i.test(cmdLower) ||
    lines.some((l) =>
      /^(?:System\s+Name\s+Local\s+Interface|Local\s+Interface\s+Chassis\s+ID|Local\s+Intf\s+Neighbor\s+Dev|Device\s+ID\s+Local\s+Intrfce)\b/i.test(
        l.trim()
      )
    )
  ) {
    const lldp = parseSwitchLldpOutput(lines);
    if (lldp) return lldp;
  }
  if (
    /\b(?:routing-table|route)\b|\bip\s+r\b/i.test(cmdLower) ||
    lines.some((l) =>
      /^(?:Destination\/Mask\s+Proto\s+Pre|Destination\s+Gateway\s+Genmask\s+Flags)\b/i.test(
        l.trim()
      )
    )
  ) {
    const routeRes = parseSwitchRouteOutput(lines, cmdLower);
    if (routeRes) return routeRes;
  }
  if (
    /\b(?:ospf|bgp)\b/i.test(cmdLower) ||
    lines.some((l) =>
      /^(?:Area\s+Id\s+Interface\s+Neighbor\s+id|Neighbor\s+ID\s+Pri\s+State|Peer\s+(?:V\s+)?AS\s+MsgRcvd|Neighbor\s+V\s+AS\s+MsgRcvd)\b/i.test(
        l.trim()
      )
    )
  ) {
    const swNeigh = parseSwitchNeighborsOutput(lines);
    if (swNeigh) return swNeigh;
  }
  if (
    /\b(?:dis|display|sh|show)\b.*\barp\b|\barp\b|\bip\s+(?:n|neigh|neighbor|neighbour)\b/i.test(
      cmdLower
    ) ||
    lines.some(
      (l) =>
        /^(?:IP\s+address\s+MAC\s+address|Protocol\s+Address\s+Age|Address\s+HWtype\s+HWaddress)\b/i.test(
          l.trim()
        ) ||
        /^[0-9a-f:.]+\s+dev\s+\S+\s+(?:lladdr\s+\S+\s+)?(?:REACHABLE|STALE|DELAY|PROBE|FAILED|INCOMPLETE|PERMANENT)\b/i.test(
          l.trim()
        )
    )
  ) {
    const swArp = parseSwitchArpOutput(lines);
    if (swArp) return swArp;
  }
  if (
    /\bip\b/.test(cmdLower) ||
    lines.some((l) => /^\d+:\s+[^:\s]+:\s+<[^>]*>/.test(l.trim()))
  ) {
    const ipRes = parseIpAddrOutput(lines, cmdLower);
    if (ipRes) return ipRes;
  }
  if (
    /\b(dis|display|sh|show)\b.*\bmac/i.test(cmdLower) ||
    lines.some((l) => /^(?:MAC\s+Address\s+|Vlan\s+Mac\s+Address\s+)/i.test(l.trim()))
  ) {
    const swMac = parseSwitchMacOutput(lines);
    if (swMac) return swMac;
  }
  if (
    /\b(dis|display|sh|show)\b.*\bint/i.test(cmdLower) ||
    lines.some((l) => /^Interface\s+/i.test(l.trim()))
  ) {
    const swIf = parseSwitchInterfaceBriefOutput(lines);
    if (swIf) return swIf;
  }
  if (
    /\b(dis|display|sh|show)\b.*\bvlan/i.test(cmdLower) ||
    lines.some((l) => /^(?:VLAN\s+(?:Name|ID)|VID\s+(?:Type|Status))\b/i.test(l.trim()))
  ) {
    const swVlan = parseSwitchVlanOutput(lines, cmdLower);
    if (swVlan) return swVlan;
  }
  const k8s = parseKubectlGetOutput(lines, cmdLower);
  if (k8s) return k8s;

  const sqlTable = parseSqlAsciiTableOutput(lines);
  if (sqlTable) return sqlTable;

  return null;
}

const ASCII_BOX_BORDER_RE = /^\+(?:-+\+)+$/;
const UNICODE_BOX_BORDER_RE = /^[┌├└](?:─+[┬┼┴])*─+[┐┤┘]$/;
const PSQL_SEP_RE = /^-+(?:\+-+)+$/;
const UNICODE_PSQL_SEP_RE = /^─+(?:┼─+)+$/;

function splitBoxRow(line: string): string[] | null {
  const trimmed = line.trim();
  const delim = trimmed.startsWith('|') && trimmed.endsWith('|')
    ? '|'
    : trimmed.startsWith('│') && trimmed.endsWith('│')
    ? '│'
    : null;
  if (!delim) return null;
  return trimmed
    .slice(1, -1)
    .split(delim)
    .map((c) => c.trim());
}

/**
 * Parses SQL & CLI tabular outputs from MySQL/MariaDB/ClickHouse/SQLite box tables (`+---+---+`)
 * and PostgreSQL `psql` pipe tables (`col1 | col2` over `---+---`), including multi-line `psql`
 * continuation rows (e.g. `\l` Access privileges).
 */
function parseSqlAsciiTableOutput(lines: string[]): StructuredOutputData | null {
  // 1. MySQL / MariaDB / ClickHouse / SQLite ASCII or Unicode box table
  for (let i = 0; i + 3 < lines.length; i++) {
    const top = lines[i].trim();
    if (!ASCII_BOX_BORDER_RE.test(top) && !UNICODE_BOX_BORDER_RE.test(top)) continue;
    const headerCells = splitBoxRow(lines[i + 1]);
    const mid = lines[i + 2].trim();
    if (!headerCells || headerCells.length === 0) continue;
    if (!ASCII_BOX_BORDER_RE.test(mid) && !UNICODE_BOX_BORDER_RE.test(mid)) continue;
    if (headerCells.some((h) => !h)) continue;

    const colCount = headerCells.length;
    const rows: StructuredRow[] = [];
    for (let j = i + 3; j < lines.length; j++) {
      const t = lines[j].trim();
      if (ASCII_BOX_BORDER_RE.test(t) || UNICODE_BOX_BORDER_RE.test(t)) {
        break;
      }
      const cells = splitBoxRow(lines[j]);
      if (!cells) break;
      if (cells.length === colCount) {
        rows.push({
          cells: cells.map((c) => (c === '' ? '—' : c)),
          tone: 'default',
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'sql_table', headers: headerCells, rows, alertCount: 0 };
    }
  }

  // 2. PostgreSQL `psql` / DuckDB pipe table (`col1 | col2` followed by `-----+-----`)
  for (let i = 1; i + 1 < lines.length; i++) {
    const sep = lines[i].trim();
    const isAsciiSep = PSQL_SEP_RE.test(sep);
    const isUnicodeSep = !isAsciiSep && UNICODE_PSQL_SEP_RE.test(sep);
    if (!isAsciiSep && !isUnicodeSep) continue;

    const delim = isUnicodeSep ? '│' : '|';
    const headerLine = lines[i - 1];
    if (!headerLine.includes(delim)) continue;
    const headers = headerLine.split(delim).map((h) => h.trim());
    if (headers.length < 2 || headers.some((h) => !h)) continue;

    const colCount = headers.length;
    const rows: StructuredRow[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const raw = lines[j];
      const trimmed = raw.trim();
      if (!trimmed || /^\(\d+\s+rows?\)$/i.test(trimmed)) break;
      if (!raw.includes(delim)) break;
      const parts = raw.split(delim).map((c) => c.trim());
      if (parts.length !== colCount) break;

      // Merge wrapped `psql` continuation rows (e.g. `\l` Access privileges spanning multiple lines)
      const isContinuation =
        rows.length > 0 &&
        parts.slice(0, colCount - 1).every((c) => c === '') &&
        parts[colCount - 1] !== '';
      if (isContinuation) {
        const prev = rows[rows.length - 1];
        const prevLast = (prev.cells[colCount - 1] || '').replace(/\s*\+$/, '').trim();
        prev.cells[colCount - 1] =
          prevLast && prevLast !== '—' ? `${prevLast}; ${parts[colCount - 1]}` : parts[colCount - 1];
        continue;
      }

      rows.push({
        cells: parts.map((c) => (c === '' ? '—' : c)),
        tone: 'default',
      });
    }
    if (rows.length > 0) {
      return { kind: 'sql_table', headers, rows, alertCount: 0 };
    }
  }

  return null;
}

export type StructuredActionLabelKey =
  | 'structured_action_logs'
  | 'structured_action_shell'
  | 'structured_action_inspect'
  | 'structured_action_history'
  | 'structured_action_top_space'
  | 'structured_action_describe'
  | 'structured_action_detail'
  | 'structured_action_vlan_detail'
  | 'structured_action_process'
  | 'structured_action_status'
  | 'structured_action_open_files';

export interface StructuredRowAction {
  id: string;
  labelKey: StructuredActionLabelKey;
  command: string;
  /** 'run' executes safe read-only diagnostics immediately; 'fill' prefills the input bar for review. */
  mode: 'run' | 'fill';
}

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9_.:/@+-]+$/;
const PSEUDO_MOUNT_PATHS = new Set(['/dev', '/dev/shm', '/proc', '/sys', '/run', '/sys/fs/cgroup']);

function isSafeIdentifier(val: string | undefined): val is string {
  return Boolean(val && val !== '—' && SAFE_IDENTIFIER_RE.test(val) && !val.startsWith('-'));
}

function isSafeMountPath(val: string | undefined): val is string {
  if (!val || val === '—' || !val.startsWith('/')) return false;
  if (PSEUDO_MOUNT_PATHS.has(val) || val.startsWith('/run/') || val.startsWith('/sys/')) return false;
  // Reject control chars or shell expansion characters
  return !/[\r\n\t$`|;&><]/.test(val);
}

/**
 * Generates safe, context-aware one-click row actions for a parsed structured card row.
 * Read-only diagnostic queries use `mode: 'run'`; interactive shells or mutating actions
 * strictly use `mode: 'fill'` so the user reviews them before pressing Enter.
 */
export function buildStructuredRowActions(
  data: StructuredOutputData,
  row: StructuredRow,
  originalCommand?: string
): StructuredRowAction[] {
  const cmdLower = (originalCommand || '').trim().toLowerCase();

  if (data.kind === 'docker_ps') {
    const nameIdx = data.headers.findIndex((h) => /^NAMES?$/i.test(h));
    const idIdx = data.headers.findIndex((h) => /CONTAINER\s+ID/i.test(h));
    const rawTarget =
      (nameIdx >= 0 ? row.cells[nameIdx] : '') || (idIdx >= 0 ? row.cells[idIdx] : '');
    const target = rawTarget.split(',')[0].trim();
    if (!isSafeIdentifier(target)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    const actions: StructuredRowAction[] = [
      {
        id: 'logs',
        labelKey: 'structured_action_logs',
        command: `${bin} logs --tail 100 ${target}`,
        mode: 'run',
      },
    ];
    if (row.tone === 'ok') {
      actions.push({
        id: 'shell',
        labelKey: 'structured_action_shell',
        command: `${bin} exec -it ${target} sh`,
        mode: 'fill',
      });
    } else {
      actions.push({
        id: 'inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} inspect ${target}`,
        mode: 'run',
      });
    }
    return actions;
  }

  if (data.kind === 'df') {
    const mountIdx = data.headers.findIndex((h) => /Mounted on/i.test(h));
    const mount = mountIdx >= 0 ? row.cells[mountIdx]?.trim() : '';
    if (!isSafeMountPath(mount)) return [];
    const quoted = `'${mount.replace(/'/g, "'\\''")}'`;
    return [
      {
        id: 'top-space',
        labelKey: 'structured_action_top_space',
        command: `du -xh --max-depth=1 ${quoted} 2>/dev/null | sort -hr | head -n 20`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'kubectl') {
    const nsIdx = data.headers.findIndex((h) => /^NAMESPACE$/i.test(h));
    const nameIdx = data.headers.findIndex((h) => /^NAME$/i.test(h));
    const name = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!isSafeIdentifier(name)) return [];
    const ns = nsIdx >= 0 ? row.cells[nsIdx]?.trim() : '';
    const nsArg = isSafeIdentifier(ns) ? `-n ${ns} ` : '';
    const hasRestarts = data.headers.some((h) => /^RESTARTS$/i.test(h));
    const hasRoles = data.headers.some((h) => /^ROLES$/i.test(h));
    const hasClusterIp = data.headers.some((h) => /^CLUSTER-IP$/i.test(h));

    if (hasRestarts || /\b(po|pod|pods)\b/.test(cmdLower)) {
      return [
        {
          id: 'logs',
          labelKey: 'structured_action_logs',
          command: `kubectl logs --tail=100 ${nsArg}${name}`,
          mode: 'run',
        },
        {
          id: 'describe',
          labelKey: 'structured_action_describe',
          command: `kubectl describe pod ${nsArg}${name}`,
          mode: 'run',
        },
      ];
    }
    if (hasRoles) {
      return [
        {
          id: 'describe',
          labelKey: 'structured_action_describe',
          command: `kubectl describe node ${name}`,
          mode: 'run',
        },
      ];
    }
    if (hasClusterIp) {
      return [
        {
          id: 'describe',
          labelKey: 'structured_action_describe',
          command: `kubectl describe svc ${nsArg}${name}`,
          mode: 'run',
        },
      ];
    }
    return [];
  }

  if (data.kind === 'sockets') {
    const lastHeader = data.headers[data.headers.length - 1] || '';
    const isWinPidCol = /^PID$/i.test(lastHeader);
    const procCell = row.cells[row.cells.length - 1] || '';
    if (isWinPidCol && /^\d+$/.test(procCell.trim()) && procCell.trim() !== '0') {
      return [
        {
          id: 'proc',
          labelKey: 'structured_action_process',
          command: `Get-Process -Id ${procCell.trim()} | Format-Table Id,ProcessName,CPU,WorkingSet -AutoSize`,
          mode: 'run',
        },
      ];
    }
    const pidMatch = procCell.match(/pid=(\d+)/i) || procCell.match(/^(\d+)\//);
    if (pidMatch && pidMatch[1]) {
      return [
        {
          id: 'proc',
          labelKey: 'structured_action_process',
          command: `ps -fp ${pidMatch[1]}`,
          mode: 'run',
        },
      ];
    }
    const localIdx = data.headers.findIndex((h) => /Local Address/i.test(h));
    const localCell = localIdx >= 0 ? row.cells[localIdx] || '' : '';
    const portMatch = localCell.match(/:(\d+)$/);
    if (portMatch && portMatch[1] && !isWinPidCol) {
      return [
        {
          id: 'port',
          labelKey: 'structured_action_process',
          command: `ss -tunap | grep ':${portMatch[1]}\\b'`,
          mode: 'run',
        },
      ];
    }
    return [];
  }

  if (data.kind === 'switch_if') {
    const iface = row.cells[0]?.trim();
    if (!isSafeIdentifier(iface)) return [];
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) ||
      data.headers.some((h) => /IP-Address/i.test(h));
    const detailCmd = isCisco ? `show interface ${iface}` : `display interface ${iface}`;
    return [
      {
        id: 'detail',
        labelKey: 'structured_action_detail',
        command: detailCmd,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'switch_vlan') {
    const vid = row.cells[0]?.trim();
    if (!vid || !/^\d{1,4}$/.test(vid)) return [];
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) ||
      data.headers.some((h) => /^VLAN$/i.test(h));
    return [
      {
        id: 'vlan-detail',
        labelKey: 'structured_action_vlan_detail',
        command: isCisco ? `show vlan id ${vid}` : `display vlan ${vid}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'ps') {
    const pidIdx = data.headers.findIndex((h) => /^PID$/i.test(h));
    const pid = pidIdx >= 0 ? row.cells[pidIdx]?.trim() : '';
    if (!pid || !/^\d+$/.test(pid)) return [];
    return [
      {
        id: 'proc-detail',
        labelKey: 'structured_action_process',
        command: `ps -fp ${pid} -o pid,ppid,user,%cpu,%mem,etime,cmd`,
        mode: 'run',
      },
      {
        id: 'open-files',
        labelKey: 'structured_action_open_files',
        command: `lsof -p ${pid} 2>/dev/null | head -n 40`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'systemctl') {
    const unitIdx = data.headers.findIndex((h) => /^UNIT$/i.test(h));
    const unit = (unitIdx >= 0 ? row.cells[unitIdx] : row.cells[0])?.trim();
    if (!isSafeIdentifier(unit) || unit.includes('…') || unit.endsWith('...')) return [];
    return [
      {
        id: 'status',
        labelKey: 'structured_action_status',
        command: `systemctl status ${unit} --no-pager -l`,
        mode: 'run',
      },
      {
        id: 'logs',
        labelKey: 'structured_action_logs',
        command: `journalctl -u ${unit} -n 80 --no-pager`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'win_services') {
    const nameIdx = data.headers.findIndex((h) => /^Name$/i.test(h));
    const svcName = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!svcName || svcName === '—' || !/^[A-Za-z0-9_.:/@ +-]+$/.test(svcName) || svcName.startsWith('-')) {
      return [];
    }
    return [
      {
        id: 'win-svc-detail',
        labelKey: 'structured_action_detail',
        command: `Get-Service -Name '${svcName}' | Format-List Name,DisplayName,Status,StartType,DependentServices`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'ip_addr') {
    const rawIface = row.cells[0]?.trim() || '';
    const iface = rawIface.split('@')[0];
    if (!isSafeIdentifier(iface)) return [];
    return [
      {
        id: 'ip-stats',
        labelKey: 'structured_action_detail',
        command: `ip -s addr show dev ${iface}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'lsblk') {
    const mountIdx = data.headers.findIndex((h) => /^MOUNTPOINTS?$/i.test(h));
    const mount = mountIdx >= 0 ? row.cells[mountIdx]?.trim() : '';
    if (isSafeMountPath(mount)) {
      const quoted = `'${mount.replace(/'/g, "'\\''")}'`;
      return [
        {
          id: 'top-space',
          labelKey: 'structured_action_top_space',
          command: `du -xh --max-depth=1 ${quoted} 2>/dev/null | sort -hr | head -n 20`,
          mode: 'run',
        },
      ];
    }
    const typeIdx = data.headers.findIndex((h) => /^TYPE$/i.test(h));
    const devType = typeIdx >= 0 ? (row.cells[typeIdx] || '').toLowerCase() : '';
    const devName = (row.cells[0] || '').replace(/^[\s│├└─|`+-]+/, '').trim();
    if (devType === 'disk' && isSafeIdentifier(devName)) {
      return [
        {
          id: 'blk-inspect',
          labelKey: 'structured_action_inspect',
          command: `lsblk -f /dev/${devName}`,
          mode: 'run',
        },
      ];
    }
    return [];
  }

  if (data.kind === 'switch_mac') {
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) || data.headers.some((h) => /^VLAN$/i.test(h));
    const portIdx = data.headers.findIndex((h) => /^(?:Port|Ports|Learned-From)$/i.test(h));
    const vlanIdx = data.headers.findIndex((h) => /^VLAN/i.test(h));
    const port = portIdx >= 0 ? row.cells[portIdx]?.trim() : '';
    const rawVlan = vlanIdx >= 0 ? row.cells[vlanIdx]?.trim() : '';
    const vid = rawVlan.split('/')[0].trim();
    const actions: StructuredRowAction[] = [];
    if (isSafeIdentifier(port) && !/^(?:CPU|Drop|Router)$/i.test(port)) {
      actions.push({
        id: 'mac-if',
        labelKey: 'structured_action_detail',
        command: isCisco ? `show interface ${port}` : `display interface ${port}`,
        mode: 'run',
      });
    }
    if (/^\d{1,4}$/.test(vid)) {
      actions.push({
        id: 'mac-vlan',
        labelKey: 'structured_action_vlan_detail',
        command: isCisco ? `show vlan id ${vid}` : `display vlan ${vid}`,
        mode: 'run',
      });
    }
    return actions;
  }

  if (data.kind === 'switch_arp') {
    const ifIdx = data.headers.findIndex((h) => /^Interface$/i.test(h));
    const iface = ifIdx >= 0 ? row.cells[ifIdx]?.trim() : '';
    if (!isSafeIdentifier(iface)) return [];
    const isLinuxArp = data.headers.includes('HWaddress') || data.headers.includes('State');
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) || data.headers.includes('Protocol');
    return [
      {
        id: 'arp-if',
        labelKey: 'structured_action_detail',
        command: isLinuxArp
          ? `ip -s addr show dev ${iface}`
          : isCisco
          ? `show interface ${iface}`
          : `display interface ${iface}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'docker_images') {
    const idIdx = data.headers.findIndex((h) => /^(?:IMAGE\s+ID|ID)$/i.test(h));
    const imageIdx = data.headers.findIndex((h) => /^IMAGE$/i.test(h));
    const repoIdx = data.headers.findIndex((h) => /^REPOSITORY$/i.test(h));
    const tagIdx = data.headers.findIndex((h) => /^TAG$/i.test(h));
    const modernImage = imageIdx >= 0 ? row.cells[imageIdx]?.trim() : '';
    const repo = repoIdx >= 0 ? row.cells[repoIdx]?.trim() : '';
    const tag = tagIdx >= 0 ? row.cells[tagIdx]?.trim() : '';
    const imgId = idIdx >= 0 ? row.cells[idIdx]?.trim() : '';
    const ref =
      modernImage && !modernImage.includes('<none>')
        ? modernImage
        : repo && repo !== '<none>' && tag && tag !== '<none>'
        ? `${repo}:${tag}`
        : imgId;
    if (!isSafeIdentifier(ref)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    return [
      {
        id: 'img-inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} image inspect ${ref}`,
        mode: 'run',
      },
      {
        id: 'img-history',
        labelKey: 'structured_action_history',
        command: `${bin} history ${ref}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'switch_route') {
    const ifIdx = data.headers.findIndex((h) => /^Interface$/i.test(h));
    const iface = ifIdx >= 0 ? row.cells[ifIdx]?.trim() : '';
    if (!isSafeIdentifier(iface)) return [];
    const isSwitchRoute = data.headers.includes('Destination/Mask');
    return [
      {
        id: 'route-if',
        labelKey: 'structured_action_detail',
        command: isSwitchRoute
          ? `display interface ${iface}`
          : `ip -s addr show dev ${iface}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'switch_lldp') {
    const localIdx = data.headers.findIndex((h) => /^Local\s+Int/i.test(h));
    const localIf = localIdx >= 0 ? row.cells[localIdx]?.trim() : '';
    if (!isSafeIdentifier(localIf)) return [];
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) || data.headers.includes('Device ID');
    return [
      {
        id: 'lldp-if',
        labelKey: 'structured_action_detail',
        command: isCisco ? `show interface ${localIf}` : `display interface ${localIf}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'docker_stats') {
    const nameIdx = data.headers.findIndex((h) => /^NAMES?$/i.test(h));
    const idIdx = data.headers.findIndex((h) => /CONTAINER\s+ID/i.test(h));
    const target = (
      (nameIdx >= 0 ? row.cells[nameIdx] : '') ||
      (idIdx >= 0 ? row.cells[idIdx] : '')
    ).trim();
    if (!isSafeIdentifier(target)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    return [
      {
        id: 'stats-logs',
        labelKey: 'structured_action_logs',
        command: `${bin} logs --tail 100 ${target}`,
        mode: 'run',
      },
      {
        id: 'stats-inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} inspect ${target}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'helm_releases') {
    const nameIdx = data.headers.findIndex((h) => /^NAME$/i.test(h));
    const nsIdx = data.headers.findIndex((h) => /^NAMESPACE$/i.test(h));
    const name = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!isSafeIdentifier(name)) return [];
    const ns = nsIdx >= 0 ? row.cells[nsIdx]?.trim() : '';
    const nsArg = isSafeIdentifier(ns) ? ` -n ${ns}` : '';
    return [
      {
        id: 'helm-status',
        labelKey: 'structured_action_status',
        command: `helm status ${name}${nsArg}`,
        mode: 'run',
      },
      {
        id: 'helm-history',
        labelKey: 'structured_action_history',
        command: `helm history ${name}${nsArg}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'switch_neighbors') {
    const ifIdx = data.headers.findIndex((h) => /^Interface$/i.test(h));
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) ||
      data.headers.includes('Pri') ||
      data.headers.includes('State/PfxRcd');
    if (ifIdx >= 0) {
      const iface = row.cells[ifIdx]?.trim();
      if (!isSafeIdentifier(iface)) return [];
      return [
        {
          id: 'neigh-if',
          labelKey: 'structured_action_detail',
          command: isCisco ? `show interface ${iface}` : `display interface ${iface}`,
          mode: 'run',
        },
      ];
    }
    const peerIdx = data.headers.findIndex((h) => /^(?:Peer|Neighbor)$/i.test(h));
    const peer = peerIdx >= 0 ? row.cells[peerIdx]?.trim() : '';
    if (!isSafeIdentifier(peer)) return [];
    return [
      {
        id: 'bgp-peer',
        labelKey: 'structured_action_detail',
        command: isCisco
          ? `show ip bgp neighbors ${peer}`
          : `display bgp peer ${peer} verbose`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'docker_networks') {
    const nameIdx = data.headers.findIndex((h) => /^NAME$/i.test(h));
    const idIdx = data.headers.findIndex((h) => /NETWORK\s+ID/i.test(h));
    const target = ((nameIdx >= 0 ? row.cells[nameIdx] : '') || (idIdx >= 0 ? row.cells[idIdx] : '')).trim();
    if (!isSafeIdentifier(target)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    return [
      {
        id: 'net-inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} network inspect ${target}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'docker_volumes') {
    const nameIdx = data.headers.findIndex((h) => /VOLUME\s+NAME/i.test(h));
    const target = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!isSafeIdentifier(target)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    return [
      {
        id: 'vol-inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} volume inspect ${target}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'win_processes') {
    const idIdx = data.headers.findIndex((h) => /^Id$/i.test(h));
    const pid = idIdx >= 0 ? row.cells[idIdx]?.trim() : '';
    if (!pid || !/^\d+$/.test(pid) || pid === '0') return [];
    return [
      {
        id: 'win-proc-detail',
        labelKey: 'structured_action_process',
        command: `Get-Process -Id ${pid} | Format-List Id,ProcessName,Path,CPU,WorkingSet64,StartTime`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'kube_top') {
    const nsIdx = data.headers.findIndex((h) => /^NAMESPACE$/i.test(h));
    const nameIdx = data.headers.findIndex((h) => /^NAME$/i.test(h));
    const name = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!isSafeIdentifier(name)) return [];
    const isNode = data.headers.some((h) => /^CPU%$/i.test(h)) || /\b(no|node|nodes)\b/.test(cmdLower);
    if (isNode) {
      return [
        {
          id: 'ktop-node-desc',
          labelKey: 'structured_action_describe',
          command: `kubectl describe node ${name}`,
          mode: 'run',
        },
      ];
    }
    const ns = nsIdx >= 0 ? row.cells[nsIdx]?.trim() : '';
    const nsArg = isSafeIdentifier(ns) ? `-n ${ns} ` : '';
    return [
      {
        id: 'ktop-pod-logs',
        labelKey: 'structured_action_logs',
        command: `kubectl logs --tail=100 ${nsArg}${name}`,
        mode: 'run',
      },
      {
        id: 'ktop-pod-desc',
        labelKey: 'structured_action_describe',
        command: `kubectl describe pod ${nsArg}${name}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'mount_points') {
    const targetIdx = data.headers.findIndex((h) => /^TARGET$/i.test(h));
    const rawTarget = (targetIdx >= 0 ? row.cells[targetIdx] : row.cells[0]) || '';
    const cleanTarget = rawTarget.replace(/^[\s│├└─|`+-]+/, '').trim();
    if (!isSafeMountPath(cleanTarget)) return [];
    const quoted = `'${cleanTarget.replace(/'/g, "'\\''")}'`;
    return [
      {
        id: 'mnt-top-space',
        labelKey: 'structured_action_top_space',
        command: `du -xh --max-depth=1 ${quoted} 2>/dev/null | sort -hr | head -n 20`,
        mode: 'run',
      },
    ];
  }

  return [];
}
