import { useState, useEffect } from 'react';
import { reportNonFatalError } from './errorHandling';

export type ThemeId =
  | 'cyber'
  | 'one-dark'
  | 'tokyo-night'
  | 'dracula'
  | 'monokai'
  | 'nord'
  | 'github-light'
  | 'solarized-light';

export interface ThemeConfig {
  id: ThemeId;
  name: string;
  enName: string;
  desc: string;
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
    id: 'cyber',
    name: '赛博深蓝 (默认)',
    enName: 'Cyber Dark (Default)',
    desc: '深邃太空蓝与赛博青霓虹，默认护眼体验',
    terminal: {
      background: '#090d16',
      foreground: '#e2e8f0',
      cursor: '#38bdf8',
      cursorAccent: '#090d16',
      selectionBackground: '#1e293b',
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
    id: 'one-dark',
    name: 'One Dark 经典暗黑',
    enName: 'One Dark Classic',
    desc: 'Atom / VS Code 标志性暖调黑灰，舒适护眼',
    terminal: {
      background: '#21252b',
      foreground: '#abb2bf',
      cursor: '#528bff',
      cursorAccent: '#282c34',
      selectionBackground: '#3e4451',
      black: '#282c34',
      red: '#e06c75',
      green: '#98c379',
      yellow: '#e5c07b',
      blue: '#61afef',
      magenta: '#c678dd',
      cyan: '#56b6c2',
      white: '#abb2bf',
      brightBlack: '#5c6370',
      brightRed: '#be5046',
      brightGreen: '#98c379',
      brightYellow: '#d19a66',
      brightBlue: '#61afef',
      brightMagenta: '#c678dd',
      brightCyan: '#56b6c2',
      brightWhite: '#ffffff',
    },
    ui: {
      appBg: '#21252b',
      sidebarBg: '#1e2227',
      topbarBg: '#181a1f',
      cardBg: '#282c34',
      borderColor: '#3a3f4b',
      accentColor: '#61afef',
      textColor: '#abb2bf',
    },
  },
  {
    id: 'tokyo-night',
    name: '东京之夜 (Tokyo Night)',
    enName: 'Tokyo Night',
    desc: '午夜蓝紫底色，融合柔和霓虹高光',
    terminal: {
      background: '#1a1b26',
      foreground: '#c0caf5',
      cursor: '#7aa2f7',
      cursorAccent: '#1a1b26',
      selectionBackground: '#33467c',
      black: '#15161e',
      red: '#f7768e',
      green: '#9ece6a',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#a9b1d6',
      brightBlack: '#414868',
      brightRed: '#f7768e',
      brightGreen: '#9ece6a',
      brightYellow: '#e0af68',
      brightBlue: '#7aa2f7',
      brightMagenta: '#bb9af7',
      brightCyan: '#7dcfff',
      brightWhite: '#c0caf5',
    },
    ui: {
      appBg: '#1a1b26',
      sidebarBg: '#16161e',
      topbarBg: '#13141c',
      cardBg: '#24283b',
      borderColor: '#292e42',
      accentColor: '#7aa2f7',
      textColor: '#c0caf5',
    },
  },
  {
    id: 'dracula',
    name: '德古拉经典 (Dracula)',
    enName: 'Dracula',
    desc: '高对比深紫暗黑，经典极客配色',
    terminal: {
      background: '#282a36',
      foreground: '#f8f8f2',
      cursor: '#bd93f9',
      cursorAccent: '#282a36',
      selectionBackground: '#44475a',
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
    ui: {
      appBg: '#282a36',
      sidebarBg: '#21222c',
      topbarBg: '#191a21',
      cardBg: '#343746',
      borderColor: '#44475a',
      accentColor: '#bd93f9',
      textColor: '#f8f8f2',
    },
  },
  {
    id: 'monokai',
    name: 'Monokai Pro 暖黑',
    enName: 'Monokai Pro',
    desc: '暖调炭黑底色搭配鲜明暖色高亮，代码感十足',
    terminal: {
      background: '#272822',
      foreground: '#f8f8f2',
      cursor: '#f92672',
      cursorAccent: '#272822',
      selectionBackground: '#49483e',
      black: '#272822',
      red: '#f92672',
      green: '#a6e22e',
      yellow: '#f4bf75',
      blue: '#66d9ef',
      magenta: '#ae81ff',
      cyan: '#a1efe4',
      white: '#f8f8f2',
      brightBlack: '#75715e',
      brightRed: '#f92672',
      brightGreen: '#a6e22e',
      brightYellow: '#f4bf75',
      brightBlue: '#66d9ef',
      brightMagenta: '#ae81ff',
      brightCyan: '#a1efe4',
      brightWhite: '#f9f8f5',
    },
    ui: {
      appBg: '#272822',
      sidebarBg: '#1e1f1c',
      topbarBg: '#191a17',
      cardBg: '#383830',
      borderColor: '#49483e',
      accentColor: '#a6e22e',
      textColor: '#f8f8f2',
    },
  },
  {
    id: 'nord',
    name: '北欧极光 (Nord)',
    enName: 'Nord Minimal',
    desc: '极简北欧冰雪冷灰色调，沉稳内敛',
    terminal: {
      background: '#2e3440',
      foreground: '#d8dee9',
      cursor: '#88c0d0',
      cursorAccent: '#2e3440',
      selectionBackground: '#434c5e',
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
    ui: {
      appBg: '#2e3440',
      sidebarBg: '#242933',
      topbarBg: '#1e222a',
      cardBg: '#3b4252',
      borderColor: '#434c5e',
      accentColor: '#88c0d0',
      textColor: '#d8dee9',
    },
  },
  {
    id: 'github-light',
    name: '极简浅色 (GitHub Light)',
    enName: 'GitHub Light',
    desc: '主流现代明亮纯白主题，清爽典雅，黑白灰与明快蓝调点缀',
    isLight: true,
    terminal: {
      background: '#ffffff',
      foreground: '#1f2328',
      cursor: '#0969da',
      cursorAccent: '#ffffff',
      selectionBackground: '#b6e3ff',
      black: '#24292f',
      red: '#cf222e',
      green: '#1a7f37',
      yellow: '#9a6700',
      blue: '#0969da',
      magenta: '#8250df',
      cyan: '#1b7c83',
      white: '#6e7781',
      brightBlack: '#57606a',
      brightRed: '#a40e26',
      brightGreen: '#116329',
      brightYellow: '#633c01',
      brightBlue: '#0550ae',
      brightMagenta: '#6639ba',
      brightCyan: '#114b53',
      brightWhite: '#24292f',
    },
    ui: {
      appBg: '#ffffff',
      sidebarBg: '#f6f8fa',
      topbarBg: '#f6f8fa',
      cardBg: '#ffffff',
      borderColor: '#d0d7de',
      accentColor: '#0969da',
      textColor: '#1f2328',
    },
  },
  {
    id: 'solarized-light',
    name: '日光浅色 (Solarized Light)',
    enName: 'Solarized Light',
    desc: '经典柔和米白浅色调，强光环境下清晰可见',
    isLight: true,
    terminal: {
      background: '#fdf6e3',
      foreground: '#657b83',
      cursor: '#586e75',
      cursorAccent: '#fdf6e3',
      selectionBackground: '#eee8d5',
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
    ui: {
      appBg: '#fdf6e3',
      sidebarBg: '#eee8d5',
      topbarBg: '#e0d8c3',
      cardBg: '#f5ecd5',
      borderColor: '#d3cbb7',
      accentColor: '#268bd2',
      textColor: '#586e75',
    },
  },
];

let currentThemeId: ThemeId = (() => {
  try {
    if (typeof localStorage !== 'undefined') {
      return (localStorage.getItem('aiterminal_theme') as ThemeId) || 'cyber';
    }
  } catch (nonFatalErr) {
    reportNonFatalError('theme', nonFatalErr);
  }
  return 'cyber';
})();
const listeners = new Set<(theme: ThemeConfig) => void>();

export function getActiveTheme(): ThemeConfig {
  return THEMES.find((t) => t.id === currentThemeId) || THEMES[0];
}

export function applyThemeToDom(theme: ThemeConfig) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme.id);
  if (theme.isLight) {
    root.classList.add('theme-light-mode');
  } else {
    root.classList.remove('theme-light-mode');
  }
  root.style.setProperty('--app-bg', theme.ui.appBg);
  root.style.setProperty('--sidebar-bg', theme.ui.sidebarBg);
  root.style.setProperty('--topbar-bg', theme.ui.topbarBg);
  root.style.setProperty('--card-bg', theme.ui.cardBg);
  root.style.setProperty('--border-color', theme.ui.borderColor);
  root.style.setProperty('--accent-color', theme.ui.accentColor);
  root.style.setProperty('--text-color', theme.ui.textColor);
}

export function setTheme(themeId: ThemeId) {
  currentThemeId = themeId;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('aiterminal_theme', themeId);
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
