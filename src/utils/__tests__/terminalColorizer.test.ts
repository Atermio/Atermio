import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  stripTerminalEscapes,
  applyBackspaces,
  isPagerMarker,
  cleanPagerLine,
  detectTabularOutput,
  colorizeLineToAnsi,
  colorizeStreamPayload,
  renderTerminalColorizedOutput,
} from '../terminalColorizer';
import { mergeStreamOutputChunks } from '../streamChunkMerger';

describe('terminalColorizer', () => {
  describe('stripTerminalEscapes', () => {
    it('strips CSI, OSC title, and DEC private modes while preserving plain text and brackets', () => {
      const raw =
        '\x1b]0;root@ks:~\x07\x1b[?2004h\x1b[32mREADY\x1b[0m [yes/no] [10m] \x1b[?25h';
      expect(stripTerminalEscapes(raw, false)).toBe('READY [yes/no] [10m] ');
    });

    it('preserves SGR color codes when preserveColors is true and strips non-SGR CSI codes', () => {
      const raw = '\x1b[2J\x1b[H\x1b[1;32mOK\x1b[0m\x1b[K';
      expect(stripTerminalEscapes(raw, true)).toBe('\x1b[1;32mOK\x1b[0m');
    });

    it('normalizes orphaned SGR tokens into valid ANSI when preserveColors is true', () => {
      expect(stripTerminalEscapes('[34mdir[0m', true)).toBe('\x1b[34mdir\x1b[0m');
      expect(stripTerminalEscapes('[34mdir[0m', false)).toBe('dir');
    });
  });

  describe('applyBackspaces', () => {
    it('resolves VT100 backspaces, carriage-return overwrites, and CRLF line breaks', () => {
      expect(applyBackspaces('abc\x08\x08XY')).toBe('aXY');
      expect(applyBackspaces('progress 10%\rprogress 100%\r\ndone')).toBe('progress 100%\ndone');
      expect(applyBackspaces('plain text')).toBe('plain text');
    });
  });

  describe('isPagerMarker and cleanPagerLine', () => {
    it('identifies H3C, Huawei, and Cisco pager prompts', () => {
      expect(isPagerMarker('  ---- More ----  ')).toBe(true);
      expect(isPagerMarker('--More--')).toBe(true);
      expect(isPagerMarker('\x1b[7m---- More ----\x1b[0m')).toBe(true);
      expect(isPagerMarker('GigabitEthernet1/0/1 UP')).toBe(false);
    });

    it('cleans embedded pager markers while preserving error caret alignment', () => {
      expect(cleanPagerLine('---- More ----')).toBe('---- More ----');
      expect(cleanPagerLine('               ^')).toBe('               ^');
      expect(cleanPagerLine('---- More ----               vlan 10')).toBe('vlan 10');
    });
  });

  describe('detectTabularOutput and ANSI colorizers', () => {
    it('detects ASCII/SQL/box tables while rejecting progress bars and plain prose', () => {
      const mysqlTable = [
        '+----+--------+',
        '| id | name   |',
        '+----+--------+',
        '|  1 | oracle |',
        '+----+--------+',
      ].join('\n');
      const sqlplusTable = ['ID   STATUS', '---- ------', '1    OPEN'].join('\n');
      expect(detectTabularOutput(mysqlTable)).toBe(true);
      expect(detectTabularOutput(sqlplusTable)).toBe(true);
      expect(detectTabularOutput('━━━━━━━━━━━━━━━━ 72% 4.2 MB/s eta 0:02')).toBe(false);
      expect(detectTabularOutput('single line output')).toBe(false);
    });

    it('colorizes log lines and leaves alternate-screen raw streams untouched', () => {
      const ansi = colorizeLineToAnsi('2026-12-07 ERROR Connection refused from 10.0.2.200');
      expect(ansi).toContain('\x1b[');
      expect(stripTerminalEscapes(ansi, false)).toContain('10.0.2.200');

      const rawAlt = '\x1b[?1049hTOP_FRAME';
      expect(colorizeStreamPayload(rawAlt, true)).toBe(rawAlt);
    });

    it('renders React output nodes cleanly for empty and multi-line text', () => {
      const rendered = renderTerminalColorizedOutput('drwxr-xr-x 2 root root 4096 Dec 7 app/\n-rw-r--r-- 1 root root 128 Dec 7 config.yaml');
      expect(rendered).toBeTruthy();
    });

    it('renders clickable and copyable link anchors with data-terminal-link while stripping trailing punctuation', () => {
      const qrUrl = 'https://www.google.com/chart?chs=200x200&chld=M|0&cht=qr&chl=otpauth://totp/root@ks%3Fsecret%3DTEST1234%26issuer%3Dks';
      const html = renderToStaticMarkup(
        renderTerminalColorizedOutput(`Open ${qrUrl}.`) as React.ReactElement
      );
      const escapedUrl = qrUrl.replace(/&/g, '&amp;');
      expect(html).toContain(`href="${escapedUrl}"`);
      expect(html).toContain(`data-terminal-link="${escapedUrl}"`);
      expect(html).toContain(`</a>.`);
    });

    it('does not draw table-header border-b underlines on switch config lines like port link-type trunk while preserving real table headers', () => {
      const disCu = [
        'interface Bridge-Aggregation1',
        ' description H3C_5130_SERVER_A1',
        ' port link-type trunk',
        ' port trunk permit vlan all',
        '#',
      ].join('\n');
      const disCuHtml = renderToStaticMarkup(
        renderTerminalColorizedOutput(disCu, true, '<SZNS_10D#25F_7506E_Core>', 'dis cu') as React.ReactElement
      );
      expect(disCuHtml).not.toContain('border-b');
      expect(disCuHtml).toContain('port link-type');

      const intBrief = [
        'Interface            Link Speed   Duplex Type PVID Description',
        'GE1/0/1              UP   1G(a)   F(a)   T    1    uplink',
      ].join('\n');
      const intBriefHtml = renderToStaticMarkup(
        renderTerminalColorizedOutput(intBrief, true, '<SZNS_10D#25F_7506E_Core>', 'dis int brief') as React.ReactElement
      );
      expect(intBriefHtml).toContain('border-b');
    });

    it('preserves explicit blank lines between switch ACL sections in mergeStreamOutputChunks', () => {
      const merged = mergeStreamOutputChunks(
        { output: '', lastWasCr: false, awaitingInlinePrompt: false },
        [
          'Basic ACL 2000, named -none-, 1 rule,',
          ' rule 0 permit source 10.0.1.0 0.0.0.255',
          '',
          'Basic ACL 2001, named -none-, 1 rule,',
          ' rule 0 deny',
        ],
        true
      );
      expect(merged.output).toBe(
        [
          'Basic ACL 2000, named -none-, 1 rule,',
          ' rule 0 permit source 10.0.1.0 0.0.0.255',
          '',
          'Basic ACL 2001, named -none-, 1 rule,',
          ' rule 0 deny',
        ].join('\n')
      );
    });
  });
});
