import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  X,
  FileDiff,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  Server,
  Monitor,
  Columns,
  AlignJustify,
  Loader2,
} from 'lucide-react';
import { Session } from '../types';
import { useI18n } from '../utils/i18n';
import { buildSshProxyPayload } from '../utils/sshProxy';

interface DiffReadResult {
  exists: boolean;
  content: string;
  resolved_path: string;
}

interface DiffApplyResult {
  saved_path: string;
  backup_path?: string | null;
}

export interface FileDiffApprovalModalProps {
  isOpen: boolean;
  onClose: () => void;
  session?: Session | null;
  initialPath?: string;
  initialProposedContent: string;
  description?: string;
}

interface DiffRow {
  type: 'same' | 'added' | 'removed' | 'modified';
  oldLineNo?: number;
  newLineNo?: number;
  oldText?: string;
  newText?: string;
}

function buildRemoteSessionPayload(session?: Session | null) {
  if (!session || session.type !== 'ssh') return null;
  return {
    id: session.id,
    name: session.name,
    session_type: session.type,
    host: session.host || null,
    port: session.port || 22,
    user: session.user || null,
    password: session.password || null,
    key_path: session.keyPath || null,
    jump_host: session.jumpHost || null,
    proxy_command: session.proxyCommand || null,
    ...buildSshProxyPayload(session),
    ssh_algorithms: session.sshAlgorithms || null,
  };
}

/**
 * Computes line-level diff rows for Side-by-Side and Unified inspection.
 */
function computeLineDiff(original: string, proposed: string): {
  rows: DiffRow[];
  addedCount: number;
  removedCount: number;
} {
  const oldLines = original ? original.replace(/\r\n/g, '\n').split('\n') : [];
  const newLines = proposed ? proposed.replace(/\r\n/g, '\n').split('\n') : [];

  // Fast fallback for very large files (> 900 lines) to keep UI instant
  if (oldLines.length * newLines.length > 810_000) {
    const maxLen = Math.max(oldLines.length, newLines.length);
    const rows: DiffRow[] = [];
    let addedCount = 0;
    let removedCount = 0;
    for (let i = 0; i < maxLen; i++) {
      const o = i < oldLines.length ? oldLines[i] : undefined;
      const n = i < newLines.length ? newLines[i] : undefined;
      if (o === n) {
        rows.push({ type: 'same', oldLineNo: i + 1, newLineNo: i + 1, oldText: o, newText: n });
      } else if (o === undefined) {
        addedCount++;
        rows.push({ type: 'added', newLineNo: i + 1, newText: n });
      } else if (n === undefined) {
        removedCount++;
        rows.push({ type: 'removed', oldLineNo: i + 1, oldText: o });
      } else {
        addedCount++;
        removedCount++;
        rows.push({
          type: 'modified',
          oldLineNo: i + 1,
          newLineNo: i + 1,
          oldText: o,
          newText: n,
        });
      }
    }
    return { rows, addedCount, removedCount };
  }

  const m = oldLines.length;
  const n = newLines.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const rawOps: Array<{ op: 'same' | 'del' | 'add'; oIdx?: number; nIdx?: number }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      rawOps.push({ op: 'same', oIdx: i, nIdx: j });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rawOps.push({ op: 'del', oIdx: i });
      i++;
    } else {
      rawOps.push({ op: 'add', nIdx: j });
      j++;
    }
  }
  while (i < m) {
    rawOps.push({ op: 'del', oIdx: i++ });
  }
  while (j < n) {
    rawOps.push({ op: 'add', nIdx: j++ });
  }

  // Pair adjacent deletions + additions into Side-by-Side 'modified' rows
  const rows: DiffRow[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let k = 0;
  while (k < rawOps.length) {
    const cur = rawOps[k];
    if (cur.op === 'same') {
      rows.push({
        type: 'same',
        oldLineNo: cur.oIdx! + 1,
        newLineNo: cur.nIdx! + 1,
        oldText: oldLines[cur.oIdx!],
        newText: newLines[cur.nIdx!],
      });
      k++;
    } else if (cur.op === 'del' && k + 1 < rawOps.length && rawOps[k + 1].op === 'add') {
      const next = rawOps[k + 1];
      removedCount++;
      addedCount++;
      rows.push({
        type: 'modified',
        oldLineNo: cur.oIdx! + 1,
        newLineNo: next.nIdx! + 1,
        oldText: oldLines[cur.oIdx!],
        newText: newLines[next.nIdx!],
      });
      k += 2;
    } else if (cur.op === 'del') {
      removedCount++;
      rows.push({
        type: 'removed',
        oldLineNo: cur.oIdx! + 1,
        oldText: oldLines[cur.oIdx!],
      });
      k++;
    } else {
      addedCount++;
      rows.push({
        type: 'added',
        newLineNo: cur.nIdx! + 1,
        newText: newLines[cur.nIdx!],
      });
      k++;
    }
  }

  return { rows, addedCount, removedCount };
}

export const FileDiffApprovalModal: React.FC<FileDiffApprovalModalProps> = ({
  isOpen,
  onClose,
  session,
  initialPath = '',
  initialProposedContent,
  description,
}) => {
  const { t } = useI18n();
  const [targetPath, setTargetPath] = useState(initialPath);
  const [originalContent, setOriginalContent] = useState('');
  const [proposedContent, setProposedContent] = useState(initialProposedContent);
  const [fileExists, setFileExists] = useState(false);
  const [viewMode, setViewMode] = useState<'split' | 'unified'>('split');
  const [autoBackup, setAutoBackup] = useState(true);
  const [loadingOrig, setLoadingOrig] = useState(false);
  const [applying, setApplying] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const isRemoteSsh = session?.type === 'ssh';
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const loadOriginalFile = useCallback(async (pathToRead: string) => {
    const clean = pathToRead.trim();
    if (!clean) return;
    setLoadingOrig(true);
    setStatusMsg(null);
    try {
      const res = await invoke<DiffReadResult>('read_file_for_diff', {
        session: buildRemoteSessionPayload(sessionRef.current),
        path: clean,
      });
      setFileExists(res.exists);
      setOriginalContent(res.content || '');
    } catch (err: unknown) {
      setFileExists(false);
      setOriginalContent('');
      setStatusMsg({ ok: false, text: String(err) });
    } finally {
      setLoadingOrig(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setTargetPath(initialPath);
      setProposedContent(initialProposedContent);
      setStatusMsg(null);
      if (initialPath.trim()) {
        loadOriginalFile(initialPath);
      } else {
        setOriginalContent('');
        setFileExists(false);
      }
    }
  }, [isOpen, initialPath, initialProposedContent, loadOriginalFile]);

  const diffStats = useMemo(
    () => computeLineDiff(originalContent, proposedContent),
    [originalContent, proposedContent]
  );

  if (!isOpen) return null;

  const handleApply = async () => {
    const clean = targetPath.trim();
    if (!clean) return;
    setApplying(true);
    setStatusMsg(null);
    try {
      const res = await invoke<DiffApplyResult>('apply_file_with_backup', {
        session: buildRemoteSessionPayload(session),
        path: clean,
        content: proposedContent,
        createBackup: autoBackup,
      });
      setOriginalContent(proposedContent);
      setFileExists(true);
      setStatusMsg({
        ok: true,
        text: res.backup_path
          ? t('diff_apply_success', { backup: res.backup_path })
          : t('diff_apply_success_nobak', { path: res.saved_path }),
      });
    } catch (err: unknown) {
      setStatusMsg({ ok: false, text: String(err) });
    } finally {
      setApplying(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-6xl h-[86vh] flex flex-col rounded-2xl border border-slate-800/90 bg-[#0c1220] text-slate-200 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800/80 bg-slate-950/60">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400">
              <FileDiff className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5 flex-wrap">
                <h2 className="text-base font-semibold text-white truncate">
                  {t('diff_modal_title')}
                </h2>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-800/90 border border-slate-700/80 text-slate-300">
                  {isRemoteSsh ? (
                    <>
                      <Server className="w-3 h-3 text-sky-400" />
                      {t('diff_host_ssh')} ({session?.host})
                    </>
                  ) : (
                    <>
                      <Monitor className="w-3 h-3 text-emerald-400" />
                      {t('diff_host_local')}
                    </>
                  )}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                    fileExists
                      ? 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                      : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  }`}
                >
                  {fileExists ? t('diff_existing_file_badge') : t('diff_new_file_badge')}
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5 truncate">
                {description || t('diff_modal_subtitle')}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/80 transition-colors"
            title={t('close')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Target Path & View Toolbar */}
        <div className="flex flex-wrap items-center gap-3 px-6 py-3 border-b border-slate-800/80 bg-slate-900/40">
          <label className="text-xs font-medium text-slate-400 shrink-0">
            {t('diff_target_path_label')}:
          </label>
          <input
            type="text"
            value={targetPath}
            onChange={(e) => setTargetPath(e.target.value)}
            placeholder={t('diff_target_path_placeholder')}
            className="flex-1 min-w-[260px] px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500/60"
          />
          <button
            onClick={() => loadOriginalFile(targetPath)}
            disabled={loadingOrig || !targetPath.trim()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs text-slate-200 border border-slate-700/80 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingOrig ? 'animate-spin' : ''}`} />
            {t('diff_reload_orig_btn')}
          </button>

          <div className="flex items-center gap-2 text-xs font-mono px-2.5 py-1 rounded-lg bg-slate-950/80 border border-slate-800/80">
            <span className="text-emerald-400">+{diffStats.addedCount}</span>
            <span className="text-slate-600">/</span>
            <span className="text-rose-400">-{diffStats.removedCount}</span>
          </div>

          <div className="flex items-center rounded-lg bg-slate-950 p-0.5 border border-slate-800">
            <button
              onClick={() => setViewMode('split')}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs transition-colors ${
                viewMode === 'split'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Columns className="w-3.5 h-3.5" />
              {t('diff_view_split')}
            </button>
            <button
              onClick={() => setViewMode('unified')}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs transition-colors ${
                viewMode === 'unified'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <AlignJustify className="w-3.5 h-3.5" />
              {t('diff_view_unified')}
            </button>
          </div>
        </div>

        {/* Main Diff & Editable Proposed Content Body */}
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          {viewMode === 'split' ? (
            <div className="flex-1 min-h-0 grid grid-cols-2 divide-x divide-slate-800/80 overflow-hidden">
              {/* Left: Live Diff Comparison */}
              <div className="flex flex-col min-h-0 overflow-hidden">
                <div className="px-4 py-2 text-xs font-medium text-slate-400 bg-slate-950/70 border-b border-slate-800/80 flex items-center justify-between">
                  <span>{t('diff_original_header')}</span>
                  <span className="font-mono text-[11px] text-slate-500">
                    {originalContent ? `${originalContent.split('\n').length}L` : '0L'}
                  </span>
                </div>
                <div className="flex-1 overflow-auto font-mono text-xs leading-5 bg-[#080d18]">
                  {diffStats.rows.map((r, idx) => {
                    if (r.type === 'added') {
                      return (
                        <div
                          key={idx}
                          className="flex px-2 py-0.5 bg-slate-900/25 text-slate-600 select-none"
                        >
                          <span className="w-10 shrink-0 text-right pr-2 text-slate-700">·</span>
                          <span className="whitespace-pre-wrap break-all opacity-40"> </span>
                        </div>
                      );
                    }
                    const bg =
                      r.type === 'removed' || r.type === 'modified'
                        ? 'bg-rose-500/12 text-rose-200'
                        : 'text-slate-300';
                    return (
                      <div key={idx} className={`flex px-2 py-0.5 ${bg}`}>
                        <span className="w-10 shrink-0 text-right pr-2 text-slate-600 select-none">
                          {r.oldLineNo ?? ''}
                        </span>
                        <span className="w-4 shrink-0 text-rose-400 select-none">
                          {r.type === 'removed' || r.type === 'modified' ? '-' : ' '}
                        </span>
                        <span className="whitespace-pre-wrap break-all">{r.oldText ?? ''}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Right: Editable Proposed Content with Line Highlights */}
              <div className="flex flex-col min-h-0 overflow-hidden">
                <div className="px-4 py-2 text-xs font-medium text-indigo-300 bg-slate-950/70 border-b border-slate-800/80 flex items-center justify-between">
                  <span>{t('diff_proposed_header')}</span>
                  <span className="font-mono text-[11px] text-slate-400">
                    {proposedContent ? `${proposedContent.split('\n').length}L` : '0L'}
                  </span>
                </div>
                <textarea
                  value={proposedContent}
                  onChange={(e) => setProposedContent(e.target.value)}
                  spellCheck={false}
                  className="flex-1 w-full p-3 bg-[#09101e] text-slate-100 font-mono text-xs leading-5 resize-none focus:outline-none"
                />
              </div>
            </div>
          ) : (
            <div className="flex-1 overflow-auto font-mono text-xs leading-5 bg-[#080d18] p-2">
              {diffStats.rows.map((r, idx) => {
                if (r.type === 'same') {
                  return (
                    <div key={idx} className="flex px-2 py-0.5 text-slate-400">
                      <span className="w-10 shrink-0 text-right pr-2 text-slate-600 select-none">
                        {r.oldLineNo}
                      </span>
                      <span className="w-10 shrink-0 text-right pr-2 text-slate-600 select-none">
                        {r.newLineNo}
                      </span>
                      <span className="w-4 shrink-0 select-none"> </span>
                      <span className="whitespace-pre-wrap break-all">{r.oldText}</span>
                    </div>
                  );
                }
                return (
                  <React.Fragment key={idx}>
                    {(r.type === 'removed' || r.type === 'modified') && (
                      <div className="flex px-2 py-0.5 bg-rose-500/15 text-rose-200">
                        <span className="w-10 shrink-0 text-right pr-2 text-rose-400/70 select-none">
                          {r.oldLineNo}
                        </span>
                        <span className="w-10 shrink-0 text-right pr-2 text-slate-700 select-none" />
                        <span className="w-4 shrink-0 text-rose-400 select-none">-</span>
                        <span className="whitespace-pre-wrap break-all">{r.oldText}</span>
                      </div>
                    )}
                    {(r.type === 'added' || r.type === 'modified') && (
                      <div className="flex px-2 py-0.5 bg-emerald-500/15 text-emerald-200">
                        <span className="w-10 shrink-0 text-right pr-2 text-slate-700 select-none" />
                        <span className="w-10 shrink-0 text-right pr-2 text-emerald-400/70 select-none">
                          {r.newLineNo}
                        </span>
                        <span className="w-4 shrink-0 text-emerald-400 select-none">+</span>
                        <span className="whitespace-pre-wrap break-all">{r.newText}</span>
                      </div>
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-3.5 border-t border-slate-800/80 bg-slate-950/80">
          <div className="flex items-center gap-4 min-w-0">
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoBackup}
                onChange={(e) => setAutoBackup(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 text-indigo-500 focus:ring-indigo-500/40"
              />
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <span>{t('diff_auto_backup_label')}</span>
            </label>

            {statusMsg && (
              <div
                className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg border truncate max-w-md ${
                  statusMsg.ok
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                }`}
              >
                {statusMsg.ok ? (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                )}
                <span className="truncate">{statusMsg.text}</span>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            <button
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-medium text-slate-300 bg-slate-800/90 hover:bg-slate-700 border border-slate-700/80 transition-colors"
            >
              {t('cancel')}
            </button>
            <button
              onClick={handleApply}
              disabled={applying || !targetPath.trim()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold text-white bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 disabled:opacity-50 shadow-lg shadow-indigo-500/20 transition-all"
            >
              {applying ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {t('diff_applying')}
                </>
              ) : (
                <>
                  <ShieldCheck className="w-4 h-4" />
                  {t('diff_apply_confirm_btn')}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
