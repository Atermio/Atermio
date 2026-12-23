import type { AiSuggestion, ExecutionReview } from '../types';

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
