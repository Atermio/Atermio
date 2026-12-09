import React, { useRef, useState, useEffect, useCallback } from 'react';
import {
  Pin,
  PinOff,
  Play,
  Plus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Terminal,
  Pencil,
  Check,
  X,
  Rows3,
} from 'lucide-react';
import { Snippet } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import {
  localizeSnippet,
  getPinnedSnippets,
  isPinnedBarCollapsed,
  setPinnedBarCollapsed,
  getPinnedBarRows,
  setPinnedBarRows,
  PINNED_BAR_ROW_OPTIONS,
  unpinSnippet,
  renameSnippet,
  PINNED_SNIPPETS_UPDATED_EVENT,
  OPEN_SNIPPETS_MODAL_EVENT,
} from '../utils/pinnedSnippets';
import { GHOST_SOURCES_UPDATED_EVENT } from '../utils/ghostTemplates';

interface PinnedSnippetsBarProps {
  /** Target session ID that receives executed / inserted commands */
  targetSessionId: string;
  /** Optional controlled override; falls back to self-synced pinned snippets store */
  snippets?: Snippet[];
  collapsed?: boolean;
  onExecuteCommand?: (command: string) => void;
  onInsertCommand?: (command: string) => void;
  onUnpin?: (id: string) => void;
  onOpenSnippets?: () => void;
  onCollapse?: () => void;
}

interface ChipMenuState {
  x: number;
  y: number;
  snippet: Snippet;
  shortcutSlot: number | null;
}

export const PinnedSnippetsBar: React.FC<PinnedSnippetsBarProps> = ({
  targetSessionId,
  snippets: propSnippets,
  collapsed: propCollapsed,
  onExecuteCommand,
  onInsertCommand,
  onUnpin,
  onOpenSnippets,
  onCollapse,
}) => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const stripRef = useRef<HTMLDivElement>(null);

  const [internalSnippets, setInternalSnippets] = useState<Snippet[]>(() =>
    propSnippets !== undefined ? propSnippets : getPinnedSnippets()
  );
  const [internalCollapsed, setInternalCollapsed] = useState<boolean>(() =>
    propCollapsed !== undefined ? propCollapsed : isPinnedBarCollapsed()
  );
  const [pinnedRows, setPinnedRows] = useState<number>(() => getPinnedBarRows());
  const [rowsMenuPos, setRowsMenuPos] = useState<{ x: number; y: number } | null>(null);
  const rowsBtnRef = useRef<HTMLButtonElement>(null);
  const [, setTitleSyncTick] = useState(0);
  const [hasHorizontalOverflow, setHasHorizontalOverflow] = useState(false);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [chipMenu, setChipMenu] = useState<ChipMenuState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renamingValue, setRenamingValue] = useState('');

  const snippets = propSnippets !== undefined ? propSnippets : internalSnippets;
  const collapsed = propCollapsed !== undefined ? propCollapsed : internalCollapsed;

  useEffect(() => {
    const sync = () => {
      if (propSnippets === undefined) setInternalSnippets(getPinnedSnippets());
      if (propCollapsed === undefined) setInternalCollapsed(isPinnedBarCollapsed());
      setPinnedRows(getPinnedBarRows());
      setTitleSyncTick((n) => n + 1);
    };
    window.addEventListener(PINNED_SNIPPETS_UPDATED_EVENT, sync);
    window.addEventListener(GHOST_SOURCES_UPDATED_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PINNED_SNIPPETS_UPDATED_EVENT, sync);
      window.removeEventListener(GHOST_SOURCES_UPDATED_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, [propSnippets, propCollapsed]);

  const updateScrollState = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const overflowing = el.scrollWidth > el.clientWidth + 2;
    setHasHorizontalOverflow(overflowing);
    setCanScrollLeft(overflowing && el.scrollLeft > 2);
    setCanScrollRight(overflowing && el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  useEffect(() => {
    if (snippets.length === 0 || collapsed || pinnedRows > 1) {
      setHasHorizontalOverflow(false);
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }
    const el = stripRef.current;
    if (!el) return;
    updateScrollState();
    const ro = new ResizeObserver(() => updateScrollState());
    ro.observe(el);
    return () => ro.disconnect();
  }, [snippets, collapsed, pinnedRows, renamingId, updateScrollState]);

  useEffect(() => {
    if (!rowsMenuPos) return;
    const close = () => setRowsMenuPos(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRowsMenuPos(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [rowsMenuPos]);

  useEffect(() => {
    if (!chipMenu) return;
    const close = () => setChipMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setChipMenu(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [chipMenu]);

  if (snippets.length === 0 || collapsed) {
    return null;
  }

  const handleExecute = (cmd: string) => {
    if (onExecuteCommand) {
      onExecuteCommand(cmd);
      return;
    }
    if (!targetSessionId) return;
    window.dispatchEvent(
      new CustomEvent('aiterminal-broadcast-command', {
        detail: {
          commandsBySessionId: { [targetSessionId]: cmd },
        },
      })
    );
  };

  const handleInsert = (cmd: string) => {
    if (onInsertCommand) {
      onInsertCommand(cmd);
      return;
    }
    if (!targetSessionId) return;
    window.dispatchEvent(
      new CustomEvent('aiterminal-insert-command', {
        detail: { command: cmd, targetSessionId },
      })
    );
  };

  const handleUnpin = (id: string) => {
    if (onUnpin) {
      onUnpin(id);
    } else {
      unpinSnippet(id);
    }
  };

  const handleOpenSnippets = () => {
    if (onOpenSnippets) {
      onOpenSnippets();
    } else {
      window.dispatchEvent(new CustomEvent(OPEN_SNIPPETS_MODAL_EVENT));
    }
  };

  const handleCollapse = () => {
    if (onCollapse) {
      onCollapse();
    } else {
      setPinnedBarCollapsed(true);
    }
  };

  const handleStartRename = (snippet: Snippet) => {
    setChipMenu(null);
    setRenamingId(snippet.id);
    setRenamingValue(localizeSnippet(snippet, lang).title);
  };

  const handleCommitRename = (id: string) => {
    renameSnippet(id, renamingValue);
    setRenamingId(null);
  };

  const handleWheelScroll = (e: React.WheelEvent<HTMLDivElement>) => {
    if (pinnedRows > 1) return;
    const el = stripRef.current;
    if (!el) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) {
      el.scrollLeft += e.deltaY;
      updateScrollState();
    }
  };

  const handleToggleRowsMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (rowsMenuPos) {
      setRowsMenuPos(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const menuW = 132;
    const menuH = 196;
    const x = Math.min(Math.max(8, rect.right - menuW), window.innerWidth - menuW - 8);
    const y = Math.max(8, rect.top - menuH - 6);
    setRowsMenuPos({ x, y });
  };

  const isMultiRow = pinnedRows > 1;
  const multiRowMaxHeightPx = pinnedRows * 22 - 4;

  const scrollByDelta = (delta: number) => {
    const el = stripRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: 'smooth' });
  };

  return (
    <>
      <div
        data-testid="pinned-snippets-bar"
        data-pinned-rows={pinnedRows}
        className={`${
          isMultiRow ? 'py-1 items-start' : 'h-6 items-center'
        } border-t px-2.5 flex gap-1.5 select-none flex-shrink-0`}
        style={{
          backgroundColor: theme.id === 'default' ? 'rgba(9, 14, 26, 0.92)' : theme.ui.sidebarBg,
          borderColor: theme.ui.borderColor,
          color: theme.ui.textColor,
        }}
      >
        {/* Minimal pin anchor icon */}
        <button
          type="button"
          onClick={handleOpenSnippets}
          className={`p-0.5 rounded transition-colors flex-shrink-0 cursor-pointer ${
            isMultiRow ? 'mt-[1px]' : ''
          } ${
            theme.isLight
              ? 'text-indigo-600/80 hover:text-indigo-800 hover:bg-indigo-100/80'
              : 'text-indigo-400/75 hover:text-indigo-300 hover:bg-indigo-950/70'
          }`}
          title={t('pinned_bar_manage_tip')}
          aria-label={t('pinned_bar_manage_tip')}
        >
          <Pin className="w-2.5 h-2.5" />
        </button>

        {/* Fixed left scroll chevron slot (stays mounted while overflowing to prevent layout-shift misclicks on the leftmost command) */}
        {!isMultiRow && hasHorizontalOverflow && (
          <div
            className={`flex items-center pr-1 border-r flex-shrink-0 ${
              theme.isLight ? 'border-slate-200' : 'border-slate-800/80'
            }`}
          >
            <button
              type="button"
              data-testid="pinned-bar-scroll-left"
              disabled={!canScrollLeft}
              onClick={(e) => {
                e.stopPropagation();
                if (canScrollLeft) scrollByDelta(-140);
              }}
              className={`w-5 h-[18px] inline-flex items-center justify-center rounded border flex-shrink-0 transition-colors ${
                canScrollLeft
                  ? theme.isLight
                    ? 'bg-slate-100/90 border-slate-200/90 text-slate-600 hover:text-slate-900 hover:bg-slate-200/80 cursor-pointer'
                    : 'bg-slate-900/90 border-slate-700/80 text-slate-300 hover:text-white hover:bg-slate-800 hover:border-slate-600 cursor-pointer'
                  : theme.isLight
                  ? 'bg-slate-100/40 border-slate-200/50 text-slate-300 cursor-default'
                  : 'bg-slate-900/40 border-slate-800/60 text-slate-600 cursor-default'
              }`}
              title={t('pinned_bar_scroll_left')}
              aria-label={t('pinned_bar_scroll_left')}
            >
              <ChevronLeft className="w-3 h-3" />
            </button>
          </div>
        )}

        {/* Single-row horizontal scroll OR customizable multi-row flex-wrap chips */}
        <div
          ref={stripRef}
          data-testid="pinned-snippets-strip"
          onWheel={handleWheelScroll}
          onScroll={updateScrollState}
          style={isMultiRow ? { maxHeight: `${multiRowMaxHeightPx}px` } : undefined}
          className={
            isMultiRow
              ? 'flex-1 min-w-0 flex flex-wrap items-start content-start gap-1 overflow-y-auto overflow-x-hidden custom-scrollbar pr-1'
              : 'flex-1 min-w-0 flex items-center gap-1 overflow-x-auto overflow-y-hidden no-scrollbar px-1'
          }
        >
          {snippets.map((item, idx) => {
            const loc = localizeSnippet(item, lang);
            const shortcutSlot = idx < 9 ? idx + 1 : null;
            const shortcutBadge = shortcutSlot ? ` (Alt+${shortcutSlot})` : '';
            const tooltip = `${loc.title}${shortcutBadge}\n$ ${item.command}\n\n${t('pinned_bar_item_tip')}`;

            if (renamingId === item.id) {
              return (
                <div
                  key={item.id}
                  className={`inline-flex items-center gap-0.5 h-[19px] px-1 rounded border flex-shrink-0 ${
                    theme.isLight
                      ? 'bg-white border-indigo-400'
                      : 'bg-[#080d1a] border-indigo-500/80'
                  }`}
                >
                  <input
                    type="text"
                    value={renamingValue}
                    onChange={(e) => setRenamingValue(e.target.value)}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleCommitRename(item.id);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setRenamingId(null);
                      }
                    }}
                    placeholder={t('pinned_rename_placeholder')}
                    autoFocus
                    className={`w-28 bg-transparent text-[10px] leading-none focus:outline-none ${
                      theme.isLight ? 'text-slate-800' : 'text-slate-100'
                    }`}
                  />
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleCommitRename(item.id)}
                    className="p-0.5 text-emerald-400 hover:text-emerald-300 cursor-pointer"
                    title={t('snippets_rename_save')}
                  >
                    <Check className="w-2.5 h-2.5" />
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setRenamingId(null)}
                    className="p-0.5 text-slate-400 hover:text-slate-200 cursor-pointer"
                    title={t('snippets_rename_cancel')}
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              );
            }

            return (
              <button
                key={item.id}
                type="button"
                onClick={(e) => {
                  if (e.shiftKey) {
                    handleInsert(item.command);
                  } else {
                    handleExecute(item.command);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const menuW = 196;
                  const menuH = 140;
                  const x = Math.min(Math.max(8, e.clientX), window.innerWidth - menuW - 8);
                  const y = Math.max(8, e.clientY - menuH - 6);
                  setChipMenu({ x, y, snippet: item, shortcutSlot });
                }}
                title={tooltip}
                className={`group/pin inline-flex items-center gap-1 h-[18px] px-1.5 rounded border text-[10px] leading-none whitespace-nowrap flex-shrink-0 transition-colors cursor-pointer ${
                  theme.isLight
                    ? 'bg-white/95 border-slate-200/90 text-slate-700 hover:bg-indigo-50 hover:border-indigo-300 hover:text-indigo-900'
                    : 'bg-slate-900/90 border-slate-800 text-slate-300 hover:bg-indigo-950/70 hover:border-indigo-500/45 hover:text-slate-100'
                }`}
              >
                {shortcutSlot !== null ? (
                  <span
                    className={`font-mono text-[9px] leading-none flex-shrink-0 ${
                      theme.isLight
                        ? 'text-indigo-500/80 group-hover/pin:text-indigo-700'
                        : 'text-indigo-400/75 group-hover/pin:text-indigo-300'
                    }`}
                  >
                    {shortcutSlot}
                  </span>
                ) : (
                  <Play className="w-2 h-2 text-emerald-400/70 group-hover/pin:text-emerald-300 fill-current flex-shrink-0" />
                )}
                <span className="max-w-[116px] truncate">{loc.title}</span>
              </button>
            );
          })}
        </div>

        {/* Fixed right scroll chevron slot (stays mounted while overflowing to prevent layout-shift misclicks on the rightmost command) */}
        {!isMultiRow && hasHorizontalOverflow && (
          <div
            className={`flex items-center pl-1 border-l flex-shrink-0 ${
              theme.isLight ? 'border-slate-200' : 'border-slate-800/80'
            }`}
          >
            <button
              type="button"
              data-testid="pinned-bar-scroll-right"
              disabled={!canScrollRight}
              onClick={(e) => {
                e.stopPropagation();
                if (canScrollRight) scrollByDelta(140);
              }}
              className={`w-5 h-[18px] inline-flex items-center justify-center rounded border flex-shrink-0 transition-colors ${
                canScrollRight
                  ? theme.isLight
                    ? 'bg-slate-100/90 border-slate-200/90 text-slate-600 hover:text-slate-900 hover:bg-slate-200/80 cursor-pointer'
                    : 'bg-slate-900/90 border-slate-700/80 text-slate-300 hover:text-white hover:bg-slate-800 hover:border-slate-600 cursor-pointer'
                  : theme.isLight
                  ? 'bg-slate-100/40 border-slate-200/50 text-slate-300 cursor-default'
                  : 'bg-slate-900/40 border-slate-800/60 text-slate-600 cursor-default'
              }`}
              title={t('pinned_bar_scroll_right')}
              aria-label={t('pinned_bar_scroll_right')}
            >
              <ChevronRight className="w-3 h-3" />
            </button>
          </div>
        )}

        {/* Right-side compact controls: Row count selector + Add/Manage + Collapse */}
        <div
          className={`flex items-center gap-0.5 pl-1 border-l flex-shrink-0 ${
            theme.isLight ? 'border-slate-200' : 'border-slate-800/80'
          }`}
        >
          <button
            ref={rowsBtnRef}
            type="button"
            data-testid="pinned-bar-rows-btn"
            onClick={handleToggleRowsMenu}
            className={`inline-flex items-center gap-0.5 px-1 py-0.5 rounded text-[10px] font-mono leading-none transition-colors cursor-pointer ${
              rowsMenuPos || isMultiRow
                ? theme.isLight
                  ? 'text-indigo-700 bg-indigo-100/80 hover:bg-indigo-200/70'
                  : 'text-indigo-300 bg-indigo-500/15 hover:bg-indigo-500/25'
                : theme.isLight
                ? 'text-slate-500 hover:text-indigo-700 hover:bg-slate-200/70'
                : 'text-slate-400 hover:text-indigo-300 hover:bg-slate-800/80'
            }`}
            title={t('pinned_bar_rows_tip')}
            aria-label={t('pinned_bar_rows_tip')}
          >
            <Rows3 className="w-2.5 h-2.5" />
            <span>{pinnedRows}</span>
          </button>
          <button
            type="button"
            onClick={handleOpenSnippets}
            className={`p-0.5 rounded transition-colors cursor-pointer ${
              theme.isLight
                ? 'text-slate-500 hover:text-indigo-700 hover:bg-slate-200/70'
                : 'text-slate-400 hover:text-indigo-300 hover:bg-slate-800/80'
            }`}
            title={t('pinned_bar_add_tip')}
          >
            <Plus className="w-2.5 h-2.5" />
          </button>
          <button
            type="button"
            onClick={handleCollapse}
            className={`p-0.5 rounded transition-colors cursor-pointer ${
              theme.isLight
                ? 'text-slate-500 hover:text-slate-800 hover:bg-slate-200/70'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/80'
            }`}
            title={t('pinned_bar_collapse_tip')}
          >
            <ChevronDown className="w-2.5 h-2.5" />
          </button>
        </div>
      </div>

      {/* Customizable row count popover (z-50 to prevent click penetration into terminal) */}
      {rowsMenuPos && (
        <div
          className="fixed inset-0 z-50"
          onClick={() => setRowsMenuPos(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setRowsMenuPos(null);
          }}
        >
          <div
            data-industrial-menu="true"
            onClick={(e) => e.stopPropagation()}
            className="fixed z-50 w-32 rounded-xl border shadow-2xl py-1 text-xs backdrop-blur-md select-none"
            style={{
              left: `${rowsMenuPos.x}px`,
              top: `${rowsMenuPos.y}px`,
              backgroundColor: theme.id === 'default' ? 'rgba(12,18,32,0.97)' : theme.ui.cardBg,
              borderColor: theme.ui.borderColor,
              color: theme.ui.textColor,
            }}
          >
            <div className="px-2.5 py-1 text-[10px] font-semibold text-slate-400 border-b border-slate-800/70 mb-0.5">
              {t('pinned_bar_rows_label')}
            </div>
            {PINNED_BAR_ROW_OPTIONS.map((count) => {
              const active = pinnedRows === count;
              return (
                <button
                  key={count}
                  type="button"
                  data-testid={`pinned-bar-rows-option-${count}`}
                  onClick={() => {
                    setPinnedRows(setPinnedBarRows(count));
                    setRowsMenuPos(null);
                  }}
                  className={`w-full px-2.5 py-1 flex items-center justify-between text-left transition-colors cursor-pointer ${
                    active
                      ? theme.isLight
                        ? 'bg-indigo-50 text-indigo-700 font-semibold'
                        : 'bg-indigo-600/25 text-indigo-200 font-semibold'
                      : theme.isLight
                      ? 'text-slate-700 hover:bg-slate-100'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                  }`}
                >
                  <span>{t('pinned_bar_rows_value', { count: String(count) })}</span>
                  {active && <Check className="w-3 h-3 text-indigo-400" />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Right-click context menu for pinned snippet chip */}
      {chipMenu && (
        <div
          className="fixed inset-0 z-50"
          onClick={() => setChipMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setChipMenu(null);
          }}
        >
          <div
            data-industrial-menu="true"
            onClick={(e) => e.stopPropagation()}
            className="fixed z-50 w-48 rounded-xl border shadow-2xl py-1 text-xs backdrop-blur-md select-none"
            style={{
              left: `${chipMenu.x}px`,
              top: `${chipMenu.y}px`,
              backgroundColor: theme.id === 'default' ? 'rgba(12,18,32,0.97)' : theme.ui.cardBg,
              borderColor: theme.ui.borderColor,
              color: theme.ui.textColor,
            }}
          >
            <button
              type="button"
              onClick={() => {
                handleExecute(chipMenu.snippet.command);
                setChipMenu(null);
              }}
              className={`w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                theme.isLight
                  ? 'text-slate-700 hover:bg-indigo-50 hover:text-indigo-900'
                  : 'text-slate-200 hover:bg-slate-800/80 hover:text-white'
              }`}
            >
              <span className="flex items-center gap-2">
                <Play className="w-3 h-3 text-emerald-400 fill-current" />
                <span>{t('pinned_menu_run')}</span>
              </span>
              {chipMenu.shortcutSlot !== null && (
                <kbd className="text-[10px] font-mono text-slate-400">Alt+{chipMenu.shortcutSlot}</kbd>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                handleInsert(chipMenu.snippet.command);
                setChipMenu(null);
              }}
              className={`w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                theme.isLight
                  ? 'text-slate-700 hover:bg-indigo-50 hover:text-indigo-900'
                  : 'text-slate-200 hover:bg-slate-800/80 hover:text-white'
              }`}
            >
              <span className="flex items-center gap-2">
                <Terminal className="w-3 h-3 text-cyan-400" />
                <span>{t('pinned_menu_insert')}</span>
              </span>
              {chipMenu.shortcutSlot !== null && (
                <kbd className="text-[10px] font-mono text-slate-400">Alt+⇧+{chipMenu.shortcutSlot}</kbd>
              )}
            </button>
            <button
              type="button"
              onClick={() => handleStartRename(chipMenu.snippet)}
              className={`w-full px-3 py-1.5 flex items-center gap-2 text-left transition-colors cursor-pointer ${
                theme.isLight
                  ? 'text-slate-700 hover:bg-indigo-50 hover:text-indigo-900'
                  : 'text-slate-200 hover:bg-slate-800/80 hover:text-white'
              }`}
            >
              <Pencil className="w-3 h-3 text-indigo-400" />
              <span>{t('pinned_menu_rename')}</span>
            </button>
            <div
              className="my-1 border-t"
              style={{ borderColor: theme.ui.borderColor }}
            />
            <button
              type="button"
              onClick={() => {
                handleUnpin(chipMenu.snippet.id);
                setChipMenu(null);
              }}
              className={`w-full px-3 py-1.5 flex items-center gap-2 text-left transition-colors cursor-pointer ${
                theme.isLight
                  ? 'text-rose-600 hover:bg-rose-50'
                  : 'text-rose-400 hover:bg-rose-950/60 hover:text-rose-300'
              }`}
            >
              <PinOff className="w-3 h-3" />
              <span>{t('snippets_unpin')}</span>
            </button>
          </div>
        </div>
      )}
    </>
  );
};
