// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import type { StreamBlock } from '../../types';
import { installBrowserShortcutGuard } from '../browserShortcutGuard';
import {
  buildTerminalSearchRegex,
  extractXtermRowWithColMap,
  searchStreamBlocks,
  searchXtermBuffer,
} from '../terminalSearch';

function makeMockXtermLine(cells: Array<{ ch: string; w: number }>) {
  const flat: Array<{ ch: string; w: number }> = [];
  for (const item of cells) {
    flat.push({ ch: item.ch, w: item.w });
    if (item.w === 2) {
      flat.push({ ch: '', w: 0 });
    }
  }
  return {
    length: flat.length,
    translateToString: () => flat.filter((c) => c.w > 0).map((c) => c.ch).join(''),
    getCell: (x: number) => {
      const c = flat[x];
      if (!c) return undefined;
      return { getChars: () => c.ch, getWidth: () => c.w };
    },
  };
}

describe('terminalSearch utilities', () => {
  it('handles literal escaping, case sensitivity, and invalid regex errors gracefully', () => {
    const lit = buildTerminalSearchRegex('10.0.2.[200]', { caseSensitive: false, useRegex: false });
    expect(lit.error).toBeNull();
    expect(lit.regex?.test('host 10.0.2.[200] ok')).toBe(true);
    expect(lit.regex?.test('host 10x0x2x2 ok')).toBe(false);

    const invalid = buildTerminalSearchRegex('[unclosed', { caseSensitive: false, useRegex: true });
    expect(invalid.regex).toBeNull();
    expect(invalid.error).toBeTruthy();
  });

  it('maps wide CJK characters to exact xterm.js cell columns when searching buffer rows', () => {
    // "中文ok" -> 中(cols 0..2), 文(cols 2..4), o(col 4), k(col 5)
    const line = makeMockXtermLine([
      { ch: '中', w: 2 },
      { ch: '文', w: 2 },
      { ch: 'o', w: 1 },
      { ch: 'k', w: 1 },
    ]);
    const mapped = extractXtermRowWithColMap(line);
    expect(mapped.text).toBe('中文ok');
    expect(mapped.charToCol).toEqual([0, 2, 4, 5, 6]);

    const mockTerm = {
      buffer: {
        active: {
          length: 2,
          getLine: (row: number) =>
            row === 0
              ? line
              : makeMockXtermLine([
                  { ch: 'O', w: 1 },
                  { ch: 'K', w: 1 },
                ]),
        },
      },
    } as unknown as Terminal;

    const insensitive = searchXtermBuffer(mockTerm, 'ok', { caseSensitive: false, useRegex: false });
    expect(insensitive.matches).toEqual([
      { row: 0, col: 4, length: 2 },
      { row: 1, col: 0, length: 2 },
    ]);

    const sensitive = searchXtermBuffer(mockTerm, 'OK', { caseSensitive: true, useRegex: false });
    expect(sensitive.matches).toEqual([{ row: 1, col: 0, length: 2 }]);
  });

  it('searches across all StreamBlock types and strips ANSI escape codes cleanly', () => {
    const blocks: StreamBlock[] = [
      {
        id: 'b1',
        type: 'user_prompt',
        timestamp: 1,
        data: { promptText: 'journalctl -u nginx' },
      },
      {
        id: 'b2',
        type: 'command_output',
        timestamp: 2,
        data: {
          command: 'journalctl -u nginx',
          output: '\x1b[31mERROR\x1b[0m: nginx upstream timeout\nretry error ok',
          status: 'error',
        },
      },
      {
        id: 'b3',
        type: 'ai_review',
        timestamp: 3,
        data: {
          review: {
            goal: 'Check nginx status',
            executed_command: 'journalctl -u nginx',
            summary: 'Nginx error detected',
            analysis: ['Check upstream port'],
            next_command: 'ss -tlnp',
            is_goal_met: false,
          },
        },
      },
    ];

    const all = searchStreamBlocks(blocks, 'error', { caseSensitive: false, useRegex: false }, true);
    expect(all.error).toBeNull();
    expect(all.matches).toEqual([
      { blockIndex: 1, blockId: 'b2', occurrenceInBlock: 0 },
      { blockIndex: 1, blockId: 'b2', occurrenceInBlock: 1 },
      { blockIndex: 2, blockId: 'b3', occurrenceInBlock: 0 },
    ]);
    expect(all.blockMatchCounts).toEqual({ b2: 2, b3: 1 });

    // Respects `showAiProcess = false`
    const noAi = searchStreamBlocks(blocks, 'error', { caseSensitive: false, useRegex: false }, false);
    expect(noAi.matches.length).toBe(2);
    expect(noAi.blockMatchCounts).toEqual({ b2: 2 });
  });

  it('delivers Ctrl+F to document-level terminal search before window browserShortcutGuard prevents default', () => {
    const uninstallGuard = installBrowserShortcutGuard();
    let searchOpened = false;
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchOpened = true;
      }
    };
    document.addEventListener('keydown', onDocKeyDown);
    try {
      const ev = new KeyboardEvent('keydown', {
        key: 'f',
        code: 'KeyF',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(ev);
      expect(searchOpened).toBe(true);
      expect(ev.defaultPrevented).toBe(true);
    } finally {
      document.removeEventListener('keydown', onDocKeyDown);
      uninstallGuard();
    }
  });
});
