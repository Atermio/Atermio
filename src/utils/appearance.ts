import { useEffect, useState } from 'react';
import { reportNonFatalError } from './errorHandling';
import { TERMINAL_FONT_FAMILY } from './terminalFonts';
import {
  BUILTIN_TERMINAL_SCHEMES,
  FOLLOW_THEME_SCHEME_ID,
  normalizeHexColor,
  sanitizeTerminalPalette,
  type TerminalColorPalette,
  type TerminalColorScheme,
} from './terminalColorSchemes';

export const APPEARANCE_STORAGE_KEY = 'atermio_appearance_prefs';
export const BUNDLED_CJK_FONT_TOKEN = '__BUNDLED_CJK__';

export type TerminalCursorStyle = 'block' | 'bar' | 'underline';
export type BackgroundFitMode = 'cover' | 'contain' | 'center';

export interface SystemFontInfo {
  family: string;
  is_monospace: boolean;
}

export interface AppearanceSettings {
  accentColor: string;
  uiFontFamily: string;
  terminalFontFamily: string;
  terminalCjkFontFamily: string;
  terminalFontSize: number;
  terminalLineHeight: number;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
  terminalSchemeId: string;
  customSchemes: TerminalColorScheme[];
  terminalBgImagePath: string;
  terminalBgOpacity: number;
  terminalBgBlur: number;
  terminalBgFit: BackgroundFitMode;
  windowOpacity: number;
}

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = {
  accentColor: '',
  uiFontFamily: '',
  terminalFontFamily: '',
  terminalCjkFontFamily: '',
  terminalFontSize: 12,
  terminalLineHeight: 1.4,
  cursorStyle: 'bar',
  cursorBlink: true,
  terminalSchemeId: FOLLOW_THEME_SCHEME_ID,
  customSchemes: [],
  terminalBgImagePath: '',
  terminalBgOpacity: 0.3,
  terminalBgBlur: 0,
  terminalBgFit: 'cover',
  windowOpacity: 1.0,
};

const BASE_UI_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Micro Hei", "Atermio CJK Fallback", sans-serif';

const CJK_AND_EMOJI_FALLBACKS = [
  '"PingFang SC"',
  '"Hiragino Sans GB"',
  '"Microsoft YaHei"',
  '"Noto Sans CJK SC"',
  '"Source Han Sans SC"',
  '"WenQuanYi Micro Hei"',
  '"Atermio CJK Fallback"',
  '"Segoe UI Emoji"',
  '"Segoe UI Symbol"',
  'monospace',
];

const FALLBACK_PALETTE: TerminalColorPalette = BUILTIN_TERMINAL_SCHEMES[0].colors;

function clampNumber(raw: unknown, min: number, max: number, fallback: number, decimals = 2): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  const factor = Math.pow(10, decimals);
  return Math.round(clamped * factor) / factor;
}

function sanitizeFontName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/["';{}\r\n\\]/g, '')
    .trim()
    .slice(0, 96);
}

export function quoteCssFontFamily(name: string): string {
  const clean = sanitizeFontName(name);
  if (!clean) return '';
  if (clean === BUNDLED_CJK_FONT_TOKEN) return '"Atermio CJK Fallback"';
  if (/^[a-zA-Z0-9-]+$/.test(clean)) return clean;
  return `"${clean}"`;
}

export function buildTerminalFontStack(primaryFont: string, cjkFont: string): string {
  const primary = quoteCssFontFamily(primaryFont);
  const cjk = quoteCssFontFamily(cjkFont);

  if (!primary && !cjk) {
    return TERMINAL_FONT_FAMILY;
  }

  const stack: string[] = [];
  const pushUnique = (entry: string) => {
    if (entry && !stack.includes(entry)) {
      stack.push(entry);
    }
  };

  if (primary) {
    pushUnique(primary);
  }
  // Always keep bundled Nerd Font Mono right after custom primary so Powerline / Nerd icons never break
  pushUnique('"JetBrainsMonoNL NFM"');
  pushUnique('"JetBrainsMonoNL Nerd Font Mono"');
  if (cjk) {
    pushUnique(cjk);
  }
  for (const fb of CJK_AND_EMOJI_FALLBACKS) {
    pushUnique(fb);
  }
  return stack.join(', ');
}

export function buildUiFontStack(uiFont: string): string {
  const quoted = quoteCssFontFamily(uiFont);
  if (!quoted) return BASE_UI_FONT_STACK;
  return `${quoted}, ${BASE_UI_FONT_STACK}`;
}

function sanitizeCustomSchemes(raw: unknown): TerminalColorScheme[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: TerminalColorScheme[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 64) : '';
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, 48) : '';
    if (!id || !name || seen.has(id) || id === FOLLOW_THEME_SCHEME_ID) continue;
    seen.add(id);
    out.push({
      id,
      name,
      isLight: Boolean(rec.isLight),
      builtin: false,
      colors: sanitizeTerminalPalette(rec.colors, FALLBACK_PALETTE),
    });
    if (out.length >= 40) break;
  }
  return out;
}

export function normalizeAppearanceSettings(raw: unknown): AppearanceSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_APPEARANCE_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const customSchemes = sanitizeCustomSchemes(obj.customSchemes);
  const rawSchemeId =
    typeof obj.terminalSchemeId === 'string' && obj.terminalSchemeId.trim()
      ? obj.terminalSchemeId.trim()
      : FOLLOW_THEME_SCHEME_ID;

  const validSchemeIds = new Set<string>([
    FOLLOW_THEME_SCHEME_ID,
    ...BUILTIN_TERMINAL_SCHEMES.map((s) => s.id),
    ...customSchemes.map((s) => s.id),
  ]);
  const terminalSchemeId = validSchemeIds.has(rawSchemeId) ? rawSchemeId : FOLLOW_THEME_SCHEME_ID;

  const cursorStyle: TerminalCursorStyle =
    obj.cursorStyle === 'block' || obj.cursorStyle === 'underline' ? obj.cursorStyle : 'bar';
  const terminalBgFit: BackgroundFitMode =
    obj.terminalBgFit === 'contain' || obj.terminalBgFit === 'center' ? obj.terminalBgFit : 'cover';

  return {
    accentColor:
      typeof obj.accentColor === 'string' && obj.accentColor.trim()
        ? normalizeHexColor(obj.accentColor, '')
        : '',
    uiFontFamily: sanitizeFontName(obj.uiFontFamily),
    terminalFontFamily: sanitizeFontName(obj.terminalFontFamily),
    terminalCjkFontFamily:
      obj.terminalCjkFontFamily === BUNDLED_CJK_FONT_TOKEN
        ? BUNDLED_CJK_FONT_TOKEN
        : sanitizeFontName(obj.terminalCjkFontFamily),
    terminalFontSize: clampNumber(obj.terminalFontSize, 10, 24, DEFAULT_APPEARANCE_SETTINGS.terminalFontSize, 0),
    terminalLineHeight: clampNumber(
      obj.terminalLineHeight,
      1.0,
      2.0,
      DEFAULT_APPEARANCE_SETTINGS.terminalLineHeight,
      2
    ),
    cursorStyle,
    cursorBlink: typeof obj.cursorBlink === 'boolean' ? obj.cursorBlink : DEFAULT_APPEARANCE_SETTINGS.cursorBlink,
    terminalSchemeId,
    customSchemes,
    terminalBgImagePath:
      typeof obj.terminalBgImagePath === 'string' ? obj.terminalBgImagePath.trim().slice(0, 1024) : '',
    terminalBgOpacity: clampNumber(
      obj.terminalBgOpacity,
      0.05,
      1.0,
      DEFAULT_APPEARANCE_SETTINGS.terminalBgOpacity,
      2
    ),
    terminalBgBlur: clampNumber(obj.terminalBgBlur, 0, 20, DEFAULT_APPEARANCE_SETTINGS.terminalBgBlur, 0),
    terminalBgFit,
    windowOpacity: clampNumber(obj.windowOpacity, 0.7, 1.0, DEFAULT_APPEARANCE_SETTINGS.windowOpacity, 2),
  };
}

function readSavedAppearance(): AppearanceSettings {
  try {
    if (typeof localStorage === 'undefined') {
      return { ...DEFAULT_APPEARANCE_SETTINGS };
    }
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE_SETTINGS };
    return normalizeAppearanceSettings(JSON.parse(raw));
  } catch (err) {
    reportNonFatalError('appearance', err);
    return { ...DEFAULT_APPEARANCE_SETTINGS };
  }
}

let currentAppearance: AppearanceSettings = readSavedAppearance();
const appearanceListeners = new Set<(settings: AppearanceSettings) => void>();
let lastSyncedWindowOpacity: number | null = null;

export function getAppearance(): AppearanceSettings {
  return currentAppearance;
}

export function resolveTerminalScheme(settings: AppearanceSettings): TerminalColorScheme | null {
  if (!settings.terminalSchemeId || settings.terminalSchemeId === FOLLOW_THEME_SCHEME_ID) {
    return null;
  }
  return (
    BUILTIN_TERMINAL_SCHEMES.find((s) => s.id === settings.terminalSchemeId) ||
    settings.customSchemes.find((s) => s.id === settings.terminalSchemeId) ||
    null
  );
}

export function getEffectiveTerminalFontFamily(settings: AppearanceSettings = currentAppearance): string {
  return buildTerminalFontStack(settings.terminalFontFamily, settings.terminalCjkFontFamily);
}

function syncNativeWindowOpacity(opacity: number) {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  if (lastSyncedWindowOpacity === opacity) return;
  lastSyncedWindowOpacity = opacity;
  import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('set_window_opacity', { opacity }))
    .catch(() => {
      // Non-fatal outside desktop window or on unsupported Linux compositors
    });
}

export function applyAppearanceToDom(settings: AppearanceSettings = currentAppearance) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.style.setProperty(
    '--font-terminal-custom',
    buildTerminalFontStack(settings.terminalFontFamily, settings.terminalCjkFontFamily)
  );
  root.style.setProperty('--font-ui-custom', buildUiFontStack(settings.uiFontFamily));
  root.style.setProperty('--terminal-font-size', `${settings.terminalFontSize}px`);
  root.style.setProperty('--terminal-line-height', String(settings.terminalLineHeight));
  syncNativeWindowOpacity(settings.windowOpacity);
}

export function setAppearance(next: AppearanceSettings) {
  const normalized = normalizeAppearanceSettings(next);
  currentAppearance = normalized;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(normalized));
    }
  } catch (err) {
    reportNonFatalError('appearance', err);
  }
  applyAppearanceToDom(normalized);
  appearanceListeners.forEach((fn) => fn(normalized));
}

export function updateAppearance(patch: Partial<AppearanceSettings>) {
  setAppearance({
    ...currentAppearance,
    ...patch,
  });
}

export function resetAppearance() {
  setAppearance({ ...DEFAULT_APPEARANCE_SETTINGS });
}

export function subscribeAppearance(listener: (settings: AppearanceSettings) => void): () => void {
  appearanceListeners.add(listener);
  return () => {
    appearanceListeners.delete(listener);
  };
}

export function useAppearance() {
  const [appearance, setState] = useState<AppearanceSettings>(() => getAppearance());

  useEffect(() => {
    return subscribeAppearance((next) => {
      setState(next);
    });
  }, []);

  return {
    appearance,
    updateAppearance,
    setAppearance,
    resetAppearance,
    terminalFontFamily: getEffectiveTerminalFontFamily(appearance),
  };
}

// ---------------------------------------------------------------------------
// Shared Terminal Background Image Cache (loaded once per path across all split panes)
// ---------------------------------------------------------------------------

let bgCachePath = '';
let bgCacheUrl = '';
let bgLoadingPath = '';
const bgListeners = new Set<(url: string) => void>();

function notifyBgListeners(url: string) {
  bgListeners.forEach((fn) => fn(url));
}

export function primeTerminalBackgroundImageCache(path: string, dataUrl: string) {
  bgCachePath = path.trim();
  bgCacheUrl = dataUrl;
  bgLoadingPath = '';
  notifyBgListeners(bgCacheUrl);
}

export function clearTerminalBackgroundImageCache() {
  bgCachePath = '';
  bgCacheUrl = '';
  bgLoadingPath = '';
  notifyBgListeners('');
}

function ensureBackgroundImageLoaded(path: string) {
  const trimmed = path.trim();
  if (!trimmed) {
    if (bgCacheUrl || bgCachePath) {
      clearTerminalBackgroundImageCache();
    }
    return;
  }
  if (bgCachePath === trimmed && bgCacheUrl) {
    return;
  }
  if (bgLoadingPath === trimmed) {
    return;
  }
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return;
  }
  bgLoadingPath = trimmed;
  import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke<string | null>('load_terminal_background_image', { path: trimmed }))
    .then((dataUrl) => {
      if (bgLoadingPath !== trimmed) return;
      bgLoadingPath = '';
      if (dataUrl) {
        bgCachePath = trimmed;
        bgCacheUrl = dataUrl;
        notifyBgListeners(dataUrl);
      } else {
        bgCachePath = trimmed;
        bgCacheUrl = '';
        notifyBgListeners('');
      }
    })
    .catch((err) => {
      if (bgLoadingPath === trimmed) {
        bgLoadingPath = '';
      }
      reportNonFatalError('appearance', err);
    });
}

export function useTerminalBackgroundUrl(): string {
  const { appearance } = useAppearance();
  const targetPath = appearance.terminalBgImagePath;
  const [url, setUrl] = useState<string>(() =>
    targetPath && bgCachePath === targetPath ? bgCacheUrl : ''
  );

  useEffect(() => {
    if (!targetPath) {
      setUrl('');
      return;
    }
    if (bgCachePath === targetPath && bgCacheUrl) {
      setUrl(bgCacheUrl);
    } else {
      ensureBackgroundImageLoaded(targetPath);
    }
    const onUpdate = (nextUrl: string) => {
      setUrl(nextUrl);
    };
    bgListeners.add(onUpdate);
    return () => {
      bgListeners.delete(onUpdate);
    };
  }, [targetPath]);

  return targetPath ? url : '';
}

// ---------------------------------------------------------------------------
// Cached System Installed Font List
// ---------------------------------------------------------------------------

let systemFontsPromise: Promise<SystemFontInfo[]> | null = null;

export function fetchSystemFonts(): Promise<SystemFontInfo[]> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return Promise.resolve([]);
  }
  if (!systemFontsPromise) {
    systemFontsPromise = import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<SystemFontInfo[]>('list_system_fonts'))
      .then((list) => (Array.isArray(list) ? list : []))
      .catch((err) => {
        reportNonFatalError('appearance', err);
        systemFontsPromise = null;
        return [];
      });
  }
  return systemFontsPromise;
}

if (typeof document !== 'undefined') {
  applyAppearanceToDom(currentAppearance);
}
