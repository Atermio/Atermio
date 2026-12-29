import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_TERMINAL_SCHEMES,
  buildAccentColorScale,
  computeContrastRatio,
  exportColorSchemeAsWindowsTerminalJson,
  FOLLOW_THEME_SCHEME_ID,
  isLightBackgroundHex,
  parseColorSchemeImport,
} from '../terminalColorSchemes';
import {
  BUNDLED_CJK_FONT_TOKEN,
  buildTerminalFontStack,
  DEFAULT_APPEARANCE_SETTINGS,
  normalizeAppearanceSettings,
  resetAppearance,
  updateAppearance,
} from '../appearance';
import { getActiveTheme, getBaseTheme, setTheme } from '../theme';

describe('terminalColorSchemes & appearance store', () => {
  afterEach(() => {
    resetAppearance();
    setTheme('default');
  });

  it('computes WCAG contrast ratios accurately and classifies light/dark backgrounds', () => {
    expect(computeContrastRatio('#ffffff', '#000000')).toBe(21);
    expect(computeContrastRatio('#e2e8f0', '#090d16')).toBeGreaterThan(14);
    expect(computeContrastRatio('#333333', '#222222')).toBeLessThan(2);

    expect(isLightBackgroundHex('#ffffff')).toBe(true);
    expect(isLightBackgroundHex('#eff1f5')).toBe(true);
    expect(isLightBackgroundHex('#090d16')).toBe(false);
    expect(isLightBackgroundHex('#282a36')).toBe(false);
  });

  it('generates a valid 11-step accent color scale', () => {
    const scale = buildAccentColorScale('#10b981');
    expect(scale).not.toBeNull();
    expect(scale?.['500']).toBe('#10b981');
    expect(scale?.['50']).toMatch(/^#[0-9a-f]{6}$/);
    expect(scale?.['950']).toMatch(/^#[0-9a-f]{6}$/);
    expect(buildAccentColorScale('not-a-color')).toBeNull();
  });

  it('imports single, array, and Windows Terminal { schemes } JSON formats and round-trips export', () => {
    const fallback = BUILTIN_TERMINAL_SCHEMES[0].colors;
    const wtSingle = JSON.stringify({
      name: 'My Ops Dark',
      background: '#10141c',
      foreground: '#dde6f0',
      cursorColor: '#38bdf8',
      selectionBackground: '#1e3a5f',
      purple: '#c084fc',
      brightPurple: '#e879f9',
    });

    const resSingle = parseColorSchemeImport(wtSingle, fallback);
    expect(resSingle.error).toBeUndefined();
    expect(resSingle.schemes).toHaveLength(1);
    expect(resSingle.schemes[0].name).toBe('My Ops Dark');
    expect(resSingle.schemes[0].colors.cursor).toBe('#38bdf8');
    expect(resSingle.schemes[0].colors.magenta).toBe('#c084fc');
    expect(resSingle.schemes[0].colors.brightMagenta).toBe('#e879f9');

    const wtWrapped = JSON.stringify({
      schemes: [
        { name: 'Scheme A', background: '#000000', foreground: '#00ff00' },
        { name: 'Scheme B', background: '#ffffff', foreground: '#111111' },
      ],
    });
    const resWrapped = parseColorSchemeImport(wtWrapped, fallback);
    expect(resWrapped.schemes).toHaveLength(2);
    expect(resWrapped.schemes[1].isLight).toBe(true);

    const exported = exportColorSchemeAsWindowsTerminalJson(resSingle.schemes[0]);
    const reimported = parseColorSchemeImport(exported, fallback);
    expect(reimported.schemes).toHaveLength(1);
    expect(reimported.schemes[0].colors.background).toBe('#10141c');
    expect(reimported.schemes[0].colors.magenta).toBe('#c084fc');

    expect(parseColorSchemeImport('{bad json', fallback).error).toBe('invalid_json');
    expect(parseColorSchemeImport('{"foo":"bar"}', fallback).error).toBe('no_schemes_found');
  });

  it('keeps bundled Nerd Font fallback intact when selecting custom monospace and CJK fonts', () => {
    const stackDefault = buildTerminalFontStack('', '');
    expect(stackDefault).toContain('JetBrainsMonoNL NFM');

    const stackCustom = buildTerminalFontStack('Cascadia Code', BUNDLED_CJK_FONT_TOKEN);
    expect(stackCustom.startsWith('"Cascadia Code"')).toBe(true);
    expect(stackCustom).toContain('"JetBrainsMonoNL NFM"');
    expect(stackCustom).toContain('"Atermio CJK Fallback"');
  });

  it('clamps out-of-range typography, background, and window opacity settings safely', () => {
    const normalized = normalizeAppearanceSettings({
      terminalFontSize: 99,
      terminalLineHeight: 0.2,
      terminalBgOpacity: 0,
      terminalBgBlur: 500,
      windowOpacity: 0.1,
      cursorStyle: 'invalid',
      terminalSchemeId: 'non-existent-scheme',
      terminalFontFamily: 'Fira"Code;\nInject',
    });

    expect(normalized.terminalFontSize).toBe(24);
    expect(normalized.terminalLineHeight).toBe(1.0);
    expect(normalized.terminalBgOpacity).toBe(0.05);
    expect(normalized.terminalBgBlur).toBe(20);
    expect(normalized.windowOpacity).toBe(0.7);
    expect(normalized.cursorStyle).toBe('bar');
    expect(normalized.terminalSchemeId).toBe(FOLLOW_THEME_SCHEME_ID);
    expect(normalized.terminalFontFamily).toBe('FiraCodeInject');
  });

  it('decouples terminal color scheme and accent color from UI theme cleanly', () => {
    setTheme('light');
    expect(getActiveTheme().isLight).toBe(true);
    expect(getActiveTheme().terminal.background).toBe(getBaseTheme('light').terminal.background);

    // Override terminal palette to Dracula while keeping Light UI intact
    updateAppearance({ terminalSchemeId: 'dracula', accentColor: '#10b981' });
    const composed = getActiveTheme();
    expect(composed.isLight).toBe(true);
    expect(composed.ui.appBg).toBe(getBaseTheme('light').ui.appBg);
    expect(composed.ui.accentColor).toBe('#10b981');
    expect(composed.terminal.background).toBe('#282a36');
    expect(composed.terminal.foreground).toBe('#f8f8f2');

    // Resetting restores exact base theme terminal palette & accent
    resetAppearance();
    expect(getActiveTheme().terminal.background).toBe(getBaseTheme('light').terminal.background);
    expect(getActiveTheme().ui.accentColor).toBe(getBaseTheme('light').ui.accentColor);
    expect(DEFAULT_APPEARANCE_SETTINGS.terminalSchemeId).toBe(FOLLOW_THEME_SCHEME_ID);
  });
});
