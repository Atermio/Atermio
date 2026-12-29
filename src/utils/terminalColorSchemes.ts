/**
 * Terminal Color Scheme Catalog, WCAG Contrast Evaluator, and Windows Terminal JSON Importer/Exporter.
 *
 * Keeps the default `'follow-theme'` option bound to the current UI theme's native terminal palette
 * (preserving 100% of existing Midnight Navy / Standard Dark / Standard Light visuals by default),
 * while unlocking 12 curated palettes, unlimited user-customized ANSI 16-color schemes, and
 * copy-paste compatibility with the Windows Terminal scheme ecosystem.
 */

export interface TerminalColorPalette {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  selectionForeground?: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface TerminalColorScheme {
  id: string;
  name: string;
  enName?: string;
  isLight?: boolean;
  builtin?: boolean;
  colors: TerminalColorPalette;
}

export const FOLLOW_THEME_SCHEME_ID = 'follow-theme';

export const ANSI_COLOR_KEYS: ReadonlyArray<keyof TerminalColorPalette> = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
];

export const BUILTIN_TERMINAL_SCHEMES: TerminalColorScheme[] = [
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    enName: 'Tokyo Night',
    builtin: true,
    colors: {
      background: '#1a1b26',
      foreground: '#c0caf5',
      cursor: '#c0caf5',
      cursorAccent: '#1a1b26',
      selectionBackground: '#33467c',
      selectionForeground: '#c0caf5',
      black: '#15161e',
      red: '#f7768e',
      green: '#9ece6a',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#a9b1d6',
      brightBlack: '#414868',
      brightRed: '#ff899d',
      brightGreen: '#9fe044',
      brightYellow: '#faba4a',
      brightBlue: '#8db0ff',
      brightMagenta: '#c7a9ff',
      brightCyan: '#a4daff',
      brightWhite: '#c0caf5',
    },
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    enName: 'Catppuccin Mocha',
    builtin: true,
    colors: {
      background: '#1e1e2e',
      foreground: '#cdd6f4',
      cursor: '#f5e0dc',
      cursorAccent: '#1e1e2e',
      selectionBackground: '#585b70',
      selectionForeground: '#cdd6f4',
      black: '#45475a',
      red: '#f38ba8',
      green: '#a6e3a1',
      yellow: '#f9e2af',
      blue: '#89b4fa',
      magenta: '#f5c2e7',
      cyan: '#94e2d5',
      white: '#bac2de',
      brightBlack: '#585b70',
      brightRed: '#f38ba8',
      brightGreen: '#a6e3a1',
      brightYellow: '#f9e2af',
      brightBlue: '#89b4fa',
      brightMagenta: '#f5c2e7',
      brightCyan: '#94e2d5',
      brightWhite: '#a6adc8',
    },
  },
  {
    id: 'dracula',
    name: 'Dracula',
    enName: 'Dracula',
    builtin: true,
    colors: {
      background: '#282a36',
      foreground: '#f8f8f2',
      cursor: '#f8f8f2',
      cursorAccent: '#282a36',
      selectionBackground: '#44475a',
      selectionForeground: '#ffffff',
      black: '#21222c',
      red: '#ff5555',
      green: '#50fa7b',
      yellow: '#f1fa8c',
      blue: '#bd93f9',
      magenta: '#ff79c6',
      cyan: '#8be9fd',
      white: '#f8f8f2',
      brightBlack: '#6272a4',
      brightRed: '#ff6e6e',
      brightGreen: '#69ff94',
      brightYellow: '#ffffa5',
      brightBlue: '#d6acff',
      brightMagenta: '#ff92df',
      brightCyan: '#a4ffff',
      brightWhite: '#ffffff',
    },
  },
  {
    id: 'one-dark-pro',
    name: 'One Dark Pro',
    enName: 'One Dark Pro',
    builtin: true,
    colors: {
      background: '#282c34',
      foreground: '#abb2bf',
      cursor: '#528bff',
      cursorAccent: '#282c34',
      selectionBackground: '#3e4451',
      selectionForeground: '#ffffff',
      black: '#282c34',
      red: '#e06c75',
      green: '#98c379',
      yellow: '#e5c07b',
      blue: '#61afef',
      magenta: '#c678dd',
      cyan: '#56b6c2',
      white: '#dcdfe4',
      brightBlack: '#5c6370',
      brightRed: '#e06c75',
      brightGreen: '#98c379',
      brightYellow: '#e5c07b',
      brightBlue: '#61afef',
      brightMagenta: '#c678dd',
      brightCyan: '#56b6c2',
      brightWhite: '#ffffff',
    },
  },
  {
    id: 'nord',
    name: 'Nord',
    enName: 'Nord',
    builtin: true,
    colors: {
      background: '#2e3440',
      foreground: '#d8dee9',
      cursor: '#d8dee9',
      cursorAccent: '#2e3440',
      selectionBackground: '#434c5e',
      selectionForeground: '#eceff4',
      black: '#3b4252',
      red: '#bf616a',
      green: '#a3be8c',
      yellow: '#ebcb8b',
      blue: '#81a1c1',
      magenta: '#b48ead',
      cyan: '#88c0d0',
      white: '#e5e9f0',
      brightBlack: '#4c566a',
      brightRed: '#bf616a',
      brightGreen: '#a3be8c',
      brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1',
      brightMagenta: '#b48ead',
      brightCyan: '#8fbcbb',
      brightWhite: '#eceff4',
    },
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    enName: 'Gruvbox Dark',
    builtin: true,
    colors: {
      background: '#282828',
      foreground: '#ebdbb2',
      cursor: '#ebdbb2',
      cursorAccent: '#282828',
      selectionBackground: '#504945',
      selectionForeground: '#fbf1c7',
      black: '#282828',
      red: '#cc241d',
      green: '#98971a',
      yellow: '#d79921',
      blue: '#458588',
      magenta: '#b16286',
      cyan: '#689d6a',
      white: '#a89984',
      brightBlack: '#928374',
      brightRed: '#fb4934',
      brightGreen: '#b8bb26',
      brightYellow: '#fabd2f',
      brightBlue: '#83a598',
      brightMagenta: '#d3869b',
      brightCyan: '#8ec07c',
      brightWhite: '#ebdbb2',
    },
  },
  {
    id: 'solarized-dark',
    name: 'Solarized Dark',
    enName: 'Solarized Dark',
    builtin: true,
    colors: {
      background: '#002b36',
      foreground: '#839496',
      cursor: '#93a1a1',
      cursorAccent: '#002b36',
      selectionBackground: '#073642',
      selectionForeground: '#eee8d5',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#586e75',
      brightRed: '#cb4b16',
      brightGreen: '#586e75',
      brightYellow: '#657b83',
      brightBlue: '#839496',
      brightMagenta: '#6c71c4',
      brightCyan: '#93a1a1',
      brightWhite: '#fdf6e3',
    },
  },
  {
    id: 'github-dark',
    name: 'GitHub Dark',
    enName: 'GitHub Dark',
    builtin: true,
    colors: {
      background: '#0d1117',
      foreground: '#c9d1d9',
      cursor: '#58a6ff',
      cursorAccent: '#0d1117',
      selectionBackground: '#264f78',
      selectionForeground: '#ffffff',
      black: '#484f58',
      red: '#ff7b72',
      green: '#3fb950',
      yellow: '#d29922',
      blue: '#58a6ff',
      magenta: '#bc8cff',
      cyan: '#39c5cf',
      white: '#b1bac4',
      brightBlack: '#6e7681',
      brightRed: '#ffa198',
      brightGreen: '#56d364',
      brightYellow: '#e3b341',
      brightBlue: '#79c0ff',
      brightMagenta: '#d2a8ff',
      brightCyan: '#56d4dd',
      brightWhite: '#f0f6fc',
    },
  },
  {
    id: 'monokai-pro',
    name: 'Monokai Pro',
    enName: 'Monokai Pro',
    builtin: true,
    colors: {
      background: '#2d2a2e',
      foreground: '#fcfcfa',
      cursor: '#ffd866',
      cursorAccent: '#2d2a2e',
      selectionBackground: '#5b595c',
      selectionForeground: '#fcfcfa',
      black: '#403e41',
      red: '#ff6188',
      green: '#a9dc76',
      yellow: '#ffd866',
      blue: '#fc9867',
      magenta: '#ab9df2',
      cyan: '#78dce8',
      white: '#fcfcfa',
      brightBlack: '#727072',
      brightRed: '#ff6188',
      brightGreen: '#a9dc76',
      brightYellow: '#ffd866',
      brightBlue: '#fc9867',
      brightMagenta: '#ab9df2',
      brightCyan: '#78dce8',
      brightWhite: '#ffffff',
    },
  },
  {
    id: 'matrix-hacker',
    name: '经典极客绿',
    enName: 'Classic Matrix',
    builtin: true,
    colors: {
      background: '#050a07',
      foreground: '#4ade80',
      cursor: '#22c55e',
      cursorAccent: '#050a07',
      selectionBackground: '#14532d',
      selectionForeground: '#dcfce7',
      black: '#0a140e',
      red: '#f87171',
      green: '#22c55e',
      yellow: '#eab308',
      blue: '#38bdf8',
      magenta: '#a855f7',
      cyan: '#2dd4bf',
      white: '#bbf7d0',
      brightBlack: '#3f624d',
      brightRed: '#fca5a5',
      brightGreen: '#4ade80',
      brightYellow: '#fde047',
      brightBlue: '#7dd3fc',
      brightMagenta: '#c084fc',
      brightCyan: '#5eead4',
      brightWhite: '#ecfdf5',
    },
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte (亮色)',
    enName: 'Catppuccin Latte (Light)',
    isLight: true,
    builtin: true,
    colors: {
      background: '#eff1f5',
      foreground: '#4c4f69',
      cursor: '#dc8a78',
      cursorAccent: '#eff1f5',
      selectionBackground: '#acb0be',
      selectionForeground: '#4c4f69',
      black: '#5c5f77',
      red: '#d20f39',
      green: '#40a02b',
      yellow: '#df8e1d',
      blue: '#1e66f5',
      magenta: '#ea76cb',
      cyan: '#179299',
      white: '#acb0be',
      brightBlack: '#6c6f85',
      brightRed: '#d20f39',
      brightGreen: '#40a02b',
      brightYellow: '#df8e1d',
      brightBlue: '#1e66f5',
      brightMagenta: '#ea76cb',
      brightCyan: '#179299',
      brightWhite: '#bcc0cc',
    },
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light (亮色)',
    enName: 'Solarized Light',
    isLight: true,
    builtin: true,
    colors: {
      background: '#fdf6e3',
      foreground: '#586e75',
      cursor: '#657b83',
      cursorAccent: '#fdf6e3',
      selectionBackground: '#eee8d5',
      selectionForeground: '#073642',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#002b36',
      brightRed: '#cb4b16',
      brightGreen: '#586e75',
      brightYellow: '#657b83',
      brightBlue: '#839496',
      brightMagenta: '#6c71c4',
      brightCyan: '#93a1a1',
      brightWhite: '#fdf6e3',
    },
  },
];

export const UI_ACCENT_PRESETS: ReadonlyArray<{ id: string; color: string; labelKey: string }> = [
  { id: 'theme-default', color: '', labelKey: 'appearance_accent_default' },
  { id: 'sky', color: '#38bdf8', labelKey: 'appearance_accent_sky' },
  { id: 'indigo', color: '#6366f1', labelKey: 'appearance_accent_indigo' },
  { id: 'emerald', color: '#10b981', labelKey: 'appearance_accent_emerald' },
  { id: 'violet', color: '#a855f7', labelKey: 'appearance_accent_violet' },
  { id: 'amber', color: '#f59e0b', labelKey: 'appearance_accent_amber' },
  { id: 'rose', color: '#f43f5e', labelKey: 'appearance_accent_rose' },
];

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function normalizeHexColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return fallback;
  if (trimmed.length === 4) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return trimmed.slice(0, 7).toLowerCase();
}

export function hexToRgb(hex: string): [number, number, number] | null {
  const norm = normalizeHexColor(hex, '');
  if (!norm || norm.length !== 7) return null;
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  if ([r, g, b].some((v) => Number.isNaN(v))) return null;
  return [r, g, b];
}

function relativeLuminance(rgb: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const [r, g, b] = rgb.map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Computes WCAG 2.1 contrast ratio (`1.0..21.0`) between two hex colors.
 */
export function computeContrastRatio(hexA: string, hexB: string): number {
  const rgbA = hexToRgb(hexA);
  const rgbB = hexToRgb(hexB);
  if (!rgbA || !rgbB) return 1;
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

export function isLightBackgroundHex(hex: string): boolean {
  const rgb = hexToRgb(hex);
  if (!rgb) return false;
  return relativeLuminance(rgb) > 0.45;
}

function mixRgbToHex(
  base: [number, number, number],
  target: [number, number, number],
  ratio: number
): string {
  const clampByte = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  const r = clampByte(base[0] + (target[0] - base[0]) * ratio);
  const g = clampByte(base[1] + (target[1] - base[1]) * ratio);
  const b = clampByte(base[2] + (target[2] - base[2]) * ratio);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/**
 * Generates a balanced 11-step Tailwind color scale (`50..950`) from a single hex accent color.
 */
export function buildAccentColorScale(hex: string): Record<string, string> | null {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  const white: [number, number, number] = [255, 255, 255];
  const black: [number, number, number] = [0, 0, 0];
  return {
    '50': mixRgbToHex(rgb, white, 0.92),
    '100': mixRgbToHex(rgb, white, 0.84),
    '200': mixRgbToHex(rgb, white, 0.68),
    '300': mixRgbToHex(rgb, white, 0.46),
    '400': mixRgbToHex(rgb, white, 0.22),
    '500': normalizeHexColor(hex, '#3b82f6'),
    '600': mixRgbToHex(rgb, black, 0.16),
    '700': mixRgbToHex(rgb, black, 0.32),
    '800': mixRgbToHex(rgb, black, 0.48),
    '900': mixRgbToHex(rgb, black, 0.64),
    '950': mixRgbToHex(rgb, black, 0.78),
  };
}

export function sanitizeTerminalPalette(
  raw: unknown,
  fallback: TerminalColorPalette
): TerminalColorPalette {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const bg = normalizeHexColor(obj.background, fallback.background);
  const fg = normalizeHexColor(obj.foreground, fallback.foreground);
  const cursor = normalizeHexColor(obj.cursor ?? obj.cursorColor, fallback.cursor);
  const cursorAccent = normalizeHexColor(obj.cursorAccent, bg);
  const selectionBackground = normalizeHexColor(
    obj.selectionBackground,
    fallback.selectionBackground
  );
  const selectionForeground = normalizeHexColor(
    obj.selectionForeground,
    fallback.selectionForeground || fg
  );

  return {
    background: bg,
    foreground: fg,
    cursor,
    cursorAccent,
    selectionBackground,
    selectionForeground,
    black: normalizeHexColor(obj.black, fallback.black),
    red: normalizeHexColor(obj.red, fallback.red),
    green: normalizeHexColor(obj.green, fallback.green),
    yellow: normalizeHexColor(obj.yellow, fallback.yellow),
    blue: normalizeHexColor(obj.blue, fallback.blue),
    magenta: normalizeHexColor(obj.magenta ?? obj.purple, fallback.magenta),
    cyan: normalizeHexColor(obj.cyan, fallback.cyan),
    white: normalizeHexColor(obj.white, fallback.white),
    brightBlack: normalizeHexColor(obj.brightBlack, fallback.brightBlack),
    brightRed: normalizeHexColor(obj.brightRed, fallback.brightRed),
    brightGreen: normalizeHexColor(obj.brightGreen, fallback.brightGreen),
    brightYellow: normalizeHexColor(obj.brightYellow, fallback.brightYellow),
    brightBlue: normalizeHexColor(obj.brightBlue, fallback.brightBlue),
    brightMagenta: normalizeHexColor(obj.brightMagenta ?? obj.brightPurple, fallback.brightMagenta),
    brightCyan: normalizeHexColor(obj.brightCyan, fallback.brightCyan),
    brightWhite: normalizeHexColor(obj.brightWhite, fallback.brightWhite),
  };
}

/**
 * Parses Windows Terminal JSON (single scheme object, array of schemes, or `{ schemes: [...] }`)
 * or Atermio native scheme JSON into validated `TerminalColorScheme` entries.
 */
export function parseColorSchemeImport(
  rawJson: string,
  fallbackPalette: TerminalColorPalette
): { schemes: TerminalColorScheme[]; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return { schemes: [], error: 'invalid_json' };
  }

  let candidates: unknown[];
  if (Array.isArray(parsed)) {
    candidates = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec.schemes)) {
      candidates = rec.schemes;
    } else {
      candidates = [rec];
    }
  } else {
    return { schemes: [], error: 'invalid_schema' };
  }

  const results: TerminalColorScheme[] = [];
  const baseTs = Date.now();

  candidates.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const rec = item as Record<string, unknown>;
    const rawColors =
      rec.colors && typeof rec.colors === 'object' ? (rec.colors as Record<string, unknown>) : rec;
    const hasCoreColor =
      typeof rawColors.background === 'string' || typeof rawColors.foreground === 'string';
    if (!hasCoreColor) return;

    const colors = sanitizeTerminalPalette(rawColors, fallbackPalette);
    const rawName = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `Imported Scheme ${idx + 1}`;
    const slug = rawName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24);
    results.push({
      id: `custom-${slug || 'scheme'}-${baseTs}-${idx}`,
      name: rawName.slice(0, 48),
      isLight: isLightBackgroundHex(colors.background),
      builtin: false,
      colors,
    });
  });

  if (results.length === 0) {
    return { schemes: [], error: 'no_schemes_found' };
  }
  return { schemes: results };
}

/**
 * Exports a scheme in Windows Terminal–compatible JSON format (accepted by both Windows Terminal and Atermio).
 */
export function exportColorSchemeAsWindowsTerminalJson(scheme: TerminalColorScheme): string {
  const c = scheme.colors;
  return JSON.stringify(
    {
      name: scheme.name,
      background: c.background,
      foreground: c.foreground,
      cursorColor: c.cursor,
      selectionBackground: c.selectionBackground,
      black: c.black,
      red: c.red,
      green: c.green,
      yellow: c.yellow,
      blue: c.blue,
      purple: c.magenta,
      cyan: c.cyan,
      white: c.white,
      brightBlack: c.brightBlack,
      brightRed: c.brightRed,
      brightGreen: c.brightGreen,
      brightYellow: c.brightYellow,
      brightBlue: c.brightBlue,
      brightPurple: c.brightMagenta,
      brightCyan: c.brightCyan,
      brightWhite: c.brightWhite,
    },
    null,
    2
  );
}
