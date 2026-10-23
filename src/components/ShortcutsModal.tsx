import React, { useState } from 'react';
import { X, Keyboard, Search, Terminal, Maximize, Clock, LayoutGrid } from 'lucide-react';
import { useI18n } from '../utils/i18n';

interface ShortcutsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ isOpen, onClose }) => {
  const { t } = useI18n();
  const [search, setSearch] = useState('');
  const [activeCat, setActiveCat] = useState<'all' | 'terminal' | 'fullscreen' | 'history' | 'panes'>('all');

  if (!isOpen) return null;

  const categories = [
    { id: 'all', name: t('shortcuts_all') },
    { id: 'terminal', name: t('cat_terminal_edit'), icon: Terminal },
    { id: 'fullscreen', name: t('cat_fullscreen'), icon: Maximize },
    { id: 'history', name: t('cat_history_complete'), icon: Clock },
    { id: 'panes', name: t('cat_panes_tabs'), icon: LayoutGrid },
  ];

  const shortcutsList = [
    {
      category: 'terminal',
      keys: ['Shift', t('key_mouse_left')],
      desc: t('desc_shift_click'),
      highlight: true,
    },
    {
      category: 'terminal',
      keys: ['Ctrl', 'E'],
      desc: t('desc_ctrl_e'),
      highlight: true,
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
      category: 'history',
      keys: ['Tab'],
      desc: t('desc_tab'),
      highlight: true,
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
    {
      category: 'panes',
      keys: ['Ctrl', 'Shift', 'I'],
      desc: t('desc_toggle_ai_panel'),
    },
  ];

  const filtered = shortcutsList.filter((item) => {
    const matchCat = activeCat === 'all' || item.category === activeCat;
    const matchSearch =
      !search.trim() ||
      item.desc.toLowerCase().includes(search.toLowerCase()) ||
      item.keys.some((k) => k.toLowerCase().includes(search.toLowerCase()));
    return matchCat && matchSearch;
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="w-[820px] max-w-[94vw] max-h-[85vh] bg-[#0c1220] border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* 标题栏 */}
        <div className="h-14 px-6 border-b border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <Keyboard className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">{t('shortcuts_title')}</h2>
              <p className="text-[11px] text-slate-400">{t('shortcuts_subtitle')}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 border-b border-slate-800/80 bg-[#090f1d] flex-shrink-0">
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('shortcuts_search_placeholder')}
              className="w-full bg-[#060a14] border border-slate-700/80 rounded-lg pl-9 pr-4 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
            />
          </div>

        </div>

        <div className="flex flex-1 min-h-0">
          <nav className="w-52 flex-shrink-0 border-r border-slate-800/80 bg-[#090f1d] p-3 space-y-1 overflow-y-auto select-none">
            {categories.map((c) => (
              <button
                key={c.id}
                onClick={() => setActiveCat(c.id as any)}
                className={`w-full px-3 py-2 rounded-lg text-xs font-medium transition-colors flex items-center gap-2 text-left ${
                  activeCat === c.id
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'bg-slate-800/60 text-slate-400 hover:text-slate-200 hover:bg-slate-800'
                }`}
              >
                {c.icon && <c.icon className="w-3 h-3" />}
                <span>{c.name}</span>
              </button>
            ))}
          </nav>

        {/* 快捷键列表 */}
          <div className="flex-1 overflow-y-auto p-4 space-y-2.5 custom-scrollbar">
          {filtered.length === 0 ? (
            <div className="text-center py-12 text-slate-500 text-xs">{t('shortcuts_no_results')}</div>
          ) : (
            filtered.map((item, idx) => (
              <div
                key={idx}
                className={`flex items-center justify-between p-3 rounded-xl border transition-all ${
                  item.highlight
                    ? 'bg-indigo-950/20 border-indigo-500/30'
                    : 'bg-[#0f172a]/60 border-slate-800/80 hover:border-slate-700/80'
                }`}
              >
                <div className="flex-1 pr-4">
                  <p className="text-xs text-slate-200 font-medium leading-relaxed">{item.desc}</p>
                </div>
                <div className="flex items-center gap-1 flex-shrink-0">
                  {item.keys.map((k, kIdx) => (
                    <React.Fragment key={kIdx}>
                      <kbd className="px-2 py-1 rounded bg-[#070b14] border border-slate-700/90 text-[11px] font-mono font-semibold text-indigo-300 shadow-sm">
                        {k}
                      </kbd>
                      {kIdx < item.keys.length - 1 && <span className="text-slate-600 text-xs">+</span>}
                    </React.Fragment>
                  ))}
                </div>
              </div>
            ))
          )}
          </div>
        </div>

        {/* 底部关闭 */}
        <div className="h-12 px-6 border-t border-slate-800/80 flex items-center justify-end bg-[#080d18] select-none flex-shrink-0">
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors shadow-sm"
          >
            {t('close')}
          </button>
        </div>
      </div>
    </div>
  );
};
