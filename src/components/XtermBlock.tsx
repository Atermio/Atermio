import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useTheme } from '../utils/theme';
import { useI18n } from '../utils/i18n';
import { Copy, Check, ChevronDown, ChevronRight } from 'lucide-react';

interface XtermBlockProps {
  prompt?: string;
  command?: string;
  content: string;
  status?: 'running' | 'success' | 'error' | 'info' | 'cancelled';
  isSwitch?: boolean;
  executionTimeMs?: number;
  maxRows?: number;
  className?: string;
}

export const XtermBlock: React.FC<XtermBlockProps> = ({
  prompt,
  command,
  content,
  status = 'success',
  isSwitch: _isSwitch = false,
  executionTimeMs,
  maxRows = 40,
  className = '',
}) => {
  const { theme } = useTheme();
  const { t } = useI18n();

  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  const [copied, setCopied] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(false);

  // Assemble full text stream: prompt line + output body
  const buildStreamText = useCallback(() => {
    let stream = '';
    if (prompt || command) {
      const pColor = '\x1b[38;2;52;211;153m'; // Emerald-400
      const cColor = '\x1b[38;2;241;245;249m'; // Slate-100
      const reset = '\x1b[0m';
      const promptStr = prompt || '';
      const hasTrailingSpace = promptStr.endsWith(' ');
      const needsNoSpace = !hasTrailingSpace && (
        (promptStr.endsWith('>') && !promptStr.includes('<')) ||
        promptStr.endsWith('#')
      );
      const promptSep = needsNoSpace || hasTrailingSpace ? '' : ' ';
      const pText = promptStr ? `${pColor}${promptStr}${reset}${promptSep}` : '';
      const cText = command ? `${cColor}${command}${reset}` : '';
      stream += `${pText}${cText}\r\n`;
    }
    if (content) {
      stream += content.replace(/\r?\n/g, '\r\n');
    }
    return stream;
  }, [prompt, command, content]);

  const rawLines = content ? content.split(/\r?\n/) : [];
  const totalLineCount = (prompt || command ? 1 : 0) + Math.max(content ? rawLines.length : 0, 1);
  const isLongOutput = totalLineCount > 25;

  // Initialize xterm instance
  useEffect(() => {
    if (!containerRef.current) return;

    const term = new Terminal({
      cols: 100,
      rows: Math.min(totalLineCount, maxRows),
      cursorBlink: status === 'running',
      cursorStyle: status === 'running' ? 'block' : 'underline',
      disableStdin: true,
      convertEol: true,
      allowTransparency: true,
      scrollback: 2000,
      fontFamily: 'Cascadia Code, Consolas, Fira Code, monospace',
      fontSize: 12,
      lineHeight: 1.25,
      theme: {
        background: 'transparent',
        foreground: theme.terminal.foreground || '#e2e8f0',
        cursor: status === 'running' ? (theme.terminal.cursor || '#38bdf8') : 'transparent',
        selectionBackground: 'rgba(99, 102, 241, 0.35)',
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
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);

    termRef.current = term;
    fitRef.current = fitAddon;

    try {
      const dims = fitAddon.proposeDimensions();
      if (dims) {
        term.resize(Math.max(40, dims.cols), Math.min(Math.max(1, totalLineCount), maxRows));
      }
    } catch {}

    const fullStream = buildStreamText();
    if (fullStream) {
      term.write(fullStream);
    }

    const resizeObserver = new ResizeObserver(() => {
      try {
        const dims = fitAddon.proposeDimensions();
        if (dims) {
          term.resize(Math.max(40, dims.cols), Math.min(Math.max(1, totalLineCount), maxRows));
        }
      } catch {}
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
    const fit = fitRef.current;
    if (!term) return;

    term.reset();
    const fullStream = buildStreamText();
    if (fullStream) {
      term.write(fullStream);
    }

    // Dynamic dimension calculation: fit width, hug height
    const dims = fit?.proposeDimensions();
    const cols = dims ? Math.max(40, dims.cols) : term.cols;
    const targetRows = Math.min(Math.max(1, totalLineCount), maxRows);
    term.resize(cols, targetRows);
  }, [buildStreamText, totalLineCount, maxRows]);

  // Update theme dynamically
  useEffect(() => {
    if (!termRef.current) return;
    termRef.current.options.theme = {
      ...termRef.current.options.theme,
      foreground: theme.terminal.foreground || '#e2e8f0',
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
  }, [theme]);

  // Copy raw output
  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const copyText = (command ? `${prompt ? `${prompt} ` : ''}${command}\n` : '') + content;
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }, [prompt, command, content]);

  return (
    <div className={`group/xblock relative my-1.5 rounded-lg border border-slate-800/80 bg-[#090d16]/90 shadow-sm transition-all hover:border-slate-700/80 ${className}`}>
      {/* Top action bar on hover */}
      <div className="absolute top-1.5 right-2 z-10 flex items-center gap-1 opacity-0 group-hover/xblock:opacity-100 transition-opacity">
        {executionTimeMs !== undefined && executionTimeMs > 0 && (
          <span className="text-[10px] text-slate-500 font-mono px-1.5 py-0.5 rounded bg-slate-900/80 border border-slate-800/60">
            {executionTimeMs}ms
          </span>
        )}
        <button
          type="button"
          onClick={handleCopy}
          title={copied ? t('copied') : t('copy')}
          className="p-1 rounded bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
        </button>
        {isLongOutput && (
          <button
            type="button"
            onClick={() => setIsCollapsed((prev) => !prev)}
            title={isCollapsed ? t('expand_details') : t('collapse_details')}
            className="p-1 rounded bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
          >
            {isCollapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        )}
      </div>

      {/* Terminal View Container */}
      {!isCollapsed ? (
        <div className="p-2 overflow-hidden">
          <div
            ref={containerRef}
            className="w-full font-mono text-xs select-text overflow-x-auto"
            style={{ minHeight: '22px' }}
          />
        </div>
      ) : (
        <div
          onClick={() => setIsCollapsed(false)}
          className="px-3 py-1.5 text-xs text-slate-400 font-mono italic cursor-pointer hover:text-slate-200 hover:bg-slate-800/40 transition-colors flex items-center gap-1.5"
        >
          <ChevronRight className="w-3 h-3" />
          <span>{command ? `${command} — ` : ''}{t('expand_details')} ({t('output_lines_count').replace('{count}', String(totalLineCount))})</span>
        </div>
      )}
    </div>
  );
};
