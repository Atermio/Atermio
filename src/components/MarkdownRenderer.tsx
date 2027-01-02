import React from 'react';
import { CheckSquare, Square, ExternalLink, Info, AlertTriangle, Lightbulb, ShieldAlert } from 'lucide-react';
import { highlightCode } from '../utils/codeHighlighter';

export interface MarkdownRendererProps {
  content: string;
  renderCodeBlock?: (code: string, lang: string, blockIndex: number) => React.ReactNode;
  className?: string;
}

type AlignType = 'left' | 'center' | 'right';

/**
 * Renders inline GitHub-Flavored Markdown tokens (inline code, bold, italic, strikethrough, links)
 * into pure React elements (100% XSS-safe, never uses dangerouslySetInnerHTML).
 */
export function renderInlineMarkdown(text: string, keyPrefix = 'in', depth = 0): React.ReactNode[] {
  if (!text) return [];
  if (depth >= 6) return [text];
  const nodes: React.ReactNode[] = [];
  // Combined inline GFM tokenizer:
  // 1: `inline code`
  // 2,3: [link label](https://url)
  // 4: ***bold italic***
  // 5: **bold** (supports CJK & trailing space before closing ** often emitted by LLMs)
  // 6: __bold__
  // 7: ~~strikethrough~~
  // 8: *italic*
  const tokenRegex =
    /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*\*([^\n]+?)\*\*\*|\*\*([^\n]+?)\*\*|__([^\n]+?)__|~~([^\n]+?)~~|\*(?!\s)([^\n*]+?)\*/g;

  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }

    const k = `${keyPrefix}-${tokenIdx++}`;

    if (match[1] !== undefined) {
      // `inline code`
      nodes.push(
        <code
          key={k}
          className="px-1.5 py-0.5 mx-0.5 rounded bg-slate-800/95 border border-slate-700/75 text-cyan-300 font-mono text-[11px] break-all"
        >
          {match[1]}
        </code>
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      // [label](url)
      nodes.push(
        <a
          key={k}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-0.5 text-sky-400 hover:text-sky-300 underline underline-offset-2 break-all"
        >
          <span>{renderInlineMarkdown(match[2], `${k}-lbl`, depth + 1)}</span>
          <ExternalLink className="w-2.5 h-2.5 inline shrink-0" />
        </a>
      );
    } else if (match[4] !== undefined) {
      // ***bold italic***
      nodes.push(
        <strong key={k} className="font-semibold italic text-white">
          {renderInlineMarkdown(match[4].trim(), `${k}-bi`, depth + 1)}
        </strong>
      );
    } else if (match[5] !== undefined || match[6] !== undefined) {
      // **bold** or __bold__
      const inner = (match[5] ?? match[6] ?? '').trim();
      nodes.push(
        <strong key={k} className="font-semibold text-white">
          {renderInlineMarkdown(inner, `${k}-b`, depth + 1)}
        </strong>
      );
    } else if (match[7] !== undefined) {
      // ~~strikethrough~~
      nodes.push(
        <del key={k} className="text-slate-500 line-through">
          {renderInlineMarkdown(match[7], `${k}-s`, depth + 1)}
        </del>
      );
    } else if (match[8] !== undefined) {
      // *italic*
      nodes.push(
        <em key={k} className="italic text-slate-200">
          {renderInlineMarkdown(match[8], `${k}-i`, depth + 1)}
        </em>
      );
    }

    lastIdx = tokenRegex.lastIndex;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }

  return nodes;
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim();
  if (!t.includes('|') || !t.includes('-')) return false;
  return /^(?:\|\s*:?-{2,}:?\s*\||\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?)$/.test(t);
}

function matchCodeFenceOpen(trimmedLine: string): { char: '`' | '~'; len: number; lang: string } | null {
  const m = trimmedLine.match(/^(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const ch = m[1][0] as '`' | '~';
  const lang = m[2].trim();
  // CommonMark: backtick info strings cannot contain backticks
  if (ch === '`' && lang.includes('`')) return null;
  return { char: ch, len: m[1].length, lang };
}

function isMatchingCodeFenceClose(trimmedLine: string, fence: { char: '`' | '~'; len: number }): boolean {
  if (!trimmedLine.startsWith(fence.char.repeat(fence.len))) return false;
  for (let idx = 0; idx < trimmedLine.length; idx++) {
    if (trimmedLine[idx] !== fence.char) return false;
  }
  return true;
}

function splitTableRowCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(sepLine: string, colCount: number): AlignType[] {
  const raw = splitTableRowCells(sepLine);
  const aligns: AlignType[] = [];
  for (let i = 0; i < colCount; i++) {
    const spec = (raw[i] || '').trim();
    if (spec.startsWith(':') && spec.endsWith(':')) aligns.push('center');
    else if (spec.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function isHorizontalRule(line: string): boolean {
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim());
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({
  content,
  renderCodeBlock,
  className = '',
}) => {
  if (!content) return null;

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const elements: React.ReactNode[] = [];
  let i = 0;
  let codeBlockIdx = 0;

  while (i < lines.length) {
    const loopStartIdx = i;
    const line = lines[i];
    const trimmed = line.trim();

    // 1. Blank lines
    if (!trimmed) {
      i++;
      continue;
    }

    // 2. Fenced Code Blocks (```lang ... ``` or ~~~lang ... ~~~)
    const openFence = matchCodeFenceOpen(trimmed);
    if (openFence) {
      const lang = openFence.lang;
      i++;
      const codeLines: string[] = [];
      while (i < lines.length && !isMatchingCodeFenceClose(lines[i].trim(), openFence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && isMatchingCodeFenceClose(lines[i].trim(), openFence)) {
        i++; // Skip closing fence
      }
      const codeBody = codeLines.join('\n');
      const currentCodeIdx = codeBlockIdx++;
      if (renderCodeBlock) {
        elements.push(
          <React.Fragment key={`code-${currentCodeIdx}`}>
            {renderCodeBlock(codeBody, lang, currentCodeIdx)}
          </React.Fragment>
        );
      } else {
        elements.push(
          <div
            key={`code-${currentCodeIdx}`}
            className="my-2 rounded-xl border border-slate-800/90 bg-[#070b14] overflow-hidden"
          >
            {lang && (
              <div className="px-3 py-1 bg-slate-900/80 border-b border-slate-800/80 text-[10px] font-mono uppercase text-slate-400">
                {lang}
              </div>
            )}
            <pre className="p-3 text-xs font-mono text-slate-200 overflow-x-auto whitespace-pre leading-relaxed">
              {highlightCode(codeBody, lang)}
            </pre>
          </div>
        );
      }
      continue;
    }

    // 3. Horizontal Rule (---, ***, ___)
    if (isHorizontalRule(trimmed)) {
      elements.push(<hr key={`hr-${i}`} className="my-3 border-slate-800/90" />);
      i++;
      continue;
    }

    // 4. ATX Headings (# ~ ######)
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      const hk = `h-${i}`;
      if (level === 1) {
        elements.push(
          <h1
            key={hk}
            className="text-sm font-bold text-white mt-3 mb-2 pb-1.5 border-b border-slate-800/90 leading-snug"
          >
            {renderInlineMarkdown(headingText, hk)}
          </h1>
        );
      } else if (level === 2) {
        elements.push(
          <h2
            key={hk}
            className="text-[13px] font-bold text-white mt-3 mb-2 pb-1 border-b border-slate-800/70 flex items-center gap-1.5 leading-snug"
          >
            <span className="w-1 h-3.5 rounded-full bg-indigo-500 shrink-0" />
            <span>{renderInlineMarkdown(headingText, hk)}</span>
          </h2>
        );
      } else if (level === 3) {
        elements.push(
          <h3
            key={hk}
            className="text-xs font-semibold text-indigo-200 mt-2.5 mb-1.5 flex items-center gap-1.5 leading-snug"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-sky-400 shrink-0" />
            <span>{renderInlineMarkdown(headingText, hk)}</span>
          </h3>
        );
      } else {
        elements.push(
          <h4 key={hk} className="text-xs font-semibold text-slate-200 mt-2 mb-1 leading-snug">
            {renderInlineMarkdown(headingText, hk)}
          </h4>
        );
      }
      i++;
      continue;
    }

    // 5. GFM Tables (Header line with `|` followed immediately by Separator line `|---|---|`)
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRowCells(line);
      const colCount = headers.length;
      const alignments = parseTableAlignments(lines[i + 1], colCount);
      i += 2;
      const rows: string[][] = [];
      while (
        i < lines.length &&
        lines[i].trim().includes('|') &&
        !matchCodeFenceOpen(lines[i].trim())
      ) {
        const rawCells = splitTableRowCells(lines[i]);
        const normalizedRow = Array.from({ length: colCount }, (_, cIdx) => rawCells[cIdx] ?? '');
        rows.push(normalizedRow);
        i++;
      }

      const tk = `tbl-${i}`;
      elements.push(
        <div
          key={tk}
          className="my-2.5 overflow-x-auto rounded-lg border border-slate-700/80 bg-[#0c1422] shadow-sm"
        >
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-[#162742] text-slate-100 font-semibold border-b border-slate-700/80">
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    style={{ textAlign: alignments[hIdx] }}
                    className="px-2.5 py-1.5 border-r border-slate-700/50 last:border-r-0 whitespace-nowrap"
                  >
                    {renderInlineMarkdown(h, `${tk}-th-${hIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr
                  key={rIdx}
                  className="border-b border-slate-800/80 last:border-b-0 hover:bg-slate-800/40 transition-colors"
                >
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      style={{ textAlign: alignments[cIdx] }}
                      className={`px-2.5 py-1.5 border-r border-slate-800/60 last:border-r-0 leading-relaxed ${
                        cIdx === 0 ? 'font-medium text-slate-200 whitespace-nowrap' : 'text-slate-300'
                      }`}
                    >
                      {cell ? renderInlineMarkdown(cell, `${tk}-td-${rIdx}-${cIdx}`) : <span className="text-slate-600">—</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // 6. Blockquotes & GitHub Alerts (`> ...`)
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const firstLine = quoteLines[0] || '';
      const alertMatch = firstLine.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      const qk = `bq-${i}`;
      if (alertMatch) {
        const kind = alertMatch[1].toUpperCase();
        const restFirst = alertMatch[2];
        const bodyLines = [restFirst, ...quoteLines.slice(1)].filter(Boolean);
        const palette =
          kind === 'WARNING' || kind === 'CAUTION'
            ? {
                box: 'bg-amber-950/30 border-amber-500/40 text-amber-200',
                icon: <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />,
              }
            : kind === 'TIP'
            ? {
                box: 'bg-emerald-950/30 border-emerald-500/40 text-emerald-200',
                icon: <Lightbulb className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />,
              }
            : kind === 'IMPORTANT'
            ? {
                box: 'bg-indigo-950/35 border-indigo-500/40 text-indigo-200',
                icon: <ShieldAlert className="w-3.5 h-3.5 text-indigo-400 shrink-0 mt-0.5" />,
              }
            : {
                box: 'bg-sky-950/30 border-sky-500/40 text-sky-200',
                icon: <Info className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />,
              };
        elements.push(
          <div key={qk} className={`my-2 p-2.5 rounded-lg border flex items-start gap-2 ${palette.box}`}>
            {palette.icon}
            <div className="space-y-1 flex-1 leading-relaxed">
              {bodyLines.map((bl, bIdx) => (
                <div key={bIdx}>{renderInlineMarkdown(bl, `${qk}-${bIdx}`)}</div>
              ))}
            </div>
          </div>
        );
      } else {
        elements.push(
          <blockquote
            key={qk}
            className="my-2 pl-3 py-1 border-l-2 border-indigo-500/60 bg-slate-900/40 rounded-r text-slate-300 space-y-1 leading-relaxed"
          >
            {quoteLines.map((ql, qIdx) => (
              <div key={qIdx}>{renderInlineMarkdown(ql, `${qk}-${qIdx}`)}</div>
            ))}
          </blockquote>
        );
      }
      continue;
    }

    // 7. Unordered / Task Lists (`- `, `* `, `+ `) and Ordered Lists (`1. `, `2) `)
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    const olMatch = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (ulMatch || olMatch) {
      const items: Array<{
        ordered: boolean;
        num?: number;
        indent: number;
        checked?: boolean;
        text: string;
      }> = [];

      while (i < lines.length) {
        const curLine = lines[i];
        const curTrim = curLine.trim();
        if (!curTrim) {
          // Check if next non-empty line continues the list
          if (
            i + 1 < lines.length &&
            (/^(\s*)[-*+]\s+/.test(lines[i + 1]) || /^(\s*)(\d+)[.)]\s+/.test(lines[i + 1]))
          ) {
            i++;
            continue;
          }
          break;
        }
        if (matchCodeFenceOpen(curTrim) || /^#{1,6}\s+.+/.test(curTrim) || isHorizontalRule(curTrim)) {
          break;
        }
        const u = curLine.match(/^(\s*)[-*+]\s+(.*)$/);
        const o = curLine.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
        if (u) {
          const rawItem = u[2];
          const taskMatch = rawItem.match(/^\[([ xX])\]\s+(.*)$/);
          items.push({
            ordered: false,
            indent: Math.min(3, Math.floor(u[1].length / 2)),
            checked: taskMatch ? taskMatch[1].toLowerCase() === 'x' : undefined,
            text: taskMatch ? taskMatch[2] : rawItem,
          });
          i++;
        } else if (o) {
          items.push({
            ordered: true,
            num: Number(o[2]),
            indent: Math.min(3, Math.floor(o[1].length / 2)),
            text: o[3],
          });
          i++;
        } else if (/^\s{2,}\S/.test(curLine) && items.length > 0) {
          // Continuation line inside current list item
          items[items.length - 1].text += ' ' + curTrim;
          i++;
        } else {
          break;
        }
      }

      const lk = `lst-${i}`;
      elements.push(
        <div key={lk} className="my-2 space-y-1.5">
          {items.map((it, idx) => (
            <div
              key={idx}
              style={{ paddingLeft: `${it.indent * 14}px` }}
              className="flex items-start gap-2 leading-relaxed text-slate-200"
            >
              {it.checked !== undefined ? (
                it.checked ? (
                  <CheckSquare className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <Square className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
                )
              ) : it.ordered ? (
                <span className="text-indigo-400 font-mono font-semibold text-[11px] shrink-0 min-w-[16px] text-right mt-0.5 select-none">
                  {it.num}.
                </span>
              ) : (
                <span className="text-cyan-400 font-bold shrink-0 mt-0.5 select-none">•</span>
              )}
              <div className="flex-1 min-w-0">
                {renderInlineMarkdown(it.text, `${lk}-${idx}`)}
              </div>
            </div>
          ))}
        </div>
      );
      continue;
    }

    // 8. Standard Paragraphs (group consecutive plain lines until a block starter)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const pl = lines[i];
      const pt = pl.trim();
      if (
        !pt ||
        Boolean(matchCodeFenceOpen(pt)) ||
        /^#{1,6}\s+.+/.test(pt) ||
        pt.startsWith('>') ||
        isHorizontalRule(pt) ||
        /^(\s*)[-*+]\s+/.test(pl) ||
        /^(\s*)(\d+)[.)]\s+/.test(pl) ||
        (pt.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(pt);
      i++;
    }

    // Ironclad forward-progress guard: never allow an infinite loop on partial/unusual streaming lines
    if (i === loopStartIdx) {
      paraLines.push(trimmed);
      i++;
    }

    if (paraLines.length > 0) {
      const pk = `p-${i}`;
      elements.push(
        <p key={pk} className="my-1.5 leading-relaxed text-slate-200 break-words">
          {paraLines.map((pl, pIdx) => (
            <React.Fragment key={pIdx}>
              {pIdx > 0 && <br />}
              {renderInlineMarkdown(pl, `${pk}-${pIdx}`)}
            </React.Fragment>
          ))}
        </p>
      );
    }
  }

  return <div className={`text-xs select-text ${className}`}>{elements}</div>;
};
