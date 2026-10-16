import React, { useEffect, useRef } from 'react';
import { Copy, Clipboard, Trash2, CheckSquare, Sparkles } from 'lucide-react';

interface TerminalContextMenuProps {
  x: number;
  y: number;
  hasSelection: boolean;
  onCopy: () => void;
  onPaste: () => void;
  onClear: () => void;
  onSelectAll: () => void;
  onAskAiWithSelection?: () => void;
  onClose: () => void;
}

export const TerminalContextMenu: React.FC<TerminalContextMenuProps> = ({
  x,
  y,
  hasSelection,
  onCopy,
  onPaste,
  onClear,
  onSelectAll,
  onAskAiWithSelection,
  onClose,
}) => {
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
  const adjustedX = Math.min(x, window.innerWidth - 180);
  const adjustedY = Math.min(y, window.innerHeight - 200);

  return (
    <div
      ref={menuRef}
      style={{ left: adjustedX, top: adjustedY }}
      className="fixed z-50 min-w-[170px] bg-[#0e1626] border border-slate-700/80 rounded-lg shadow-2xl py-1 text-xs text-slate-200 select-none animate-in fade-in zoom-in-95 duration-100 backdrop-blur-md"
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* 复制 */}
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
          <span>复制</span>
        </div>
        <span className="text-[10px] text-slate-400">Ctrl+C</span>
      </button>

      {/* 粘贴 */}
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
          <span>粘贴</span>
        </div>
        <span className="text-[10px] text-slate-400">Ctrl+V</span>
      </button>

      {/* AI 诊断选中文本 */}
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
            <span>AI 分析选中文本</span>
          </div>
        </button>
      )}

      <div className="h-px bg-slate-800 my-1" />

      {/* 全选 */}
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
          <span>全选</span>
        </div>
        <span className="text-[10px] text-slate-400">Ctrl+A</span>
      </button>

      {/* 清屏 */}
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
          <span>清空屏幕</span>
        </div>
        <span className="text-[10px] text-slate-400">Ctrl+L</span>
      </button>
    </div>
  );
};
