import React from 'react';
import { ArrowUpCircle, Check, Languages, Palette } from 'lucide-react';
import { useI18n } from '../../utils/i18n';
import { useTheme } from '../../utils/theme';

export const SettingsAppearanceTab: React.FC = () => {
  const { t, lang, setLanguage } = useI18n();
  const { theme, setTheme, allThemes } = useTheme();

  return (
    <div className="space-y-4 animate-in fade-in-50 duration-150">
      {/* UI Language Switcher */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
            <Languages className="w-4 h-4 text-indigo-400" />
            <span>{t('lang_switch')}</span>
          </div>
          <p className="text-[11px] text-slate-400">{t('settings_lang_desc')}</p>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => setLanguage('zh-CN')}
            className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${
              lang === 'zh-CN'
                ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-200">简体中文 (zh-CN)</span>
              {lang === 'zh-CN' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
            </div>
            <p className="text-[10px] text-slate-400 mt-1">{t('settings_lang_zh_desc')}</p>
          </button>

          <button
            type="button"
            onClick={() => setLanguage('en-US')}
            className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${
              lang === 'en-US'
                ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-xs'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-200">English (en-US)</span>
              {lang === 'en-US' && <Check className="w-3.5 h-3.5 text-indigo-400" />}
            </div>
            <p className="text-[10px] text-slate-400 mt-1">{t('settings_lang_en_desc')}</p>
          </button>
        </div>
      </div>

      {/* Theme Switcher */}
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
            <Palette className="w-4 h-4 text-purple-400" />
            <span>{t('theme_switch')}</span>
          </div>
          <p className="text-[11px] text-slate-400">{t('settings_theme_desc')}</p>
        </div>

        <div className="grid grid-cols-2 gap-2 max-h-[220px] overflow-y-auto pr-1">
          {allThemes.map((thm) => {
            const isCurrent = theme.id === thm.id;
            return (
              <button
                type="button"
                key={thm.id}
                onClick={() => setTheme(thm.id)}
                className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer flex flex-col justify-between ${
                  isCurrent
                    ? 'bg-purple-600/20 border-purple-500 text-purple-200 shadow-xs'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-200 truncate">
                    {lang === 'zh-CN' ? thm.name : thm.enName}
                  </span>
                  {isCurrent && <Check className="w-3.5 h-3.5 text-purple-400" />}
                </div>
                <div className="flex items-center gap-1.5 mt-2">
                  <span
                    className="w-3 h-3 rounded-full border border-white/20"
                    style={{ backgroundColor: thm.terminal.background }}
                    title="Terminal Background"
                  />
                  <span
                    className="w-3 h-3 rounded-full border border-white/20"
                    style={{ backgroundColor: thm.terminal.foreground }}
                    title="Foreground"
                  />
                  <span
                    className="w-3 h-3 rounded-full border border-white/20"
                    style={{ backgroundColor: thm.terminal.green }}
                    title="Accent Green"
                  />
                  <span
                    className="w-3 h-3 rounded-full border border-white/20"
                    style={{ backgroundColor: thm.terminal.blue }}
                    title="Accent Blue"
                  />
                  <span
                    className="w-3 h-3 rounded-full border border-white/20"
                    style={{ backgroundColor: thm.terminal.cyan }}
                    title="Accent Cyan"
                  />
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export interface SettingsUpdaterTabProps {
  onOpenUpdater?: () => void;
}

export const SettingsUpdaterTab: React.FC<SettingsUpdaterTabProps> = ({ onOpenUpdater }) => {
  const { t } = useI18n();

  return (
    <div className="space-y-4 animate-in fade-in-50 duration-150">
      <div className="p-4 rounded-xl border border-slate-800 bg-slate-950/60 space-y-3">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
            <ArrowUpCircle className="w-4 h-4 text-amber-400" />
            <span>{t('check_update')}</span>
          </div>
          <p className="text-[11px] text-slate-400">{t('settings_updater_desc')}</p>
        </div>

        <div className="pt-2 flex items-center gap-3">
          <button
            type="button"
            onClick={onOpenUpdater}
            className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-all shadow-md flex items-center gap-2 cursor-pointer"
          >
            <ArrowUpCircle className="w-4 h-4" />
            <span>{t('settings_updater_check_now')}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
