import React, { useState, useRef, useEffect } from 'react';
import { Snippet } from '../types';
import { X, Search, Terminal, Play, Plus, Trash2, Copy, Check, FolderPlus, ChevronDown } from 'lucide-react';
import { useI18n } from '../utils/i18n';

interface SnippetsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onInsertCommand: (command: string) => void;
  onExecuteCommand: (command: string) => void;
}

const BUILTIN_CATEGORIES = ['系统监控', '磁盘文件', '网络排查', '容器服务', '系统管理', '安全审计', '自定义'];

const DEFAULT_SNIPPETS: Snippet[] = [
  {
    id: 'sys-cpu-top',
    title: 'CPU 占用 Top 10 进程',
    category: '系统监控',
    command: 'ps aux --sort=-%cpu | head -n 11',
    description: '按 CPU 占用降序排列显示最消耗 CPU 的进程及 PID',
  },
  {
    id: 'sys-mem-top',
    title: '内存占用 Top 10 进程',
    category: '系统监控',
    command: 'ps aux --sort=-%mem | head -n 11',
    description: '按物理内存占用降序排列查看高内存消耗进程',
  },
  {
    id: 'sys-mem-free',
    title: '内存与缓存空间分布',
    category: '系统监控',
    command: 'free -h',
    description: '以易读的单位展示物理内存与 Swap 分区空闲率',
  },
  {
    id: 'disk-df',
    title: '磁盘分区剩余空间',
    category: '磁盘文件',
    command: 'df -h',
    description: '查看所有挂载磁盘卷的容量与百分比使用率',
  },
  {
    id: 'disk-large-files',
    title: '扫描当前目录 >100MB 大文件',
    category: '磁盘文件',
    command: 'find . -type f -size +100M -exec ls -lh {} + 2>/dev/null',
    description: '排查当前目录及其子目录下占用超过 100M 的文件',
  },
  {
    id: 'disk-dir-size',
    title: '当前目录文件夹大小排行',
    category: '磁盘文件',
    command: 'du -sh * 2>/dev/null | sort -hr | head -n 10',
    description: '查看当前目录下各个子文件夹占用的空间大小',
  },
  {
    id: 'net-ports',
    title: '监听中的端口与进程',
    category: '网络排查',
    command: 'ss -tulpn',
    description: '查看当前服务器正在监听的所有 TCP/UDP 端口及对应进程',
  },
  {
    id: 'net-tcp-states',
    title: 'TCP 网络连接状态统计',
    category: '网络排查',
    command: "netstat -ant 2>/dev/null | awk '{print $6}' | sort | uniq -c | sort -n",
    description: '汇总 ESTABLISHED, TIME_WAIT, LISTEN 等连接分布',
  },
  {
    id: 'docker-ps',
    title: 'Docker 容器状态一览',
    category: '容器服务',
    command: 'docker ps -a',
    description: '列出所有已创建的 Docker 容器及其退出状态',
  },
  {
    id: 'docker-stats',
    title: 'Docker 容器实时资源统计',
    category: '容器服务',
    command: 'docker stats --no-stream',
    description: '获取当前所有运行中容器的 CPU、内存、网络 IO 快照',
  },
  {
    id: 'service-failed',
    title: '查看启动失败的系统服务',
    category: '系统管理',
    command: 'systemctl --failed',
    description: '列出 systemd 中处于 failed 状态的后台服务',
  },
  {
    id: 'service-error-log',
    title: '内核与系统错误日志跟踪',
    category: '系统管理',
    command: 'journalctl -p 3 -xb',
    description: '查看本次开机启动周期内所有 Error 级别以上的系统日志',
  },
  {
    id: 'sys-clean-cache',
    title: '释放 PageCache 内存缓存',
    category: '系统管理',
    command: 'sync; echo 3 > /proc/sys/vm/drop_caches',
    description: '同步脏数据并释放内核缓存（需 root 权限）',
  },
  {
    id: 'sec-last-logins',
    title: '最近登录成功的用户历史',
    category: '安全审计',
    command: 'last -n 10',
    description: '查看最近 10 次成功的 SSH / 终端登录账号与来源 IP',
  },
];

export const SnippetsModal: React.FC<SnippetsModalProps> = ({
  isOpen,
  onClose,
  onInsertCommand,
  onExecuteCommand,
}) => {
  const { t } = useI18n();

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

  const localizedSnippet = (snippet: Snippet): { title: string; description?: string } => {
    switch (snippet.id) {
      case 'sys-cpu-top': return { title: t('snippet_cpu_title'), description: t('snippet_cpu_desc') };
      case 'sys-mem-top': return { title: t('snippet_mem_title'), description: t('snippet_mem_desc') };
      case 'sys-mem-free': return { title: t('snippet_free_title'), description: t('snippet_free_desc') };
      case 'disk-df': return { title: t('snippet_df_title'), description: t('snippet_df_desc') };
      case 'disk-large-files': return { title: t('snippet_large_title'), description: t('snippet_large_desc') };
      case 'disk-dir-size': return { title: t('snippet_du_title'), description: t('snippet_du_desc') };
      case 'net-ports': return { title: t('snippet_ports_title'), description: t('snippet_ports_desc') };
      case 'net-tcp-states': return { title: t('snippet_tcp_title'), description: t('snippet_tcp_desc') };
      case 'docker-ps': return { title: t('snippet_docker_ps_title'), description: t('snippet_docker_ps_desc') };
      case 'docker-stats': return { title: t('snippet_docker_stats_title'), description: t('snippet_docker_stats_desc') };
      case 'service-failed': return { title: t('snippet_failed_title'), description: t('snippet_failed_desc') };
      case 'service-error-log': return { title: t('snippet_logs_title'), description: t('snippet_logs_desc') };
      case 'sys-clean-cache': return { title: t('snippet_cache_title'), description: t('snippet_cache_desc') };
      case 'sec-last-logins': return { title: t('snippet_logins_title'), description: t('snippet_logins_desc') };
      default: return { title: snippet.title, description: snippet.description };
    }
  };
  const [snippets, setSnippets] = useState<Snippet[]>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_snippets');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return [...DEFAULT_SNIPPETS, ...parsed];
        }
      }
    } catch (e) {
      console.error('加载自定义代码片段失败:', e);
    }
    return DEFAULT_SNIPPETS;
  });

  const [selectedCategory, setSelectedCategory] = useState<string>('全部');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [isAddingCustom, setIsAddingCustom] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // 自定义分类列表（持久化到 localStorage）
  const [customCategories, setCustomCategories] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('aiterminal_snippet_categories');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return parsed.filter((c) => typeof c === 'string' && c.trim().length > 0);
        }
      }
    } catch (e) {
      console.error('加载自定义分类失败:', e);
    }
    return [];
  });

  // 添加新分类状态
  const [isAddingCategory, setIsAddingCategory] = useState<boolean>(false);
  const [newCategoryInput, setNewCategoryInput] = useState<string>('');

  // 新增片段表单及自定义下拉框状态（彻底解决原生 select 失焦一闪而过的问题）
  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState('自定义');
  const [isCategoryDropdownOpen, setIsCategoryDropdownOpen] = useState<boolean>(false);
  const [newCommand, setNewCommand] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsCategoryDropdownOpen(false);
      }
    };
    if (isCategoryDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isCategoryDropdownOpen]);

  // 合并所有分类（内置 + 用户自定义）
  const allSelectableCategories = Array.from(new Set([...BUILTIN_CATEGORIES, ...customCategories]));
  const categories = ['全部', ...allSelectableCategories];

  const handleAddCategory = () => {
    const trimmed = newCategoryInput.trim();
    if (!trimmed) return;
    if (trimmed === '全部' || allSelectableCategories.includes(trimmed)) {
      setSelectedCategory(trimmed === '全部' ? '全部' : trimmed);
      if (trimmed !== '全部') setNewCategory(trimmed);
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

    // 将属于被删分类的自定义片段归入“自定义”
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

    // 持久化自定义片段
    const customOnly = updated.filter((s) => s.id.startsWith('custom-'));
    localStorage.setItem('aiterminal_snippets', JSON.stringify(customOnly));

    setNewTitle('');
    setNewCommand('');
    setNewDescription('');
    setIsAddingCustom(false);
  };

  const handleDeleteCustom = (id: string) => {
    const updated = snippets.filter((s) => s.id !== id);
    setSnippets(updated);
    const customOnly = updated.filter((s) => s.id.startsWith('custom-'));
    localStorage.setItem('aiterminal_snippets', JSON.stringify(customOnly));
  };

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
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="bg-[#0b101c] border border-slate-700/80 rounded-xl w-full max-w-3xl shadow-2xl flex flex-col max-h-[85vh] overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between bg-[#0e1424]">
          <div className="flex items-center gap-2">
            <div className="p-1 rounded bg-amber-500/10 border border-amber-500/30 text-amber-400">
              <Terminal className="w-4 h-4" />
            </div>
            <h3 className="font-semibold text-slate-100 text-sm">{t('snippets_title')} (Snippets)</h3>
            <span className="text-xs text-slate-400 bg-slate-800/80 px-2 py-0.5 rounded-full border border-slate-700/60">
              {t('snippets_total_prefix')} {snippets.length} {t('snippets_count_suffix')}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsAddingCategory(!isAddingCategory)}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium transition-colors cursor-pointer"
              title={t('snippets_manage_categories')}
            >
              <FolderPlus className="w-3.5 h-3.5 text-cyan-400" />
              <span>{isAddingCategory ? t('snippets_collapse_categories') : t('snippets_custom_categories')}</span>
            </button>
            <button
              type="button"
              onClick={() => setIsAddingCustom(!isAddingCustom)}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors cursor-pointer shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{isAddingCustom ? t('snippets_cancel_add') : t('snippets_add')}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="text-slate-400 hover:text-slate-200 p-1 rounded hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 自定义分类管理面板（支持添加与删除自定义分类） */}
        {isAddingCategory && (
          <div className="px-5 py-3 bg-[#0c1322] border-b border-slate-800 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 flex-1">
                <FolderPlus className="w-4 h-4 text-cyan-400 flex-shrink-0" />
                <span className="text-xs font-medium text-slate-200 flex-shrink-0">{t('snippets_add_category')}</span>
                <input
                  type="text"
                  placeholder={t('snippets_category_placeholder')}
                  value={newCategoryInput}
                  onChange={(e) => setNewCategoryInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddCategory();
                    }
                  }}
                  className="flex-1 bg-[#080d1a] border border-slate-700 rounded px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-cyan-500"
                />
                <button
                  type="button"
                  onClick={handleAddCategory}
                  disabled={!newCategoryInput.trim()}
                  className="px-3 py-1 rounded bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-white text-xs font-medium cursor-pointer transition-colors flex-shrink-0"
                >
                  {t('snippets_category_add')}
                </button>
              </div>
            </div>
            {customCategories.length > 0 ? (
              <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                <span className="text-[11px] text-slate-400 mr-1">{t('snippets_added_categories')}</span>
                {customCategories.map((cat) => (
                  <span
                    key={cat}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-cyan-950/60 border border-cyan-700/50 text-cyan-200 text-xs"
                  >
                    <span>{cat}</span>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteCategory(cat, e)}
                      className="text-cyan-400 hover:text-rose-400 ml-0.5 cursor-pointer"
                      title={`${t('snippets_delete_category')} "${cat}"`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-slate-500">
                {t('snippets_no_custom_categories')}
              </div>
            )}
          </div>
        )}

        {/* 新增自定义片段面板 */}
        {isAddingCustom && (
          <div className="p-4 bg-slate-900/90 border-b border-slate-800 space-y-3">
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <label className="text-xs text-slate-300 font-medium block mb-1">{t('snippets_title_label')}</label>
                <input
                  type="text"
                  placeholder={t('snippets_title_placeholder')}
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  className="w-full bg-[#080d1a] border border-slate-700 rounded px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                />
              </div>
              <div className="relative" ref={dropdownRef}>
                <label className="text-xs text-slate-300 font-medium block mb-1">{t('snippets_category_label')}</label>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsCategoryDropdownOpen((prev) => !prev);
                  }}
                  className="w-full bg-[#080d1a] border border-slate-700 hover:border-slate-600 focus:border-blue-500 rounded px-2.5 py-1 text-xs text-slate-100 flex items-center justify-between cursor-pointer transition-colors"
                >
                  <span className="truncate">{categoryLabel(newCategory)}</span>
                  <ChevronDown className={`w-3.5 h-3.5 text-slate-400 transition-transform ${isCategoryDropdownOpen ? 'rotate-180' : ''}`} />
                </button>

                {isCategoryDropdownOpen && (
                  <div
                    role="menu"
                    onClick={(e) => e.stopPropagation()}
                    className="absolute left-0 right-0 top-full mt-1 z-50 bg-[#0b1120] border border-slate-700 rounded-md shadow-2xl py-1 max-h-48 overflow-y-auto"
                  >
                    {allSelectableCategories.map((c) => {
                      const isCustomCat = !BUILTIN_CATEGORIES.includes(c);
                      return (
                        <div
                          key={c}
                          onClick={() => {
                            setNewCategory(c);
                            setIsCategoryDropdownOpen(false);
                          }}
                          className={`px-2.5 py-1.5 text-xs flex items-center justify-between cursor-pointer transition-colors ${
                            newCategory === c
                              ? 'bg-blue-600/30 text-blue-300 font-semibold'
                              : 'text-slate-200 hover:bg-slate-800'
                          }`}
                        >
                          <span className="truncate">{categoryLabel(c)}</span>
                          {isCustomCat && (
                            <button
                              type="button"
                              onClick={(e) => handleDeleteCategory(c, e)}
                              className="text-slate-500 hover:text-rose-400 p-0.5 rounded"
                              title={`${t('snippets_delete_category')} "${c}"`}
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                    <div className="border-t border-slate-800 mt-1 pt-1 px-2">
                      <button
                        type="button"
                        onClick={() => {
                          setIsCategoryDropdownOpen(false);
                          setIsAddingCategory(true);
                        }}
                        className="w-full py-1 text-left text-[11px] text-cyan-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                        <span>{t('snippets_new_category')}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div>
              <label className="text-xs text-slate-300 font-medium block mb-1">{t('snippets_command_label')}</label>
              <input
                type="text"
                placeholder={t('snippets_command_placeholder')}
                value={newCommand}
                onChange={(e) => setNewCommand(e.target.value)}
                className="w-full bg-[#080d1a] border border-slate-700 rounded px-2.5 py-1.5 text-xs text-emerald-300 font-mono focus:outline-none focus:border-blue-500"
              />
            </div>
            <div className="flex items-center justify-between">
              <input
                type="text"
                placeholder={t('snippets_description_placeholder')}
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                className="w-2/3 bg-[#080d1a] border border-slate-700 rounded px-2.5 py-1 text-xs text-slate-300 focus:outline-none focus:border-blue-500"
              />
              <button
                type="button"
                onClick={handleSaveCustom}
                disabled={!newTitle.trim() || !newCommand.trim()}
                className="px-4 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-medium cursor-pointer transition-colors"
              >
                {t('snippets_save')}
              </button>
            </div>
          </div>
        )}

        {/* 过滤条与分类 Tab */}
        <div className="px-5 py-2.5 border-b border-slate-800/80 bg-[#080d1a] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            {categories.map((cat) => {
              const isCustomCat = cat !== '全部' && !BUILTIN_CATEGORIES.includes(cat);
              return (
                <div key={cat} className="inline-flex items-center">
                  <button
                    type="button"
                    onClick={() => setSelectedCategory(cat)}
                    className={`px-2.5 py-1 text-xs transition-colors cursor-pointer font-medium flex items-center gap-1 ${
                      isCustomCat ? 'rounded-l-md pr-1.5' : 'rounded-md'
                    } ${
                      selectedCategory === cat
                        ? 'bg-blue-600 text-white shadow-xs'
                        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                    }`}
                  >
                    <span>{categoryLabel(cat)}</span>
                  </button>
                  {isCustomCat && (
                    <button
                      type="button"
                      onClick={(e) => handleDeleteCategory(cat, e)}
                      className={`px-1 py-1 rounded-r-md text-xs transition-colors cursor-pointer ${
                        selectedCategory === cat
                          ? 'bg-blue-700 text-blue-200 hover:text-white'
                          : 'text-slate-500 hover:text-rose-400 hover:bg-slate-800/60'
                      }`}
                      title={`${t('snippets_delete_category')} "${cat}"`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}
            <button
              type="button"
              onClick={() => setIsAddingCategory((prev) => !prev)}
              className="px-2 py-1 rounded-md text-xs text-cyan-400 hover:text-cyan-300 hover:bg-cyan-950/40 border border-dashed border-cyan-800/60 flex items-center gap-0.5 cursor-pointer transition-colors"
              title={t('snippets_manage_categories')}
            >
              <Plus className="w-3 h-3" />
              <span>{t('snippets_category')}</span>
            </button>
          </div>

          <div className="relative min-w-[200px]">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2" />
            <input
              type="text"
              placeholder={t('snippets_search_placeholder')}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full bg-[#0e1424] border border-slate-700/70 rounded-md pl-8 pr-3 py-1 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        {/* Snippet List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {filteredSnippets.length === 0 ? (
            <div className="text-center py-12 text-slate-500 text-xs">
              {t('snippets_no_results')}
            </div>
          ) : (
            filteredSnippets.map((item) => (
              <div
                key={item.id}
                className="p-3 rounded-lg bg-[#0e1424] border border-slate-800/90 hover:border-slate-700 transition-all flex flex-col gap-2 group"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-slate-200 text-xs">{localizedSnippet(item).title}</span>
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-400 border border-slate-700/60">
                        {categoryLabel(item.category)}
                      </span>
                    </div>
                    {localizedSnippet(item).description && (
                      <p className="text-[11px] text-slate-400 mt-0.5">{localizedSnippet(item).description}</p>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <button
                      onClick={() => handleCopyCommand(item.id, item.command)}
                      className="p-1 rounded text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors"
                      title={t('snippets_copy_command')}
                    >
                      {copiedId === item.id ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>

                    <button
                      onClick={() => {
                        onInsertCommand(item.command);
                        onClose();
                      }}
                      className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-medium transition-colors cursor-pointer border border-slate-700/80"
                      title={t('snippets_fill_terminal')}
                    >
                      <Terminal className="w-3 h-3 text-cyan-400" />
                      <span>{t('snippets_fill_terminal')}</span>
                    </button>

                    <button
                      onClick={() => {
                        onExecuteCommand(item.command);
                        onClose();
                      }}
                      className="flex items-center gap-1 px-2.5 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium transition-colors cursor-pointer shadow-xs"
                      title={t('snippets_run_now')}
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>{t('snippets_run_now')}</span>
                    </button>

                    {item.id.startsWith('custom-') && (
                      <button
                        onClick={() => handleDeleteCustom(item.id)}
                        className="p-1 rounded text-rose-400/70 hover:text-rose-300 hover:bg-rose-950/50 transition-colors"
                        title={t('snippets_delete_custom')}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Command text block */}
                <div className="bg-[#060a14] rounded px-2.5 py-1.5 font-mono text-[11px] text-emerald-400/90 border border-slate-900 select-all overflow-x-auto whitespace-pre">
                  {item.command}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
