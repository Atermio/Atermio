import React from 'react';

const MAX_HIGHLIGHT_LINES = 800;

const SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'powershell', 'ps1', 'pwsh', 'cmd', 'bat', 'cli', 'switch', '']);
const JSON_LANGS = new Set(['json', 'jsonc', 'json5']);
const CONFIG_LANGS = new Set(['yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'dotenv', 'properties', 'nginx', 'dockerfile', 'docker']);
const SQL_LANGS = new Set(['sql', 'mysql', 'postgresql', 'postgres', 'psql', 'sqlite', 'oracle', 'plsql', 'sqlserver', 'tsql', 'clickhouse', 'duckdb']);
const DIFF_LANGS = new Set(['diff', 'patch']);

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac',
  'function', 'return', 'exit', 'export', 'local', 'readonly', 'unset', 'alias', 'source',
  'sudo', 'nohup', 'exec', 'eval', 'time', 'watch', 'xargs', 'true', 'false',
]);

const CODE_KEYWORDS = new Set([
  // JS/TS/Rust/Go/Python/Java/C common keywords
  'import', 'export', 'from', 'as', 'default', 'return', 'if', 'else', 'elif', 'switch', 'case',
  'break', 'continue', 'for', 'while', 'do', 'loop', 'match', 'in', 'of', 'try', 'catch', 'finally',
  'throw', 'raise', 'except', 'with', 'async', 'await', 'yield', 'function', 'fn', 'def', 'func',
  'class', 'struct', 'enum', 'trait', 'impl', 'interface', 'type', 'const', 'let', 'var', 'mut',
  'pub', 'public', 'private', 'protected', 'static', 'final', 'new', 'delete', 'typeof', 'instanceof',
  'void', 'null', 'nil', 'None', 'undefined', 'true', 'false', 'True', 'False', 'self', 'this',
  'super', 'use', 'mod', 'crate', 'package', 'where', 'ref', 'move', 'unsafe', 'extern', 'and', 'or', 'not',
  'lambda', 'pass', 'global', 'nonlocal', 'defer', 'go', 'chan', 'select', 'range', 'map', 'struct',
  'extends', 'implements', 'readonly', 'abstract', 'override', 'virtual', 'sizeof', 'typedef', 'include',
]);

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE',
  'ALTER', 'DROP', 'TABLE', 'TABLES', 'DATABASE', 'DATABASES', 'INDEX', 'VIEW', 'SCHEMA', 'JOIN',
  'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS',
  'NULL', 'LIKE', 'ILIKE', 'BETWEEN', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'ELSIF', 'END',
  'GROUP', 'BY', 'ORDER', 'ASC', 'DESC', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'FIRST', 'NEXT',
  'ROWS', 'ONLY', 'DISTINCT', 'UNION', 'ALL', 'INTERSECT', 'MINUS', 'EXCEPT', 'PRIMARY', 'KEY',
  'FOREIGN', 'REFERENCES', 'DEFAULT', 'CONSTRAINT', 'UNIQUE', 'SHOW', 'DESCRIBE', 'EXPLAIN',
  'PLAN', 'USE', 'GRANT', 'REVOKE', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'BEGIN', 'DECLARE',
  'TRANSACTION', 'TRUNCATE', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'NVL', 'DECODE',
  'CAST', 'CONVERT', 'TO_CHAR', 'TO_DATE', 'TO_NUMBER', 'SYSDATE', 'SYSTIMESTAMP', 'DUAL',
  'ROWNUM', 'WITH', 'REPLACE', 'FUNCTION', 'PROCEDURE', 'TRIGGER', 'PACKAGE', 'BODY', 'CURSOR',
  'OPEN', 'CLOSE', 'LOOP', 'FOR', 'WHILE', 'IF', 'RETURN', 'EXCEPTION', 'RAISE', 'EXIT', 'PRAGMA',
  'ANALYZE', 'VACUUM', 'ATTACH', 'DETACH', 'STATUS', 'VARIABLES', 'COLUMNS', 'PROCESSLIST',
  'GRANTS', 'SPOOL', 'LINESIZE', 'PAGESIZE', 'SERVEROUTPUT', 'FEEDBACK', 'HEADING', 'TIMING',
  'ECHO', 'VERIFY', 'DEFINE', 'COL', 'COLUMN', 'FORMAT', 'CONNECT', 'DISCONNECT', 'ARCHIVE',
  'LOG', 'LIST', 'STARTUP', 'SHUTDOWN', 'MOUNT', 'NOMOUNT', 'IMMEDIATE', 'FORCE', 'USER',
  'PARAMETER', 'SPFILE', 'PFILE', 'TABLESPACE', 'DATAFILE', 'SESSION', 'SYSTEM', 'FLUSH', 'KILL',
]);

const SQL_DANGEROUS_KEYWORDS = new Set([
  'DROP', 'DELETE', 'TRUNCATE', 'SHUTDOWN', 'KILL', 'FLUSH', 'PURGE', 'DESTROY',
]);

const REDIS_COMMANDS = new Set([
  'GET', 'SET', 'MGET', 'MSET', 'DEL', 'UNLINK', 'EXISTS', 'EXPIRE', 'TTL', 'PTTL', 'PERSIST',
  'INCR', 'DECR', 'INCRBY', 'DECRBY', 'APPEND', 'STRLEN', 'KEYS', 'SCAN', 'TYPE', 'RENAME',
  'HGET', 'HSET', 'HMGET', 'HMSET', 'HDEL', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HEXISTS',
  'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'LRANGE', 'LLEN', 'SADD', 'SREM', 'SMEMBERS', 'SISMEMBER',
  'SCARD', 'ZADD', 'ZREM', 'ZRANGE', 'ZREVRANGE', 'ZCARD', 'ZSCORE', 'PING', 'ECHO', 'AUTH',
  'SELECT', 'INFO', 'CONFIG', 'CLIENT', 'CLUSTER', 'DBSIZE', 'MONITOR', 'SLOWLOG', 'MEMORY',
  'SAVE', 'BGSAVE', 'BGREWRITEAOF', 'LASTSAVE', 'FLUSHDB', 'FLUSHALL', 'SHUTDOWN', 'SUBSCRIBE',
  'PUBLISH', 'EVAL', 'EVALSHA', 'MULTI', 'EXEC', 'DISCARD', 'ACL', 'QUIT', 'EXIT',
]);

const REDIS_DANGEROUS_COMMANDS = new Set([
  'DEL', 'UNLINK', 'FLUSHDB', 'FLUSHALL', 'SHUTDOWN', 'SWAPDB', 'RESTORE',
]);

const DOCKERFILE_DIRECTIVES = new Set([
  'FROM', 'RUN', 'CMD', 'LABEL', 'EXPOSE', 'ENV', 'ADD', 'COPY', 'ENTRYPOINT', 'VOLUME',
  'USER', 'WORKDIR', 'ARG', 'ONBUILD', 'STOPSIGNAL', 'HEALTHCHECK', 'SHELL',
]);

/**
 * Highlights a single shell / CLI command line with zsh-style semantic colors.
 * Preserves 100% of whitespace and characters.
 */
export function highlightShellCommand(line: string, keyPrefix = 'sh'): React.ReactNode {
  if (!line) return ' ';

  // Full-line comment
  if (/^\s*#/.test(line)) {
    return <span className="text-slate-500 italic">{line}</span>;
  }

  // Tokenize shell line preserving whitespace and quotes
  const tokenRegex =
    /("(?:\\.|[^"\\])*"|'(?:[^'\\]|\\.)*'|`(?:\\.|[^`\\])*`|#[^\n]*$|&&|\|\||2>&1|>>|<<|[|;&<>()]|\$\{[^}]+\}|\$[a-zA-Z0-9_?@*#!-]+|\$env:[a-zA-Z0-9_]+|%[a-zA-Z0-9_]+%|\s+|[^\s|;&<>()"'`]+)/g;

  const nodes: React.ReactNode[] = [];
  let expectCommand = true;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;

    if (/^\s+$/.test(tok)) {
      nodes.push(<React.Fragment key={k}>{tok}</React.Fragment>);
      continue;
    }

    // Trailing inline comment
    if (tok.startsWith('#')) {
      nodes.push(
        <span key={k} className="text-slate-500 italic">
          {tok}
        </span>
      );
      continue;
    }

    // Quoted string
    if (
      (tok.startsWith('"') && tok.endsWith('"')) ||
      (tok.startsWith("'") && tok.endsWith("'")) ||
      (tok.startsWith('`') && tok.endsWith('`'))
    ) {
      nodes.push(
        <span key={k} className="text-amber-300">
          {tok}
        </span>
      );
      expectCommand = false;
      continue;
    }

    // Operators & pipelines
    if (/^(?:&&|\|\||2>&1|>>|<<|[|;&<>()])$/.test(tok)) {
      nodes.push(
        <span key={k} className="text-purple-400 font-semibold">
          {tok}
        </span>
      );
      if (/^(?:&&|\|\||[|;&(])$/.test(tok)) {
        expectCommand = true;
      }
      continue;
    }

    // Environment / shell variables
    if (tok.startsWith('$') || (tok.startsWith('%') && tok.endsWith('%') && tok.length > 2)) {
      nodes.push(
        <span key={k} className="text-rose-300 font-medium">
          {tok}
        </span>
      );
      expectCommand = false;
      continue;
    }

    // Inline VAR=value assignment before command
    const assignMatch = expectCommand && tok.match(/^([a-zA-Z_][a-zA-Z0-9_]*=)(.+)$/);
    if (assignMatch) {
      nodes.push(
        <React.Fragment key={k}>
          <span className="text-cyan-300">{assignMatch[1]}</span>
          <span className="text-amber-300">{assignMatch[2]}</span>
        </React.Fragment>
      );
      continue;
    }

    // Command position or shell keyword
    if (expectCommand) {
      if (SHELL_KEYWORDS.has(tok.toLowerCase())) {
        nodes.push(
          <span key={k} className="text-purple-300 font-semibold">
            {tok}
          </span>
        );
        // After sudo/time/nohup/exec/watch/xargs, next token is still a command
        if (!/^(?:sudo|time|nohup|exec|watch|xargs|env|then|do|else)$/i.test(tok)) {
          expectCommand = false;
        }
      } else {
        nodes.push(
          <span key={k} className="text-emerald-300 font-semibold">
            {tok}
          </span>
        );
        expectCommand = false;
      }
      continue;
    }

    // CLI flags / options (-f, --flag, --key=val)
    if (/^--?[a-zA-Z0-9][a-zA-Z0-9_=-]*$/.test(tok)) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 0) {
        nodes.push(
          <React.Fragment key={k}>
            <span className="text-cyan-300">{tok.slice(0, eqIdx + 1)}</span>
            <span className="text-amber-200">{tok.slice(eqIdx + 1)}</span>
          </React.Fragment>
        );
      } else {
        nodes.push(
          <span key={k} className="text-cyan-300">
            {tok}
          </span>
        );
      }
      continue;
    }

    // URLs
    if (/^(?:https?|ssh|ftp|ws|wss):\/\/\S+$/i.test(tok)) {
      nodes.push(
        <span key={k} className="text-sky-400 underline underline-offset-2">
          {tok}
        </span>
      );
      continue;
    }

    // IPv4 / CIDR / IP:port
    if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?$/.test(tok)) {
      nodes.push(
        <span key={k} className="text-sky-300 font-medium">
          {tok}
        </span>
      );
      continue;
    }

    // File paths (Unix or Windows)
    if (
      /^(?:\/|\.\.?\/|~\/|[a-zA-Z]:\\)/.test(tok) ||
      (tok.includes('/') && !tok.startsWith('http') && /[a-zA-Z0-9._-]\/[a-zA-Z0-9._*-]/.test(tok))
    ) {
      nodes.push(
        <span key={k} className="text-teal-300">
          {tok}
        </span>
      );
      continue;
    }

    // Pure numbers
    if (/^-?\d+(?:\.\d+)?$/.test(tok)) {
      nodes.push(
        <span key={k} className="text-amber-300">
          {tok}
        </span>
      );
      continue;
    }

    // Default argument
    nodes.push(
      <span key={k} className="text-slate-100">
        {tok}
      </span>
    );
  }

  return nodes;
}

function highlightJsonLine(line: string, keyPrefix: string): React.ReactNode {
  const tokenRegex =
    /("(?:\\.|[^"\\])*"\s*:|"(?:\\.|[^"\\])*"|\b(?:true|false)\b|\bnull\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\/\/.*$|[{}[\],:])/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;

    if (tok.startsWith('//')) {
      nodes.push(<span key={k} className="text-slate-500 italic">{tok}</span>);
    } else if (tok.startsWith('"') && tok.trimEnd().endsWith(':')) {
      const colonPos = tok.lastIndexOf(':');
      nodes.push(
        <React.Fragment key={k}>
          <span className="text-sky-300 font-medium">{tok.slice(0, colonPos)}</span>
          <span className="text-slate-400">{tok.slice(colonPos)}</span>
        </React.Fragment>
      );
    } else if (tok.startsWith('"')) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else if (tok === 'true' || tok === 'false') {
      nodes.push(<span key={k} className="text-purple-400 font-medium">{tok}</span>);
    } else if (tok === 'null') {
      nodes.push(<span key={k} className="text-rose-400 italic">{tok}</span>);
    } else if (/^-?\d/.test(tok)) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-slate-400">{tok}</span>);
    }
    lastIdx = tokenRegex.lastIndex;
  }

  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

function highlightConfigLine(line: string, lang: string, keyPrefix: string): React.ReactNode {
  const trimmed = line.trim();
  if (!trimmed) return line;

  // Comments
  if (trimmed.startsWith('#') || trimmed.startsWith(';')) {
    return <span className="text-slate-500 italic">{line}</span>;
  }

  // TOML/INI section header [section]
  if (/^\s*\[[^\]]+\]\s*$/.test(line)) {
    return <span className="text-purple-300 font-semibold">{line}</span>;
  }

  // Dockerfile directives
  if (lang === 'dockerfile' || lang === 'docker') {
    const dm = line.match(/^(\s*)([A-Z]+)(\s+)(.*)$/);
    if (dm && DOCKERFILE_DIRECTIVES.has(dm[2])) {
      return (
        <>
          <span>{dm[1]}</span>
          <span className="text-purple-400 font-bold">{dm[2]}</span>
          <span>{dm[3]}</span>
          {highlightShellCommand(dm[4], `${keyPrefix}-df`)}
        </>
      );
    }
  }

  // YAML list prefix + key: value or INI key = value
  const kvMatch = line.match(/^(\s*(?:-\s+)?)([a-zA-Z0-9_./-]+)(\s*[:=]\s*)(.*)$/);
  if (kvMatch) {
    const [, indent, key, sep, val] = kvMatch;
    return (
      <>
        <span className="text-slate-400">{indent}</span>
        <span className="text-sky-300 font-medium">{key}</span>
        <span className="text-slate-500">{sep}</span>
        {highlightConfigValue(val, `${keyPrefix}-v`)}
      </>
    );
  }

  // YAML list item
  const listMatch = line.match(/^(\s*-\s+)(.+)$/);
  if (listMatch) {
    return (
      <>
        <span className="text-cyan-400">{listMatch[1]}</span>
        {highlightConfigValue(listMatch[2], `${keyPrefix}-lv`)}
      </>
    );
  }

  return <span className="text-slate-200">{line}</span>;
}

function highlightConfigValue(val: string, keyPrefix: string): React.ReactNode {
  if (!val) return null;
  const trimmed = val.trim();
  if (trimmed === 'true' || trimmed === 'false' || trimmed === 'yes' || trimmed === 'no' || trimmed === 'on' || trimmed === 'off') {
    return <span className="text-purple-400 font-medium">{val}</span>;
  }
  if (trimmed === 'null' || trimmed === '~') {
    return <span className="text-rose-400 italic">{val}</span>;
  }
  if (/^-?\d+(?:\.\d+)?(?:ms|s|m|h|d|[KMGTPEi]?B?)?$/.test(trimmed)) {
    return <span className="text-amber-300">{val}</span>;
  }
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return <span className="text-emerald-300">{val}</span>;
  }
  // Inline comment
  const commentIdx = val.indexOf(' #');
  if (commentIdx > 0) {
    return (
      <>
        {highlightConfigValue(val.slice(0, commentIdx), `${keyPrefix}-p`)}
        <span className="text-slate-500 italic">{val.slice(commentIdx)}</span>
      </>
    );
  }
  return <span className="text-emerald-300">{val}</span>;
}

function highlightSqlLine(line: string, keyPrefix: string): React.ReactNode {
  if (/^\s*--/.test(line)) {
    return <span className="text-slate-500 italic">{line}</span>;
  }
  const trimmed = line.trim();
  // psql backslash meta-commands (`\dt`, `\l`, `\d+ table`) or sqlite dot-commands (`.tables`, `.schema`)
  if (/^(?:\\[a-zA-Z!?+]+|\.[a-zA-Z]+)/.test(trimmed)) {
    const metaMatch = line.match(/^(\s*)(\\[a-zA-Z!?+]+|\.[a-zA-Z]+)(.*)$/);
    if (metaMatch) {
      return (
        <>
          {metaMatch[1]}
          <span className="text-purple-400 font-semibold">{metaMatch[2]}</span>
          {metaMatch[3] && <span className="text-sky-300">{metaMatch[3]}</span>}
        </>
      );
    }
  }
  const tokenRegex =
    /('(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|--[^\n]*$|\/\*[\s\S]*?\*\/|(?<![A-Za-z0-9_$#])[A-Za-z_][A-Za-z0-9_$#]*|\b\d+(?:\.\d+)?\b|[(),;=<>!*+/-]+)/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) nodes.push(line.slice(lastIdx, match.index));
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;
    const upper = tok.toUpperCase();
    if (tok.startsWith('--') || tok.startsWith('/*')) {
      nodes.push(<span key={k} className="text-slate-500 italic">{tok}</span>);
    } else if (tok.startsWith("'")) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else if (tok.startsWith('"') || tok.startsWith('`')) {
      nodes.push(<span key={k} className="text-amber-200">{tok}</span>);
    } else if (SQL_DANGEROUS_KEYWORDS.has(upper)) {
      nodes.push(<span key={k} className="text-rose-400 font-semibold">{tok}</span>);
    } else if (SQL_KEYWORDS.has(upper)) {
      nodes.push(<span key={k} className="text-cyan-400 font-semibold">{tok}</span>);
    } else if (/^\d/.test(tok)) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else if (/^[(),;=<>!*+/-]+$/.test(tok)) {
      nodes.push(<span key={k} className="text-slate-400">{tok}</span>);
    } else if (
      upper.startsWith('V$') ||
      upper.startsWith('GV$') ||
      upper.startsWith('DBA_') ||
      upper.startsWith('ALL_') ||
      upper.startsWith('USER_') ||
      upper === 'INFORMATION_SCHEMA' ||
      upper === 'PG_CATALOG'
    ) {
      nodes.push(<span key={k} className="text-sky-300 font-medium">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-slate-100">{tok}</span>);
    }
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < line.length) nodes.push(line.slice(lastIdx));
  return nodes;
}

function highlightRedisLine(line: string, keyPrefix: string): React.ReactNode {
  const tokenRegex = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\s+|[^\s"']+)/g;
  const nodes: React.ReactNode[] = [];
  let match: RegExpExecArray | null;
  let idx = 0;
  let sawCmd = false;

  while ((match = tokenRegex.exec(line)) !== null) {
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;
    if (/^\s+$/.test(tok)) {
      nodes.push(<React.Fragment key={k}>{tok}</React.Fragment>);
      continue;
    }
    if (!sawCmd) {
      sawCmd = true;
      const upper = tok.toUpperCase();
      const cls = REDIS_DANGEROUS_COMMANDS.has(upper)
        ? 'text-rose-400 font-semibold'
        : REDIS_COMMANDS.has(upper)
        ? 'text-cyan-400 font-semibold'
        : 'text-emerald-300 font-semibold';
      nodes.push(<span key={k} className={cls}>{tok}</span>);
      continue;
    }
    if (tok.startsWith('"') || tok.startsWith("'")) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else if (/^-?\d+(?:\.\d+)?$/.test(tok)) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else if (/^(?:EX|PX|NX|XX|KEEPTTL|MATCH|COUNT|TYPE|WITHSCORES|LIMIT|BYSCORE|BYLEX|REV|GET|SET)$/i.test(tok)) {
      nodes.push(<span key={k} className="text-purple-400 font-semibold">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-sky-200">{tok}</span>);
    }
  }
  return nodes;
}

/**
 * Highlights a Smart REPL statement (SQL*Plus / MySQL / PostgreSQL / SQLite / Redis / Python / Node / Mongo / Shell).
 * Preserves 100% of whitespace and line breaks.
 */
export function highlightReplStatement(
  statement: string,
  dialect?: string,
  keyPrefix = 'repl'
): React.ReactNode {
  if (!statement) return ' ';
  const d = (dialect || '').trim().toLowerCase();
  const isSql =
    SQL_LANGS.has(d) ||
    (!d &&
      /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|SHOW|DESC(?:RIBE)?|EXPLAIN|SET|GRANT|REVOKE|USE|DECLARE|BEGIN|COMMIT|ROLLBACK|PRAGMA|SPOOL|ARCHIVE|\\[a-z]+|\.[a-z]+)\b/i.test(
        statement
      ));
  const isRedis = d === 'redis';
  const isScript = d === 'python' || d === 'node' || d === 'mongo' || d === 'ruby' || d === 'php' || d === 'lua';

  const lines = statement.replace(/\r\n/g, '\n').split('\n');
  return lines.map((line, i) => {
    const k = `${keyPrefix}-${i}`;
    let content: React.ReactNode;
    if (isSql) {
      content = highlightSqlLine(line, k);
    } else if (isRedis) {
      content = highlightRedisLine(line, k);
    } else if (isScript) {
      content = highlightGenericCodeLine(line, k);
    } else {
      content = highlightShellCommand(line, k);
    }
    return (
      <React.Fragment key={k}>
        {content}
        {i < lines.length - 1 ? '\n' : null}
      </React.Fragment>
    );
  });
}

function highlightDiffLine(line: string): React.ReactNode {
  if (line.startsWith('diff --git') || line.startsWith('index ')) {
    return <span className="text-cyan-300 font-semibold">{line}</span>;
  }
  if (line.startsWith('+++')) {
    return <span className="text-emerald-300 font-bold">{line}</span>;
  }
  if (line.startsWith('---')) {
    return <span className="text-rose-300 font-bold">{line}</span>;
  }
  if (line.startsWith('@@')) {
    return <span className="text-purple-300 font-semibold bg-purple-500/10 block -mx-3 px-3">{line}</span>;
  }
  if (line.startsWith('+')) {
    return <span className="text-emerald-300 bg-emerald-500/10 block -mx-3 px-3">{line}</span>;
  }
  if (line.startsWith('-')) {
    return <span className="text-rose-300 bg-rose-500/10 block -mx-3 px-3">{line}</span>;
  }
  return <span className="text-slate-300">{line}</span>;
}

function highlightGenericCodeLine(line: string, keyPrefix: string): React.ReactNode {
  const tokenRegex =
    /(\/\/[^\n]*$|#[^\n]*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|@[a-zA-Z_][a-zA-Z0-9_]*|#\[[^\]]+\]|\b[a-zA-Z_][a-zA-Z0-9_]*(?=\s*\()|\b[A-Z][a-zA-Z0-9_]*\b|\b[a-zA-Z_][a-zA-Z0-9_]*\b|\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?\b)/g;

  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;

    if (tok.startsWith('//') || (tok.startsWith('#') && !tok.startsWith('#['))) {
      nodes.push(<span key={k} className="text-slate-500 italic">{tok}</span>);
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else if (tok.startsWith('@') || tok.startsWith('#[')) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else if (CODE_KEYWORDS.has(tok)) {
      nodes.push(<span key={k} className="text-purple-400 font-medium">{tok}</span>);
    } else if (/^(?:0x[0-9a-fA-F_]+|\d)/.test(tok)) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else if (match.index + tok.length < line.length && /^\s*\(/.test(line.slice(match.index + tok.length))) {
      nodes.push(<span key={k} className="text-sky-300">{tok}</span>);
    } else if (/^[A-Z][a-zA-Z0-9_]*$/.test(tok)) {
      nodes.push(<span key={k} className="text-cyan-300">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-slate-200">{tok}</span>);
    }

    lastIdx = tokenRegex.lastIndex;
  }

  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

/**
 * Pure-React syntax highlighter for fenced code blocks, AI command previews, and configs.
 */
export function highlightCode(code: string, lang?: string): React.ReactNode {
  if (!code) return null;
  const normalizedLang = (lang || '').trim().toLowerCase().split(/\s+/)[0];
  const lines = code.replace(/\r\n/g, '\n').split('\n');

  if (lines.length > MAX_HIGHLIGHT_LINES) {
    return <>{code}</>;
  }

  return lines.map((line, i) => {
    const keyPrefix = `cl-${i}`;
    let content: React.ReactNode;

    if (DIFF_LANGS.has(normalizedLang)) {
      content = highlightDiffLine(line);
      return <React.Fragment key={keyPrefix}>{content}{i < lines.length - 1 && !line.startsWith('+') && !line.startsWith('-') && !line.startsWith('@@') ? '\n' : ''}</React.Fragment>;
    }

    if (JSON_LANGS.has(normalizedLang)) {
      content = highlightJsonLine(line, keyPrefix);
    } else if (CONFIG_LANGS.has(normalizedLang)) {
      content = highlightConfigLine(line, normalizedLang, keyPrefix);
    } else if (SQL_LANGS.has(normalizedLang)) {
      content = highlightSqlLine(line, keyPrefix);
    } else if (SHELL_LANGS.has(normalizedLang)) {
      content = highlightShellCommand(line, keyPrefix);
    } else {
      content = highlightGenericCodeLine(line, keyPrefix);
    }

    return (
      <React.Fragment key={keyPrefix}>
        {content}
        {i < lines.length - 1 ? '\n' : null}
      </React.Fragment>
    );
  });
}

const MAX_EDITOR_HIGHLIGHT_LINES = 4000;
const XML_LANGS = new Set(['xml', 'html', 'htm', 'xhtml', 'svg', 'vue', 'plist', 'csproj', 'xsl']);
const CSS_LANGS = new Set(['css', 'scss', 'sass', 'less']);
const MARKDOWN_LANGS = new Set(['md', 'markdown', 'mdx']);
const LOG_LANGS = new Set(['log', 'out']);

/**
 * Infers a syntax-highlighting language token from a filename or path.
 */
export function detectLanguageFromFilename(filename: string): string {
  const base = (filename || '').split(/[\\/]/).pop()?.trim() || '';
  const lower = base.toLowerCase();
  if (!lower) return 'text';
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'dockerfile';
  if (lower === 'makefile' || lower === 'gnumakefile') return 'sh';
  if (lower === 'nginx.conf' || lower.endsWith('.nginx')) return 'nginx';
  if (
    lower === '.bashrc' ||
    lower === '.bash_profile' ||
    lower === '.profile' ||
    lower === '.zshrc' ||
    lower === '.kshrc'
  ) {
    return 'bash';
  }
  if (lower === '.env' || lower.startsWith('.env.')) return 'env';

  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx === -1 || dotIdx === lower.length - 1) return 'text';
  const ext = lower.slice(dotIdx + 1);

  switch (ext) {
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'ksh':
    case 'csh':
    case 'fish':
      return 'bash';
    case 'ps1':
    case 'psm1':
    case 'psd1':
      return 'powershell';
    case 'bat':
    case 'cmd':
      return 'cmd';
    case 'json':
    case 'jsonc':
    case 'json5':
      return 'json';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'toml':
      return 'toml';
    case 'ini':
    case 'conf':
    case 'cfg':
    case 'cnf':
    case 'properties':
    case 'service':
    case 'socket':
    case 'timer':
    case 'repo':
    case 'list':
    case 'tf':
    case 'tfvars':
      return 'conf';
    case 'sql':
    case 'pls':
    case 'pks':
    case 'pkb':
    case 'ddl':
    case 'dml':
      return 'sql';
    case 'xml':
    case 'html':
    case 'htm':
    case 'xhtml':
    case 'svg':
    case 'vue':
    case 'plist':
    case 'csproj':
    case 'xsl':
      return ext === 'html' || ext === 'htm' ? 'html' : 'xml';
    case 'css':
    case 'scss':
    case 'sass':
    case 'less':
      return ext;
    case 'md':
    case 'markdown':
    case 'mdx':
      return 'markdown';
    case 'diff':
    case 'patch':
      return 'diff';
    case 'log':
      return 'log';
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'py':
    case 'pyw':
      return 'python';
    case 'rs':
      return 'rust';
    case 'go':
      return 'go';
    case 'java':
    case 'kt':
    case 'kts':
    case 'scala':
      return 'java';
    case 'c':
    case 'h':
    case 'cc':
    case 'cpp':
    case 'cxx':
    case 'hpp':
    case 'cs':
    case 'php':
    case 'rb':
    case 'lua':
    case 'pl':
    case 'pm':
    case 'swift':
    case 'r':
    case '4gl':
    case 'per':
      return 'code';
    default:
      return 'text';
  }
}

export function getLanguageBadgeLabel(lang: string): string {
  const norm = (lang || 'text').toLowerCase();
  const map: Record<string, string> = {
    bash: 'SHELL',
    sh: 'SHELL',
    powershell: 'PWSH',
    cmd: 'BATCH',
    json: 'JSON',
    yaml: 'YAML',
    toml: 'TOML',
    conf: 'CONF',
    env: 'ENV',
    nginx: 'NGINX',
    dockerfile: 'DOCKER',
    sql: 'SQL',
    xml: 'XML',
    html: 'HTML',
    css: 'CSS',
    scss: 'SCSS',
    sass: 'SASS',
    less: 'LESS',
    markdown: 'MD',
    diff: 'DIFF',
    log: 'LOG',
    typescript: 'TS',
    javascript: 'JS',
    python: 'PY',
    rust: 'RUST',
    go: 'GO',
    java: 'JAVA',
    code: 'CODE',
    text: 'TEXT',
  };
  return map[norm] || norm.toUpperCase();
}

function highlightXmlLine(line: string, keyPrefix: string): React.ReactNode {
  const tokenRegex =
    /(<!--[\s\S]*?-->|<!--[^\n]*$|-->|<\/?[a-zA-Z0-9_:-]+|\/?>|\b[a-zA-Z0-9_:-]+(?==)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;
    if (tok.startsWith('<!--') || tok === '-->') {
      nodes.push(<span key={k} className="text-slate-500 italic">{tok}</span>);
    } else if (tok.startsWith('</') || tok.startsWith('<')) {
      nodes.push(<span key={k} className="text-sky-400 font-medium">{tok}</span>);
    } else if (tok === '>' || tok === '/>') {
      nodes.push(<span key={k} className="text-sky-400">{tok}</span>);
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    }
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

function highlightCssLine(line: string, keyPrefix: string): React.ReactNode {
  if (/^\s*\/\*/.test(line) || /^\s*\*/.test(line)) {
    return <span className="text-slate-500 italic">{line}</span>;
  }
  const tokenRegex =
    /(\/\*[\s\S]*?\*\/|@[a-zA-Z-]+|#[0-9a-fA-F]{3,8}\b|[.#][a-zA-Z_-][a-zA-Z0-9_-]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b[a-z-]+(?=\s*:)|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|s|ms|deg)?\b|!important)/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;
    if (tok.startsWith('/*')) {
      nodes.push(<span key={k} className="text-slate-500 italic">{tok}</span>);
    } else if (tok.startsWith('@') || tok === '!important') {
      nodes.push(<span key={k} className="text-purple-400 font-medium">{tok}</span>);
    } else if (/^#[0-9a-fA-F]{3,8}$/.test(tok)) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else if (tok.startsWith('.') || tok.startsWith('#')) {
      nodes.push(<span key={k} className="text-amber-300 font-medium">{tok}</span>);
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else if (/^\d/.test(tok)) {
      nodes.push(<span key={k} className="text-cyan-300">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-sky-300">{tok}</span>);
    }
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

function highlightMarkdownLine(line: string, keyPrefix: string): React.ReactNode {
  if (/^\s*#{1,6}\s/.test(line)) {
    return <span className="text-sky-300 font-semibold">{line}</span>;
  }
  if (/^\s*```/.test(line)) {
    return <span className="text-purple-400">{line}</span>;
  }
  if (/^\s*>\s?/.test(line)) {
    return <span className="text-slate-400 italic">{line}</span>;
  }
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|^\s*(?:[-*+]|\d+\.)\s)/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;
    if (tok.startsWith('`')) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else if (tok.startsWith('**')) {
      nodes.push(<span key={k} className="text-amber-200 font-semibold">{tok}</span>);
    } else if (tok.startsWith('[')) {
      nodes.push(<span key={k} className="text-cyan-300">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-indigo-400 font-semibold">{tok}</span>);
    }
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

function highlightLogLine(line: string, keyPrefix: string): React.ReactNode {
  const tokenRegex =
    /(\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b|\b(?:ERROR|FATAL|CRITICAL|PANIC|FAIL(?:ED)?|EXCEPTION)\b|\b(?:WARN(?:ING)?)\b|\b(?:INFO|NOTICE|OK|SUCCESS|DEBUG|TRACE)\b|\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|"(?:\\.|[^"\\])*")/gi;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    const upper = tok.toUpperCase();
    const k = `${keyPrefix}-${idx++}`;
    if (/^\d{4}-\d{2}-\d{2}/.test(tok)) {
      nodes.push(<span key={k} className="text-slate-500">{tok}</span>);
    } else if (/^(?:ERROR|FATAL|CRITICAL|PANIC|FAIL|EXCEPTION)/.test(upper)) {
      nodes.push(<span key={k} className="text-rose-400 font-semibold">{tok}</span>);
    } else if (upper.startsWith('WARN')) {
      nodes.push(<span key={k} className="text-amber-400 font-semibold">{tok}</span>);
    } else if (/^(?:INFO|NOTICE|OK|SUCCESS)$/.test(upper)) {
      nodes.push(<span key={k} className="text-emerald-400 font-medium">{tok}</span>);
    } else if (/^(?:DEBUG|TRACE)$/.test(upper)) {
      nodes.push(<span key={k} className="text-sky-400">{tok}</span>);
    } else if (tok.startsWith('"')) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-cyan-300">{tok}</span>);
    }
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

function highlightInlineDiffLine(line: string): React.ReactNode {
  if (line.startsWith('diff --git') || line.startsWith('index ')) {
    return <span className="text-cyan-300 font-semibold">{line}</span>;
  }
  if (line.startsWith('+++')) {
    return <span className="text-emerald-300 font-semibold">{line}</span>;
  }
  if (line.startsWith('---')) {
    return <span className="text-rose-300 font-semibold">{line}</span>;
  }
  if (line.startsWith('@@')) {
    return <span className="text-purple-300 font-semibold">{line}</span>;
  }
  if (line.startsWith('+')) {
    return <span className="text-emerald-300">{line}</span>;
  }
  if (line.startsWith('-')) {
    return <span className="text-rose-300">{line}</span>;
  }
  return <span className="text-slate-300">{line}</span>;
}

function highlightLineWithSearchOverlay(
  line: string,
  searchQuery: string,
  matchCase: boolean,
  keyPrefix: string
): React.ReactNode {
  const q = matchCase ? searchQuery : searchQuery.toLowerCase();
  const hay = matchCase ? line : line.toLowerCase();
  const parts: React.ReactNode[] = [];
  let pos = 0;
  let idx = 0;
  while (pos < line.length) {
    const found = hay.indexOf(q, pos);
    if (found === -1) {
      parts.push(line.slice(pos));
      break;
    }
    if (found > pos) {
      parts.push(line.slice(pos, found));
    }
    parts.push(
      <mark key={`${keyPrefix}-m-${idx++}`} className="bg-amber-400/35 text-amber-100 rounded-xs">
        {line.slice(found, found + searchQuery.length)}
      </mark>
    );
    pos = found + searchQuery.length;
  }
  return parts;
}

/**
 * Pixel-aligned syntax highlighter for the File Manager built-in text editor backdrop `<pre>`.
 * Guarantees 1:1 character & line-height alignment with an overlaid transparent `<textarea>`.
 */
export function highlightEditorCode(
  code: string,
  lang: string,
  searchQuery?: string,
  matchCase: boolean = false
): React.ReactNode {
  if (!code) return null;
  const normalizedLang = (lang || 'text').trim().toLowerCase();
  const lines = code.split('\n');

  if (lines.length > MAX_EDITOR_HIGHLIGHT_LINES) {
    return <span className="text-slate-200">{code}</span>;
  }

  const hasQuery = Boolean(searchQuery && searchQuery.length > 0);
  const qLower = hasQuery && !matchCase ? searchQuery!.toLowerCase() : searchQuery || '';

  return lines.map((line, i) => {
    const keyPrefix = `ed-${i}`;
    let content: React.ReactNode;

    if (!line) {
      content = null;
    } else if (
      hasQuery &&
      (matchCase ? line.includes(searchQuery!) : line.toLowerCase().includes(qLower))
    ) {
      content = highlightLineWithSearchOverlay(line, searchQuery!, matchCase, keyPrefix);
    } else if (DIFF_LANGS.has(normalizedLang)) {
      content = highlightInlineDiffLine(line);
    } else if (JSON_LANGS.has(normalizedLang)) {
      content = highlightJsonLine(line, keyPrefix);
    } else if (CONFIG_LANGS.has(normalizedLang)) {
      content = highlightConfigLine(line, normalizedLang, keyPrefix);
    } else if (SQL_LANGS.has(normalizedLang)) {
      content = highlightSqlLine(line, keyPrefix);
    } else if (SHELL_LANGS.has(normalizedLang) && normalizedLang !== '') {
      content = highlightShellCommand(line, keyPrefix);
    } else if (XML_LANGS.has(normalizedLang)) {
      content = highlightXmlLine(line, keyPrefix);
    } else if (CSS_LANGS.has(normalizedLang)) {
      content = highlightCssLine(line, keyPrefix);
    } else if (MARKDOWN_LANGS.has(normalizedLang)) {
      content = highlightMarkdownLine(line, keyPrefix);
    } else if (LOG_LANGS.has(normalizedLang)) {
      content = highlightLogLine(line, keyPrefix);
    } else if (normalizedLang === 'text') {
      content = highlightConfigLine(line, 'conf', keyPrefix);
    } else {
      content = highlightGenericCodeLine(line, keyPrefix);
    }

    return (
      <React.Fragment key={keyPrefix}>
        {content}
        {i < lines.length - 1 ? '\n' : null}
      </React.Fragment>
    );
  });
}
