import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useTheme } from '../utils/theme';
import { useI18n } from '../utils/i18n';
import { Copy, Check, ChevronDown, ChevronRight } from 'lucide-react';
import { reportNonFatalError } from '../utils/errorHandling';
import {
  getAppearance,
  getEffectiveTerminalFontFamily,
  useAppearance,
  useTerminalBackgroundUrl,
} from '../utils/appearance';

interface XtermBlockProps {
  prompt?: string;
  command?: string;
  content: string;
  status?: 'running' | 'success' | 'error' | 'info' | 'cancelled';
  isSwitch?: boolean;
  executionTimeMs?: number;
  className?: string;
}

export const XtermBlock: React.FC<XtermBlockProps> = ({
  prompt,
  command,
  content,
  status = 'success',
  isSwitch: _isSwitch = false,
  executionTimeMs,
  className = '',
}) => {
  const { theme } = useTheme();
  const { t } = useI18n();
  const { appearance, terminalFontFamily } = useAppearance();
  const bgImageUrl = useTerminalBackgroundUrl();
  const hasBgImage = Boolean(bgImageUrl);
  const hasBgImageRef = useRef(hasBgImage);
  hasBgImageRef.current = hasBgImage;

  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  const [copied, setCopied] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [renderedRows, setRenderedRows] = useState(1);

  // Assemble full text stream: prompt line + output body
  const buildStreamText = useCallback(() => {
    let stream = '';
    if (prompt || command) {
      const pColor = '\x1b[1;32m';
      const cColor = '\x1b[1m';
      const reset = '\x1b[0m';
      const promptStr = prompt || '';
      const hasTrailingSpace = promptStr.endsWith(' ');
      const promptSep = hasTrailingSpace ? '' : ' ';
      const pText = promptStr ? `${pColor}${promptStr}${reset}${promptSep}` : '';
      const cText = command ? `${cColor}${command}${reset}` : '';
      stream += `${pText}${cText}\r\n`;
    }
    if (content) {
      stream += content.replace(/\r?\n/g, '\r\n');
    }
    return stream;
  }, [prompt, command, content]);

  // Dynamically calculate and fit xterm dimensions to display 100% of output without scrollbars
  const adjustTerminalHeight = useCallback((term: Terminal) => {
    if (!term || !containerRef.current || containerRef.current.clientWidth < 80) return;
    const dims = fitRef.current?.proposeDimensions();
    const cols = dims ? Math.max(40, dims.cols) : term.cols;

    // Scan for actual used rows from bottom of buffer to avoid viewport height over-allocation
    let lastUsedRow = 0;
    const buf = term.buffer.active;
    for (let i = buf.length - 1; i >= 0; i--) {
      const line = buf.getLine(i);
      if (line && line.translateToString(true).trim().length > 0) {
        lastUsedRow = i + 1;
        break;
      }
    }
    const rawLineCount = (prompt || command ? 1 : 0) + (content ? content.trim().split(/\r?\n/).length : 0);
    const targetRows = Math.max(1, lastUsedRow, rawLineCount);

    setRenderedRows(targetRows);
    term.resize(cols, targetRows);

    const xtermCore = (term as unknown as {
      _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } };
    })._core;
    const cellHeight = xtermCore?._renderService?.dimensions?.css?.cell?.height || 17;
    containerRef.current.style.height = `${targetRows * cellHeight}px`;
  }, [prompt, command, content]);

  const initialStatusRef = useRef(status);
  initialStatusRef.current = status;
  const initialThemeRef = useRef(theme.terminal);
  initialThemeRef.current = theme.terminal;
  const buildStreamTextRef = useRef(buildStreamText);
  buildStreamTextRef.current = buildStreamText;
  const adjustTerminalHeightRef = useRef(adjustTerminalHeight);
  adjustTerminalHeightRef.current = adjustTerminalHeight;

  // Initialize xterm instance
  useEffect(() => {
    if (!containerRef.current) return;
    const initStatus = initialStatusRef.current;
    const initTermTheme = initialThemeRef.current;
    const initAppearance = getAppearance();

    const term = new Terminal({
      cols: 100,
      rows: 1,
      cursorBlink: initStatus === 'running' && initAppearance.cursorBlink,
      cursorStyle: initStatus === 'running' ? initAppearance.cursorStyle : 'underline',
      disableStdin: true,
      convertEol: true,
      allowTransparency: true,
      scrollback: 5000,
      fontFamily: getEffectiveTerminalFontFamily(initAppearance),
      fontSize: initAppearance.terminalFontSize,
      lineHeight: Math.max(1.0, Math.min(2.0, initAppearance.terminalLineHeight)),
      drawBoldTextInBrightColors: true,
      minimumContrastRatio: 4.5,
      theme: {
        background: hasBgImageRef.current ? 'rgba(0, 0, 0, 0)' : (initTermTheme.background || '#090d16'),
        foreground: initTermTheme.foreground || '#e2e8f0',
        cursor: initStatus === 'running' ? (initTermTheme.cursor || '#38bdf8') : 'transparent',
        cursorAccent: initTermTheme.cursorAccent,
        selectionBackground: initTermTheme.selectionBackground,
        selectionForeground: initTermTheme.selectionForeground,
        black: initTermTheme.black,
        red: initTermTheme.red,
        green: initTermTheme.green,
        yellow: initTermTheme.yellow,
        blue: initTermTheme.blue,
        magenta: initTermTheme.magenta,
        cyan: initTermTheme.cyan,
        white: initTermTheme.white,
        brightBlack: initTermTheme.brightBlack,
        brightRed: initTermTheme.brightRed,
        brightGreen: initTermTheme.brightGreen,
        brightYellow: initTermTheme.brightYellow,
        brightBlue: initTermTheme.brightBlue,
        brightMagenta: initTermTheme.brightMagenta,
        brightCyan: initTermTheme.brightCyan,
        brightWhite: initTermTheme.brightWhite,
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);

    termRef.current = term;
    fitRef.current = fitAddon;

    const fullStream = buildStreamTextRef.current();
    if (fullStream) {
      term.write(fullStream, () => {
        adjustTerminalHeightRef.current(term);
      });
    } else {
      adjustTerminalHeightRef.current(term);
    }

    const resizeObserver = new ResizeObserver(() => {
      try {
        if (termRef.current) {
          adjustTerminalHeightRef.current(termRef.current);
        }
      } catch (nonFatalErr) { reportNonFatalError('XtermBlock', nonFatalErr); }
    });

    resizeObserver.observe(containerRef.current);

    return () => {
      resizeObserver.disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  // Update content when streaming or changing
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    term.reset();
    const fullStream = buildStreamText();
    if (fullStream) {
      term.write(fullStream, () => {
        adjustTerminalHeight(term);
      });
    } else {
      adjustTerminalHeight(term);
    }
  }, [buildStreamText, adjustTerminalHeight]);

  // Update theme dynamically
  useEffect(() => {
    if (!termRef.current) return;
    termRef.current.options.theme = {
      ...termRef.current.options.theme,
      background: hasBgImage ? 'rgba(0, 0, 0, 0)' : (theme.terminal.background || '#090d16'),
      foreground: theme.terminal.foreground || '#e2e8f0',
      cursor: status === 'running' ? theme.terminal.cursor : 'transparent',
      cursorAccent: theme.terminal.cursorAccent,
      selectionBackground: theme.terminal.selectionBackground,
      selectionForeground: theme.terminal.selectionForeground,
      black: theme.terminal.black,
      red: theme.terminal.red,
      green: theme.terminal.green,
      yellow: theme.terminal.yellow,
      blue: theme.terminal.blue,
      magenta: theme.terminal.magenta,
      cyan: theme.terminal.cyan,
      white: theme.terminal.white,
      brightBlack: theme.terminal.brightBlack,
      brightRed: theme.terminal.brightRed,
      brightGreen: theme.terminal.brightGreen,
      brightYellow: theme.terminal.brightYellow,
      brightBlue: theme.terminal.brightBlue,
      brightMagenta: theme.terminal.brightMagenta,
      brightCyan: theme.terminal.brightCyan,
      brightWhite: theme.terminal.brightWhite,
    };
  }, [theme, status, hasBgImage]);

  // Update typography & cursor options dynamically
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalFontFamily;
    term.options.fontSize = appearance.terminalFontSize;
    term.options.lineHeight = appearance.terminalLineHeight;
    term.options.cursorStyle = status === 'running' ? appearance.cursorStyle : 'underline';
    term.options.cursorBlink = status === 'running' && appearance.cursorBlink;
    adjustTerminalHeight(term);
  }, [
    terminalFontFamily,
    appearance.terminalFontSize,
    appearance.terminalLineHeight,
    appearance.cursorStyle,
    appearance.cursorBlink,
    status,
    adjustTerminalHeight,
  ]);

  // Copy raw output
  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const copyText = (command ? `${prompt ? `${prompt} ` : ''}${command}\n` : '') + content;
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (nonFatalErr) { reportNonFatalError('XtermBlock', nonFatalErr); }
  }, [prompt, command, content]);

  const isLongOutput = renderedRows > 30;

  return (
    <div className={`group/xblock relative my-0.5 w-full bg-transparent border-none ${className}`}>
      {/* Floating top action bar on hover — non-selectable so terminal selection never copies duration */}
      <div className="absolute top-0 right-2 z-10 flex items-center gap-1.5 select-none opacity-0 group-hover/xblock:opacity-100 transition-opacity bg-slate-900/90 backdrop-blur-sm border border-slate-800/80 rounded-md px-1.5 py-0.5 shadow-md pointer-events-auto">
        {executionTimeMs !== undefined && executionTimeMs > 0 && (
          <span
            aria-label={`${executionTimeMs}ms`}
            data-duration={`${executionTimeMs}ms`}
            className="text-[10px] text-slate-500 font-mono px-1 py-0.2 select-none before:content-[attr(data-duration)]"
          />
        )}
        <button
          type="button"
          onClick={handleCopy}
          title={copied ? t('copied') : t('copy')}
          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
        </button>
        {isLongOutput && (
          <button
            type="button"
            onClick={() => setIsCollapsed((prev) => !prev)}
            title={isCollapsed ? t('expand_details') : t('collapse_details')}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
          >
            {isCollapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        )}
      </div>

      {/* Terminal View Container - Seamless with terminal canvas, zero card padding */}
      {!isCollapsed ? (
        <div className="w-full overflow-hidden">
          <div
            ref={containerRef}
            className="w-full font-mono text-xs select-text xterm-block-canvas"
            style={{ minHeight: '18px' }}
          />
        </div>
      ) : (
        <div
          onClick={() => setIsCollapsed(false)}
          className="py-1 text-xs text-slate-400 font-mono italic cursor-pointer hover:text-slate-200 flex items-center gap-1.5"
        >
          <ChevronRight className="w-3 h-3" />
          <span>{command ? `${command} — ` : ''}{t('expand_details')} ({t('output_lines_count').replace('{count}', String(renderedRows))})</span>
        </div>
      )}
    </div>
  );
};
