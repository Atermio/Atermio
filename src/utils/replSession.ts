import { reportNonFatalError } from './errorHandling';
/**
 * Smart REPL Blocks frontend helpers: per-dialect statement history, dialect keyword completion,
 * secret filtering for persisted history, and key-token parsing for Canvas AI Dock key suggestions.
 */

const HISTORY_KEY_PREFIX = 'aiterminal_repl_history_';
const MAX_REPL_HISTORY = 300;

/** Statements that must never be persisted (inline credentials / password changes). */
const SECRET_STATEMENT_REGEX =
  /(identified\s+by|password\s*[=(']|set\s+password|\bauth\s+\S+|connect\s+\S+\/\S+@|--password|-p\S{3,}|mongodb(?:\+srv)?:\/\/[^\s/]*:[^\s/]*@|api[_-]?key|secret|token\s*=)/i;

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

/** Returns completion candidates for the word under the cursor inside a Smart REPL input. */
export function replCompletionCandidates(input: string, dialect: string, history: string[]): string[] {
  const m = input.match(/([\\.\w$@-]*)$/);
  const token = m ? m[1] : '';
  if (!token) return [];
  const lowerTok = token.toLowerCase();
  const d = (dialect || '').toLowerCase();
  let pool: string[] = [];
  if (['mysql', 'postgres', 'oracle', 'sqlserver', 'sqlite', 'clickhouse', 'duckdb'].includes(d)) {
    pool = [...SQL_KEYWORDS, ...(DIALECT_EXTRAS[d] || [])];
  } else if (d === 'redis') {
    pool = REDIS_COMMANDS;
  } else if (d === 'mongo') {
    pool = MONGO_COMMANDS;
  }
  // Identifiers previously typed in this dialect (table / column / key names)
  const idents = new Set<string>();
  for (const stmt of history.slice(-120)) {
    for (const w of stmt.split(/[^\w$.]+/)) {
      if (w.length >= 3) idents.add(w);
    }
  }
  const out: string[] = [];
  for (const cand of [...pool, ...Array.from(idents)]) {
    if (cand.toLowerCase().startsWith(lowerTok) && cand.toLowerCase() !== lowerTok && !out.includes(cand)) {
      out.push(cand);
    }
    if (out.length >= 12) break;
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
