/**
 * Safe SQL Smart Table inline-edit analyzer and dialect-aware UPDATE generator.
 *
 * Strictly limits inline editing to single-table SELECT outputs without JOINs,
 * aggregations, subqueries, or paged truncation, and always produces reviewable,
 * properly escaped UPDATE statements with explicit WHERE predicates.
 */

import type { StructuredRow } from './types';
import { parseSqlAsciiTableOutput } from './sql';

export type SqlEditDialect =
  | 'mysql'
  | 'postgres'
  | 'sqlite'
  | 'oracle'
  | 'sqlserver'
  | 'clickhouse'
  | 'duckdb'
  | 'generic';

export type SqlEditBlockReason =
  | 'no_command'
  | 'pager_partial'
  | 'not_select'
  | 'multi_statement'
  | 'join_query'
  | 'aggregate_or_group'
  | 'union_or_subquery'
  | 'no_table_found'
  | 'duplicate_headers';

export type SqlUpdateWarning =
  | 'non_unique_key'
  | 'null_in_key'
  | 'ambiguous_empty_key'
  | 'partial_delete_backup';

export type SqlColumnCategory = 'numeric' | 'boolean' | 'string';

export interface SqlColumnSchema {
  name: string;
  rawType: string;
  category: SqlColumnCategory;
  isPrimaryKey: boolean;
  nullable: boolean;
  autoIncrement: boolean;
  hasDefault: boolean;
}

export interface SqlTableSchemaMetadata {
  tableDisplay: string;
  dialect: SqlEditDialect;
  /** Column metadata keyed by lowercase column name. */
  columns: Record<string, SqlColumnSchema>;
  /** Ordered primary-key column names discovered from the database. */
  primaryKeyColumns: string[];
}

export interface SqlCellValue {
  value: string;
  isNull: boolean;
  /** True when CLI output renders empty string identically to NULL (e.g. default `psql`). */
  ambiguousEmptyNull?: boolean;
}

export interface SqlCellEdit {
  value: string;
  isNull: boolean;
}

export interface SqlEditTargetInfo {
  editable: boolean;
  reason?: SqlEditBlockReason;
  /** Unquoted table identifier segments (e.g. `['public', 'users']` or `['users']`). */
  tableParts?: string[];
  /** Human-readable table name (e.g. `public.users`). */
  tableDisplay?: string;
  /** True when the SELECT projection is `*` or `alias.*` (all table columns present for full DELETE rollback). */
  isSelectStar?: boolean;
  /** Dialect resolved for quoting and syntax generation. */
  dialect: SqlEditDialect;
  /** Column indices that represent computed expressions and must remain read-only. */
  readOnlyCols: number[];
  /** Map from header index to underlying column name when aliased cleanly (`col AS alias`). */
  columnNameMap: Record<number, string>;
  /** Recommended default WHERE key column indices. */
  suggestedKeyCols: number[];
}

export interface SqlUpdateBuildResult {
  statements: string[];
  sqlText: string;
  editedRowCount: number;
  editedCellCount: number;
  warnings: SqlUpdateWarning[];
  blockedReason?: 'no_key_columns' | 'no_changes';
}

export interface SqlInsertRollbackMeta {
  /** Index inside `rollbackStatements` corresponding to this INSERT row. */
  rollbackIndex: number;
  /** Unquoted single primary-key column name if eligible for exact auto-ID refinement. */
  autoPkColName: string | null;
  /** Whether the auto-increment PK column was omitted in this INSERT and can be upgraded via LAST_INSERT_ID. */
  needsAutoIdLookup: boolean;
}

export interface SqlMutationPlan {
  /** Executable DML statements (UPDATE / DELETE / INSERT) without transaction wrapper keywords. */
  statements: string[];
  /** Full reviewable SQL preview text (includes BEGIN/COMMIT wrapper when enabled). */
  sqlText: string;
  /** Auto-generated inverse rollback SQL statements for UPDATE, DELETE, and INSERT operations. */
  rollbackStatements: string[];
  /** Formatted rollback SQL snapshot text with header metadata. */
  rollbackSqlText: string;
  /** Metadata allowing post-execution exact PK upgrade of INSERT rollback DELETE statements. */
  insertRollbackMeta: SqlInsertRollbackMeta[];
  updatedRowCount: number;
  updatedCellCount: number;
  deletedRowCount: number;
  insertedRowCount: number;
  totalChangeCount: number;
  warnings: SqlUpdateWarning[];
  blockedReason?: 'no_key_columns' | 'no_changes' | 'empty_insert_row' | 'missing_required_columns';
  /** Required (NOT NULL without default/auto-increment) column names missing from draft INSERT rows. */
  missingRequiredColumns?: string[];
  hasHighRiskDelete: boolean;
  supportsTransaction: boolean;
  wrapTransaction: boolean;
}

const SQL_DIALECT_SET = new Set<SqlEditDialect>([
  'mysql',
  'postgres',
  'sqlite',
  'oracle',
  'sqlserver',
  'clickhouse',
  'duckdb',
]);

const CLAUSE_STOP_WORDS = new Set([
  'WHERE',
  'ORDER',
  'GROUP',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'FETCH',
  'FOR',
  'INTO',
  'OPTION',
  'WINDOW',
  'QUALIFY',
  'SETTINGS',
  'FORMAT',
  'PROCEDURE',
  'LOCK',
  'UNION',
  'INTERSECT',
  'EXCEPT',
]);

const JOIN_LEAD_WORDS = new Set([
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'NATURAL',
  'OUTER',
  'STRAIGHT_JOIN',
  'LATERAL',
  'APPLY',
]);

const STRICT_NUMERIC_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** Normalizes any REPL dialect string into a canonical SQL edit dialect. */
export function normalizeSqlDialect(raw?: string | null): SqlEditDialect | null {
  if (!raw) return null;
  const d = raw.trim().toLowerCase();
  if (!d) return null;
  if (d === 'mysql' || d === 'mariadb' || d === 'mycli') return 'mysql';
  if (d === 'postgres' || d === 'postgresql' || d === 'psql' || d === 'pg' || d === 'pgcli') {
    return 'postgres';
  }
  if (d === 'sqlite' || d === 'sqlite3') return 'sqlite';
  if (d === 'oracle' || d === 'sqlplus') return 'oracle';
  if (d === 'sqlserver' || d === 'mssql' || d === 'sqlcmd' || d === 'tsql') return 'sqlserver';
  if (d === 'clickhouse' || d === 'clickhouse-client') return 'clickhouse';
  if (d === 'duckdb') return 'duckdb';
  return null;
}

/** Resolves the SQL dialect from REPL metadata, command text, or table box/pipe format. */
export function resolveSqlDialect(
  replDialect?: string | null,
  command?: string,
  tableFormat?: 'box' | 'psql'
): SqlEditDialect {
  const fromRepl = normalizeSqlDialect(replDialect);
  if (fromRepl) return fromRepl;

  const cmd = (command || '').trim();
  if (/\b(?:psql|pgcli)\b/i.test(cmd)) return 'postgres';
  if (/\b(?:mysql|mariadb|mycli)\b/i.test(cmd)) return 'mysql';
  if (/\bsqlite3?\b/i.test(cmd)) return 'sqlite';
  if (/\bsqlplus\b/i.test(cmd)) return 'oracle';
  if (/\bsqlcmd\b/i.test(cmd)) return 'sqlserver';
  if (/\bclickhouse\b/i.test(cmd)) return 'clickhouse';
  if (/\bduckdb\b/i.test(cmd)) return 'duckdb';

  if (tableFormat === 'psql') return 'postgres';
  if (tableFormat === 'box') return 'mysql';
  return 'generic';
}

/** Checks whether the currently active REPL dialect can safely execute SQL for this card. */
export function isActiveReplCompatibleWithSql(
  activeReplDialect: string | undefined,
  cardDialect: SqlEditDialect
): boolean {
  const active = normalizeSqlDialect(activeReplDialect);
  if (!active || !SQL_DIALECT_SET.has(active)) return false;
  if (cardDialect === 'generic') return true;
  return active === cardDialect;
}

/**
 * Strips SQL comments (`-- ...`, `# ...`, `/* ... *\/`) while replacing string literal
 * contents with spaces so downstream keyword scans never match text inside quotes.
 */
function maskSqlCommentsAndLiterals(sql: string): string {
  const out: string[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : '';

    // Line comment: -- ...
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      out.push(' ');
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      out.push(' ');
      continue;
    }

    // Single-quoted string literal: '...' (preserve quotes, blank interior)
    if (ch === "'") {
      out.push("'");
      i++;
      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === "'" && i + 1 < n && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      out.push("'");
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

/** Strips trailing SQL statement terminators (`;`, `\G`, `\g`, `GO`). */
function stripTrailingTerminator(sql: string): string {
  let s = sql.trim();
  while (s.endsWith(';') || /\\g$/i.test(s)) {
    if (s.endsWith(';')) {
      s = s.slice(0, -1).trimEnd();
    } else {
      s = s.slice(0, -2).trimEnd();
    }
  }
  return s;
}

/** Unquotes a single SQL identifier segment (`"foo"`, `` `foo` ``, `[foo]`, or bare `foo`). */
function unquoteIdentifierSegment(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2) {
    if (t.startsWith('`') && t.endsWith('`')) {
      return t.slice(1, -1).replace(/``/g, '`');
    }
    if (t.startsWith('"') && t.endsWith('"')) {
      return t.slice(1, -1).replace(/""/g, '"');
    }
    if (t.startsWith('[') && t.endsWith(']')) {
      return t.slice(1, -1).replace(/]]/g, ']');
    }
  }
  return t;
}

/** Finds the index of the first top-level (paren-depth 0) occurrence of a whole SQL keyword. */
function findTopLevelKeyword(sql: string, keyword: string, startIdx = 0): number {
  const upper = sql.toUpperCase();
  const kw = keyword.toUpperCase();
  let depth = 0;
  let quote: string | null = null;

  for (let i = startIdx; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      if (quote === '[' && ch === ']') quote = null;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;

    if (upper.startsWith(kw, i)) {
      const before = i > 0 ? upper[i - 1] : ' ';
      const after = i + kw.length < upper.length ? upper[i + kw.length] : ' ';
      if (!/[A-Z0-9_$]/.test(before) && !/[A-Z0-9_$]/.test(after)) {
        return i;
      }
    }
  }
  return -1;
}

/** Splits a SQL list (e.g. SELECT projections) by top-level commas. */
function splitTopLevelCommas(segment: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (quote === '[' && ch === ']') quote = null;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(segment.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = segment.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Parses one SQL identifier token starting at `offset` (supports backticks, double quotes, brackets). */
function consumeIdentifierSegment(
  sql: string,
  offset: number
): { value: string; nextOffset: number } | null {
  let i = offset;
  while (i < sql.length && /\s/.test(sql[i])) i++;
  if (i >= sql.length) return null;

  const ch = sql[i];
  if (ch === '`' || ch === '"') {
    let j = i + 1;
    while (j < sql.length) {
      if (sql[j] === ch) {
        if (j + 1 < sql.length && sql[j + 1] === ch) {
          j += 2;
          continue;
        }
        return { value: unquoteIdentifierSegment(sql.slice(i, j + 1)), nextOffset: j + 1 };
      }
      j++;
    }
    return null;
  }
  if (ch === '[') {
    let j = i + 1;
    while (j < sql.length) {
      if (sql[j] === ']') {
        if (j + 1 < sql.length && sql[j + 1] === ']') {
          j += 2;
          continue;
        }
        return { value: unquoteIdentifierSegment(sql.slice(i, j + 1)), nextOffset: j + 1 };
      }
      j++;
    }
    return null;
  }

  const m = sql.slice(i).match(/^[A-Za-z_][A-Za-z0-9_$]*/);
  if (!m) return null;
  return { value: m[0], nextOffset: i + m[0].length };
}

/** Parses a possibly qualified table identifier (`db.table`, `"public"."users"`, `[dbo].[Users]`). */
function consumeQualifiedTableName(
  sql: string,
  offset: number
): { parts: string[]; nextOffset: number } | null {
  const first = consumeIdentifierSegment(sql, offset);
  if (!first) return null;
  const parts = [first.value];
  let cur = first.nextOffset;

  while (cur < sql.length) {
    let probe = cur;
    while (probe < sql.length && /\s/.test(sql[probe])) probe++;
    if (sql[probe] !== '.') break;
    const nextSeg = consumeIdentifierSegment(sql, probe + 1);
    if (!nextSeg) return null;
    parts.push(nextSeg.value);
    cur = nextSeg.nextOffset;
    if (parts.length >= 3) break;
  }

  return { parts, nextOffset: cur };
}

/** Reads the original raw cell value before `'—'` placeholder normalization. */
export function getOriginalSqlCell(
  row: StructuredRow,
  colIdx: number,
  dialect: SqlEditDialect
): SqlCellValue {
  const hasRaw = Array.isArray(row.rawCells) && colIdx < row.rawCells.length;
  const raw = hasRaw
    ? row.rawCells![colIdx]
    : row.cells[colIdx] === '—'
    ? ''
    : row.cells[colIdx] ?? '';

  if (raw === 'NULL' || raw === '\\N') {
    return { value: '', isNull: true };
  }
  if (raw === '') {
    const ambiguousEmptyNull = dialect === 'postgres' || dialect === 'oracle';
    return { value: '', isNull: false, ambiguousEmptyNull };
  }
  return { value: raw, isNull: false };
}

/** Checks if a column's values across all displayed rows are unique and non-empty/non-NULL. */
function isColumnUniqueNonEmpty(
  rows: StructuredRow[],
  colIdx: number,
  dialect: SqlEditDialect
): boolean {
  if (rows.length === 0) return false;
  const seen = new Set<string>();
  for (const row of rows) {
    const orig = getOriginalSqlCell(row, colIdx, dialect);
    if (orig.isNull || orig.value === '') return false;
    if (seen.has(orig.value)) return false;
    seen.add(orig.value);
  }
  return true;
}

/** Suggests the safest default WHERE key column index for a SQL result table. */
export function suggestSqlKeyColumns(
  headers: string[],
  rows: StructuredRow[],
  tableName: string | undefined,
  dialect: SqlEditDialect,
  readOnlyCols: Set<number>
): number[] {
  if (headers.length === 0) return [];
  const lowerTable = (tableName || '').toLowerCase().replace(/s$/, '');
  const candidates = headers
    .map((h, idx) => ({ h: h.trim(), lower: h.trim().toLowerCase(), idx }))
    .filter((c) => !readOnlyCols.has(c.idx));

  const pickBest = (matcher: (c: { lower: string }) => boolean): number | null => {
    const matched = candidates.filter(matcher);
    for (const m of matched) {
      if (isColumnUniqueNonEmpty(rows, m.idx, dialect)) return m.idx;
    }
    return null;
  };

  // Priority 1: exact `id`
  const exactId = pickBest((c) => c.lower === 'id');
  if (exactId !== null) return [exactId];

  // Priority 2: `<tableName>_id`, `uuid`, `guid`, `pk`, or `*_id`
  const pkLike = pickBest(
    (c) =>
      c.lower === 'uuid' ||
      c.lower === 'guid' ||
      c.lower === 'pk' ||
      (lowerTable.length > 0 && c.lower === `${lowerTable}_id`) ||
      c.lower.endsWith('_id')
  );
  if (pkLike !== null) return [pkLike];

  // Priority 3: common natural unique identifiers
  const naturalKey = pickBest((c) =>
    ['code', 'key', 'name', 'username', 'email', 'slug'].includes(c.lower)
  );
  if (naturalKey !== null) return [naturalKey];

  // Priority 4: first unique non-empty editable column
  const firstUnique = pickBest(() => true);
  if (firstUnique !== null) return [firstUnique];

  // Fallback: first editable column (the builder will warn if non-unique)
  return candidates.length > 0 ? [candidates[0].idx] : [];
}

/**
 * Inspects projection expressions (`SELECT ... FROM`) to detect computed/aggregate columns
 * (marked read-only) and clean `col AS alias` renames (mapped back to the underlying column).
 */
function analyzeSelectProjections(
  selectClause: string,
  headers: string[]
): { readOnlyCols: number[]; columnNameMap: Record<number, string> } {
  const readOnlyCols: number[] = [];
  const columnNameMap: Record<number, string> = {};
  const trimmed = selectClause.trim();
  if (!trimmed || trimmed === '*' || /^[A-Za-z_"`[\]0-9.$]+\.\*$/.test(trimmed)) {
    return { readOnlyCols, columnNameMap };
  }

  const projections = splitTopLevelCommas(trimmed);
  if (projections.some((p) => p === '*' || p.endsWith('.*'))) {
    // Mixed `t.*, expr AS x` — map any explicit trailing aliases safely by header name
    const headerIndexByLower = new Map<string, number>();
    headers.forEach((h, idx) => headerIndexByLower.set(h.trim().toLowerCase(), idx));
    for (const proj of projections) {
      if (proj === '*' || proj.endsWith('.*')) continue;
      const aliasMatch = proj.match(/\s+AS\s+(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)$/i);
      if (aliasMatch) {
        const alias = unquoteIdentifierSegment(aliasMatch[1]).toLowerCase();
        const hIdx = headerIndexByLower.get(alias);
        if (hIdx !== undefined) {
          const expr = proj.slice(0, aliasMatch.index).trim();
          const simpleCol = extractSimpleColumnName(expr);
          if (simpleCol) columnNameMap[hIdx] = simpleCol;
          else readOnlyCols.push(hIdx);
        }
      }
    }
    return { readOnlyCols, columnNameMap };
  }

  if (projections.length !== headers.length) {
    return { readOnlyCols, columnNameMap };
  }

  projections.forEach((proj, idx) => {
    const asMatch = proj.match(
      /^([\s\S]+?)\s+AS\s+(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)$/i
    );
    if (asMatch) {
      const expr = asMatch[1].trim();
      const simpleCol = extractSimpleColumnName(expr);
      if (simpleCol) {
        columnNameMap[idx] = simpleCol;
      } else {
        readOnlyCols.push(idx);
      }
      return;
    }

    const bareCol = extractSimpleColumnName(proj);
    if (bareCol) {
      columnNameMap[idx] = bareCol;
      return;
    }

    // Implicit alias without AS: `col alias` or `expr alias`
    const implicitMatch = proj.match(
      /^([\s\S]+?)\s+(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)$/
    );
    if (implicitMatch) {
      const simpleCol = extractSimpleColumnName(implicitMatch[1].trim());
      if (simpleCol) {
        columnNameMap[idx] = simpleCol;
        return;
      }
    }

    // Anything else (function call, arithmetic, CASE, subquery) is computed and read-only
    readOnlyCols.push(idx);
  });

  return { readOnlyCols, columnNameMap };
}

/** Returns the bare column name if `expr` is strictly `col` or `tbl.col`, otherwise `null`. */
function extractSimpleColumnName(expr: string): string | null {
  const cleaned = expr.trim();
  if (/[()+\-*/|<>!=,']/.test(cleaned)) return null;
  const parsed = consumeQualifiedTableName(cleaned, 0);
  if (!parsed) return null;
  if (parsed.nextOffset !== cleaned.length) return null;
  return parsed.parts[parsed.parts.length - 1] || null;
}

/**
 * Analyzes whether a `sql_table` command output can safely support inline cell editing
 * and resolves its target table name, dialect, read-only columns, and default WHERE key.
 */
export function analyzeEditableSqlQuery(params: {
  command?: string;
  headers: string[];
  rows: StructuredRow[];
  replDialect?: string | null;
  tableFormat?: 'box' | 'psql';
  pagerPartial?: boolean;
}): SqlEditTargetInfo {
  const dialect = resolveSqlDialect(params.replDialect, params.command, params.tableFormat);
  const fail = (reason: SqlEditBlockReason): SqlEditTargetInfo => ({
    editable: false,
    reason,
    dialect,
    readOnlyCols: [],
    columnNameMap: {},
    suggestedKeyCols: [],
  });

  if (params.pagerPartial) return fail('pager_partial');

  const rawCmd = (params.command || '').trim();
  if (!rawCmd) return fail('no_command');

  // Check duplicate headers (ambiguous column identity)
  const seenHeaders = new Set<string>();
  for (const h of params.headers) {
    const k = h.trim().toLowerCase();
    if (!k || seenHeaders.has(k)) return fail('duplicate_headers');
    seenHeaders.add(k);
  }

  const masked = stripTrailingTerminator(maskSqlCommentsAndLiterals(rawCmd)).trim();
  if (!masked) return fail('no_command');
  if (masked.includes(';')) return fail('multi_statement');

  if (!/^SELECT\b/i.test(masked)) return fail('not_select');

  // Reject UNION / INTERSECT / EXCEPT at top level
  if (
    findTopLevelKeyword(masked, 'UNION') >= 0 ||
    findTopLevelKeyword(masked, 'INTERSECT') >= 0 ||
    findTopLevelKeyword(masked, 'EXCEPT') >= 0
  ) {
    return fail('union_or_subquery');
  }

  // Reject DISTINCT, GROUP BY, HAVING
  if (
    /^SELECT\s+DISTINCT\b/i.test(masked) ||
    findTopLevelKeyword(masked, 'GROUP') >= 0 ||
    findTopLevelKeyword(masked, 'HAVING') >= 0
  ) {
    return fail('aggregate_or_group');
  }

  const fromIdx = findTopLevelKeyword(masked, 'FROM');
  if (fromIdx < 0) return fail('no_table_found');

  const selectClause = masked.slice(6, fromIdx).trim();
  const afterFromRaw = masked.slice(fromIdx + 4);
  const afterFromTrimmed = afterFromRaw.trimStart();
  if (!afterFromTrimmed) return fail('no_table_found');
  if (afterFromTrimmed.startsWith('(')) return fail('union_or_subquery');

  const tableParsed = consumeQualifiedTableName(afterFromRaw, 0);
  if (!tableParsed || tableParsed.parts.length === 0) return fail('no_table_found');

  // Inspect tokens immediately following the table name to detect comma joins or explicit JOINs
  let tail = afterFromRaw.slice(tableParsed.nextOffset).trimStart();
  if (tail.startsWith(',')) return fail('join_query');

  // Skip optional alias: `AS alias` or bare `alias` (if not a SQL clause or JOIN keyword)
  const asAliasMatch = tail.match(/^AS\s+(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)/i);
  if (asAliasMatch) {
    tail = tail.slice(asAliasMatch[0].length).trimStart();
  } else {
    const nextWordMatch = tail.match(/^([A-Za-z_][A-Za-z0-9_$]*)/);
    if (nextWordMatch) {
      const upperWord = nextWordMatch[1].toUpperCase();
      if (JOIN_LEAD_WORDS.has(upperWord)) return fail('join_query');
      if (!CLAUSE_STOP_WORDS.has(upperWord)) {
        // Table alias without `AS`
        tail = tail.slice(nextWordMatch[0].length).trimStart();
      }
    }
  }

  if (tail.startsWith(',')) return fail('join_query');
  const postAliasWord = tail.match(/^([A-Za-z_][A-Za-z0-9_$]*)/);
  if (postAliasWord && JOIN_LEAD_WORDS.has(postAliasWord[1].toUpperCase())) {
    return fail('join_query');
  }
  // Also reject any top-level JOIN appearing anywhere later in FROM clause
  const whereIdx = findTopLevelKeyword(tail, 'WHERE');
  const fromTail = whereIdx >= 0 ? tail.slice(0, whereIdx) : tail;
  if (findTopLevelKeyword(fromTail, 'JOIN') >= 0) {
    return fail('join_query');
  }

  const { readOnlyCols, columnNameMap } = analyzeSelectProjections(selectClause, params.headers);
  const readOnlySet = new Set(readOnlyCols);
  // If every single column is computed/read-only, treat as aggregate/non-editable
  if (params.headers.length > 0 && readOnlySet.size >= params.headers.length) {
    return fail('aggregate_or_group');
  }

  const leafTable = tableParsed.parts[tableParsed.parts.length - 1];
  const suggestedKeyCols = suggestSqlKeyColumns(
    params.headers,
    params.rows,
    leafTable,
    dialect,
    readOnlySet
  );
  const isSelectStar =
    selectClause === '*' || /^[A-Za-z_"`[\]0-9.$]+\.\*$/.test(selectClause);

  return {
    editable: true,
    tableParts: tableParsed.parts,
    tableDisplay: tableParsed.parts.join('.'),
    isSelectStar,
    dialect,
    readOnlyCols,
    columnNameMap,
    suggestedKeyCols,
  };
}

/** Quotes a SQL identifier according to the active database dialect. */
export function quoteSqlIdentifier(ident: string, dialect: SqlEditDialect): string {
  switch (dialect) {
    case 'mysql':
    case 'clickhouse':
      return `\`${ident.replace(/`/g, '``')}\``;
    case 'sqlserver':
      return `[${ident.replace(/]/g, ']]')}]`;
    case 'postgres':
    case 'sqlite':
    case 'oracle':
    case 'duckdb':
    case 'generic':
    default:
      return `"${ident.replace(/"/g, '""')}"`;
  }
}

/** Quotes a single- or multi-part SQL table name (`schema.table`). */
export function quoteSqlTable(parts: string[], dialect: SqlEditDialect): string {
  return parts.map((p) => quoteSqlIdentifier(p, dialect)).join('.');
}

/** Checks if all non-NULL, non-empty values in a column are strictly numeric (no leading zeros). */
function isColumnStrictlyNumeric(
  rows: StructuredRow[],
  colIdx: number,
  dialect: SqlEditDialect
): boolean {
  let seenNumeric = false;
  for (const row of rows) {
    const orig = getOriginalSqlCell(row, colIdx, dialect);
    if (orig.isNull) continue;
    if (orig.value === '') return false;
    if (!STRICT_NUMERIC_RE.test(orig.value)) return false;
    seenNumeric = true;
  }
  return seenNumeric;
}

/** Escapes and formats a SQL scalar literal safely for the target dialect. */
export function formatSqlLiteral(
  val: SqlCellEdit,
  preferNumeric: boolean,
  dialect: SqlEditDialect
): string {
  if (val.isNull) return 'NULL';
  const raw = val.value;
  if (preferNumeric && STRICT_NUMERIC_RE.test(raw)) {
    return raw;
  }
  // Escape backslashes for MySQL/ClickHouse default string mode, and double single quotes everywhere
  const escaped =
    dialect === 'mysql' || dialect === 'clickhouse'
      ? raw.replace(/\\/g, '\\\\').replace(/'/g, "''")
      : raw.replace(/'/g, "''");
  return `'${escaped}'`;
}

/**
 * Generates reviewable dialect-specific `UPDATE` statements for all dirty rows,
 * along with structured safety warnings if the chosen WHERE keys are non-unique or nullable.
 */
export function buildSqlUpdateStatements(params: {
  target: SqlEditTargetInfo;
  headers: string[];
  rows: StructuredRow[];
  edits: Record<number, Record<number, SqlCellEdit>>;
  keyColIndices: number[];
  includeLimitOne?: boolean;
}): SqlUpdateBuildResult {
  const { target, headers, rows, edits, keyColIndices } = params;
  const dialect = target.dialect;

  const dirtyRowIndices = Object.keys(edits)
    .map((k) => Number(k))
    .filter((rIdx) => {
      if (!Number.isInteger(rIdx) || rIdx < 0 || rIdx >= rows.length) return false;
      const rowEdits = edits[rIdx];
      return rowEdits && Object.keys(rowEdits).length > 0;
    })
    .sort((a, b) => a - b);

  if (dirtyRowIndices.length === 0 || !target.editable || !target.tableParts) {
    return {
      statements: [],
      sqlText: '',
      editedRowCount: 0,
      editedCellCount: 0,
      warnings: [],
      blockedReason: 'no_changes',
    };
  }

  const validKeys = keyColIndices.filter((idx) => idx >= 0 && idx < headers.length);
  if (validKeys.length === 0) {
    return {
      statements: [],
      sqlText: '',
      editedRowCount: dirtyRowIndices.length,
      editedCellCount: dirtyRowIndices.reduce(
        (sum, rIdx) => sum + Object.keys(edits[rIdx] || {}).length,
        0
      ),
      warnings: [],
      blockedReason: 'no_key_columns',
    };
  }

  // Pre-compute numeric column affinity from the displayed result set
  const numericColCache = new Map<number, boolean>();
  const isNumericCol = (colIdx: number): boolean => {
    if (!numericColCache.has(colIdx)) {
      numericColCache.set(colIdx, isColumnStrictlyNumeric(rows, colIdx, dialect));
    }
    return numericColCache.get(colIdx)!;
  };

  // Detect duplicate composite key tuples across displayed rows
  const tupleCounts = new Map<string, number>();
  for (const row of rows) {
    const sig = validKeys
      .map((kIdx) => {
        const orig = getOriginalSqlCell(row, kIdx, dialect);
        return orig.isNull ? '\u0000NULL' : orig.value;
      })
      .join('\u0001');
    tupleCounts.set(sig, (tupleCounts.get(sig) || 0) + 1);
  }

  const warningSet = new Set<SqlUpdateWarning>();
  const statements: string[] = [];
  let editedCellCount = 0;
  const quotedTable = quoteSqlTable(target.tableParts, dialect);
  const useLimitOne = params.includeLimitOne ?? dialect === 'mysql';

  for (const rIdx of dirtyRowIndices) {
    const row = rows[rIdx];
    const rowEdits = edits[rIdx];
    const colIndices = Object.keys(rowEdits)
      .map((k) => Number(k))
      .filter((cIdx) => Number.isInteger(cIdx) && cIdx >= 0 && cIdx < headers.length)
      .sort((a, b) => a - b);

    if (colIndices.length === 0) continue;

    const setClauses: string[] = [];
    for (const cIdx of colIndices) {
      const edit = rowEdits[cIdx];
      const colName = target.columnNameMap[cIdx] || headers[cIdx];
      const colIdent = quoteSqlIdentifier(colName, dialect);
      const literal = formatSqlLiteral(edit, isNumericCol(cIdx), dialect);
      setClauses.push(`${colIdent} = ${literal}`);
      editedCellCount++;
    }

    const whereClauses: string[] = [];
    const sigParts: string[] = [];
    for (const kIdx of validKeys) {
      const orig = getOriginalSqlCell(row, kIdx, dialect);
      const colName = target.columnNameMap[kIdx] || headers[kIdx];
      const colIdent = quoteSqlIdentifier(colName, dialect);
      sigParts.push(orig.isNull ? '\u0000NULL' : orig.value);

      if (orig.isNull) {
        warningSet.add('null_in_key');
        whereClauses.push(`${colIdent} IS NULL`);
      } else {
        if (orig.ambiguousEmptyNull) {
          warningSet.add('ambiguous_empty_key');
        }
        const literal = formatSqlLiteral(
          { value: orig.value, isNull: false },
          isNumericCol(kIdx),
          dialect
        );
        whereClauses.push(`${colIdent} = ${literal}`);
      }
    }

    if ((tupleCounts.get(sigParts.join('\u0001')) || 0) > 1) {
      warningSet.add('non_unique_key');
    }

    const limitSuffix = useLimitOne ? ' LIMIT 1' : '';
    statements.push(
      `UPDATE ${quotedTable} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')}${limitSuffix};`
    );
  }

  return {
    statements,
    sqlText: statements.join('\n'),
    editedRowCount: statements.length,
    editedCellCount,
    warnings: Array.from(warningSet),
  };
}

/** Checks whether the SQL dialect supports explicit `BEGIN`/`COMMIT`/`ROLLBACK` transactions. */
export function dialectSupportsExplicitTransaction(dialect: SqlEditDialect): boolean {
  return (
    dialect === 'mysql' ||
    dialect === 'postgres' ||
    dialect === 'sqlite' ||
    dialect === 'sqlserver' ||
    dialect === 'duckdb'
  );
}

/** Returns the dialect-appropriate `BEGIN` statement for an explicit transaction block. */
export function getTransactionBeginStatement(dialect: SqlEditDialect): string {
  return dialect === 'sqlserver' ? 'BEGIN TRANSACTION;' : 'BEGIN;';
}

/** Classifies a database column type string into numeric, boolean, or string literal affinity. */
export function classifySqlColumnType(rawType: string): SqlColumnCategory {
  const t = (rawType || '').trim().toLowerCase();
  if (!t) return 'string';
  if (/^(?:bool|boolean)\b/.test(t)) return 'boolean';
  if (
    /\b(?:tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8|uint8|uint16|uint32|uint64|decimal|numeric|dec|fixed|float|float4|float8|double|real|serial|bigserial|smallserial|money|number)\b/.test(
      t
    )
  ) {
    return 'numeric';
  }
  return 'string';
}

/** Escapes a single-quoted string literal for metadata catalog queries. */
function escapeCatalogString(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * Builds a single read-only metadata query to discover primary keys, column data types,
 * nullability, defaults, and auto-increment columns for the target table.
 */
export function buildSqlSchemaProbeQuery(
  tableParts: string[],
  dialect: SqlEditDialect
): string | null {
  if (!tableParts || tableParts.length === 0) return null;
  const quotedTable = quoteSqlTable(tableParts, dialect);

  switch (dialect) {
    case 'mysql':
      return `SHOW COLUMNS FROM ${quotedTable};`;
    case 'sqlite': {
      if (tableParts.length >= 2) {
        const schemaQ = quoteSqlIdentifier(tableParts[0], 'sqlite');
        const tblQ = quoteSqlIdentifier(tableParts[1], 'sqlite');
        return `PRAGMA ${schemaQ}.table_info(${tblQ});`;
      }
      return `PRAGMA table_info(${quoteSqlIdentifier(tableParts[0], 'sqlite')});`;
    }
    case 'postgres': {
      const regTarget = escapeCatalogString(quotedTable);
      return (
        `SELECT a.attname AS col_name, format_type(a.atttypid, a.atttypmod) AS data_type, ` +
        `CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable, ` +
        `CASE WHEN a.atthasdef THEN 'YES' ELSE 'NO' END AS has_default, ` +
        `CASE WHEN COALESCE(i.indisprimary, false) THEN 'PRI' ELSE '' END AS col_key, ` +
        `CASE WHEN COALESCE(pg_get_expr(ad.adbin, ad.adrelid), '') LIKE 'nextval(%' THEN 'auto_increment' ELSE '' END AS extra ` +
        `FROM pg_attribute a ` +
        `LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum ` +
        `LEFT JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY(i.indkey) ` +
        `WHERE a.attrelid = to_regclass('${regTarget}') AND a.attnum > 0 AND NOT a.attisdropped ` +
        `ORDER BY a.attnum;`
      );
    }
    case 'sqlserver': {
      const tableName = escapeCatalogString(tableParts[tableParts.length - 1]);
      const schemaCond =
        tableParts.length >= 2
          ? ` AND c.TABLE_SCHEMA = '${escapeCatalogString(tableParts[tableParts.length - 2])}'`
          : '';
      return (
        `SELECT c.COLUMN_NAME AS col_name, c.DATA_TYPE AS data_type, c.IS_NULLABLE AS is_nullable, ` +
        `CASE WHEN c.COLUMN_DEFAULT IS NOT NULL THEN 'YES' ELSE 'NO' END AS has_default, ` +
        `CASE WHEN k.COLUMN_NAME IS NOT NULL THEN 'PRI' ELSE '' END AS col_key, '' AS extra ` +
        `FROM INFORMATION_SCHEMA.COLUMNS c ` +
        `LEFT JOIN INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc ON tc.TABLE_NAME = c.TABLE_NAME AND tc.TABLE_SCHEMA = c.TABLE_SCHEMA AND tc.CONSTRAINT_TYPE = 'PRIMARY KEY' ` +
        `LEFT JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA AND k.COLUMN_NAME = c.COLUMN_NAME ` +
        `WHERE c.TABLE_NAME = '${tableName}'${schemaCond} ORDER BY c.ORDINAL_POSITION;`
      );
    }
    case 'clickhouse':
    case 'duckdb':
      return `DESCRIBE TABLE ${quotedTable};`;
    default:
      return null;
  }
}

/** Strips ANSI CSI/OSC escape sequences from CLI probe output before table parsing. */
function stripBasicAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

/**
 * Parses CLI stdout returned by `buildSqlSchemaProbeQuery` into normalized table schema metadata.
 * Supports MySQL `SHOW COLUMNS`, PostgreSQL catalog pipe output, SQLite `PRAGMA table_info`
 * (both box/column and default list `cid|name|type|notnull|dflt_value|pk` formats), and DESCRIBE.
 */
export function parseSqlSchemaProbeOutput(
  rawStdout: string,
  tableDisplay: string,
  dialect: SqlEditDialect
): SqlTableSchemaMetadata | null {
  if (!rawStdout || !rawStdout.trim()) return null;
  const clean = stripBasicAnsi(rawStdout).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return null;

  const columns: Record<string, SqlColumnSchema> = {};
  const pkOrdered: Array<{ order: number; name: string }> = [];

  const parsedTable = parseSqlAsciiTableOutput(lines);
  if (parsedTable && parsedTable.rows.length > 0) {
    const hdrLower = parsedTable.headers.map((h) => h.trim().toLowerCase());
    const colIdx = (names: string[]) => hdrLower.findIndex((h) => names.includes(h));

    const nameIdx = colIdx(['field', 'col_name', 'column_name', 'name']);
    const typeIdx = colIdx(['type', 'data_type', 'column_type']);
    const nullIdx = colIdx(['null', 'is_nullable', 'notnull']);
    const keyIdx = colIdx(['key', 'col_key', 'pk']);
    const defIdx = colIdx(['default', 'has_default', 'dflt_value', 'default_expression']);
    const extraIdx = colIdx(['extra']);

    if (nameIdx >= 0) {
      for (const row of parsedTable.rows) {
        const read = (idx: number): string => {
          if (idx < 0) return '';
          const raw =
            Array.isArray(row.rawCells) && idx < row.rawCells.length
              ? row.rawCells[idx]
              : row.cells[idx] === '—'
              ? ''
              : row.cells[idx] || '';
          return raw.trim();
        };
        const name = read(nameIdx);
        if (!name) continue;
        const rawType = read(typeIdx);
        const nullVal = read(nullIdx).toLowerCase();
        const keyVal = read(keyIdx).trim();
        const defVal = read(defIdx).trim();
        const extraVal = read(extraIdx).toLowerCase();

        const isNotNullCol = nullIdx >= 0 && hdrLower[nullIdx] === 'notnull';
        const nullable = isNotNullCol
          ? nullVal === '0' || nullVal === 'false'
          : nullVal !== 'no' && nullVal !== 'false' && nullVal !== '0';

        let pkOrder = 0;
        if (/^pri$/i.test(keyVal) || keyVal.toLowerCase() === 'true' || keyVal.toLowerCase() === 't') {
          pkOrder = pkOrdered.length + 1;
        } else if (/^[1-9]\d*$/.test(keyVal)) {
          pkOrder = Number(keyVal);
        }
        const isPrimaryKey = pkOrder > 0;
        if (isPrimaryKey) {
          pkOrdered.push({ order: pkOrder, name });
        }

        const autoIncrement =
          extraVal.includes('auto_increment') ||
          extraVal.includes('identity') ||
          (dialect === 'sqlite' && isPrimaryKey && /^integer$/i.test(rawType));
        const hasDefault =
          defVal !== '' &&
          defVal.toUpperCase() !== 'NULL' &&
          defVal.toUpperCase() !== 'NO' &&
          defVal.toLowerCase() !== 'false';

        columns[name.toLowerCase()] = {
          name,
          rawType,
          category: classifySqlColumnType(rawType),
          isPrimaryKey,
          nullable,
          autoIncrement,
          hasDefault,
        };
      }
    }
  } else if (dialect === 'sqlite') {
    // Fallback for default `sqlite3` list mode (`0|id|INTEGER|0||1`)
    for (const line of lines) {
      const parts = line.trim().split('|');
      if (parts.length !== 6) continue;
      if (!/^\d+$/.test(parts[0].trim())) continue;
      const name = parts[1].trim();
      if (!name) continue;
      const rawType = parts[2].trim();
      const notNull = parts[3].trim() === '1';
      const defVal = parts[4].trim();
      const pkNum = Number(parts[5].trim());
      const isPrimaryKey = Number.isInteger(pkNum) && pkNum > 0;
      if (isPrimaryKey) {
        pkOrdered.push({ order: pkNum, name });
      }
      columns[name.toLowerCase()] = {
        name,
        rawType,
        category: classifySqlColumnType(rawType),
        isPrimaryKey,
        nullable: !notNull,
        autoIncrement: isPrimaryKey && /^integer$/i.test(rawType),
        hasDefault: defVal !== '' && defVal.toUpperCase() !== 'NULL',
      };
    }
  }

  if (Object.keys(columns).length === 0) return null;

  pkOrdered.sort((a, b) => a.order - b.order);
  return {
    tableDisplay,
    dialect,
    columns,
    primaryKeyColumns: pkOrdered.map((p) => p.name),
  };
}

/** Returns true when a schema column is required on INSERT (`NOT NULL`, no default, not auto-increment). */
export function isSqlColumnRequiredForInsert(col: SqlColumnSchema | null | undefined): boolean {
  return Boolean(col && !col.nullable && !col.autoIncrement && !col.hasDefault);
}

/** Returns header indices that must be populated before an INSERT draft row can be committed. */
export function getRequiredInsertColumnIndices(
  headers: string[],
  columnNameMap: Record<number, string>,
  readOnlyCols: number[],
  schema: SqlTableSchemaMetadata | null | undefined
): number[] {
  if (!schema) return [];
  const readOnlySet = new Set(readOnlyCols);
  const required: number[] = [];
  headers.forEach((h, idx) => {
    if (readOnlySet.has(idx)) return;
    const realName = (columnNameMap[idx] || h).trim().toLowerCase();
    if (isSqlColumnRequiredForInsert(schema.columns[realName])) {
      required.push(idx);
    }
  });
  return required;
}

/** Resolves header indices matching discovered database primary key columns (returns `null` if incomplete). */
export function resolvePrimaryKeyHeaderIndices(
  headers: string[],
  columnNameMap: Record<number, string>,
  schema: SqlTableSchemaMetadata | null | undefined
): number[] | null {
  if (!schema || schema.primaryKeyColumns.length === 0) return null;
  const indices: number[] = [];
  for (const pkCol of schema.primaryKeyColumns) {
    const targetLower = pkCol.toLowerCase();
    const idx = headers.findIndex((h, i) => {
      const realName = (columnNameMap[i] || h).trim().toLowerCase();
      return realName === targetLower;
    });
    if (idx < 0) {
      // Partial PK in SELECT result — cannot safely rely on an incomplete composite PK
      return null;
    }
    indices.push(idx);
  }
  return indices.length > 0 ? indices : null;
}

/** Formats a scalar literal using exact DB schema type affinity when available, else column inference. */
export function formatSqlLiteralTyped(
  val: SqlCellEdit,
  category: SqlColumnCategory | null,
  preferNumericFallback: boolean,
  dialect: SqlEditDialect
): string {
  if (val.isNull) return 'NULL';
  const raw = val.value;
  if (category === 'boolean') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'true' || lower === 't' || lower === '1') {
      return dialect === 'postgres' || dialect === 'duckdb' ? 'TRUE' : '1';
    }
    if (lower === 'false' || lower === 'f' || lower === '0') {
      return dialect === 'postgres' || dialect === 'duckdb' ? 'FALSE' : '0';
    }
  }
  const preferNumeric = category ? category === 'numeric' : preferNumericFallback;
  return formatSqlLiteral(val, preferNumeric, dialect);
}

/**
 * Unified Phase 2 mutation planner generating reviewable `UPDATE`, `DELETE`, and `INSERT`
 * statements, optional transaction wrapping (`BEGIN`/`COMMIT`), and automatic inverse
 * rollback SQL snapshots for pre-execution safety backup.
 */
export function buildSqlMutationPlan(params: {
  target: SqlEditTargetInfo;
  headers: string[];
  rows: StructuredRow[];
  edits: Record<number, Record<number, SqlCellEdit>>;
  deletedRowIndices?: number[];
  insertedRows?: Array<Record<number, SqlCellEdit>>;
  keyColIndices: number[];
  schema?: SqlTableSchemaMetadata | null;
  includeLimitOne?: boolean;
  wrapTransaction?: boolean;
}): SqlMutationPlan {
  const { target, headers, rows, edits, keyColIndices, schema } = params;
  const dialect = target.dialect;
  const supportsTransaction = dialectSupportsExplicitTransaction(dialect);
  const deletedSet = new Set(
    (params.deletedRowIndices || []).filter(
      (idx) => Number.isInteger(idx) && idx >= 0 && idx < rows.length
    )
  );
  const deletedSorted = Array.from(deletedSet).sort((a, b) => a - b);
  const insertedRows = params.insertedRows || [];

  const dirtyRowIndices = Object.keys(edits)
    .map((k) => Number(k))
    .filter((rIdx) => {
      if (!Number.isInteger(rIdx) || rIdx < 0 || rIdx >= rows.length) return false;
      if (deletedSet.has(rIdx)) return false;
      const rowEdits = edits[rIdx];
      return rowEdits && Object.keys(rowEdits).length > 0;
    })
    .sort((a, b) => a - b);

  const emptyPlan = (blockedReason?: SqlMutationPlan['blockedReason']): SqlMutationPlan => ({
    statements: [],
    sqlText: '',
    rollbackStatements: [],
    rollbackSqlText: '',
    insertRollbackMeta: [],
    updatedRowCount: 0,
    updatedCellCount: 0,
    deletedRowCount: 0,
    insertedRowCount: 0,
    totalChangeCount: 0,
    warnings: [],
    blockedReason,
    hasHighRiskDelete: deletedSorted.length > 0,
    supportsTransaction,
    wrapTransaction: false,
  });

  if (
    !target.editable ||
    !target.tableParts ||
    (dirtyRowIndices.length === 0 && deletedSorted.length === 0 && insertedRows.length === 0)
  ) {
    return emptyPlan('no_changes');
  }

  const validKeys = keyColIndices.filter((idx) => idx >= 0 && idx < headers.length);
  const needsWhereKey = dirtyRowIndices.length > 0 || deletedSorted.length > 0;
  if (needsWhereKey && validKeys.length === 0) {
    return {
      ...emptyPlan('no_key_columns'),
      updatedRowCount: dirtyRowIndices.length,
      updatedCellCount: dirtyRowIndices.reduce(
        (sum, rIdx) => sum + Object.keys(edits[rIdx] || {}).length,
        0
      ),
      deletedRowCount: deletedSorted.length,
      insertedRowCount: insertedRows.length,
      totalChangeCount: dirtyRowIndices.length + deletedSorted.length + insertedRows.length,
    };
  }

  const readOnlySet = new Set(target.readOnlyCols);
  const requiredInsertIndices = getRequiredInsertColumnIndices(
    headers,
    target.columnNameMap,
    target.readOnlyCols,
    schema
  );

  // Check newly added draft rows for missing required columns or completely blank rows
  const nonEmptyInsertedRows: Array<Record<number, SqlCellEdit>> = [];
  const missingRequiredSet = new Set<string>();
  let hasCompletelyEmptyDraft = false;

  for (const draftRow of insertedRows) {
    const keys = Object.keys(draftRow)
      .map((k) => Number(k))
      .filter((cIdx) => Number.isInteger(cIdx) && cIdx >= 0 && cIdx < headers.length);

    if (requiredInsertIndices.length > 0) {
      for (const reqIdx of requiredInsertIndices) {
        const entry = draftRow[reqIdx];
        const realName = (target.columnNameMap[reqIdx] || headers[reqIdx] || '').trim().toLowerCase();
        const colMeta = schema?.columns[realName];
        const isEmptyNumericOrBool =
          entry &&
          !entry.isNull &&
          colMeta &&
          (colMeta.category === 'numeric' || colMeta.category === 'boolean') &&
          entry.value.trim() === '';
        if (!entry || entry.isNull || isEmptyNumericOrBool) {
          missingRequiredSet.add(headers[reqIdx]);
        }
      }
    }

    if (keys.length === 0) {
      hasCompletelyEmptyDraft = true;
    } else {
      nonEmptyInsertedRows.push(draftRow);
    }
  }

  if (missingRequiredSet.size > 0) {
    return {
      ...emptyPlan('missing_required_columns'),
      missingRequiredColumns: Array.from(missingRequiredSet),
      updatedRowCount: dirtyRowIndices.length,
      updatedCellCount: dirtyRowIndices.reduce(
        (sum, rIdx) => sum + Object.keys(edits[rIdx] || {}).length,
        0
      ),
      deletedRowCount: deletedSorted.length,
      insertedRowCount: insertedRows.length,
      totalChangeCount: dirtyRowIndices.length + deletedSorted.length + insertedRows.length,
    };
  }

  if (hasCompletelyEmptyDraft) {
    return {
      ...emptyPlan('empty_insert_row'),
      updatedRowCount: dirtyRowIndices.length,
      updatedCellCount: dirtyRowIndices.reduce(
        (sum, rIdx) => sum + Object.keys(edits[rIdx] || {}).length,
        0
      ),
      deletedRowCount: deletedSorted.length,
      insertedRowCount: insertedRows.length,
      totalChangeCount: dirtyRowIndices.length + deletedSorted.length + insertedRows.length,
    };
  }

  const numericColCache = new Map<number, boolean>();
  const isNumericFallback = (colIdx: number): boolean => {
    if (!numericColCache.has(colIdx)) {
      numericColCache.set(colIdx, isColumnStrictlyNumeric(rows, colIdx, dialect));
    }
    return numericColCache.get(colIdx)!;
  };
  const getColSchema = (colIdx: number): SqlColumnSchema | null => {
    if (!schema) return null;
    const realName = (target.columnNameMap[colIdx] || headers[colIdx] || '').trim().toLowerCase();
    return schema.columns[realName] || null;
  };
  const formatColLiteral = (colIdx: number, val: SqlCellEdit): string => {
    const colMeta = getColSchema(colIdx);
    return formatSqlLiteralTyped(
      val,
      colMeta ? colMeta.category : null,
      isNumericFallback(colIdx),
      dialect
    );
  };

  // Detect duplicate composite key tuples across displayed rows
  const tupleCounts = new Map<string, number>();
  if (validKeys.length > 0) {
    for (const row of rows) {
      const sig = validKeys
        .map((kIdx) => {
          const orig = getOriginalSqlCell(row, kIdx, dialect);
          return orig.isNull ? '\u0000NULL' : orig.value;
        })
        .join('\u0001');
      tupleCounts.set(sig, (tupleCounts.get(sig) || 0) + 1);
    }
  }

  const warningSet = new Set<SqlUpdateWarning>();
  const statements: string[] = [];
  const rollbackStatements: string[] = [];
  let updatedCellCount = 0;
  const quotedTable = quoteSqlTable(target.tableParts, dialect);
  const useLimitOne = params.includeLimitOne ?? dialect === 'mysql';
  const limitSuffix = useLimitOne ? ' LIMIT 1' : '';

  const buildWhereForRow = (
    row: StructuredRow,
    overrideEdits?: Record<number, SqlCellEdit>,
    collectWarnings = true
  ): string[] => {
    const whereClauses: string[] = [];
    const sigParts: string[] = [];
    for (const kIdx of validKeys) {
      const colName = target.columnNameMap[kIdx] || headers[kIdx];
      const colIdent = quoteSqlIdentifier(colName, dialect);
      const override = overrideEdits?.[kIdx];
      if (override) {
        if (override.isNull) {
          whereClauses.push(`${colIdent} IS NULL`);
        } else {
          whereClauses.push(`${colIdent} = ${formatColLiteral(kIdx, override)}`);
        }
        continue;
      }

      const orig = getOriginalSqlCell(row, kIdx, dialect);
      sigParts.push(orig.isNull ? '\u0000NULL' : orig.value);
      if (orig.isNull) {
        if (collectWarnings) warningSet.add('null_in_key');
        whereClauses.push(`${colIdent} IS NULL`);
      } else {
        if (collectWarnings && orig.ambiguousEmptyNull) {
          warningSet.add('ambiguous_empty_key');
        }
        whereClauses.push(
          `${colIdent} = ${formatColLiteral(kIdx, { value: orig.value, isNull: false })}`
        );
      }
    }
    if (collectWarnings && validKeys.length > 0 && (tupleCounts.get(sigParts.join('\u0001')) || 0) > 1) {
      warningSet.add('non_unique_key');
    }
    return whereClauses;
  };

  // 1. UPDATE statements + inverse UPDATE rollback snapshots
  for (const rIdx of dirtyRowIndices) {
    const row = rows[rIdx];
    const rowEdits = edits[rIdx];
    const colIndices = Object.keys(rowEdits)
      .map((k) => Number(k))
      .filter((cIdx) => Number.isInteger(cIdx) && cIdx >= 0 && cIdx < headers.length)
      .sort((a, b) => a - b);
    if (colIndices.length === 0) continue;

    const setClauses: string[] = [];
    const rollbackSetClauses: string[] = [];
    for (const cIdx of colIndices) {
      const colName = target.columnNameMap[cIdx] || headers[cIdx];
      const colIdent = quoteSqlIdentifier(colName, dialect);
      setClauses.push(`${colIdent} = ${formatColLiteral(cIdx, rowEdits[cIdx])}`);
      const orig = getOriginalSqlCell(row, cIdx, dialect);
      rollbackSetClauses.push(
        `${colIdent} = ${formatColLiteral(cIdx, { value: orig.value, isNull: orig.isNull })}`
      );
      updatedCellCount++;
    }

    const forwardWhere = buildWhereForRow(row, undefined, true);
    const rollbackWhere = buildWhereForRow(row, rowEdits, false);
    statements.push(
      `UPDATE ${quotedTable} SET ${setClauses.join(', ')} WHERE ${forwardWhere.join(' AND ')}${limitSuffix};`
    );
    rollbackStatements.push(
      `UPDATE ${quotedTable} SET ${rollbackSetClauses.join(', ')} WHERE ${rollbackWhere.join(' AND ')}${limitSuffix};`
    );
  }

  // 2. DELETE statements + inverse INSERT rollback snapshots
  if (deletedSorted.length > 0 && !target.isSelectStar) {
    warningSet.add('partial_delete_backup');
  }
  const insertableHeaderIndices = headers
    .map((_, idx) => idx)
    .filter((idx) => !readOnlySet.has(idx));

  for (const rIdx of deletedSorted) {
    const row = rows[rIdx];
    const forwardWhere = buildWhereForRow(row, undefined, true);
    statements.push(
      `DELETE FROM ${quotedTable} WHERE ${forwardWhere.join(' AND ')}${limitSuffix};`
    );

    if (insertableHeaderIndices.length > 0) {
      const rbCols = insertableHeaderIndices.map((cIdx) =>
        quoteSqlIdentifier(target.columnNameMap[cIdx] || headers[cIdx], dialect)
      );
      const rbVals = insertableHeaderIndices.map((cIdx) => {
        const orig = getOriginalSqlCell(row, cIdx, dialect);
        return formatColLiteral(cIdx, { value: orig.value, isNull: orig.isNull });
      });
      rollbackStatements.push(
        `INSERT INTO ${quotedTable} (${rbCols.join(', ')}) VALUES (${rbVals.join(', ')});`
      );
    }
  }

  // 3. INSERT statements for newly added draft rows + inverse DELETE rollback snapshots
  const insertRollbackMeta: SqlInsertRollbackMeta[] = [];
  const singleAutoPkName = (() => {
    if (schema && schema.primaryKeyColumns.length === 1) {
      const pkName = schema.primaryKeyColumns[0];
      const pkMeta = schema.columns[pkName.toLowerCase()];
      if (pkMeta?.autoIncrement) return pkMeta.name;
    }
    if (validKeys.length === 1) {
      const keyColName = target.columnNameMap[validKeys[0]] || headers[validKeys[0]];
      if (keyColName && keyColName.trim().toLowerCase() === 'id') {
        return keyColName.trim();
      }
    }
    return null;
  })();

  for (const draftRow of nonEmptyInsertedRows) {
    const colIndices = Object.keys(draftRow)
      .map((k) => Number(k))
      .filter(
        (cIdx) =>
          Number.isInteger(cIdx) &&
          cIdx >= 0 &&
          cIdx < headers.length &&
          !readOnlySet.has(cIdx)
      )
      .sort((a, b) => a - b);
    if (colIndices.length === 0) continue;

    const colsSql = colIndices.map((cIdx) =>
      quoteSqlIdentifier(target.columnNameMap[cIdx] || headers[cIdx], dialect)
    );
    const valsSql = colIndices.map((cIdx) => formatColLiteral(cIdx, draftRow[cIdx]));
    statements.push(
      `INSERT INTO ${quotedTable} (${colsSql.join(', ')}) VALUES (${valsSql.join(', ')});`
    );

    const allValidKeysPopulated =
      validKeys.length > 0 &&
      validKeys.every((kIdx) => kIdx in draftRow && !draftRow[kIdx].isNull);

    const rollbackMatchCols = allValidKeysPopulated ? validKeys : colIndices;
    const rbWhereClauses = rollbackMatchCols.map((cIdx) => {
      const colIdent = quoteSqlIdentifier(target.columnNameMap[cIdx] || headers[cIdx], dialect);
      const cell = draftRow[cIdx];
      if (cell.isNull) {
        return `${colIdent} IS NULL`;
      }
      return `${colIdent} = ${formatColLiteral(cIdx, cell)}`;
    });

    const rbIdx = rollbackStatements.length;
    rollbackStatements.push(
      `DELETE FROM ${quotedTable} WHERE ${rbWhereClauses.join(' AND ')}${limitSuffix};`
    );
    insertRollbackMeta.push({
      rollbackIndex: rbIdx,
      autoPkColName: !allValidKeysPopulated ? singleAutoPkName : null,
      needsAutoIdLookup: Boolean(!allValidKeysPopulated && singleAutoPkName),
    });
  }

  const wrapTransaction = Boolean(
    supportsTransaction &&
      (params.wrapTransaction ?? (statements.length > 1 || deletedSorted.length > 0))
  );
  const sqlText = wrapTransaction
    ? [getTransactionBeginStatement(dialect), ...statements, 'COMMIT;'].join('\n')
    : statements.join('\n');

  const rollbackSqlText =
    rollbackStatements.length > 0
      ? [
          `-- Atermio Pre-Execution Rollback Snapshot (${target.tableDisplay || 'table'})`,
          ...rollbackStatements,
        ].join('\n')
      : '';

  return {
    statements,
    sqlText,
    rollbackStatements,
    rollbackSqlText,
    insertRollbackMeta,
    updatedRowCount: dirtyRowIndices.length,
    updatedCellCount,
    deletedRowCount: deletedSorted.length,
    insertedRowCount: nonEmptyInsertedRows.length,
    totalChangeCount: dirtyRowIndices.length + deletedSorted.length + nonEmptyInsertedRows.length,
    warnings: Array.from(warningSet),
    hasHighRiskDelete: deletedSorted.length > 0,
    supportsTransaction,
    wrapTransaction,
  };
}

/**
 * Returns the dialect-specific silent probe query for fetching the auto-generated PK ID
 * immediately after an `INSERT` statement, along with whether it is safe to run inside an open transaction.
 */
export function buildLastInsertIdProbe(
  dialect: SqlEditDialect
): { query: string; allowInsideTx: boolean } | null {
  switch (dialect) {
    case 'mysql':
      return { query: 'SELECT LAST_INSERT_ID();', allowInsideTx: true };
    case 'sqlite':
      return { query: 'SELECT last_insert_rowid();', allowInsideTx: true };
    case 'sqlserver':
      return { query: 'SELECT SCOPE_IDENTITY();', allowInsideTx: true };
    case 'postgres':
      // `lastval()` throws if no sequence was touched, so only run outside an open transaction
      return { query: 'SELECT lastval();', allowInsideTx: false };
    default:
      return null;
  }
}

/** Extracts a positive integer auto-generated ID from CLI output of `LAST_INSERT_ID()` / `last_insert_rowid()` / `lastval()`. */
export function parseLastInsertIdOutput(rawStdout: string): string | null {
  if (!rawStdout || !rawStdout.trim()) return null;
  const clean = stripBasicAnsi(rawStdout).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return null;

  const parsed = parseSqlAsciiTableOutput(lines);
  if (parsed && parsed.rows.length > 0) {
    const row = parsed.rows[0];
    const val = (Array.isArray(row.rawCells) ? row.rawCells[0] : row.cells[0] || '').trim();
    if (/^[1-9]\d*$/.test(val)) return val;
    return null;
  }

  for (const line of lines) {
    const t = line.trim();
    if (/^[1-9]\d*$/.test(t)) return t;
  }
  return null;
}

/**
 * Upgrades auto-increment INSERT rollback statements from column-matched DELETE fallbacks
 * to exact primary-key `DELETE FROM tbl WHERE pk = <captured_id> [LIMIT 1];` when the DB returned
 * exact generated IDs after execution.
 */
export function refineInsertRollbackStatements(params: {
  target: SqlEditTargetInfo;
  rollbackStatements: string[];
  insertRollbackMeta: SqlInsertRollbackMeta[];
  capturedInsertIdOutputs: string[];
  includeLimitOne?: boolean;
}): { rollbackStatements: string[]; rollbackSqlText: string } {
  const { target, insertRollbackMeta, capturedInsertIdOutputs } = params;
  const nextStatements = [...params.rollbackStatements];
  if (target.tableParts && target.tableParts.length > 0) {
    const quotedTable = quoteSqlTable(target.tableParts, target.dialect);
    const useLimitOne = params.includeLimitOne ?? target.dialect === 'mysql';
    const limitSuffix = useLimitOne ? ' LIMIT 1' : '';

    insertRollbackMeta.forEach((meta, idx) => {
      if (!meta.needsAutoIdLookup || !meta.autoPkColName) return;
      const rawOut = capturedInsertIdOutputs[idx];
      if (!rawOut) return;
      const parsedId = parseLastInsertIdOutput(rawOut);
      if (!parsedId) return;
      const pkIdent = quoteSqlIdentifier(meta.autoPkColName, target.dialect);
      nextStatements[meta.rollbackIndex] =
        `DELETE FROM ${quotedTable} WHERE ${pkIdent} = ${parsedId}${limitSuffix};`;
    });
  }

  const rollbackSqlText =
    nextStatements.length > 0
      ? [
          `-- Atermio Pre-Execution Rollback Snapshot (${target.tableDisplay || 'table'})`,
          ...nextStatements,
        ].join('\n')
      : '';

  return { rollbackStatements: nextStatements, rollbackSqlText };
}

/**
 * Splits a multi-statement SQL preview script into individual executable statements
 * on top-level semicolons (ignoring semicolons inside quotes or comments).
 */
export function splitSqlStatements(sqlText: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let quote: "'" | '"' | '`' | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sqlText.length; i++) {
    const ch = sqlText[i];
    const next = i + 1 < sqlText.length ? sqlText[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\' && quote === "'" && i + 1 < sqlText.length) {
        i++;
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === ';') {
      const stmt = sqlText.slice(start, i + 1).trim();
      if (stmt && stmt !== ';') {
        statements.push(stmt);
      }
      start = i + 1;
    }
  }

  const tail = sqlText.slice(start).trim();
  if (tail) {
    statements.push(tail.endsWith(';') ? tail : `${tail};`);
  }
  return statements;
}
