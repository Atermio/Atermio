import React, { useState, useRef, useEffect } from 'react';
import { Snippet } from '../types';
import {
  X,
  Search,
  Terminal,
  Play,
  Plus,
  Trash2,
  Copy,
  Check,
  FolderPlus,
  ChevronDown,
  LayoutGrid,
  Activity,
  HardDrive,
  Network,
  Box,
  Sliders,
  ShieldCheck,
  Folder,
  Sparkles,
  Download,
  RefreshCw,
  Upload,
  Globe,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Pin,
  PinOff,
  Pencil,
  Rows3,
} from 'lucide-react';
import { useI18n, type I18nKey } from '../utils/i18n';
import {
  DEFAULT_SNIPPETS,
  getAllSnippets,
  localizeSnippet,
  getPinnedSnippetIds,
  getPinnedBarRows,
  setPinnedBarRows,
  PINNED_BAR_ROW_OPTIONS,
  togglePinnedSnippet,
  unpinSnippet,
  renameSnippet,
  PINNED_SNIPPETS_UPDATED_EVENT,
} from '../utils/pinnedSnippets';
import {
  BUILTIN_LINUX_TEMPLATE_COUNT,
  BUILTIN_SWITCH_TEMPLATE_COUNT,
} from '../utils/commandCorrector';
import {
  GhostCommandPack,
  GhostPackTarget,
  ONLINE_GHOST_PACK_PRESETS,
  GHOST_SOURCES_UPDATED_EVENT,
  getGhostCommandPacks,
  upsertGhostCommandPack,
  removeGhostCommandPack,
  toggleGhostCommandPack,
  getSharedGhostHistory,
  clearSharedGhostHistory,
  parseCommandPackText,
  syncOnlinePresetPack,
  syncCustomUrlPack,
} from '../utils/ghostTemplates';

const GHOST_PACKS_NAV_KEY = '__ghost_packs__';

interface SnippetsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onInsertCommand: (command: string) => void;
  onExecuteCommand: (command: string) => void;
}

const BUILTIN_CATEGORIES = ['系统监控', '磁盘文件', '网络排查', '容器服务', '系统管理', '安全审计', '自定义'];

const getCategoryIcon = (cat: string) => {
  switch (cat) {
    case '全部':
      return LayoutGrid;
    case '系统监控':
      return Activity;
    case '磁盘文件':
      return HardDrive;
    case '网络排查':
      return Network;
    case '容器服务':
      return Box;
    case '系统管理':
      return Sliders;
    case '安全审计':
      return ShieldCheck;
    default:
      return Folder;
  }
};

export const SnippetsModal: React.FC<SnippetsModalProps> = ({
  isOpen,
  onClose,
  onInsertCommand,
  onExecuteCommand,
}) => {
  const { t, lang } = useI18n();

  const [snippets, setSnippets] = useState<Snippet[]>(() => {
    const saved = localStorage.getItem('aiterminal_snippets');
    if (saved) {
      try {
        const custom = JSON.parse(saved);
        return [...DEFAULT_SNIPPETS, ...custom];
      } catch {
        return DEFAULT_SNIPPETS;
      }
    }
    return DEFAULT_SNIPPETS;
  });

  const [customCategories, setCustomCategories] = useState<string[]>(() => {
    const saved = localStorage.getItem('aiterminal_snippet_categories');
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch {
        return [];
      }
    }
    return [];
  });

  const [selectedCategory, setSelectedCategory] = useState<string>('全部');
  const [searchTerm, setSearchTerm] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => getPinnedSnippetIds());
  const [pinnedBarRows, setPinnedBarRowsState] = useState<number>(() => getPinnedBarRows());
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [editingTitleValue, setEditingTitleValue] = useState('');
  const [, setTitleSyncTick] = useState(0);

  // Custom snippet form state
  const [isAddingCustom, setIsAddingCustom] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState('自定义');
  const [newCommand, setNewCommand] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [isCategoryDropdownOpen, setIsCategoryDropdownOpen] = useState(false);

  // New category input state
  const [isAddingCategory, setIsAddingCategory] = useState(false);
  const [newCategoryInput, setNewCategoryInput] = useState('');
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Ghost Autocomplete Template Library state
  const [ghostPacks, setGhostPacks] = useState<GhostCommandPack[]>(() => getGhostCommandPacks());
  const [sharedHistoryCount, setSharedHistoryCount] = useState<number>(
    () => getSharedGhostHistory(false).length + getSharedGhostHistory(true).length
  );
  const [syncingPackId, setSyncingPackId] = useState<string | null>(null);
  const [customPackUrl, setCustomPackUrl] = useState('');
  const [customPackName, setCustomPackName] = useState('');
  const [customPackTarget, setCustomPackTarget] = useState<GhostPackTarget>('linux');
  const [packBanner, setPackBanner] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSnippets(getAllSnippets());
    setGhostPacks(getGhostCommandPacks());
    setSharedHistoryCount(getSharedGhostHistory(false).length + getSharedGhostHistory(true).length);
    setPinnedIds(getPinnedSnippetIds());
    setPinnedBarRowsState(getPinnedBarRows());
    setEditingTitleId(null);
  }, [isOpen]);

  useEffect(() => {
    const syncPinned = () => {
      setSnippets(getAllSnippets());
      setPinnedIds(getPinnedSnippetIds());
      setPinnedBarRowsState(getPinnedBarRows());
      setTitleSyncTick((n) => n + 1);
    };
    window.addEventListener(PINNED_SNIPPETS_UPDATED_EVENT, syncPinned);
    return () => window.removeEventListener(PINNED_SNIPPETS_UPDATED_EVENT, syncPinned);
  }, []);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsCategoryDropdownOpen(false);
      }
    };
    if (isCategoryDropdownOpen) {
      document.addEventListener('click', handleClickOutside);
    }
    return () => {
      document.removeEventListener('click', handleClickOutside);
    };
  }, [isCategoryDropdownOpen]);

  const categories = ['全部', ...BUILTIN_CATEGORIES, ...customCategories.filter((c) => !BUILTIN_CATEGORIES.includes(c))];

  const categoryLabel = (category: string): string => {
    switch (category) {
      case '全部': return t('snippet_cat_all');
      case '系统监控': return t('snippet_cat_monitoring');
      case '磁盘文件': return t('snippet_cat_disk');
      case '网络排查': return t('snippet_cat_network');
      case '容器服务': return t('snippet_cat_containers');
      case '系统管理': return t('snippet_cat_admin');
      case '安全审计': return t('snippet_cat_security');
      case '自定义': return t('snippet_cat_custom');
      default: return category;
    }
  };

  const localizedSnippet = (s: Snippet) => localizeSnippet(s, lang);

  const handleAddCategory = () => {
    const trimmed = newCategoryInput.trim();
    if (!trimmed) return;
    if (BUILTIN_CATEGORIES.includes(trimmed) || customCategories.includes(trimmed)) {
      setNewCategory(trimmed);
      setSelectedCategory(trimmed);
      setNewCategoryInput('');
      setIsAddingCategory(false);
      return;
    }
    const updated = [...customCategories, trimmed];
    setCustomCategories(updated);
    localStorage.setItem('aiterminal_snippet_categories', JSON.stringify(updated));
    setNewCategory(trimmed);
    setSelectedCategory(trimmed);
    setNewCategoryInput('');
    setIsAddingCategory(false);
  };

  const handleDeleteCategory = (catToDelete: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (BUILTIN_CATEGORIES.includes(catToDelete)) return;
    const updatedCats = customCategories.filter((c) => c !== catToDelete);
    setCustomCategories(updatedCats);
    localStorage.setItem('aiterminal_snippet_categories', JSON.stringify(updatedCats));

    const updatedSnippets = snippets.map((s) =>
      s.category === catToDelete ? { ...s, category: '自定义' } : s
    );
    setSnippets(updatedSnippets);
    const customOnly = updatedSnippets.filter((s) => s.id.startsWith('custom-'));
    localStorage.setItem('aiterminal_snippets', JSON.stringify(customOnly));

    if (selectedCategory === catToDelete) {
      setSelectedCategory('全部');
    }
    if (newCategory === catToDelete) {
      setNewCategory('自定义');
    }
  };

  const filteredSnippets = snippets.filter((s) => {
    const localized = localizedSnippet(s);
    const matchCat = selectedCategory === '全部' || s.category === selectedCategory;
    const matchSearch =
      !searchTerm ||
      localized.title.toLowerCase().includes(searchTerm.toLowerCase()) ||
      s.command.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (localized.description && localized.description.toLowerCase().includes(searchTerm.toLowerCase()));
    return matchCat && matchSearch;
  });

  const handleSaveCustom = () => {
    if (!newTitle.trim() || !newCommand.trim()) return;

    const newSnippet: Snippet = {
      id: `custom-${Date.now()}`,
      title: newTitle.trim(),
      category: newCategory.trim() || '自定义',
      command: newCommand.trim(),
      description: newDescription.trim() || undefined,
    };

    const updated = [...snippets, newSnippet];
    setSnippets(updated);

    const customOnly = updated.filter((s) => s.id.startsWith('custom-'));
    localStorage.setItem('aiterminal_snippets', JSON.stringify(customOnly));
    window.dispatchEvent(new CustomEvent(GHOST_SOURCES_UPDATED_EVENT));

    setNewTitle('');
    setNewCommand('');
    setNewDescription('');
    setIsAddingCustom(false);
  };

  const handleTogglePin = (id: string) => {
    const { pinnedIds: next } = togglePinnedSnippet(id);
    setPinnedIds(next);
  };

  const handleStartRename = (item: Snippet) => {
    setEditingTitleId(item.id);
    setEditingTitleValue(localizedSnippet(item).title);
  };

  const handleCommitRename = (id: string) => {
    renameSnippet(id, editingTitleValue);
    setSnippets(getAllSnippets());
    setEditingTitleId(null);
    setTitleSyncTick((n) => n + 1);
  };

  const handleDeleteCustom = (id: string) => {
    const updated = snippets.filter((s) => s.id !== id);
    setSnippets(updated);
    const customOnly = updated.filter((s) => s.id.startsWith('custom-'));
    localStorage.setItem('aiterminal_snippets', JSON.stringify(customOnly));
    setPinnedIds(unpinSnippet(id));
    window.dispatchEvent(new CustomEvent(GHOST_SOURCES_UPDATED_EVENT));
  };

  const handleSyncPresetPack = async (presetId: string) => {
    const preset = ONLINE_GHOST_PACK_PRESETS.find((p) => p.id === presetId);
    if (!preset || syncingPackId) return;
    setSyncingPackId(preset.id);
    setPackBanner(null);
    try {
      const displayName = t(preset.nameKey as I18nKey);
      const { pack } = await syncOnlinePresetPack(preset, displayName);
      setGhostPacks(getGhostCommandPacks());
      setPackBanner({
        type: 'ok',
        msg: t('ghost_pack_synced_ok')
          .replace('{name}', pack.name)
          .replace('{count}', String(pack.commands.length)),
      });
    } catch (err) {
      setPackBanner({
        type: 'err',
        msg: t('ghost_pack_sync_failed').replace('{error}', String(err)),
      });
    } finally {
      setSyncingPackId(null);
    }
  };

  const handleFetchCustomUrlPack = async () => {
    const url = customPackUrl.trim();
    if (!url || syncingPackId) return;
    setSyncingPackId('custom-url');
    setPackBanner(null);
    try {
      const pack = await syncCustomUrlPack(url, customPackName, customPackTarget);
      setGhostPacks(getGhostCommandPacks());
      setCustomPackUrl('');
      setCustomPackName('');
      setPackBanner({
        type: 'ok',
        msg: t('ghost_pack_synced_ok')
          .replace('{name}', pack.name)
          .replace('{count}', String(pack.commands.length)),
      });
    } catch (err) {
      setPackBanner({
        type: 'err',
        msg: t('ghost_pack_sync_failed').replace('{error}', String(err)),
      });
    } finally {
      setSyncingPackId(null);
    }
  };

  const handleRefreshExistingPack = async (pack: GhostCommandPack) => {
    if (syncingPackId) return;
    if (pack.presetId) {
      await handleSyncPresetPack(pack.presetId);
      return;
    }
    if (!pack.sourceUrl) return;
    setSyncingPackId(pack.id);
    setPackBanner(null);
    try {
      const updated = await syncCustomUrlPack(pack.sourceUrl, pack.name, pack.target, pack.id);
      setGhostPacks(getGhostCommandPacks());
      setPackBanner({
        type: 'ok',
        msg: t('ghost_pack_synced_ok')
          .replace('{name}', updated.name)
          .replace('{count}', String(updated.commands.length)),
      });
    } catch (err) {
      setPackBanner({
        type: 'err',
        msg: t('ghost_pack_sync_failed').replace('{error}', String(err)),
      });
    } finally {
      setSyncingPackId(null);
    }
  };

  const handleLocalPackFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPackBanner(null);
    try {
      const text = await file.text();
      const commands = parseCommandPackText(text, 'auto');
      if (commands.length === 0) {
        setPackBanner({ type: 'err', msg: t('ghost_pack_no_commands') });
        return;
      }
      const packName = customPackName.trim() || file.name.replace(/\.[^.]+$/, '');
      const pack: GhostCommandPack = {
        id: `pack-file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: packName,
        target: customPackTarget,
        sourceType: 'local-file',
        enabled: true,
        commands,
        updatedAt: Date.now(),
      };
      setGhostPacks(upsertGhostCommandPack(pack));
      setCustomPackName('');
      setPackBanner({
        type: 'ok',
        msg: t('ghost_pack_imported_ok')
          .replace('{name}', pack.name)
          .replace('{count}', String(pack.commands.length)),
      });
    } catch (err) {
      setPackBanner({
        type: 'err',
        msg: t('ghost_pack_sync_failed').replace('{error}', String(err)),
      });
    }
  };

  const isGhostPacksView = selectedCategory === GHOST_PACKS_NAV_KEY;
  const totalPackCommands = ghostPacks.reduce((acc, p) => acc + (p.enabled ? p.commands.length : 0), 0);
  const singleLineSnippetsCount = snippets.filter((s) => !s.command.includes('\n')).length;
  const targetBadgeLabel = (target: GhostPackTarget) =>
    target === 'switch'
      ? t('ghost_target_switch')
      : target === 'all'
      ? t('ghost_target_all')
      : t('ghost_target_linux');

  const handleCopyCommand = (id: string, cmd: string) => {
    navigator.clipboard.writeText(cmd);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
    >
      <div className="bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl w-full max-w-4xl overflow-hidden text-slate-100 h-[640px] max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 flex-shrink-0 bg-[#070b14]/50 select-none">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              <Terminal className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-semibold text-sm text-slate-100">
                {t('snippets_title')} (Snippets)
              </h3>
              <p className="text-xs text-slate-400">
                {t('snippets_subtitle')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            {!isGhostPacksView && (
              <button
                type="button"
                onClick={() => setIsAddingCustom(!isAddingCustom)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors cursor-pointer shadow-xs"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{isAddingCustom ? t('snippets_cancel_add') : t('snippets_add')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Modal Body: Left vertical category navigation + Right snippets content */}
        <div className="flex flex-1 overflow-hidden">
          {/* Left vertical category sidebar */}
          <div className="w-52 bg-[#070b14] border-r border-slate-800 p-2.5 flex flex-col justify-between overflow-hidden flex-shrink-0 select-none">
            <div className="flex-1 overflow-y-auto space-y-1 pr-1 custom-scrollbar">
              {categories.map((cat) => {
                const isCustomCat = cat !== '全部' && !BUILTIN_CATEGORIES.includes(cat);
                const count =
                  cat === '全部'
                    ? snippets.length
                    : snippets.filter((s) => s.category === cat).length;
                const Icon = getCategoryIcon(cat);

                return (
                  <div key={cat} className="group relative flex items-center">
                    <button
                      type="button"
                      onClick={() => setSelectedCategory(cat)}
                      className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                        selectedCategory === cat
                          ? 'bg-indigo-600/20 text-indigo-300 font-semibold border border-indigo-500/40 shadow-xs'
                          : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="flex items-center gap-2 truncate">
                        <Icon className="w-3.5 h-3.5 flex-shrink-0" />
                        <span className="truncate">{categoryLabel(cat)}</span>
                      </div>
                      <span
                        className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono flex-shrink-0 ${
                          selectedCategory === cat
                            ? 'bg-indigo-500/30 text-indigo-200'
                            : 'bg-slate-800/80 text-slate-400'
                        }`}
                      >
                        {count}
                      </span>
                    </button>
                    {isCustomCat && (
                      <button
                        type="button"
                        onClick={(e) => handleDeleteCategory(cat, e)}
                        className="opacity-0 group-hover:opacity-100 p-1 text-slate-400 hover:text-rose-400 transition-opacity absolute right-9 cursor-pointer"
                        title={`${t('snippets_delete_category')} "${cat}"`}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                );
              })}

              {/* Dedicated Ghost Autocomplete Template Library & Online Sync section */}
              <div className="pt-2 mt-2 border-t border-slate-800/80">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedCategory(GHOST_PACKS_NAV_KEY);
                    setIsAddingCustom(false);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition-all text-left cursor-pointer ${
                    isGhostPacksView
                      ? 'bg-gradient-to-r from-indigo-600/25 to-sky-500/20 text-sky-200 font-semibold border border-sky-500/45 shadow-xs'
                      : 'border border-transparent text-cyan-300/90 hover:text-cyan-200 hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate">
                    <Sparkles className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />
                    <span className="truncate">{t('ghost_packs_nav')}</span>
                  </div>
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono flex-shrink-0 ${
                      isGhostPacksView
                        ? 'bg-sky-500/30 text-sky-100'
                        : 'bg-slate-800/80 text-cyan-300'
                    }`}
                  >
                    {BUILTIN_LINUX_TEMPLATE_COUNT + BUILTIN_SWITCH_TEMPLATE_COUNT + totalPackCommands}
                  </span>
                </button>
              </div>
            </div>

            {/* Bottom: Add new category */}
            <div className="pt-2 border-t border-slate-800/80 mt-1 flex-shrink-0">
              {isAddingCategory ? (
                <div className="p-2 rounded-xl bg-[#0c1322] border border-indigo-500/40 space-y-2">
                  <input
                    type="text"
                    placeholder={t('snippets_category_placeholder')}
                    value={newCategoryInput}
                    onChange={(e) => setNewCategoryInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddCategory();
                      } else if (e.key === 'Escape') {
                        setIsAddingCategory(false);
                      }
                    }}
                    autoFocus
                    className="w-full bg-[#080d1a] border border-slate-700/80 rounded-lg px-2.5 py-1 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setIsAddingCategory(false)}
                      className="px-2 py-0.5 rounded text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={handleAddCategory}
                      disabled={!newCategoryInput.trim()}
                      className="px-2.5 py-0.5 rounded bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-[11px] font-medium cursor-pointer transition-colors"
                    >
                      {t('snippets_category_add')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsAddingCategory(true)}
                  className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-indigo-400 hover:text-indigo-300 hover:bg-indigo-950/40 border border-dashed border-indigo-500/35 transition-colors cursor-pointer"
                >
                  <FolderPlus className="w-3.5 h-3.5 flex-shrink-0" />
                  <span>{t('snippets_add_category')}</span>
                </button>
              )}
            </div>
          </div>

          {/* Right: Snippets OR Ghost Autocomplete Template Library */}
          {isGhostPacksView ? (
            <div className="flex-1 overflow-y-auto p-5 bg-slate-900/60 flex flex-col space-y-4 custom-scrollbar">
              <div>
                <h4 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-cyan-400" />
                  <span>{t('ghost_packs_title')}</span>
                </h4>
                <p className="text-xs text-slate-400 mt-0.5">{t('ghost_packs_subtitle')}</p>
              </div>

              {packBanner && (
                <div
                  className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl border text-xs ${
                    packBanner.type === 'ok'
                      ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-200'
                      : 'bg-rose-950/40 border-rose-500/40 text-rose-200'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {packBanner.type === 'ok' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-rose-400 flex-shrink-0" />
                    )}
                    <span className="truncate">{packBanner.msg}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPackBanner(null)}
                    className="p-0.5 text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {/* Live source metrics */}
              <div className="grid grid-cols-4 gap-2.5">
                <div className="p-3 rounded-xl bg-[#0c1322] border border-slate-800/90">
                  <div className="text-[11px] text-slate-400">{t('ghost_stat_builtin')}</div>
                  <div className="text-base font-semibold font-mono text-indigo-300 mt-1">
                    {BUILTIN_LINUX_TEMPLATE_COUNT + BUILTIN_SWITCH_TEMPLATE_COUNT}
                  </div>
                  <div className="text-[10px] text-slate-500 font-mono mt-0.5">
                    Linux {BUILTIN_LINUX_TEMPLATE_COUNT} · Switch {BUILTIN_SWITCH_TEMPLATE_COUNT}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-[#0c1322] border border-slate-800/90 flex flex-col justify-between">
                  <div>
                    <div className="text-[11px] text-slate-400">{t('ghost_stat_shared_history')}</div>
                    <div className="text-base font-semibold font-mono text-emerald-300 mt-1">
                      {sharedHistoryCount}
                    </div>
                  </div>
                  {sharedHistoryCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        clearSharedGhostHistory();
                        setSharedHistoryCount(0);
                        setPackBanner({ type: 'ok', msg: t('ghost_shared_history_cleared') });
                      }}
                      className="text-[10px] text-slate-400 hover:text-rose-300 text-left mt-0.5 cursor-pointer transition-colors"
                    >
                      {t('ghost_clear_shared_history')}
                    </button>
                  )}
                </div>
                <div className="p-3 rounded-xl bg-[#0c1322] border border-slate-800/90">
                  <div className="text-[11px] text-slate-400">{t('ghost_stat_snippets')}</div>
                  <div className="text-base font-semibold font-mono text-sky-300 mt-1">
                    {singleLineSnippetsCount}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-[#0c1322] border border-slate-800/90">
                  <div className="text-[11px] text-slate-400">{t('ghost_stat_packs')}</div>
                  <div className="text-base font-semibold font-mono text-cyan-300 mt-1">
                    {totalPackCommands}
                  </div>
                </div>
              </div>

              {/* Built-in Open-Source Community Online Packs */}
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-sky-400" />
                  <span>{t('ghost_online_presets_title')}</span>
                </div>
                <div className="space-y-2">
                  {ONLINE_GHOST_PACK_PRESETS.map((preset) => {
                    const installed = ghostPacks.find((p) => p.id === preset.id);
                    const isBusy = syncingPackId === preset.id;
                    return (
                      <div
                        key={preset.id}
                        className="p-3 rounded-xl bg-[#0c1322] border border-slate-800/90 hover:border-indigo-500/40 transition-colors flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-semibold text-slate-100">
                              {t(preset.nameKey as I18nKey)}
                            </span>
                            <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-cyan-300 border border-slate-700/80 font-mono">
                              {targetBadgeLabel(preset.target)}
                            </span>
                            {installed && (
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-950/60 text-emerald-300 border border-emerald-500/35 font-mono">
                                {t('ghost_pack_commands_count').replace(
                                  '{count}',
                                  String(installed.commands.length)
                                )}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                            {t(preset.descKey as I18nKey)}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(syncingPackId)}
                          onClick={() => handleSyncPresetPack(preset.id)}
                          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap flex-shrink-0 transition-colors cursor-pointer disabled:opacity-50 ${
                            installed
                              ? 'bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-cyan-500/35'
                              : 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-xs'
                          }`}
                        >
                          {isBusy ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : installed ? (
                            <RefreshCw className="w-3.5 h-3.5" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isBusy
                              ? t('ghost_btn_syncing')
                              : installed
                              ? t('ghost_btn_update_online')
                              : t('ghost_btn_install_online')}
                          </span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Custom Online URL / Local File Import */}
              <div className="p-3.5 rounded-xl bg-[#0c1322] border border-slate-800/90 space-y-2.5">
                <div>
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                    <Upload className="w-3.5 h-3.5 text-indigo-400" />
                    <span>{t('ghost_custom_import_title')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">{t('ghost_custom_import_desc')}</p>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <input
                    type="text"
                    value={customPackName}
                    onChange={(e) => setCustomPackName(e.target.value)}
                    placeholder={t('ghost_custom_name_placeholder')}
                    className="col-span-2 bg-[#080d1a] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                  <select
                    value={customPackTarget}
                    onChange={(e) => setCustomPackTarget(e.target.value as GhostPackTarget)}
                    className="bg-[#080d1a] border border-slate-700/80 rounded-lg px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500 cursor-pointer"
                  >
                    <option value="linux">{t('ghost_target_linux')}</option>
                    <option value="switch">{t('ghost_target_switch')}</option>
                    <option value="all">{t('ghost_target_all')}</option>
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={customPackUrl}
                    onChange={(e) => setCustomPackUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleFetchCustomUrlPack();
                      }
                    }}
                    placeholder={t('ghost_custom_url_placeholder')}
                    className="flex-1 bg-[#080d1a] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    disabled={!customPackUrl.trim() || Boolean(syncingPackId)}
                    onClick={handleFetchCustomUrlPack}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-45 text-white text-xs font-medium whitespace-nowrap cursor-pointer transition-colors"
                  >
                    {syncingPackId === 'custom-url' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    <span>{t('ghost_btn_fetch_url')}</span>
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".txt,.md,.cheat,.json,.sh,.cfg,.conf"
                    onChange={handleLocalPackFileSelected}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>{t('ghost_btn_import_file')}</span>
                  </button>
                </div>
              </div>

              {/* Installed External Packs List */}
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-200">
                  {t('ghost_installed_packs_title')} ({ghostPacks.length})
                </div>
                {ghostPacks.length === 0 ? (
                  <div className="p-4 rounded-xl bg-[#0c1322]/60 border border-dashed border-slate-800 text-center text-xs text-slate-500">
                    {t('ghost_installed_packs_empty')}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {ghostPacks.map((pack) => (
                      <div
                        key={pack.id}
                        className={`p-3 rounded-xl bg-[#0c1322] border transition-colors flex items-center justify-between gap-3 ${
                          pack.enabled ? 'border-slate-800/90' : 'border-slate-800/40 opacity-60'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-semibold text-slate-100 truncate">
                              {pack.name}
                            </span>
                            <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-cyan-300 border border-slate-700/80 font-mono">
                              {targetBadgeLabel(pack.target)}
                            </span>
                            <span className="text-[10px] px-1.5 py-0.2 rounded bg-indigo-950/60 text-indigo-300 border border-indigo-500/30 font-mono">
                              {t('ghost_pack_commands_count').replace(
                                '{count}',
                                String(pack.commands.length)
                              )}
                            </span>
                          </div>
                          <div className="text-[10px] text-slate-500 font-mono mt-0.5 truncate">
                            {new Date(pack.updatedAt).toLocaleString()}
                            {pack.sourceUrl ? ` · ${pack.sourceUrl}` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          <button
                            type="button"
                            onClick={() => setGhostPacks(toggleGhostCommandPack(pack.id, !pack.enabled))}
                            title={t('ghost_pack_toggle_tip')}
                            className={`w-8 h-4.5 rounded-full transition-colors p-0.5 cursor-pointer flex items-center ${
                              pack.enabled ? 'bg-emerald-600 justify-end' : 'bg-slate-700 justify-start'
                            }`}
                          >
                            <span className="w-3.5 h-3.5 rounded-full bg-white shadow-xs" />
                          </button>
                          {(pack.sourceType === 'builtin-online' || pack.sourceType === 'custom-url') && (
                            <button
                              type="button"
                              disabled={Boolean(syncingPackId)}
                              onClick={() => handleRefreshExistingPack(pack)}
                              title={t('ghost_pack_refresh_tip')}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-cyan-300 hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-40"
                            >
                              {syncingPackId === pack.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <RefreshCw className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setGhostPacks(removeGhostCommandPack(pack.id))}
                            title={t('ghost_pack_delete_tip')}
                            className="p-1.5 rounded-lg text-rose-400/75 hover:text-rose-300 hover:bg-rose-950/50 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
          <div className="flex-1 overflow-y-auto p-5 bg-slate-900/60 flex flex-col space-y-3.5">
            {/* Top: Search bar + Pinned bar custom row count */}
            <div className="flex items-center gap-2.5 flex-shrink-0">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder={t('snippets_search_placeholder')}
                  className="w-full bg-[#080d1a] border border-slate-700/80 rounded-lg pl-9 pr-4 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-colors"
                />
              </div>
              <div
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#080d1a] border border-slate-700/80 text-[11px] text-slate-300 flex-shrink-0 select-none"
                title={t('pinned_bar_rows_tip')}
              >
                <Rows3 className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                <span className="text-slate-400 whitespace-nowrap">{t('pinned_bar_rows_label')}</span>
                <div className="flex items-center gap-0.5">
                  {PINNED_BAR_ROW_OPTIONS.map((count) => (
                    <button
                      key={count}
                      type="button"
                      onClick={() => setPinnedBarRowsState(setPinnedBarRows(count))}
                      className={`w-5 h-5 rounded text-[10px] font-mono transition-colors cursor-pointer ${
                        pinnedBarRows === count
                          ? 'bg-indigo-600 text-white font-semibold'
                          : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                      }`}
                    >
                      {count}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Add snippet collapsible panel */}
            {isAddingCustom && (
              <div className="p-4 rounded-xl bg-[#0c1322] border border-indigo-500/40 shadow-lg space-y-3 flex-shrink-0 animate-in fade-in duration-150">
                <div className="flex items-center justify-between border-b border-slate-800/80 pb-2">
                  <span className="text-xs font-semibold text-indigo-300 flex items-center gap-1.5">
                    <Plus className="w-3.5 h-3.5" />
                    {t('snippets_add')}
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsAddingCustom(false)}
                    className="text-slate-400 hover:text-slate-200 text-xs cursor-pointer"
                  >
                    {t('cancel')}
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2 space-y-1">
                    <label className="text-xs text-slate-300 font-medium block">
                      {t('snippets_title_label')}
                    </label>
                    <input
                      type="text"
                      placeholder={t('snippets_title_placeholder')}
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      className="w-full bg-[#080d1a] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div className="space-y-1 relative" ref={dropdownRef}>
                    <label className="text-xs text-slate-300 font-medium block">
                      {t('snippets_category_label')}
                    </label>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsCategoryDropdownOpen((prev) => !prev);
                      }}
                      className="w-full bg-[#080d1a] border border-slate-700/80 hover:border-slate-600 focus:border-indigo-500 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 flex items-center justify-between cursor-pointer transition-colors"
                    >
                      <span className="truncate">{categoryLabel(newCategory)}</span>
                      <ChevronDown
                        className={`w-3.5 h-3.5 text-slate-400 transition-transform ${
                          isCategoryDropdownOpen ? 'rotate-180' : ''
                        }`}
                      />
                    </button>

                    {isCategoryDropdownOpen && (
                      <div
                        role="menu"
                        onClick={(e) => e.stopPropagation()}
                        className="absolute left-0 right-0 top-full mt-1 z-50 bg-[#0b1120] border border-slate-700 rounded-lg shadow-2xl py-1 max-h-48 overflow-y-auto"
                      >
                        {categories
                          .filter((c) => c !== '全部')
                          .map((cat) => (
                            <button
                              key={cat}
                              type="button"
                              onClick={() => {
                                setNewCategory(cat);
                                setIsCategoryDropdownOpen(false);
                              }}
                              className={`w-full px-3 py-1.5 text-left text-xs transition-colors flex items-center justify-between cursor-pointer ${
                                newCategory === cat
                                  ? 'bg-indigo-600 text-white font-medium'
                                  : 'text-slate-200 hover:bg-slate-800'
                              }`}
                            >
                              <span>{categoryLabel(cat)}</span>
                              {newCategory === cat && <Check className="w-3 h-3 text-white" />}
                            </button>
                          ))}
                      </div>
                    )}
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="text-xs text-slate-300 font-medium block">
                    {t('snippets_command_label')}
                  </label>
                  <input
                    type="text"
                    placeholder={t('snippets_command_placeholder')}
                    value={newCommand}
                    onChange={(e) => setNewCommand(e.target.value)}
                    className="w-full bg-[#080d1a] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs text-emerald-400 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="grid grid-cols-4 gap-3 items-center">
                  <div className="col-span-3 space-y-1">
                    <input
                      type="text"
                      placeholder={t('snippets_description_placeholder')}
                      value={newDescription}
                      onChange={(e) => setNewDescription(e.target.value)}
                      className="w-full bg-[#080d1a] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs text-slate-300 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setIsAddingCustom(false)}
                      className="px-3 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveCustom}
                      disabled={!newTitle.trim() || !newCommand.trim()}
                      className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-medium cursor-pointer transition-colors shadow-xs"
                    >
                      {t('snippets_save')}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Snippet cards list */}
            <div className="flex-1 overflow-y-auto space-y-2.5 pr-1 custom-scrollbar">
              {filteredSnippets.length === 0 ? (
                <div className="text-center py-16 text-slate-500 text-xs select-none">
                  {t('snippets_no_results')}
                </div>
              ) : (
                filteredSnippets.map((item) => (
                  <div
                    key={item.id}
                    className="p-3.5 rounded-xl bg-[#0c1322] border border-slate-800/80 hover:border-slate-700/80 transition-all flex flex-col gap-2 group"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          {editingTitleId === item.id ? (
                            <div className="flex items-center gap-1 flex-1 min-w-[160px] max-w-xs">
                              <input
                                type="text"
                                value={editingTitleValue}
                                onChange={(e) => setEditingTitleValue(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    handleCommitRename(item.id);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setEditingTitleId(null);
                                  }
                                }}
                                placeholder={t('pinned_rename_placeholder')}
                                autoFocus
                                className="flex-1 min-w-0 bg-[#080d1a] border border-indigo-500/70 rounded px-2 py-0.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none"
                              />
                              <button
                                type="button"
                                onClick={() => handleCommitRename(item.id)}
                                className="p-1 rounded text-emerald-400 hover:bg-emerald-950/60 cursor-pointer"
                                title={t('snippets_rename_save')}
                              >
                                <Check className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingTitleId(null)}
                                className="p-1 rounded text-slate-400 hover:text-slate-200 hover:bg-slate-800 cursor-pointer"
                                title={t('snippets_rename_cancel')}
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ) : (
                            <>
                              <span
                                className="font-semibold text-slate-200 text-xs cursor-text"
                                onDoubleClick={() => handleStartRename(item)}
                                title={t('snippets_rename_tip')}
                              >
                                {localizedSnippet(item).title}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleStartRename(item)}
                                className="p-0.5 rounded text-slate-500 hover:text-indigo-300 hover:bg-slate-800/80 opacity-60 group-hover:opacity-100 transition-opacity cursor-pointer"
                                title={t('snippets_rename_tip')}
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                            </>
                          )}
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800/90 text-indigo-300 border border-indigo-500/25 font-medium">
                            {categoryLabel(item.category)}
                          </span>
                        </div>
                        {localizedSnippet(item).description && (
                          <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                            {localizedSnippet(item).description}
                          </p>
                        )}
                      </div>

                      {/* Action buttons */}
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        {(() => {
                          const isPinned = pinnedIds.includes(item.id);
                          return (
                            <button
                              type="button"
                              onClick={() => handleTogglePin(item.id)}
                              className={`flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer border ${
                                isPinned
                                  ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/50 hover:bg-rose-950/50 hover:text-rose-300 hover:border-rose-500/40'
                                  : 'bg-slate-800/70 text-slate-400 border-slate-700/70 hover:text-indigo-300 hover:border-indigo-500/40 hover:bg-indigo-950/40'
                              }`}
                              title={isPinned ? t('snippets_unpin_tip') : t('snippets_pin_tip')}
                            >
                              {isPinned ? (
                                <PinOff className="w-3 h-3" />
                              ) : (
                                <Pin className="w-3 h-3" />
                              )}
                              <span>{isPinned ? t('snippets_pinned') : t('snippets_pin')}</span>
                            </button>
                          );
                        })()}
                        <button
                          type="button"
                          onClick={() => handleCopyCommand(item.id, item.command)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                          title={t('snippets_copy_command')}
                        >
                          {copiedId === item.id ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            onInsertCommand(item.command);
                            onClose();
                          }}
                          className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors cursor-pointer border border-slate-700/80"
                          title={t('snippets_fill_terminal')}
                        >
                          <Terminal className="w-3 h-3 text-cyan-400" />
                          <span>{t('snippets_fill_terminal')}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            onExecuteCommand(item.command);
                            onClose();
                          }}
                          className="flex items-center gap-1 px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium transition-colors cursor-pointer shadow-xs"
                          title={t('snippets_run_now')}
                        >
                          <Play className="w-3 h-3 fill-current" />
                          <span>{t('snippets_run_now')}</span>
                        </button>
                        {item.id.startsWith('custom-') && (
                          <button
                            type="button"
                            onClick={() => handleDeleteCustom(item.id)}
                            className="p-1.5 rounded-lg text-rose-400/70 hover:text-rose-300 hover:bg-rose-950/50 transition-colors cursor-pointer"
                            title={t('snippets_delete_custom')}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Command code block */}
                    <div className="bg-[#060a14] rounded-lg px-3 py-2 font-mono text-xs text-emerald-400 border border-slate-800/80 select-all overflow-x-auto whitespace-pre">
                      {item.command}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-3.5 border-t border-slate-800 flex-shrink-0 bg-[#070b14]/50 select-none">
          <div className="flex items-center gap-2.5">
            <span className="text-xs text-slate-400 font-medium">
              {t('snippets_total_prefix')} {filteredSnippets.length}
            </span>
            {pinnedIds.length > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 text-[11px] font-medium">
                <Pin className="w-2.5 h-2.5" />
                {t('snippets_pinned_count').replace('{count}', String(pinnedIds.length))}
              </span>
            )}
          </div>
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
