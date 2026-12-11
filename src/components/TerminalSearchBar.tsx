import React, { useEffect, useRef } from 'react';
import {
  CaseSensitive,
  ChevronDown,
  ChevronUp,
  Regex,
  Search,
  X,
} from 'lucide-react';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';

export interface TerminalSearchBarProps {
  isOpen: boolean;
  query: string;
  onQueryChange: (next: string) => void;
  caseSensitive: boolean;
  onToggleCaseSensitive: () => void;
  useRegex: boolean;
  onToggleUseRegex: () => void;
  matchCount: number;
  currentIndex: number; // 0-based when matchCount > 0, otherwise -1
  truncated?: boolean;
  regexError?: string | null;
  focusTrigger?: number;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  className?: string;
}

/**
 * Floating terminal search bar shared by Smart/Modern Block Stream, Native Terminal,
 * and Unified Alt-Screen Canvas (`Ctrl+F` / `F3` / `Shift+F3` / `Esc`).
 */
export const TerminalSearchBar: React.FC<TerminalSearchBarProps> = ({
  isOpen,
  query,
  onQueryChange,
  caseSensitive,
  onToggleCaseSensitive,
  useRegex,
  onToggleUseRegex,
  matchCount,
  currentIndex,
  truncated = false,
  regexError = null,
  focusTrigger = 0,
  onPrev,
  onNext,
  onClose,
  className = '',
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.select();
    });
  }, [isOpen, focusTrigger]);

  if (!isOpen) return null;

  const hasQuery = query.length > 0;
  const counterLabel = regexError
    ? t('terminal_search_invalid_regex')
    : !hasQuery
    ? ''
    : matchCount === 0
    ? t('terminal_search_no_results')
    : `${currentIndex >= 0 ? currentIndex + 1 : 0} / ${matchCount}${truncated ? '+' : ''}`;

  return (
    <div
      role="search"
      data-terminal-search-bar="true"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      className={`absolute top-2.5 right-4 z-40 flex items-center gap-1 px-2 py-1.5 rounded-xl border shadow-2xl backdrop-blur-md select-none animate-in fade-in duration-100 ${
        theme.isLight
          ? 'bg-white/95 border-slate-300/90 text-slate-800'
          : 'bg-[#0c1220]/95 border-slate-700/80 text-slate-200'
      } ${className}`}
    >
      <Search className="w-3.5 h-3.5 text-slate-400 shrink-0 ml-0.5" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'Enter' || e.key === 'F3') {
            e.preventDefault();
            if (e.shiftKey) {
              onPrev();
            } else {
              onNext();
            }
          } else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
            e.preventDefault();
            inputRef.current?.select();
          }
        }}
        placeholder={t('terminal_search_placeholder')}
        className={`w-48 sm:w-56 bg-transparent text-xs font-mono focus:outline-none px-1 ${
          theme.isLight
            ? 'text-slate-900 placeholder:text-slate-400'
            : 'text-slate-100 placeholder:text-slate-500'
        }`}
      />

      {counterLabel && (
        <span
          className={`text-[10px] font-mono px-1.5 shrink-0 whitespace-nowrap ${
            regexError || (hasQuery && matchCount === 0)
              ? 'text-rose-400'
              : theme.isLight
              ? 'text-slate-500'
              : 'text-slate-400'
          }`}
          title={regexError || undefined}
        >
          {counterLabel}
        </span>
      )}

      <div
        className={`h-3.5 w-px mx-0.5 shrink-0 ${
          theme.isLight ? 'bg-slate-200' : 'bg-slate-700/80'
        }`}
      />

      <button
        type="button"
        onClick={onToggleCaseSensitive}
        aria-pressed={caseSensitive}
        title={t('terminal_search_match_case')}
        className={`p-1 rounded-md transition-colors cursor-pointer shrink-0 ${
          caseSensitive
            ? 'bg-indigo-500/25 text-indigo-300 border border-indigo-400/50'
            : theme.isLight
            ? 'text-slate-500 hover:bg-slate-100 hover:text-slate-900 border border-transparent'
            : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100 border border-transparent'
        }`}
      >
        <CaseSensitive className="w-3.5 h-3.5" />
      </button>

      <button
        type="button"
        onClick={onToggleUseRegex}
        aria-pressed={useRegex}
        title={t('terminal_search_regex')}
        className={`p-1 rounded-md transition-colors cursor-pointer shrink-0 ${
          useRegex
            ? 'bg-indigo-500/25 text-indigo-300 border border-indigo-400/50'
            : theme.isLight
            ? 'text-slate-500 hover:bg-slate-100 hover:text-slate-900 border border-transparent'
            : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100 border border-transparent'
        }`}
      >
        <Regex className="w-3.5 h-3.5" />
      </button>

      <button
        type="button"
        onClick={onPrev}
        disabled={matchCount === 0}
        title={t('terminal_search_prev')}
        className={`p-1 rounded-md transition-colors shrink-0 disabled:opacity-35 ${
          matchCount > 0 ? 'cursor-pointer' : 'cursor-default'
        } ${
          theme.isLight
            ? 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
        }`}
      >
        <ChevronUp className="w-3.5 h-3.5" />
      </button>

      <button
        type="button"
        onClick={onNext}
        disabled={matchCount === 0}
        title={t('terminal_search_next')}
        className={`p-1 rounded-md transition-colors shrink-0 disabled:opacity-35 ${
          matchCount > 0 ? 'cursor-pointer' : 'cursor-default'
        } ${
          theme.isLight
            ? 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
        }`}
      >
        <ChevronDown className="w-3.5 h-3.5" />
      </button>

      <button
        type="button"
        onClick={onClose}
        title={t('terminal_search_close')}
        className={`p-1 rounded-md transition-colors cursor-pointer shrink-0 ${
          theme.isLight
            ? 'text-slate-500 hover:bg-slate-100 hover:text-slate-900'
            : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
        }`}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
