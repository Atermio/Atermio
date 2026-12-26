import { useState, useEffect, useCallback } from 'react';
import { zhCN } from './i18n/zh-CN';
import { enUS } from './i18n/en-US';
import { reportNonFatalError } from './errorHandling';

export type { I18nKey } from './i18n/zh-CN';
export type Language = 'zh-CN' | 'en-US';
export type LanguagePreference = Language | 'system';

export const translations = {
  'zh-CN': zhCN,
  'en-US': enUS,
};

export function detectSystemLanguage(locales?: readonly string[] | string | null): Language {
  const candidates: string[] = [];
  if (typeof locales === 'string') {
    if (locales.trim()) candidates.push(locales.trim());
  } else if (Array.isArray(locales)) {
    for (const item of locales) {
      if (typeof item === 'string' && item.trim()) {
        candidates.push(item.trim());
      }
    }
  } else {
    if (typeof navigator !== 'undefined') {
      if (Array.isArray(navigator.languages)) {
        for (const item of navigator.languages) {
          if (typeof item === 'string' && item.trim()) {
            candidates.push(item.trim());
          }
        }
      }
      if (typeof navigator.language === 'string' && navigator.language.trim()) {
        candidates.push(navigator.language.trim());
      }
    }
    if (candidates.length === 0 && typeof Intl !== 'undefined') {
      try {
        const resolved = Intl.DateTimeFormat().resolvedOptions().locale;
        if (typeof resolved === 'string' && resolved.trim()) {
          candidates.push(resolved.trim());
        }
      } catch {
        // Ignore Intl resolution errors in restricted environments
      }
    }
  }

  const primary = (candidates[0] || '').toLowerCase();
  return primary === 'zh' || primary.startsWith('zh-') || primary.startsWith('zh_')
    ? 'zh-CN'
    : 'en-US';
}

function syncDocumentLang(lang: Language) {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = lang;
  }
}

function readSavedLanguagePreference(): LanguagePreference {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('atermio_language');
      if (saved === 'zh-CN' || saved === 'en-US' || saved === 'system') {
        return saved;
      }
    }
  } catch (nonFatalErr) {
    reportNonFatalError('i18n', nonFatalErr);
  }
  return 'system';
}

let currentLanguagePreference: LanguagePreference = readSavedLanguagePreference();
let currentLanguage: Language = (() => {
  const initial =
    currentLanguagePreference === 'system' ? detectSystemLanguage() : currentLanguagePreference;
  syncDocumentLang(initial);
  return initial;
})();
const listeners = new Set<(lang: Language, pref: LanguagePreference) => void>();

export function getLanguage(): Language {
  return currentLanguage;
}

export function getLanguagePreference(): LanguagePreference {
  return currentLanguagePreference;
}

export function setLanguage(pref: LanguagePreference) {
  currentLanguagePreference = pref;
  const resolved = pref === 'system' ? detectSystemLanguage() : pref;
  currentLanguage = resolved;
  syncDocumentLang(resolved);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('atermio_language', pref);
    }
  } catch (nonFatalErr) {
    reportNonFatalError('i18n', nonFatalErr);
  }
  listeners.forEach((fn) => fn(resolved, pref));
}

export function t(key: keyof typeof translations['zh-CN'], params?: Record<string, string | number>): string {
  const dict = (translations[currentLanguage] || translations['zh-CN']) as Record<string, string>;
  const fallback = translations['zh-CN'] as Record<string, string>;
  let str = dict[key] ?? fallback[key] ?? String(key);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
    }
  }
  return str;
}

export function useI18n() {
  const [lang, setLangState] = useState<Language>(currentLanguage);
  const [langPreference, setLangPreferenceState] = useState<LanguagePreference>(
    currentLanguagePreference
  );

  useEffect(() => {
    const handler = (newLang: Language, newPref: LanguagePreference) => {
      setLangState(newLang);
      setLangPreferenceState(newPref);
    };
    listeners.add(handler);
    return () => {
      listeners.delete(handler);
    };
  }, []);

  const changeLanguage = useCallback((newPref: LanguagePreference) => {
    setLanguage(newPref);
  }, []);

  const translate = useCallback(
    (key: keyof typeof translations['zh-CN'], params?: Record<string, string | number>): string => {
      const dict = (translations[lang] || translations['zh-CN']) as Record<string, string>;
      const fallback = translations['zh-CN'] as Record<string, string>;
      let str = dict[key] ?? fallback[key] ?? String(key);
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
        }
      }
      return str;
    },
    [lang]
  );

  return { lang, langPreference, setLanguage: changeLanguage, t: translate };
}

