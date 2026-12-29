import React from 'react';
import { getActiveTheme, ThemeConfig } from './theme';
import { isLightBackgroundHex } from './terminalColorSchemes';
import { parseStrictProgressBarLine, ParsedProgressBarLine } from './terminalProgressBar';
import { charCellWidth, stringCellWidth } from './cellWidth';
import { openTerminalExternalUrl } from './xtermLinks';

const ANSI_EMBEDDED_URL_RE = /((?:https?|ssh|ftp|wss?):\/\/[^\s"'<>()]+)/gi;

function splitTrailingUrlPunctuation(rawUrl: string): { cleanUrl: string; trailing: string } {
  let clean = rawUrl;
  while (clean.length > 0) {
    const last = clean[clean.length - 1];
    if ('.,;:!?'.includes(last)) {
      clean = clean.slice(0, -1);
      continue;
    }
    if (last === ']' && (clean.match(/\[/g)?.length || 0) < (clean.match(/\]/g)?.length || 0)) {
      clean = clean.slice(0, -1);
      continue;
    }
    break;
  }
  return {
    cleanUrl: clean,
    trailing: rawUrl.slice(clean.length),
  };
}

function renderTerminalLinkToken(
  rawToken: string,
  key: React.Key,
  inheritColor: boolean = false
): React.ReactNode {
  const { cleanUrl, trailing } = splitTrailingUrlPunctuation(rawToken);
  if (!cleanUrl) return rawToken;
  const isHttp = /^https?:\/\//i.test(cleanUrl);
  const linkClass = inheritColor
    ? 'underline underline-offset-2 cursor-pointer hover:opacity-85'
    : 'text-sky-400 hover:text-sky-300 underline underline-offset-2 cursor-pointer';

  const linkNode = isHttp ? (
    <a
      href={cleanUrl}
      data-terminal-link={cleanUrl}
      rel="noreferrer"
      className={linkClass}
      onClick={(e) => {
        const sel = window.getSelection()?.toString();
        if (sel && sel.length > 0) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        openTerminalExternalUrl(cleanUrl);
      }}
    >
      {cleanUrl}
    </a>
  ) : (
    <span
      data-terminal-link={cleanUrl}
      className={inheritColor ? 'underline underline-offset-2' : 'text-sky-400 underline underline-offset-2'}
    >
      {cleanUrl}
    </span>
  );

  if (!trailing) {
    return <React.Fragment key={key}>{linkNode}</React.Fragment>;
  }
  return (
    <React.Fragment key={key}>
      {linkNode}
      {trailing}
    </React.Fragment>
  );
}

function renderAnsiSegmentWithLinks(segment: string): React.ReactNode {
  if (!segment.includes('://')) return segment;
  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  ANSI_EMBEDDED_URL_RE.lastIndex = 0;
  while ((m = ANSI_EMBEDDED_URL_RE.exec(segment)) !== null) {
    if (m.index > lastIdx) {
      parts.push(segment.slice(lastIdx, m.index));
    }
    parts.push(renderTerminalLinkToken(m[0], `ansi-url-${idx++}`, true));
    lastIdx = ANSI_EMBEDDED_URL_RE.lastIndex;
  }
  if (parts.length === 0) return segment;
  if (lastIdx < segment.length) {
    parts.push(segment.slice(lastIdx));
  }
  return parts;
}

/**
 * Get terminal highlight styling based on filename extension or name
 */
function getFileNameColor(fileName: string): string {
  const lower = fileName.toLowerCase().trim();

  // Directory (ends with /)
  if (lower.endsWith('/')) {
    return 'text-cyan-300 font-bold';
  }

  // Executables and system scripts: vibrant emerald green
  if (
    lower.endsWith('*') ||
    lower.endsWith('.exe') ||
    lower.endsWith('.cmd') ||
    lower.endsWith('.bat') ||
    lower.endsWith('.ps1') ||
    lower.endsWith('.sh') ||
    lower.endsWith('.zsh') ||
    lower.endsWith('.vbs') ||
    lower.endsWith('.bin') ||
    lower.endsWith('.dll') ||
    lower.endsWith('.so') ||
    lower.endsWith('.dylib') ||
    lower.endsWith('.appimage')
  ) {
    return 'text-emerald-400 font-semibold';
  }

  // Source code and core programming languages: sky blue
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs') ||
    lower.endsWith('.rs') ||
    lower.endsWith('.py') ||
    lower.endsWith('.go') ||
    lower.endsWith('.c') ||
    lower.endsWith('.cpp') ||
    lower.endsWith('.cc') ||
    lower.endsWith('.h') ||
    lower.endsWith('.hpp') ||
    lower.endsWith('.java') ||
    lower.endsWith('.kt') ||
    lower.endsWith('.swift') ||
    lower.endsWith('.rb') ||
    lower.endsWith('.php') ||
    lower.endsWith('.html') ||
    lower.endsWith('.css') ||
    lower.endsWith('.scss') ||
    lower.endsWith('.vue') ||
    lower.endsWith('.svelte') ||
    lower.endsWith('.sql')
  ) {
    return 'text-sky-300 font-medium';
  }

  // Configuration files and data exchange formats: amber yellow
  if (
    lower.endsWith('.json') ||
    lower.endsWith('.toml') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.xml') ||
    lower.endsWith('.ini') ||
    lower.endsWith('.env') ||
    lower.endsWith('.config') ||
    lower.endsWith('.conf') ||
    lower.endsWith('.cfg') ||
    lower.endsWith('.service') ||
    lower.endsWith('.socket') ||
    lower.endsWith('.repo') ||
    lower.endsWith('.properties') ||
    lower === 'dockerfile' ||
    lower === 'makefile' ||
    lower === 'vagrantfile'
  ) {
    return 'text-amber-300 font-medium';
  }

  // Documentation, logs, and notes: indigo / soft purple
  if (
    lower.endsWith('.md') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.log') ||
    lower.endsWith('.rst') ||
    lower.endsWith('.pdf') ||
    lower.endsWith('.doc') ||
    lower.endsWith('.docx') ||
    lower.endsWith('.csv')
  ) {
    return 'text-indigo-300';
  }

  // Lock files, archives, keys/certs, and disk images: rose / coral
  if (
    lower.endsWith('.lock') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.tar') ||
    lower.endsWith('.gz') ||
    lower.endsWith('.xz') ||
    lower.endsWith('.bz2') ||
    lower.endsWith('.zst') ||
    lower.endsWith('.7z') ||
    lower.endsWith('.rar') ||
    lower.endsWith('.tgz') ||
    lower.endsWith('.rpm') ||
    lower.endsWith('.deb') ||
    lower.endsWith('.iso') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.endsWith('.crt')
  ) {
    return 'text-rose-400 font-medium';
  }

  // Media and images: fuchsia / purple
  if (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.gif') ||
    lower.endsWith('.svg') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.ico') ||
    lower.endsWith('.mp4') ||
    lower.endsWith('.mp3') ||
    lower.endsWith('.ttf') ||
    lower.endsWith('.woff2')
  ) {
    return 'text-purple-300';
  }

  // Hidden files and metadata configs (.gitignore, .bashrc, etc.): muted italic
  if (lower.startsWith('.')) {
    return 'text-slate-400 italic';
  }

  return 'text-slate-200';
}

// ============================================================================
// Full-Fidelity, Stateful, Theme-Aware ANSI SGR Engine (16 / 256 / 24-bit RGB)
// ============================================================================

interface AnsiState {
  fg: string | null;
  fgBaseIndex: number | null; // 0..7 when set via SGR 30..37 (for bold-as-bright)
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  inverse: boolean;
}

function createInitialAnsiState(): AnsiState {
  return {
    fg: null,
    fgBaseIndex: null,
    bg: null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    strikethrough: false,
    inverse: false,
  };
}

function resetAnsiState(state: AnsiState): void {
  state.fg = null;
  state.fgBaseIndex = null;
  state.bg = null;
  state.bold = false;
  state.dim = false;
  state.italic = false;
  state.underline = false;
  state.strikethrough = false;
  state.inverse = false;
}

function hasActiveAnsiStyle(state: AnsiState): boolean {
  return Boolean(
    state.fg ||
      state.bg ||
      state.bold ||
      state.dim ||
      state.italic ||
      state.underline ||
      state.strikethrough ||
      state.inverse
  );
}

const XTERM_CUBE_STEPS = [0, 95, 135, 175, 215, 255];

function parseColorRgb(color: string): [number, number, number] | null {
  if (color.startsWith('#')) {
    const hex = color.slice(1);
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
      ];
    }
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
      ];
    }
  }
  const m = color.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i);
  if (m) {
    return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
  }
  return null;
}

function srgbChannelToLinear(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb: [number, number, number]): number {
  return (
    0.2126 * srgbChannelToLinear(rgb[0]) +
    0.7152 * srgbChannelToLinear(rgb[1]) +
    0.0722 * srgbChannelToLinear(rgb[2])
  );
}

/**
 * Computes WCAG 2.1 contrast ratio (`1.0` to `21.0`) between two CSS hex/rgb colors.
 */
export function wcagContrastRatio(fgColor: string, bgColor: string): number {
  const fg = parseColorRgb(fgColor);
  const bg = parseColorRgb(bgColor);
  if (!fg || !bg) return 21;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Ensures explicit ANSI foreground colors achieve WCAG AA (`>= 4.5:1`) contrast against
 * the active terminal or cell background while preserving the original hue as closely as possible.
 */
export function ensureLegibleForeground(
  color: string,
  isLight: boolean,
  backgroundHex?: string
): string {
  const rgb = parseColorRgb(color);
  if (!rgb) return color;
  const bgRgb = parseColorRgb(backgroundHex || (isLight ? '#ffffff' : '#090d16'));
  if (!bgRgb) return color;

  const bgLum = relativeLuminance(bgRgb);
  const targetRatio = 4.5;
  const calcRatio = (cand: [number, number, number]) => {
    const lum = relativeLuminance(cand);
    const lighter = Math.max(lum, bgLum);
    const darker = Math.min(lum, bgLum);
    return (lighter + 0.05) / (darker + 0.05);
  };

  if (calcRatio(rgb) >= targetRatio) {
    return color;
  }

  // Blend gently toward white (on dark surfaces) or near-black ink (on light surfaces) via binary search
  const surfaceIsLight = bgLum > 0.4;
  const anchor: [number, number, number] = surfaceIsLight ? [15, 23, 42] : [248, 250, 252];
  let lo = 0;
  let hi = 1;
  let best: [number, number, number] = anchor;
  for (let step = 0; step < 10; step++) {
    const mid = (lo + hi) / 2;
    const cand: [number, number, number] = [
      Math.round(rgb[0] + (anchor[0] - rgb[0]) * mid),
      Math.round(rgb[1] + (anchor[1] - rgb[1]) * mid),
      Math.round(rgb[2] + (anchor[2] - rgb[2]) * mid),
    ];
    if (calcRatio(cand) >= targetRatio) {
      best = cand;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return `rgb(${best[0]}, ${best[1]}, ${best[2]})`;
}

function getThemeAnsi16Color(index: number, theme: ThemeConfig): string {
  const t = theme.terminal;
  switch (index) {
    case 0: return t.black;
    case 1: return t.red;
    case 2: return t.green;
    case 3: return t.yellow;
    case 4: return t.blue;
    case 5: return t.magenta;
    case 6: return t.cyan;
    case 7: return t.white;
    case 8: return t.brightBlack;
    case 9: return t.brightRed;
    case 10: return t.brightGreen;
    case 11: return t.brightYellow;
    case 12: return t.brightBlue;
    case 13: return t.brightMagenta;
    case 14: return t.brightCyan;
    case 15: return t.brightWhite;
    default: return t.foreground;
  }
}

function resolveAnsi256Color(idx: number, theme: ThemeConfig): string {
  const clamped = Math.max(0, Math.min(255, idx));
  if (clamped < 16) {
    return getThemeAnsi16Color(clamped, theme);
  }
  if (clamped >= 232) {
    const gray = 8 + (clamped - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  const v = clamped - 16;
  const r = XTERM_CUBE_STEPS[Math.floor(v / 36)];
  const g = XTERM_CUBE_STEPS[Math.floor((v % 36) / 6)];
  const b = XTERM_CUBE_STEPS[v % 6];
  return `rgb(${r}, ${g}, ${b})`;
}

function applySgrSequence(codeStr: string, state: AnsiState, theme: ThemeConfig): void {
  if (!codeStr || codeStr === '0' || codeStr === '00') {
    resetAnsiState(state);
    return;
  }

  // Handle colon-separated extended color forms (e.g. 38:2::r:g:b or 38:5:n)
  if (codeStr.includes(':')) {
    const colonParts = codeStr.split(';');
    for (const part of colonParts) {
      if (part.includes(':')) {
        const sub = part.split(':');
        const head = parseInt(sub[0], 10);
        const mode = parseInt(sub[1], 10);
        if ((head === 38 || head === 48) && mode === 5 && sub[2] !== undefined) {
          const idx = parseInt(sub[2], 10);
          if (!Number.isNaN(idx)) {
            const col = resolveAnsi256Color(idx, theme);
            if (head === 38) {
              state.fg = col;
              state.fgBaseIndex = null;
            } else {
              state.bg = col;
            }
          }
        } else if ((head === 38 || head === 48) && mode === 2) {
          // 38:2:colorspace:r:g:b or 38:2:r:g:b
          const offset = sub.length >= 6 ? 3 : 2;
          const r = parseInt(sub[offset], 10);
          const g = parseInt(sub[offset + 1], 10);
          const b = parseInt(sub[offset + 2], 10);
          if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
            const col = `rgb(${Math.max(0, Math.min(255, r))}, ${Math.max(0, Math.min(255, g))}, ${Math.max(0, Math.min(255, b))})`;
            if (head === 38) {
              state.fg = col;
              state.fgBaseIndex = null;
            } else {
              state.bg = col;
            }
          }
        }
      } else {
        applySgrSequence(part, state, theme);
      }
    }
    return;
  }

  const codes = codeStr.split(';').map((c) => (c === '' ? 0 : parseInt(c, 10)));
  let i = 0;
  while (i < codes.length) {
    const code = codes[i];
    if (Number.isNaN(code) || code === 0) {
      resetAnsiState(state);
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 3) {
      state.italic = true;
    } else if (code === 4) {
      state.underline = true;
    } else if (code === 7) {
      state.inverse = true;
    } else if (code === 9) {
      state.strikethrough = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 23) {
      state.italic = false;
    } else if (code === 24) {
      state.underline = false;
    } else if (code === 27) {
      state.inverse = false;
    } else if (code === 29) {
      state.strikethrough = false;
    } else if (code === 39) {
      state.fg = null;
      state.fgBaseIndex = null;
    } else if (code === 49) {
      state.bg = null;
    } else if (code >= 30 && code <= 37) {
      const idx = code - 30;
      state.fgBaseIndex = idx;
      state.fg = getThemeAnsi16Color(idx, theme);
    } else if (code >= 90 && code <= 97) {
      const idx = code - 90 + 8;
      state.fgBaseIndex = null;
      state.fg = getThemeAnsi16Color(idx, theme);
    } else if (code >= 40 && code <= 47) {
      state.bg = getThemeAnsi16Color(code - 40, theme);
    } else if (code >= 100 && code <= 107) {
      state.bg = getThemeAnsi16Color(code - 100 + 8, theme);
    } else if (code === 38 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
      state.fg = resolveAnsi256Color(codes[i + 2], theme);
      state.fgBaseIndex = null;
      i += 2;
    } else if (code === 38 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
      const r = Math.max(0, Math.min(255, codes[i + 2] || 0));
      const g = Math.max(0, Math.min(255, codes[i + 3] || 0));
      const b = Math.max(0, Math.min(255, codes[i + 4] || 0));
      state.fg = `rgb(${r}, ${g}, ${b})`;
      state.fgBaseIndex = null;
      i += 4;
    } else if (code === 48 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
      state.bg = resolveAnsi256Color(codes[i + 2], theme);
      i += 2;
    } else if (code === 48 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
      const r = Math.max(0, Math.min(255, codes[i + 2] || 0));
      const g = Math.max(0, Math.min(255, codes[i + 3] || 0));
      const b = Math.max(0, Math.min(255, codes[i + 4] || 0));
      state.bg = `rgb(${r}, ${g}, ${b})`;
      i += 4;
    }
    i++;
  }
}

function buildAnsiSpanProps(
  state: AnsiState,
  theme: ThemeConfig
): { className: string; style: React.CSSProperties | undefined; hasExplicitColor: boolean } {
  const isLight = isLightBackgroundHex(theme.terminal.background);
  let fg = state.fg;
  let bg = state.bg;

  // Classic terminal behavior: bold + standard ANSI color (30-37) upgrades to bright variant
  if (state.bold && state.fgBaseIndex !== null && state.fgBaseIndex >= 0 && state.fgBaseIndex <= 7) {
    fg = getThemeAnsi16Color(state.fgBaseIndex + 8, theme);
  }

  if (state.inverse) {
    const resolvedFg = fg || theme.terminal.foreground;
    const resolvedBg = bg || theme.terminal.background;
    fg = ensureLegibleForeground(resolvedBg, isLight, resolvedFg);
    bg = resolvedFg;
  } else if (fg) {
    fg = ensureLegibleForeground(fg, isLight, bg || theme.terminal.background);
  }

  const classes: string[] = [];
  if (state.bold) classes.push('font-bold');
  if (state.dim) classes.push('opacity-65');
  if (state.italic) classes.push('italic');
  if (state.underline) classes.push('underline underline-offset-2');
  if (state.strikethrough) classes.push('line-through');
  if (bg) classes.push('rounded-[2px] px-[1px]');

  const style: React.CSSProperties = {};
  if (fg) style.color = fg;
  if (bg) style.backgroundColor = bg;

  const hasStyle = Boolean(fg || bg);
  return {
    className: classes.join(' '),
    style: hasStyle ? style : undefined,
    hasExplicitColor: Boolean(fg || bg || state.inverse),
  };
}

/**
 * Strips all non-color terminal escape codes, OSC sequences, DEC modes, and control characters.
 * When preserveColors is true, keeps SGR color sequences \x1b[...m.
 */
export function stripTerminalEscapes(str: string, preserveColors: boolean = false): string {
  if (!str) return '';

  let res = str
    // 1. OSC sequences: \x1b] ... (\x07 | \x1b\ | \n | $) or raw ^] ... ^G, or unescaped ]0;title
    .replace(/(?:\x1b\]|\x9d|\]0;)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|[\r\n]|$)/g, '')
    .replace(/\^\][^\^]*(?:\^G|[\r\n]|$)/g, '')
    // 2. DEC private mode sequences: \x1b[?...[a-zA-Z] or (0)[?digits[a-zA-Z] (e.g. ?2004l, ?1004l, ?25h, ?9001l)
    .replace(/(?:\x1b\[|\x9b)\?[0-9;]*[a-zA-Z]|(?:\x00|0)?\[\?[0-9;]+[a-zA-Z](?!\])/g, '')
    // 3. Terminal modes, character set selections, and keypad sequences
    .replace(/\x1b[=><]/g, '')
    .replace(/\x1b\([AB012]/g, '')
    // 4. Standalone bell, backspace, and non-printable control characters (preserving \n, \r and \t)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, '');

  if (preserveColors) {
    // Normalize orphaned ANSI SGR codes without ESC (e.g. [34m, [1m, [38;5;34m, standalone [m) into valid \x1b[...m
    res = res.replace(/(?<!\x1b)\[((?:\d+(?:[;:]\d*)*)m|m(?![a-zA-Z0-9_\]/-]))/g, '\x1b[$1');
    // Strip non-SGR CSI codes (everything other than lowercase m)
    res = res.replace(/(?:\x1b\[|\x9b)[\d;?><=]*[\x20-\x2f]*[A-Za-ln-z]/g, '');
    // Strip any dangling ESC/C1 characters not part of \x1b[...m
    res = res.replace(/\x1b(?!\[[0-9;:]*m)/g, '');
    res = res.replace(/\x9b(?!\[?[0-9;:]*m)/g, '');
  } else {
    // Strip all CSI codes including colors and orphaned unescaped SGR codes (never stripping words like [yes/no], [mac], or [10m])
    res = res.replace(/(?:\x1b\[|\x9b)[\d;?><=]*[\x20-\x2f]*[a-zA-Z]/g, '');
    // Strip corrupted CSI sequences where ESC became NUL (\x00) or 0 before numeric CSI parameters (run before bare `[` stripping so leading `0` is not left behind)
    res = res.replace(/(?:\x00\[\??\d*(?:;\d+)*[a-zA-Z=]|0\[\d+(?:;\d+)*[a-zA-Z=](?!\]))/g, '');
    res = res.replace(/(?<!\x1b)\[(?:(?:\d+(?:[;:]\d*)*)m(?!\])|m(?![a-zA-Z0-9_\]/-]))/g, '');
    res = res.replace(/(?:\x00|0)\[K|\[K(?![a-zA-Z0-9_\]/-])/g, '');
    res = res.replace(/(?:\x00|0)\[H|\[H(?![a-zA-Z0-9_\]/-])/g, '');
    res = res.replace(/(?:\x00|0)?\[2J/g, '');
    // Strip all remaining ESC characters
    res = res.replace(/[\x1b\x9b\x9c\x9d]/g, '');
  }

  return res;
}

/**
 * Colorizes individual Unix ls -l permission characters (eza/lsd style)
 */
function renderUnixPermissions(permPart: string): React.ReactNode {
  const leadMatch = permPart.match(/^([ \t]*)(.*)$/);
  const leading = leadMatch ? leadMatch[1] : '';
  const perms = leadMatch ? leadMatch[2] : permPart;

  return (
    <>
      {leading}
      {Array.from(perms).map((ch, i) => {
        if (i === 0) {
          if (ch === 'd') return <span key={i} className="text-cyan-400 font-bold">{ch}</span>;
          if (ch === 'l') return <span key={i} className="text-purple-400 font-bold">{ch}</span>;
          if (ch === 'c' || ch === 'b' || ch === 's' || ch === 'p') {
            return <span key={i} className="text-amber-400 font-bold">{ch}</span>;
          }
          return <span key={i} className="text-slate-500">{ch}</span>;
        }
        if (ch === 'r') return <span key={i} className="text-amber-300">{ch}</span>;
        if (ch === 'w') return <span key={i} className="text-rose-400">{ch}</span>;
        if (ch === 'x' || ch === 's' || ch === 'S' || ch === 't' || ch === 'T') {
          return <span key={i} className="text-emerald-400 font-semibold">{ch}</span>;
        }
        if (ch === '@' || ch === '+' || ch === '.') {
          return <span key={i} className="text-sky-400">{ch}</span>;
        }
        return <span key={i} className="text-slate-600">{ch}</span>;
      })}
    </>
  );
}

/**
 * Parse lines with native ANSI escape color sequences (16-color, 256-color, 24-bit TrueColor,
 * background colors, inverse, bold, italic, underline, strikethrough) while preserving cross-line state
 * and enriching uncolored prefix/suffix spans (e.g. `ls -l --color=always` permissions/sizes/dates).
 */
function parseAnsiLine(
  rawLine: string,
  state: AnsiState,
  theme: ThemeConfig,
  isSwitch: boolean
): React.ReactNode[] | null {
  const line = stripTerminalEscapes(rawLine, true);
  const hasEscape = line.includes('\x1b[');
  const inheritedStyle = hasActiveAnsiStyle(state);

  if (!hasEscape && !inheritedStyle) return null;

  // If there are no printable visible characters at all, still advance state and return null
  const visible = stripTerminalEscapes(line, false).trim();
  if (!visible) {
    if (hasEscape) {
      const scanRegex = /\x1b\[([0-9;:]*)m/g;
      let m: RegExpExecArray | null;
      while ((m = scanRegex.exec(line)) !== null) {
        applySgrSequence(m[1], state, theme);
      }
    }
    return null;
  }

  // Hybrid enhancement: Linux `ls -l --color=always` only wraps the filename in ANSI codes,
  // leaving permissions, links, owner, size, and date completely uncolored.
  // Colorize the structured left columns while preserving the native ANSI-styled filename!
  if (!inheritedStyle) {
    const lsAnsiPrefix = line.match(
      /^([ \t]*[dlcbsp-][rwxstST-]{9}[.+@]?)([ \t]+\d+[ \t]+\S+[ \t]+\S+[ \t]+)([0-9.,]+[KMGTPB]?[ \t]+)(\S+[ \t]+\S+[ \t]+\S+[ \t]+)(.*)$/
    );
    if (lsAnsiPrefix && lsAnsiPrefix[5].includes('\x1b[')) {
      const [, permPart, ownerPart, sizePart, datePart, ansiNamePart] = lsAnsiPrefix;
      const nameNodes = parseAnsiSegments(ansiNamePart, state, theme, false, isSwitch);
      return [
        <React.Fragment key="ls-perm">{renderUnixPermissions(permPart)}</React.Fragment>,
        <span key="ls-owner" className="text-slate-400">{ownerPart}</span>,
        <span key="ls-size" className="text-amber-300 font-medium">{sizePart}</span>,
        <span key="ls-date" className="text-slate-400">{datePart}</span>,
        ...nameNodes,
      ];
    }
  }

  const elements = parseAnsiSegments(line, state, theme, true, isSwitch);
  return elements.length > 0 ? elements : null;
}

function parseAnsiSegments(
  line: string,
  state: AnsiState,
  theme: ThemeConfig,
  enrichUnstyled: boolean,
  isSwitch: boolean
): React.ReactNode[] {
  const regex = /\x1b\[([0-9;:]*)m/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const elements: React.ReactNode[] = [];

  const pushSegment = (segment: string) => {
    if (!segment) return;
    const { className, style, hasExplicitColor } = buildAnsiSpanProps(state, theme);
    if (!hasExplicitColor && enrichUnstyled && !state.dim && !state.italic) {
      elements.push(
        <span key={elements.length} className={className || undefined}>
          {colorizeTokensInline(segment, isSwitch)}
        </span>
      );
    } else {
      elements.push(
        <span key={elements.length} className={className || undefined} style={style}>
          {renderAnsiSegmentWithLinks(segment)}
        </span>
      );
    }
  };

  while ((match = regex.exec(line)) !== null) {
    pushSegment(line.slice(lastIndex, match.index));
    applySgrSequence(match[1], state, theme);
    lastIndex = regex.lastIndex;
  }

  pushSegment(line.slice(lastIndex));
  return elements;
}

// ============================================================================
// Rich Inline Semantic Token Colorizer (100% alignment-preserving)
// ============================================================================

const INLINE_TOKEN_REGEX =
  /(\b\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\b|(?:https?|ssh|ftp|wss?):\/\/[^\s"'<>()]+|\b(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\b|\b(?:[0-9a-fA-F]{4}-){2}[0-9a-fA-F]{4}\b|\b(?:[0-9a-fA-F]{4}\.){2}[0-9a-fA-F]{4}\b|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?\b|\b(?:(?:Ten-|Forty-|Hundred-)?GigabitEthernet|FastEthernet|Ethernet|Vlan-interface|Bridge-Aggregation|Route-Aggregation|Port-channel|LoopBack|Tunnel|Null|XGE|GE|Eth|Vlan|eth|ens|enp|eno|wlan|wlp|docker|br-|veth)[A-Za-z0-9./_-]*\d\b|\bHTTP\/[0-9.]+\s+[1-5]\d{2}\b|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b(?=\s+\/)|\b(?:LISTEN|LISTENING|ESTABLISHED|ESTAB|CONNECTED|RUNNING|ACTIVE|OK|PASS|PASSED|SUCCESS|SUCCEEDED|ONLINE|HEALTHY|READY|COMPLETED|ENABLED|PERMIT|LOWER_UP|UP)\b|\b(?:TIME_WAIT|CLOSE_WAIT|SYN_SENT|SYN_RECV|FIN_WAIT1|FIN_WAIT2|UNCONN|WARNING|WARN|PENDING|RESTARTING|TERMINATING|DEGRADED|TIMEOUT|RETRY|DEPRECATED|ADM)\b|\b(?:FATAL|CRITICAL|CRIT|PANIC|EMERG|ALERT|FAILED|FAIL|FAILURE|ERROR|ERR|EXCEPTION|DEAD|INACTIVE|REFUSED|UNREACHABLE|DISCONNECTED|CLOSED|DOWN|CRASHLOOPBACKOFF|IMAGEPULLBACKOFF|OOMKILLED|UNHEALTHY|NOTREADY|EVICTED|DENY|DENIED|DISABLED)\b|\b(?:INFO|NOTICE|DEBUG|TRACE|VERBOSE)\b|\b(?:tcp6?|udp6?|icmp6?|unix|raw|http|https|ssh|tls|ssl|dns|bgp|ospf|arp|vlan)\b|\b\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?\s?(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|ms|us|µs|ns)\b|\b\d+(?:\.\d+)?[KMGTPE](?=\s|$|\/)|"(?:\\.|[^"\\]){1,120}"|(?:^|(?<=\s|\(|\[|=))(?:\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+|~\/[a-zA-Z0-9._/-]+|\.\.?\/[a-zA-Z0-9._/-]+|[A-Za-z]:\\[^\s"'<>|]+)|[✓✔✗✘⚠])/g;

const POSITIVE_WORDS = new Set([
  'LISTEN', 'LISTENING', 'ESTABLISHED', 'ESTAB', 'CONNECTED', 'RUNNING', 'ACTIVE',
  'OK', 'PASS', 'PASSED', 'SUCCESS', 'SUCCEEDED', 'ONLINE', 'HEALTHY', 'READY',
  'COMPLETED', 'ENABLED', 'PERMIT', 'LOWER_UP', 'UP',
]);

const WARNING_WORDS = new Set([
  'TIME_WAIT', 'CLOSE_WAIT', 'SYN_SENT', 'SYN_RECV', 'FIN_WAIT1', 'FIN_WAIT2',
  'UNCONN', 'WARNING', 'WARN', 'PENDING', 'RESTARTING', 'TERMINATING', 'DEGRADED',
  'TIMEOUT', 'RETRY', 'DEPRECATED', 'ADM',
]);

const ERROR_WORDS = new Set([
  'FATAL', 'CRITICAL', 'CRIT', 'PANIC', 'EMERG', 'ALERT', 'FAILED', 'FAIL',
  'FAILURE', 'ERROR', 'ERR', 'EXCEPTION', 'DEAD', 'INACTIVE', 'REFUSED',
  'UNREACHABLE', 'DISCONNECTED', 'CLOSED', 'DOWN', 'CRASHLOOPBACKOFF',
  'IMAGEPULLBACKOFF', 'OOMKILLED', 'UNHEALTHY', 'NOTREADY', 'EVICTED', 'DENY',
  'DENIED', 'DISABLED',
]);

const PROTOCOL_WORDS = new Set([
  'tcp', 'tcp6', 'udp', 'udp6', 'icmp', 'icmp6', 'unix', 'raw', 'http', 'https',
  'ssh', 'tls', 'ssl', 'dns', 'bgp', 'ospf', 'arp', 'vlan',
]);

/**
 * Tokenize and colorize ops keywords, timestamps, network states, IPs, MACs, interfaces,
 * HTTP status/methods, file paths, sizes, and percentages while 100% preserving spacing & alignment.
 */
function colorizeTokensInline(line: string, isSwitch: boolean = false): React.ReactNode {
  if (!line) return ' ';

  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  INLINE_TOKEN_REGEX.lastIndex = 0;
  while ((match = INLINE_TOKEN_REGEX.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }

    const part = match[0];
    const key = tokenIdx++;
    const upper = part.toUpperCase();

    if (part === '✓' || part === '✔') {
      nodes.push(<span key={key} className="text-emerald-400 font-bold">{part}</span>);
    } else if (part === '✗' || part === '✘') {
      nodes.push(<span key={key} className="text-rose-400 font-bold">{part}</span>);
    } else if (part === '⚠') {
      nodes.push(<span key={key} className="text-amber-400 font-bold">{part}</span>);
    } else if (/^\d{4}[-/]\d{2}[-/]\d{2}[T ]/.test(part) || /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d/.test(part)) {
      nodes.push(<span key={key} className="text-slate-400">{part}</span>);
    } else if (/^(?:https?|ssh|ftp|wss?):\/\//i.test(part)) {
      nodes.push(renderTerminalLinkToken(part, key));
    } else if (/^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$|^(?:[0-9a-fA-F]{4}[-.]){2}[0-9a-fA-F]{4}$/.test(part)) {
      nodes.push(<span key={key} className="text-purple-300 font-medium">{part}</span>);
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?$/.test(part)) {
      const sepIdx = part.search(/[:/]/);
      if (sepIdx !== -1) {
        nodes.push(
          <React.Fragment key={key}>
            <span className="text-sky-300 font-medium">{part.slice(0, sepIdx)}</span>
            <span className="text-cyan-400 font-semibold">{part.slice(sepIdx)}</span>
          </React.Fragment>
        );
      } else {
        nodes.push(<span key={key} className="text-sky-300 font-medium">{part}</span>);
      }
    } else if (/^HTTP\/[0-9.]+\s+([1-5]\d{2})$/i.test(part)) {
      const code = parseInt(part.slice(-3), 10);
      const cls =
        code >= 500
          ? 'text-rose-400 font-bold'
          : code >= 400
          ? 'text-amber-400 font-semibold'
          : code >= 300
          ? 'text-cyan-300 font-medium'
          : 'text-emerald-400 font-semibold';
      nodes.push(<span key={key} className={cls}>{part}</span>);
    } else if (upper === 'GET') {
      nodes.push(<span key={key} className="text-sky-400 font-semibold">{part}</span>);
    } else if (upper === 'POST') {
      nodes.push(<span key={key} className="text-emerald-400 font-semibold">{part}</span>);
    } else if (upper === 'PUT' || upper === 'PATCH') {
      nodes.push(<span key={key} className="text-amber-400 font-semibold">{part}</span>);
    } else if (upper === 'DELETE') {
      nodes.push(<span key={key} className="text-rose-400 font-semibold">{part}</span>);
    } else if (upper === 'HEAD' || upper === 'OPTIONS') {
      nodes.push(<span key={key} className="text-purple-300 font-semibold">{part}</span>);
    } else if (POSITIVE_WORDS.has(upper)) {
      // Avoid coloring casual lowercase "up" in English sentences unless uppercase or switch mode
      if (upper === 'UP' && part !== 'UP' && !isSwitch) {
        nodes.push(part);
      } else {
        nodes.push(<span key={key} className="text-emerald-400 font-semibold">{part}</span>);
      }
    } else if (WARNING_WORDS.has(upper)) {
      if (upper === 'ADM' && part !== 'ADM' && !isSwitch) {
        nodes.push(part);
      } else {
        nodes.push(<span key={key} className="text-amber-400 font-semibold">{part}</span>);
      }
    } else if (ERROR_WORDS.has(upper)) {
      if (upper === 'DOWN' && part !== 'DOWN' && !isSwitch) {
        nodes.push(part);
      } else if (upper === 'FATAL' || upper === 'PANIC' || upper === 'CRITICAL' || upper === 'CRIT') {
        nodes.push(
          <span key={key} className="text-rose-300 font-bold bg-rose-500/20 px-1 rounded-[2px]">
            {part}
          </span>
        );
      } else {
        nodes.push(<span key={key} className="text-rose-400 font-semibold">{part}</span>);
      }
    } else if (upper === 'INFO' || upper === 'NOTICE') {
      nodes.push(<span key={key} className="text-sky-400 font-semibold">{part}</span>);
    } else if (upper === 'DEBUG' || upper === 'TRACE' || upper === 'VERBOSE') {
      nodes.push(<span key={key} className="text-purple-400 font-medium">{part}</span>);
    } else if (/^\d+(?:\.\d+)?%$/.test(part)) {
      const val = parseFloat(part);
      const pctColor =
        val >= 85
          ? 'text-rose-400 font-bold'
          : val >= 70
          ? 'text-amber-400 font-semibold'
          : 'text-emerald-400 font-medium';
      nodes.push(<span key={key} className={pctColor}>{part}</span>);
    } else if (/^\d+(?:\.\d+)?\s?(?:ms|us|µs|ns)$/i.test(part)) {
      nodes.push(<span key={key} className="text-teal-300 font-medium">{part}</span>);
    } else if (/^\d+(?:\.\d+)?\s?(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|[KMGTPE])$/i.test(part)) {
      nodes.push(<span key={key} className="text-amber-300 font-medium">{part}</span>);
    } else if (part.startsWith('"') && part.endsWith('"')) {
      nodes.push(<span key={key} className="text-emerald-300">{part}</span>);
    } else if (/^(?:\/|~\/|\.\.?\/|[A-Za-z]:\\)/.test(part)) {
      nodes.push(<span key={key} className="text-teal-300">{part}</span>);
    } else if (PROTOCOL_WORDS.has(part.toLowerCase())) {
      nodes.push(<span key={key} className="text-purple-300 font-medium">{part}</span>);
    } else if (/^(?:(?:Ten-|Forty-|Hundred-)?GigabitEthernet|FastEthernet|Ethernet|Vlan-interface|Bridge-Aggregation|Route-Aggregation|Port-channel|LoopBack|Tunnel|Null|XGE|GE|Eth|Vlan|eth|ens|enp|eno|wlan|wlp|docker|br-|veth)/i.test(part)) {
      nodes.push(<span key={key} className="text-cyan-300 font-semibold">{part}</span>);
    } else {
      nodes.push(part);
    }

    lastIdx = INLINE_TOKEN_REGEX.lastIndex;
  }

  if (lastIdx === 0) {
    return line;
  }
  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

// ============================================================================
// Structured Line Renderers (JSON, Diff, Switch CLI, Plain ls, Key-Value)
// ============================================================================

function colorizeJsonLine(line: string): React.ReactNode {
  const tokenRegex =
    /("(?:\\.|[^"\\])*"\s*:|"(?:\\.|[^"\\])*"|\b(?:true|false)\b|\bnull\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|[{}[\],:])/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) nodes.push(line.slice(lastIdx, match.index));
    const tok = match[0];
    const k = idx++;

    if (tok.startsWith('"') && tok.trimEnd().endsWith(':')) {
      const colonPos = tok.lastIndexOf(':');
      nodes.push(
        <React.Fragment key={k}>
          <span className="text-sky-300 font-medium">{tok.slice(0, colonPos)}</span>
          <span className="text-slate-400">{tok.slice(colonPos)}</span>
        </React.Fragment>
      );
    } else if (tok.startsWith('"')) {
      nodes.push(<span key={k} className="text-emerald-300">{tok}</span>);
    } else if (tok === 'true' || tok === 'false') {
      nodes.push(<span key={k} className="text-purple-400 font-semibold">{tok}</span>);
    } else if (tok === 'null') {
      nodes.push(<span key={k} className="text-rose-400 italic">{tok}</span>);
    } else if (/^-?\d/.test(tok)) {
      nodes.push(<span key={k} className="text-amber-300">{tok}</span>);
    } else {
      nodes.push(<span key={k} className="text-slate-400">{tok}</span>);
    }
    lastIdx = tokenRegex.lastIndex;
  }

  if (lastIdx < line.length) nodes.push(line.slice(lastIdx));
  return nodes;
}

function colorizeMultiColumnLsLine(line: string): React.ReactNode {
  const parts = line.split(/([ \t]+)/);
  return parts.map((part, idx) => {
    if (!part || /^[ \t]+$/.test(part)) {
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    }
    return (
      <span key={idx} className={getFileNameColor(part)}>
        {part}
      </span>
    );
  });
}

function colorizeSwitchConfigLine(line: string, index: number, noWrap: boolean = false): React.ReactNode | null {
  const trimmed = line.trim();

  // Switch section separator `#` or `!` or comment
  if (trimmed === '#' || trimmed === '!' || trimmed.startsWith('# ') || trimmed.startsWith('! ')) {
    return (
      <div key={index} className={lineClass(noWrap, 'text-slate-500 italic leading-4 font-mono select-text')}>
        {line}
      </div>
    );
  }

  // `interface GigabitEthernet1/0/1` / `vlan 10` / `acl number 2000` / `sysname SW1`
  const blockHead = line.match(
    /^([ \t]*)(interface|vlan|acl|ospf|bgp|isis|rip|vrrp|stp|lldp|sysname|hostname|router|ip\s+route-static|ip\s+route|local-user|aaa|line\s+vty|user-interface)\b(.*)$/i
  );
  if (blockHead) {
    return (
      <div key={index} className={lineClass(noWrap, 'leading-4 font-mono select-text')}>
        <span>{blockHead[1]}</span>
        <span className="text-purple-300 font-semibold">{blockHead[2]}</span>
        <span className="text-cyan-300 font-medium">{colorizeTokensInline(blockHead[3], true)}</span>
      </div>
    );
  }

  // `undo ...` / `no ...` / `shutdown`
  const undoMatch = line.match(/^([ \t]*)(undo|no)\b(.*)$/i);
  if (undoMatch) {
    return (
      <div key={index} className={lineClass(noWrap, 'leading-4 font-mono select-text')}>
        <span>{undoMatch[1]}</span>
        <span className="text-amber-400 font-semibold">{undoMatch[2]}</span>
        <span className="text-slate-300">{colorizeTokensInline(undoMatch[3], true)}</span>
      </div>
    );
  }
  if (/^\s*shutdown\s*$/i.test(line)) {
    return (
      <div key={index} className={lineClass(noWrap, 'text-rose-400 font-semibold leading-4 font-mono select-text')}>
        {line}
      </div>
    );
  }

  // `description ...`
  const descMatch = line.match(/^([ \t]*)(description)(\s+.*)$/i);
  if (descMatch) {
    return (
      <div key={index} className={lineClass(noWrap, 'leading-4 font-mono select-text')}>
        <span>{descMatch[1]}</span>
        <span className="text-sky-400 font-medium">{descMatch[2]}</span>
        <span className="text-indigo-300 italic">{descMatch[3]}</span>
      </div>
    );
  }

  // `ip address ...` / `port link-type ...` / `port access vlan ...` / `switchport ...`
  const cfgMatch = line.match(
    /^([ \t]*)(ip\s+address|port\s+link-type|port\s+access|port\s+trunk|port\s+default|switchport|rule|permit|deny|nat|dhcp|snmp-agent|ntp-service)\b(.*)$/i
  );
  if (cfgMatch) {
    const kwLower = cfgMatch[2].toLowerCase();
    const kwCls =
      kwLower === 'permit'
        ? 'text-emerald-400 font-semibold'
        : kwLower === 'deny'
        ? 'text-rose-400 font-semibold'
        : 'text-sky-400 font-medium';
    return (
      <div key={index} className={lineClass(noWrap, 'leading-4 font-mono select-text')}>
        <span>{cfgMatch[1]}</span>
        <span className={kwCls}>{cfgMatch[2]}</span>
        <span className="text-slate-200">{colorizeTokensInline(cfgMatch[3], true)}</span>
      </div>
    );
  }

  return null;
}

interface ColorizeContext {
  isSwitch: boolean;
  isDiffOutput: boolean;
  isPlainLsCommand: boolean;
  isJsonOutput: boolean;
  modernProgressBars: boolean;
  command: string;
  ansiState: AnsiState;
  theme: ThemeConfig;
  /** When true, lines keep their column layout (no soft wrapping; container scrolls horizontally) */
  noWrap: boolean;
  /** Zero-based line indices detected as SQL / database result table headers */
  sqlHeaderLines: Set<number>;
  /** True when the block looks like SQL / database CLI output (Oracle SQL*Plus, MySQL, psql, SQLite) */
  isSqlTableBlock: boolean;
}

const SQL_UNDERLINE_MULTI_RE = /^\s*(?:-{2,}|={2,})(?:[ \t]+(?:-{2,}|={2,}))+\s*$/;
const SQL_UNDERLINE_SINGLE_RE = /^\s*-{3,}\s*$/;
const PSQL_SEP_RE = /^\s*-{2,}(?:\+-{2,})+\s*$/;
const ASCII_BOX_BORDER_RE = /^\s*\+[-+=]{2,}\+\s*$/;
const UNICODE_BOX_BORDER_RE = /^\s*[┌├└][─┬┼┴]+[┐┤┘]\s*$/;
const SQL_RESULT_FOOTER_RE =
  /^\s*(?:(?:\d+|no)\s+rows?\s+(?:selected|created|updated|deleted|merged|affected)\.?|(?:\d+\s+)?rows?\s+in\s+set\b|Empty\s+set\b|\(\d+\s+rows?\)|Query\s+OK,|PL\/SQL\s+procedure\s+successfully\s+completed\.?|Table\s+(?:created|altered|dropped|truncated)\.?|View\s+(?:created|dropped)\.?|Index\s+(?:created|dropped)\.?|Commit\s+complete\.?|Rollback\s+complete\.?|Database\s+changed|Elapsed:\s+\d{2}:\d{2}:\d{2})/i;
const DB_ERROR_LINE_RE =
  /^\s*((?:ORA|SP2|PLS|TNS|RMAN|IMP|EXP|LRM|DRG)-\d+:|ERROR\s+\d+\s+\([0-9A-Z]+\):|(?:Parse|Runtime)\s+error\s+near\s+line\s+\d+:|\(error\)\s+[A-Z]+)/i;

/**
 * Pre-scans a rendered output block to identify SQL / DB result table header rows
 * (SQL*Plus / SQL Server underlined headers, psql `---+---` headers, MySQL / SQLite `+---+` box headers)
 * so both headers and data cells get semantic syntax colorization without breaking alignment.
 */
function analyzeSqlTableContext(lines: string[]): { sqlHeaderLines: Set<number>; isSqlTableBlock: boolean } {
  const sqlHeaderLines = new Set<number>();
  let hasSqlFooterOrError = false;
  const plainLines = lines.map((l) => stripTerminalEscapes(l, false));

  for (let i = 0; i < plainLines.length; i++) {
    const cur = plainLines[i];
    const next = i + 1 < plainLines.length ? plainLines[i + 1] : '';
    const prev = i > 0 ? plainLines[i - 1] : '';

    if (SQL_RESULT_FOOTER_RE.test(cur) || DB_ERROR_LINE_RE.test(cur)) {
      hasSqlFooterOrError = true;
    }

    if (!cur.trim()) continue;

    // 1. Oracle SQL*Plus / SQL Server underlined header: header line followed by `---- ----`
    if (SQL_UNDERLINE_MULTI_RE.test(next) || PSQL_SEP_RE.test(next)) {
      sqlHeaderLines.add(i);
      continue;
    }
    // Single-column SQL*Plus header (e.g. `INSTANCE_NAME` followed by `----------------`)
    if (
      SQL_UNDERLINE_SINGLE_RE.test(next) &&
      !/^\s*[-=+─━]/.test(cur) &&
      cur.trim().length <= 64 &&
      !/[.!?]$/.test(cur.trim())
    ) {
      sqlHeaderLines.add(i);
      continue;
    }
    // 2. MySQL / SQLite box header: `| col1 | col2 |` framed by `+---+---+` or `┌─┬─┐` / `├─┼─┤`
    const trimmed = cur.trim();
    if (
      ((trimmed.startsWith('|') && trimmed.endsWith('|')) ||
        (trimmed.startsWith('│') && trimmed.endsWith('│'))) &&
      (ASCII_BOX_BORDER_RE.test(prev) || UNICODE_BOX_BORDER_RE.test(prev)) &&
      (ASCII_BOX_BORDER_RE.test(next) || UNICODE_BOX_BORDER_RE.test(next))
    ) {
      sqlHeaderLines.add(i);
    }
  }

  return {
    sqlHeaderLines,
    isSqlTableBlock: sqlHeaderLines.size > 0 || hasSqlFooterOrError,
  };
}

const SQL_CELL_POSITIVE = new Set([
  'YES', 'TRUE', 'OPEN', 'VALID', 'ACTIVE', 'ONLINE', 'ENABLED', 'MOUNTED', 'AVAILABLE',
  'APPLIED', 'PRIMARY', 'CURRENT', 'OK', 'NORMAL', 'SUCCESS', 'SUCCEEDED', 'READY',
]);
const SQL_CELL_WARNING = new Set([
  'INACTIVE', 'STALE', 'STANDBY', 'PENDING', 'WARNING', 'WARN', 'UNUSED', 'SUSPENDED', 'ARCHIVED',
]);
const SQL_CELL_ERROR = new Set([
  'NO', 'FALSE', 'OFFLINE', 'DISABLED', 'EXPIRED', 'LOCKED', 'UNAVAILABLE',
  'INVALID', 'ERROR', 'FAILED', 'FAIL', 'BROKEN', 'CORRUPT', 'KILLED', 'DELETED', 'CRASHED', 'FATAL',
]);
const SQL_ROW_TOKEN_REGEX =
  /([|│]|\b\d{4}[-/]\d{2}[-/]\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b|\b\d{1,2}-(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)-\d{2,4}\b|(?:https?|ssh|ftp|wss?):\/\/[^\s"'<>()]+|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?\b|<NULL>|\(null\)|\(nil\)|\bNULL\b|\b\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?\s?(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|ms|us|µs|ns)\b|(?:^|(?<=\s|\||│))-?\d+(?:\.\d+)?(?=\s|$|\||│|[,;])|\b(?:YES|NO|TRUE|FALSE|OPEN|VALID|INVALID|ACTIVE|INACTIVE|ONLINE|OFFLINE|ENABLED|DISABLED|MOUNTED|AVAILABLE|UNAVAILABLE|APPLIED|PRIMARY|STANDBY|CURRENT|EXPIRED|LOCKED|STALE|PENDING|UNUSED|SUSPENDED|ARCHIVED|NORMAL|OK|ERROR|FAILED|FAIL|BROKEN|CORRUPT|KILLED|DELETED|CRASHED|FATAL|WARNING|WARN|SUCCESS|SUCCEEDED|READY)\b|(?:^|(?<=\s|\||│))(?:\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+|[A-Za-z]:\\[^\s"'<>|]+))/gi;

/**
 * Alignment-preserving semantic colorizer for SQL/DB table data rows.
 * Never adds padding/margin or changes character counts so monospace columns stay strictly aligned.
 */
function colorizeSqlTableRow(line: string, isLight: boolean): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;
  SQL_ROW_TOKEN_REGEX.lastIndex = 0;

  while ((match = SQL_ROW_TOKEN_REGEX.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    const k = idx++;
    const upper = tok.toUpperCase();

    if (tok === '|' || tok === '│') {
      nodes.push(<span key={k} className={isLight ? 'text-slate-400' : 'text-slate-600'}>{tok}</span>);
    } else if (upper === 'NULL' || upper === '<NULL>' || upper === '(NULL)' || upper === '(NIL)') {
      nodes.push(<span key={k} className="text-slate-500 italic">{tok}</span>);
    } else if (SQL_CELL_ERROR.has(upper)) {
      nodes.push(<span key={k} className={isLight ? 'text-rose-600 font-semibold' : 'text-rose-400 font-semibold'}>{tok}</span>);
    } else if (SQL_CELL_POSITIVE.has(upper)) {
      nodes.push(<span key={k} className={isLight ? 'text-emerald-600 font-medium' : 'text-emerald-400 font-medium'}>{tok}</span>);
    } else if (SQL_CELL_WARNING.has(upper)) {
      nodes.push(<span key={k} className={isLight ? 'text-amber-600 font-medium' : 'text-amber-400 font-medium'}>{tok}</span>);
    } else if (
      /^\d{4}[-/]\d{2}[-/]\d{2}/.test(tok) ||
      /^\d{1,2}-(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)-\d{2,4}$/i.test(tok)
    ) {
      nodes.push(<span key={k} className={isLight ? 'text-sky-600' : 'text-sky-300'}>{tok}</span>);
    } else if (/^(?:https?|ssh|ftp|wss?):\/\//i.test(tok)) {
      nodes.push(renderTerminalLinkToken(tok, k));
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?$/.test(tok)) {
      nodes.push(<span key={k} className={isLight ? 'text-sky-600 font-medium' : 'text-sky-300 font-medium'}>{tok}</span>);
    } else if (/^\d+(?:\.\d+)?%$/.test(tok)) {
      const val = parseFloat(tok);
      const cls = val >= 85 ? 'text-rose-400 font-bold' : val >= 70 ? 'text-amber-400 font-semibold' : 'text-emerald-400 font-medium';
      nodes.push(<span key={k} className={cls}>{tok}</span>);
    } else if (/^\d+(?:\.\d+)?\s?(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|ms|us|µs|ns)$/i.test(tok)) {
      nodes.push(<span key={k} className={isLight ? 'text-teal-600 font-medium' : 'text-teal-300 font-medium'}>{tok}</span>);
    } else if (/^(?:\/|[A-Za-z]:\\)/.test(tok)) {
      nodes.push(<span key={k} className={isLight ? 'text-teal-600' : 'text-teal-300'}>{tok}</span>);
    } else if (/^-?\d+(?:\.\d+)?$/.test(tok)) {
      nodes.push(<span key={k} className={isLight ? 'text-amber-600' : 'text-amber-300'}>{tok}</span>);
    } else {
      nodes.push(tok);
    }
    lastIdx = SQL_ROW_TOKEN_REGEX.lastIndex;
  }

  if (lastIdx === 0) return line;
  if (lastIdx < line.length) nodes.push(line.slice(lastIdx));
  return nodes;
}

function colorizeSqlHeaderRow(line: string, isLight: boolean): React.ReactNode {
  const parts = line.split(/([|│])/);
  return parts.map((p, idx) =>
    p === '|' || p === '│' ? (
      <span key={idx} className={isLight ? 'text-slate-400 font-normal' : 'text-slate-600 font-normal'}>
        {p}
      </span>
    ) : (
      <React.Fragment key={idx}>{p}</React.Fragment>
    )
  );
}

function colorizeSqlFooterLine(line: string, isLight: boolean): React.ReactNode {
  const parts = line.split(/(\b\d+(?:\.\d+)?\b|\(\d+(?:\.\d+)?\s*(?:sec|ms|s)\)|\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b|\bQuery OK\b|\bsuccessfully completed\b|\bCommit complete\b|\bDatabase changed\b|\bno rows selected\b|\bEmpty set\b)/gi);
  return parts.map((p, i) => {
    if (!p) return null;
    if (/^(?:Query OK|successfully completed|Commit complete|Database changed)$/i.test(p)) {
      return <span key={i} className={isLight ? 'text-emerald-600 font-semibold' : 'text-emerald-400 font-semibold'}>{p}</span>;
    }
    if (/^(?:no rows selected|Empty set)$/i.test(p)) {
      return <span key={i} className="text-slate-400 italic">{p}</span>;
    }
    if (/^\(\d+(?:\.\d+)?\s*(?:sec|ms|s)\)$|^\d{2}:\d{2}:\d{2}/i.test(p)) {
      return <span key={i} className={isLight ? 'text-teal-600 font-medium' : 'text-teal-300 font-medium'}>{p}</span>;
    }
    if (/^\d+(?:\.\d+)?$/.test(p)) {
      return <span key={i} className={isLight ? 'text-emerald-600 font-semibold' : 'text-emerald-400 font-semibold'}>{p}</span>;
    }
    return <React.Fragment key={i}>{p}</React.Fragment>;
  });
}

/**
 * Builds the className of a single rendered output line, applying the wrap policy in one place.
 * - wrap:   `whitespace-pre-wrap break-all` (soft-wraps long lines anywhere)
 * - nowrap: `whitespace-pre` (preserves column alignment; parent container scrolls horizontally)
 */
function lineClass(noWrap: boolean, base: string): string {
  return noWrap ? `${base} whitespace-pre` : `${base} whitespace-pre-wrap break-all`;
}

// ============================================================================
// CJK / Emoji cell-width alignment
// ============================================================================

/** Maximum number of wide characters merged into one fixed-width span (keeps soft wrapping possible) */
const MAX_WIDE_RUN = 8;

/** Cheap pre-check: does the text possibly contain any double-width characters? */
const MAYBE_WIDE_REGEX =
  /[\u1100-\u115f\u231a-\u232a\u23e9-\u23f3\u25fd-\u27bf\u2b1b-\u2b55\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff00-\uffe6\ud800-\udbff]/;

/**
 * Splits a text segment into narrow text and fixed-width spans of consecutive wide characters,
 * so that every wide character occupies exactly 2 terminal cells (2ch) regardless of the fallback
 * CJK font metrics. The original characters are kept verbatim, so selection/copy is unchanged.
 * Returns the original string when no wide characters are present.
 */
function splitWideRuns(text: string): React.ReactNode {
  if (!text || !MAYBE_WIDE_REGEX.test(text)) return text;

  const parts: React.ReactNode[] = [];
  let narrow = '';
  let wide = '';
  let wideCount = 0;
  let found = false;

  const flushWide = () => {
    if (!wide) return;
    parts.push(
      <span
        key={parts.length}
        className="ait-wide"
        style={{
          display: 'inline-block',
          width: `${2 * wideCount}ch`,
          textAlign: 'left',
          whiteSpace: 'pre',
        }}
      >
        {wide}
      </span>
    );
    wide = '';
    wideCount = 0;
  };

  for (const ch of text) {
    const w = charCellWidth(ch.codePointAt(0) as number);
    if (w === 2) {
      found = true;
      if (narrow) {
        parts.push(narrow);
        narrow = '';
      }
      if (wideCount >= MAX_WIDE_RUN) flushWide();
      wide += ch;
      wideCount++;
    } else if (w === 0 && wide) {
      // Zero-width combining marks / joiners / variation selectors stay attached to the wide run
      wide += ch;
    } else {
      flushWide();
      narrow += ch;
    }
  }
  flushWide();
  if (narrow) parts.push(narrow);

  return found ? parts : text;
}

/**
 * Recursively applies wide-character cell alignment to every text node of a rendered line.
 * Only host elements (span/div/...) and fragments are traversed; unchanged subtrees are returned
 * as-is so React can reuse them.
 */
function applyWideCellAlignment(node: React.ReactNode): React.ReactNode {
  if (typeof node === 'string') return splitWideRuns(node);
  if (Array.isArray(node)) {
    let changed = false;
    const out = node.map((child) => {
      const next = applyWideCellAlignment(child);
      if (next !== child) changed = true;
      return next;
    });
    return changed ? out : node;
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<{ children?: React.ReactNode; className?: string }>;
    if (typeof el.type !== 'string' && el.type !== React.Fragment) return node;
    if (el.props.className === 'ait-wide') return node;
    const children = el.props.children;
    if (children === undefined || children === null || typeof children === 'boolean') return node;
    const next = applyWideCellAlignment(children);
    if (next === children) return node;
    // Spread arrays as variadic children so React treats them as static children (no key warnings)
    return Array.isArray(next)
      ? React.cloneElement(el, undefined, ...next)
      : React.cloneElement(el, undefined, next);
  }
  return node;
}

function renderModernProgressBar(
  parsed: ParsedProgressBarLine,
  index: number,
  isLight: boolean
): React.ReactNode {
  const fillGradient =
    parsed.tone === 'emerald'
      ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
      : parsed.tone === 'indigo'
        ? 'bg-gradient-to-r from-indigo-500 to-sky-400'
        : parsed.tone === 'amber'
          ? 'bg-gradient-to-r from-amber-500 to-yellow-400'
          : 'bg-gradient-to-r from-indigo-500 via-sky-500 to-cyan-400';

  const pctColor =
    parsed.tone === 'emerald'
      ? isLight
        ? 'text-emerald-600'
        : 'text-emerald-400'
      : parsed.tone === 'indigo'
        ? isLight
          ? 'text-indigo-600'
          : 'text-indigo-300'
        : isLight
          ? 'text-sky-600'
          : 'text-cyan-300';

  const pctDisplay =
    parsed.percent === null
      ? null
      : Number.isInteger(parsed.percent)
        ? `${parsed.percent}%`
        : `${parsed.percent.toFixed(1)}%`;

  return (
    <div
      key={index}
      className="h-4 flex items-center gap-2.5 font-mono text-xs leading-4 max-w-[720px] select-text"
    >
      {parsed.label && (
        <span
          className={`truncate max-w-[260px] flex-shrink-0 font-medium ${
            isLight ? 'text-slate-700' : 'text-slate-200'
          }`}
          title={parsed.label}
        >
          {parsed.label}
        </span>
      )}
      <div
        className={`relative flex-1 min-w-[120px] h-2 rounded-full overflow-hidden border ${
          isLight
            ? 'bg-slate-200/90 border-slate-300/80'
            : 'bg-slate-800/90 border-slate-700/80'
        }`}
      >
        {parsed.indeterminate ? (
          <div className="h-full w-2/5 rounded-full bg-gradient-to-r from-indigo-500 via-sky-400 to-cyan-400 animate-pulse" />
        ) : (
          <div
            className={`h-full rounded-full transition-all duration-150 ${fillGradient}`}
            style={{ width: `${Math.max(0, Math.min(100, parsed.percent ?? 0))}%` }}
          />
        )}
      </div>
      {pctDisplay !== null && (
        <span className={`w-12 text-right font-semibold tabular-nums flex-shrink-0 ${pctColor}`}>
          {pctDisplay}
        </span>
      )}
      {parsed.meta && (
        <span
          className={`text-[11px] tabular-nums truncate flex-shrink-0 max-w-[260px] ${
            isLight ? 'text-slate-500' : 'text-slate-400'
          }`}
          title={parsed.meta}
        >
          {parsed.meta}
        </span>
      )}
    </div>
  );
}

/**
 * Format single line general terminal output (100% preserves original spaces and alignment)
 */
function colorizeLine(line: string, index: number, ctx: ColorizeContext): React.ReactNode {
  let node: React.ReactNode;
  try {
    node = colorizeLineInner(line, index, ctx);
  } catch (_e) {
    const clean = stripTerminalEscapes(line, false);
    if (!clean.trim() && line.trim()) return null;
    node = (
      <div key={index} className={lineClass(ctx.noWrap, 'text-slate-200 leading-4 font-mono select-text')}>
        {clean}
      </div>
    );
  }
  // Central CJK/emoji alignment pass: apply strictly in tabular/nowrap blocks so fixed-column
  // borders stay aligned without inserting artificial gaps into normal wrapped CJK prose.
  if (node && ctx.noWrap && MAYBE_WIDE_REGEX.test(line)) {
    try {
      return applyWideCellAlignment(node);
    } catch (_e) {
      return node;
    }
  }
  return node;
}

function colorizeLineInner(rawLine: string, index: number, ctx: ColorizeContext): React.ReactNode {
  // If line has no visible printable text, or is solely a stray reset token [m / [0m
  const cleanLine = stripTerminalEscapes(rawLine, false).trim();
  if (!cleanLine || cleanLine === '[m' || cleanLine === '[0m') {
    if (rawLine.trim() !== '') {
      // Advance ANSI state if escape codes were present, then suppress phantom line
      const withEsc = stripTerminalEscapes(rawLine, true);
      if (withEsc.includes('\x1b[')) {
        const scanRegex = /\x1b\[([0-9;:]*)m/g;
        let m: RegExpExecArray | null;
        while ((m = scanRegex.exec(withEsc)) !== null) {
          applySgrSequence(m[1], ctx.ansiState, ctx.theme);
        }
      }
      return null;
    }
  }

  // 0. Network switch pagination pause indicator (check FIRST so ANSI styling sequences don't bypass pager detection)
  if (isPagerMarker(cleanLine)) {
    return (
      <div key={index} className="leading-4 font-mono select-none my-1">
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-bold bg-cyan-950/90 text-cyan-300 border border-cyan-500/50 shadow-[0_0_8px_rgba(6,182,212,0.35)] tracking-wider">
          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
          <span>---- More ----</span>
        </span>
      </div>
    );
  }

  // 0.05 Strict modern graphical progress bar rendering (preserves ANSI SGR state for subsequent lines)
  if (ctx.modernProgressBars && !ctx.isSwitch) {
    const plainForProgress = stripTerminalEscapes(rawLine, false);
    const parsedBar = parseStrictProgressBarLine(plainForProgress, ctx.command);
    if (parsedBar) {
      // Advance cross-line ANSI SGR state if the raw progress line contained escape codes
      const withEsc = stripTerminalEscapes(rawLine, true);
      if (withEsc.includes('\x1b[')) {
        const scanRegex = /\x1b\[([0-9;:]*)m/g;
        let m: RegExpExecArray | null;
        while ((m = scanRegex.exec(withEsc)) !== null) {
          applySgrSequence(m[1], ctx.ansiState, ctx.theme);
        }
      }
      return renderModernProgressBar(parsedBar, index, Boolean(ctx.theme.isLight));
    }
  }

  // 0.1 Native ANSI escape sequence parsing (supports 16/256/TrueColor, bg, bold, inverse, cross-line state)
  const ansiElements = parseAnsiLine(rawLine, ctx.ansiState, ctx.theme, ctx.isSwitch);
  if (ansiElements) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        {ansiElements}
      </div>
    );
  }

  // Ensure line is completely cleaned of any non-printable or escape characters
  const line = stripTerminalEscapes(rawLine, false);
  if (!line.trim() && rawLine.trim()) {
    return null;
  }

  // 0.2 Empty or pure whitespace lines must match `leading-4` (16px) height so blank/text toggles never jitter
  if (!line || !line.trim()) {
    return <div key={index} className="h-4 font-mono select-text" />;
  }

  // 0.3 AI Audit Log Prefixes ([AI PROMPT], [AI PLAN], [AI REVIEW])
  const auditMatch = line.match(/^(\[[^\]]+\]\s*)?(\[(?:AI PROMPT|AI PLAN|AI REVIEW|COMMAND|OUTPUT)\])(.*)$/);
  if (auditMatch) {
    const [, tsPart, tag, rest] = auditMatch;
    const tagCls =
      tag === '[AI PROMPT]'
        ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40'
        : tag === '[AI PLAN]'
        ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
        : tag === '[AI REVIEW]'
        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
        : 'bg-slate-700/60 text-slate-300 border-slate-600/60';
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        {tsPart && <span className="text-slate-500">{tsPart}</span>}
        <span className={`px-1 py-0.2 rounded border text-[11px] font-semibold mr-1 ${tagCls}`}>{tag}</span>
        <span className="text-slate-200">{colorizeTokensInline(rest, ctx.isSwitch)}</span>
      </div>
    );
  }

  // 0.4 Unified Diff / Git Diff lines
  if (ctx.isDiffOutput || line.startsWith('diff --git ') || /^@@\s+-\d+/.test(line)) {
    if (line.startsWith('diff --git ') || line.startsWith('index ')) {
      return (
        <div key={index} className={lineClass(ctx.noWrap, 'text-cyan-300 font-semibold leading-4 font-mono select-text')}>
          {line}
        </div>
      );
    }
    if (line.startsWith('+++')) {
      return (
        <div key={index} className={lineClass(ctx.noWrap, 'text-emerald-300 font-bold leading-4 font-mono select-text')}>
          {line}
        </div>
      );
    }
    if (line.startsWith('---')) {
      return (
        <div key={index} className={lineClass(ctx.noWrap, 'text-rose-300 font-bold leading-4 font-mono select-text')}>
          {line}
        </div>
      );
    }
    if (/^@@\s+-\d+/.test(line)) {
      return (
        <div key={index} className={lineClass(ctx.noWrap, 'text-purple-300 font-semibold bg-purple-500/10 rounded-[2px] leading-4 font-mono select-text')}>
          {line}
        </div>
      );
    }
    if (ctx.isDiffOutput && line.startsWith('+')) {
      return (
        <div key={index} className={lineClass(ctx.noWrap, 'text-emerald-300 bg-emerald-500/10 rounded-[2px] leading-4 font-mono select-text')}>
          {line}
        </div>
      );
    }
    if (ctx.isDiffOutput && line.startsWith('-')) {
      return (
        <div key={index} className={lineClass(ctx.noWrap, 'text-rose-300 bg-rose-500/10 rounded-[2px] leading-4 font-mono select-text')}>
          {line}
        </div>
      );
    }
  }

  // 1. Linux ls -l / ll header line: "total 128"
  const totalMatch = line.match(/^(\s*(?:total|总用量)\s+)(\d+[KMGTPB]?\s*)$/i);
  if (totalMatch) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span className="text-slate-400">{totalMatch[1]}</span>
        <span className="text-amber-300 font-semibold">{totalMatch[2]}</span>
      </div>
    );
  }

  // 2. Linux ls -la / ll row match with per-character permission highlights
  const linuxLsMatch = line.match(
    /^([ \t]*([dlcbsp-])[rwxstST-]{9}[.+@]?)([ \t]+\d+[ \t]+\S+[ \t]+\S+[ \t]+)([0-9.,]+[KMGTPB]?[ \t]+)(\S+[ \t]+\S+[ \t]+\S+[ \t]+)(.+)$/
  );
  if (linuxLsMatch) {
    const [, permPart, fileType, ownerPart, sizePart, datePart, namePart] = linuxLsMatch;
    const isDir = fileType === 'd';
    const isLink = fileType === 'l';
    const isExec = !isDir && !isLink && permPart.includes('x');

    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        {renderUnixPermissions(permPart)}
        <span className="text-slate-400">{ownerPart}</span>
        <span className="text-amber-300 font-medium">{sizePart}</span>
        <span className="text-slate-400">{datePart}</span>
        {isDir ? (
          <span className="text-cyan-300 font-bold">{namePart}</span>
        ) : isLink && namePart.includes(' -> ') ? (
          <>
            <span className="text-purple-300 font-semibold">{namePart.split(' -> ')[0]}</span>
            <span className="text-slate-500">{' -> '}</span>
            <span className="text-cyan-300 font-medium">{namePart.split(' -> ').slice(1).join(' -> ')}</span>
          </>
        ) : isExec ? (
          <span className="text-emerald-400 font-semibold">{namePart}</span>
        ) : (
          <span className={getFileNameColor(namePart)}>{namePart}</span>
        )}
      </div>
    );
  }

  // 3. Windows PowerShell directory header line
  const dirHeaderMatch = line.match(/^(\s*)(Directory|目录):\s*(.+)$/i);
  if (dirHeaderMatch) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span className="text-slate-500 font-semibold">{dirHeaderMatch[1] + dirHeaderMatch[2]}: </span>
        <span className="text-cyan-400 font-bold">{dirHeaderMatch[3]}</span>
      </div>
    );
  }

  // 3.5. Linux top / login summary headers
  if (/^top\s*-\s*\d{2}:\d{2}:\d{2}/i.test(line)) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-cyan-300 font-semibold leading-4 font-mono select-text')}>
        {colorizeTokensInline(line, ctx.isSwitch)}
      </div>
    );
  }
  if (/^Last login:\s+/i.test(line)) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-slate-400 font-mono leading-4 select-text')}>
        {colorizeTokensInline(line, ctx.isSwitch)}
      </div>
    );
  }
  if (/^Last failed login:\s+/i.test(line)) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-rose-400 font-mono leading-4 select-text')}>
        {line}
      </div>
    );
  }
  if (/^(?:Tasks|任务|%Cpu\(s\)|[KMGTPEi]?[iB]?\s*Mem\s*[:：]|[KMGTPEi]?[iB]?\s*Swap\s*[:：])/i.test(line)) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-slate-300 leading-4 font-mono select-text')}>
        {colorizeTokensInline(line, ctx.isSwitch)}
      </div>
    );
  }

  // 3.6. Systemd service status header (● nginx.service - A high performance web server)
  const systemdHeader = line.match(/^([ \t]*)([●○×*])([ \t]+\S+\.(?:service|socket|timer|target|mount))(.*)$/);
  if (systemdHeader) {
    const [, lead, bullet, unit, rest] = systemdHeader;
    const bulletColor = bullet === '●' ? 'text-emerald-400' : bullet === '×' ? 'text-rose-400' : 'text-slate-400';
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span>{lead}</span>
        <span className={`${bulletColor} font-bold`}>{bullet}</span>
        <span className="text-cyan-300 font-bold">{unit}</span>
        <span className="text-slate-300">{rest}</span>
      </div>
    );
  }

  // 4. System / DevOps / Network monitoring table headers
  if (
    /^\s*Mode\s+LastWriteTime\s+Length\s+Name\s*$/i.test(line) ||
    /^\s*(?:Filesystem|文件系统)\s+(?:Size|容量|1K-blocks|1M-blocks)/i.test(line) ||
    /^\s*USER\s+PID\s+%CPU\s+%MEM/i.test(line) ||
    /^\s*PID\s+USER\s+PR\s+NI\s+VIRT/i.test(line) ||
    /^\s*total\s+used\s+free\s+shared/i.test(line) ||
    /^\s*(?:Proto|Netid)\s+(?:Recv-Q|State|Local Address)/i.test(line) ||
    /^\s*CONTAINER\s+ID\s+IMAGE\s+/i.test(line) ||
    /^\s*REPOSITORY\s+TAG\s+IMAGE\s+ID/i.test(line) ||
    /^\s*(?:NAMESPACE\s+)?NAME\s+(?:READY|TYPE|STATUS|CLASS|DATA|AGE)\s+/i.test(line) ||
    /^\s*NAME\s+MAJ:MIN\s+RM\s+SIZE/i.test(line) ||
    /^\s*Image\s+Name\s+PID\s+Session/i.test(line) ||
    /^\s*(?:Interface|Port|VLAN|Destination\/Mask)(?:[ \t]{2,}|[ \t]+)(?:Link|Status|Protocol|Type|Proto|PHY|IP(?:-Address)?)\b(?!-)(?:[ \t]{2,}|[ \t]+(?:Speed|Duplex|Type|Protocol|Status|Pre|Cost|Vlan|PVID|OK\?|Method|InUti|OutUti|Name|Mask|NextHop|Interface|Description)\b)/i.test(line)
  ) {
    return (
      <div
        key={index}
        className={lineClass(ctx.noWrap, 'text-cyan-300 font-semibold border-b border-slate-800/80 pb-0.5 leading-4 font-mono select-text')}
      >
        {line}
      </div>
    );
  }

  // 4.5. SQL / Database result table header row (Oracle SQL*Plus, MySQL, PostgreSQL, SQLite)
  if (ctx.sqlHeaderLines.has(index)) {
    const isLight = Boolean(ctx.theme.isLight);
    return (
      <div
        key={index}
        className={lineClass(
          ctx.noWrap,
          `${isLight ? 'text-cyan-700' : 'text-cyan-300'} font-semibold leading-4 font-mono select-text`
        )}
      >
        {colorizeSqlHeaderRow(line, isLight)}
      </div>
    );
  }

  // 5. Divider / SQL table border line: "----   -------------", "+----+----+", "----+----", "┌──┬──┐"
  if (
    (/^[-=─━\s]{8,}$/.test(line) && /[-=─━]{3,}/.test(line)) ||
    ASCII_BOX_BORDER_RE.test(line) ||
    PSQL_SEP_RE.test(line) ||
    UNICODE_BOX_BORDER_RE.test(line) ||
    (ctx.isSqlTableBlock && (SQL_UNDERLINE_MULTI_RE.test(line) || SQL_UNDERLINE_SINGLE_RE.test(line)))
  ) {
    return (
      <div
        key={index}
        className={lineClass(
          ctx.noWrap,
          `${ctx.theme.isLight ? 'text-slate-400' : 'text-slate-600'} select-none leading-4 font-mono`
        )}
      >
        {line}
      </div>
    );
  }

  // 5.5. SQL / Database result footer & status summaries (`6 rows selected.`, `Query OK`, `(6 rows)`, etc.)
  if (SQL_RESULT_FOOTER_RE.test(line)) {
    const isLight = Boolean(ctx.theme.isLight);
    return (
      <div
        key={index}
        className={lineClass(
          ctx.noWrap,
          `${isLight ? 'text-slate-500' : 'text-slate-400'} leading-4 font-mono select-text`
        )}
      >
        {colorizeSqlFooterLine(line, isLight)}
      </div>
    );
  }

  // 6. PowerShell directory row (Mode starts with "d", supports ISO/CN and US AM/PM dates)
  const pwshDirMatch = line.match(
    /^([ \t]*d[a-zA-Z-]{4,6})([ \t]+(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})[ \t]+\d{1,2}:\d{2}(?:\s?[AP]M)?[ \t]+)(.+)$/i
  );
  if (pwshDirMatch) {
    const [, modePart, datePart, name] = pwshDirMatch;
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span className="text-cyan-400 font-semibold">{modePart}</span>
        <span className="text-slate-400">{datePart}</span>
        <span className="text-cyan-300 font-bold">{name}</span>
      </div>
    );
  }

  // 7. PowerShell file row (Mode starts with "-", supports ISO/CN and US AM/PM dates)
  const pwshFileMatch = line.match(
    /^([ \t]*-[a-zA-Z-]{4,6}[ \t]+(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})[ \t]+\d{1,2}:\d{2}(?:\s?[AP]M)?[ \t]+)([\d,]+)([ \t]+)(.+)$/i
  );
  if (pwshFileMatch) {
    const [, prefixPart, length, spacePart, fileName] = pwshFileMatch;
    const nameColor = getFileNameColor(fileName);
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span className="text-slate-400">{prefixPart}</span>
        <span className="text-amber-300 font-medium">{length}</span>
        <span>{spacePart}</span>
        <span className={nameColor}>{fileName}</span>
      </div>
    );
  }

  // 8. Ping response line highlight
  if (
    /\b(?:icmp_seq|ttl|time)=/i.test(line) ||
    line.includes('时间=') ||
    line.includes('时间<') ||
    /^PING\s+\S+/i.test(line) ||
    /packets transmitted/i.test(line) ||
    /^rtt min\/avg\/max/i.test(line)
  ) {
    const pingParts = line.split(
      /(time=[0-9.<]+\s*ms|时间[=<][0-9.]+\s*ms|icmp_seq=\d+|ttl=\d+|TTL=\d+|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b\d+(?:\.\d+)?%\s*packet loss)/gi
    );
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        {pingParts.map((p, pIdx) => {
          if (!p) return null;
          if (/^(time=[0-9.<]+\s*ms|时间[=<][0-9.]+\s*ms)$/i.test(p)) {
            return <span key={pIdx} className="text-emerald-400 font-bold">{p}</span>;
          }
          if (/^icmp_seq=\d+$/i.test(p)) {
            return <span key={pIdx} className="text-cyan-300 font-medium">{p}</span>;
          }
          if (/^ttl=\d+$/i.test(p)) {
            return <span key={pIdx} className="text-purple-300 font-medium">{p}</span>;
          }
          if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(p)) {
            return <span key={pIdx} className="text-amber-300 font-semibold">{p}</span>;
          }
          if (/packet loss/i.test(p)) {
            const isZeroLoss = p.startsWith('0%');
            return (
              <span key={pIdx} className={isZeroLoss ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                {p}
              </span>
            );
          }
          return <span key={pIdx} className="text-slate-200">{p}</span>;
        })}
      </div>
    );
  }

  // 9. Memory usage statistics line (Mem: / Swap:)
  const freeMatch = line.match(/^(\s*(?:Mem|Swap|内存|交换)[:：])(\s+.+)$/i);
  if (freeMatch) {
    const [, label, rest] = freeMatch;
    const valParts = rest.split(/(\b\d+(?:\.\d+)?[BKMGTPEi]+\b)/g);
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span className="text-cyan-400 font-bold">{label}</span>
        {valParts.map((vp, i) =>
          /^\d+(?:\.\d+)?[BKMGTPEi]+$/.test(vp) ? (
            <span key={i} className="text-emerald-300 font-medium">{vp}</span>
          ) : (
            <span key={i} className="text-slate-300">{vp}</span>
          )
        )}
      </div>
    );
  }

  // 10. Git status / branch / log semantic coloring
  if (line.startsWith('On branch ') || line.startsWith('位于分支 ')) {
    const m = line.match(/^(On branch |位于分支\s*)(.+)$/);
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span className="text-slate-400">{m ? m[1] : 'On branch '}</span>
        <span className="text-cyan-400 font-bold">{m ? m[2] : line}</span>
      </div>
    );
  }
  if (/^\*\s+\S+/.test(line) && !line.includes(':')) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-emerald-400 font-bold leading-4 font-mono select-text')}>
        {line}
      </div>
    );
  }
  if (line.includes('modified:') || line.includes('修改：') || line.includes('deleted:') || line.includes('删除：')) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-rose-400 font-mono leading-4 select-text')}>
        {line}
      </div>
    );
  }
  if (line.includes('renamed:') || line.includes('重命名：')) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-amber-300 font-mono leading-4 select-text')}>
        {line}
      </div>
    );
  }
  if (
    line.includes('new file:') ||
    line.includes('新文件：') ||
    line.includes('Changes to be committed:') ||
    line.includes('要提交的变更：')
  ) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-emerald-400 font-mono leading-4 select-text')}>
        {line}
      </div>
    );
  }
  if (
    line.includes('Changes not staged for commit:') ||
    line.includes('Untracked files:') ||
    line.includes('尚未暂存以备提交的变更：') ||
    line.includes('未跟踪的文件：')
  ) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-amber-300 font-medium font-mono leading-4 select-text')}>
        {line}
      </div>
    );
  }
  const gitCommitMatch = line.match(/^(commit\s+[0-9a-f]{7,40})(.*)$/i);
  if (gitCommitMatch) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span className="text-amber-400 font-bold">{gitCommitMatch[1]}</span>
        {gitCommitMatch[2] && <span className="text-cyan-300 font-semibold">{gitCommitMatch[2]}</span>}
      </div>
    );
  }
  const gitMetaMatch = line.match(/^(Author:|Date:|Merge:)(\s+.*)$/);
  if (gitMetaMatch) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span className="text-sky-400 font-semibold">{gitMetaMatch[1]}</span>
        <span className="text-slate-300">{gitMetaMatch[2]}</span>
      </div>
    );
  }

  // 11. Error, Exception, DB error (ORA-/SP2-/MySQL/SQLite/Redis), and Warning full-line highlight
  const dbErrMatch = line.match(DB_ERROR_LINE_RE);
  if (dbErrMatch) {
    const codePart = dbErrMatch[1];
    const startIdx = line.indexOf(codePart);
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-rose-300 leading-4 font-mono select-text')}>
        {startIdx > 0 && line.slice(0, startIdx)}
        <span className="text-rose-400 font-bold">{codePart}</span>
        {line.slice(startIdx + codePart.length)}
      </div>
    );
  }
  if (
    line.includes('Error:') ||
    line.includes('Exception:') ||
    line.includes('CategoryInfo') ||
    line.includes('FullyQualifiedErrorId') ||
    line.includes('command not found') ||
    line.includes('No such file or directory') ||
    line.includes('无法将') ||
    line.includes('找不到路径') ||
    line.includes('拒绝访问') ||
    line.includes('Permission denied') ||
    line.includes('Unrecognized command') ||
    line.includes('Ambiguous command') ||
    line.includes('Incomplete command') ||
    line.includes('Invalid input') ||
    /^\s*(?:error(?:\[E\d+\])?:|FATAL:|PANIC:|Traceback\s*\()/i.test(line)
  ) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-rose-400 leading-4 font-mono select-text')}>
        {line}
      </div>
    );
  }
  if (/^\s*(?:warning(?:\[[^\]]+\])?:|WARN(?:ING)?:)/i.test(line)) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-amber-300 leading-4 font-mono select-text')}>
        {line}
      </div>
    );
  }

  // 12. JSON structured lines (cat *.json, curl JSON, docker inspect, etc.)
  if (
    ctx.isJsonOutput ||
    /^\s*"[^"\n]{1,80}"\s*:\s*/.test(line) ||
    /^\s*[{}[\]],?\s*$/.test(line)
  ) {
    if (/^\s*(?:"[^"\n]{1,80}"\s*:|[{}[\]],?\s*$)/.test(line)) {
      return (
        <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
          {colorizeJsonLine(line)}
        </div>
      );
    }
  }

  // 13. Network Switch / Router CLI syntax
  if (ctx.isSwitch) {
    const swNode = colorizeSwitchConfigLine(line, index, ctx.noWrap);
    if (swNode) return swNode;
  }

  // 14. Key=Value pairs (/etc/os-release, env, printenv, .env, sysctl)
  const kvEqMatch = line.match(/^([ \t]*)([a-zA-Z_][a-zA-Z0-9_.-]{1,48})(=)(.+)$/);
  if (kvEqMatch && !line.includes('://') && !/^\s*(?:if|for|while|return)\b/.test(line)) {
    const [, lead, k, eq, v] = kvEqMatch;
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span>{lead}</span>
        <span className="text-cyan-300 font-medium">{k}</span>
        <span className="text-slate-500">{eq}</span>
        <span className="text-amber-200">{colorizeTokensInline(v, ctx.isSwitch)}</span>
      </div>
    );
  }

  // 15. Windows ipconfig / systeminfo / lscpu / hostnamectl "Label . . . : Value" or "Label: Value"
  const dottedKvMatch = line.match(/^([ \t]*)([A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5 /()._-]{1,36}?)([ \t]*(?:\.[ \t]*){2,}:|:)([ \t]+.+)$/);
  if (dottedKvMatch && !/^(?:https?|ftp|ssh|ws):/i.test(dottedKvMatch[2])) {
    const [, lead, label, sep, val] = dottedKvMatch;
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        <span>{lead}</span>
        <span className="text-sky-300 font-medium">{label}</span>
        <span className="text-slate-500">{sep}</span>
        <span className="text-slate-200">{colorizeTokensInline(val, ctx.isSwitch)}</span>
      </div>
    );
  }

  // 16. Comment lines (# ...) in scripts / configs
  if (/^\s*#\s+/.test(line) || /^\s*#{2,}/.test(line)) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'text-slate-500 italic leading-4 font-mono select-text')}>
        {line}
      </div>
    );
  }

  // 17. Plain `ls` multi-column file listings (when command is `ls` without `-l`)
  if (ctx.isPlainLsCommand) {
    return (
      <div key={index} className={lineClass(ctx.noWrap, 'leading-4 font-mono select-text')}>
        {colorizeMultiColumnLsLine(line)}
      </div>
    );
  }

  // 17.5. SQL / Database table data rows (alignment-preserving numbers, booleans, NULL, dates, statuses)
  if (ctx.isSqlTableBlock) {
    const isLight = Boolean(ctx.theme.isLight);
    return (
      <div
        key={index}
        className={lineClass(
          ctx.noWrap,
          `${isLight ? 'text-slate-800' : 'text-slate-200'} leading-4 font-mono select-text`
        )}
      >
        {colorizeSqlTableRow(line, isLight)}
      </div>
    );
  }

  // 18. General inline token coloring (timestamps, URLs, IPs, MACs, interfaces, statuses, sizes, paths, %)
  return (
    <div key={index} className={lineClass(ctx.noWrap, 'text-slate-200 leading-4 font-mono select-text')}>
      {colorizeTokensInline(line, ctx.isSwitch)}
    </div>
  );
}

/**
 * Eliminates VT100 backspaces (\b / \x08 / \x7f) and associated erased spaces
 */
export function applyBackspaces(text: string): string {
  if (!text) return '';
  if (!text.includes('\b') && !text.includes('\x08') && !text.includes('\x7f') && !text.includes('\r')) {
    return text;
  }
  const lines: string[] = [];
  let currentLine: string[] = [];
  let col = 0;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\b' || c === '\x08' || c === '\x7f') {
      col = Math.max(0, col - 1);
    } else if (c === '\r') {
      if (i + 1 < text.length && text[i + 1] === '\n') {
        // CRLF: standard line break
        lines.push(currentLine.join(''));
        currentLine = [];
        col = 0;
        i++; // skip \n
      } else {
        // Bare \r: Carriage return to column 0 without creating an extra newline
        col = 0;
      }
    } else if (c === '\n') {
      lines.push(currentLine.join(''));
      currentLine = [];
      col = 0;
    } else {
      while (currentLine.length < col) {
        currentLine.push(' ');
      }
      if (col < currentLine.length) {
        currentLine[col] = c;
      } else {
        currentLine.push(c);
      }
      col++;
    }
  }
  if (currentLine.length > 0) {
    lines.push(currentLine.join(''));
  }
  return lines.join('\n');
}

/**
 * Detects whether a line or fragment is a network switch pager marker
 * (e.g. ---- More ----, --More--, or wrapped/fragmented ---- More / ----)
 */
export function isPagerMarker(text: string): boolean {
  if (!text) return false;
  const t = stripTerminalEscapes(text, false).trim();
  return (
    t === '---- More ----' ||
    t === '--More--' ||
    t === '---- More' ||
    t === '----' ||
    t.includes('---- More') ||
    (t.startsWith('---- More') && t.endsWith('----')) ||
    t.includes('---- More ----') ||
    t.includes('--More--')
  );
}

/**
 * Cleans embedded device pager markers (---- More ---- / --More--)
 * and strips terminal erasure spaces left by switch paging prompts while preserving indentation.
 */
export function cleanPagerLine(line: string): string {
  if (!line) return '';
  const stripped = stripTerminalEscapes(line, false).trim();
  // Do not alter error caret indicator lines: every leading space is column-significant for alignment!
  if (stripped === '^') {
    return line;
  }
  const isStandalonePager =
    stripped === '---- More ----' ||
    stripped === '--More--' ||
    stripped === '---- More' ||
    stripped === '----' ||
    (stripped.startsWith('---- More') && stripped.endsWith('----') && stripped.length <= 24);
  if (isStandalonePager) {
    return '---- More ----';
  }
  let res = line;

  // 1. Clean Comware / Huawei style embedded "---- More ----"
  const moreIdx = res.indexOf('---- More');
  if (moreIdx !== -1) {
    const endIdx = res.indexOf('----', moreIdx + 9);
    if (endIdx !== -1) {
      const markerEnd = endIdx + 4;
      const after = res.slice(markerEnd);
      if (after.trim().length > 0) {
        const before = res.slice(0, moreIdx);
        let leadSpaces = 0;
        while (leadSpaces < after.length && after[leadSpaces] === ' ') {
          leadSpaces++;
        }
        const strip = leadSpaces >= 15 ? 15 : leadSpaces;
        res = before + after.slice(strip);
      }
    }
  }

  // 2. Clean Cisco style embedded "--More--"
  const ciscoIdx = res.indexOf('--More--');
  if (ciscoIdx !== -1) {
    const after = res.slice(ciscoIdx + 8);
    if (after.trim().length > 0) {
      const before = res.slice(0, ciscoIdx);
      let leadSpaces = 0;
      while (leadSpaces < after.length && after[leadSpaces] === ' ') {
        leadSpaces++;
      }
      const strip = leadSpaces >= 8 ? 8 : leadSpaces;
      res = before + after.slice(strip);
    }
  }

  return res;
}

/**
 * Heuristically detects tabular terminal output whose column alignment would be destroyed by
 * soft wrapping (ASCII/box-drawing tables, psql / sqlplus result sets, pipe-separated columns).
 */
export function detectTabularOutput(output: string): boolean {
  if (!output) return false;
  const lines = stripTerminalEscapes(output, false)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .slice(0, 500);

  const ASCII_BORDER = /^\s*\+[-+=]{3,}\+?\s*$/;
  const PSQL_SEPARATOR = /^-{2,}(\+-{2,})+/;
  const SQLPLUS_UNDERLINE = /^\s*(?:-{2,}|={2,})(?:[ \t]+(?:-{2,}|={2,}))+\s*$/;
  const BOX_STRUCTURAL = /[│┌┐└┘├┤┬┴┼║╔╗╚╝┃]/;
  const BOX_HORIZONTAL = /[─═━]/;
  // Progress bars (pip/rich) draw with ━/─ followed by sizes, percentages or ETA; they are not tables
  const PROGRESS_HINT = /\d+(?:\.\d+)?\s*(?:%|[kKMGT]i?B\b|B\/s|it\/s)|\beta\b/i;

  let nonEmpty = 0;
  let horizontalBoxLines = 0;
  const pipeCounts: number[] = [];
  const firstPipeCols: number[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    nonEmpty++;

    if (ASCII_BORDER.test(line)) return true;
    if (PSQL_SEPARATOR.test(line.trimStart())) return true;
    if (SQLPLUS_UNDERLINE.test(line)) return true;
    if (BOX_STRUCTURAL.test(line)) return true;
    if (BOX_HORIZONTAL.test(line) && !PROGRESS_HINT.test(line)) horizontalBoxLines++;

    // Pipe column separators (ignore shell `||` operators)
    const withoutOr = line.replace(/\|\|/g, '');
    const pipes = withoutOr.split('|').length - 1;
    if (pipes > 0) {
      pipeCounts.push(pipes);
      firstPipeCols.push(stringCellWidth(withoutOr.slice(0, withoutOr.indexOf('|'))));
    }
  }

  if (horizontalBoxLines >= 2) return true;

  if (pipeCounts.length >= 3 && pipeCounts.length >= nonEmpty * 0.5) {
    const mostFrequentShare = (values: number[]): [number, number] => {
      const freq = new Map<number, number>();
      let bestVal = 0;
      let bestCount = 0;
      for (const v of values) {
        const c = (freq.get(v) || 0) + 1;
        freq.set(v, c);
        if (c > bestCount) {
          bestCount = c;
          bestVal = v;
        }
      }
      return [bestVal, bestCount / values.length];
    };
    const [modePipes, pipeShare] = mostFrequentShare(pipeCounts);
    const [, colShare] = mostFrequentShare(firstPipeCols);
    if ((modePipes >= 2 && pipeShare >= 0.7) || colShare >= 0.7) return true;
  }

  return false;
}

/**
 * Terminal semantic & full-ANSI syntax colorizer.
 * Renders formatted terminal output while preserving spacing, alignment, and cross-line ANSI SGR state.
 * `wrapMode` controls soft wrapping: 'wrap' (soft-wrap long lines), 'nowrap' (keep columns and scroll
 * horizontally) or 'auto' (nowrap when the output looks tabular, see detectTabularOutput).
 */
export function renderTerminalColorizedOutput(
  output: string,
  isSwitch?: boolean,
  promptPrefix?: string,
  command?: string,
  activeTheme?: ThemeConfig,
  modernProgressBars: boolean = false,
  wrapMode: 'wrap' | 'nowrap' | 'auto' = 'auto'
): React.ReactNode {
  if (!output) return null;
  try {
    const cleanBackspaces = applyBackspaces(output);
    const normalized = cleanBackspaces
      .replace(/\r\r\n/g, '\n')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .trimEnd();

    const rawLines = normalized
      .split('\n')
      .map(cleanPagerLine);
    // Strip leading phantom empty lines
    while (rawLines.length > 0 && rawLines[0].trim() === '') {
      rawLines.shift();
    }
    // Strip trailing empty lines
    while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') {
      rawLines.pop();
    }
    const lines = rawLines;

    if (lines.length === 0) return null;

    // In network switch paging output, ensure only the last active pager pause marker is kept;
    // previous pagination pauses that have been scrolled past must not remain in the output.
    const filteredLines: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const t = stripTerminalEscapes(l, false).trim();
      const isPager = isPagerMarker(t);
      if (isPager) {
        let hasContentAfter = false;
        for (let j = i + 1; j < lines.length; j++) {
          const nextTrimmed = stripTerminalEscapes(lines[j], false).trim();
          if (nextTrimmed !== '' && !isPagerMarker(nextTrimmed)) {
            hasContentAfter = true;
            break;
          }
        }
        if (hasContentAfter) {
          continue;
        }
        if (filteredLines.length > 0 && isPagerMarker(filteredLines[filteredLines.length - 1])) {
          continue;
        }
      }
      filteredLines.push(l);
    }

    if (filteredLines.length === 0) return null;

    const cleanPrefix = (promptPrefix || '').trim();
    const isBracketed = Boolean(
      (cleanPrefix.startsWith('<') && cleanPrefix.endsWith('>')) ||
      (cleanPrefix.startsWith('[') && cleanPrefix.endsWith(']')) ||
      normalized.includes("found at '^' position.")
    );

    const linesToRender = filteredLines.map((line) => {
      const stripped = stripTerminalEscapes(line, false);
      if (stripped.trim() === '^' && isBracketed) {
        return ' ' + line;
      }
      return line;
    });

    // Detect command/output context once for the entire block
    const cmdTrim = (command || '').trim();
    const isDiffCommand = /^(?:git\s+(?:diff|show)|diff\b)/.test(cmdTrim);
    const hasDiffHeaders =
      isDiffCommand ||
      linesToRender.some((l) => {
        const s = stripTerminalEscapes(l, false);
        return s.startsWith('diff --git ') || /^@@\s+-\d+/.test(s);
      });

    const isPlainLsCommand =
      /^(?:ls|la)(?:\s+-[a-km-zA-Z0-9]+)*(?:\s+[^\s-|>&;]+)?$/.test(cmdTrim) &&
      !/\s-[a-zA-Z]*l/.test(cmdTrim);

    const firstNonEmpty = stripTerminalEscapes(linesToRender[0] || '', false).trim();
    const isJsonOutput =
      firstNonEmpty === '{' ||
      firstNonEmpty === '[' ||
      /\.(?:json|jsonc)\b/i.test(cmdTrim) ||
      /\b(?:jq|-o\s+json|docker\s+inspect)\b/i.test(cmdTrim);

    const noWrap =
      wrapMode === 'nowrap' || (wrapMode === 'auto' && detectTabularOutput(linesToRender.join('\n')));

    const { sqlHeaderLines, isSqlTableBlock } = analyzeSqlTableContext(linesToRender);

    const ctx: ColorizeContext = {
      isSwitch: Boolean(isSwitch),
      isDiffOutput: hasDiffHeaders,
      isPlainLsCommand,
      isJsonOutput,
      modernProgressBars: Boolean(modernProgressBars),
      command: cmdTrim,
      ansiState: createInitialAnsiState(),
      theme: activeTheme || getActiveTheme(),
      noWrap,
      sqlHeaderLines,
      isSqlTableBlock,
    };

    return (
      <div
        className={
          noWrap
            ? 'terminal-flow-text font-mono text-xs select-text leading-4 whitespace-pre overflow-x-auto'
            : 'terminal-flow-text font-mono text-xs select-text leading-4 whitespace-pre-wrap break-all'
        }
        style={{ color: ctx.theme.terminal.foreground }}
      >
        {linesToRender.map((line, idx) => colorizeLine(line, idx, ctx))}
      </div>
    );
  } catch (_err) {
    return (
      <div
        className="terminal-flow-text font-mono text-xs select-text leading-4 whitespace-pre-wrap break-all"
        style={{ color: (activeTheme || getActiveTheme()).terminal.foreground }}
      >
        {output}
      </div>
    );
  }
}

/**
 * Formats prompt and command into ANSI color string using standard ANSI 16 semantic indices
 * so xterm.js automatically adapts cleanly across Default, Standard Dark, and Standard Light themes.
 */
export function colorizePromptToAnsi(promptPrefix: string, commandText: string): string {
  const cleanPrefix = (promptPrefix || '').trim();
  const coloredPrompt = `\x1b[1;32m${cleanPrefix}\x1b[0m`;
  const coloredCmd = commandText ? ` \x1b[1m${commandText}\x1b[0m` : '';
  return `${coloredPrompt}${coloredCmd}`;
}

/**
 * Formats connection banner into ANSI color string using theme-native ANSI 16 indices.
 */
export function colorizeBannerToAnsi(bannerInfo: {
  protocol?: string;
  isReconnect?: boolean;
  target?: string;
  hostname?: string;
  osInfo?: string;
}): string {
  const statusTag = bannerInfo.isReconnect ? 'RESTORED' : 'ESTABLISHED';
  const header = `\x1b[1;32m[● ${bannerInfo.protocol || 'SSH'} SESSION ${statusTag}]\x1b[0m`;
  const target = bannerInfo.target ? ` \x1b[36mTarget: ${bannerInfo.target}\x1b[0m` : '';
  const host = bannerInfo.hostname ? ` \x1b[90m│\x1b[0m \x1b[1mHost: ${bannerInfo.hostname}\x1b[0m` : '';
  const system = bannerInfo.osInfo ? ` \x1b[90m│\x1b[0m System: ${bannerInfo.osInfo}` : '';
  return `${header}${target}${host}${system}`;
}

/**
 * Single line ANSI conversion (used when handing off block history to InteractiveTerminal xterm.js)
 */
export function colorizeLineToAnsi(line: string): string {
  if (!line || !line.trim()) return line;
  if (line.includes('\x1b[') || line.includes('\x9b') || /(?<!\x1b)\[[0-9;:]*m/.test(line)) return line;

  const prefixMatch = line.match(/^((?:\r|\x1b\[[0-9;?]*[a-zA-Z])+)(.*)$/);
  const prefix = prefixMatch ? prefixMatch[1] : '';
  const text = prefixMatch ? prefixMatch[2] : line;

  if (!text || !text.trim()) return line;

  // 0. Shell prompt recognition and highlight
  const promptMatch = text.match(
    /^(\[?[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+(?:\s+[^\]#$]+|:[^#$]+)?\]?[#$]|\w+@[a-zA-Z0-9_.-]+:[^#$]+[#$])(\s*)(.*)$/
  );
  if (promptMatch) {
    const [, prompt, space, cmd] = promptMatch;
    const coloredPrompt = `\x1b[1;32m${prompt}\x1b[0m`;
    const coloredCmd = cmd ? ` \x1b[1m${cmd}\x1b[0m` : '';
    return `${prefix}${coloredPrompt}${space}${coloredCmd}`;
  }

  // 0.1 Authentication prompt highlight
  if (/^(?:[a-zA-Z0-9_.-]+@.+['’]s\s+password|Password|Enter passphrase):\s*$/i.test(text.trim())) {
    return `${prefix}\x1b[1;33m${text}\x1b[0m`;
  }

  // 0.2 SSH login banner styling
  if (/^Last login:\s+/i.test(text)) {
    return `${prefix}\x1b[90m${text}\x1b[0m`;
  }

  // 0.3 Unified diff lines
  if (text.startsWith('diff --git ') || text.startsWith('index ')) {
    return `${prefix}\x1b[1;36m${text}\x1b[0m`;
  }
  if (text.startsWith('+++')) return `${prefix}\x1b[1;32m${text}\x1b[0m`;
  if (text.startsWith('---')) return `${prefix}\x1b[1;31m${text}\x1b[0m`;
  if (/^@@\s+-\d+/.test(text)) return `${prefix}\x1b[1;35m${text}\x1b[0m`;

  // 1. Linux ls -l / ll total line
  const totalMatch = text.match(/^(\s*(?:total|总用量)\s+)(\d+[KMGTPB]?\s*)$/i);
  if (totalMatch) {
    return `${prefix}\x1b[90m${totalMatch[1]}\x1b[0m\x1b[1;33m${totalMatch[2]}\x1b[0m`;
  }

  // 2. Linux ls -la row
  const linuxLsMatch = text.match(
    /^([ \t]*([dlcbsp-])[rwxstST-]{9}[.+@]?)([ \t]+\d+[ \t]+\S+[ \t]+\S+[ \t]+)([0-9.,]+[KMGTPB]?[ \t]+)(\S+[ \t]+\S+[ \t]+\S+[ \t]+)(.+)$/
  );
  if (linuxLsMatch) {
    const [, permPart, fileType, ownerPart, sizePart, datePart, namePart] = linuxLsMatch;
    const isDir = fileType === 'd';
    const isLink = fileType === 'l';
    const isExec = !isDir && !isLink && permPart.includes('x');
    const permColor = isDir ? '\x1b[36m' : isLink ? '\x1b[35m' : isExec ? '\x1b[32m' : '\x1b[90m';
    const nameColor = isDir ? '\x1b[1;36m' : isLink ? '\x1b[1;35m' : isExec ? '\x1b[1;32m' : '\x1b[37m';
    return `${prefix}${permColor}${permPart}\x1b[0m\x1b[90m${ownerPart}\x1b[0m\x1b[33m${sizePart}\x1b[0m\x1b[90m${datePart}\x1b[0m${nameColor}${namePart}\x1b[0m`;
  }

  // 2.5 PowerShell directory / file rows
  const pwshDir = text.match(
    /^([ \t]*d[a-zA-Z-]{4,6})([ \t]+(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})[ \t]+\d{1,2}:\d{2}(?:\s?[AP]M)?[ \t]+)(.+)$/i
  );
  if (pwshDir) {
    return `${prefix}\x1b[36m${pwshDir[1]}\x1b[0m\x1b[90m${pwshDir[2]}\x1b[0m\x1b[1;36m${pwshDir[3]}\x1b[0m`;
  }
  const pwshFile = text.match(
    /^([ \t]*-[a-zA-Z-]{4,6}[ \t]+(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})[ \t]+\d{1,2}:\d{2}(?:\s?[AP]M)?[ \t]+)([\d,]+)([ \t]+)(.+)$/i
  );
  if (pwshFile) {
    return `${prefix}\x1b[90m${pwshFile[1]}\x1b[0m\x1b[33m${pwshFile[2]}\x1b[0m${pwshFile[3]}\x1b[37m${pwshFile[4]}\x1b[0m`;
  }

  // 3. System / DevOps headers
  if (
    /^\s*(?:Filesystem|文件系统)\s+(?:Size|容量|1K-blocks|1M-blocks)/i.test(text) ||
    /^\s*USER\s+PID\s+%CPU\s+%MEM/i.test(text) ||
    /^\s*PID\s+USER\s+PR\s+NI\s+VIRT/i.test(text) ||
    /^\s*total\s+used\s+free\s+shared/i.test(text) ||
    /^\s*(?:Proto|Netid)\s+(?:Recv-Q|State|Local Address)/i.test(text) ||
    /^\s*Mode\s+LastWriteTime\s+Length\s+Name\s*$/i.test(text) ||
    /^\s*CONTAINER\s+ID\s+IMAGE\s+/i.test(text) ||
    /^\s*(?:NAMESPACE\s+)?NAME\s+(?:READY|TYPE|STATUS|AGE)\s+/i.test(text)
  ) {
    return `${prefix}\x1b[1;36m${text}\x1b[0m`;
  }

  // 4. Separator line
  if (/^[-=─━\s]{8,}$/.test(text) && /[-=─━]{3,}/.test(text)) {
    return `${prefix}\x1b[90m${text}\x1b[0m`;
  }

  // 5. Key-value pairs (os-release, configs)
  const kvMatch = text.match(/^([ \t]*)([a-zA-Z_][a-zA-Z0-9_.-]*=)(.+)$/);
  if (kvMatch) {
    return `${prefix}${kvMatch[1]}\x1b[36m${kvMatch[2]}\x1b[33m${kvMatch[3]}\x1b[0m`;
  }

  // 6. Free -h memory summary
  const freeMatch = text.match(/^(\s*(?:Mem|Swap|内存|交换)[:：])(\s+.+)$/i);
  if (freeMatch) {
    const [, label, rest] = freeMatch;
    const coloredRest = rest.replace(/(\b\d+(?:\.\d+)?[BKMGTPEi]+\b)/g, '\x1b[32m$1\x1b[0m');
    return `${prefix}\x1b[1;36m${label}\x1b[0m${coloredRest}`;
  }

  // 7. Git status & log
  if (text.startsWith('On branch ') || text.startsWith('位于分支 ')) {
    const m = text.match(/^(On branch |位于分支\s*)(.+)$/);
    return m ? `${prefix}\x1b[90m${m[1]}\x1b[0m\x1b[1;36m${m[2]}\x1b[0m` : line;
  }
  if (text.includes('modified:') || text.includes('修改：') || text.includes('deleted:')) {
    return `${prefix}\x1b[31m${text}\x1b[0m`;
  }
  if (text.includes('new file:') || text.includes('新文件：') || text.includes('Changes to be committed:')) {
    return `${prefix}\x1b[32m${text}\x1b[0m`;
  }
  if (text.startsWith('commit ') && /^[0-9a-f]{7,40}$/i.test(text.split(' ')[1] || '')) {
    return `${prefix}\x1b[1;33m${text}\x1b[0m`;
  }

  // 8. Errors & Exceptions
  if (
    text.includes('Error:') ||
    text.includes('Exception:') ||
    text.includes('command not found') ||
    text.includes('No such file or directory') ||
    text.includes('Permission denied') ||
    text.includes('拒绝访问') ||
    /^\s*(?:error(?:\[E\d+\])?:|FATAL:|PANIC:)/i.test(text)
  ) {
    return `${prefix}\x1b[1;31m${text}\x1b[0m`;
  }

  // 9. General token colorizer: timestamps, MACs, IPs, sizes, percentages, keywords
  const coloredText = text.replace(
    /(\b\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b|\b(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\b|\b(?:LISTEN|LISTENING|ESTABLISHED|ESTAB|CONNECTED|RUNNING|ACTIVE|OK|PASS|PASSED|SUCCESS|ONLINE|HEALTHY|READY|COMPLETED|UP|LOWER_UP)\b|\b(?:TIME_WAIT|CLOSE_WAIT|SYN_SENT|SYN_RECV|WARNING|WARN|PENDING|TIMEOUT)\b|\b(?:FATAL|CRITICAL|FAILED|FAIL|ERROR|DEAD|INACTIVE|REFUSED|UNREACHABLE|DOWN|CRASHLOOPBACKOFF|OOMKILLED)\b|\b(?:INFO|NOTICE)\b|\b(?:DEBUG|TRACE)\b|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?\b|\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|ms)\b)/gi,
    (m) => {
      const u = m.toUpperCase();
      if (/^\d{4}[-/]\d{2}[-/]\d{2}/.test(m)) return `\x1b[90m${m}\x1b[0m`;
      if (/^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(m)) return `\x1b[35m${m}\x1b[0m`;
      if (POSITIVE_WORDS.has(u)) return `\x1b[1;32m${m}\x1b[0m`;
      if (WARNING_WORDS.has(u)) return `\x1b[33m${m}\x1b[0m`;
      if (ERROR_WORDS.has(u)) return `\x1b[1;31m${m}\x1b[0m`;
      if (u === 'INFO' || u === 'NOTICE') return `\x1b[1;36m${m}\x1b[0m`;
      if (u === 'DEBUG' || u === 'TRACE') return `\x1b[35m${m}\x1b[0m`;
      if (/%$/.test(m)) {
        const v = parseFloat(m);
        return v >= 85 ? `\x1b[1;31m${m}\x1b[0m` : v >= 70 ? `\x1b[33m${m}\x1b[0m` : `\x1b[32m${m}\x1b[0m`;
      }
      if (/(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|ms)$/i.test(m)) return `\x1b[33m${m}\x1b[0m`;
      if (/\d+\.\d+\.\d+\.\d+/.test(m)) return `\x1b[36m${m}\x1b[0m`;
      return m;
    }
  );
  return `${prefix}${coloredText}`;
}

/**
 * Real-time terminal stream colorizer
 * Applies semantic coloring only when output lacks native ANSI formatting
 */
export function colorizeStreamPayload(payload: string, isAlternate: boolean = false): string {
  if (!payload || isAlternate) return payload;
  if (
    payload.includes('\x1b[?1049') ||
    payload.includes('\x1b[2J') ||
    payload.includes('\x1b[H') ||
    payload.includes('\x1b[r')
  ) {
    return payload;
  }

  const parts = payload.split(/(\r?\n)/);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '\r\n' || part === '\n') {
      out.push(part);
    } else {
      out.push(colorizeLineToAnsi(part));
    }
  }
  return out.join('');
}

export function colorizeOutputToAnsi(output: string, _isSwitch?: boolean, promptPrefix?: string): string {
  if (!output) return '';
  const cleanPrefix = (promptPrefix || '').trim();
  const isBracketed = Boolean(
    (cleanPrefix.startsWith('<') && cleanPrefix.endsWith('>')) ||
    (cleanPrefix.startsWith('[') && cleanPrefix.endsWith(']')) ||
    output.includes("found at '^' position.")
  );
  const lines = output.split(/\r?\n/);
  return lines
    .map((l) => {
      const stripped = stripTerminalEscapes(l, false);
      if (stripped.trim() === '^' && isBracketed) {
        return colorizeLineToAnsi(' ' + l);
      }
      return colorizeLineToAnsi(l);
    })
    .join('\r\n');
}
