import { useState, useEffect, useCallback } from 'react';
import { zhCN } from './i18n/zh-CN';
import { enUS } from './i18n/en-US';
import { reportNonFatalError } from './errorHandling';

export type { I18nKey } from './i18n/zh-CN';
export type Language = 'zh-CN' | 'en-US';

export const translations = {
  'zh-CN': zhCN,
  'en-US': enUS,
};

let currentLanguage: Language = (() => {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('aiterminal_language');
      if (saved === 'zh-CN' || saved === 'en-US') return saved;
    }
  } catch (nonFatalErr) {
    reportNonFatalError('i18n', nonFatalErr);
  }
  return 'zh-CN';
})();
const listeners = new Set<(lang: Language) => void>();

export function getLanguage(): Language {
  return currentLanguage;
}

export function setLanguage(lang: Language) {
  currentLanguage = lang;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('aiterminal_language', lang);
    }
  } catch (nonFatalErr) {
    reportNonFatalError('i18n', nonFatalErr);
  }
  listeners.forEach((fn) => fn(lang));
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

  useEffect(() => {
    const handler = (newLang: Language) => setLangState(newLang);
    listeners.add(handler);
    return () => {
      listeners.delete(handler);
    };
  }, []);

  const changeLanguage = useCallback((newLang: Language) => {
    setLanguage(newLang);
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

  return { lang, setLanguage: changeLanguage, t: translate };
}

