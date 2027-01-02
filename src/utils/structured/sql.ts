/**
 * SQL / database ASCII box (+---+) and PostgreSQL psql pipe table structured parser.
 */

import type { StructuredOutputData, StructuredRow } from './types';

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
export function parseSqlAsciiTableOutput(lines: string[]): StructuredOutputData | null {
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
          rawCells: cells,
          tone: 'default',
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'sql_table', headers: headerCells, rows, sqlTableFormat: 'box', alertCount: 0 };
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
        const merged =
          prevLast && prevLast !== '—' ? `${prevLast}; ${parts[colCount - 1]}` : parts[colCount - 1];
        prev.cells[colCount - 1] = merged;
        if (prev.rawCells) {
          prev.rawCells[colCount - 1] = merged;
        }
        continue;
      }

      rows.push({
        cells: parts.map((c) => (c === '' ? '—' : c)),
        rawCells: parts,
        tone: 'default',
      });
    }
    if (rows.length > 0) {
      return { kind: 'sql_table', headers, rows, sqlTableFormat: 'psql', alertCount: 0 };
    }
  }

  return null;
}
