import React, { useState } from 'react';
import { X, Keyboard, Search, Terminal, Maximize, Clock, LayoutGrid, Pin } from 'lucide-react';
import { useI18n } from '../utils/i18n';

interface ShortcutsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type ShortcutCategoryId = 'terminal' | 'snippets' | 'history' | 'fullscreen' | 'panes';

interface ShortcutItem {
  category: ShortcutCategoryId;
  keys: string[];
  desc: string;
}

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ isOpen, onClose }) => {
  const { t } = useI18n();
  const [search, setSearch] = useState('');
  const [activeCat, setActiveCat] = useState<'all' | ShortcutCategoryId>('all');

  if (!isOpen) return null;

  const contentCategories: { id: ShortcutCategoryId; name: string; icon: React.ComponentType<{ className?: string }> }[] = [
    { id: 'terminal', name: t('cat_terminal_edit'), icon: Terminal },
    { id: 'snippets', name: t('cat_pinned_snippets'), icon: Pin },
    { id: 'history', name: t('cat_history_complete'), icon: Clock },
    { id: 'fullscreen', name: t('cat_fullscreen'), icon: Maximize },
    { id: 'panes', name: t('cat_panes_tabs'), icon: LayoutGrid },
  ];

  const categories = [
    { id: 'all' as const, name: t('shortcuts_all'), icon: Keyboard },
    ...contentCategories,
  ];

  const shortcutsList: ShortcutItem[] = [
    // Terminal Operations & Selection
    {
      category: 'terminal',
      keys: ['Shift', t('key_mouse_left')],
      desc: t('desc_shift_click'),
    },
    {
      category: 'terminal',
      keys: ['Ctrl', 'E'],
      desc: t('desc_ctrl_e'),
    },
    {
      category: 'terminal',
      keys: ['Shift', 'End'],
      desc: t('desc_shift_end'),
    },
    {
      category: 'terminal',
      keys: ['Ctrl', 'Shift', 'End'],
      desc: t('desc_ctrl_shift_end'),
    },
    {
      category: 'terminal',
      keys: ['Ctrl', 'C'],
      desc: t('desc_ctrl_c'),
    },
    {
      category: 'terminal',
      keys: ['Ctrl', 'V'],
      desc: t('desc_ctrl_v'),
    },
    {
      category: 'terminal',
      keys: ['Ctrl', 'L'],
      desc: t('desc_ctrl_l'),
    },
    {
      category: 'terminal',
      keys: ['Ctrl', 'F'],
      desc: t('desc_ctrl_f_terminal'),
    },
    {
      category: 'terminal',
      keys: ['Alt', 'Enter'],
      desc: t('desc_alt_enter_route'),
    },

    // Quick Commands & Pinned Snippets
    {
      category: 'snippets',
      keys: ['Alt', '1 ~ 9'],
      desc: t('pinned_shortcut_run_desc'),
    },
    {
      category: 'snippets',
      keys: ['Alt', 'Shift', '1 ~ 9'],
      desc: t('pinned_shortcut_insert_desc'),
    },
    {
      category: 'snippets',
      keys: ['Shift', t('key_mouse_left')],
      desc: t('pinned_shortcut_shift_click_desc'),
    },
    {
      category: 'snippets',
      keys: [t('key_pinned_right_click')],
      desc: t('pinned_shortcut_right_click_desc'),
    },

    // History & Smart Completion
    {
      category: 'history',
      keys: ['Tab'],
      desc: t('desc_tab'),
    },
    {
      category: 'history',
      keys: ['→'],
      desc: t('desc_ghost_accept'),
    },
    {
      category: 'history',
      keys: ['fix / fuck'],
      desc: t('desc_fix_command'),
    },
    {
      category: 'history',
      keys: ['↑', '↓'],
      desc: t('desc_arrow_up_down'),
    },
    {
      category: 'history',
      keys: ['Esc'],
      desc: t('desc_esc'),
    },

    // Fullscreen TUI
    {
      category: 'fullscreen',
      keys: ['PageUp', 'PageDown'],
      desc: t('desc_page_up_down'),
    },
    {
      category: 'fullscreen',
      keys: ['q'],
      desc: t('desc_q_fullscreen'),
    },

    // Panes & Window Management
    {
      category: 'panes',
      keys: ['Alt', 'Shift', '+'],
      desc: t('desc_split_right'),
    },
    {
      category: 'panes',
      keys: ['Alt', 'Shift', '-'],
      desc: t('desc_split_down'),
    },
    {
      category: 'panes',
      keys: ['Alt', 'Shift', 'D'],
      desc: t('desc_split_auto'),
    },
    {
      category: 'panes',
      keys: ['Ctrl', 'Shift', 'W'],
      desc: t('desc_close_split_pane'),
    },
    {
      category: 'panes',
      keys: ['Alt', 'I'],
      desc: t('desc_toggle_ai_panel'),
    },
    {
      category: 'panes',
      keys: ['Ctrl', 'Shift', 'A'],
      desc: t('desc_toggle_ai_copilot'),
    },
  ];

  const matchSearch = (item: ShortcutItem) =>
    !search.trim() ||
    item.desc.toLowerCase().includes(search.toLowerCase()) ||
    item.keys.some((k) => k.toLowerCase().includes(search.toLowerCase()));

  const filtered = shortcutsList.filter((item) => {
    const matchCat = activeCat === 'all' || item.category === activeCat;
    return matchCat && matchSearch(item);
  });

  const getCategoryCount = (catId: 'all' | ShortcutCategoryId) => {
    if (catId === 'all') return shortcutsList.length;
    return shortcutsList.filter((item) => item.category === catId).length;
  };

  const renderCard = (item: ShortcutItem, key: string) => (
    <div
      key={key}
      className="flex items-center justify-between p-3.5 rounded-xl border bg-[#0c1322] border-slate-800/80 hover:border-indigo-500/40 transition-colors"
    >
      <div className="flex-1 pr-4">
        <p className="text-xs text-slate-200 font-medium leading-relaxed">{item.desc}</p>
      </div>
      <div className="flex items-center gap-1.5 flex-shrink-0">
        {item.keys.map((k, kIdx) => (
          <React.Fragment key={kIdx}>
            <kbd className="px-2 py-1 rounded bg-[#070b14] border border-slate-700/90 text-[11px] font-mono font-semibold text-indigo-300 shadow-sm">
              {k}
            </kbd>
            {kIdx < item.keys.length - 1 && (
              <span className="text-slate-600 text-xs font-semibold">+</span>
            )}
          </React.Fragment>
        ))}
      </div>
    </div>
  );

  const groupedSections =
    activeCat === 'all'
      ? contentCategories
          .map((cat) => ({
            ...cat,
            items: filtered.filter((item) => item.category === cat.id),
          }))
          .filter((sec) => sec.items.length > 0)
      : [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md animate-in fade-in duration-150">
      <div className="bg-slate-900 border border-slate-800/90 rounded-2xl shadow-2xl w-full max-w-3xl overflow-hidden text-slate-100 h-[600px] max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 flex-shrink-0 bg-[#070b14]/50 select-none">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              <Keyboard className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-semibold text-sm text-slate-100">{t('shortcuts_title')}</h3>
              <p className="text-xs text-slate-400">{t('shortcuts_subtitle')}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Body: Left vertical navigation + Right shortcuts content */}
        <div className="flex flex-1 overflow-hidden">
          {/* Left vertical category navigation */}
          <div className="w-56 bg-[#070b14] border-r border-slate-800 p-2.5 space-y-1 flex flex-col overflow-y-auto flex-shrink-0 select-none">
            {categories.map((c) => {
              const Icon = c.icon;
              const count = getCategoryCount(c.id);
              const isSelected = activeCat === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setActiveCat(c.id)}
                  className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                    isSelected
                      ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
                      : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                  }`}
                  title={c.name}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Icon className="w-4 h-4 flex-shrink-0" />
                    <span className="truncate">{c.name}</span>
                  </span>
                  <span
                    className={`text-[10px] font-mono px-1.5 py-0.5 rounded-full flex-shrink-0 ${
                      isSelected
                        ? 'bg-indigo-500/25 text-indigo-200'
                        : 'bg-slate-800/80 text-slate-500'
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Right shortcuts content area */}
          <div className="flex-1 overflow-y-auto p-5 bg-slate-900/60 flex flex-col space-y-3.5">
            {/* Search box */}
            <div className="relative flex-shrink-0">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('shortcuts_search_placeholder')}
                className="w-full bg-[#080d1a] border border-slate-700/80 rounded-lg pl-9 pr-4 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-colors"
              />
            </div>

            {/* Shortcut cards list */}
            <div className="flex-1 overflow-y-auto space-y-4 pr-1 custom-scrollbar">
              {filtered.length === 0 ? (
                <div className="text-center py-16 text-slate-500 text-xs select-none">
                  {t('shortcuts_no_results')}
                </div>
              ) : activeCat === 'all' ? (
                groupedSections.map((sec) => {
                  const SecIcon = sec.icon;
                  return (
                    <div key={sec.id} className="space-y-2">
                      <div className="flex items-center gap-2 px-1 pt-0.5 select-none">
                        <SecIcon className="w-3.5 h-3.5 text-indigo-400/90" />
                        <span className="text-[11px] font-semibold text-slate-300 tracking-wide">
                          {sec.name}
                        </span>
                        <span className="text-[10px] font-mono text-slate-500">
                          ({sec.items.length})
                        </span>
                        <div className="flex-1 h-px bg-slate-800/80 ml-1" />
                      </div>
                      <div className="space-y-2">
                        {sec.items.map((item, idx) => renderCard(item, `${sec.id}-${idx}`))}
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="space-y-2">
                  {filtered.map((item, idx) => renderCard(item, `${item.category}-${idx}`))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-3.5 border-t border-slate-800 flex-shrink-0 bg-[#070b14]/50 select-none">
          <span className="text-xs text-slate-400 font-medium">
            {t('shortcuts_total_count').replace('{count}', String(filtered.length))}
          </span>
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors shadow-xs cursor-pointer"
          >
            {t('close')}
          </button>
        </div>
      </div>
    </div>
  );
};
