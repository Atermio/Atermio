import React from 'react';
import { Bot, History } from 'lucide-react';
import type { AiConfig, ApprovalMode, Session, StreamBlock } from '../types';
import type { CommandFixSuggestion } from '../utils/commandCorrector';
import { BLOCK_WINDOW_STEP } from '../utils/blockWindow';
import { useVirtualBlockWindow } from '../hooks/useVirtualBlockWindow';
import { highlightReplStatement, highlightShellCommand } from '../utils/codeHighlighter';
import {
  buildTerminalSearchRegex,
  highlightReactNodeWithSearch,
} from '../utils/terminalSearch';
import type { StreamSearchHighlight } from '../hooks/useStreamBlockSearch';
import { stripTrailingDuplicatePromptLine } from '../utils/streamHelpers';
import { isCommandNotFoundOutput } from '../utils/streamExecutionHelpers';
import { useI18n } from '../utils/i18n';
import { useTheme, type ThemeId } from '../utils/theme';
import { isLightBackgroundHex } from '../utils/terminalColorSchemes';
import { usePromptStyle } from '../utils/promptStyle';
import { TerminalPromptBadge } from './TerminalPromptBadge';
import { AiApprovalBlock } from './AiApprovalBlock';
import { AiReviewBlock } from './AiReviewBlock';
import { RunningCommandBadge } from './RunningCommandBadge';
import {
  StreamCommandPostFixCards,
  StreamCommandPrefixBadges,
  StreamSessionBannerCard,
} from './StreamCommandMetaCards';
import { TerminalFlowBlock } from './TerminalFlowBlock';
import type {
  SqlBatchExecutionOptions,
  SqlBatchExecutionResult,
  SqlSilentProbeResult,
} from './StructuredOutputCard';

export interface StreamVisibleBlockListProps {
  blocks: StreamBlock[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  visibleBlockWindow: { startIdx: number; hiddenCount: number };
  lastBlockIndices: {
    lastReviewIndex: number;
    lastApprovalIndex: number;
    lastPromptIndex: number;
  };
  session: Session;
  aiConfig: AiConfig;
  isLightTheme: boolean;
  showAiProcess: boolean;
  approvalMode: ApprovalMode;
  unifiedAltScreenActive: boolean;
  isAgentActive: boolean;
  isReplIdle: boolean;
  activeReplDialect?: string;
  isExecuting: boolean;
  isSwitch: boolean;
  isRemoteSwitch: boolean;
  showPendingBar: boolean;
  isPagerActive: boolean;
  hasPagerTriggered: boolean;
  isPagerPaused: boolean;
  isInteractivePromptWaiting: boolean;
  isSubshellPasswordPrompt: boolean;
  subshellConfirmPrompt: string | null;
  isUnifiedSecretInput: boolean;
  unifiedPasswordHint: boolean;
  unifiedWaitingForInput: boolean;
  activeInlinePromptForDedup: string;
  loginPromptStage: 'idle' | 'need_user' | 'need_password' | 'need_totp' | 'need_setup_input' | 'authenticating';
  collapsedOutputBlocks: Record<string, boolean>;
  getFormattedPrompt: () => string;
  formatFixReason: (fix: CommandFixSuggestion) => string;
  expandVisibleBlocks: (amount: number | 'all') => void;
  toggleBlockCollapse: (blockId: string) => void;
  handleApproveBlock: (blockId: string, command: string, goal: string) => void;
  handleCancelBlock: (blockId: string) => void;
  runAiCommand: (command: string, goal: string) => void;
  handleCancelExecutionStable: (blockId: string) => void;
  handleAnalyzeBlockById: (blockId: string) => void;
  handleRunCardCommand: (cmd: string) => void;
  handleFillCardCommand: (cmd: string) => void;
  handleExecuteReplSql?: (
    statements: string[],
    options?: SqlBatchExecutionOptions
  ) => Promise<SqlBatchExecutionResult>;
  handleProbeReplSqlSilent?: (statement: string) => Promise<SqlSilentProbeResult>;
  handleRefreshReplBlockInPlace?: (
    blockId: string,
    query: string
  ) => Promise<{ ok: boolean; error?: string }>;
  handleSubmit: (overrideText?: string, forceAi?: boolean) => Promise<void>;
  executeCommand: (cmd: string, goal: string, triggerReview: boolean) => void;
  setBlocks: React.Dispatch<React.SetStateAction<StreamBlock[]>>;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setAgentStep: React.Dispatch<React.SetStateAction<number>>;
  onFocusInputWithCursor: (text?: string) => void;
  onOpenSettings?: () => void;
  searchHighlight?: StreamSearchHighlight | null;
}

/**
 * Renders the windowed list of stream blocks (`user_prompt`, `ai_approval`,
 * `command_output`, `ai_review`) plus the collapsed-history expand banner.
 */
export const StreamVisibleBlockList: React.FC<StreamVisibleBlockListProps> = ({
  blocks,
  scrollContainerRef,
  visibleBlockWindow,
  lastBlockIndices,
  session,
  aiConfig,
  isLightTheme,
  showAiProcess,
  approvalMode,
  unifiedAltScreenActive,
  isAgentActive,
  isReplIdle,
  activeReplDialect,
  isExecuting,
  isSwitch,
  isRemoteSwitch,
  showPendingBar,
  isPagerActive,
  hasPagerTriggered,
  isPagerPaused,
  isInteractivePromptWaiting,
  isSubshellPasswordPrompt,
  subshellConfirmPrompt,
  isUnifiedSecretInput,
  unifiedPasswordHint,
  unifiedWaitingForInput,
  activeInlinePromptForDedup,
  loginPromptStage,
  collapsedOutputBlocks,
  getFormattedPrompt,
  formatFixReason,
  expandVisibleBlocks,
  toggleBlockCollapse,
  handleApproveBlock,
  handleCancelBlock,
  runAiCommand,
  handleCancelExecutionStable,
  handleAnalyzeBlockById,
  handleRunCardCommand,
  handleFillCardCommand,
  handleExecuteReplSql,
  handleProbeReplSqlSilent,
  handleRefreshReplBlockInPlace,
  handleSubmit,
  executeCommand,
  setBlocks,
  setInput,
  setAgentStep,
  onFocusInputWithCursor,
  onOpenSettings,
  searchHighlight = null,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();
  const { promptStyle } = usePromptStyle();
  const { lastReviewIndex, lastApprovalIndex, lastPromptIndex } = lastBlockIndices;
  const searchPromptRegex = React.useMemo(() => {
    if (!searchHighlight?.query) return null;
    return buildTerminalSearchRegex(searchHighlight.query, {
      caseSensitive: searchHighlight.caseSensitive,
      useRegex: searchHighlight.useRegex,
    }).regex;
  }, [searchHighlight?.query, searchHighlight?.caseSensitive, searchHighlight?.useRegex]);
  const visibleSlice =
    visibleBlockWindow.startIdx > 0 ? blocks.slice(visibleBlockWindow.startIdx) : blocks;
  const { range: virtualRange, getBlockRef } = useVirtualBlockWindow(
    visibleSlice,
    scrollContainerRef,
    collapsedOutputBlocks
  );
  const renderedSlice = virtualRange.virtualized
    ? visibleSlice.slice(virtualRange.renderStart, virtualRange.renderEnd)
    : visibleSlice;
  const sliceBaseIdx = visibleBlockWindow.startIdx + virtualRange.renderStart;

  return (
    <>
      {visibleBlockWindow.hiddenCount > 0 && (
        <div
          className={`mb-2 px-3 py-1.5 rounded-lg border flex flex-wrap items-center justify-between gap-2 text-[11px] font-sans select-none ${
            isLightTheme
              ? 'bg-slate-100/90 border-slate-200/90 text-slate-600'
              : 'bg-slate-900/75 border-slate-800/80 text-slate-400'
          }`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <History className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <span className="truncate">
              {t('blocks_hidden_summary').replace('{count}', String(visibleBlockWindow.hiddenCount))}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={(ev) => {
                ev.stopPropagation();
                expandVisibleBlocks(BLOCK_WINDOW_STEP);
              }}
              className={`px-2 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer ${
                isLightTheme
                  ? 'bg-white hover:bg-indigo-50 border-slate-300 hover:border-indigo-400 text-indigo-700'
                  : 'bg-slate-800/80 hover:bg-indigo-500/20 border-slate-700/80 hover:border-indigo-500/50 text-indigo-300'
              }`}
            >
              {t('blocks_show_earlier').replace(
                '{count}',
                String(Math.min(BLOCK_WINDOW_STEP, visibleBlockWindow.hiddenCount))
              )}
            </button>
            <button
              type="button"
              onClick={(ev) => {
                ev.stopPropagation();
                expandVisibleBlocks('all');
              }}
              className={`px-2 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer ${
                isLightTheme
                  ? 'bg-white hover:bg-slate-200/70 border-slate-300 text-slate-600'
                  : 'bg-slate-800/60 hover:bg-slate-700/80 border-slate-700/70 text-slate-300'
              }`}
            >
              {t('blocks_show_all')}
            </button>
          </div>
        </div>
      )}

      {virtualRange.virtualized && virtualRange.topSpacerPx > 0 && (
        <div
          data-virtual-spacer="top"
          aria-hidden="true"
          style={{ height: `${virtualRange.topSpacerPx}px` }}
        />
      )}

      {renderedSlice.map((block, localIdx) => {
        const idx = sliceBaseIdx + localIdx;
        const bindHeightRef = virtualRange.virtualized ? getBlockRef(block.id) : undefined;
        if (!block || !block.data) return null;
        if (!showAiProcess && (block.type === 'ai_approval' || block.type === 'ai_review')) {
          return null;
        }
        if (block.type === 'user_prompt') {
          if (block.data.isWelcome) {
            return null;
          }

          const prefixText = (block.data.promptPrefix || getFormattedPrompt()).trim();
          const hasBlockMatch = Boolean(searchHighlight?.blockMatchCounts[block.id]);
          const isActiveSearchBlock = searchHighlight?.activeBlockId === block.id;
          const basePromptNode = block.data.isAiIntent
            ? block.data.promptText
            : block.data.replStatement
            ? highlightReplStatement(
                block.data.promptText || '',
                block.data.replDialect,
                `repl-${block.id}`
              )
            : highlightShellCommand(block.data.promptText || '');
          const promptNode =
            hasBlockMatch && searchPromptRegex
              ? highlightReactNodeWithSearch(
                  basePromptNode,
                  searchPromptRegex,
                  isActiveSearchBlock ? searchHighlight?.activeOccurrenceInBlock ?? null : null
                )
              : basePromptNode;

          const promptThemeId: ThemeId = isLightBackgroundHex(theme.terminal.background)
            ? 'light'
            : theme.id === 'light'
              ? 'default'
              : theme.id;

          return (
            <div
              key={block.id}
              data-search-block-id={block.id}
              ref={bindHeightRef}
              className={`terminal-flow-text relative pt-0.5 pb-0.5 font-mono text-xs select-text leading-5 whitespace-pre-wrap break-all ${
                block.data.replStatement ? 'ml-3 pl-3 border-l-2 border-indigo-500/35' : ''
              } ${
                isActiveSearchBlock ? 'ring-1 ring-amber-400/50 bg-amber-500/[0.05] rounded-md px-1 -mx-1' : ''
              }`}
            >
              {prefixText && (
                <TerminalPromptBadge
                  promptText={prefixText}
                  styleMode={promptStyle}
                  themeId={promptThemeId}
                  isSwitch={isSwitch}
                  isRemote={session.type === 'ssh'}
                  isRepl={Boolean(block.data.replStatement)}
                  isHistory
                  trailingSpace
                />
              )}
              <span className="font-medium" style={{ color: theme.terminal.foreground }}>{promptNode}</span>
              {block.data.replOrigin && block.data.replOrigin !== 'user' && (
                <span className="ml-2 inline-flex items-center gap-1 px-1.5 py-0 rounded border border-indigo-500/40 bg-indigo-950/50 text-indigo-300 text-[10px] font-sans align-middle select-none">
                  <Bot className="w-2.5 h-2.5" />
                  {block.data.replOrigin === 'mcp' ? t('repl_origin_mcp') : t('repl_origin_copilot')}
                </span>
              )}
            </div>
          );
        }

        if (block.type === 'ai_approval') {
          if (!block.data.suggestion) return null;
          // Safety guard: auto-execute only on the latest approval card without newer user inputs
          const isLatestActiveApproval = idx === lastApprovalIndex && lastApprovalIndex > lastPromptIndex;
          const approvalStatus: 'pending' | 'approved' | 'rejected' =
            block.data.status === 'approved' || block.data.status === 'rejected'
              ? block.data.status
              : 'pending';
          const blockGoal = block.data.goal || '';
          const isActiveSearchBlock = searchHighlight?.activeBlockId === block.id;
          return (
            <div
              key={block.id}
              data-search-block-id={block.id}
              ref={bindHeightRef}
              className={`w-full my-1 ${
                isActiveSearchBlock ? 'ring-1 ring-amber-400/60 rounded-xl' : ''
              }`}
            >
              <AiApprovalBlock
                id={block.id}
                suggestion={block.data.suggestion}
                goal={blockGoal}
                status={approvalStatus}
                autoApprove={
                  approvalMode === 'full' && isLatestActiveApproval && !unifiedAltScreenActive
                }
                approvalMode={isLatestActiveApproval ? approvalMode : 'manual'}
                targetHostBadge={block.data.targetHostBadge}
                onApprove={(cmd) => handleApproveBlock(block.id, cmd, blockGoal)}
                onFillIn={(cmd) => {
                  setInput(cmd);
                  onFocusInputWithCursor();
                }}
                onCancel={() => handleCancelBlock(block.id)}
                onReExecute={(cmd) => runAiCommand(cmd, blockGoal)}
                onOpenSettings={onOpenSettings}
              />
            </div>
          );
        }

        // Standard command output stream rendering
        if (block.type === 'command_output') {
          const isLastBlock = idx === blocks.length - 1;
          const shouldDedupTrailingPrompt =
            Boolean(activeInlinePromptForDedup) &&
            (block.data.status === 'running' ||
              (isLastBlock &&
                (loginPromptStage === 'need_setup_input' ||
                  loginPromptStage === 'need_user' ||
                  loginPromptStage === 'need_password' ||
                  loginPromptStage === 'need_totp' ||
                  Boolean(subshellConfirmPrompt) ||
                  isSubshellPasswordPrompt)));
          const displayOutput = shouldDedupTrailingPrompt
            ? stripTrailingDuplicatePromptLine(block.data.output || '', activeInlinePromptForDedup)
            : block.data.output || '';
          const isReplHeader = Boolean(block.data.replHeader);
          const showRunningBadge =
            block.data.status === 'running' &&
            !isReplHeader &&
            showPendingBar &&
            !isSwitch &&
            !isRemoteSwitch &&
            session.type !== 'telnet' &&
            session.type !== 'serial' &&
            !isPagerActive &&
            !hasPagerTriggered &&
            !isPagerPaused &&
            !isInteractivePromptWaiting &&
            !isSubshellPasswordPrompt &&
            !subshellConfirmPrompt &&
            !isUnifiedSecretInput &&
            !unifiedPasswordHint &&
            !unifiedWaitingForInput;
          const showWaitingInputHint =
            block.data.status === 'running' &&
            !isReplHeader &&
            unifiedWaitingForInput &&
            !isSwitch &&
            !isRemoteSwitch &&
            session.type !== 'telnet' &&
            session.type !== 'serial' &&
            !isUnifiedSecretInput &&
            !unifiedPasswordHint;
          if (
            !block.data.bannerInfo &&
            !isReplHeader &&
            !block.data.tuiSummary &&
            !displayOutput &&
            !showRunningBadge &&
            !showWaitingInputHint &&
            (block.data.status !== 'running' || shouldDedupTrailingPrompt)
          ) {
            return null;
          }
          const replMeta = block.data.replMeta;
          const prevBlock = idx > 0 ? blocks[idx - 1] : null;
          const isCompletedAiIntermediateStep = Boolean(
            !showAiProcess &&
              prevBlock?.type === 'user_prompt' &&
              prevBlock.data?.isAiExecutedCmd &&
              block.data.status !== 'running' &&
              block.data.status !== 'error'
          );
          const effectiveCollapsed =
            block.id in collapsedOutputBlocks
              ? Boolean(collapsedOutputBlocks[block.id])
              : isCompletedAiIntermediateStep;
          const hasBlockMatch = Boolean(searchHighlight?.blockMatchCounts[block.id]);
          const isActiveSearchBlock = searchHighlight?.activeBlockId === block.id;
          const blockSearchQuery = hasBlockMatch ? searchHighlight?.query : undefined;
          const blockSearchCase = hasBlockMatch ? searchHighlight?.caseSensitive : undefined;
          const blockSearchRegex = hasBlockMatch ? searchHighlight?.useRegex : undefined;
          const blockSearchActiveOcc = isActiveSearchBlock
            ? searchHighlight?.activeOccurrenceInBlock ?? null
            : null;
          return (
            <div
              key={block.id}
              data-search-block-id={block.id}
              ref={bindHeightRef}
              className={`py-0.5 select-text ${
                block.data.replStatement || block.data.replArchive
                  ? 'ml-3 pl-3 border-l-2 border-indigo-500/35'
                  : ''
              } ${
                isActiveSearchBlock ? 'ring-1 ring-amber-400/50 bg-amber-500/[0.04] rounded-md px-1 -mx-1' : ''
              }`}
            >
              <StreamCommandPrefixBadges
                replHeader={block.data.replHeader}
                status={block.data.status}
                isArchive={Boolean(block.data.replArchive || block.data.rawShellArchive)}
                isAsyncOutput={Boolean(block.data.isAsyncOutput)}
                tuiSummary={block.data.tuiSummary}
                isAgentActive={isAgentActive}
                onAskAiAboutTuiSummary={(prompt) => handleSubmit(prompt, true)}
              />
              {block.data.bannerInfo ? (
                <StreamSessionBannerCard bannerInfo={block.data.bannerInfo} />
              ) : block.data.status === 'running' ? (
                <>
                  {/* Real-time streaming output rendering via Flow Canvas TerminalFlowBlock */}
                  {displayOutput ? (
                    <TerminalFlowBlock
                      command={block.data.command}
                      output={displayOutput}
                      status="running"
                      isSwitch={isSwitch}
                      promptPrefix={block.data.promptPrefix || getFormattedPrompt()}
                      searchQuery={blockSearchQuery}
                      searchCaseSensitive={blockSearchCase}
                      searchUseRegex={blockSearchRegex}
                      searchActiveOccurrence={blockSearchActiveOcc}
                    />
                  ) : null}
                  {showRunningBadge ? (
                    <RunningCommandBadge
                      blockId={block.id}
                      command={block.data.command}
                      hasOutput={!!block.data.output}
                      latestOutput={block.data.output ?? undefined}
                      onCancelById={handleCancelExecutionStable}
                    />
                  ) : showWaitingInputHint ? (
                    <div className="mt-1.5 inline-flex items-center gap-2 px-2.5 py-1 rounded-md border border-cyan-500/30 bg-cyan-950/25 text-[11px] text-cyan-300/90">
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-cyan-400" />
                      <span>{t('waiting_for_input_inline')}</span>
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <TerminalFlowBlock
                    blockId={block.id}
                    command={block.data.command}
                    output={displayOutput}
                    status={
                      block.data.status === 'success' ||
                      block.data.status === 'error' ||
                      block.data.status === 'info' ||
                      block.data.status === 'cancelled'
                        ? block.data.status
                        : 'success'
                    }
                    isSwitch={isSwitch}
                    executionTimeMs={block.data.durationMs}
                    promptPrefix={block.data.promptPrefix || getFormattedPrompt()}
                    isCollapsed={effectiveCollapsed}
                    onToggleCollapseById={toggleBlockCollapse}
                    onAnalyzeBlockById={isAgentActive ? handleAnalyzeBlockById : undefined}
                    onRunCommand={handleRunCardCommand}
                    onFillCommand={handleFillCardCommand}
                    replDialect={block.data.replDialect || replMeta?.dialect}
                    replPagerPartial={Boolean(replMeta?.pagerPartial)}
                    activeReplDialect={isReplIdle ? activeReplDialect : undefined}
                    onExecuteSqlStatements={handleExecuteReplSql}
                    onProbeReplSql={handleProbeReplSqlSilent}
                    onRefreshReplBlockInPlace={handleRefreshReplBlockInPlace}
                    searchQuery={blockSearchQuery}
                    searchCaseSensitive={blockSearchCase}
                    searchUseRegex={blockSearchRegex}
                    searchActiveOccurrence={blockSearchActiveOcc}
                  />
                  <StreamCommandPostFixCards
                    command={block.data.command || ''}
                    output={block.data.output || ''}
                    status={block.data.status}
                    exitCode={block.data.exitCode}
                    replMeta={replMeta}
                    quickFix={block.data.quickFix || undefined}
                    quickFixApplied={block.data.quickFixApplied}
                    isAgentActive={isAgentActive}
                    isReplIdle={isReplIdle}
                    isExecuting={isExecuting}
                    aiEnabled={aiConfig.enabled}
                    isCommandNotFound={isCommandNotFoundOutput(block.data.output || '')}
                    formatFixReason={formatFixReason}
                    onRunQuickFix={(fix) => {
                      setBlocks((prev) =>
                        prev.map((b) =>
                          b.id === block.id ? { ...b, data: { ...b.data, quickFixApplied: true } } : b
                        )
                      );
                      if (isSwitch && fix.correctedCommand.endsWith('?')) {
                        handleSubmit(fix.correctedCommand, false);
                      } else {
                        setBlocks((prev) => [
                          ...prev,
                          {
                            id: `fix-run-prompt-${Date.now()}`,
                            type: 'user_prompt',
                            timestamp: Date.now(),
                            data: {
                              promptText: fix.correctedCommand,
                              promptPrefix: getFormattedPrompt(),
                              isAiIntent: false,
                            },
                          },
                        ]);
                        executeCommand(fix.correctedCommand, '', false);
                      }
                    }}
                    onFillQuickFix={(correctedCommand) => {
                      setInput(correctedCommand);
                      onFocusInputWithCursor();
                    }}
                    onAskAiPrompt={(prompt) => handleSubmit(prompt, true)}
                  />
                </>
              )}
            </div>
          );
        }

        if (block.type === 'ai_review') {
          if (!block.data.review) return null;
          // Guard: only auto-advance if review block is the latest
          // Never auto-execute stale leftover review commands
          const isLatestActiveReview = idx === lastReviewIndex && lastReviewIndex > lastPromptIndex;
          const reviewGoal = block.data.goal || '';
          const isActiveSearchBlock = searchHighlight?.activeBlockId === block.id;
          return (
            <div
              key={block.id}
              data-search-block-id={block.id}
              ref={bindHeightRef}
              className={`w-full my-1 ${
                isActiveSearchBlock ? 'ring-1 ring-amber-400/60 rounded-xl' : ''
              }`}
            >
              <AiReviewBlock
                id={block.id}
                review={block.data.review}
                goal={reviewGoal}
                isAgentMode={isAgentActive}
                agentStep={block.data.agentStep}
                maxAgentSteps={aiConfig.maxAgentSteps || 30}
                autoApprove={approvalMode === 'full' && !unifiedAltScreenActive}
                approvalMode={approvalMode}
                isLatest={isLatestActiveReview}
                onReExecute={(cmd) => runAiCommand(cmd, reviewGoal)}
                onApproveNext={(cmd) => {
                  setAgentStep((prev) => prev + 1);
                  runAiCommand(cmd, reviewGoal);
                }}
                onFillInNext={(cmd) => {
                  setInput(cmd);
                  onFocusInputWithCursor();
                }}
              />
            </div>
          );
        }

        return null;
      })}

      {virtualRange.virtualized && virtualRange.bottomSpacerPx > 0 && (
        <div
          data-virtual-spacer="bottom"
          aria-hidden="true"
          style={{ height: `${virtualRange.bottomSpacerPx}px` }}
        />
      )}
    </>
  );
};
