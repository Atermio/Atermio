import React, { useEffect, useRef } from 'react';
import {
  Copy,
  Clipboard,
  Trash2,
  CheckSquare,
  Sparkles,
  Columns,
  Rows,
  ArrowLeft,
  ArrowUp,
  Maximize2,
  Ungroup,
  X,
  Eye,
  EyeOff,
  FoldVertical,
  UnfoldVertical,
  Link2,
  ExternalLink,
} from 'lucide-react';
import { useI18n } from '../utils/i18n';
import { Z_INDEX } from '../utils/zIndex';

interface TerminalContextMenuProps {
  x: number;
  y: number;
  hasSelection: boolean;
  linkUrl?: string;
  onCopyLink?: (url: string) => void;
  onOpenLink?: (url: string) => void;
  isSplitMode?: boolean;
  onSplitScreen?: (direction: 'right' | 'down' | 'left' | 'up') => void;
  onUnsplitPane?: () => void;
  onCloseSplit?: () => void;
  onRestoreSingle?: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onClear: () => void;
  onSelectAll: () => void;
  onAskAiWithSelection?: () => void;
  showAiProcess: boolean;
  onToggleAiProcess: () => void;
  hasCollapsibleOutputs?: boolean;
  allOutputsCollapsed?: boolean;
  hasCollapsedOutputs?: boolean;
  onCollapseAllOutputs?: () => void;
  onExpandAllOutputs?: () => void;
  onClose: () => void;
}

export const TerminalContextMenu: React.FC<TerminalContextMenuProps> = ({
  x,
  y,
  hasSelection,
  linkUrl,
  onCopyLink,
  onOpenLink,
  isSplitMode = false,
  onSplitScreen,
  onUnsplitPane,
  onCloseSplit,
  onRestoreSingle,
  onCopy,
  onPaste,
  onClear,
  onSelectAll,
  onAskAiWithSelection,
  showAiProcess,
  onToggleAiProcess,
  hasCollapsibleOutputs = false,
  allOutputsCollapsed = false,
  hasCollapsedOutputs = false,
  onCollapseAllOutputs,
  onExpandAllOutputs,
  onClose,
}) => {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);

  // Close when clicking outside or pressing Escape
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    window.addEventListener('mousedown', handleOutsideClick, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', handleOutsideClick, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [onClose]);

  // Adjust position so it doesn't overflow screen bounds
  const adjustedX = Math.min(x, window.innerWidth - 210);
  const adjustedY = Math.min(y, window.innerHeight - 410);

  return (
    <div
      ref={menuRef}
      data-industrial-menu="true"
      style={{ left: adjustedX, top: adjustedY, zIndex: Z_INDEX.contextMenu }}
      className="fixed min-w-[190px] bg-[#0e1626]/95 border border-slate-700/80 rounded-lg shadow-2xl py-1 text-xs text-slate-200 select-none animate-in fade-in zoom-in-95 duration-100 backdrop-blur-md"
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Direct link actions when right-clicking a URL */}
      {linkUrl && (
        <>
          {onCopyLink && (
            <button
              type="button"
              onClick={() => {
                onCopyLink(linkUrl);
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-indigo-600 hover:text-white text-sky-300 transition-colors cursor-pointer"
            >
              <Link2 className="w-3.5 h-3.5 text-sky-400" />
              <span>{t('terminal_copy_link')}</span>
            </button>
          )}
          {onOpenLink && /^https?:\/\//i.test(linkUrl) && (
            <button
              type="button"
              onClick={() => {
                onOpenLink(linkUrl);
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-indigo-600 hover:text-white text-sky-300 transition-colors cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5 text-sky-400" />
              <span>{t('terminal_open_link')}</span>
            </button>
          )}
          <div className="h-px bg-slate-800 my-1" />
        </>
      )}

      {/* Copy */}
      <button
        type="button"
        disabled={!hasSelection}
        onClick={() => {
          onCopy();
          onClose();
        }}
        className={`w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left transition-colors ${
          hasSelection
            ? 'hover:bg-indigo-600 hover:text-white cursor-pointer'
            : 'text-slate-500 cursor-not-allowed opacity-50'
        }`}
      >
        <div className="flex items-center gap-2">
          <Copy className="w-3.5 h-3.5" />
          <span>{t('copy')}</span>
        </div>
        <span className="text-[10px] text-slate-400">Ctrl+C</span>
      </button>

      {/* Paste */}
      <button
        type="button"
        onClick={() => {
          onPaste();
          onClose();
        }}
        className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <Clipboard className="w-3.5 h-3.5" />
          <span>{t('terminal_paste')}</span>
        </div>
        <span className="text-[10px] text-slate-400">Ctrl+V</span>
      </button>

      {/* AI diagnose selected text */}
      {hasSelection && onAskAiWithSelection && (
        <button
          type="button"
          onClick={() => {
            onAskAiWithSelection();
            onClose();
          }}
          className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white text-indigo-300 transition-colors cursor-pointer"
        >
          <div className="flex items-center gap-2">
            <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
            <span>{t('terminal_ai_analyze')}</span>
          </div>
        </button>
      )}

      <button
        type="button"
        onClick={() => {
          onToggleAiProcess();
          onClose();
        }}
        className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-indigo-600 hover:text-white text-cyan-300 transition-colors cursor-pointer"
      >
        {showAiProcess ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
        <span>{showAiProcess ? t('terminal_hide_ai_process') : t('terminal_show_ai_process')}</span>
      </button>

      {/* Collapse / Expand all command outputs (Modern / AI Block Stream mode) */}
      {hasCollapsibleOutputs && onCollapseAllOutputs && onExpandAllOutputs && (
        <>
          {!allOutputsCollapsed && (
            <button
              type="button"
              onClick={() => {
                onCollapseAllOutputs();
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-indigo-600 hover:text-white text-slate-200 transition-colors cursor-pointer"
            >
              <FoldVertical className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('terminal_collapse_all_outputs')}</span>
            </button>
          )}
          {hasCollapsedOutputs && (
            <button
              type="button"
              onClick={() => {
                onExpandAllOutputs();
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-indigo-600 hover:text-white text-slate-200 transition-colors cursor-pointer"
            >
              <UnfoldVertical className="w-3.5 h-3.5 text-sky-400" />
              <span>{t('terminal_expand_all_outputs')}</span>
            </button>
          )}
        </>
      )}

      {/* Split screen options */}
      {onSplitScreen && (
        <>
          <div className="h-px bg-slate-800 my-1" />

          <button
            type="button"
            onClick={() => {
              onSplitScreen('right');
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer"
          >
            <div className="flex items-center gap-2 text-indigo-300 hover:text-white">
              <Columns className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('terminal_split_right')}</span>
            </div>
            <span className="text-[10px] text-slate-400">{t('terminal_horizontal')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              onSplitScreen('down');
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer"
          >
            <div className="flex items-center gap-2 text-indigo-300 hover:text-white">
              <Rows className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('terminal_split_down')}</span>
            </div>
            <span className="text-[10px] text-slate-400">{t('terminal_vertical')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              onSplitScreen('left');
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer"
          >
            <div className="flex items-center gap-2 text-slate-300 hover:text-white">
              <ArrowLeft className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('terminal_split_left')}</span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              onSplitScreen('up');
              onClose();
            }}
            className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer"
          >
            <div className="flex items-center gap-2 text-slate-300 hover:text-white">
              <ArrowUp className="w-3.5 h-3.5 text-indigo-400" />
              <span>{t('terminal_split_up')}</span>
            </div>
          </button>

          {isSplitMode && onUnsplitPane && (
            <button
              type="button"
              onClick={() => {
                onUnsplitPane();
                onClose();
              }}
              title={t('terminal_unsplit_pane_tip')}
              className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer text-sky-300 hover:text-white"
            >
              <div className="flex items-center gap-2">
                <Ungroup className="w-3.5 h-3.5 text-sky-400" />
                <span>{t('terminal_unsplit_pane')}</span>
              </div>
            </button>
          )}

          {isSplitMode && onCloseSplit && (
            <button
              type="button"
              onClick={() => {
                onCloseSplit();
                onClose();
              }}
              title={t('terminal_close_split_pane_tip')}
              className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer text-rose-300 hover:text-white"
            >
              <div className="flex items-center gap-2">
                <X className="w-3.5 h-3.5 text-rose-400" />
                <span>{t('terminal_close_split_pane')}</span>
              </div>
            </button>
          )}

          {isSplitMode && onRestoreSingle && (
            <button
              type="button"
              onClick={() => {
                onRestoreSingle();
                onClose();
              }}
              className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer text-amber-300 hover:text-white"
            >
              <div className="flex items-center gap-2">
                <Maximize2 className="w-3.5 h-3.5 text-amber-400" />
                <span>{t('terminal_restore_single')}</span>
              </div>
            </button>
          )}
        </>
      )}

      <div className="h-px bg-slate-800 my-1" />

      {/* Select All */}
      <button
        type="button"
        onClick={() => {
          onSelectAll();
          onClose();
        }}
        className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-indigo-600 hover:text-white transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <CheckSquare className="w-3.5 h-3.5" />
          <span>{t('terminal_select_all')}</span>
        </div>
        <span className="text-[10px] text-slate-400">Ctrl+A</span>
      </button>

      {/* Clear Screen */}
      <button
        type="button"
        onClick={() => {
          onClear();
          onClose();
        }}
        className="w-full px-3 py-1.5 flex items-center justify-between gap-3 text-left hover:bg-rose-600 hover:text-white transition-colors cursor-pointer text-slate-300 hover:text-white"
      >
        <div className="flex items-center gap-2">
          <Trash2 className="w-3.5 h-3.5" />
          <span>{t('clear_screen')}</span>
        </div>
        <span className="text-[10px] text-slate-400">Ctrl+L</span>
      </button>

      {/* Bottom operation tips */}
      <div className="px-3 py-1.5 mt-1 border-t border-slate-800/90 text-[10px] text-slate-400/80 bg-slate-900/60 rounded-b-lg select-none">
        <span>{t('terminal_context_tip')}</span>
      </div>
    </div>
  );
};
