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
  KeyRound,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  Network,
  Package,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Route,
  Search,
  Server,
  Share2,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  analyzeEditableSqlQuery,
  buildLastInsertIdProbe,
  buildSqlMutationPlan,
  buildSqlSchemaProbeQuery,
  buildStructuredRowActions,
  compareStructuredCells,
  countVlanPorts,
  formatStructuredAsCsv,
  getOriginalSqlCell,
  getRequiredInsertColumnIndices,
  getStructuredCardTitleKey,
  isActiveReplCompatibleWithSql,
  isVlanPortsHeader,
  parseSqlSchemaProbeOutput,
  refineInsertRollbackStatements,
  resolvePrimaryKeyHeaderIndices,
  type CellTone,
  type SqlCellEdit,
  type SqlEditBlockReason,
  type SqlTableSchemaMetadata,
  type StructuredCardKind,
  type StructuredOutputData,
} from '../utils/structuredOutput';
import { useI18n, type I18nKey } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import { SqlTableEditFooter, type SqlExecutionFeedback } from './SqlTableEditFooter';

export interface SqlBatchExecutionOptions {
  wrapTransaction?: boolean;
  dialect?: string;
  lastInsertIdProbe?: { query: string; allowInsideTx: boolean } | null;
}

export interface SqlBatchExecutionResult {
  ok: boolean;
  executedCount: number;
  rolledBack?: boolean;
  error?: string;
  capturedInsertIdOutputs?: string[];
}

export interface SqlSilentProbeResult {
  ok: boolean;
  stdout: string;
  error?: string;
}

interface SqlDraftInsertRow {
  id: string;
  cells: Record<number, SqlCellEdit>;
}

const SQL_EDIT_BLOCK_REASON_KEYS: Record<SqlEditBlockReason, I18nKey> = {
  no_command: 'sql_edit_disabled_no_command',
  pager_partial: 'sql_edit_disabled_pager_partial',
  not_select: 'sql_edit_disabled_not_select',
  multi_statement: 'sql_edit_disabled_multi_statement',
  join_query: 'sql_edit_disabled_join_query',
  aggregate_or_group: 'sql_edit_disabled_aggregate',
  union_or_subquery: 'sql_edit_disabled_subquery',
  no_table_found: 'sql_edit_disabled_no_table',
  duplicate_headers: 'sql_edit_disabled_dup_headers',
};

interface StructuredOutputCardProps {
  data: StructuredOutputData;
  command?: string;
  executionTimeMs?: number;
  replDialect?: string;
  replPagerPartial?: boolean;
  activeReplDialect?: string;
  onSwitchToRaw: () => void;
  onAnalyzeBlock?: () => void;
  onToggleCollapse?: () => void;
  onRunCommand?: (cmd: string) => void;
  onFillCommand?: (cmd: string) => void;
  onExecuteSqlStatements?: (
    statements: string[],
    options?: SqlBatchExecutionOptions
  ) => Promise<SqlBatchExecutionResult>;
  onProbeReplSql?: (statement: string) => Promise<SqlSilentProbeResult>;
  onRefreshInPlace?: (query: string) => Promise<{ ok: boolean; error?: string }>;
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
    replDialect,
    replPagerPartial,
    activeReplDialect,
    onSwitchToRaw,
    onAnalyzeBlock,
    onToggleCollapse,
    onRunCommand,
    onFillCommand,
    onExecuteSqlStatements,
    onProbeReplSql,
    onRefreshInPlace,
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

    // SQL Smart Table Phase 2 inline-edit state (CRUD, schema probe, TX, rollback, in-place refresh)
    const [isSqlEditing, setIsSqlEditing] = useState(false);
    const [sqlEdits, setSqlEdits] = useState<Record<number, Record<number, SqlCellEdit>>>({});
    const [deletedRowIndices, setDeletedRowIndices] = useState<number[]>([]);
    const [insertedRows, setInsertedRows] = useState<SqlDraftInsertRow[]>([]);
    const [activeEditCell, setActiveEditCell] = useState<{ origIdx: number; colIdx: number } | null>(null);
    const [activeInsertCell, setActiveInsertCell] = useState<{ draftId: string; colIdx: number } | null>(null);
    const [draftValue, setDraftValue] = useState('');
    const [draftIsNull, setDraftIsNull] = useState(false);
    const [selectedKeyCols, setSelectedKeyCols] = useState<number[] | null>(null);
    const [keyMenuOpen, setKeyMenuOpen] = useState(false);
    const [includeLimitOne, setIncludeLimitOne] = useState(true);
    const [wrapTransactionOverride, setWrapTransactionOverride] = useState<boolean | null>(null);
    const [autoRefreshInPlace, setAutoRefreshInPlace] = useState(true);
    const [isExecutingSql, setIsExecutingSql] = useState(false);
    const [execFeedback, setExecFeedback] = useState<SqlExecutionFeedback | null>(null);
    const [schemaMeta, setSchemaMeta] = useState<SqlTableSchemaMetadata | null>(null);
    const [schemaProbeState, setSchemaProbeState] = useState<'idle' | 'probing' | 'verified' | 'fallback'>('idle');
    const keyMenuRef = useRef<HTMLDivElement | null>(null);
    const mountedRef = useRef(true);
    const userPickedKeyColsRef = useRef(false);
    const suppressNextBlurRef = useRef(false);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const sqlEditTarget = useMemo(() => {
      if (data.kind !== 'sql_table') return null;
      return analyzeEditableSqlQuery({
        command,
        headers: data.headers,
        rows: data.rows,
        replDialect,
        tableFormat: data.sqlTableFormat,
        pagerPartial: replPagerPartial,
      });
    }, [data.kind, data.headers, data.rows, data.sqlTableFormat, command, replDialect, replPagerPartial]);

    const sqlReadOnlyColSet = useMemo(
      () => new Set(sqlEditTarget?.readOnlyCols || []),
      [sqlEditTarget]
    );

    const deletedRowSet = useMemo(() => new Set(deletedRowIndices), [deletedRowIndices]);

    const verifiedPkCols = useMemo(
      () =>
        sqlEditTarget
          ? resolvePrimaryKeyHeaderIndices(data.headers, sqlEditTarget.columnNameMap, schemaMeta)
          : null,
      [data.headers, sqlEditTarget, schemaMeta]
    );

    const effectiveKeyCols = useMemo(
      () => selectedKeyCols ?? verifiedPkCols ?? sqlEditTarget?.suggestedKeyCols ?? [],
      [selectedKeyCols, verifiedPkCols, sqlEditTarget]
    );

    const effectiveKeyColSet = useMemo(() => new Set(effectiveKeyCols), [effectiveKeyCols]);

    const requiredInsertColSet = useMemo(
      () =>
        new Set(
          sqlEditTarget
            ? getRequiredInsertColumnIndices(
                data.headers,
                sqlEditTarget.columnNameMap,
                sqlEditTarget.readOnlyCols,
                schemaMeta
              )
            : []
        ),
      [data.headers, schemaMeta, sqlEditTarget]
    );

    const sqlMutationPlan = useMemo(() => {
      if (!sqlEditTarget || !sqlEditTarget.editable) return null;
      return buildSqlMutationPlan({
        target: sqlEditTarget,
        headers: data.headers,
        rows: data.rows,
        edits: sqlEdits,
        deletedRowIndices,
        insertedRows: insertedRows.map((r) => r.cells),
        keyColIndices: effectiveKeyCols,
        schema: schemaMeta,
        includeLimitOne: sqlEditTarget.dialect === 'mysql' ? includeLimitOne : false,
        wrapTransaction: wrapTransactionOverride ?? undefined,
      });
    }, [
      sqlEditTarget,
      data.headers,
      data.rows,
      sqlEdits,
      deletedRowIndices,
      insertedRows,
      effectiveKeyCols,
      schemaMeta,
      includeLimitOne,
      wrapTransactionOverride,
    ]);

    const canExecuteSqlInRepl = Boolean(
      sqlEditTarget?.editable &&
        onExecuteSqlStatements &&
        isActiveReplCompatibleWithSql(activeReplDialect, sqlEditTarget.dialect)
    );

    const triggerSchemaProbe = useCallback(async () => {
      if (
        !sqlEditTarget?.editable ||
        !sqlEditTarget.tableParts ||
        !onProbeReplSql ||
        !isActiveReplCompatibleWithSql(activeReplDialect, sqlEditTarget.dialect)
      ) {
        return;
      }
      const probeQuery = buildSqlSchemaProbeQuery(sqlEditTarget.tableParts, sqlEditTarget.dialect);
      if (!probeQuery) {
        setSchemaProbeState('fallback');
        return;
      }
      setSchemaProbeState('probing');
      try {
        const res = await onProbeReplSql(probeQuery);
        if (!mountedRef.current) return;
        if (!res.ok || !res.stdout) {
          setSchemaProbeState('fallback');
          return;
        }
        const parsed = parseSqlSchemaProbeOutput(
          res.stdout,
          sqlEditTarget.tableDisplay || sqlEditTarget.tableParts.join('.'),
          sqlEditTarget.dialect
        );
        if (!parsed) {
          setSchemaProbeState('fallback');
          return;
        }
        setSchemaMeta(parsed);
        const pkIndices = resolvePrimaryKeyHeaderIndices(
          data.headers,
          sqlEditTarget.columnNameMap,
          parsed
        );
        if (pkIndices && pkIndices.length > 0) {
          if (!userPickedKeyColsRef.current) {
            setSelectedKeyCols(pkIndices);
          }
          setSchemaProbeState('verified');
        } else {
          setSchemaProbeState('fallback');
        }
      } catch {
        if (mountedRef.current) setSchemaProbeState('fallback');
      }
    }, [activeReplDialect, data.headers, onProbeReplSql, sqlEditTarget]);

    useEffect(() => {
      if (!keyMenuOpen) return;
      const handleOutside = (ev: MouseEvent) => {
        if (keyMenuRef.current && !keyMenuRef.current.contains(ev.target as Node)) {
          setKeyMenuOpen(false);
        }
      };
      document.addEventListener('mousedown', handleOutside);
      return () => document.removeEventListener('mousedown', handleOutside);
    }, [keyMenuOpen]);

    const commitCellDraft = useCallback(
      (origIdx: number, colIdx: number, nextValue: string, nextIsNull: boolean) => {
        if (!sqlEditTarget) return;
        const row = data.rows[origIdx];
        if (!row) return;
        const orig = getOriginalSqlCell(row, colIdx, sqlEditTarget.dialect);
        const isUnchanged = orig.isNull === nextIsNull && (nextIsNull || orig.value === nextValue);
        setSqlEdits((prev) => {
          const prevRow = prev[origIdx] ? { ...prev[origIdx] } : {};
          if (isUnchanged) {
            delete prevRow[colIdx];
          } else {
            prevRow[colIdx] = { value: nextIsNull ? '' : nextValue, isNull: nextIsNull };
          }
          const next = { ...prev };
          if (Object.keys(prevRow).length === 0) {
            delete next[origIdx];
          } else {
            next[origIdx] = prevRow;
          }
          return next;
        });
        setExecFeedback(null);
        setActiveEditCell(null);
      },
      [data.rows, sqlEditTarget]
    );

    const openCellEditor = useCallback(
      (origIdx: number, colIdx: number) => {
        if (!sqlEditTarget?.editable || sqlReadOnlyColSet.has(colIdx) || deletedRowSet.has(origIdx)) {
          return;
        }
        const row = data.rows[origIdx];
        if (!row) return;
        setActiveInsertCell(null);
        const staged = sqlEdits[origIdx]?.[colIdx];
        if (staged) {
          setDraftValue(staged.value);
          setDraftIsNull(staged.isNull);
        } else {
          const orig = getOriginalSqlCell(row, colIdx, sqlEditTarget.dialect);
          setDraftValue(orig.value);
          setDraftIsNull(orig.isNull);
        }
        setActiveEditCell({ origIdx, colIdx });
      },
      [data.rows, deletedRowSet, sqlEdits, sqlEditTarget, sqlReadOnlyColSet]
    );

    const commitInsertCellDraft = useCallback(
      (draftId: string, colIdx: number, nextValue: string, nextIsNull: boolean) => {
        const hdr = data.headers[colIdx] || '';
        const realName = (sqlEditTarget?.columnNameMap[colIdx] || hdr).trim().toLowerCase();
        const colMeta = schemaMeta?.columns[realName];
        setInsertedRows((prev) =>
          prev.map((row) => {
            if (row.id !== draftId) return row;
            const nextCells = { ...row.cells };
            if (!nextIsNull && nextValue === '') {
              // Clearing an AUTO_INCREMENT / DEFAULT / untouched column omits it so DB default applies
              if (colMeta?.autoIncrement || colMeta?.hasDefault || !(colIdx in nextCells)) {
                delete nextCells[colIdx];
              } else {
                nextCells[colIdx] = { value: '', isNull: false };
              }
            } else {
              nextCells[colIdx] = { value: nextIsNull ? '' : nextValue, isNull: nextIsNull };
            }
            return { ...row, cells: nextCells };
          })
        );
        setExecFeedback(null);
        setActiveInsertCell(null);
      },
      [data.headers, schemaMeta, sqlEditTarget]
    );

    const findAdjacentEditableCol = useCallback(
      (currentColIdx: number, direction: 1 | -1): number | null => {
        let next = currentColIdx + direction;
        while (next >= 0 && next < data.headers.length) {
          if (!sqlReadOnlyColSet.has(next)) {
            return next;
          }
          next += direction;
        }
        return null;
      },
      [data.headers.length, sqlReadOnlyColSet]
    );

    const openInsertCellEditor = useCallback(
      (draftId: string, colIdx: number) => {
        if (!sqlEditTarget?.editable || sqlReadOnlyColSet.has(colIdx)) return;
        const targetRow = insertedRows.find((r) => r.id === draftId);
        if (!targetRow) return;
        setActiveEditCell(null);
        const existing = targetRow.cells[colIdx];
        setDraftValue(existing ? existing.value : '');
        setDraftIsNull(existing ? existing.isNull : false);
        setActiveInsertCell({ draftId, colIdx });
      },
      [insertedRows, sqlEditTarget, sqlReadOnlyColSet]
    );

    const handleAddDraftRow = useCallback(() => {
      const draftId = `ins-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setInsertedRows((prev) => [...prev, { id: draftId, cells: {} }]);
      setExecFeedback(null);
      // Focus the first editable, non-auto-increment column for fast keyboard entry
      const firstCol = data.headers.findIndex((h, idx) => {
        if (sqlReadOnlyColSet.has(idx)) return false;
        const colName = (sqlEditTarget?.columnNameMap[idx] || h).trim().toLowerCase();
        return !schemaMeta?.columns[colName]?.autoIncrement;
      });
      const focusIdx = firstCol >= 0 ? firstCol : data.headers.findIndex((_, idx) => !sqlReadOnlyColSet.has(idx));
      if (focusIdx >= 0) {
        setActiveEditCell(null);
        setDraftValue('');
        setDraftIsNull(false);
        setActiveInsertCell({ draftId, colIdx: focusIdx });
      }
    }, [data.headers, schemaMeta, sqlEditTarget, sqlReadOnlyColSet]);

    const handleToggleDeleteRow = useCallback((origIdx: number) => {
      setDeletedRowIndices((prev) =>
        prev.includes(origIdx) ? prev.filter((i) => i !== origIdx) : [...prev, origIdx]
      );
      setActiveEditCell((cur) => (cur?.origIdx === origIdx ? null : cur));
      setExecFeedback(null);
    }, []);

    const revertSingleCell = useCallback((origIdx: number, colIdx: number) => {
      setSqlEdits((prev) => {
        if (!prev[origIdx] || !(colIdx in prev[origIdx])) return prev;
        const nextRow = { ...prev[origIdx] };
        delete nextRow[colIdx];
        const next = { ...prev };
        if (Object.keys(nextRow).length === 0) delete next[origIdx];
        else next[origIdx] = nextRow;
        return next;
      });
    }, []);

    const handleToggleKeyColumn = useCallback(
      (colIdx: number) => {
        userPickedKeyColsRef.current = true;
        setSelectedKeyCols((prev) => {
          const base = prev ?? verifiedPkCols ?? sqlEditTarget?.suggestedKeyCols ?? [];
          if (base.includes(colIdx)) {
            return base.filter((idx) => idx !== colIdx);
          }
          return [...base, colIdx].sort((a, b) => a - b);
        });
      },
      [sqlEditTarget, verifiedPkCols]
    );

    const handleExecuteSqlPlan = useCallback(
      async (
        statements: string[],
        wrapTx: boolean,
        rollbackStatements: string[],
        rollbackSqlText: string
      ) => {
        if (!onExecuteSqlStatements || statements.length === 0 || !sqlEditTarget) return;
        const insertRollbackMetaSnapshot = sqlMutationPlan?.insertRollbackMeta || [];
        const needsAutoId = insertRollbackMetaSnapshot.some((m) => m.needsAutoIdLookup);
        const lastInsertIdProbe = needsAutoId
          ? buildLastInsertIdProbe(sqlEditTarget.dialect)
          : null;

        setIsExecutingSql(true);
        setExecFeedback(null);
        try {
          const res = await onExecuteSqlStatements(statements, {
            wrapTransaction: wrapTx,
            dialect: sqlEditTarget.dialect,
            lastInsertIdProbe,
          });
          if (!mountedRef.current) return;
          if (res.ok) {
            // Upgrade auto-increment INSERT rollback statements to exact DB-assigned PK IDs when captured
            let finalRollbackStatements = rollbackStatements;
            let finalRollbackSqlText = rollbackSqlText;
            if (
              needsAutoId &&
              res.capturedInsertIdOutputs &&
              res.capturedInsertIdOutputs.length > 0
            ) {
              const refined = refineInsertRollbackStatements({
                target: sqlEditTarget,
                rollbackStatements,
                insertRollbackMeta: insertRollbackMetaSnapshot,
                capturedInsertIdOutputs: res.capturedInsertIdOutputs,
                includeLimitOne: sqlEditTarget.dialect === 'mysql' ? includeLimitOne : false,
              });
              finalRollbackStatements = refined.rollbackStatements;
              finalRollbackSqlText = refined.rollbackSqlText;
            }

            setSqlEdits({});
            setDeletedRowIndices([]);
            setInsertedRows([]);
            setActiveEditCell(null);
            setActiveInsertCell(null);
            let refreshedInPlace = false;
            if (autoRefreshInPlace && onRefreshInPlace && command?.trim()) {
              const refreshRes = await onRefreshInPlace(command.trim());
              refreshedInPlace = refreshRes.ok;
            }
            if (!mountedRef.current) return;
            setExecFeedback({
              status: 'success',
              kind: 'mutate',
              executedCount: res.executedCount,
              refreshedInPlace,
              rollbackStatements: finalRollbackStatements,
              rollbackSqlText: finalRollbackSqlText,
            });
          } else {
            setExecFeedback({
              status: 'error',
              kind: 'mutate',
              executedCount: res.executedCount,
              rolledBack: res.rolledBack,
              error: res.error,
            });
          }
        } catch (err) {
          if (mountedRef.current) {
            setExecFeedback({
              status: 'error',
              kind: 'mutate',
              executedCount: 0,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        } finally {
          if (mountedRef.current) setIsExecutingSql(false);
        }
      },
      [
        autoRefreshInPlace,
        command,
        includeLimitOne,
        onExecuteSqlStatements,
        onRefreshInPlace,
        sqlEditTarget,
        sqlMutationPlan,
      ]
    );

    const handleExecuteRollback = useCallback(
      async (rollbackStatements: string[]) => {
        if (!onExecuteSqlStatements || rollbackStatements.length === 0 || !sqlEditTarget) return;
        setIsExecutingSql(true);
        try {
          const res = await onExecuteSqlStatements(rollbackStatements, {
            wrapTransaction: Boolean(sqlMutationPlan?.supportsTransaction && rollbackStatements.length > 1),
            dialect: sqlEditTarget.dialect,
          });
          if (!mountedRef.current) return;
          if (res.ok) {
            let refreshedInPlace = false;
            if (onRefreshInPlace && command?.trim()) {
              const refreshRes = await onRefreshInPlace(command.trim());
              refreshedInPlace = refreshRes.ok;
            }
            if (!mountedRef.current) return;
            setExecFeedback({
              status: 'success',
              kind: 'rollback',
              executedCount: res.executedCount,
              refreshedInPlace,
            });
          } else {
            setExecFeedback({
              status: 'error',
              kind: 'rollback',
              executedCount: res.executedCount,
              rolledBack: res.rolledBack,
              error: res.error,
            });
          }
        } catch (err) {
          if (mountedRef.current) {
            setExecFeedback({
              status: 'error',
              kind: 'rollback',
              executedCount: 0,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        } finally {
          if (mountedRef.current) setIsExecutingSql(false);
        }
      },
      [command, onExecuteSqlStatements, onRefreshInPlace, sqlEditTarget, sqlMutationPlan]
    );

    const handleRefreshSqlQuery = useCallback(async () => {
      if (!command?.trim()) return;
      setIsExecutingSql(true);
      try {
        if (onRefreshInPlace) {
          const res = await onRefreshInPlace(command.trim());
          if (mountedRef.current && res.ok) {
            setExecFeedback((prev) =>
              prev ? { ...prev, refreshedInPlace: true } : prev
            );
          }
        } else if (onExecuteSqlStatements) {
          await onExecuteSqlStatements([command.trim()]);
        }
      } finally {
        if (mountedRef.current) setIsExecutingSql(false);
      }
    }, [command, onExecuteSqlStatements, onRefreshInPlace]);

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
    const titleText = t(getStructuredCardTitleKey(data.kind));

    const visibleEntries = useMemo(() => {
      let list = data.rows.map((row, origIdx) => ({ row, origIdx }));

      if ((data.kind === 'switch_if' || data.kind === 'win_services') && statusFilter !== 'all') {
        list = list.filter(({ row }) =>
          statusFilter === 'up' ? row.tone === 'ok' : row.tone !== 'ok'
        );
      } else if (statusFilter === 'down') {
        list = list.filter(({ row }) => row.tone === 'error' || row.tone === 'warn');
      }

      const q = filterText.trim().toLowerCase();
      if (q) {
        list = list.filter(({ row }) => row.cells.some((c) => c.toLowerCase().includes(q)));
      }

      if (sortCol !== null) {
        const sortHeader = data.headers[sortCol];
        list = [...list].sort((a, b) => {
          const av = a.row.cells[sortCol] || '';
          const bv = b.row.cells[sortCol] || '';
          const cmp = compareStructuredCells(av, bv, sortHeader, data.kind);
          return sortAsc ? cmp : -cmp;
        });
      }
      return list;
    }, [data.headers, data.kind, data.rows, statusFilter, filterText, sortCol, sortAsc]);

    const visibleRows = useMemo(() => visibleEntries.map((e) => e.row), [visibleEntries]);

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
            {data.kind === 'sql_table' && sqlEditTarget && (
              sqlEditTarget.editable ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isSqlEditing) {
                      setIsSqlEditing(false);
                      setActiveEditCell(null);
                      setActiveInsertCell(null);
                      setKeyMenuOpen(false);
                    } else {
                      setIsSqlEditing(true);
                      setExecFeedback(null);
                      if (schemaProbeState === 'idle') {
                        void triggerSchemaProbe();
                      }
                    }
                  }}
                  title={isSqlEditing ? t('sql_edit_exit_tip') : t('sql_edit_enter_tip')}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    isSqlEditing
                      ? 'border-indigo-500/60 bg-indigo-500/20 text-indigo-300'
                      : isLight
                      ? 'border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700'
                      : 'border-indigo-500/35 bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300'
                  }`}
                >
                  <Pencil className="w-3 h-3 shrink-0" />
                  <span>{isSqlEditing ? t('sql_edit_exit_btn') : t('sql_edit_btn')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled
                  title={
                    sqlEditTarget.reason
                      ? t(SQL_EDIT_BLOCK_REASON_KEYS[sqlEditTarget.reason])
                      : t('sql_edit_disabled_not_select')
                  }
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] opacity-45 cursor-not-allowed whitespace-nowrap ${
                    isLight
                      ? 'border-slate-300 bg-white text-slate-500'
                      : 'border-slate-700/80 bg-slate-900/60 text-slate-500'
                  }`}
                >
                  <Pencil className="w-3 h-3 shrink-0" />
                  <span>{t('sql_edit_btn')}</span>
                </button>
              )
            )}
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

        {/* SQL Inline-Edit Context & WHERE Key Toolbar */}
        {isSqlEditing && sqlEditTarget?.editable && (
          <div
            onClick={(e) => e.stopPropagation()}
            className={`px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-[11px] font-sans ${
              isLight
                ? 'bg-indigo-50/70 border-indigo-200/80 text-slate-700'
                : 'bg-indigo-950/25 border-indigo-500/25 text-slate-300'
            }`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-mono text-[10px] ${
                  isLight
                    ? 'bg-white border-indigo-200 text-indigo-700'
                    : 'bg-slate-900/90 border-indigo-500/35 text-cyan-300'
                }`}
              >
                <Database className="w-2.5 h-2.5 shrink-0" />
                <span>{sqlEditTarget.tableDisplay}</span>
                <span className="opacity-60">· {sqlEditTarget.dialect}</span>
              </span>

              {/* WHERE key column multi-select dropdown */}
              <div ref={keyMenuRef} className="relative inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setKeyMenuOpen((prev) => !prev);
                  }}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer ${
                    effectiveKeyCols.length === 0
                      ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                      : isLight
                      ? 'border-slate-300 bg-white hover:bg-slate-100 text-slate-700'
                      : 'border-slate-700/80 bg-slate-900/90 hover:border-indigo-500/50 text-slate-200'
                  }`}
                >
                  <KeyRound className="w-2.5 h-2.5 text-amber-400 shrink-0" />
                  <span>{t('sql_edit_where_keys')}:</span>
                  <span className="font-mono text-indigo-400">
                    {effectiveKeyCols.length > 0
                      ? effectiveKeyCols.map((idx) => data.headers[idx]).join(', ')
                      : t('sql_edit_where_none')}
                  </span>
                  <ChevronDown className="w-2.5 h-2.5 opacity-70" />
                </button>

                {keyMenuOpen && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className={`absolute left-0 top-full mt-1 z-50 min-w-[200px] max-w-[280px] max-h-56 overflow-y-auto rounded-xl border p-1.5 shadow-2xl ${
                      isLight
                        ? 'bg-white border-slate-200 text-slate-800'
                        : 'bg-[#0c1220] border-slate-700/90 text-slate-200'
                    }`}
                  >
                    <div className="px-2 py-1 text-[10px] text-slate-400 border-b border-slate-800/70 mb-1">
                      {t('sql_edit_where_keys_tip')}
                    </div>
                    {data.headers.map((hdr, cIdx) => {
                      const isReadOnly = sqlReadOnlyColSet.has(cIdx);
                      const checked = effectiveKeyColSet.has(cIdx);
                      const colKey = (sqlEditTarget.columnNameMap[cIdx] || hdr).trim().toLowerCase();
                      const colMeta = schemaMeta?.columns[colKey];
                      return (
                        <button
                          key={`${hdr}-${cIdx}`}
                          type="button"
                          disabled={isReadOnly}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (!isReadOnly) handleToggleKeyColumn(cIdx);
                          }}
                          className={`w-full flex items-center justify-between gap-2 px-2 py-1 rounded-md text-[11px] font-mono text-left transition-colors ${
                            isReadOnly
                              ? 'opacity-40 cursor-not-allowed'
                              : checked
                              ? isLight
                                ? 'bg-indigo-50 text-indigo-700 cursor-pointer'
                                : 'bg-indigo-500/20 text-indigo-200 cursor-pointer'
                              : isLight
                              ? 'hover:bg-slate-100 cursor-pointer'
                              : 'hover:bg-slate-800/80 cursor-pointer'
                          }`}
                        >
                          <span className="truncate flex items-center gap-1.5">
                            <span className="truncate">{hdr}</span>
                            {colMeta?.isPrimaryKey && (
                              <span className="px-1 py-0 rounded text-[9px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">
                                PK
                              </span>
                            )}
                            {colMeta?.rawType && (
                              <span className="text-[9px] text-slate-500 truncate max-w-[70px]">
                                {colMeta.rawType}
                              </span>
                            )}
                          </span>
                          {checked && <Check className="w-3 h-3 text-indigo-400 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Schema probe / PK verification pill */}
              {schemaProbeState === 'probing' && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-indigo-300 bg-indigo-500/10 border border-indigo-500/30">
                  <Loader2 className="w-2.5 h-2.5 animate-spin" />
                  <span>{t('sql_edit_probing_schema')}</span>
                </span>
              )}
              {schemaProbeState === 'verified' && (
                <span
                  title={t('sql_edit_pk_verified_tip')}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] ${
                    isLight
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300'
                  }`}
                >
                  <ShieldCheck className="w-2.5 h-2.5" />
                  <span>{t('sql_edit_pk_verified_badge')}</span>
                </span>
              )}

              {/* Add new row (INSERT) button */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleAddDraftRow();
                }}
                title={t('sql_edit_add_row_tip')}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer ${
                  isLight
                    ? 'border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-700'
                    : 'border-emerald-500/35 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300'
                }`}
              >
                <Plus className="w-3 h-3" />
                <span>{t('sql_edit_add_row_btn')}</span>
              </button>
            </div>

            <span className="text-[10px] text-slate-400">{t('sql_edit_cell_hint')}</span>
          </div>
        )}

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
                      {isSqlEditing && effectiveKeyColSet.has(idx) && (
                        <KeyRound
                          className="w-2.5 h-2.5 text-amber-400 shrink-0"
                          aria-label={t('sql_edit_where_keys')}
                        />
                      )}
                      <span>{h}</span>
                      {isSqlEditing && insertedRows.length > 0 && requiredInsertColSet.has(idx) && (
                        <span
                          className="text-rose-400 font-bold"
                          title={t('sql_edit_required_col_tip')}
                        >
                          *
                        </span>
                      )}
                      <ArrowUpDown
                        className={`w-2.5 h-2.5 ${
                          sortCol === idx ? 'text-indigo-400' : 'opacity-40'
                        }`}
                      />
                    </button>
                  </th>
                ))}
                {(hasAnyRowActions || (isSqlEditing && sqlEditTarget?.editable)) && (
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
              {visibleRows.length === 0 && insertedRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={
                      data.headers.length +
                      (hasAnyRowActions || (isSqlEditing && sqlEditTarget?.editable) ? 1 : 0)
                    }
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
              ) : (
                <>
                {visibleEntries.map(({ row, origIdx }, rIdx) => {
                const actions = hasAnyRowActions ? (rowActionsList[rIdx] || []) : [];
                const isLastRow = rIdx === visibleEntries.length - 1 && insertedRows.length === 0;
                const rowBorderClass = isLastRow
                  ? ''
                  : isLight
                  ? 'border-b border-slate-100'
                  : 'border-b border-slate-800/50';
                const isRowDeleted = Boolean(isSqlEditing && deletedRowSet.has(origIdx));
                const isRowDirty = Boolean(
                  isSqlEditing &&
                    !isRowDeleted &&
                    sqlEdits[origIdx] &&
                    Object.keys(sqlEdits[origIdx]).length > 0
                );
                return (
                <tr
                  key={origIdx}
                  className={`group/row transition-colors ${
                    isRowDeleted
                      ? isLight
                        ? 'bg-rose-50/80 text-rose-800/70 line-through'
                        : 'bg-rose-950/35 text-rose-300/65 line-through'
                      : isRowDirty
                      ? isLight
                        ? 'bg-amber-50/60 hover:bg-amber-50'
                        : 'bg-amber-500/[0.06] hover:bg-amber-500/[0.11]'
                      : isLight
                      ? 'hover:bg-indigo-50/50'
                      : 'hover:bg-slate-800/40'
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
                    const cellKey = `${origIdx}:${cIdx}`;
                    const isCellCopied = copiedCellKey === cellKey;
                    const canCopyCell = Boolean(cell && cell !== '—');

                    const isSqlEditCellMode =
                      isSqlEditing && Boolean(sqlEditTarget?.editable) && !isRowDeleted;
                    const isSqlReadOnlyCol = isSqlEditCellMode && sqlReadOnlyColSet.has(cIdx);
                    const stagedEdit = isSqlEditCellMode ? sqlEdits[origIdx]?.[cIdx] : undefined;
                    const isCellActiveEdit =
                      isSqlEditCellMode &&
                      activeEditCell?.origIdx === origIdx &&
                      activeEditCell?.colIdx === cIdx;
                    const isCellDirty = Boolean(stagedEdit);

                    return (
                      <td
                        key={cIdx}
                        onClick={
                          isSqlEditCellMode && !isSqlReadOnlyCol && !isCellActiveEdit
                            ? (e) => {
                                e.stopPropagation();
                                openCellEditor(origIdx, cIdx);
                              }
                            : undefined
                        }
                        onDoubleClick={() => {
                          if (!isSqlEditCellMode && canCopyCell) handleCopyCell(cellKey, cell);
                        }}
                        className={`group/cell relative px-2.5 py-1.5 ${rowBorderClass} ${
                          data.kind === 'switch_vlan' ? 'align-top' : ''
                        } ${
                          isVlanPortsCol
                            ? 'whitespace-normal break-words min-w-[200px]'
                            : isTreeNameCol
                            ? 'whitespace-pre'
                            : 'whitespace-nowrap'
                        } ${
                          isCellActiveEdit
                            ? isLight
                              ? 'bg-indigo-50 ring-1 ring-inset ring-indigo-500'
                              : 'bg-indigo-950/60 ring-1 ring-inset ring-indigo-400/80'
                            : isCellDirty
                            ? isLight
                              ? 'bg-amber-100/70 ring-1 ring-inset ring-amber-400/70 cursor-text'
                              : 'bg-amber-500/15 ring-1 ring-inset ring-amber-400/50 cursor-text'
                            : isSqlEditCellMode
                            ? isSqlReadOnlyCol
                              ? 'opacity-65 cursor-not-allowed'
                              : isLight
                              ? 'hover:bg-indigo-100/60 cursor-text'
                              : 'hover:bg-indigo-500/15 cursor-text'
                            : ''
                        }`}
                        title={
                          isSqlEditCellMode
                            ? isSqlReadOnlyCol
                              ? t('sql_edit_readonly_col_tip')
                              : t('sql_edit_click_to_edit_tip')
                            : canCopyCell
                            ? `${cell}\n(${t('structured_card_cell_copy_tip')})`
                            : cell
                        }
                      >
                        {isCellActiveEdit ? (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-1 min-w-[140px]"
                          >
                            <input
                              type="text"
                              autoFocus
                              value={draftIsNull ? '' : draftValue}
                              placeholder={draftIsNull ? 'NULL' : ''}
                              onChange={(e) => {
                                setDraftIsNull(false);
                                setDraftValue(e.target.value);
                              }}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === 'Tab') {
                                  e.preventDefault();
                                  const nextCol = findAdjacentEditableCol(cIdx, e.shiftKey ? -1 : 1);
                                  suppressNextBlurRef.current = true;
                                  commitCellDraft(origIdx, cIdx, draftValue, draftIsNull);
                                  if (nextCol !== null) {
                                    openCellEditor(origIdx, nextCol);
                                  }
                                } else if (e.key === 'Enter') {
                                  e.preventDefault();
                                  suppressNextBlurRef.current = true;
                                  commitCellDraft(origIdx, cIdx, draftValue, draftIsNull);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  suppressNextBlurRef.current = true;
                                  setActiveEditCell(null);
                                }
                              }}
                              onBlur={() => {
                                if (suppressNextBlurRef.current) {
                                  suppressNextBlurRef.current = false;
                                  return;
                                }
                                commitCellDraft(origIdx, cIdx, draftValue, draftIsNull);
                              }}
                              className={`w-full min-w-[90px] px-1.5 py-0.5 rounded border font-mono text-[11px] outline-none ${
                                draftIsNull
                                  ? isLight
                                    ? 'bg-slate-100 border-slate-300 text-slate-400 italic'
                                    : 'bg-slate-900 border-slate-700 text-slate-500 italic'
                                  : isLight
                                  ? 'bg-white border-indigo-400 text-slate-900'
                                  : 'bg-slate-950 border-indigo-500/80 text-slate-100'
                              }`}
                            />
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={(e) => {
                                e.stopPropagation();
                                setDraftIsNull((prev) => !prev);
                              }}
                              title={t('sql_edit_toggle_null_tip')}
                              className={`px-1 py-0.5 rounded border text-[9px] font-mono font-semibold transition-colors cursor-pointer shrink-0 ${
                                draftIsNull
                                  ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                                  : isLight
                                  ? 'border-slate-300 bg-white text-slate-500 hover:text-slate-800'
                                  : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              NULL
                            </button>
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={(e) => {
                                e.stopPropagation();
                                commitCellDraft(origIdx, cIdx, draftValue, draftIsNull);
                              }}
                              title={t('sql_edit_apply_cell_tip')}
                              className="p-0.5 rounded bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer shrink-0"
                            >
                              <Check className="w-2.5 h-2.5" />
                            </button>
                          </div>
                        ) : isUsageBar ? (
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
                            {stagedEdit ? (
                              stagedEdit.isNull ? (
                                <span
                                  className={`px-1 py-0 rounded font-mono italic text-[10px] ${
                                    isLight
                                      ? 'bg-amber-200/80 text-amber-900'
                                      : 'bg-amber-500/20 text-amber-200'
                                  }`}
                                >
                                  NULL
                                </span>
                              ) : (
                                <span
                                  className={
                                    isLight ? 'text-amber-900 font-medium' : 'text-amber-200 font-medium'
                                  }
                                >
                                  {stagedEdit.value === '' ? '""' : stagedEdit.value}
                                </span>
                              )
                            ) : (
                              <span>{cell}</span>
                            )}
                            {isCellDirty && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  revertSingleCell(origIdx, cIdx);
                                }}
                                title={t('sql_edit_revert_cell_tip')}
                                className="shrink-0 p-0.5 rounded opacity-75 hover:opacity-100 text-amber-400 hover:text-amber-200 cursor-pointer"
                              >
                                <RotateCcw className="w-2.5 h-2.5" />
                              </button>
                            )}
                            {!isSqlEditCellMode && canCopyCell && (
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
                  {(hasAnyRowActions || (isSqlEditing && sqlEditTarget?.editable)) && (
                    <td
                      className={`sticky right-0 z-10 px-2.5 py-1 whitespace-nowrap text-right border-l transition-colors no-underline ${rowBorderClass} ${
                        data.kind === 'switch_vlan' ? 'align-top' : ''
                      } ${
                        isLight
                          ? 'bg-white group-hover/row:bg-indigo-50 border-l-slate-200/80'
                          : 'bg-[#0b1120] group-hover/row:bg-[#131d33] border-l-slate-800/80'
                      }`}
                    >
                      <div className="inline-flex items-center justify-end gap-1">
                        {isSqlEditing && sqlEditTarget?.editable && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleToggleDeleteRow(origIdx);
                            }}
                            title={
                              isRowDeleted
                                ? t('sql_edit_restore_row_tip')
                                : t('sql_edit_delete_row_tip')
                            }
                            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] font-sans transition-colors cursor-pointer ${
                              isRowDeleted
                                ? isLight
                                  ? 'border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-800'
                                  : 'border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300'
                                : isLight
                                ? 'border-slate-300 bg-white hover:bg-rose-50 hover:border-rose-300 text-slate-500 hover:text-rose-700'
                                : 'border-slate-700/80 bg-slate-800/80 hover:bg-rose-500/15 hover:border-rose-500/40 text-slate-400 hover:text-rose-300'
                            }`}
                          >
                            {isRowDeleted ? (
                              <>
                                <RotateCcw className="w-2.5 h-2.5 shrink-0" />
                                <span>{t('sql_edit_restore_row_btn')}</span>
                              </>
                            ) : (
                              <Trash2 className="w-2.5 h-2.5 shrink-0" />
                            )}
                          </button>
                        )}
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

                {/* Newly added draft rows staged for INSERT */}
                {isSqlEditing &&
                  sqlEditTarget?.editable &&
                  insertedRows.map((draftRow, dIdx) => {
                    const isLastDraft = dIdx === insertedRows.length - 1;
                    const draftBorderClass = isLastDraft
                      ? ''
                      : isLight
                      ? 'border-b border-emerald-200/70'
                      : 'border-b border-emerald-500/25';
                    return (
                      <tr
                        key={draftRow.id}
                        className={`group/row transition-colors ${
                          isLight
                            ? 'bg-emerald-50/60 hover:bg-emerald-50'
                            : 'bg-emerald-500/[0.08] hover:bg-emerald-500/[0.12]'
                        }`}
                      >
                        {data.headers.map((hdr, cIdx) => {
                          const isReadOnly = sqlReadOnlyColSet.has(cIdx);
                          const isEditingThis =
                            activeInsertCell?.draftId === draftRow.id &&
                            activeInsertCell?.colIdx === cIdx;
                          const valObj = draftRow.cells[cIdx];
                          const colKey = (sqlEditTarget.columnNameMap[cIdx] || hdr)
                            .trim()
                            .toLowerCase();
                          const colMeta = schemaMeta?.columns[colKey];
                          const isRequiredCol = requiredInsertColSet.has(cIdx);
                          const isMissingRequired =
                            isRequiredCol &&
                            (!valObj ||
                              valObj.isNull ||
                              ((colMeta?.category === 'numeric' ||
                                colMeta?.category === 'boolean') &&
                                valObj.value.trim() === ''));
                          return (
                            <td
                              key={cIdx}
                              onClick={
                                !isReadOnly && !isEditingThis
                                  ? (e) => {
                                      e.stopPropagation();
                                      openInsertCellEditor(draftRow.id, cIdx);
                                    }
                                  : undefined
                              }
                              className={`px-2.5 py-1.5 whitespace-nowrap ${draftBorderClass} ${
                                isEditingThis
                                  ? isLight
                                    ? 'bg-indigo-50 ring-1 ring-inset ring-indigo-500'
                                    : 'bg-indigo-950/60 ring-1 ring-inset ring-indigo-400/80'
                                  : isReadOnly
                                  ? 'opacity-50 cursor-not-allowed'
                                  : isMissingRequired
                                  ? isLight
                                    ? 'bg-rose-50/90 ring-1 ring-inset ring-rose-400/70 cursor-text'
                                    : 'bg-rose-500/10 ring-1 ring-inset ring-rose-500/45 cursor-text'
                                  : 'cursor-text'
                              }`}
                              title={
                                isReadOnly
                                  ? t('sql_edit_readonly_col_tip')
                                  : isRequiredCol
                                  ? t('sql_edit_required_col_tip')
                                  : t('sql_edit_insert_cell_tip')
                              }
                            >
                              {isEditingThis ? (
                                <div
                                  onClick={(e) => e.stopPropagation()}
                                  className="inline-flex items-center gap-1 min-w-[140px]"
                                >
                                  <input
                                    type="text"
                                    autoFocus
                                    value={draftIsNull ? '' : draftValue}
                                    placeholder={
                                      draftIsNull
                                        ? 'NULL'
                                        : isRequiredCol
                                        ? t('sql_edit_required_placeholder')
                                        : colMeta?.autoIncrement
                                        ? 'AUTO'
                                        : colMeta?.hasDefault
                                        ? 'DEFAULT'
                                        : ''
                                    }
                                    onChange={(e) => {
                                      setDraftIsNull(false);
                                      setDraftValue(e.target.value);
                                    }}
                                    onKeyDown={(e) => {
                                      e.stopPropagation();
                                      if (e.key === 'Tab') {
                                        e.preventDefault();
                                        const nextCol = findAdjacentEditableCol(
                                          cIdx,
                                          e.shiftKey ? -1 : 1
                                        );
                                        suppressNextBlurRef.current = true;
                                        commitInsertCellDraft(
                                          draftRow.id,
                                          cIdx,
                                          draftValue,
                                          draftIsNull
                                        );
                                        if (nextCol !== null) {
                                          openInsertCellEditor(draftRow.id, nextCol);
                                        }
                                      } else if (e.key === 'Enter') {
                                        e.preventDefault();
                                        suppressNextBlurRef.current = true;
                                        commitInsertCellDraft(
                                          draftRow.id,
                                          cIdx,
                                          draftValue,
                                          draftIsNull
                                        );
                                      } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        suppressNextBlurRef.current = true;
                                        setActiveInsertCell(null);
                                      }
                                    }}
                                    onBlur={() => {
                                      if (suppressNextBlurRef.current) {
                                        suppressNextBlurRef.current = false;
                                        return;
                                      }
                                      commitInsertCellDraft(
                                        draftRow.id,
                                        cIdx,
                                        draftValue,
                                        draftIsNull
                                      );
                                    }}
                                    className={`w-full min-w-[90px] px-1.5 py-0.5 rounded border font-mono text-[11px] outline-none ${
                                      draftIsNull
                                        ? isLight
                                          ? 'bg-slate-100 border-slate-300 text-slate-400 italic'
                                          : 'bg-slate-900 border-slate-700 text-slate-500 italic'
                                        : isLight
                                        ? 'bg-white border-emerald-400 text-slate-900'
                                        : 'bg-slate-950 border-emerald-500/80 text-slate-100'
                                    }`}
                                  />
                                  {!isRequiredCol && (
                                    <button
                                      type="button"
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setDraftIsNull((prev) => !prev);
                                      }}
                                      title={t('sql_edit_toggle_null_tip')}
                                      className={`px-1 py-0.5 rounded border text-[9px] font-mono font-semibold transition-colors cursor-pointer shrink-0 ${
                                        draftIsNull
                                          ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                                          : isLight
                                          ? 'border-slate-300 bg-white text-slate-500 hover:text-slate-800'
                                          : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                                      }`}
                                    >
                                      NULL
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      commitInsertCellDraft(
                                        draftRow.id,
                                        cIdx,
                                        draftValue,
                                        draftIsNull
                                      );
                                    }}
                                    title={t('sql_edit_apply_cell_tip')}
                                    className="p-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer shrink-0"
                                  >
                                    <Check className="w-2.5 h-2.5" />
                                  </button>
                                </div>
                              ) : valObj ? (
                                valObj.isNull ? (
                                  <span
                                    className={`px-1 py-0 rounded font-mono italic text-[10px] ${
                                      isLight
                                        ? 'bg-emerald-200/80 text-emerald-900'
                                        : 'bg-emerald-500/20 text-emerald-200'
                                    }`}
                                  >
                                    NULL
                                  </span>
                                ) : (
                                  <span
                                    className={
                                      isLight
                                        ? 'text-emerald-900 font-medium'
                                        : 'text-emerald-200 font-medium'
                                    }
                                  >
                                    {valObj.value === '' ? '""' : valObj.value}
                                  </span>
                                )
                              ) : isRequiredCol ? (
                                <span className="text-[10px] font-sans font-medium text-rose-400">
                                  * {t('sql_edit_required_placeholder')}
                                </span>
                              ) : (
                                <span className="text-[10px] italic text-slate-500">
                                  {colMeta?.autoIncrement
                                    ? 'AUTO'
                                    : colMeta?.hasDefault
                                    ? 'DEFAULT'
                                    : '—'}
                                </span>
                              )}
                            </td>
                          );
                        })}
                        <td
                          className={`sticky right-0 z-10 px-2.5 py-1 whitespace-nowrap text-right border-l ${draftBorderClass} ${
                            isLight
                              ? 'bg-emerald-50 border-l-emerald-200/80'
                              : 'bg-[#0b1819] border-l-emerald-500/30'
                          }`}
                        >
                          <div className="inline-flex items-center gap-1">
                            <span className="px-1 py-0 rounded text-[9px] font-sans font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">
                              {t('sql_edit_new_row_badge')}
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setInsertedRows((prev) =>
                                  prev.filter((r) => r.id !== draftRow.id)
                                );
                                setActiveInsertCell((cur) =>
                                  cur?.draftId === draftRow.id ? null : cur
                                );
                              }}
                              title={t('sql_edit_remove_new_row_tip')}
                              className="p-0.5 rounded text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 cursor-pointer"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </>
              )}
            </tbody>
          </table>
        </div>

        {/* SQL Inline-Edit Review, Rollback Backup & Confirmation Bar */}
        {isSqlEditing && sqlEditTarget?.editable && sqlMutationPlan && (
          <SqlTableEditFooter
            isLight={isLight}
            target={sqlEditTarget}
            plan={sqlMutationPlan}
            includeLimitOne={includeLimitOne}
            onToggleLimitOne={setIncludeLimitOne}
            wrapTransaction={sqlMutationPlan.wrapTransaction}
            onToggleWrapTransaction={(next) => setWrapTransactionOverride(next)}
            autoRefreshInPlace={autoRefreshInPlace}
            onToggleAutoRefreshInPlace={setAutoRefreshInPlace}
            canExecuteInRepl={canExecuteSqlInRepl}
            canRefreshInPlace={Boolean(canExecuteSqlInRepl && onRefreshInPlace && command?.trim())}
            isExecutingSql={isExecutingSql}
            execFeedback={execFeedback}
            originalQuery={command}
            onExecutePlan={handleExecuteSqlPlan}
            onExecuteRollback={handleExecuteRollback}
            onRefreshQuery={handleRefreshSqlQuery}
            onFillCommand={onFillCommand}
            onDiscardAll={() => {
              setSqlEdits({});
              setDeletedRowIndices([]);
              setInsertedRows([]);
              setActiveEditCell(null);
              setActiveInsertCell(null);
              setExecFeedback(null);
            }}
          />
        )}
      </div>
    );
  }
);
