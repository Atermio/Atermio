import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  Box,
  Check,
  ChevronDown,
  Cog,
  Container,
  Copy,
  Cpu,
  Database,
  Gauge,
  Globe,
  HardDrive,
  Layers,
  Maximize2,
  Minimize2,
  Network,
  Package,
  Play,
  Route,
  Search,
  Server,
  Share2,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import {
  buildStructuredRowActions,
  compareStructuredCells,
  countVlanPorts,
  formatStructuredAsCsv,
  isVlanPortsHeader,
  type CellTone,
  type StructuredCardKind,
  type StructuredOutputData,
} from '../utils/structuredOutput';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';

interface StructuredOutputCardProps {
  data: StructuredOutputData;
  command?: string;
  executionTimeMs?: number;
  onSwitchToRaw: () => void;
  onAnalyzeBlock?: () => void;
  onToggleCollapse?: () => void;
  onRunCommand?: (cmd: string) => void;
  onFillCommand?: (cmd: string) => void;
}

function getKindIcon(kind: StructuredCardKind) {
  switch (kind) {
    case 'df':
      return HardDrive;
    case 'free':
      return Cpu;
    case 'docker_ps':
      return Container;
    case 'docker_images':
      return Box;
    case 'docker_stats':
      return Gauge;
    case 'docker_networks':
      return Network;
    case 'docker_volumes':
      return HardDrive;
    case 'kubectl':
      return Server;
    case 'kube_top':
      return Gauge;
    case 'helm_releases':
      return Package;
    case 'win_services':
      return Cog;
    case 'win_processes':
      return Activity;
    case 'mount_points':
      return HardDrive;
    case 'sql_table':
      return Database;
    case 'sockets':
      return Network;
    case 'switch_if':
      return Network;
    case 'switch_vlan':
      return Layers;
    case 'switch_mac':
      return Network;
    case 'switch_arp':
      return Globe;
    case 'switch_route':
      return Route;
    case 'switch_lldp':
      return Share2;
    case 'switch_neighbors':
      return Share2;
    case 'ps':
      return Activity;
    case 'systemctl':
      return Cog;
    case 'ip_addr':
      return Globe;
    case 'lsblk':
      return Database;
  }
}

function getTonePillClass(tone: CellTone | undefined, isLight: boolean): string {
  switch (tone) {
    case 'ok':
      return isLight
        ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
        : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
    case 'warn':
      return isLight
        ? 'bg-amber-100 text-amber-800 border-amber-300'
        : 'bg-amber-500/15 text-amber-300 border-amber-500/35';
    case 'error':
      return isLight
        ? 'bg-rose-100 text-rose-800 border-rose-300'
        : 'bg-rose-500/15 text-rose-300 border-rose-500/35';
    case 'info':
      return isLight
        ? 'bg-sky-100 text-sky-800 border-sky-300'
        : 'bg-sky-500/15 text-sky-300 border-sky-500/35';
    case 'muted':
      return isLight
        ? 'bg-slate-100 text-slate-600 border-slate-300'
        : 'bg-slate-800 text-slate-400 border-slate-700';
    default:
      return isLight
        ? 'bg-slate-100 text-slate-700 border-slate-200'
        : 'bg-slate-800/70 text-slate-300 border-slate-700/70';
  }
}

function getBarColorClass(tone: CellTone | undefined): string {
  if (tone === 'error') return 'bg-rose-500';
  if (tone === 'warn') return 'bg-amber-400';
  if (tone === 'muted') return 'bg-slate-500';
  return 'bg-gradient-to-r from-indigo-500 to-sky-400';
}

/**
 * Interactive Smart Terminal card rendering parsed DevOps & Network Switch command outputs
 * (`df`, `free`, `docker ps`, `kubectl get`, `ss`/`netstat`, switch interfaces & VLANs)
 * with an integrated zero-overlap header bar, capacity bars, health pills, quick status filters,
 * sorting, Markdown table copy, and context-aware AI diagnostics.
 */
export const StructuredOutputCard: React.FC<StructuredOutputCardProps> = React.memo(
  ({
    data,
    command,
    executionTimeMs,
    onSwitchToRaw,
    onAnalyzeBlock,
    onToggleCollapse,
    onRunCommand,
    onFillCommand,
  }) => {
    const { t } = useI18n();
    const { theme } = useTheme();
    const isLight = Boolean(theme.isLight);

    const [filterText, setFilterText] = useState('');
    const [statusFilter, setStatusFilter] = useState<'all' | 'up' | 'down'>('all');
    const [sortCol, setSortCol] = useState<number | null>(null);
    const [sortAsc, setSortAsc] = useState(true);
    const [copiedMd, setCopiedMd] = useState(false);
    const [copiedCsv, setCopiedCsv] = useState(false);
    const [copiedCellKey, setCopiedCellKey] = useState<string | null>(null);
    const [expandedHeight, setExpandedHeight] = useState(false);
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const scrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const cellCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const handleCopyCell = useCallback((cellKey: string, value: string) => {
      const cleaned = value.replace(/^[\s│├└─|`+-]+/, '').trim();
      if (!cleaned || cleaned === '—') return;
      navigator.clipboard?.writeText(cleaned).catch(ignoreNonFatal('StructuredOutputCard'));
      setCopiedCellKey(cellKey);
      if (cellCopyTimerRef.current) {
        clearTimeout(cellCopyTimerRef.current);
      }
      cellCopyTimerRef.current = setTimeout(() => {
        cellCopyTimerRef.current = null;
        setCopiedCellKey(null);
      }, 1200);
    }, []);

    const handleTableScroll = useCallback(() => {
      const el = scrollContainerRef.current;
      if (!el) return;
      el.classList.add('is-scrolling');
      if (scrollIdleTimerRef.current) {
        clearTimeout(scrollIdleTimerRef.current);
      }
      scrollIdleTimerRef.current = setTimeout(() => {
        scrollIdleTimerRef.current = null;
        scrollContainerRef.current?.classList.remove('is-scrolling');
      }, 900);
    }, []);

    useEffect(() => {
      return () => {
        if (scrollIdleTimerRef.current) {
          clearTimeout(scrollIdleTimerRef.current);
          scrollIdleTimerRef.current = null;
        }
        if (cellCopyTimerRef.current) {
          clearTimeout(cellCopyTimerRef.current);
          cellCopyTimerRef.current = null;
        }
      };
    }, []);

    const Icon = getKindIcon(data.kind);
    const titleText =
      data.kind === 'df'
        ? t('structured_card_df')
        : data.kind === 'free'
        ? t('structured_card_free')
        : data.kind === 'docker_ps'
        ? t('structured_card_docker')
        : data.kind === 'docker_images'
        ? t('structured_card_docker_images')
        : data.kind === 'docker_stats'
        ? t('structured_card_docker_stats')
        : data.kind === 'docker_networks'
        ? t('structured_card_docker_networks')
        : data.kind === 'docker_volumes'
        ? t('structured_card_docker_volumes')
        : data.kind === 'kubectl'
        ? t('structured_card_kubectl')
        : data.kind === 'kube_top'
        ? t('structured_card_kube_top')
        : data.kind === 'helm_releases'
        ? t('structured_card_helm')
        : data.kind === 'win_services'
        ? t('structured_card_win_services')
        : data.kind === 'win_processes'
        ? t('structured_card_win_processes')
        : data.kind === 'mount_points'
        ? t('structured_card_mount_points')
        : data.kind === 'sql_table'
        ? t('structured_card_sql_table')
        : data.kind === 'switch_if'
        ? t('structured_card_switch_if')
        : data.kind === 'switch_vlan'
        ? t('structured_card_switch_vlan')
        : data.kind === 'switch_mac'
        ? t('structured_card_switch_mac')
        : data.kind === 'switch_arp'
        ? t('structured_card_switch_arp')
        : data.kind === 'switch_route'
        ? t('structured_card_switch_route')
        : data.kind === 'switch_lldp'
        ? t('structured_card_switch_lldp')
        : data.kind === 'switch_neighbors'
        ? t('structured_card_switch_neighbors')
        : data.kind === 'ps'
        ? t('structured_card_ps')
        : data.kind === 'systemctl'
        ? t('structured_card_systemctl')
        : data.kind === 'ip_addr'
        ? t('structured_card_ip_addr')
        : data.kind === 'lsblk'
        ? t('structured_card_lsblk')
        : t('structured_card_sockets');

    const visibleRows = useMemo(() => {
      let list = data.rows;

      if ((data.kind === 'switch_if' || data.kind === 'win_services') && statusFilter !== 'all') {
        list = list.filter((r) =>
          statusFilter === 'up' ? r.tone === 'ok' : r.tone !== 'ok'
        );
      } else if (statusFilter === 'down') {
        list = list.filter((r) => r.tone === 'error' || r.tone === 'warn');
      }

      const q = filterText.trim().toLowerCase();
      if (q) {
        list = list.filter((r) => r.cells.some((c) => c.toLowerCase().includes(q)));
      }

      if (sortCol !== null) {
        const sortHeader = data.headers[sortCol];
        list = [...list].sort((a, b) => {
          const av = a.cells[sortCol] || '';
          const bv = b.cells[sortCol] || '';
          const cmp = compareStructuredCells(av, bv, sortHeader, data.kind);
          return sortAsc ? cmp : -cmp;
        });
      }
      return list;
    }, [data.headers, data.kind, data.rows, statusFilter, filterText, sortCol, sortAsc]);

    const rowActionsList = useMemo(
      () =>
        onRunCommand || onFillCommand
          ? visibleRows.map((row) => buildStructuredRowActions(data, row, command))
          : [],
      [data, visibleRows, command, onRunCommand, onFillCommand]
    );
    const hasAnyRowActions = useMemo(
      () => rowActionsList.some((acts) => acts.length > 0),
      [rowActionsList]
    );

    const handleSort = (colIdx: number) => {
      if (sortCol === colIdx) {
        setSortAsc((prev) => !prev);
      } else {
        setSortCol(colIdx);
        setSortAsc(true);
      }
    };

    const handleCopyMarkdown = async (e: React.MouseEvent) => {
      e.stopPropagation();
      const headerRow = `| ${data.headers.join(' | ')} |`;
      const sepRow = `| ${data.headers.map(() => '---').join(' | ')} |`;
      const body = visibleRows
        .map((r) => `| ${r.cells.map((c) => c.replace(/\|/g, '\\|')).join(' | ')} |`)
        .join('\n');
      try {
        await navigator.clipboard.writeText(`${headerRow}\n${sepRow}\n${body}`);
        setCopiedMd(true);
        setTimeout(() => setCopiedMd(false), 1500);
      } catch (nonFatalErr) { reportNonFatalError('StructuredOutputCard', nonFatalErr); }
    };

    const handleCopyCsv = async (e: React.MouseEvent) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(formatStructuredAsCsv(data.headers, visibleRows));
        setCopiedCsv(true);
        setTimeout(() => setCopiedCsv(false), 1500);
      } catch (nonFatalErr) { reportNonFatalError('StructuredOutputCard', nonFatalErr); }
    };

    const contextualAiLabel =
      data.alertCount > 0 && (data.kind === 'df' || data.kind === 'lsblk' || data.kind === 'mount_points')
        ? t('structured_card_ai_check_disk')
        : data.alertCount > 0 &&
          (data.kind === 'docker_ps' ||
            data.kind === 'docker_stats' ||
            data.kind === 'kubectl' ||
            data.kind === 'kube_top' ||
            data.kind === 'helm_releases' ||
            data.kind === 'ps' ||
            data.kind === 'win_processes' ||
            data.kind === 'systemctl' ||
            data.kind === 'switch_if' ||
            data.kind === 'switch_neighbors' ||
            data.kind === 'ip_addr')
        ? t('structured_card_ai_check_issues')
        : null;

    return (
      <div
        onClick={(e) => e.stopPropagation()}
        className={`my-1.5 w-full max-w-full rounded-xl border overflow-hidden shadow-sm font-sans cursor-default ${
          isLight
            ? 'bg-white border-slate-200 text-slate-800'
            : 'bg-[#0b1120] border-slate-800/90 text-slate-200'
        }`}
      >
        {/* Integrated header bar (hosts all block controls cleanly with zero floating overlay collision) */}
        <div
          className={`px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-[11px] select-none ${
            isLight
              ? 'bg-slate-50 border-slate-200'
              : 'bg-slate-900/85 border-slate-800/80'
          }`}
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Icon className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <span className="font-semibold truncate">{titleText}</span>
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums ${
                isLight ? 'bg-slate-200/70 text-slate-600' : 'bg-slate-800 text-slate-400'
              }`}
            >
              {visibleRows.length}/{data.rows.length}
            </span>
            {data.alertCount > 0 && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border bg-amber-500/15 border-amber-500/35 text-amber-300">
                <AlertTriangle className="w-2.5 h-2.5" />
                <span>{data.alertCount}</span>
              </span>
            )}
            {data.kind === 'switch_if' && (
              <div className="inline-flex items-center rounded border border-slate-700/70 overflow-hidden text-[10px]">
                {(['all', 'up', 'down'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setStatusFilter(mode)}
                    className={`px-1.5 py-0.5 transition-colors cursor-pointer whitespace-nowrap ${
                      statusFilter === mode
                        ? 'bg-indigo-600 text-white font-medium'
                        : isLight
                        ? 'bg-white text-slate-600 hover:bg-slate-100'
                        : 'bg-slate-900/80 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {mode === 'all'
                      ? t('structured_card_filter_all')
                      : mode === 'up'
                      ? t('structured_card_filter_up')
                      : t('structured_card_filter_down')}
                  </button>
                ))}
              </div>
            )}
            {data.kind === 'win_services' && (
              <div className="inline-flex items-center rounded border border-slate-700/70 overflow-hidden text-[10px]">
                {(['all', 'up', 'down'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setStatusFilter(mode)}
                    className={`px-1.5 py-0.5 transition-colors cursor-pointer whitespace-nowrap ${
                      statusFilter === mode
                        ? 'bg-indigo-600 text-white font-medium'
                        : isLight
                        ? 'bg-white text-slate-600 hover:bg-slate-100'
                        : 'bg-slate-900/80 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {mode === 'all'
                      ? t('structured_card_filter_all')
                      : mode === 'up'
                      ? t('structured_card_filter_running')
                      : t('structured_card_filter_stopped')}
                  </button>
                ))}
              </div>
            )}
            {data.kind !== 'switch_if' && data.kind !== 'win_services' && data.alertCount > 0 && (
              <div className="inline-flex items-center rounded border border-slate-700/70 overflow-hidden text-[10px]">
                {(['all', 'down'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setStatusFilter(mode)}
                    className={`px-1.5 py-0.5 transition-colors cursor-pointer whitespace-nowrap ${
                      statusFilter === mode
                        ? 'bg-indigo-600 text-white font-medium'
                        : isLight
                        ? 'bg-white text-slate-600 hover:bg-slate-100'
                        : 'bg-slate-900/80 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {mode === 'all'
                      ? t('structured_card_filter_all')
                      : data.kind === 'systemctl'
                      ? t('structured_card_filter_failed')
                      : t('structured_card_filter_alerts')}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {data.rows.length >= 4 && (
              <div className="relative">
                <Search className="w-3 h-3 text-slate-500 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && filterText) {
                      e.stopPropagation();
                      setFilterText('');
                    }
                  }}
                  placeholder={t('structured_card_filter_placeholder')}
                  className={`pl-6 ${filterText ? 'pr-5' : 'pr-2'} py-0.5 rounded border text-[11px] w-32 outline-none transition-colors ${
                    isLight
                      ? 'bg-white border-slate-300 text-slate-800 focus:border-indigo-500'
                      : 'bg-slate-950/80 border-slate-700/80 text-slate-200 focus:border-indigo-500/70'
                  }`}
                />
                {filterText && (
                  <button
                    type="button"
                    onClick={() => setFilterText('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                    aria-label={t('structured_card_reset_filters')}
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                )}
              </div>
            )}
            {data.rows.length > 8 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setExpandedHeight((prev) => !prev);
                }}
                title={
                  expandedHeight
                    ? t('structured_card_compact_height')
                    : t('structured_card_expand_height')
                }
                className={`p-1 rounded border transition-colors cursor-pointer ${
                  expandedHeight
                    ? isLight
                      ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                      : 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300'
                    : isLight
                    ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-500'
                    : 'border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-slate-200'
                }`}
              >
                {expandedHeight ? (
                  <Minimize2 className="w-3 h-3" />
                ) : (
                  <Maximize2 className="w-3 h-3" />
                )}
              </button>
            )}
            {executionTimeMs !== undefined && executionTimeMs > 0 && (
              <span
                aria-label={`${executionTimeMs}ms`}
                data-duration={`${executionTimeMs}ms`}
                className="text-[10px] text-slate-500 font-mono px-1 tabular-nums select-none before:content-[attr(data-duration)]"
              />
            )}
            {onAnalyzeBlock && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onAnalyzeBlock();
                }}
                title={t('terminal_analyze_block_ai')}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer whitespace-nowrap ${
                  contextualAiLabel
                    ? 'border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 font-medium'
                    : isLight
                    ? 'border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700'
                    : 'border-indigo-500/35 bg-indigo-500/15 hover:bg-indigo-500/25 text-cyan-300'
                }`}
              >
                <Sparkles className="w-3 h-3 shrink-0" />
                {contextualAiLabel && <span>{contextualAiLabel}</span>}
              </button>
            )}
            <button
              type="button"
              onClick={handleCopyMarkdown}
              title={t('structured_card_copy_markdown')}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer whitespace-nowrap ${
                isLight
                  ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-600'
                  : 'border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-300'
              }`}
            >
              {copiedMd ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              <span>{t('structured_card_copy_markdown_btn')}</span>
            </button>
            <button
              type="button"
              onClick={handleCopyCsv}
              title={t('structured_card_copy_csv')}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer whitespace-nowrap ${
                isLight
                  ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-600'
                  : 'border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-300'
              }`}
            >
              {copiedCsv ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              <span>{t('structured_card_copy_csv_btn')}</span>
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSwitchToRaw();
              }}
              title={t('structured_card_view_raw')}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer whitespace-nowrap ${
                isLight
                  ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-600'
                  : 'border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-300'
              }`}
            >
              <Terminal className="w-3 h-3" />
              <span>{t('structured_card_view_raw_btn')}</span>
            </button>
            {onToggleCollapse && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleCollapse();
                }}
                title={t('terminal_collapse_output')}
                className={`p-1 rounded transition-colors cursor-pointer ${
                  isLight
                    ? 'hover:bg-slate-200 text-slate-500 hover:text-slate-900'
                    : 'hover:bg-slate-800 text-slate-400 hover:text-white'
                }`}
              >
                <ChevronDown className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {/* Visual Summary Gauges for `free` */}
        {data.metrics && data.metrics.length > 0 && (
          <div className="px-3 pt-2.5 pb-1 grid grid-cols-1 sm:grid-cols-2 gap-2">
            {data.metrics.map((m) => (
              <div
                key={m.label}
                className={`p-2 rounded-lg border ${
                  isLight
                    ? 'bg-slate-50 border-slate-200'
                    : 'bg-slate-950/70 border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-[11px] mb-1">
                  <span className="font-semibold">{m.label}</span>
                  <span className="font-mono text-[10px] tabular-nums text-slate-400">
                    {m.usedText} / {m.totalText} ({m.usagePercent}%)
                  </span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full rounded-full ${getBarColorClass(m.tone)}`}
                    style={{ width: `${m.usagePercent}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Interactive sortable table with solid sticky header and auto-hiding pointer scrollbar */}
        <div
          ref={scrollContainerRef}
          onScroll={handleTableScroll}
          className={`overflow-x-auto overflow-y-auto structured-card-scroll cursor-default ${
            expandedHeight ? 'max-h-[680px]' : 'max-h-80'
          }`}
        >
          <table className="w-full border-separate border-spacing-0 text-left font-mono text-[11px]">
            <thead>
              <tr className="text-[10px] uppercase tracking-wide select-none">
                {data.headers.map((h, idx) => (
                  <th
                    key={`${h}-${idx}`}
                    className={`sticky top-0 z-10 px-2.5 py-1.5 font-semibold whitespace-nowrap border-b ${
                      isLight
                        ? 'bg-slate-100 border-slate-200 text-slate-600'
                        : 'bg-[#0f172a] border-slate-800 text-slate-400'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleSort(idx)}
                      className="inline-flex items-center gap-1 hover:text-indigo-400 transition-colors cursor-pointer"
                    >
                      <span>{h}</span>
                      <ArrowUpDown
                        className={`w-2.5 h-2.5 ${
                          sortCol === idx ? 'text-indigo-400' : 'opacity-40'
                        }`}
                      />
                    </button>
                  </th>
                ))}
                {hasAnyRowActions && (
                  <th
                    className={`sticky top-0 right-0 z-20 px-2.5 py-1.5 font-semibold whitespace-nowrap text-right border-b border-l ${
                      isLight
                        ? 'bg-slate-100 border-slate-200 text-slate-600'
                        : 'bg-[#0f172a] border-slate-800 text-slate-400'
                    }`}
                  >
                    {t('structured_action_col')}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {visibleRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={data.headers.length + (hasAnyRowActions ? 1 : 0)}
                    className="px-4 py-6 text-center font-sans text-xs text-slate-400"
                  >
                    <div className="flex flex-col items-center gap-2">
                      <span>{t('structured_card_no_matches')}</span>
                      {(filterText || statusFilter !== 'all') && (
                        <button
                          type="button"
                          onClick={() => {
                            setFilterText('');
                            setStatusFilter('all');
                          }}
                          className={`px-2 py-0.5 rounded border text-[11px] transition-colors cursor-pointer ${
                            isLight
                              ? 'border-slate-300 bg-white hover:bg-slate-100 text-indigo-700'
                              : 'border-slate-700 bg-slate-800/80 hover:bg-slate-700 text-cyan-300'
                          }`}
                        >
                          {t('structured_card_reset_filters')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ) : visibleRows.map((row, rIdx) => {
                const actions = hasAnyRowActions ? (rowActionsList[rIdx] || []) : [];
                const isLastRow = rIdx === visibleRows.length - 1;
                const rowBorderClass = isLastRow
                  ? ''
                  : isLight
                  ? 'border-b border-slate-100'
                  : 'border-b border-slate-800/50';
                return (
                <tr
                  key={rIdx}
                  className={`group/row transition-colors ${
                    isLight ? 'hover:bg-indigo-50/50' : 'hover:bg-slate-800/40'
                  }`}
                >
                  {row.cells.map((cell, cIdx) => {
                    const isUsageBar =
                      row.usagePercent !== undefined &&
                      ((data.kind === 'df' && /^(?:Use%|Capacity)$/i.test(data.headers[cIdx] || '')) ||
                        (data.kind === 'lsblk' && /^FSUSE%$/i.test(data.headers[cIdx] || '')) ||
                        (data.kind === 'docker_stats' && /^MEM\s*%$/i.test(data.headers[cIdx] || '')) ||
                        (data.kind === 'kube_top' && /^MEMORY%$/i.test(data.headers[cIdx] || '')));
                    const isStatusPill = row.statusCol === cIdx;
                    const isVlanPortsCol =
                      data.kind === 'switch_vlan' &&
                      isVlanPortsHeader(data.headers[cIdx]);
                    const isTreeNameCol =
                      (data.kind === 'lsblk' || data.kind === 'mount_points') && cIdx === 0;
                    const vlanPortCount = isVlanPortsCol ? countVlanPorts(cell) : 0;
                    const cellKey = `${rIdx}:${cIdx}`;
                    const isCellCopied = copiedCellKey === cellKey;
                    const canCopyCell = Boolean(cell && cell !== '—');

                    return (
                      <td
                        key={cIdx}
                        onDoubleClick={() => {
                          if (canCopyCell) handleCopyCell(cellKey, cell);
                        }}
                        className={`group/cell relative px-2.5 py-1.5 ${rowBorderClass} ${
                          data.kind === 'switch_vlan' ? 'align-top' : ''
                        } ${
                          isVlanPortsCol
                            ? 'whitespace-normal break-words min-w-[200px]'
                            : isTreeNameCol
                            ? 'whitespace-pre'
                            : 'whitespace-nowrap'
                        }`}
                        title={canCopyCell ? `${cell}\n(${t('structured_card_cell_copy_tip')})` : cell}
                      >
                        {isUsageBar ? (
                          <div className="flex items-center gap-2 min-w-[92px]">
                            <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                              <div
                                className={`h-full rounded-full ${getBarColorClass(row.tone)}`}
                                style={{ width: `${row.usagePercent}%` }}
                              />
                            </div>
                            <span
                              className={`tabular-nums font-semibold ${
                                row.tone === 'error'
                                  ? 'text-rose-400'
                                  : row.tone === 'warn'
                                  ? 'text-amber-300'
                                  : 'text-emerald-300'
                              }`}
                            >
                              {cell}
                            </span>
                          </div>
                        ) : isStatusPill ? (
                          <span
                            className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium ${getTonePillClass(
                              row.tone,
                              isLight
                            )}`}
                          >
                            {cell}
                          </span>
                        ) : isVlanPortsCol ? (
                          <div className="flex flex-col gap-1">
                            {vlanPortCount > 0 && (
                              <span
                                className={`inline-flex items-center self-start px-1.5 py-0.5 rounded border text-[10px] font-sans font-medium tabular-nums ${
                                  isLight
                                    ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                    : 'bg-indigo-500/15 text-indigo-300 border-indigo-500/35'
                                }`}
                              >
                                {t('structured_vlan_port_count').replace(
                                  '{count}',
                                  String(vlanPortCount)
                                )}
                              </span>
                            )}
                            <span className="leading-relaxed">{cell}</span>
                          </div>
                        ) : (
                          <span className="inline-flex items-center gap-1">
                            <span>{cell}</span>
                            {canCopyCell && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleCopyCell(cellKey, cell);
                                }}
                                title={
                                  isCellCopied
                                    ? t('structured_card_cell_copied')
                                    : t('structured_card_cell_copy_tip')
                                }
                                className={`shrink-0 p-0.5 rounded transition-opacity cursor-pointer ${
                                  isCellCopied
                                    ? 'opacity-100 text-emerald-400'
                                    : 'opacity-0 group-hover/cell:opacity-75 hover:!opacity-100 text-slate-400 hover:text-indigo-300'
                                }`}
                              >
                                {isCellCopied ? (
                                  <Check className="w-2.5 h-2.5" />
                                ) : (
                                  <Copy className="w-2.5 h-2.5" />
                                )}
                              </button>
                            )}
                          </span>
                        )}
                      </td>
                    );
                  })}
                  {hasAnyRowActions && (
                    <td
                      className={`sticky right-0 z-10 px-2.5 py-1 whitespace-nowrap text-right border-l transition-colors ${rowBorderClass} ${
                        data.kind === 'switch_vlan' ? 'align-top' : ''
                      } ${
                        isLight
                          ? 'bg-white group-hover/row:bg-indigo-50 border-l-slate-200/80'
                          : 'bg-[#0b1120] group-hover/row:bg-[#131d33] border-l-slate-800/80'
                      }`}
                    >
                      <div className="inline-flex items-center justify-end gap-1">
                        {actions.map((act) => (
                          <button
                            key={act.id}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (act.mode === 'run' && onRunCommand) {
                                onRunCommand(act.command);
                              } else if (onFillCommand) {
                                onFillCommand(act.command);
                              } else if (onRunCommand) {
                                onRunCommand(act.command);
                              }
                            }}
                            title={(act.mode === 'run'
                              ? t('structured_action_run_tip')
                              : t('structured_action_fill_tip')
                            ).replace('{cmd}', act.command)}
                            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] font-sans transition-colors cursor-pointer ${
                              act.mode === 'run'
                                ? isLight
                                  ? 'border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700'
                                  : 'border-indigo-500/35 bg-indigo-500/15 hover:bg-indigo-500/25 text-cyan-300'
                                : isLight
                                ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-700'
                                : 'border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-300'
                            }`}
                          >
                            {act.mode === 'run' ? (
                              <Play className="w-2.5 h-2.5 shrink-0" />
                            ) : (
                              <Terminal className="w-2.5 h-2.5 shrink-0" />
                            )}
                            <span>{t(act.labelKey)}</span>
                          </button>
                        ))}
                      </div>
                    </td>
                  )}
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  }
);
