import { invoke } from '@tauri-apps/api/core';
import type { Session, StreamBlock, TabCompletionResult } from '../types';
import { cleanPagerLine, isPagerMarker } from '../utils/terminalColorizer';
import { formatTerminalColumns } from '../utils/streamExecutionHelpers';
import { buildSshProxyPayload } from '../utils/sshProxy';
import {
  buildReplCatalogProbeQuery,
  extractReplCompletionToken,
  isSqlReplDialect,
  parseReplCatalogNameList,
  replCompletionCandidates,
  type ReplSchemaCatalog,
} from '../utils/replSession';
import type { ReplSessionState } from './useUnifiedPtyEvents';

export interface UseStreamCompletionOptions {
  session: Session;
  isSwitch: boolean;
  input: string;
  currentCwd: string;
  runtimeUser: string;
  runtimePassword: string;
  loginPromptStage: 'idle' | 'need_user' | 'need_password' | 'need_totp' | 'need_setup_input' | 'authenticating';
  activeTabCandidates: string[];
  inputRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  candidatesListRef: React.RefObject<HTMLDivElement | null>;
  isTabFetchingRef: React.MutableRefObject<boolean>;
  pendingDoubleTabRef: React.MutableRefObject<boolean>;
  lastTabTimeRef: React.MutableRefObject<number>;
  lastTabCandidatesRef: React.MutableRefObject<string[]>;
  tabCycleIndexRef: React.MutableRefObject<number>;
  tabReplaceRangeRef: React.MutableRefObject<{ start: number; end: number }>;
  isProbingHelpRef: React.MutableRefObject<boolean>;
  runningExecutionIdRef: React.MutableRefObject<string | null>;
  isCancellingRef: React.MutableRefObject<boolean>;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  setActiveTabCandidates: React.Dispatch<React.SetStateAction<string[]>>;
  setSelectedCandidateIndex: React.Dispatch<React.SetStateAction<number>>;
  setGhostListDismissed: React.Dispatch<React.SetStateAction<boolean>>;
  setGhostListManualOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setGhostListIdx: React.Dispatch<React.SetStateAction<number>>;
  setIsExecuting: React.Dispatch<React.SetStateAction<boolean>>;
  setHasPagerTriggered: React.Dispatch<React.SetStateAction<boolean>>;
  setIsInputFocused: React.Dispatch<React.SetStateAction<boolean>>;
  getFormattedPrompt: (cwdOverride?: string, hostOverride?: string) => string;
  scrollToBottom: (force?: boolean) => void;
  /** Optional Smart REPL refs for live `database.table` and schema-aware Tab completion. */
  replSessionRef?: React.MutableRefObject<ReplSessionState | null>;
  replHistoryRef?: React.MutableRefObject<string[]>;
  replCatalogRef?: React.MutableRefObject<ReplSchemaCatalog>;
  probeReplSqlSilentRef?: React.MutableRefObject<
    (statement: string) => Promise<{ ok: boolean; stdout: string; error?: string }>
  >;
}

/**
 * Computes the next input value and caret position after replacing `[replaceStart, replaceEnd]`
 * with `candidate`. On network switch CLIs (Cisco/Huawei/H3C/Ruijie), unique Tab completions and
 * committed popover picks automatically append a trailing space so the user can immediately type
 * the next sub-command, matching native switch console behavior (skipping when the candidate ends
 * with `/`, `:`, or whitespace, or when whitespace already follows the replacement range).
 */
export function buildCompletedInput(
  input: string,
  replaceStart: number,
  replaceEnd: number,
  candidate: string,
  appendTrailingSpace: boolean
): { nextInput: string; cursorPos: number; insertedLength: number } {
  const before = input.slice(0, replaceStart);
  const after = input.slice(replaceEnd);
  const needsSpace =
    appendTrailingSpace &&
    candidate.length > 0 &&
    !candidate.endsWith(' ') &&
    !candidate.endsWith('/') &&
    !candidate.endsWith(':') &&
    !/^\s/.test(after);
  const inserted = needsSpace ? `${candidate} ` : candidate;
  return {
    nextInput: before + inserted + after,
    cursorPos: replaceStart + inserted.length,
    insertedLength: inserted.length,
  };
}

/**
 * Encapsulates native Tab completion (single-Tab common prefix / popover, double-Tab
 * multi-column listing, 2D arrow candidate navigation) and network switch `?` help probing.
 */
export function useStreamCompletion(opts: UseStreamCompletionOptions) {
  const {
    session,
    isSwitch,
    input,
    currentCwd,
    runtimeUser,
    runtimePassword,
    loginPromptStage,
    activeTabCandidates,
    inputRef,
    candidatesListRef,
    isTabFetchingRef,
    pendingDoubleTabRef,
    lastTabTimeRef,
    lastTabCandidatesRef,
    tabCycleIndexRef,
    tabReplaceRangeRef,
    isProbingHelpRef,
    runningExecutionIdRef,
    isCancellingRef,
    setInput,
    setBlocks,
    setActiveTabCandidates,
    setSelectedCandidateIndex,
    setGhostListDismissed,
    setGhostListManualOpen,
    setGhostListIdx,
    setIsExecuting,
    setHasPagerTriggered,
    setIsInputFocused,
    getFormattedPrompt,
    scrollToBottom,
    replSessionRef,
    replHistoryRef,
    replCatalogRef,
    probeReplSqlSilentRef,
  } = opts;

  // Trigger Tab completion (single Tab opens popover/fills prefix, double Tab prints multi-column list)
  const handleTabPress = async (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    e.preventDefault();
    if (loginPromptStage !== 'idle') return;
    if (isTabFetchingRef.current) {
      pendingDoubleTabRef.current = true;
      return;
    }
    const now = Date.now();
    const isDoubleTab = now - lastTabTimeRef.current < 850;
    const cursorPos = inputRef.current?.selectionStart ?? input.length;
    const isWindows =
      typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent);
    const isPowerShell = isWindows && session.type === 'local';

    // 1. If candidate list is currently shown:
    if (activeTabCandidates.length > 1 || lastTabCandidatesRef.current.length > 1) {
      const cands =
        activeTabCandidates.length > 0 ? activeTabCandidates : lastTabCandidatesRef.current;

      // 1.1 Double-Tab within 850ms: print aligned multi-column candidate list into terminal
      if (isDoubleTab && !pendingDoubleTabRef.current) {
        pendingDoubleTabRef.current = true;
        lastTabTimeRef.current = now;
        const listOutput = formatTerminalColumns(cands);
        setBlocks((prev) => [
          ...prev,
          {
            id: `comp-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: listOutput,
              status: 'success',
            },
          },
        ]);
        scrollToBottom(true);
        return;
      }

      // 1.2 Consecutive Tab: cycle candidates into input box
      const nextIdx =
        tabCycleIndexRef.current < 0
          ? e.shiftKey
            ? cands.length - 1
            : 0
          : (tabCycleIndexRef.current + (e.shiftKey ? -1 : 1) + cands.length) % cands.length;
      tabCycleIndexRef.current = nextIdx;
      setSelectedCandidateIndex(nextIdx);
      const cand = cands[nextIdx];
      const range = tabReplaceRangeRef.current;
      const nextInput = input.slice(0, range.start) + cand + input.slice(range.end);
      setInput(nextInput);
      tabReplaceRangeRef.current = { start: range.start, end: range.start + cand.length };
      lastTabTimeRef.current = now;
      setTimeout(() => {
        const pos = range.start + cand.length;
        inputRef.current?.setSelectionRange(pos, pos);
      }, 0);
      return;
    }

    // 2. Initial Tab press: request native completion (commands, arguments, paths)
    isTabFetchingRef.current = true;
    pendingDoubleTabRef.current = false;
    try {
      const effectiveUser = runtimeUser || session.user;
      const effectivePass =
        (session.password || '').trim() ||
        (session.connectionStatus === 'connected' ? runtimePassword : '');
      const isRemote =
        session.type === 'ssh' || session.type === 'telnet' || session.type === 'serial';
      const remoteSession = isRemote
        ? {
            id: session.id,
            name: session.name,
            session_type: session.type,
            host: session.host || null,
            port: session.port || null,
            user: effectiveUser || null,
            password: effectivePass || null,
            key_path: session.keyPath || null,
            jump_host: session.jumpHost || null,
            proxy_command: session.proxyCommand || null,
            ...buildSshProxyPayload(session),
            serial_port: session.serialPort || null,
            baud_rate: session.baudRate || null,
            data_bits: session.dataBits || null,
            stop_bits: session.stopBits || null,
            parity: session.parity || null,
            ssh_algorithms: session.sshAlgorithms || 'legacy',
            encoding: session.encoding || null,
            x11_forwarding: Boolean(session.x11Forwarding),
            x11_display: session.x11Display || null,
          }
        : null;

      const res: TabCompletionResult = await invoke('get_tab_completions', {
        input,
        cursorPos,
        cwd: currentCwd && currentCwd !== '~' ? currentCwd : null,
        session: remoteSession,
      });

      const finishedAt = Date.now();

      if (!res.candidates || res.candidates.length === 0) {
        lastTabCandidatesRef.current = [];
        lastTabTimeRef.current = 0;
        setActiveTabCandidates([]);
        setSelectedCandidateIndex(-1);
        return;
      }

      tabReplaceRangeRef.current = { start: res.replace_start, end: res.replace_end };

      // 2.1 Single unique match: complete immediately (append trailing space on switch CLIs)
      if (res.candidates.length === 1) {
        const cand = res.candidates[0];
        const completed = buildCompletedInput(
          input,
          res.replace_start,
          res.replace_end,
          cand,
          isSwitch
        );
        setInput(completed.nextInput);
        setTimeout(() => {
          inputRef.current?.setSelectionRange(completed.cursorPos, completed.cursorPos);
        }, 0);
        lastTabCandidatesRef.current = [];
        lastTabTimeRef.current = 0;
        setActiveTabCandidates([]);
        setSelectedCandidateIndex(-1);
        return;
      }

      // 2.2 Multiple matches: compute longest common prefix
      let commonPrefix = res.candidates[0];
      for (let i = 1; i < res.candidates.length; i++) {
        while (!res.candidates[i].toLowerCase().startsWith(commonPrefix.toLowerCase())) {
          commonPrefix = commonPrefix.slice(0, -1);
          if (!commonPrefix) break;
        }
      }

      if (commonPrefix && commonPrefix.length > res.token.length && !pendingDoubleTabRef.current) {
        const nextInput =
          input.slice(0, res.replace_start) + commonPrefix + input.slice(res.replace_end);
        setInput(nextInput);
        const newPos = res.replace_start + commonPrefix.length;
        tabReplaceRangeRef.current = { start: res.replace_start, end: newPos };
        lastTabCandidatesRef.current = [];
        lastTabTimeRef.current = 0;
        tabCycleIndexRef.current = -1;
        setActiveTabCandidates([]);
        setSelectedCandidateIndex(-1);
        setTimeout(() => {
          inputRef.current?.setSelectionRange(newPos, newPos);
        }, 0);
        return;
      }

      lastTabCandidatesRef.current = res.candidates;
      setActiveTabCandidates(res.candidates);
      lastTabTimeRef.current = finishedAt;

      // 2.3 Print candidates if user double-pressed Tab during async resolution
      if (pendingDoubleTabRef.current) {
        if (commonPrefix && commonPrefix.length > res.token.length) {
          const nextInput =
            input.slice(0, res.replace_start) + commonPrefix + input.slice(res.replace_end);
          setInput(nextInput);
          const newPos = res.replace_start + commonPrefix.length;
          tabReplaceRangeRef.current = { start: res.replace_start, end: newPos };
          setTimeout(() => {
            inputRef.current?.setSelectionRange(newPos, newPos);
          }, 0);
        }
        const listOutput = formatTerminalColumns(res.candidates);
        setBlocks((prev) => [
          ...prev,
          {
            id: `comp-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: '',
              output: listOutput,
              status: 'success',
            },
          },
        ]);
        scrollToBottom(true);
      }

      if (isPowerShell && !res.token.startsWith('-')) {
        const cand = res.candidates[0];
        const nextInput = input.slice(0, res.replace_start) + cand + input.slice(res.replace_end);
        setInput(nextInput);
        tabReplaceRangeRef.current = {
          start: res.replace_start,
          end: res.replace_start + cand.length,
        };
        tabCycleIndexRef.current = 0;
        setSelectedCandidateIndex(0);
        setTimeout(() => {
          const pos = res.replace_start + cand.length;
          inputRef.current?.setSelectionRange(pos, pos);
        }, 0);
      } else {
        tabCycleIndexRef.current = -1;
        setSelectedCandidateIndex(-1);
      }
      scrollToBottom(true);
    } catch (err) {
      console.error('Tab completion error:', err);
    } finally {
      isTabFetchingRef.current = false;
    }
  };

  // Commit an explicitly clicked Tab completion candidate and dismiss the popover
  const commitTabCandidate = (cand: string) => {
    const range = tabReplaceRangeRef.current;
    const completed = buildCompletedInput(input, range.start, range.end, cand, isSwitch);
    setInput(completed.nextInput);
    tabReplaceRangeRef.current = {
      start: range.start,
      end: range.start + completed.insertedLength,
    };
    setActiveTabCandidates([]);
    lastTabCandidatesRef.current = [];
    setSelectedCandidateIndex(-1);
    setTimeout(() => {
      inputRef.current?.setSelectionRange(completed.cursorPos, completed.cursorPos);
      inputRef.current?.focus({ preventScroll: true });
      setIsInputFocused(true);
    }, 0);
  };

  // Insert selected candidate into command input box
  const applyCandidateSelection = (targetIdx: number) => {
    if (activeTabCandidates.length === 0) return;
    const clampedIdx = (targetIdx + activeTabCandidates.length) % activeTabCandidates.length;
    setSelectedCandidateIndex(clampedIdx);
    tabCycleIndexRef.current = clampedIdx;
    const cand = activeTabCandidates[clampedIdx];
    const range = tabReplaceRangeRef.current;
    const nextInput = input.slice(0, range.start) + cand + input.slice(range.end);
    setInput(nextInput);
    tabReplaceRangeRef.current = { start: range.start, end: range.start + cand.length };
    setTimeout(() => {
      const pos = range.start + cand.length;
      inputRef.current?.setSelectionRange(pos, pos);
    }, 0);
  };

  // Calculate up/down navigation across visual rows using offsetTop/offsetLeft
  const findVerticalCandidateIndex = (currentIdx: number, direction: 1 | -1): number => {
    const container = candidatesListRef.current;
    const total = activeTabCandidates.length;
    if (total === 0) return -1;
    if (currentIdx < 0) {
      return direction === 1 ? 0 : total - 1;
    }
    if (!container) {
      return (currentIdx + direction + total) % total;
    }

    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[data-cand-idx]')
    );
    const currBtn = buttons[currentIdx];
    if (!currBtn) {
      return (currentIdx + direction + total) % total;
    }

    const currTop = currBtn.offsetTop;
    const currCenterX = currBtn.offsetLeft + currBtn.offsetWidth / 2;
    const rowTolerance = 6;

    const rows: { top: number; items: { idx: number; centerX: number }[] }[] = [];
    buttons.forEach((btn, idx) => {
      const top = btn.offsetTop;
      const centerX = btn.offsetLeft + btn.offsetWidth / 2;
      let row = rows.find((r) => Math.abs(r.top - top) <= rowTolerance);
      if (!row) {
        row = { top, items: [] };
        rows.push(row);
      }
      row.items.push({ idx, centerX });
    });

    rows.sort((a, b) => a.top - b.top);
    const currRowIdx = rows.findIndex((r) => Math.abs(r.top - currTop) <= rowTolerance);
    if (currRowIdx === -1 || rows.length <= 1) {
      return (currentIdx + direction + total) % total;
    }

    const targetRowIdx = (currRowIdx + direction + rows.length) % rows.length;
    const targetRow = rows[targetRowIdx];

    let bestIdx = targetRow.items[0].idx;
    let minDiffX = Math.abs(targetRow.items[0].centerX - currCenterX);
    for (let i = 1; i < targetRow.items.length; i++) {
      const diff = Math.abs(targetRow.items[i].centerX - currCenterX);
      if (diff < minDiffX) {
        minDiffX = diff;
        bestIdx = targetRow.items[i].idx;
      }
    }
    return bestIdx;
  };

  // Probes network switch help text on '?' key press with real-time chunk streaming and `--More--` pagination
  const handleSwitchHelpPress = async () => {
    if (isProbingHelpRef.current) return;
    isProbingHelpRef.current = true;
    setGhostListDismissed(true);
    setGhostListManualOpen(false);
    setGhostListIdx(-1);
    const currentInput = input;
    const helpCmd = `${currentInput}?`;
    const promptSnapshot = getFormattedPrompt();
    const helpBlockId = `switch-help-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    runningExecutionIdRef.current = helpBlockId;
    isCancellingRef.current = false;
    setIsExecuting(true);

    setBlocks((prev) => [
      ...prev,
      {
        id: `switch-help-prompt-${Date.now()}`,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: helpCmd,
          promptPrefix: promptSnapshot,
          isAiIntent: false,
        },
      },
      {
        id: helpBlockId,
        type: 'command_output',
        timestamp: Date.now(),
        data: {
          command: helpCmd,
          promptPrefix: promptSnapshot,
          output: '',
          status: 'running',
        },
      },
    ]);
    scrollToBottom(true);

    try {
      const helpOutput: string = await invoke('probe_switch_help', {
        sessionId: session.id,
        currentInput: helpCmd,
        executionId: helpBlockId,
      });

      const cleanedFinal = (helpOutput || '')
        .split('\n')
        .map((l) => cleanPagerLine(l))
        .filter((l) => {
          const trimmed = l.trim();
          return trimmed !== '^C' && !trimmed.startsWith('^C') && !isPagerMarker(trimmed);
        })
        .join('\n')
        .trimEnd();

      if (cleanedFinal.trim()) {
        setBlocks((prev) =>
          prev.map((b) =>
            b.id === helpBlockId
              ? {
                  ...b,
                  data: {
                    ...b.data,
                    output: cleanedFinal,
                    status: 'info',
                  },
                }
              : b
          )
        );
      } else {
        setBlocks((prev) =>
          prev.filter((b) => b.id !== helpBlockId || Boolean(b.data.output?.trim()))
        );
      }
      scrollToBottom(true);
    } catch (err) {
      console.error('Probe switch help error:', err);
      setBlocks((prev) => prev.filter((b) => b.id !== helpBlockId));
    } finally {
      isProbingHelpRef.current = false;
      runningExecutionIdRef.current = null;
      isCancellingRef.current = false;
      setHasPagerTriggered(false);
      setIsExecuting(false);
      setGhostListDismissed(true);
      setGhostListManualOpen(false);
      setGhostListIdx(-1);
      setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
        setIsInputFocused(true);
        const pos = currentInput.length;
        inputRef.current?.setSelectionRange(pos, pos);
      }, 20);
    }
  };

  /**
   * Smart REPL Tab completion supporting SQL keywords, history identifiers, live database names,
   * current tables, and qualified `database.table` / `database.` completion via silent read-only probes.
   */
  const handleReplTabPress = async (
    e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>
  ) => {
    e.preventDefault();
    const replNow = replSessionRef?.current;
    if (!replNow || isTabFetchingRef.current) return;

    const target = e.currentTarget;
    const caretPos = target.selectionStart ?? input.length;
    const beforeCursor = input.slice(0, caretPos);
    const afterCursor = input.slice(target.selectionEnd ?? caretPos);

    // Cycle already-open candidate popover if user presses Tab again
    if (
      activeTabCandidates.length > 1 &&
      lastTabCandidatesRef.current.length > 1
    ) {
      const nextIdx =
        tabCycleIndexRef.current < 0
          ? 0
          : (tabCycleIndexRef.current + 1) % activeTabCandidates.length;
      applyCandidateSelection(nextIdx);
      return;
    }

    const tokInfo = extractReplCompletionToken(beforeCursor);
    const catalog = replCatalogRef?.current;
    const dialect = replNow.dialect;

    // On-demand silent read-only catalog probe for `database.table`, `USE <db>`, or `FROM <table>`
    if (
      isSqlReplDialect(dialect) &&
      catalog &&
      probeReplSqlSilentRef?.current &&
      !replNow.runningExecId
    ) {
      isTabFetchingRef.current = true;
      try {
        if (tokInfo.hasDot && tokInfo.qualifier) {
          const dbKey = tokInfo.qualifier.toLowerCase();
          if (!catalog.tablesByDb[dbKey]) {
            const probeSql = buildReplCatalogProbeQuery(dialect, 'db_tables', tokInfo.qualifier);
            if (probeSql) {
              const res = await probeReplSqlSilentRef.current(probeSql);
              if (res.ok && res.stdout) {
                const tables = parseReplCatalogNameList(res.stdout);
                catalog.tablesByDb[dbKey] = tables;
                if (!catalog.databases.some((d) => d.toLowerCase() === dbKey)) {
                  catalog.databases = [...catalog.databases, tokInfo.qualifier];
                }
              }
            }
          }
        } else if (tokInfo.clauseContext === 'database') {
          if (catalog.databases.length === 0) {
            const probeSql = buildReplCatalogProbeQuery(dialect, 'databases');
            if (probeSql) {
              const res = await probeReplSqlSilentRef.current(probeSql);
              if (res.ok && res.stdout) {
                catalog.databases = parseReplCatalogNameList(res.stdout);
              }
            }
          }
        } else if (tokInfo.clauseContext === 'table') {
          if (catalog.currentTables.length === 0) {
            const tblProbe = buildReplCatalogProbeQuery(dialect, 'current_tables');
            if (tblProbe) {
              const res = await probeReplSqlSilentRef.current(tblProbe);
              if (res.ok && res.stdout) {
                catalog.currentTables = parseReplCatalogNameList(res.stdout);
              }
            }
          }
          if (catalog.databases.length === 0) {
            const dbProbe = buildReplCatalogProbeQuery(dialect, 'databases');
            if (dbProbe) {
              const res = await probeReplSqlSilentRef.current(dbProbe);
              if (res.ok && res.stdout) {
                catalog.databases = parseReplCatalogNameList(res.stdout);
              }
            }
          }
        }
      } catch {
        // Non-fatal: fall back cleanly to history & keyword candidates
      } finally {
        isTabFetchingRef.current = false;
      }
    }

    const cands = replCompletionCandidates(
      beforeCursor,
      dialect,
      replHistoryRef?.current || [],
      catalog
    );
    if (cands.length === 0) return;

    setGhostListDismissed(true);
    setGhostListManualOpen(false);
    setGhostListIdx(-1);

    const replaceStart = tokInfo.replaceStart;
    if (cands.length === 1) {
      const fill = cands[0];
      const nextInput = beforeCursor.slice(0, replaceStart) + fill + afterCursor;
      setInput(nextInput);
      setActiveTabCandidates([]);
      lastTabCandidatesRef.current = [];
      setSelectedCandidateIndex(-1);
      tabCycleIndexRef.current = -1;
      const nextPos = replaceStart + fill.length;
      tabReplaceRangeRef.current = { start: replaceStart, end: nextPos };
      setTimeout(() => {
        inputRef.current?.setSelectionRange(nextPos, nextPos);
      }, 0);
      return;
    }

    // Multiple candidates: extend common prefix if possible and show the interactive Tab popover
    let prefix = cands[0];
    for (const c of cands) {
      let i = 0;
      while (
        i < prefix.length &&
        i < c.length &&
        prefix[i].toLowerCase() === c[i].toLowerCase()
      ) {
        i++;
      }
      prefix = prefix.slice(0, i);
    }

    const applied = prefix.length > tokInfo.token.length ? prefix : tokInfo.token;
    const nextInput = beforeCursor.slice(0, replaceStart) + applied + afterCursor;
    const nextPos = replaceStart + applied.length;
    if (applied !== tokInfo.token) {
      setInput(nextInput);
    }
    tabReplaceRangeRef.current = { start: replaceStart, end: nextPos };
    setActiveTabCandidates(cands);
    lastTabCandidatesRef.current = cands;
    tabCycleIndexRef.current = -1;
    setSelectedCandidateIndex(-1);
    setTimeout(() => {
      inputRef.current?.setSelectionRange(nextPos, nextPos);
    }, 0);
    scrollToBottom(true);
  };

  return {
    handleTabPress,
    handleReplTabPress,
    applyCandidateSelection,
    commitTabCandidate,
    findVerticalCandidateIndex,
    handleSwitchHelpPress,
  };
}
