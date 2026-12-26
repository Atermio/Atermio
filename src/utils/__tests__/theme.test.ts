// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  THEMES,
  applyThemeToDom,
  detectSystemTheme,
  getActiveTheme,
  getThemePreference,
  isIndustrialTheme,
  normalizeThemeId,
  resolveInitialThemeId,
  resolveInitialThemePreference,
  setTheme,
  type ThemeConfig,
} from '../theme';
import {
  colorizeBannerToAnsi,
  colorizeLineToAnsi,
  colorizePromptToAnsi,
  ensureLegibleForeground,
  wcagContrastRatio,
} from '../terminalColorizer';

describe('Round 54: Three-theme consolidation & terminal WCAG color adaptation', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.className = '';
    document.documentElement.removeAttribute('data-theme');
    setTheme('default');
  });

  it('exposes exactly 3 non-cyber canonical themes: default, dark, and light', () => {
    expect(THEMES.map((t) => t.id)).toEqual(['default', 'dark', 'light']);

    for (const theme of THEMES) {
      const combinedCopy = `${theme.name} ${theme.enName} ${theme.desc} ${theme.enDesc}`;
      expect(combinedCopy).not.toMatch(/cyber|赛博/i);
      expect(theme.terminal.cursorAccent).toBeTruthy();
      expect(theme.terminal.selectionForeground).toBeTruthy();
    }

    const defaultTheme = THEMES.find((t) => t.id === 'default')!;
    expect(defaultTheme.terminal.background).toBe('#090d16');
    expect(defaultTheme.isLight).toBeFalsy();
    expect(isIndustrialTheme(defaultTheme)).toBe(false);

    const darkTheme = THEMES.find((t) => t.id === 'dark')!;
    expect(darkTheme.terminal.background).toBe('#18181b');
    expect(darkTheme.isLight).toBeFalsy();
    expect(isIndustrialTheme(darkTheme)).toBe(true);

    const lightTheme = THEMES.find((t) => t.id === 'light')!;
    expect(lightTheme.terminal.background).toBe('#ffffff');
    expect(lightTheme.isLight).toBe(true);
    expect(isIndustrialTheme(lightTheme)).toBe(true);
  });

  it('migrates all 8 legacy theme IDs and unknown values safely without losing light/dark polarity', () => {
    expect(normalizeThemeId('default')).toBe('default');
    expect(normalizeThemeId('cyber')).toBe('default');
    expect(normalizeThemeId('CYBER')).toBe('default');

    for (const legacyDark of ['dark', 'one-dark', 'tokyo-night', 'dracula', 'monokai', 'nord']) {
      expect(normalizeThemeId(legacyDark)).toBe('dark');
    }

    for (const legacyLight of ['light', 'github-light', 'solarized-light']) {
      expect(normalizeThemeId(legacyLight)).toBe('light');
    }

    expect(normalizeThemeId(null)).toBe('default');
    expect(normalizeThemeId(undefined)).toBe('default');
    expect(normalizeThemeId('nonexistent-theme')).toBe('default');
  });

  it('applies exact DOM classes and terminal CSS custom properties for each theme', () => {
    const root = document.documentElement;

    setTheme('default');
    expect(getActiveTheme().id).toBe('default');
    expect(root.getAttribute('data-theme')).toBe('default');
    expect(root.classList.contains('theme-light-mode')).toBe(false);
    expect(root.classList.contains('theme-standard-dark')).toBe(false);
    expect(root.style.getPropertyValue('--terminal-bg')).toBe('#090d16');

    setTheme('dracula');
    expect(getActiveTheme().id).toBe('dark');
    expect(localStorage.getItem('atermio_theme')).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.classList.contains('theme-standard-dark')).toBe(true);
    expect(root.classList.contains('theme-light-mode')).toBe(false);
    expect(root.style.getPropertyValue('--terminal-bg')).toBe('#18181b');

    setTheme('github-light');
    expect(getActiveTheme().id).toBe('light');
    expect(localStorage.getItem('atermio_theme')).toBe('light');
    expect(root.getAttribute('data-theme')).toBe('light');
    expect(root.classList.contains('theme-light-mode')).toBe(true);
    expect(root.classList.contains('theme-standard-dark')).toBe(false);
    expect(root.style.getPropertyValue('--terminal-bg')).toBe('#ffffff');

    // Re-applying default clears both modifier classes
    applyThemeToDom(THEMES[0]);
    expect(root.classList.contains('theme-light-mode')).toBe(false);
    expect(root.classList.contains('theme-standard-dark')).toBe(false);
  });

  it('meets WCAG AA (>= 4.5:1) contrast for primary ANSI foreground palettes on all 3 themes', () => {
    const coreAnsiKeys: Array<keyof ThemeConfig['terminal']> = [
      'foreground',
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'white',
      'brightRed',
      'brightGreen',
      'brightYellow',
      'brightBlue',
      'brightMagenta',
      'brightCyan',
      'brightWhite',
    ];

    for (const theme of THEMES) {
      const bg = theme.terminal.background;
      for (const key of coreAnsiKeys) {
        const fg = theme.terminal[key];
        expect(fg, `${theme.id}.${key} should be defined`).toBeTruthy();
        const ratio = wcagContrastRatio(fg!, bg);
        expect(ratio, `${theme.id}.${key} (${fg}) on ${bg} contrast`).toBeGreaterThanOrEqual(4.5);
      }
    }

    // Standard Dark and Standard Light also guarantee WCAG AA on muted brightBlack
    const dark = THEMES.find((t) => t.id === 'dark')!;
    expect(wcagContrastRatio(dark.terminal.brightBlack, dark.terminal.background)).toBeGreaterThanOrEqual(4.5);

    const light = THEMES.find((t) => t.id === 'light')!;
    expect(wcagContrastRatio(light.terminal.brightBlack, light.terminal.background)).toBeGreaterThanOrEqual(4.5);
    expect(wcagContrastRatio(light.terminal.black, light.terminal.background)).toBeGreaterThanOrEqual(4.5);
  });

  it('enforces WCAG AA >= 4.5:1 contrast at runtime for raw ANSI 256/24-bit colors on both dark and light surfaces', () => {
    // Low-contrast bright colors on white background (Standard Light)
    for (const washedOut of ['#fbbf24', '#34d399', '#e2e8f0', '#60a5fa', '#ffffff']) {
      const adapted = ensureLegibleForeground(washedOut, true, '#ffffff');
      expect(wcagContrastRatio(adapted, '#ffffff'), `light adapt ${washedOut}`).toBeGreaterThanOrEqual(4.5);
    }

    // Low-contrast dark colors on dark backgrounds (Default & Standard Dark)
    for (const darkBg of ['#090d16', '#18181b']) {
      for (const murky of ['#000080', '#111111', '#1e293b', '#333333']) {
        const adapted = ensureLegibleForeground(murky, false, darkBg);
        expect(wcagContrastRatio(adapted, darkBg), `dark adapt ${murky} on ${darkBg}`).toBeGreaterThanOrEqual(4.5);
      }
    }

    // Already-legible colors are preserved unchanged
    expect(ensureLegibleForeground('#cf222e', true, '#ffffff')).toBe('#cf222e');
    expect(ensureLegibleForeground('#38bdf8', false, '#090d16')).toBe('#38bdf8');
  });

  it('emits theme-native ANSI 16 sequences for prompts and banners without hardcoded light-gray RGB', () => {
    const promptAnsi = colorizePromptToAnsi('ops@prod:~$', 'ls -la');
    expect(promptAnsi).toContain('\x1b[1;32m');
    expect(promptAnsi).not.toContain('38;2;226;232;240');
    expect(promptAnsi).not.toContain('38;2;203;213;225');

    const bannerAnsi = colorizeBannerToAnsi({
      protocol: 'SSH',
      target: 'ops@10.0.2.200',
      hostname: 'prod-node-01',
      osInfo: 'Linux',
    });
    expect(bannerAnsi).toContain('\x1b[1;32m');
    expect(bannerAnsi).not.toContain('38;2;226;232;240');
    expect(bannerAnsi).not.toContain('38;2;203;213;225');

    const lineAnsi = colorizeLineToAnsi('ops@prod:~$ uname -a');
    expect(lineAnsi).not.toContain('38;2;226;232;240');
  });

  it('uses Midnight Navy by default on Chinese OS and follows OS light/dark mode on non-Chinese OS', () => {
    localStorage.clear();
    expect(detectSystemTheme(false)).toBe('light');
    expect(detectSystemTheme(true)).toBe('default');

    // Chinese OS defaults to Midnight Navy even when OS is in light mode
    expect(resolveInitialThemeId(false, 'zh-CN')).toBe('default');
    expect(resolveInitialThemeId(true, 'zh-CN')).toBe('default');

    // Non-Chinese OS follows OS theme (light by default, dark when OS is dark)
    expect(resolveInitialThemeId(false, 'en-US')).toBe('light');
    expect(resolveInitialThemeId(true, 'en-US')).toBe('default');

    // Explicit user preference in localStorage always overrides both locale and OS theme
    localStorage.setItem('atermio_theme', 'dark');
    expect(resolveInitialThemeId(false, 'en-US')).toBe('dark');
    expect(resolveInitialThemeId(false, 'zh-CN')).toBe('dark');

    localStorage.setItem('atermio_theme', 'light');
    expect(resolveInitialThemeId(true, 'zh-CN')).toBe('light');
    expect(resolveInitialThemeId(true, 'en-US')).toBe('light');

    localStorage.setItem('atermio_theme', 'default');
    expect(resolveInitialThemeId(false, 'en-US')).toBe('default');

    // Explicit 'system' preference follows OS light/dark even on Chinese OS
    setTheme('system');
    expect(getThemePreference()).toBe('system');
    expect(localStorage.getItem('atermio_theme')).toBe('system');
    expect(resolveInitialThemePreference('zh-CN')).toBe('system');
    expect(resolveInitialThemeId(false, 'zh-CN')).toBe('light');
    expect(resolveInitialThemeId(true, 'zh-CN')).toBe('default');
  });
});
