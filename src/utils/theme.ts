import { useState, useEffect } from 'react';
import { reportNonFatalError } from './errorHandling';
import { detectSystemLanguage, type Language } from './i18n';
import {
  getAppearance,
  resolveTerminalScheme,
  subscribeAppearance,
} from './appearance';
import { buildAccentColorScale } from './terminalColorSchemes';

export type ThemeId = 'default' | 'dark' | 'light';
export type ThemePreference = ThemeId | 'system';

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
    name: '午夜深蓝',
    enName: 'Midnight Navy',
    desc: '沉稳深蓝基底与清晰冷色高亮，深色系统默认护眼运维体验',
    enDesc: 'Deep navy foundation with crisp accents for dark-mode ops sessions',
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

/**
 * Detects the OS color-scheme preference. Defaults to `'light'` unless the
 * system is explicitly configured for dark mode (`prefers-color-scheme: dark`).
 */
export function detectSystemTheme(prefersDark?: boolean): ThemeId {
  if (typeof prefersDark === 'boolean') {
    return prefersDark ? 'default' : 'light';
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'default';
      }
    } catch {
      // Fall back to light mode when matchMedia is unavailable
    }
  }
  return 'light';
}

function readSavedThemePreference(): ThemePreference | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('atermio_theme');
      if (raw && raw.trim()) {
        const trimmed = raw.trim().toLowerCase();
        if (trimmed === 'system') {
          return 'system';
        }
        const normalized = normalizeThemeId(raw);
        if (raw !== normalized) {
          localStorage.setItem('atermio_theme', normalized);
        }
        return normalized;
      }
    }
  } catch (nonFatalErr) {
    reportNonFatalError('theme', nonFatalErr);
  }
  return null;
}

/**
 * Resolves the active theme preference (`'system'` or a pinned `ThemeId`).
 * When no preference is persisted yet:
 * - Chinese OS defaults to `'default'` (Midnight Navy).
 * - Non-Chinese OS defaults to `'system'` (follows OS light/dark mode).
 */
export function resolveInitialThemePreference(systemLang?: Language): ThemePreference {
  const saved = readSavedThemePreference();
  if (saved) return saved;
  const effectiveSysLang = systemLang ?? detectSystemLanguage();
  return effectiveSysLang === 'zh-CN' ? 'default' : 'system';
}

/**
 * Resolves the initial concrete theme on startup:
 * 1. Explicit user choice persisted in `atermio_theme` always wins (`'system'` follows OS light/dark).
 * 2. In Chinese OS environments (`zh-CN`), defaults to `'default'` (Midnight Navy).
 * 3. In all other OS environments, follows the OS light/dark preference (light by default,
 *    dark when the system is configured for dark mode).
 */
export function resolveInitialThemeId(prefersDark?: boolean, systemLang?: Language): ThemeId {
  const pref = resolveInitialThemePreference(systemLang);
  if (pref === 'system') {
    return detectSystemTheme(prefersDark);
  }
  return pref;
}

let currentThemePreference: ThemePreference = resolveInitialThemePreference();
let currentThemeId: ThemeId =
  currentThemePreference === 'system' ? detectSystemTheme() : currentThemePreference;
const listeners = new Set<(theme: ThemeConfig, pref: ThemePreference) => void>();
let systemThemeListenersAttached = false;

export function isIndustrialTheme(theme: ThemeConfig): boolean {
  return theme.id === 'dark' || theme.id === 'light';
}

export function getThemePreference(): ThemePreference {
  return currentThemePreference;
}

export function getBaseTheme(themeId: ThemeId = currentThemeId): ThemeConfig {
  return THEMES.find((t) => t.id === themeId) || THEMES[0];
}

export function getActiveTheme(): ThemeConfig {
  const base = getBaseTheme(currentThemeId);
  const appearance = getAppearance();
  const customScheme = resolveTerminalScheme(appearance);
  const accentOverride = appearance.accentColor;

  if (!customScheme && !accentOverride) {
    return base;
  }

  return {
    ...base,
    terminal: customScheme ? customScheme.colors : base.terminal,
    ui: accentOverride ? { ...base.ui, accentColor: accentOverride } : base.ui,
  };
}

export function refreshActiveTheme() {
  const theme = getActiveTheme();
  applyThemeToDom(theme);
  listeners.forEach((fn) => fn(theme, currentThemePreference));
}

function applyNonPersistedTheme(themeId: ThemeId) {
  if (currentThemeId === themeId) return;
  currentThemeId = themeId;
  const theme = getActiveTheme();
  applyThemeToDom(theme);
  listeners.forEach((fn) => fn(theme, currentThemePreference));
}

function syncNativeWindowTheme(theme: ThemeConfig | null): Promise<void> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return Promise.resolve();
  }
  return import('@tauri-apps/api/window')
    .then(({ getCurrentWindow }) =>
      getCurrentWindow().setTheme(theme === null ? null : theme.isLight ? 'light' : 'dark')
    )
    .catch(() => {
      // Non-fatal outside Tauri runtime or on unsupported window managers
    });
}

/**
 * Aligns the native OS window titlebar theme with the active theme preference
 * (`null` to follow system in `'system'` mode, `'light'` or `'dark'` otherwise).
 */
export function syncCurrentWindowTheme(): Promise<void> {
  if (currentThemePreference === 'system') {
    return syncNativeWindowTheme(null);
  }
  return syncNativeWindowTheme(getActiveTheme());
}

function syncFromNativeSystemTheme() {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  import('@tauri-apps/api/window')
    .then(async ({ getCurrentWindow }) => {
      const win = getCurrentWindow();
      if (currentThemePreference !== 'system') return;
      const sysTheme = await win.theme().catch(() => null);
      if (currentThemePreference === 'system' && (sysTheme === 'dark' || sysTheme === 'light')) {
        applyNonPersistedTheme(sysTheme === 'dark' ? 'default' : 'light');
      }
    })
    .catch(() => {
      // Non-fatal outside Tauri runtime
    });
}

function ensureSystemThemeListeners() {
  if (systemThemeListenersAttached || typeof window === 'undefined') return;
  systemThemeListenersAttached = true;

  if (typeof window.matchMedia === 'function') {
    try {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onSchemeChange = (ev: MediaQueryListEvent) => {
        if (currentThemePreference === 'system') {
          applyNonPersistedTheme(ev.matches ? 'default' : 'light');
        }
      };
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onSchemeChange);
      }
    } catch {
      // Ignore matchMedia listener errors in restricted runtimes
    }
  }

  // Native GTK/Qt/Win32/macOS system theme live listener via Tauri Window API
  if ('__TAURI_INTERNALS__' in window) {
    import('@tauri-apps/api/window')
      .then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        await win.onThemeChanged(({ payload }) => {
          if (currentThemePreference === 'system') {
            applyNonPersistedTheme(payload === 'dark' ? 'default' : 'light');
          }
        });
      })
      .catch(() => {
        // Non-fatal outside Tauri runtime
      });
  }
}

export function applyThemeToDom(theme: ThemeConfig) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme.id);
  root.classList.remove('splash-dark', 'splash-standard-dark');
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

  const customAccent = getAppearance().accentColor;
  const accentScale = customAccent ? buildAccentColorScale(customAccent) : null;
  const scaleSteps = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'];
  if (accentScale) {
    root.style.setProperty('accent-color', accentScale['500']);
    for (const step of scaleSteps) {
      root.style.setProperty(`--color-indigo-${step}`, accentScale[step]);
    }
  } else {
    root.style.removeProperty('accent-color');
    for (const step of scaleSteps) {
      root.style.removeProperty(`--color-indigo-${step}`);
    }
  }
}

export function setTheme(themeId: ThemePreference | string) {
  const isSystem = typeof themeId === 'string' && themeId.trim().toLowerCase() === 'system';
  if (isSystem) {
    currentThemePreference = 'system';
    currentThemeId = detectSystemTheme();
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('atermio_theme', 'system');
      }
    } catch (nonFatalErr) {
      reportNonFatalError('theme', nonFatalErr);
    }
    const theme = getActiveTheme();
    applyThemeToDom(theme);
    syncNativeWindowTheme(null);
    ensureSystemThemeListeners();
    syncFromNativeSystemTheme();
    listeners.forEach((fn) => fn(theme, 'system'));
    return;
  }

  const normalized = normalizeThemeId(themeId);
  currentThemePreference = normalized;
  currentThemeId = normalized;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('atermio_theme', normalized);
    }
  } catch (nonFatalErr) {
    reportNonFatalError('theme', nonFatalErr);
  }
  const theme = getActiveTheme();
  applyThemeToDom(theme);
  syncNativeWindowTheme(theme);
  listeners.forEach((fn) => fn(theme, normalized));
}

// Initialize active theme on startup.
// - Explicit pinned preference or Chinese OS default (`default` Midnight Navy): sync native window titlebar.
// - System preference (explicit `'system'` or non-Chinese OS default): follow live OS light/dark changes.
if (typeof document !== 'undefined') {
  const initialTheme = getActiveTheme();
  applyThemeToDom(initialTheme);

  if (currentThemePreference === 'system') {
    ensureSystemThemeListeners();
    syncFromNativeSystemTheme();
  } else {
    syncNativeWindowTheme(initialTheme);
  }
}

// Re-compose and broadcast active theme whenever decoupled appearance settings change
subscribeAppearance(() => {
  refreshActiveTheme();
});

export function useTheme() {
  const [theme, setThemeState] = useState<ThemeConfig>(getActiveTheme());
  const [themePreference, setThemePreferenceState] = useState<ThemePreference>(getThemePreference());

  useEffect(() => {
    const handler = (newTheme: ThemeConfig, newPref: ThemePreference) => {
      setThemeState(newTheme);
      setThemePreferenceState(newPref);
    };
    listeners.add(handler);
    return () => {
      listeners.delete(handler);
    };
  }, []);

  const changeTheme = (themeId: ThemePreference) => {
    setTheme(themeId);
  };

  return { theme, themePreference, setTheme: changeTheme, allThemes: THEMES };
}
