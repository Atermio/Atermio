import { reportNonFatalError } from './errorHandling';
import { parseSqlAsciiTableOutput } from './structured/sql';

/**
 * Smart REPL Blocks frontend helpers: per-dialect statement history, live database/table
 * catalog-aware completion (including `database.table` qualification), secret filtering
 * for persisted history, and key-token parsing for Canvas AI Dock key suggestions.
 */

const HISTORY_KEY_PREFIX = 'atermio_repl_history_';
const MAX_REPL_HISTORY = 300;

/** Statements that must never be persisted (inline credentials / password changes). */
const SECRET_STATEMENT_REGEX =
  /(identified\s+by|password\s*[=(']|set\s+password|\bauth\s+\S+|connect\s+\S+\/\S+@|--password|-p\S{3,}|mongodb(?:\+srv)?:\/\/[^\s/]*:[^\s/]*@|api[_-]?key|secret|token\s*=)/i;

const SQL_DIALECTS = new Set([
  'mysql',
  'mariadb',
  'postgres',
  'postgresql',
  'oracle',
  'sqlserver',
  'mssql',
  'sqlite',
  'sqlite3',
  'clickhouse',
  'duckdb',
]);

const SAFE_CATALOG_IDENT_RE = /^[A-Za-z0-9_$-]{1,128}$/;

export interface ReplSchemaCatalog {
  databases: string[];
  currentTables: string[];
  /** Tables indexed by lowercase database/schema name (e.g. `tablesByDb['app_prod'] = ['users', ...]`). */
  tablesByDb: Record<string, string[]>;
}

export interface ReplCompletionTokenInfo {
  /** Exact text segment in `inputBeforeCursor` to replace (from `replaceStart` to cursor). */
  token: string;
  replaceStart: number;
  hasDot: boolean;
  /** Unquoted database/schema qualifier before `.`, if present. */
  qualifier: string | null;
  /** Opening quote used around the qualifier (`` ` ``, `"`, `[`, or empty). */
  qualifierQuote: '`' | '"' | '[' | '';
  /** Unquoted table/member prefix after `.` (empty string when cursor is right after `.`). */
  tablePrefix: string;
  /** Opening quote used around the table prefix, if any. */
  tableQuote: '`' | '"' | '[' | '';
  /** Clause hint immediately preceding the token (`database` for `USE`, `table` for `FROM`/`JOIN`/etc.). */
  clauseContext: 'database' | 'table' | 'general';
}

export function createEmptyReplSchemaCatalog(): ReplSchemaCatalog {
  return { databases: [], currentTables: [], tablesByDb: {} };
}

export function isSqlReplDialect(dialect: string | undefined | null): boolean {
  return Boolean(dialect && SQL_DIALECTS.has(dialect.trim().toLowerCase()));
}

function historyKey(dialect: string): string {
  const d = (dialect || 'generic').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return `${HISTORY_KEY_PREFIX}${d || 'generic'}`;
}

/** Loads the persisted statement history for one REPL dialect (oldest first). */
export function loadReplHistory(dialect: string): string[] {
  try {
    const raw = localStorage.getItem(historyKey(dialect));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  } catch {
    return [];
  }
}

/** Appends a statement to the dialect history unless it looks like it carries a secret. */
export function recordReplHistory(dialect: string, statement: string): string[] {
  const cleaned = (statement || '').replace(/\r\n/g, '\n').trim();
  const current = loadReplHistory(dialect);
  if (!cleaned || cleaned.length > 4000 || SECRET_STATEMENT_REGEX.test(cleaned)) {
    return current;
  }
  const next = current.filter((s) => s !== cleaned);
  next.push(cleaned);
  const trimmed = next.length > MAX_REPL_HISTORY ? next.slice(next.length - MAX_REPL_HISTORY) : next;
  try {
    localStorage.setItem(historyKey(dialect), JSON.stringify(trimmed));
  } catch (nonFatalErr) {
    reportNonFatalError('replSession', nonFatalErr);
  }
  return trimmed;
}

const SQL_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'INSERT INTO', 'VALUES',
  'UPDATE', 'SET', 'DELETE FROM', 'CREATE TABLE', 'CREATE INDEX', 'CREATE VIEW', 'ALTER TABLE', 'DROP TABLE',
  'TRUNCATE TABLE', 'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'ON', 'AND', 'OR', 'NOT', 'IN', 'LIKE',
  'BETWEEN', 'IS NULL', 'IS NOT NULL', 'DISTINCT', 'COUNT(*)', 'AS', 'UNION', 'UNION ALL', 'EXPLAIN',
  'SHOW', 'SHOW DATABASES;', 'SHOW TABLES;', 'SHOW PROCESSLIST;', 'DESCRIBE', 'USE', 'BEGIN;', 'COMMIT;',
  'ROLLBACK;', 'WITH',
];

const DIALECT_EXTRAS: Record<string, string[]> = {
  postgres: ['\\l', '\\dt', '\\d', '\\dn', '\\du', '\\x', '\\timing', '\\q', 'EXPLAIN ANALYZE'],
  oracle: ['SET LINESIZE 200', 'SET PAGESIZE 100', 'SHOW USER', 'SELECT * FROM v$instance;', 'DESC', 'EXIT'],
  sqlite: ['.tables', '.schema', '.headers on', '.mode column', '.quit'],
  sqlserver: ['GO', 'SELECT @@VERSION', 'sp_who2', 'EXEC'],
  mysql: ['SHOW VARIABLES LIKE', 'SHOW STATUS LIKE', 'SHOW CREATE TABLE', 'SELECT VERSION();'],
  clickhouse: ['SHOW TABLES', 'SYSTEM', 'OPTIMIZE TABLE'],
};

const REDIS_COMMANDS = [
  'GET', 'SET', 'MGET', 'MSET', 'DEL', 'EXISTS', 'EXPIRE', 'TTL', 'TYPE', 'SCAN 0 MATCH', 'HGET', 'HSET',
  'HGETALL', 'LRANGE', 'LPUSH', 'RPUSH', 'SMEMBERS', 'SADD', 'ZRANGE', 'ZADD', 'INFO', 'INFO memory',
  'DBSIZE', 'SLOWLOG GET', 'CLIENT LIST', 'CONFIG GET', 'PING', 'SELECT',
];

const MONGO_COMMANDS = [
  'show dbs', 'show collections', 'use', 'db.stats()', 'db.getCollectionNames()', '.find({})', '.findOne({})',
  '.countDocuments({})', '.aggregate([])', '.getIndexes()',
];

function stripIdentifierQuotes(raw: string): { text: string; quote: '`' | '"' | '[' | '' } {
  const s = raw.trim();
  if (s.startsWith('`')) {
    return { text: s.replace(/^`|`$/g, ''), quote: '`' };
  }
  if (s.startsWith('"')) {
    return { text: s.replace(/^"|"$/g, ''), quote: '"' };
  }
  if (s.startsWith('[')) {
    return { text: s.replace(/^\[|\]$/g, ''), quote: '[' };
  }
  return { text: s, quote: '' };
}

function wrapWithQuote(ident: string, quote: '`' | '"' | '[' | ''): string {
  if (quote === '`') return `\`${ident}\``;
  if (quote === '"') return `"${ident}"`;
  if (quote === '[') return `[${ident}]`;
  return ident;
}

/**
 * Extracts the completion token right before the cursor, including qualified `database.table`
 * or `database.` expressions (with optional backtick, double-quote, or bracket quoting).
 */
export function extractReplCompletionToken(inputBeforeCursor: string): ReplCompletionTokenInfo {
  const qualifiedMatch = inputBeforeCursor.match(
    /((?:`[^`\s.]+`|"[^"\s.]+"|\[[^\]\s.]+\]|[\w$-]+)\.(?:`[^`\s.]*`?|"[^"\s.]*"?|\[[^\]\s.]*\]?|[\w$-]*))$/
  );
  if (qualifiedMatch) {
    const token = qualifiedMatch[1];
    const replaceStart = inputBeforeCursor.length - token.length;
    const dotIdx = token.indexOf('.');
    const leftRaw = token.slice(0, dotIdx);
    const rightRaw = token.slice(dotIdx + 1);
    const left = stripIdentifierQuotes(leftRaw);
    const right = stripIdentifierQuotes(rightRaw);
    return {
      token,
      replaceStart,
      hasDot: true,
      qualifier: left.text || null,
      qualifierQuote: left.quote,
      tablePrefix: right.text,
      tableQuote: right.quote,
      clauseContext: 'table',
    };
  }

  const bareMatch = inputBeforeCursor.match(/([`"\[\]\\.\w$@-]*)$/);
  const token = bareMatch ? bareMatch[1] : '';
  const replaceStart = inputBeforeCursor.length - token.length;
  const beforeToken = inputBeforeCursor.slice(0, replaceStart).trimEnd();

  let clauseContext: 'database' | 'table' | 'general' = 'general';
  if (/\b(?:USE|DATABASE|SCHEMA)\s*$/i.test(beforeToken) || /\bSHOW\s+TABLES\s+(?:FROM|IN)\s*$/i.test(beforeToken)) {
    clauseContext = 'database';
  } else if (
    /\b(?:FROM|JOIN|UPDATE|INTO|TABLE|DESCRIBE|DESC|TRUNCATE)\s*$/i.test(beforeToken) ||
    /\bSHOW\s+(?:COLUMNS|INDEX|CREATE\s+TABLE)\s+(?:FROM\s+)?$/i.test(beforeToken)
  ) {
    clauseContext = 'table';
  }

  const stripped = stripIdentifierQuotes(token);
  return {
    token,
    replaceStart,
    hasDot: false,
    qualifier: null,
    qualifierQuote: stripped.quote,
    tablePrefix: stripped.text,
    tableQuote: stripped.quote,
    clauseContext,
  };
}

/**
 * Builds a single read-only SQL catalog query to populate databases, current tables,
 * or tables inside a specific `database.` / `schema.` prefix on demand.
 */
export function buildReplCatalogProbeQuery(
  dialect: string,
  mode: 'databases' | 'current_tables' | 'db_tables',
  dbName?: string
): string | null {
  const d = (dialect || '').trim().toLowerCase();
  if (mode === 'db_tables') {
    if (!dbName || !SAFE_CATALOG_IDENT_RE.test(dbName)) return null;
  }

  if (d === 'mysql' || d === 'mariadb') {
    if (mode === 'databases') return 'SHOW DATABASES;';
    if (mode === 'current_tables') return 'SHOW TABLES;';
    return `SHOW TABLES FROM \`${dbName}\`;`;
  }
  if (d === 'postgres' || d === 'postgresql') {
    if (mode === 'databases') {
      return "SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' ORDER BY 1;";
    }
    if (mode === 'current_tables') {
      return "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1;";
    }
    return `SELECT table_name FROM information_schema.tables WHERE table_schema = '${dbName}' ORDER BY 1;`;
  }
  if (d === 'sqlite' || d === 'sqlite3') {
    if (mode === 'databases') return 'PRAGMA database_list;';
    if (mode === 'current_tables') {
      return "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY 1;";
    }
    return `SELECT name FROM "${dbName}".sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY 1;`;
  }
  if (d === 'clickhouse') {
    if (mode === 'databases') return 'SHOW DATABASES;';
    if (mode === 'current_tables') return 'SHOW TABLES;';
    return `SHOW TABLES FROM \`${dbName}\`;`;
  }
  if (d === 'duckdb') {
    if (mode === 'databases') return 'SHOW DATABASES;';
    if (mode === 'current_tables') return 'SHOW TABLES;';
    return `SELECT table_name FROM information_schema.tables WHERE table_schema = '${dbName}' ORDER BY 1;`;
  }
  if (d === 'sqlserver' || d === 'mssql') {
    if (mode === 'databases') return 'SELECT name FROM sys.schemas ORDER BY 1;';
    if (mode === 'current_tables') return 'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES ORDER BY 1;';
    return `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = '${dbName}' ORDER BY 1;`;
  }
  return null;
}

function stripAnsiEscapes(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

/**
 * Parses CLI stdout from a catalog probe (`SHOW DATABASES`, `SHOW TABLES`, PG `information_schema`,
 * SQLite `sqlite_master` or `PRAGMA database_list`) into a deduplicated list of identifier names.
 */
export function parseReplCatalogNameList(rawStdout: string, preferredColumn?: number): string[] {
  if (!rawStdout || !rawStdout.trim()) return [];
  const clean = stripAnsiEscapes(rawStdout).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];

  const parsed = parseSqlAsciiTableOutput(lines);
  const out: string[] = [];
  const seen = new Set<string>();
  const pushName = (raw: string) => {
    const v = raw.trim();
    if (!v || v === '—' || /^NULL$/i.test(v)) return;
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  };

  if (parsed && parsed.rows.length > 0) {
    let colIdx = preferredColumn ?? 0;
    if (preferredColumn === undefined && parsed.headers.length > 1) {
      const nameCol = parsed.headers.findIndex((h) => /^(?:name|table_name|schema_name|database)$/i.test(h.trim()));
      if (nameCol >= 0) colIdx = nameCol;
    }
    for (const row of parsed.rows) {
      const val =
        Array.isArray(row.rawCells) && colIdx < row.rawCells.length
          ? row.rawCells[colIdx]
          : row.cells[colIdx] || '';
      pushName(val);
    }
    return out;
  }

  // Fallback for SQLite default pipe/list mode (no ASCII borders)
  for (const line of lines) {
    const t = line.trim();
    if (!t || /^\(\d+\s+rows?\)$/i.test(t) || /^\d+\s+rows?\s+in\s+set/i.test(t) || /^Empty set/i.test(t)) {
      continue;
    }
    if (t.includes('|')) {
      const parts = t.split('|').map((p) => p.trim());
      const pick = parts.length >= 2 && /^\d+$/.test(parts[0]) ? parts[1] : parts[0];
      pushName(pick);
    } else if (/^[A-Za-z_][A-Za-z0-9_$-]*$/.test(t)) {
      pushName(t);
    }
  }
  return out;
}

/**
 * Passively updates the in-memory session SQL catalog whenever the user runs catalog commands
 * like `SHOW DATABASES`, `SHOW TABLES`, `SHOW TABLES FROM db`, `\l`, `\dt`, or `USE db`.
 */
export function harvestReplCatalogFromOutput(
  catalog: ReplSchemaCatalog,
  dialect: string,
  command: string,
  stdout: string
): ReplSchemaCatalog {
  if (!isSqlReplDialect(dialect)) return catalog;
  const cmd = (command || '').trim();
  if (!cmd) return catalog;

  // Switching active DB invalidates cached `currentTables`
  if (/^USE\s+/i.test(cmd) || /^\\c\s+/i.test(cmd)) {
    return { ...catalog, currentTables: [] };
  }

  if (/^SHOW\s+DATABASES\b/i.test(cmd) || /^\\l\+?\b/.test(cmd) || /^\\dn\+?\b/.test(cmd)) {
    const dbs = parseReplCatalogNameList(stdout);
    if (dbs.length > 0) {
      return { ...catalog, databases: dbs };
    }
    return catalog;
  }

  const fromDbMatch = cmd.match(/^SHOW\s+(?:FULL\s+)?TABLES\s+(?:FROM|IN)\s+(`[^`]+`|"[^"]+"|[\w$-]+)/i);
  if (fromDbMatch) {
    const dbName = stripIdentifierQuotes(fromDbMatch[1]).text;
    const tables = parseReplCatalogNameList(stdout);
    if (dbName && tables.length > 0) {
      const nextDbs = catalog.databases.includes(dbName)
        ? catalog.databases
        : [...catalog.databases, dbName];
      return {
        ...catalog,
        databases: nextDbs,
        tablesByDb: { ...catalog.tablesByDb, [dbName.toLowerCase()]: tables },
      };
    }
    return catalog;
  }

  if (/^SHOW\s+(?:FULL\s+)?TABLES\b/i.test(cmd) || /^\\dt\+?\b/.test(cmd) || /^\.tables\b/i.test(cmd)) {
    const tables = parseReplCatalogNameList(stdout);
    if (tables.length > 0) {
      return { ...catalog, currentTables: tables };
    }
  }

  return catalog;
}

/**
 * Returns completion candidates for the token before the cursor inside a Smart REPL input.
 * Supports bare keywords/tables/databases as well as qualified `database.table` / `database.` completion.
 */
export function replCompletionCandidates(
  input: string,
  dialect: string,
  history: string[],
  catalog?: ReplSchemaCatalog
): string[] {
  const tokInfo = extractReplCompletionToken(input);
  const d = (dialect || '').toLowerCase();
  const isSql = isSqlReplDialect(d);

  // Extract identifiers and qualified `db.table` pairs from recent dialect history
  const historyIdents = new Set<string>();
  const historyTablesByDb = new Map<string, Set<string>>();
  for (const stmt of history.slice(-150)) {
    // Capture `db.table` pairs (quoted or unquoted)
    const pairRe = /(?:`([^`\s.]+)`|"([^"\s.]+)"|([A-Za-z_][A-Za-z0-9_$-]*))\.(?:`([^`\s.]+)`|"([^"\s.]+)"|([A-Za-z_][A-Za-z0-9_$-]*))/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(stmt)) !== null) {
      const db = pm[1] || pm[2] || pm[3];
      const tbl = pm[4] || pm[5] || pm[6];
      if (db && tbl) {
        const dbKey = db.toLowerCase();
        let set = historyTablesByDb.get(dbKey);
        if (!set) {
          set = new Set<string>();
          historyTablesByDb.set(dbKey, set);
        }
        set.add(tbl);
        historyIdents.add(`${db}.${tbl}`);
        historyIdents.add(db);
        historyIdents.add(tbl);
      }
    }
    for (const w of stmt.split(/[^\w$.]+/)) {
      if (w.length >= 3) historyIdents.add(w);
    }
  }

  // Case 1: Qualified `database.` or `database.prefix` completion
  if (isSql && tokInfo.hasDot && tokInfo.qualifier) {
    const dbName = tokInfo.qualifier;
    const dbKey = dbName.toLowerCase();
    const prefixLower = tokInfo.tablePrefix.toLowerCase();
    const tablePool: string[] = [];
    const seenTables = new Set<string>();
    const addTable = (tbl: string) => {
      const key = tbl.toLowerCase();
      if (!seenTables.has(key)) {
        seenTables.add(key);
        tablePool.push(tbl);
      }
    };

    for (const tbl of catalog?.tablesByDb[dbKey] || []) addTable(tbl);
    for (const tbl of historyTablesByDb.get(dbKey) || []) addTable(tbl);

    const formattedDb = wrapWithQuote(dbName, tokInfo.qualifierQuote);
    const out: string[] = [];
    for (const tbl of tablePool) {
      if (prefixLower === '' || tbl.toLowerCase().startsWith(prefixLower)) {
        const formattedTbl = wrapWithQuote(tbl, tokInfo.tableQuote);
        const full = `${formattedDb}.${formattedTbl}`;
        if (full.toLowerCase() !== tokInfo.token.toLowerCase()) {
          out.push(full);
        }
      }
      if (out.length >= 40) break;
    }
    return out;
  }

  const rawToken = tokInfo.token;
  if (!rawToken) {
    // Allow Tab right after `USE ` or `FROM ` even with an empty token when catalog has entries
    if (isSql && catalog) {
      if (tokInfo.clauseContext === 'database' && catalog.databases.length > 0) {
        return catalog.databases.slice(0, 40);
      }
      if (tokInfo.clauseContext === 'table') {
        const seeded = [
          ...catalog.currentTables,
          ...catalog.databases.map((db) => `${db}.`),
        ];
        if (seeded.length > 0) return Array.from(new Set(seeded)).slice(0, 40);
      }
    }
    return [];
  }

  const lowerTok = tokInfo.tablePrefix.toLowerCase();
  const rawLowerTok = rawToken.toLowerCase();

  let pool: string[] = [];
  if (isSql) {
    const dbNames = catalog?.databases || [];
    const curTables = catalog?.currentTables || [];
    if (tokInfo.clauseContext === 'database') {
      pool = [...dbNames, ...SQL_KEYWORDS, ...(DIALECT_EXTRAS[d] || [])];
    } else if (tokInfo.clauseContext === 'table') {
      pool = [
        ...curTables,
        ...dbNames.map((db) => `${db}.`),
        ...dbNames,
        ...SQL_KEYWORDS,
        ...(DIALECT_EXTRAS[d] || []),
      ];
    } else {
      pool = [
        ...SQL_KEYWORDS,
        ...(DIALECT_EXTRAS[d] || []),
        ...curTables,
        ...dbNames,
      ];
    }
  } else if (d === 'redis') {
    pool = REDIS_COMMANDS;
  } else if (d === 'mongo') {
    pool = MONGO_COMMANDS;
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const cand of [...pool, ...Array.from(historyIdents)]) {
    const candLower = cand.toLowerCase();
    const matches =
      (tokInfo.tableQuote
        ? candLower.startsWith(lowerTok)
        : candLower.startsWith(rawLowerTok)) &&
      candLower !== rawLowerTok;
    if (matches && !seen.has(candLower)) {
      seen.add(candLower);
      out.push(tokInfo.tableQuote && !cand.endsWith('.') ? wrapWithQuote(cand, tokInfo.tableQuote) : cand);
    }
    if (out.length >= 40) break;
  }
  return out;
}

/** Converts a key-suggestion token string (`:wq<Enter>`, `<Esc>`, `<C-c>`, `q`) into raw PTY bytes. */
export function keyTokensToBytes(spec: string): string {
  const map: Record<string, string> = {
    enter: '\r',
    return: '\r',
    cr: '\r',
    esc: '\x1b',
    escape: '\x1b',
    tab: '\t',
    space: ' ',
    backspace: '\x7f',
    bs: '\x7f',
    up: '\x1b[A',
    down: '\x1b[B',
    right: '\x1b[C',
    left: '\x1b[D',
    pageup: '\x1b[5~',
    pagedown: '\x1b[6~',
    home: '\x1b[H',
    end: '\x1b[F',
    f1: '\x1bOP',
    f2: '\x1bOQ',
    f3: '\x1bOR',
    f4: '\x1bOS',
    f10: '\x1b[21~',
  };
  return spec.replace(/<([^<>]{1,12})>/g, (whole, name: string) => {
    const lower = name.trim().toLowerCase();
    const ctrl = lower.match(/^c-([a-z])$/) || lower.match(/^ctrl\+([a-z])$/);
    if (ctrl) {
      return String.fromCharCode(ctrl[1].charCodeAt(0) - 96);
    }
    return map[lower] ?? whole;
  });
}
