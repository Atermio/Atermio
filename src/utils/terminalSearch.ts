import React from 'react';
import type { Terminal } from '@xterm/xterm';
import type { StreamBlock } from '../types';
import { stripTerminalEscapes } from './terminalColorizer';

export interface TerminalSearchOptions {
  caseSensitive: boolean;
  useRegex: boolean;
}

export interface XtermSearchMatch {
  /** 0-based line index in `term.buffer.active` */
  row: number;
  /** 0-based visual cell column in `term.buffer.active` */
  col: number;
  /** Visual cell width to pass to `term.select(col, row, length)` */
  length: number;
}

export interface XtermSearchResult {
  matches: XtermSearchMatch[];
  error: string | null;
  truncated: boolean;
}

export interface StreamBlockSearchMatch {
  blockIndex: number;
  blockId: string;
  /** 0-based occurrence index inside this specific block */
  occurrenceInBlock: number;
}

export interface StreamBlockSearchResult {
  matches: StreamBlockSearchMatch[];
  blockMatchCounts: Record<string, number>;
  error: string | null;
  truncated: boolean;
}

const MAX_SEARCH_MATCHES = 3000;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compiles a global search RegExp from a user query with optional case-sensitivity and regex mode.
 */
export function buildTerminalSearchRegex(
  query: string,
  options: TerminalSearchOptions
): { regex: RegExp | null; error: string | null } {
  if (!query) {
    return { regex: null, error: null };
  }
  const flags = options.caseSensitive ? 'g' : 'gi';
  if (!options.useRegex) {
    return { regex: new RegExp(escapeRegExp(query), flags), error: null };
  }
  try {
    return { regex: new RegExp(query, flags), error: null };
  } catch (err) {
    return {
      regex: null,
      error: err instanceof Error ? err.message : 'Invalid regular expression',
    };
  }
}

/**
 * Converts a single `xterm.js` buffer row into plain text alongside a char-index -> visual cell-column
 * lookup table so wide CJK/emoji characters map to exact cell columns for `term.select(col, row, len)`.
 */
export function extractXtermRowWithColMap(
  line: {
    length: number;
    translateToString: (trimRight?: boolean) => string;
    getCell?: (x: number) => { getChars: () => string; getWidth: () => number } | undefined;
  }
): { text: string; charToCol: number[]; totalCols: number } {
  if (typeof line.getCell !== 'function') {
    const text = line.translateToString(true);
    const charToCol: number[] = [];
    for (let i = 0; i <= text.length; i++) charToCol.push(i);
    return { text, charToCol, totalCols: text.length };
  }

  let text = '';
  const charToCol: number[] = [];
  let lastNonSpaceTextLen = 0;
  let lastNonSpaceCol = 0;
  let col = 0;

  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell) break;
    const width = cell.getWidth();
    if (width === 0) {
      // Continuation cell of a wide CJK/emoji character
      continue;
    }
    const rawChars = cell.getChars();
    const chars = rawChars === '' ? ' ' : rawChars;
    for (let k = 0; k < chars.length; k++) {
      charToCol.push(col);
    }
    text += chars;
    col += Math.max(1, width);
    if (chars !== ' ') {
      lastNonSpaceTextLen = text.length;
      lastNonSpaceCol = col;
    }
  }

  const trimmedText = text.slice(0, lastNonSpaceTextLen);
  const trimmedMap = charToCol.slice(0, lastNonSpaceTextLen);
  trimmedMap.push(lastNonSpaceCol);
  return { text: trimmedText, charToCol: trimmedMap, totalCols: lastNonSpaceCol };
}

/**
 * Searches the full `xterm.js` active buffer (scrollback + visible viewport), preserving exact
 * cell coordinates even across wide CJK characters.
 */
export function searchXtermBuffer(
  term: Terminal,
  query: string,
  options: TerminalSearchOptions
): XtermSearchResult {
  const { regex, error } = buildTerminalSearchRegex(query, options);
  if (error || !regex) {
    return { matches: [], error, truncated: false };
  }

  const buf = term.buffer?.active;
  if (!buf) {
    return { matches: [], error: null, truncated: false };
  }

  const matches: XtermSearchMatch[] = [];
  let truncated = false;

  for (let row = 0; row < buf.length; row++) {
    const line = buf.getLine(row);
    if (!line) continue;
    const { text, charToCol } = extractXtermRowWithColMap(line);
    if (!text) continue;

    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const matchedStr = m[0];
      if (matchedStr.length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      const startIdx = m.index;
      const endIdx = startIdx + matchedStr.length;
      const startCol = charToCol[startIdx] ?? startIdx;
      const endCol = charToCol[endIdx] ?? startCol + matchedStr.length;
      const cellLen = Math.max(1, endCol - startCol);

      matches.push({ row, col: startCol, length: cellLen });
      if (matches.length >= MAX_SEARCH_MATCHES) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  return { matches, error: null, truncated };
}

/**
 * Scrolls an `xterm.js` terminal to center the matched row and highlights the exact matched cells.
 */
export function jumpToXtermMatch(term: Terminal, match: XtermSearchMatch): void {
  const targetTop = Math.max(0, match.row - Math.floor(term.rows / 3));
  term.scrollToLine(targetTop);
  term.select(match.col, match.row, match.length);
}

/**
 * Extracts searchable plain text from a single `StreamBlock`.
 */
export function getStreamBlockSearchableText(block: StreamBlock): string {
  if (!block || !block.data) return '';
  if (block.type === 'user_prompt') {
    if (block.data.isWelcome) return '';
    return block.data.promptText || '';
  }
  if (block.type === 'command_output') {
    const parts: string[] = [];
    if (block.data.bannerInfo) {
      const b = block.data.bannerInfo;
      parts.push([b.protocol, b.target, b.hostname, b.osInfo].filter(Boolean).join('\n'));
    }
    if (block.data.tuiSummary) {
      const s = block.data.tuiSummary;
      parts.push([s.program, s.lastFrame].filter(Boolean).join('\n'));
    }
    if (block.data.output) {
      parts.push(stripTerminalEscapes(block.data.output, false));
    }
    return parts.join('\n');
  }
  if (block.type === 'ai_approval' && block.data.suggestion) {
    return [block.data.suggestion.command, block.data.suggestion.explanation]
      .filter(Boolean)
      .join('\n');
  }
  if (block.type === 'ai_review' && block.data.review) {
    const r = block.data.review;
    return [
      r.summary,
      ...(Array.isArray(r.analysis) ? r.analysis : []),
      r.recommendation,
      r.next_command,
    ]
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Searches all Smart/Modern Block Stream blocks (including hidden history & off-screen virtual blocks).
 */
export function searchStreamBlocks(
  blocks: StreamBlock[],
  query: string,
  options: TerminalSearchOptions,
  showAiProcess: boolean = true
): StreamBlockSearchResult {
  const { regex, error } = buildTerminalSearchRegex(query, options);
  if (error || !regex) {
    return { matches: [], blockMatchCounts: {}, error, truncated: false };
  }

  const matches: StreamBlockSearchMatch[] = [];
  const blockMatchCounts: Record<string, number> = {};
  let truncated = false;

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const block = blocks[blockIndex];
    if (!block || !block.data) continue;
    if (!showAiProcess && (block.type === 'ai_approval' || block.type === 'ai_review')) {
      continue;
    }
    const text = getStreamBlockSearchableText(block);
    if (!text) continue;

    regex.lastIndex = 0;
    let occurrenceInBlock = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      if (m[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      matches.push({
        blockIndex,
        blockId: block.id,
        occurrenceInBlock,
      });
      occurrenceInBlock += 1;
      if (matches.length >= MAX_SEARCH_MATCHES) {
        truncated = true;
        break;
      }
    }
    if (occurrenceInBlock > 0) {
      blockMatchCounts[block.id] = occurrenceInBlock;
    }
    if (truncated) break;
  }

  return { matches, blockMatchCounts, error: null, truncated };
}

/**
 * Recursively wraps matching text substrings inside a rendered ReactNode tree with `<mark>`
 * highlights without mutating the DOM or breaking syntax/ANSI span coloring.
 */
export function highlightReactNodeWithSearch(
  node: React.ReactNode,
  regex: RegExp | null,
  activeOccurrenceIndex: number | null,
  counter: { current: number } = { current: 0 }
): React.ReactNode {
  if (!regex || node === null || node === undefined || typeof node === 'boolean') {
    return node;
  }

  if (typeof node === 'string' || typeof node === 'number') {
    const text = String(node);
    if (!text) return node;
    regex.lastIndex = 0;
    const parts: React.ReactNode[] = [];
    let lastEnd = 0;
    let m: RegExpExecArray | null;

    while ((m = regex.exec(text)) !== null) {
      if (m[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      if (m.index > lastEnd) {
        parts.push(text.slice(lastEnd, m.index));
      }
      const occ = counter.current++;
      const isActive = activeOccurrenceIndex !== null && occ === activeOccurrenceIndex;
      parts.push(
        React.createElement(
          'mark',
          {
            key: `tsm-${occ}`,
            'data-terminal-search-active': isActive ? 'true' : undefined,
            className: isActive
              ? 'bg-amber-400 text-slate-950 rounded-[2px] px-[1px] ring-2 ring-amber-300/90 font-semibold'
              : 'bg-amber-400/35 text-inherit rounded-[2px]',
          },
          m[0]
        )
      );
      lastEnd = m.index + m[0].length;
    }

    if (parts.length === 0) return node;
    if (lastEnd < text.length) {
      parts.push(text.slice(lastEnd));
    }
    return parts;
  }

  if (Array.isArray(node)) {
    return node.map((child, idx) => {
      const highlighted = highlightReactNodeWithSearch(child, regex, activeOccurrenceIndex, counter);
      if (Array.isArray(highlighted)) {
        return React.createElement(React.Fragment, { key: `tsf-${idx}` }, ...highlighted);
      }
      return highlighted;
    });
  }

  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    const { children } = node.props;
    if (children === undefined || children === null) {
      return node;
    }
    const nextChildren = highlightReactNodeWithSearch(
      children,
      regex,
      activeOccurrenceIndex,
      counter
    );
    if (nextChildren === children) return node;
    return React.cloneElement(node, undefined, nextChildren);
  }

  return node;
}
