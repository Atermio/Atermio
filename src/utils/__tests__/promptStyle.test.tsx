// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import {
  DEFAULT_PROMPT_STYLE,
  PROMPT_STYLE_STORAGE_KEY,
  abbreviatePromptPath,
  getPromptStyle,
  normalizePromptStyle,
  parsePromptForDisplay,
  setPromptStyle,
} from '../promptStyle';
import {
  TerminalPromptBadge,
  flattenPromptBadgeNewlines,
} from '../../components/TerminalPromptBadge';

describe('promptStyle store, parser, and TerminalPromptBadge', () => {
  beforeEach(() => {
    localStorage.clear();
    setPromptStyle(DEFAULT_PROMPT_STYLE);
  });

  afterEach(() => {
    cleanup();
    setPromptStyle(DEFAULT_PROMPT_STYLE);
  });

  it('defaults to ribbon style, persists user selection, and falls back on invalid values', () => {
    expect(DEFAULT_PROMPT_STYLE).toBe('ribbon');
    expect(normalizePromptStyle(null)).toBe('ribbon');
    expect(normalizePromptStyle('unknown')).toBe('ribbon');

    setPromptStyle('pills');
    expect(getPromptStyle()).toBe('pills');
    expect(localStorage.getItem(PROMPT_STYLE_STORAGE_KEY)).toBe('pills');

    setPromptStyle('classic');
    expect(getPromptStyle()).toBe('classic');
    expect(localStorage.getItem(PROMPT_STYLE_STORAGE_KEY)).toBe('classic');
  });

  it('abbreviates deep Windows and POSIX paths while keeping short paths intact', () => {
    expect(abbreviatePromptPath('E:\\AITerminal')).toBe('E:\\AITerminal');
    expect(abbreviatePromptPath('/etc/nginx/conf.d')).toBe('/etc/nginx/conf.d');
    expect(abbreviatePromptPath('E:\\Projects\\Company\\Atermio\\src-tauri\\src')).toBe(
      'E:\\...\\src-tauri\\src'
    );
    expect(abbreviatePromptPath('/var/lib/docker/overlay2/abc123/etc/nginx')).toBe(
      '/var/.../etc/nginx'
    );
    expect(abbreviatePromptPath('~/workspace/org/atermio/src/components')).toBe(
      '~/.../src/components'
    );
  });

  it('parses local/remote shell prompts and gracefully degrades switch, REPL, and auth prompts', () => {
    expect(parsePromptForDisplay('PS E:\\AITerminal>')).toMatchObject({
      kind: 'shell',
      identity: 'PS',
      cwd: 'E:\\AITerminal',
      isRoot: false,
    });
    expect(parsePromptForDisplay('[root@prod-web-01 /etc/nginx]#', { isRemote: true })).toMatchObject({
      kind: 'shell',
      identity: 'root@prod-web-01',
      cwd: '/etc/nginx',
      isRoot: true,
      isRemote: true,
    });
    expect(parsePromptForDisplay('ops@edge-02:~/deploy$')).toMatchObject({
      kind: 'shell',
      identity: 'ops@edge-02',
      cwd: '~/deploy',
      isRoot: false,
      isRemote: true,
    });
    expect(parsePromptForDisplay('aestro@MacBook ~ %')).toMatchObject({
      kind: 'shell',
      identity: 'aestro@MacBook',
      cwd: '~',
      isRoot: false,
    });

    // Switch prompts render cleanly as native prompt without any redundant CLI prefix
    expect(parsePromptForDisplay('<Core-SW-01>', { isSwitch: true })).toEqual({
      kind: 'plain',
      raw: '<Core-SW-01>',
    });
    expect(parsePromptForDisplay('mysql>', { isRepl: true })).toMatchObject({
      kind: 'special',
      label: 'mysql>',
    });
    expect(parsePromptForDisplay('Password:')).toEqual({ kind: 'plain', raw: 'Password:' });
    expect(parsePromptForDisplay("root@10.0.2.200's password:")).toEqual({
      kind: 'plain',
      raw: "root@10.0.2.200's password:",
    });
  });

  it('renders copyable space-separated text with pure SVG chevrons and zero Powerline Unicode garbage', () => {
    const git = {
      repo_name: 'Atermio',
      branch: 'master',
      dirty: true,
      staged: 0,
      modified: 1,
      untracked: 0,
      ahead: 1,
      behind: 0,
    };

    const { container, rerender } = render(
      <div>
        <TerminalPromptBadge
          promptText="PS E:\AITerminal>"
          styleMode="ribbon"
          themeId="default"
          gitStatus={git}
          trailingSpace
        />
        <span>git status</span>
      </div>
    );

    const badge = container.querySelector('[data-prompt-style="ribbon"]');
    expect(badge).not.toBeNull();
    expect(badge?.className).toContain('select-text');
    expect(badge?.className).not.toContain('flex');
    expect(container.querySelectorAll('svg[aria-hidden="true"]').length).toBe(3);

    // Copying across ribbon + command yields clean single-line space-separated plain text with no PUA Powerline glyphs
    const text = container.textContent || '';
    expect(text).toBe('PS E:\\AITerminal master* ↑1 git status');
    expect(text).not.toContain('\n');
    expect(text).not.toMatch(/[\ue0b0-\ue0bf]/);

    // Long paths remain full & untruncated in DOM text for accurate copying while clipped visually via CSS
    rerender(
      <div>
        <TerminalPromptBadge
          promptText="PS E:\Projects\Company\Atermio\src-tauri\src>"
          styleMode="ribbon"
          themeId="default"
          trailingSpace
        />
        <span>cargo check</span>
      </div>
    );
    expect(container.textContent).toBe('PS E:\\Projects\\Company\\Atermio\\src-tauri\\src cargo check');

    // Switch to pills mode in light theme and verify clean rendering & root role cue
    rerender(
      <div>
        <TerminalPromptBadge
          promptText="[root@prod-01 /etc/nginx]#"
          styleMode="pills"
          themeId="light"
          isRemote
          trailingSpace
        />
        <span>nginx -t</span>
      </div>
    );
    const pillsBadge = container.querySelector('[data-prompt-style="pills"]');
    expect(pillsBadge).not.toBeNull();
    expect(pillsBadge?.getAttribute('data-prompt-role')).toBe('root');
    expect(container.textContent).toBe('root@prod-01 /etc/nginx nginx -t');

    // Switch to classic mode
    rerender(
      <div>
        <TerminalPromptBadge
          promptText="PS E:\AITerminal>"
          styleMode="classic"
          themeId="dark"
          gitStatus={git}
          trailingSpace
        />
        <span>git status</span>
      </div>
    );
    expect(container.querySelector('[data-prompt-style="classic"]')).not.toBeNull();
    expect(container.querySelectorAll('svg').length).toBe(0);
  });

  it('flattens Chromium inline-block newlines inside prompt badges while preserving multi-line output newlines', () => {
    const simulatedClipboard = 'root@ks\n~\nls -la\ntotal 12\ndrwxr-xr-x 2 root root 4096';
    const normalized = flattenPromptBadgeNewlines(simulatedClipboard, [['root@ks', '~']]);
    expect(normalized).toBe('root@ks ~ ls -la\ntotal 12\ndrwxr-xr-x 2 root root 4096');

    const promptOnly = 'PS\nE:\\AITerminal\nmaster* ↑1';
    expect(flattenPromptBadgeNewlines(promptOnly, [['PS', 'E:\\AITerminal', 'master* ↑1']])).toBe(
      'PS E:\\AITerminal master* ↑1'
    );
  });

  it('inherits parent terminal font size and scales segment heights in em across all prompt styles', () => {
    const { container, rerender } = render(
      <div style={{ fontSize: '18px' }}>
        <TerminalPromptBadge promptText="[root@prod-01 /etc/nginx]#" styleMode="ribbon" themeId="default" isRemote />
      </div>
    );
    const ribbon = container.querySelector('[data-prompt-style="ribbon"]');
    expect(ribbon?.className).toContain('text-[0.96em]');
    expect(ribbon?.className).not.toContain('text-[11.5px]');
    const ribbonSeg = container.querySelector('[data-prompt-seg="true"]') as HTMLElement | null;
    expect(ribbonSeg?.style.height).toBe('1.74em');
    const chevron = container.querySelector('svg[aria-hidden="true"]') as SVGElement | null;
    expect(chevron?.style.height).toBe('1.74em');

    rerender(
      <div style={{ fontSize: '18px' }}>
        <TerminalPromptBadge promptText="[root@prod-01 /etc/nginx]#" styleMode="pills" themeId="default" isRemote />
      </div>
    );
    const pills = container.querySelector('[data-prompt-style="pills"]');
    expect(pills?.className).toContain('text-[0.96em]');
    const pillsSeg = container.querySelector('[data-prompt-seg="true"]') as HTMLElement | null;
    expect(pillsSeg?.style.height).toBe('1.74em');

    rerender(
      <div style={{ fontSize: '18px' }}>
        <TerminalPromptBadge promptText="PS E:\\AITerminal>" styleMode="classic" themeId="dark" />
      </div>
    );
    const classic = container.querySelector('[data-prompt-style="classic"]');
    expect(classic?.className).not.toContain('text-xs');
  });
});
