import { useState, useEffect } from 'react';
import { reportNonFatalError } from './errorHandling';

export type ThemeId = 'default' | 'dark' | 'light';

export interface ThemeConfig {
  id: ThemeId;
  name: string;
  enName: string;
  desc: string;
  enDesc: string;
  isLight?: boolean;
  terminal: {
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
  };
  ui: {
    appBg: string;
    sidebarBg: string;
    topbarBg: string;
    cardBg: string;
    borderColor: string;
    accentColor: string;
    textColor: string;
  };
}

export const THEMES: ThemeConfig[] = [
  {
    id: 'default',
    name: '午夜深蓝（默认）',
    enName: 'Midnight Navy (Default)',
    desc: '沉稳深蓝基底与清晰冷色高亮，默认护眼运维体验',
    enDesc: 'Deep navy foundation with crisp accents for extended ops sessions',
    terminal: {
      background: '#090d16',
      foreground: '#e2e8f0',
      cursor: '#38bdf8',
      cursorAccent: '#090d16',
      selectionBackground: '#1e293b',
      selectionForeground: '#f8fafc',
      black: '#0f172a',
      red: '#ef4444',
      green: '#10b981',
      yellow: '#f59e0b',
      blue: '#3b82f6',
      magenta: '#a855f7',
      cyan: '#06b6d4',
      white: '#e2e8f0',
      brightBlack: '#64748b',
      brightRed: '#f87171',
      brightGreen: '#34d399',
      brightYellow: '#fbbf24',
      brightBlue: '#60a5fa',
      brightMagenta: '#c084fc',
      brightCyan: '#22d3ee',
      brightWhite: '#ffffff',
    },
    ui: {
      appBg: '#090d16',
      sidebarBg: '#0b0f19',
      topbarBg: '#070b14',
      cardBg: '#101726',
      borderColor: '#1e293b',
      accentColor: '#38bdf8',
      textColor: '#e2e8f0',
    },
  },
  {
    id: 'dark',
    name: '标准暗色',
    enName: 'Standard Dark',
    desc: '行业标准中性炭黑暗色方案，低色偏、高可读性',
    enDesc: 'Industry-standard neutral charcoal dark palette with balanced contrast',
    terminal: {
      background: '#18181b',
      foreground: '#e4e4e7',
      cursor: '#60a5fa',
      cursorAccent: '#18181b',
      selectionBackground: '#264f78',
      selectionForeground: '#ffffff',
      black: '#27272a',
      red: '#f14c4c',
      green: '#23d18b',
      yellow: '#e5c07b',
      blue: '#569cd6',
      magenta: '#c678dd',
      cyan: '#29b8db',
      white: '#d4d4d8',
      brightBlack: '#828997',
      brightRed: '#f87171',
      brightGreen: '#4ade80',
      brightYellow: '#facc15',
      brightBlue: '#60a5fa',
      brightMagenta: '#d8b4fe',
      brightCyan: '#56d4dd',
      brightWhite: '#ffffff',
    },
    ui: {
      appBg: '#18181b',
      sidebarBg: '#141417',
      topbarBg: '#111114',
      cardBg: '#1e1e22',
      borderColor: '#2c2c32',
      accentColor: '#3b82f6',
      textColor: '#e4e4e7',
    },
  },
  {
    id: 'light',
    name: '标准亮色',
    enName: 'Standard Light',
    desc: '行业标准纯净浅色方案，专为白底校准的 WCAG 高对比终端色彩',
    enDesc: 'Industry-standard crisp light palette with WCAG high-contrast ANSI colors',
    isLight: true,
    terminal: {
      background: '#ffffff',
      foreground: '#1f2328',
      cursor: '#0969da',
      cursorAccent: '#ffffff',
      selectionBackground: '#b6e3ff',
      selectionForeground: '#1f2328',
      black: '#1f2328',
      red: '#cf222e',
      green: '#1a7f37',
      yellow: '#9a6700',
      blue: '#0969da',
      magenta: '#8250df',
      cyan: '#0e7490',
      white: '#57606a',
      brightBlack: '#6e7781',
      brightRed: '#a40e26',
      brightGreen: '#116329',
      brightYellow: '#7d4e00',
      brightBlue: '#0550ae',
      brightMagenta: '#6639ba',
      brightCyan: '#115e59',
      brightWhite: '#1f2328',
    },
    ui: {
      appBg: '#ffffff',
      sidebarBg: '#f6f8fa',
      topbarBg: '#f3f4f6',
      cardBg: '#ffffff',
      borderColor: '#d0d7de',
      accentColor: '#0969da',
      textColor: '#1f2328',
    },
  },
];

/**
 * Maps current and legacy theme IDs (`cyber`, `one-dark`, `tokyo-night`, `dracula`,
 * `monokai`, `nord`, `github-light`, `solarized-light`) onto the 3 canonical themes
 * so existing user preferences migrate smoothly without dark/light polarity surprises.
 */
export function normalizeThemeId(raw: string | null | undefined): ThemeId {
  const val = (raw || '').trim().toLowerCase();
  if (val === 'default' || val === 'cyber') {
    return 'default';
  }
  if (
    val === 'dark' ||
    val === 'one-dark' ||
    val === 'tokyo-night' ||
    val === 'dracula' ||
    val === 'monokai' ||
    val === 'nord'
  ) {
    return 'dark';
  }
  if (val === 'light' || val === 'github-light' || val === 'solarized-light') {
    return 'light';
  }
  return 'default';
}

let currentThemeId: ThemeId = (() => {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('aiterminal_theme');
      const normalized = normalizeThemeId(raw);
      if (raw && raw !== normalized) {
        localStorage.setItem('aiterminal_theme', normalized);
      }
      return normalized;
    }
  } catch (nonFatalErr) {
    reportNonFatalError('theme', nonFatalErr);
  }
  return 'default';
})();
const listeners = new Set<(theme: ThemeConfig) => void>();

export function isIndustrialTheme(theme: ThemeConfig): boolean {
  return theme.id === 'dark' || theme.id === 'light';
}

export function getActiveTheme(): ThemeConfig {
  return THEMES.find((t) => t.id === currentThemeId) || THEMES[0];
}

export function applyThemeToDom(theme: ThemeConfig) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme.id);
  if (theme.isLight) {
    root.classList.add('theme-light-mode');
    root.classList.remove('theme-standard-dark');
  } else if (theme.id === 'dark') {
    root.classList.remove('theme-light-mode');
    root.classList.add('theme-standard-dark');
  } else {
    root.classList.remove('theme-light-mode');
    root.classList.remove('theme-standard-dark');
  }
  root.style.setProperty('--app-bg', theme.ui.appBg);
  root.style.setProperty('--sidebar-bg', theme.ui.sidebarBg);
  root.style.setProperty('--topbar-bg', theme.ui.topbarBg);
  root.style.setProperty('--card-bg', theme.ui.cardBg);
  root.style.setProperty('--border-color', theme.ui.borderColor);
  root.style.setProperty('--accent-color', theme.ui.accentColor);
  root.style.setProperty('--text-color', theme.ui.textColor);
  root.style.setProperty('--terminal-bg', theme.terminal.background);
  root.style.setProperty('--terminal-fg', theme.terminal.foreground);
  root.style.setProperty('--cursor-color', theme.terminal.cursor);
  root.style.setProperty('--selection-bg', theme.terminal.selectionBackground);
}

export function setTheme(themeId: ThemeId | string) {
  const normalized = normalizeThemeId(themeId);
  currentThemeId = normalized;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('aiterminal_theme', normalized);
    }
  } catch (nonFatalErr) {
    reportNonFatalError('theme', nonFatalErr);
  }
  const theme = getActiveTheme();
  applyThemeToDom(theme);
  listeners.forEach((fn) => fn(theme));
}

// Initialize active theme on startup
if (typeof document !== 'undefined') {
  const initialTheme = getActiveTheme();
  applyThemeToDom(initialTheme);
}

export function useTheme() {
  const [theme, setThemeState] = useState<ThemeConfig>(getActiveTheme());

  useEffect(() => {
    const handler = (newTheme: ThemeConfig) => setThemeState(newTheme);
    listeners.add(handler);
    return () => {
      listeners.delete(handler);
    };
  }, []);

  const changeTheme = (themeId: ThemeId) => {
    setTheme(themeId);
  };

  return { theme, setTheme: changeTheme, allThemes: THEMES };
}
