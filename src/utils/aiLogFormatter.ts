import type { AiSuggestion, ExecutionReview } from '../types';
import { parseStructuredCommandOutput } from './structuredOutput';

/**
 * Formats an optional Markdown pipe table from structured AI review headers/rows.
 */
export function formatMarkdownTable(headers?: string[], rows?: string[][]): string {
  if (!headers || headers.length === 0 || !rows || rows.length === 0) {
    return '';
  }
  const escapeCell = (val: string) =>
    String(val ?? '')
      .replace(/\r?\n/g, ' ')
      .replace(/\|/g, '\\|')
      .trim();

  const colCount = Math.max(
    headers.length,
    ...rows.map((r) => (Array.isArray(r) ? r.length : 0))
  );
  const normHeaders = Array.from({ length: colCount }, (_, idx) => escapeCell(headers[idx] ?? ''));
  const sep = Array.from({ length: colCount }, () => '---');
  const lines = [
    `| ${normHeaders.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((row) => {
      const cells = Array.from({ length: colCount }, (_, idx) =>
        escapeCell(Array.isArray(row) ? (row[idx] ?? '') : '')
      );
      return `| ${cells.join(' | ')} |`;
    }),
  ];
  return lines.join('\n');
}

/**
 * Formats the complete AI Review Card content for isolated per-session audit logs (`[AI REVIEW]`),
 * preserving summary, structured diagnostic table, all bullet findings, recommendation, and next command.
 */
export function formatAiReviewLog(
  rev: ExecutionReview,
  opts?: {
    agentStep?: number;
    maxAgentSteps?: number;
    goal?: string;
    timestamp?: string;
  }
): string {
  const ts = opts?.timestamp || new Date().toLocaleTimeString();
  const statusTag = rev.is_goal_met ? 'GOAL MET' : 'NEEDS ATTENTION';
  const stepTag =
    opts?.agentStep && opts.agentStep > 0
      ? ` | Step ${opts.agentStep}${opts.maxAgentSteps ? `/${opts.maxAgentSteps}` : ''}`
      : '';

  const lines: string[] = [`[${ts}] [AI REVIEW] (${statusTag}${stepTag})`];

  const goal = (opts?.goal || rev.goal || '').trim();
  if (goal) {
    lines.push(`Goal: ${goal}`);
  }
  if (rev.executed_command && rev.executed_command.trim()) {
    lines.push(`Executed Command: $ ${rev.executed_command.trim()}`);
  }
  if (rev.summary && rev.summary.trim()) {
    lines.push(`Summary: ${rev.summary.trim()}`);
  }

  const tableMd = formatMarkdownTable(rev.table_headers, rev.table_rows);
  if (tableMd) {
    lines.push('Details Table:');
    lines.push(tableMd);
  }

  if (Array.isArray(rev.analysis) && rev.analysis.length > 0) {
    const cleanBullets = rev.analysis.map((a) => String(a || '').trim()).filter(Boolean);
    if (cleanBullets.length > 0) {
      lines.push('Diagnostic Analysis:');
      for (const bullet of cleanBullets) {
        lines.push(`  - ${bullet}`);
      }
    }
  }

  if (rev.recommendation && rev.recommendation.trim()) {
    lines.push(`Recommendation: ${rev.recommendation.trim()}`);
  }
  if (rev.next_command && rev.next_command.trim()) {
    lines.push(`Suggested Next Command: $ ${rev.next_command.trim()}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Formats an AI Review Card for clipboard copy ("Copy Review"), including the structured table.
 */
export function formatAiReviewCopyText(
  review: ExecutionReview,
  labels: {
    title: string;
    analysisTitle: string;
    recommendationPrefix: string;
    nextCmdPrefix: string;
  }
): string {
  const tableMd = formatMarkdownTable(review.table_headers, review.table_rows);
  return [
    `[${labels.title}] ${review.summary}`,
    tableMd ? `\n${tableMd}` : '',
    review.analysis?.length
      ? `\n${labels.analysisTitle}\n${review.analysis.map((a) => `• ${a}`).join('\n')}`
      : '',
    review.recommendation ? `\n${labels.recommendationPrefix}${review.recommendation}` : '',
    review.next_command ? `\n${labels.nextCmdPrefix} ${review.next_command}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Formats the complete AI Plan / Approval Card content for isolated per-session audit logs (`[AI PLAN]`),
 * preserving risk assessment, matched skill, tool steps, KB references, explanation, and suggested command.
 */
export function formatAiPlanLog(
  sug: AiSuggestion,
  opts?: {
    goal?: string;
    timestamp?: string;
  }
): string {
  const ts = opts?.timestamp || new Date().toLocaleTimeString();
  const riskTag = sug.risk_level ? ` | Risk: ${sug.risk_level.toUpperCase()}` : '';
  const skillTag = sug.matched_skill ? ` | Skill: ${sug.matched_skill}` : '';

  const lines: string[] = [`[${ts}] [AI PLAN]${riskTag}${skillTag}`];

  const goal = (opts?.goal || sug.prompt || '').trim();
  if (goal) {
    lines.push(`Goal: ${goal}`);
  }
  if (sug.risk_reason && sug.risk_reason.trim()) {
    lines.push(`Risk Reason: ${sug.risk_reason.trim()}`);
  }
  if (sug.explanation && sug.explanation.trim()) {
    lines.push(`Explanation: ${sug.explanation.trim()}`);
  }
  if (Array.isArray(sug.tool_steps) && sug.tool_steps.length > 0) {
    lines.push('Tool Steps:');
    for (const step of sug.tool_steps) {
      const action = step.action ? ` (${step.action})` : '';
      lines.push(`  - [${step.status}] ${step.tool_name}${action}: ${step.summary}`);
    }
  }
  if (Array.isArray(sug.kb_hits) && sug.kb_hits.length > 0) {
    lines.push(`KB References: ${sug.kb_hits.join(', ')}`);
  }
  if (sug.command && sug.command.trim()) {
    lines.push(`Suggested Command: $ ${sug.command.trim()}`);
  }

  return `${lines.join('\n')}\n`;
}

const LOG_ENTRY_AI_RE = /^(?:\[[^\]]+\]\s*)?\[(AI PROMPT|AI PLAN|AI REVIEW)\](.*)$/i;
const LOG_ENTRY_CMD_RE =
  /^\[((?:上午|下午|凌晨|中午|晚上)?\s*\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?)\]\s+(.*)$/i;
const STRUCTURED_LABEL_RE =
  /^(Goal|Executed Command|Summary|Details Table|Diagnostic Analysis|Recommendation|Suggested Next Command|Suggested Command|Risk Reason|Explanation|Tool Steps|KB References|Knowledge Base):(.*)$/;

const LOG_ASCII_BOX_BORDER_RE = /^\+(?:-+\+)+$/;
const LOG_UNICODE_BOX_BORDER_RE = /^[┌├└](?:─+[┬┼┴])*─+[┐┤┘]$/;
const LOG_PSQL_SEP_RE = /^-+(?:\+-+)+$/;
const LOG_UNICODE_PSQL_SEP_RE = /^─+(?:┼─+)+$/;

function splitLogBoxRow(line: string): string[] | null {
  const trimmed = line.trim();
  const delim =
    trimmed.startsWith('|') && trimmed.endsWith('|')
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

/** Strips a leading shell or SQL REPL prompt from a logged command header line. */
function stripCommandPromptPrefix(commandLine: string): string {
  const t = (commandLine || '').trim();
  const stripped = t
    .replace(/^\[(?:MCP|Copilot)\]\s+/i, '')
    .replace(/^(?:(?:mysql|mariadb|sqlite|postgres|psql|duckdb|clickhouse)[^>]*>|SQL>|PS[^>]*>|\[[^\]]+\][#$]|[#$])\s+/i, '')
    .trim();
  return stripped || t;
}

/** Returns true when a shell command chains multiple commands (`&&`, `||`, `;`, newline) outside quotes. */
function isCompoundShellCommand(command: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '\n' || ch === ';') {
      return true;
    } else if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      return true;
    }
  }
  return false;
}

/**
 * Formats a terminal command output block into mixed Markdown segments by converting
 * embedded ASCII/Unicode box tables (MySQL, MariaDB, SQLite, ClickHouse) and PostgreSQL/DuckDB
 * pipe tables into GFM Markdown tables, while preserving non-table lines inside fenced `text` blocks.
 */
function formatTerminalOutputSegmentsToMarkdown(output: string, commandLine?: string): string {
  const lines = output.split('\n');
  const segments: string[] = [];
  let rawBuf: string[] = [];
  let convertedAnyTable = false;

  const flushRaw = () => {
    while (rawBuf.length > 0 && !rawBuf[0].trim()) rawBuf.shift();
    while (rawBuf.length > 0 && !rawBuf[rawBuf.length - 1].trim()) rawBuf.pop();
    if (rawBuf.length > 0) {
      const text = rawBuf.join('\n');
      const safeFence = text.includes('```') ? '~~~~' : '```';
      segments.push(`${safeFence}text\n${text}\n${safeFence}`);
    }
    rawBuf = [];
  };

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();

    // 1. ASCII (+---+) or Unicode (┌─┬─┐) box table (MySQL / MariaDB / SQLite / ClickHouse)
    if (
      i + 3 < lines.length &&
      (LOG_ASCII_BOX_BORDER_RE.test(trimmed) || LOG_UNICODE_BOX_BORDER_RE.test(trimmed))
    ) {
      const headers = splitLogBoxRow(lines[i + 1]);
      const mid = lines[i + 2].trim();
      if (
        headers &&
        headers.length > 0 &&
        headers.every((h) => Boolean(h)) &&
        (LOG_ASCII_BOX_BORDER_RE.test(mid) || LOG_UNICODE_BOX_BORDER_RE.test(mid))
      ) {
        const colCount = headers.length;
        const rows: string[][] = [];
        let j = i + 3;
        let closed = false;
        while (j < lines.length) {
          const t = lines[j].trim();
          if (LOG_ASCII_BOX_BORDER_RE.test(t) || LOG_UNICODE_BOX_BORDER_RE.test(t)) {
            closed = true;
            j++;
            break;
          }
          const cells = splitLogBoxRow(lines[j]);
          if (!cells || cells.length !== colCount) break;
          rows.push(cells);
          j++;
        }
        if (rows.length > 0 && (closed || j === lines.length || !lines[j].trim())) {
          flushRaw();
          segments.push(formatMarkdownTable(headers, rows));
          convertedAnyTable = true;
          i = j;
          continue;
        }
      }
    }

    // 2. PostgreSQL `psql` / DuckDB pipe table (`col1 | col2` over `---+---`)
    if (i + 2 < lines.length) {
      const sep = lines[i + 1].trim();
      const isAsciiSep = LOG_PSQL_SEP_RE.test(sep);
      const isUnicodeSep = !isAsciiSep && LOG_UNICODE_PSQL_SEP_RE.test(sep);
      if (isAsciiSep || isUnicodeSep) {
        const delim = isUnicodeSep ? '│' : '|';
        const headerLine = lines[i];
        if (headerLine.includes(delim)) {
          const headers = headerLine.split(delim).map((h) => h.trim());
          if (headers.length >= 2 && headers.every((h) => Boolean(h))) {
            const colCount = headers.length;
            const rows: string[][] = [];
            let j = i + 2;
            while (j < lines.length) {
              const raw = lines[j];
              const t = raw.trim();
              if (!t || /^\(\d+\s+rows?\)$/i.test(t)) break;
              if (!raw.includes(delim)) break;
              const parts = raw.split(delim).map((c) => c.trim());
              if (parts.length !== colCount) break;
              const isContinuation =
                rows.length > 0 &&
                parts.slice(0, colCount - 1).every((c) => c === '') &&
                parts[colCount - 1] !== '';
              if (isContinuation) {
                const prev = rows[rows.length - 1];
                const prevLast = (prev[colCount - 1] || '').replace(/\s*\+$/, '').trim();
                prev[colCount - 1] = prevLast
                  ? `${prevLast}; ${parts[colCount - 1]}`
                  : parts[colCount - 1];
              } else {
                rows.push(parts);
              }
              j++;
            }
            if (rows.length > 0) {
              flushRaw();
              segments.push(formatMarkdownTable(headers, rows));
              convertedAnyTable = true;
              i = j;
              continue;
            }
          }
        }
      }
    }

    rawBuf.push(lines[i]);
    i++;
  }

  flushRaw();

  // 3. Fallback: convert single-command structured CLI tables (`df -h`, `free -h`, `docker ps`, `kubectl`, etc.)
  // Guard against compound commands (`&&`, `;`) or mixed multi-section outputs so audit lines are never dropped.
  if (!convertedAnyTable && commandLine) {
    const cleanCmd = stripCommandPromptPrefix(commandLine);
    if (!isCompoundShellCommand(cleanCmd)) {
      const structured = parseStructuredCommandOutput(cleanCmd, output);
      if (structured && structured.headers.length > 0 && structured.rows.length > 0) {
        const nonEmptyLines = lines.filter((l) => l.trim().length > 0);
        const mostlyCovered =
          structured.kind === 'ip_addr' || nonEmptyLines.length <= structured.rows.length * 2 + 4;
        if (mostlyCovered) {
          return formatMarkdownTable(
            structured.headers,
            structured.rows.map((r) => r.cells.map((c) => (c === '—' ? '' : c)))
          );
        }
      }
    }
  }

  return segments.join('\n\n');
}

function stripLogAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

/**
 * Converts a mixed Atermio session audit log (combining timestamped CLI command blocks and
 * `[AI PROMPT]` / `[AI PLAN]` / `[AI REVIEW]` Markdown sections) into clean GitHub-Flavored
 * Markdown so AI tables, lists, headings, and code blocks render richly while raw terminal
 * command outputs preserve monospace alignment inside fenced blocks.
 */
export function formatSessionLogForMarkdown(rawLog: string): string {
  if (!rawLog || !rawLog.trim()) return '';
  const clean = stripLogAnsi(rawLog).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n');

  const hasStructuredLogMarkers = lines.some(
    (l) => LOG_ENTRY_AI_RE.test(l.trim()) || LOG_ENTRY_CMD_RE.test(l.trim())
  );
  if (!hasStructuredLogMarkers) {
    return clean;
  }

  type Section =
    | { kind: 'ai'; tag: string; headerTail: string; lines: string[] }
    | { kind: 'cmd'; timestamp: string; commandLine: string; lines: string[] }
    | { kind: 'raw'; lines: string[] };

  const sections: Section[] = [];
  let current: Section | null = null;
  let insideFence = false;

  const pushCurrent = () => {
    if (current) sections.push(current);
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (current?.kind === 'ai' && trimmed.startsWith('```')) {
      insideFence = !insideFence;
      current.lines.push(line);
      continue;
    }

    if (!insideFence) {
      const aiMatch = trimmed.match(LOG_ENTRY_AI_RE);
      if (aiMatch) {
        pushCurrent();
        current = {
          kind: 'ai',
          tag: aiMatch[1].toUpperCase(),
          headerTail: (aiMatch[2] || '').trim(),
          lines: [],
        };
        continue;
      }

      const cmdMatch = trimmed.match(LOG_ENTRY_CMD_RE);
      if (cmdMatch) {
        pushCurrent();
        current = {
          kind: 'cmd',
          timestamp: cmdMatch[1],
          commandLine: cmdMatch[2],
          lines: [],
        };
        continue;
      }
    }

    if (!current) {
      if (!trimmed) continue;
      current = { kind: 'raw', lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  pushCurrent();

  const mdParts: string[] = [];
  for (const sec of sections) {
    if (sec.kind === 'ai') {
      const heading = sec.headerTail ? `### [${sec.tag}] ${sec.headerTail}` : `### [${sec.tag}]`;
      if (sec.tag === 'AI PROMPT') {
        const body = [sec.headerTail, ...sec.lines].map((s) => s.trim()).filter(Boolean).join('\n');
        mdParts.push(`> **AI PROMPT**: ${body}`);
        continue;
      }

      let bodyFence = false;
      const formattedBody: string[] = [];
      for (const rawLine of sec.lines) {
        const t = rawLine.trim();
        if (t.startsWith('```')) {
          bodyFence = !bodyFence;
          formattedBody.push(rawLine);
          continue;
        }
        if (bodyFence) {
          formattedBody.push(rawLine);
          continue;
        }
        const lbl = rawLine.match(STRUCTURED_LABEL_RE);
        if (lbl) {
          const val = lbl[2].trim();
          if (formattedBody.length > 0 && formattedBody[formattedBody.length - 1] !== '') {
            formattedBody.push('');
          }
          if (
            (lbl[1] === 'Executed Command' ||
              lbl[1] === 'Suggested Next Command' ||
              lbl[1] === 'Suggested Command') &&
            val
          ) {
            formattedBody.push(`**${lbl[1]}**: \`${val.replace(/`/g, '\\`')}\``);
          } else {
            formattedBody.push(val ? `**${lbl[1]}**: ${val}` : `**${lbl[1]}**:`);
          }
          formattedBody.push('');
          continue;
        }
        // Ensure a blank line precedes the start of a Markdown pipe table
        if (
          t.startsWith('|') &&
          formattedBody.length > 0 &&
          formattedBody[formattedBody.length - 1] !== '' &&
          !formattedBody[formattedBody.length - 1].trim().startsWith('|')
        ) {
          formattedBody.push('');
        }
        formattedBody.push(rawLine);
      }

      const bodyText = formattedBody.join('\n').trim();
      mdParts.push(bodyText ? `${heading}\n\n${bodyText}` : heading);
    } else if (sec.kind === 'cmd') {
      const header = `#### \`[${sec.timestamp}]\` \`${sec.commandLine.replace(/`/g, '\\`')}\``;
      const outBody = sec.lines.join('\n').trimEnd();
      if (outBody.trim()) {
        const renderedBody = formatTerminalOutputSegmentsToMarkdown(outBody, sec.commandLine);
        mdParts.push(`${header}\n\n${renderedBody}`);
      } else {
        mdParts.push(header);
      }
    } else {
      const text = sec.lines.join('\n').trim();
      if (text) {
        mdParts.push(formatTerminalOutputSegmentsToMarkdown(text));
      }
    }
  }

  return mdParts.join('\n\n---\n\n');
}
