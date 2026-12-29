import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Download,
  Image as ImageIcon,
  Layers,
  Palette,
  Plus,
  RotateCcw,
  Search,
  Sliders,
  Sparkles,
  Trash2,
  Type,
  Upload,
  X,
} from 'lucide-react';
import { useI18n, type I18nKey } from '../../utils/i18n';
import { getBaseTheme, useTheme, type ThemeId } from '../../utils/theme';
import { usePromptStyle } from '../../utils/promptStyle';
import { schedulePreferencesMirrorSync } from '../../utils/preferencesSync';
import {
  BUNDLED_CJK_FONT_TOKEN,
  clearTerminalBackgroundImageCache,
  DEFAULT_APPEARANCE_SETTINGS,
  fetchSystemFonts,
  primeTerminalBackgroundImageCache,
  useAppearance,
  type BackgroundFitMode,
  type SystemFontInfo,
  type TerminalCursorStyle,
} from '../../utils/appearance';
import {
  ANSI_COLOR_KEYS,
  BUILTIN_TERMINAL_SCHEMES,
  computeContrastRatio,
  exportColorSchemeAsWindowsTerminalJson,
  FOLLOW_THEME_SCHEME_ID,
  isLightBackgroundHex,
  normalizeHexColor,
  parseColorSchemeImport,
  UI_ACCENT_PRESETS,
  type TerminalColorPalette,
  type TerminalColorScheme,
} from '../../utils/terminalColorSchemes';
import { TerminalBackgroundLayer } from '../TerminalBackgroundLayer';
import { TerminalPromptBadge } from '../TerminalPromptBadge';

const ANSI_SHORT_LABELS: Record<string, string> = {
  black: '0 Blk',
  red: '1 Red',
  green: '2 Grn',
  yellow: '3 Yel',
  blue: '4 Blu',
  magenta: '5 Mag',
  cyan: '6 Cyn',
  white: '7 Wht',
  brightBlack: '8 B.Blk',
  brightRed: '9 B.Red',
  brightGreen: '10 B.Grn',
  brightYellow: '11 B.Yel',
  brightBlue: '12 B.Blu',
  brightMagenta: '13 B.Mag',
  brightCyan: '14 B.Cyn',
  brightWhite: '15 B.Wht',
};

const PREVIEW_GIT_STATUS = {
  repo_name: 'Atermio',
  branch: 'main',
  dirty: true,
  staged: 0,
  modified: 1,
  untracked: 0,
  ahead: 1,
  behind: 0,
};

function extractFileBasename(path: string): string {
  if (!path) return '';
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/**
 * Sticky real-time terminal preview reflecting active font stack, size, line height,
 * color scheme, cursor style/blink, prompt style, and terminal-only background image.
 */
export const TerminalLivePreview: React.FC = () => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const { appearance, terminalFontFamily } = useAppearance();
  const { promptStyle } = usePromptStyle();

  const isLightTerminal = isLightBackgroundHex(theme.terminal.background);
  const promptThemeId: ThemeId = isLightTerminal
    ? 'light'
    : theme.id === 'light'
      ? 'default'
      : theme.id;

  const activeSchemeLabel = useMemo(() => {
    if (appearance.terminalSchemeId === FOLLOW_THEME_SCHEME_ID) {
      return t('appearance_scheme_follow_theme');
    }
    const builtin = BUILTIN_TERMINAL_SCHEMES.find((s) => s.id === appearance.terminalSchemeId);
    if (builtin) {
      return lang === 'zh-CN' ? builtin.name : builtin.enName || builtin.name;
    }
    const custom = appearance.customSchemes.find((s) => s.id === appearance.terminalSchemeId);
    return custom ? custom.name : t('appearance_scheme_follow_theme');
  }, [appearance.terminalSchemeId, appearance.customSchemes, lang, t]);

  const activeFontLabel = appearance.terminalFontFamily || 'JetBrainsMonoNL';

  return (
    <div
      data-testid="appearance-live-preview"
      className="rounded-xl border border-slate-800/90 shadow-lg overflow-hidden"
    >
      {/* Compact Preview Header Bar */}
      <div
        className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] border-b"
        style={{
          backgroundColor: isLightTerminal ? '#eef1f5' : '#0b101d',
          borderColor: isLightTerminal ? '#d0d7de' : 'rgba(148,163,184,0.18)',
          color: isLightTerminal ? '#57606a' : '#94a3b8',
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="flex items-center gap-1 shrink-0" aria-hidden="true">
            <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: theme.terminal.red }} />
            <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: theme.terminal.yellow }} />
            <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: theme.terminal.green }} />
          </span>
          <span className="font-semibold truncate" style={{ color: isLightTerminal ? '#1f2328' : '#e2e8f0' }}>
            {t('appearance_preview_title')}
          </span>
        </div>
        <div className="flex items-center gap-2 text-[10px] font-mono truncate">
          <span className="truncate max-w-[140px]">{activeSchemeLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="truncate max-w-[120px]">{activeFontLabel}</span>
          <span aria-hidden="true">·</span>
          <span>
            {appearance.terminalFontSize}px / {appearance.terminalLineHeight.toFixed(2)}
          </span>
        </div>
      </div>

      {/* Live Terminal Viewport with Terminal-Only Background Image Layer */}
      <div
        className="relative px-3.5 py-2.5 overflow-hidden select-text"
        style={{
          fontFamily: terminalFontFamily,
          fontSize: `${appearance.terminalFontSize}px`,
          lineHeight: appearance.terminalLineHeight,
          color: theme.terminal.foreground,
        }}
      >
        <TerminalBackgroundLayer />
        <div className="relative z-10 space-y-1">
          <div className="flex items-center flex-wrap gap-1.5">
            <TerminalPromptBadge
              promptText="[ops@prod-01 ~/app]$"
              styleMode={promptStyle}
              themeId={promptThemeId}
              gitStatus={PREVIEW_GIT_STATUS}
              isRemote
            />
            <span style={{ color: theme.terminal.foreground, fontWeight: 500 }}>
              ls -la && systemctl status nginx
            </span>
          </div>

          <div className="flex items-center flex-wrap gap-x-3 gap-y-0.5">
            <span style={{ color: theme.terminal.green, fontWeight: 600 }}>● active (running)</span>
            <span style={{ color: theme.terminal.cyan }}>10.0.2.200:443</span>
            <span style={{ color: theme.terminal.blue }}>drwxr-xr-x deploy/</span>
            <span style={{ color: theme.terminal.yellow }}>WARN 78%</span>
            <span style={{ color: theme.terminal.red }}>ERR 0</span>
            <span style={{ color: theme.terminal.magenta }}>v0.1.8</span>
          </div>

          <div className="flex items-center flex-wrap gap-2">
            <span style={{ color: theme.terminal.brightBlack }}>2026-12-30 09:42</span>
            <span style={{ color: theme.terminal.foreground }}>
              {t('appearance_preview_sample_cjk')}
            </span>
            <span
              className="px-1 rounded-xs"
              style={{
                backgroundColor: theme.terminal.selectionBackground,
                color: theme.terminal.selectionForeground || theme.terminal.foreground,
              }}
            >
              {t('appearance_preview_selection')}
            </span>
            <span className="inline-flex items-center relative h-[1.2em] min-w-[0.65em] align-middle">
              <span
                className={appearance.cursorBlink ? 'terminal-cursor-blink' : ''}
                style={{
                  display: 'inline-block',
                  backgroundColor: theme.terminal.cursor,
                  width:
                    appearance.cursorStyle === 'bar'
                      ? '2px'
                      : `${Math.max(7, Math.round(appearance.terminalFontSize * 0.6))}px`,
                  height:
                    appearance.cursorStyle === 'underline'
                      ? '2px'
                      : `${Math.max(12, Math.round(appearance.terminalFontSize * 1.15))}px`,
                  alignSelf: appearance.cursorStyle === 'underline' ? 'flex-end' : 'center',
                  opacity: appearance.cursorStyle === 'block' ? 0.85 : 1,
                }}
              />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};

export const TerminalAppearanceEditor: React.FC<{ children?: React.ReactNode }> = ({
  children,
}) => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const { appearance, updateAppearance, resetAppearance } = useAppearance();

  const [systemFonts, setSystemFonts] = useState<SystemFontInfo[]>([]);
  const [fontsLoading, setFontsLoading] = useState<boolean>(true);
  const [fontSearch, setFontSearch] = useState<string>('');
  const [monoOnly, setMonoOnly] = useState<boolean>(true);

  const [editorOpen, setEditorOpen] = useState<boolean>(false);
  const [importOpen, setImportOpen] = useState<boolean>(false);
  const [importText, setImportText] = useState<string>('');
  const [importFeedback, setImportFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);
  const [exportedToast, setExportedToast] = useState<boolean>(false);
  const [bgError, setBgError] = useState<string | null>(null);
  const [pickingBg, setPickingBg] = useState<boolean>(false);
  const [resetToast, setResetToast] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    fetchSystemFonts()
      .then((fonts) => {
        if (!cancelled) {
          setSystemFonts(fonts);
          setFontsLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFontsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const applyPatch = (patch: Parameters<typeof updateAppearance>[0]) => {
    updateAppearance(patch);
    schedulePreferencesMirrorSync();
  };

  const filteredTerminalFonts = useMemo(() => {
    const q = fontSearch.trim().toLowerCase();
    return systemFonts.filter((f) => {
      if (monoOnly && !f.is_monospace) return false;
      if (q && !f.family.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [systemFonts, monoOnly, fontSearch]);

  const allSystemFontNames = useMemo(() => systemFonts.map((f) => f.family), [systemFonts]);

  const baseTheme = getBaseTheme(theme.id);
  const activeCustomScheme = useMemo(
    () => appearance.customSchemes.find((s) => s.id === appearance.terminalSchemeId) || null,
    [appearance.customSchemes, appearance.terminalSchemeId]
  );

  const activeContrastRatio = useMemo(
    () => computeContrastRatio(theme.terminal.foreground, theme.terminal.background),
    [theme.terminal.foreground, theme.terminal.background]
  );

  const handleDuplicateOrCustomizeScheme = () => {
    if (activeCustomScheme) {
      setEditorOpen((prev) => !prev);
      return;
    }
    const sourceScheme =
      BUILTIN_TERMINAL_SCHEMES.find((s) => s.id === appearance.terminalSchemeId) || null;
    const baseName = sourceScheme
      ? lang === 'zh-CN'
        ? sourceScheme.name
        : sourceScheme.enName || sourceScheme.name
      : lang === 'zh-CN'
        ? baseTheme.name
        : baseTheme.enName;
    const newId = `custom-${Date.now()}`;
    const cloned: TerminalColorScheme = {
      id: newId,
      name: `${baseName} (${t('appearance_scheme_custom_badge')})`.slice(0, 48),
      isLight: isLightBackgroundHex(theme.terminal.background),
      builtin: false,
      colors: { ...theme.terminal },
    };
    applyPatch({
      customSchemes: [...appearance.customSchemes, cloned],
      terminalSchemeId: newId,
    });
    setEditorOpen(true);
  };

  const handleUpdateCustomScheme = (
    schemeId: string,
    updater: (prev: TerminalColorScheme) => TerminalColorScheme
  ) => {
    const nextList = appearance.customSchemes.map((s) => (s.id === schemeId ? updater(s) : s));
    applyPatch({ customSchemes: nextList });
  };

  const handleUpdateCustomPaletteColor = (
    schemeId: string,
    key: keyof TerminalColorPalette,
    rawHex: string
  ) => {
    const normalized = normalizeHexColor(rawHex, '');
    if (!normalized) return;
    handleUpdateCustomScheme(schemeId, (prev) => {
      const nextColors: TerminalColorPalette = {
        ...prev.colors,
        [key]: normalized,
      };
      if (key === 'background') {
        nextColors.cursorAccent = normalized;
      }
      return {
        ...prev,
        isLight: isLightBackgroundHex(nextColors.background),
        colors: nextColors,
      };
    });
  };

  const handleDeleteCustomScheme = (schemeId: string) => {
    const nextList = appearance.customSchemes.filter((s) => s.id !== schemeId);
    const nextActiveId =
      appearance.terminalSchemeId === schemeId ? FOLLOW_THEME_SCHEME_ID : appearance.terminalSchemeId;
    applyPatch({
      customSchemes: nextList,
      terminalSchemeId: nextActiveId,
    });
    if (appearance.terminalSchemeId === schemeId) {
      setEditorOpen(false);
    }
  };

  const handleImportSchemes = () => {
    const { schemes, error } = parseColorSchemeImport(importText, theme.terminal);
    if (error || schemes.length === 0) {
      setImportFeedback({ type: 'err', msg: t('appearance_scheme_import_error') });
      return;
    }
    const merged = [...appearance.customSchemes, ...schemes].slice(-40);
    applyPatch({
      customSchemes: merged,
      terminalSchemeId: schemes[0].id,
    });
    setImportText('');
    setImportFeedback({
      type: 'ok',
      msg: t('appearance_scheme_import_success').replace('{count}', String(schemes.length)),
    });
    setEditorOpen(true);
    setTimeout(() => setImportFeedback(null), 3500);
  };

  const handleExportActiveScheme = async () => {
    const currentScheme: TerminalColorScheme = activeCustomScheme ||
      BUILTIN_TERMINAL_SCHEMES.find((s) => s.id === appearance.terminalSchemeId) || {
        id: FOLLOW_THEME_SCHEME_ID,
        name: `Atermio ${baseTheme.enName}`,
        colors: theme.terminal,
      };
    const json = exportColorSchemeAsWindowsTerminalJson(currentScheme);
    try {
      await navigator.clipboard.writeText(json);
      setExportedToast(true);
      setTimeout(() => setExportedToast(false), 2200);
    } catch {
      // Clipboard API unavailable in restricted test/browser contexts
    }
  };

  const handlePickBackgroundImage = async () => {
    setBgError(null);
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
      setBgError(t('appearance_bg_pick_error'));
      return;
    }
    setPickingBg(true);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const res = await invoke<{ path: string; data_url: string } | null>(
        'pick_terminal_background_image'
      );
      if (res && res.path && res.data_url) {
        primeTerminalBackgroundImageCache(res.path, res.data_url);
        applyPatch({ terminalBgImagePath: res.path });
      }
    } catch {
      setBgError(t('appearance_bg_pick_error'));
    } finally {
      setPickingBg(false);
    }
  };

  const handleClearBackgroundImage = () => {
    setBgError(null);
    clearTerminalBackgroundImageCache();
    applyPatch({ terminalBgImagePath: '' });
  };

  const handleResetAll = () => {
    clearTerminalBackgroundImageCache();
    resetAppearance();
    schedulePreferencesMirrorSync();
    setEditorOpen(false);
    setResetToast(true);
    setTimeout(() => setResetToast(false), 2600);
  };

  const cursorOptions: Array<{ id: TerminalCursorStyle; labelKey: I18nKey }> = [
    { id: 'bar', labelKey: 'appearance_cursor_bar' },
    { id: 'block', labelKey: 'appearance_cursor_block' },
    { id: 'underline', labelKey: 'appearance_cursor_underline' },
  ];

  const fitOptions: Array<{ id: BackgroundFitMode; labelKey: I18nKey }> = [
    { id: 'cover', labelKey: 'appearance_bg_fit_cover' },
    { id: 'contain', labelKey: 'appearance_bg_fit_contain' },
    { id: 'center', labelKey: 'appearance_bg_fit_center' },
  ];

  const baseColorFields: Array<{ key: keyof TerminalColorPalette; labelKey: I18nKey }> = [
    { key: 'background', labelKey: 'appearance_scheme_color_bg' },
    { key: 'foreground', labelKey: 'appearance_scheme_color_fg' },
    { key: 'cursor', labelKey: 'appearance_scheme_color_cursor' },
    { key: 'selectionBackground', labelKey: 'appearance_scheme_color_sel_bg' },
    { key: 'selectionForeground', labelKey: 'appearance_scheme_color_sel_fg' },
  ];

  const isCustomAccent =
    Boolean(appearance.accentColor) &&
    !UI_ACCENT_PRESETS.some((p) => p.color && p.color.toLowerCase() === appearance.accentColor.toLowerCase());

  return (
    <div className="space-y-4">
      {/* 1. UI Accent Color & Whole-Window Opacity */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-4">
        {/* Accent Color Swatches */}
        <div className="space-y-2.5">
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-indigo-400" />
              <span>{t('appearance_accent_title')}</span>
            </div>
            <p className="text-[11px] text-slate-400">{t('appearance_accent_desc')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {UI_ACCENT_PRESETS.map((preset) => {
              const isSelected =
                preset.color === ''
                  ? appearance.accentColor === ''
                  : appearance.accentColor.toLowerCase() === preset.color.toLowerCase();
              const dotColor = preset.color || baseTheme.ui.accentColor;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-accent-preset={preset.id}
                  onClick={() => applyPatch({ accentColor: preset.color })}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition-all cursor-pointer ${
                    isSelected
                      ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-slate-200'
                  }`}
                >
                  <span
                    className="w-3 h-3 rounded-full border border-white/25 shrink-0"
                    style={{ backgroundColor: dotColor }}
                  />
                  <span>{t(preset.labelKey as I18nKey)}</span>
                </button>
              );
            })}

            {/* Custom Accent Hex Picker */}
            <label
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition-all cursor-pointer ${
                isCustomAccent
                  ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-slate-200'
              }`}
            >
              <input
                type="color"
                aria-label={t('appearance_accent_custom')}
                value={appearance.accentColor || baseTheme.ui.accentColor}
                onChange={(e) => applyPatch({ accentColor: e.target.value })}
                className="w-4 h-4 rounded cursor-pointer border-0 bg-transparent p-0"
              />
              <span>{t('appearance_accent_custom')}</span>
            </label>
          </div>
        </div>

        {/* Whole-Window Opacity Slider */}
        <div className="pt-3 border-t border-slate-800/80 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                <Layers className="w-4 h-4 text-indigo-400" />
                <span>{t('appearance_window_opacity_title')}</span>
              </div>
              <p className="text-[11px] text-slate-400">{t('appearance_window_opacity_desc')}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="font-mono text-xs font-semibold text-indigo-300 w-10 text-right">
                {Math.round(appearance.windowOpacity * 100)}%
              </span>
              {appearance.windowOpacity < 1 && (
                <button
                  type="button"
                  onClick={() => applyPatch({ windowOpacity: 1.0 })}
                  className="px-2 py-0.5 rounded-md border border-slate-700 bg-slate-900 text-[10px] text-slate-300 hover:text-white cursor-pointer"
                >
                  {t('appearance_reset_value')}
                </button>
              )}
            </div>
          </div>

          <input
            type="range"
            aria-label={t('appearance_window_opacity_title')}
            min={70}
            max={100}
            step={1}
            value={Math.round(appearance.windowOpacity * 100)}
            onChange={(e) => applyPatch({ windowOpacity: Number(e.target.value) / 100 })}
            className="w-full accent-indigo-500 cursor-pointer"
          />
        </div>
      </div>

      {/* 2. Fonts, Typography & Cursor */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-4">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
              <Type className="w-4 h-4 text-indigo-400" />
              <span>{t('appearance_fonts_title')}</span>
            </div>
            <p className="text-[11px] text-slate-400">{t('appearance_fonts_desc')}</p>
          </div>
          <span className="text-[10px] text-slate-400 px-2 py-0.5 rounded-full border border-slate-800 bg-slate-900">
            {fontsLoading
              ? t('appearance_fonts_loading')
              : t('appearance_fonts_count').replace('{count}', String(systemFonts.length))}
          </span>
        </div>

        {/* Search + Monospace Filter */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={fontSearch}
              onChange={(e) => setFontSearch(e.target.value)}
              placeholder={t('appearance_fonts_search_placeholder')}
              className="w-full rounded-lg border border-slate-700 bg-slate-900 pl-8 pr-7 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
            {fontSearch && (
              <button
                type="button"
                onClick={() => setFontSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200 cursor-pointer"
                aria-label={t('close')}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <label className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-slate-800 bg-slate-900 text-[11px] text-slate-300 cursor-pointer select-none shrink-0">
            <input
              type="checkbox"
              checked={monoOnly}
              onChange={(e) => setMonoOnly(e.target.checked)}
              className="h-3.5 w-3.5 rounded accent-indigo-500 cursor-pointer"
            />
            <span>{t('appearance_fonts_mono_only')}</span>
          </label>
        </div>

        {/* Font Dropdowns */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Terminal Primary Font */}
          <div className="space-y-1 sm:col-span-2">
            <label className="text-[11px] font-medium text-slate-300 block">
              {t('appearance_fonts_terminal_label')}
            </label>
            <select
              aria-label={t('appearance_fonts_terminal_label')}
              value={appearance.terminalFontFamily}
              onChange={(e) => applyPatch({ terminalFontFamily: e.target.value })}
              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
            >
              <option value="">{t('appearance_fonts_terminal_default')}</option>
              {appearance.terminalFontFamily &&
                !filteredTerminalFonts.some((f) => f.family === appearance.terminalFontFamily) && (
                  <option value={appearance.terminalFontFamily}>{appearance.terminalFontFamily}</option>
                )}
              {filteredTerminalFonts.map((f) => (
                <option key={f.family} value={f.family}>
                  {f.family}
                </option>
              ))}
            </select>
            <p className="text-[10px] text-slate-500">{t('appearance_fonts_nerd_note')}</p>
          </div>

          {/* Terminal CJK Fallback Font */}
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-slate-300 block">
              {t('appearance_fonts_cjk_label')}
            </label>
            <select
              aria-label={t('appearance_fonts_cjk_label')}
              value={appearance.terminalCjkFontFamily}
              onChange={(e) => applyPatch({ terminalCjkFontFamily: e.target.value })}
              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
            >
              <option value="">{t('appearance_fonts_cjk_system')}</option>
              <option value={BUNDLED_CJK_FONT_TOKEN}>{t('appearance_fonts_cjk_bundled')}</option>
              {appearance.terminalCjkFontFamily &&
                appearance.terminalCjkFontFamily !== BUNDLED_CJK_FONT_TOKEN &&
                !allSystemFontNames.includes(appearance.terminalCjkFontFamily) && (
                  <option value={appearance.terminalCjkFontFamily}>
                    {appearance.terminalCjkFontFamily}
                  </option>
                )}
              {allSystemFontNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>

          {/* UI Interface Font */}
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-slate-300 block">
              {t('appearance_fonts_ui_label')}
            </label>
            <select
              aria-label={t('appearance_fonts_ui_label')}
              value={appearance.uiFontFamily}
              onChange={(e) => applyPatch({ uiFontFamily: e.target.value })}
              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
            >
              <option value="">{t('appearance_fonts_ui_default')}</option>
              {appearance.uiFontFamily && !allSystemFontNames.includes(appearance.uiFontFamily) && (
                <option value={appearance.uiFontFamily}>{appearance.uiFontFamily}</option>
              )}
              {allSystemFontNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Font Size & Line Height Sliders */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-slate-800/80">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-slate-300">{t('appearance_font_size_label')}</span>
              <span className="font-mono font-semibold text-indigo-300">
                {appearance.terminalFontSize}px
              </span>
            </div>
            <input
              type="range"
              aria-label={t('appearance_font_size_label')}
              min={10}
              max={24}
              step={1}
              value={appearance.terminalFontSize}
              onChange={(e) => applyPatch({ terminalFontSize: Number(e.target.value) })}
              className="w-full accent-indigo-500 cursor-pointer"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-slate-300">{t('appearance_line_height_label')}</span>
              <span className="font-mono font-semibold text-indigo-300">
                {appearance.terminalLineHeight.toFixed(2)}
              </span>
            </div>
            <input
              type="range"
              aria-label={t('appearance_line_height_label')}
              min={1.0}
              max={2.0}
              step={0.05}
              value={appearance.terminalLineHeight}
              onChange={(e) => applyPatch({ terminalLineHeight: Number(e.target.value) })}
              className="w-full accent-indigo-500 cursor-pointer"
            />
          </div>
        </div>

        {/* Cursor Style & Blink */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800/80">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] font-medium text-slate-300">
              {t('appearance_cursor_style_label')}
            </span>
            <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 gap-0.5">
              {cursorOptions.map((opt) => {
                const isSelected = appearance.cursorStyle === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    data-cursor-style-option={opt.id}
                    onClick={() => applyPatch({ cursorStyle: opt.id })}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer flex items-center gap-1.5 ${
                      isSelected
                        ? 'bg-indigo-600 text-white shadow-xs'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="inline-block bg-current"
                      style={{
                        width: opt.id === 'bar' ? '2px' : '7px',
                        height: opt.id === 'underline' ? '2px' : '11px',
                        alignSelf: opt.id === 'underline' ? 'flex-end' : 'center',
                      }}
                    />
                    <span>{t(opt.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <label className="inline-flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={appearance.cursorBlink}
              onChange={(e) => applyPatch({ cursorBlink: e.target.checked })}
              className="h-3.5 w-3.5 rounded accent-indigo-500 cursor-pointer"
            />
            <span>{t('appearance_cursor_blink_label')}</span>
          </label>
        </div>
      </div>

      {/* 3. Decoupled Terminal Color Schemes & Custom Editor */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3.5">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
              <Palette className="w-4 h-4 text-indigo-400" />
              <span>{t('appearance_schemes_title')}</span>
            </div>
            <p className="text-[11px] text-slate-400">{t('appearance_schemes_desc')}</p>
          </div>
        </div>

        {/* Action Toolbar: Customize / Import JSON / Export JSON */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleDuplicateOrCustomizeScheme}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/50 text-indigo-200 text-[11px] font-medium transition-colors cursor-pointer"
          >
            {activeCustomScheme ? <Sliders className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
            <span>{t('appearance_scheme_customize_btn')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setImportOpen((prev) => !prev);
              setImportFeedback(null);
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[11px] font-medium transition-colors cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{t('appearance_scheme_import_btn')}</span>
          </button>

          <button
            type="button"
            onClick={handleExportActiveScheme}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[11px] font-medium transition-colors cursor-pointer"
          >
            {exportedToast ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Upload className="w-3.5 h-3.5" />
            )}
            <span>
              {exportedToast ? t('appearance_scheme_exported_msg') : t('appearance_scheme_export_btn')}
            </span>
          </button>
        </div>

        {/* Collapsible Windows Terminal JSON Import Drawer */}
        {importOpen && (
          <div className="p-3 rounded-lg border border-slate-700/80 bg-slate-900/90 space-y-2">
            <textarea
              rows={4}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder={t('appearance_scheme_import_placeholder')}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-[11px] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 resize-y"
            />
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-[11px]">
                {importFeedback && (
                  <span
                    className={
                      importFeedback.type === 'ok' ? 'text-emerald-400' : 'text-rose-400'
                    }
                  >
                    {importFeedback.msg}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  className="px-2.5 py-1 rounded-md border border-slate-700 text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  disabled={!importText.trim()}
                  onClick={handleImportSchemes}
                  className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-[11px] font-semibold cursor-pointer"
                >
                  <Download className="w-3 h-3" />
                  <span>{t('appearance_scheme_import_apply')}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Scheme Cards Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
          {/* Default: Follow UI Theme */}
          <button
            type="button"
            data-terminal-scheme-option={FOLLOW_THEME_SCHEME_ID}
            onClick={() => {
              applyPatch({ terminalSchemeId: FOLLOW_THEME_SCHEME_ID });
              setEditorOpen(false);
            }}
            className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-2 ${
              appearance.terminalSchemeId === FOLLOW_THEME_SCHEME_ID
                ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-slate-200'
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-bold text-slate-200 truncate">
                {t('appearance_scheme_follow_theme')}
              </span>
              {appearance.terminalSchemeId === FOLLOW_THEME_SCHEME_ID && (
                <Check className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
              )}
            </div>
            <div
              aria-hidden="true"
              className="rounded-md border border-slate-500/30 px-2 py-1.5 font-mono text-[10px] space-y-1"
              style={{
                backgroundColor: baseTheme.terminal.background,
                color: baseTheme.terminal.foreground,
              }}
            >
              <div className="truncate">
                <span style={{ color: baseTheme.terminal.green }}>$</span>{' '}
                <span>{t('appearance_scheme_follow_theme_desc')}</span>
              </div>
              <div className="flex items-center gap-1">
                {[
                  baseTheme.terminal.red,
                  baseTheme.terminal.green,
                  baseTheme.terminal.yellow,
                  baseTheme.terminal.blue,
                  baseTheme.terminal.magenta,
                  baseTheme.terminal.cyan,
                ].map((c, idx) => (
                  <span
                    key={idx}
                    className="w-2.5 h-2.5 rounded-full border border-white/15"
                    style={{ backgroundColor: c }}
                  />
                ))}
              </div>
            </div>
          </button>

          {/* User Custom Schemes */}
          {appearance.customSchemes.map((scheme) => {
            const isSelected = appearance.terminalSchemeId === scheme.id;
            return (
              <div
                key={scheme.id}
                role="button"
                tabIndex={0}
                data-terminal-scheme-option={scheme.id}
                onClick={() => applyPatch({ terminalSchemeId: scheme.id })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    applyPatch({ terminalSchemeId: scheme.id });
                  }
                }}
                className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-2 ${
                  isSelected
                    ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-slate-200'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[11px] font-bold text-slate-200 truncate">
                      {scheme.name}
                    </span>
                    <span className="px-1 py-0 rounded text-[9px] bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 shrink-0">
                      {t('appearance_scheme_custom_badge')}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {isSelected && <Check className="w-3.5 h-3.5 text-indigo-400" />}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteCustomScheme(scheme.id);
                      }}
                      title={t('appearance_scheme_delete_btn')}
                      className="p-0.5 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                <div
                  aria-hidden="true"
                  className="rounded-md border border-slate-500/30 px-2 py-1.5 font-mono text-[10px] space-y-1"
                  style={{
                    backgroundColor: scheme.colors.background,
                    color: scheme.colors.foreground,
                  }}
                >
                  <div className="truncate">
                    <span style={{ color: scheme.colors.green }}>ops</span>
                    <span style={{ color: scheme.colors.blue }}> ~/</span>
                    <span>$ ls</span>
                  </div>
                  <div className="flex items-center gap-1">
                    {[
                      scheme.colors.red,
                      scheme.colors.green,
                      scheme.colors.yellow,
                      scheme.colors.blue,
                      scheme.colors.magenta,
                      scheme.colors.cyan,
                    ].map((c, idx) => (
                      <span
                        key={idx}
                        className="w-2.5 h-2.5 rounded-full border border-white/15"
                        style={{ backgroundColor: c }}
                      />
                    ))}
                  </div>
                </div>
              </div>
            );
          })}

          {/* Built-in Curated Schemes */}
          {BUILTIN_TERMINAL_SCHEMES.map((scheme) => {
            const isSelected = appearance.terminalSchemeId === scheme.id;
            const title = lang === 'zh-CN' ? scheme.name : scheme.enName || scheme.name;
            return (
              <button
                key={scheme.id}
                type="button"
                data-terminal-scheme-option={scheme.id}
                onClick={() => {
                  applyPatch({ terminalSchemeId: scheme.id });
                  setEditorOpen(false);
                }}
                className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-2 ${
                  isSelected
                    ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-slate-200'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-bold text-slate-200 truncate">{title}</span>
                  {isSelected && <Check className="w-3.5 h-3.5 text-indigo-400 shrink-0" />}
                </div>
                <div
                  aria-hidden="true"
                  className="rounded-md border border-slate-500/30 px-2 py-1.5 font-mono text-[10px] space-y-1"
                  style={{
                    backgroundColor: scheme.colors.background,
                    color: scheme.colors.foreground,
                  }}
                >
                  <div className="truncate">
                    <span style={{ color: scheme.colors.green }}>ops</span>
                    <span style={{ color: scheme.colors.blue }}> ~/</span>
                    <span>$ ls</span>
                  </div>
                  <div className="flex items-center gap-1">
                    {[
                      scheme.colors.red,
                      scheme.colors.green,
                      scheme.colors.yellow,
                      scheme.colors.blue,
                      scheme.colors.magenta,
                      scheme.colors.cyan,
                    ].map((c, idx) => (
                      <span
                        key={idx}
                        className="w-2.5 h-2.5 rounded-full border border-white/15"
                        style={{ backgroundColor: c }}
                      />
                    ))}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {/* Visual Custom Palette Editor */}
        {editorOpen && activeCustomScheme && (
          <div
            data-testid="custom-scheme-editor"
            className="mt-2 p-3.5 rounded-xl border border-indigo-500/40 bg-slate-900/90 space-y-3.5"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                <Sliders className="w-3.5 h-3.5 text-indigo-400" />
                <span>{t('appearance_scheme_editor_title')}</span>
              </div>

              {/* Live WCAG Contrast Ratio Badge */}
              <div
                data-testid="scheme-contrast-badge"
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium border ${
                  activeContrastRatio >= 4.5
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                    : 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                }`}
              >
                {activeContrastRatio < 4.5 && <AlertTriangle className="w-3 h-3 shrink-0" />}
                <span>
                  {t('appearance_scheme_contrast_label')}: {activeContrastRatio.toFixed(2)}:1 ·{' '}
                  {activeContrastRatio >= 4.5
                    ? t('appearance_scheme_contrast_ok')
                    : t('appearance_scheme_contrast_low')}
                </span>
              </div>
            </div>

            {/* Scheme Name + Delete */}
            <div className="flex items-center gap-2">
              <label className="text-[11px] text-slate-400 shrink-0">
                {t('appearance_scheme_name_label')}
              </label>
              <input
                type="text"
                aria-label={t('appearance_scheme_name_label')}
                value={activeCustomScheme.name}
                onChange={(e) => {
                  const val = e.target.value.slice(0, 48);
                  handleUpdateCustomScheme(activeCustomScheme.id, (prev) => ({
                    ...prev,
                    name: val || prev.name,
                  }));
                }}
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              />
              <button
                type="button"
                onClick={() => handleDeleteCustomScheme(activeCustomScheme.id)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 text-[11px] cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                <span>{t('appearance_scheme_delete_btn')}</span>
              </button>
            </div>

            {/* Base 5 Colors */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-400">
                {t('appearance_scheme_base_colors')}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {baseColorFields.map(({ key, labelKey }) => {
                  const colorVal =
                    activeCustomScheme.colors[key] || activeCustomScheme.colors.foreground;
                  return (
                    <label
                      key={key}
                      className="flex flex-col gap-1 p-2 rounded-lg border border-slate-800 bg-slate-950/70 cursor-pointer"
                    >
                      <span className="text-[10px] text-slate-400 truncate">{t(labelKey)}</span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="color"
                          aria-label={t(labelKey)}
                          value={colorVal}
                          onChange={(e) =>
                            handleUpdateCustomPaletteColor(
                              activeCustomScheme.id,
                              key,
                              e.target.value
                            )
                          }
                          className="w-5 h-5 rounded cursor-pointer border-0 bg-transparent p-0 shrink-0"
                        />
                        <span className="font-mono text-[10px] text-slate-300 uppercase">
                          {colorVal}
                        </span>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* ANSI Standard 8 Colors (0-7) */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-400">
                {t('appearance_scheme_ansi_standard')}
              </div>
              <div className="grid grid-cols-4 sm:grid-cols-8 gap-1.5">
                {ANSI_COLOR_KEYS.slice(0, 8).map((key) => {
                  const colorVal = activeCustomScheme.colors[key] || '#ffffff';
                  return (
                    <label
                      key={key}
                      title={`${ANSI_SHORT_LABELS[key]} (${colorVal})`}
                      className="flex flex-col items-center gap-1 p-1.5 rounded-lg border border-slate-800 bg-slate-950/70 cursor-pointer"
                    >
                      <input
                        type="color"
                        aria-label={ANSI_SHORT_LABELS[key]}
                        value={colorVal}
                        onChange={(e) =>
                          handleUpdateCustomPaletteColor(activeCustomScheme.id, key, e.target.value)
                        }
                        className="w-6 h-5 rounded cursor-pointer border-0 bg-transparent p-0"
                      />
                      <span className="font-mono text-[9px] text-slate-400 truncate max-w-full">
                        {ANSI_SHORT_LABELS[key]}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* ANSI Bright 8 Colors (8-15) */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-400">
                {t('appearance_scheme_ansi_bright')}
              </div>
              <div className="grid grid-cols-4 sm:grid-cols-8 gap-1.5">
                {ANSI_COLOR_KEYS.slice(8, 16).map((key) => {
                  const colorVal = activeCustomScheme.colors[key] || '#ffffff';
                  return (
                    <label
                      key={key}
                      title={`${ANSI_SHORT_LABELS[key]} (${colorVal})`}
                      className="flex flex-col items-center gap-1 p-1.5 rounded-lg border border-slate-800 bg-slate-950/70 cursor-pointer"
                    >
                      <input
                        type="color"
                        aria-label={ANSI_SHORT_LABELS[key]}
                        value={colorVal}
                        onChange={(e) =>
                          handleUpdateCustomPaletteColor(activeCustomScheme.id, key, e.target.value)
                        }
                        className="w-6 h-5 rounded cursor-pointer border-0 bg-transparent p-0"
                      />
                      <span className="font-mono text-[9px] text-slate-400 truncate max-w-full">
                        {ANSI_SHORT_LABELS[key]}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 4. Terminal-Only Background Image */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3.5">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
            <ImageIcon className="w-4 h-4 text-indigo-400" />
            <span>{t('appearance_bg_title')}</span>
          </div>
          <p className="text-[11px] text-slate-400">{t('appearance_bg_desc')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={pickingBg}
            onClick={handlePickBackgroundImage}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-medium transition-colors cursor-pointer"
          >
            <ImageIcon className="w-3.5 h-3.5" />
            <span>{t('appearance_bg_pick_btn')}</span>
          </button>

          {appearance.terminalBgImagePath && (
            <>
              <button
                type="button"
                onClick={handleClearBackgroundImage}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                <span>{t('appearance_bg_clear_btn')}</span>
              </button>
              <span
                className="px-2 py-1 rounded-md border border-slate-800 bg-slate-900 font-mono text-[11px] text-slate-300 truncate max-w-[240px]"
                title={appearance.terminalBgImagePath}
              >
                {extractFileBasename(appearance.terminalBgImagePath)}
              </span>
            </>
          )}
        </div>

        {!appearance.terminalBgImagePath && (
          <p className="text-[11px] text-slate-500">{t('appearance_bg_empty_hint')}</p>
        )}

        {bgError && <p className="text-[11px] text-rose-400">{bgError}</p>}

        {/* Background Image Opacity, Blur & Fit Controls */}
        <div
          className={`space-y-3 pt-2 border-t border-slate-800/80 transition-opacity ${
            appearance.terminalBgImagePath ? '' : 'opacity-50'
          }`}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium text-slate-300">
                  {t('appearance_bg_opacity_label')}
                </span>
                <span className="font-mono font-semibold text-indigo-300">
                  {Math.round(appearance.terminalBgOpacity * 100)}%
                </span>
              </div>
              <input
                type="range"
                aria-label={t('appearance_bg_opacity_label')}
                min={5}
                max={100}
                step={1}
                value={Math.round(appearance.terminalBgOpacity * 100)}
                onChange={(e) => applyPatch({ terminalBgOpacity: Number(e.target.value) / 100 })}
                className="w-full accent-indigo-500 cursor-pointer"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium text-slate-300">{t('appearance_bg_blur_label')}</span>
                <span className="font-mono font-semibold text-indigo-300">
                  {appearance.terminalBgBlur}px
                </span>
              </div>
              <input
                type="range"
                aria-label={t('appearance_bg_blur_label')}
                min={0}
                max={20}
                step={1}
                value={appearance.terminalBgBlur}
                onChange={(e) => applyPatch({ terminalBgBlur: Number(e.target.value) })}
                className="w-full accent-indigo-500 cursor-pointer"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] font-medium text-slate-300">
              {t('appearance_bg_fit_label')}
            </span>
            <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 gap-0.5">
              {fitOptions.map((opt) => {
                const isSelected = appearance.terminalBgFit === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => applyPatch({ terminalBgFit: opt.id })}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-indigo-600 text-white shadow-xs'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {children}

      {/* 5. Reset All Custom Appearance */}
      <div className="flex items-center justify-between gap-2 flex-wrap px-1">
        <div className="text-[11px] text-emerald-400">
          {resetToast ? t('appearance_reset_all_done') : ''}
        </div>
        <button
          type="button"
          onClick={handleResetAll}
          disabled={
            JSON.stringify(appearance) === JSON.stringify(DEFAULT_APPEARANCE_SETTINGS)
          }
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-slate-300 text-xs transition-colors cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>{t('appearance_reset_all_btn')}</span>
        </button>
      </div>
    </div>
  );
};
