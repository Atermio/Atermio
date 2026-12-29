import React, { useEffect, useState } from 'react';
import { ArrowUpCircle, Check, Languages, Monitor, Palette, Terminal } from 'lucide-react';
import { useI18n } from '../../utils/i18n';
import { useTheme, type ThemeId } from '../../utils/theme';
import { isLightBackgroundHex } from '../../utils/terminalColorSchemes';
import { usePromptStyle, type PromptStyle } from '../../utils/promptStyle';
import { schedulePreferencesMirrorSync } from '../../utils/preferencesSync';
import { TerminalPromptBadge } from '../TerminalPromptBadge';
import {
  TerminalAppearanceEditor,
  TerminalLivePreview,
} from './TerminalAppearanceEditor';
import {
  UPDATE_PREFS_UPDATED_EVENT,
  getLastUpdateCheckedAt,
  getUpdateAutoCheck,
  getUpdateCheckIntervalHours,
  setUpdateAutoCheck,
  setUpdateCheckIntervalHours,
} from '../../utils/updater';

export const SettingsAppearanceTab: React.FC = () => {
  const { t, lang, langPreference, setLanguage } = useI18n();
  const { theme, themePreference, setTheme, allThemes } = useTheme();
  const { promptStyle, setPromptStyle } = usePromptStyle();
  const lightPreview = allThemes.find((item) => item.id === 'light') || allThemes[0];
  const darkPreview = allThemes.find((item) => item.id === 'default') || allThemes[0];
  const promptPreviewGit = {
    repo_name: 'Atermio',
    branch: 'master',
    dirty: true,
    staged: 0,
    modified: 1,
    untracked: 0,
    ahead: 1,
    behind: 0,
  };
  const promptStyleOptions: Array<{
    id: PromptStyle;
    nameKey: 'prompt_style_ribbon_name' | 'prompt_style_pills_name' | 'prompt_style_classic_name';
    descKey: 'prompt_style_ribbon_desc' | 'prompt_style_pills_desc' | 'prompt_style_classic_desc';
  }> = [
    { id: 'ribbon', nameKey: 'prompt_style_ribbon_name', descKey: 'prompt_style_ribbon_desc' },
    { id: 'pills', nameKey: 'prompt_style_pills_name', descKey: 'prompt_style_pills_desc' },
    { id: 'classic', nameKey: 'prompt_style_classic_name', descKey: 'prompt_style_classic_desc' },
  ];

  const promptThemeId: ThemeId = isLightBackgroundHex(theme.terminal.background)
    ? 'light'
    : theme.id === 'light'
      ? 'default'
      : theme.id;

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden animate-in fade-in-50 duration-150">
      {/* Pinned Top Live Terminal Preview (non-scrolling header: zero top gap or bleed-through) */}
      <div className="shrink-0 px-6 pt-3.5 pb-3 border-b border-slate-800/80 bg-[#090d16]/75">
        <TerminalLivePreview />
      </div>

      {/* Scrollable Appearance Settings Body */}
      <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 space-y-4 custom-scrollbar">
      {/* UI Language Switcher */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
            <Languages className="w-4 h-4 text-indigo-400" />
            <span>{t('lang_switch')}</span>
          </div>
          <p className="text-[11px] text-slate-400">{t('settings_lang_desc')}</p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <button
            type="button"
            onClick={() => setLanguage('system')}
            className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${
              langPreference === 'system'
                ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5 truncate">
                <Monitor className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                <span className="truncate">{t('settings_follow_system')}</span>
              </span>
              {langPreference === 'system' && <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />}
            </div>
            <p className="text-[10px] text-slate-400 mt-1">{t('settings_lang_system_desc')}</p>
          </button>

          <button
            type="button"
            onClick={() => setLanguage('zh-CN')}
            className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${
              langPreference === 'zh-CN'
                ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-xs font-bold text-slate-200 truncate">简体中文 (zh-CN)</span>
              {langPreference === 'zh-CN' && <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />}
            </div>
            <p className="text-[10px] text-slate-400 mt-1">{t('settings_lang_zh_desc')}</p>
          </button>

          <button
            type="button"
            onClick={() => setLanguage('en-US')}
            className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${
              langPreference === 'en-US'
                ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-xs font-bold text-slate-200 truncate">English (en-US)</span>
              {langPreference === 'en-US' && <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />}
            </div>
            <p className="text-[10px] text-slate-400 mt-1">{t('settings_lang_en_desc')}</p>
          </button>
        </div>
      </div>

      {/* Theme Switcher */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
            <Palette className="w-4 h-4 text-indigo-400" />
            <span>{t('theme_switch')}</span>
          </div>
          <p className="text-[11px] text-slate-400">{t('settings_theme_desc')}</p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {/* Follow System Theme Card */}
          <button
            type="button"
            onClick={() => setTheme('system')}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-2.5 ${
              themePreference === 'system'
                ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-slate-200'
            }`}
          >
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5 truncate">
                  <Monitor className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                  <span className="truncate">{t('settings_follow_system')}</span>
                </span>
                {themePreference === 'system' && (
                  <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                )}
              </div>
              <p className="text-[10px] leading-relaxed text-slate-400 line-clamp-2">
                {t('settings_theme_system_desc')}
              </p>
            </div>

            {/* Split Light / Dark Terminal Preview */}
            <div
              aria-hidden="true"
              className="rounded-lg border border-slate-400/40 overflow-hidden grid grid-cols-2 font-mono text-[10px] leading-tight"
            >
              <div
                className="px-2 py-1.5 space-y-1"
                style={{
                  backgroundColor: lightPreview.terminal.background,
                  color: lightPreview.terminal.foreground,
                }}
              >
                <div className="flex items-center gap-1 truncate">
                  <span style={{ color: lightPreview.terminal.green }}>ops</span>
                  <span style={{ color: lightPreview.terminal.foreground }}>$ ls</span>
                </div>
                <div className="flex items-center gap-1 pt-0.5">
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: lightPreview.terminal.red }} />
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: lightPreview.terminal.green }} />
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: lightPreview.terminal.blue }} />
                </div>
              </div>
              <div
                className="px-2 py-1.5 space-y-1 border-l border-slate-400/30"
                style={{
                  backgroundColor: darkPreview.terminal.background,
                  color: darkPreview.terminal.foreground,
                }}
              >
                <div className="flex items-center gap-1 truncate">
                  <span style={{ color: darkPreview.terminal.green }}>ops</span>
                  <span style={{ color: darkPreview.terminal.foreground }}>$ ls</span>
                </div>
                <div className="flex items-center gap-1 pt-0.5">
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: darkPreview.terminal.red }} />
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: darkPreview.terminal.green }} />
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: darkPreview.terminal.blue }} />
                </div>
              </div>
            </div>
          </button>

          {allThemes.map((thm) => {
            const isCurrent = themePreference === thm.id;
            return (
              <button
                type="button"
                key={thm.id}
                onClick={() => setTheme(thm.id)}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-2.5 ${
                  isCurrent
                    ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-slate-200'
                }`}
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-xs font-bold text-slate-200 truncate">
                      {lang === 'zh-CN' ? thm.name : thm.enName}
                    </span>
                    {isCurrent && <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />}
                  </div>
                  <p className="text-[10px] leading-relaxed text-slate-400 line-clamp-2">
                    {lang === 'zh-CN' ? thm.desc : thm.enDesc}
                  </p>
                </div>

                {/* Live Terminal Palette Preview */}
                <div
                  aria-hidden="true"
                  className="rounded-lg border border-slate-400/40 px-2 py-1.5 font-mono text-[10px] leading-tight space-y-1"
                  style={{
                    backgroundColor: thm.terminal.background,
                    color: thm.terminal.foreground,
                  }}
                >
                  <div className="flex items-center gap-1 truncate">
                    <span style={{ color: thm.terminal.green }}>ops@srv</span>
                    <span style={{ color: thm.terminal.blue }}>~/app</span>
                    <span style={{ color: thm.terminal.foreground }}>$ ls</span>
                  </div>
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <span
                      className="w-2.5 h-2.5 rounded-full border border-slate-400/40"
                      style={{ backgroundColor: thm.terminal.red }}
                    />
                    <span
                      className="w-2.5 h-2.5 rounded-full border border-slate-400/40"
                      style={{ backgroundColor: thm.terminal.green }}
                    />
                    <span
                      className="w-2.5 h-2.5 rounded-full border border-slate-400/40"
                      style={{ backgroundColor: thm.terminal.yellow }}
                    />
                    <span
                      className="w-2.5 h-2.5 rounded-full border border-slate-400/40"
                      style={{ backgroundColor: thm.terminal.blue }}
                    />
                    <span
                      className="w-2.5 h-2.5 rounded-full border border-slate-400/40"
                      style={{ backgroundColor: thm.terminal.magenta }}
                    />
                    <span
                      className="w-2.5 h-2.5 rounded-full border border-slate-400/40"
                      style={{ backgroundColor: thm.terminal.cyan }}
                    />
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Decoupled Accent Color, Window Opacity, Fonts, Color Schemes, Background Image & Prompt Style */}
      <TerminalAppearanceEditor>
        {/* Terminal Prompt Style Switcher */}
        <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
              <Terminal className="w-4 h-4 text-indigo-400" />
              <span>{t('settings_prompt_style_title')}</span>
            </div>
            <p className="text-[11px] text-slate-400">{t('settings_prompt_style_desc')}</p>
          </div>

          <div className="grid grid-cols-1 gap-2.5">
            {promptStyleOptions.map((opt) => {
              const isCurrent = promptStyle === opt.id;
              return (
                <button
                  type="button"
                  key={opt.id}
                  data-prompt-style-option={opt.id}
                  onClick={() => {
                    setPromptStyle(opt.id);
                    schedulePreferencesMirrorSync();
                  }}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer space-y-2 ${
                    isCurrent
                      ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-indigo-500/40 hover:text-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="space-y-0.5 min-w-0">
                      <div className="text-xs font-bold text-slate-200">{t(opt.nameKey)}</div>
                      <p className="text-[10px] text-slate-400">{t(opt.descKey)}</p>
                    </div>
                    {isCurrent && <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />}
                  </div>

                  {/* Live Theme-Matched Prompt Preview */}
                  <div
                    aria-hidden="true"
                    className="rounded-lg border border-slate-400/35 px-2.5 py-2 font-mono text-xs overflow-hidden flex items-center gap-1.5"
                    style={{
                      backgroundColor: theme.terminal.background,
                      color: theme.terminal.foreground,
                    }}
                  >
                    <TerminalPromptBadge
                      promptText="[ops@prod-01 ~/app]$"
                      styleMode={opt.id}
                      themeId={promptThemeId}
                      gitStatus={promptPreviewGit}
                      isRemote
                    />
                    <span className="truncate opacity-90">git status</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </TerminalAppearanceEditor>
      </div>
    </div>
  );
};

export interface SettingsUpdaterTabProps {
  onOpenUpdater?: () => void;
  availableUpdateVersion?: string | null;
}

export const SettingsUpdaterTab: React.FC<SettingsUpdaterTabProps> = ({
  onOpenUpdater,
  availableUpdateVersion = null,
}) => {
  const { t, lang } = useI18n();
  const [autoCheck, setAutoCheckState] = useState<boolean>(() => getUpdateAutoCheck());
  const [intervalHours, setIntervalHoursState] = useState<number>(() =>
    getUpdateCheckIntervalHours()
  );
  const [lastCheckedAt, setLastCheckedAtState] = useState<number | null>(() =>
    getLastUpdateCheckedAt()
  );

  useEffect(() => {
    const sync = () => {
      setAutoCheckState(getUpdateAutoCheck());
      setIntervalHoursState(getUpdateCheckIntervalHours());
      setLastCheckedAtState(getLastUpdateCheckedAt());
    };
    window.addEventListener(UPDATE_PREFS_UPDATED_EVENT, sync);
    return () => window.removeEventListener(UPDATE_PREFS_UPDATED_EVENT, sync);
  }, []);

  const lastCheckedText = lastCheckedAt
    ? new Date(lastCheckedAt).toLocaleString(lang === 'zh-CN' ? 'zh-CN' : 'en-US')
    : t('update_last_checked_never');

  return (
    <div className="space-y-4 animate-in fade-in-50 duration-150">
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-4">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2 flex-wrap">
            <ArrowUpCircle className="w-4 h-4 text-amber-400" />
            <span>{t('check_update')}</span>
            {availableUpdateVersion && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
                {t('update_settings_available_badge').replace('{version}', availableUpdateVersion)}
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400">{t('settings_updater_desc')}</p>
        </div>

        <div className="pt-1 flex items-center gap-3 flex-wrap">
          <button
            type="button"
            onClick={onOpenUpdater}
            className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-all shadow-md flex items-center gap-2 cursor-pointer"
          >
            <ArrowUpCircle className="w-4 h-4" />
            <span>{t('settings_updater_check_now')}</span>
          </button>
          <span className="text-[11px] text-slate-500">
            {t('update_last_checked_label').replace('{time}', lastCheckedText)}
          </span>
        </div>

        <div className="pt-3 border-t border-slate-800/80 space-y-3">
          <label className="flex items-start justify-between gap-3 cursor-pointer">
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-slate-200">
                {t('update_auto_check_label')}
              </div>
              <div className="text-[11px] text-slate-400">
                {t('update_auto_check_desc')}
              </div>
            </div>
            <input
              type="checkbox"
              checked={autoCheck}
              onChange={(e) => {
                const next = e.target.checked;
                setAutoCheckState(next);
                setUpdateAutoCheck(next);
              }}
              className="mt-0.5 h-4 w-4 rounded accent-indigo-500 cursor-pointer flex-shrink-0"
            />
          </label>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-slate-200">
              {t('update_check_interval_label')}
            </span>
            <select
              value={intervalHours}
              disabled={!autoCheck}
              onChange={(e) => {
                const next = Number.parseInt(e.target.value, 10);
                setIntervalHoursState(next);
                setUpdateCheckIntervalHours(next);
              }}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
            >
              <option value={0}>{t('update_interval_startup_only')}</option>
              <option value={6}>{t('update_interval_6h')}</option>
              <option value={12}>{t('update_interval_12h')}</option>
              <option value={24}>{t('update_interval_24h')}</option>
              <option value={168}>{t('update_interval_weekly')}</option>
            </select>
          </div>
        </div>
      </div>
    </div>
  );
};
