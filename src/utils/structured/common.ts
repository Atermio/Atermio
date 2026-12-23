/**
 * Shared numeric/size comparators, CSV exporter, fixed-width table parsers, and common regexes.
 */

import type { CellTone, StructuredCardKind, StructuredRow } from './types';

/**
 * Parses human-readable byte sizes such as `16Gi`, `512M`, `1.4T`, `8064.0`, `256KiB` into numeric bytes
 * for accurate utilization bar percentages.
 */
export function parseHumanSizeToBytes(raw: string): number | null {
  const cleaned = raw.trim().replace(/,/g, '');
  const m = cleaned.match(/^(\d+(?:\.\d+)?)\s*(?:([kmgtpe]i?b?|bi?))?$/i);
  if (!m) return null;
  const val = parseFloat(m[1]);
  if (Number.isNaN(val)) return null;
  const unit = (m[2] || '').toLowerCase();
  if (!unit || unit === 'b' || unit === 'bi') return val;
  if (unit.startsWith('k')) return val * 1024;
  if (unit.startsWith('m')) return val * 1024 ** 2;
  if (unit.startsWith('g')) return val * 1024 ** 3;
  if (unit.startsWith('t')) return val * 1024 ** 4;
  if (unit.startsWith('p')) return val * 1024 ** 5;
  if (unit.startsWith('e')) return val * 1024 ** 6;
  return val;
}

const HUMAN_SIZE_WITH_UNIT_RE = /^(\d+(?:\.\d+)?)\s*(?:[kmgtpe]i?b?|bi?)$/i;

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

export function usagePercentToTone(pct: number): CellTone {
  if (pct >= 90) return 'error';
  if (pct >= 75) return 'warn';
  return 'ok';
}

export function parseFixedWidthColumns(headerLine: string): Array<{ name: string; start: number }> {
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
export function parseFixedWidthTable(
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

export const MAC_TOKEN_RE =
  /^(?:[0-9a-f]{4}[-.][0-9a-f]{4}[-.][0-9a-f]{4}|[0-9a-f]{2}(?::[0-9a-f]{2}){5})$/i;

export const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
