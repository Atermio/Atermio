import React from 'react';

const MAX_HIGHLIGHT_LINES = 800;

const SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'powershell', 'ps1', 'pwsh', 'cmd', 'bat', 'cli', 'switch', '']);
const JSON_LANGS = new Set(['json', 'jsonc', 'json5']);
const CONFIG_LANGS = new Set(['yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'dotenv', 'properties', 'nginx', 'dockerfile', 'docker']);
const SQL_LANGS = new Set(['sql', 'mysql', 'postgresql', 'postgres', 'psql', 'sqlite']);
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
  'ALTER', 'DROP', 'TABLE', 'DATABASE', 'INDEX', 'VIEW', 'SCHEMA', 'JOIN', 'LEFT', 'RIGHT',
  'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE',
  'ILIKE', 'BETWEEN', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'GROUP', 'BY', 'ORDER',
  'ASC', 'DESC', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'ALL', 'PRIMARY', 'KEY',
  'FOREIGN', 'REFERENCES', 'DEFAULT', 'CONSTRAINT', 'UNIQUE', 'SHOW', 'DESCRIBE', 'EXPLAIN',
  'USE', 'GRANT', 'REVOKE', 'COMMIT', 'ROLLBACK', 'BEGIN', 'TRANSACTION', 'TRUNCATE', 'COUNT',
  'SUM', 'AVG', 'MIN', 'MAX',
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
  const tokenRegex = /('(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*$|\b[A-Za-z_][A-Za-z0-9_]*\b|\b\d+(?:\.\d+)?\b|[(),;=<>!*+-]+)/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) nodes.push(line.slice(lastIdx, match.index));
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;
    if (tok.startsWith('--')) {
      nodes.push(<span key={k} className="text-slate-500 italic">{tok}</span>);
    } else if (tok.startsWith("'") || tok.startsWith('"')) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else if (SQL_KEYWORDS.has(tok.toUpperCase())) {
      nodes.push(<span key={k} className="text-purple-400 font-semibold">{tok}</span>);
    } else if (/^\d/.test(tok)) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else if (/^[(),;=<>!*+-]+$/.test(tok)) {
      nodes.push(<span key={k} className="text-slate-400">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-sky-200">{tok}</span>);
    }
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < line.length) nodes.push(line.slice(lastIdx));
  return nodes;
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
