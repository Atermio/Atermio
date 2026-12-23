import React from 'react';
import type { AiConfig, ApprovalMode, RemoteSessionPayload, Session, StreamBlock } from '../types';
import { UnifiedAltScreenCanvas } from './UnifiedAltScreenCanvas';
import { CanvasAiDock } from './CanvasAiDock';
import { InteractiveTerminal } from './InteractiveTerminal';

export interface UnifiedAltScreenState {
  active: boolean;
  mode?: 'alt_screen' | 'native';
  allowHookInject?: boolean;
  isFullscreenTui?: boolean;
  initialData?: string;
  openId?: number;
}

export interface LegacyInteractiveSessionState {
  id: string;
  command: string;
  remoteSession: RemoteSessionPayload | null;
  cwd: string | null;
  promptPrefix: string;
  initialHistory?: string;
}

export interface StreamCanvasOverlayProps {
  session: Session;
  aiConfig: AiConfig;
  isActive: boolean;
  isViewSelected: boolean;
  isAgentActive: boolean;
  approvalMode: ApprovalMode;
  terminalBackground: string;
  environmentDescription: string;
  unifiedAltScreen: UnifiedAltScreenState;
  nativeCanvasHistorySeed?: string;
  hasActiveRepl: boolean;
  unifiedOsName: string;
  isEnablingBlocks: boolean;
  pendingApprovalBlocks: StreamBlock[];
  canvasNotice: string | null;
  onDismissCanvasNotice: () => void;
  onMeasuredCanvasSize: (cols: number, rows: number, widthPx?: number, heightPx?: number) => void;
  onFinalCanvasSnapshot: (text: string) => void;
  onSwitchReplToBlocks: () => void;
  onEnableBlockStreamFromCanvas: () => void;
  onForceFoldCanvas: () => void;
  onApproveBlock: (blockId: string, cmd: string, goal: string) => void;
  onRejectBlock: (blockId: string) => void;
  activeInteractiveSession: LegacyInteractiveSessionState | null;
  onInteractivePromptChange: (prompt: string) => void;
  onRegisterBufferReader: (fn: (() => string) | null) => void;
  onInteractiveExit: (exitCode: number, transcript: string, usedAltScreen?: boolean) => void;
}

/**
 * Full-viewport interactive overlays mounted alongside the Smart Block Stream:
 * 1. Same-PTY Alt-Screen TUI / Native Interactive Canvas paired with the floating `CanvasAiDock`.
 * 2. Legacy standalone `InteractiveTerminal` fullscreen PTY fallback viewport.
 */
export const StreamCanvasOverlay: React.FC<StreamCanvasOverlayProps> = ({
  session,
  aiConfig,
  isActive,
  isViewSelected,
  isAgentActive,
  approvalMode,
  terminalBackground,
  environmentDescription,
  unifiedAltScreen,
  nativeCanvasHistorySeed,
  hasActiveRepl,
  unifiedOsName,
  isEnablingBlocks,
  pendingApprovalBlocks,
  canvasNotice,
  onDismissCanvasNotice,
  onMeasuredCanvasSize,
  onFinalCanvasSnapshot,
  onSwitchReplToBlocks,
  onEnableBlockStreamFromCanvas,
  onForceFoldCanvas,
  onApproveBlock,
  onRejectBlock,
  activeInteractiveSession,
  onInteractivePromptChange,
  onRegisterBufferReader,
  onInteractiveExit,
}) => {
  const hideForceFold =
    (hasActiveRepl && unifiedAltScreen.mode === 'native') ||
    (unifiedAltScreen.mode === 'native' &&
      unifiedAltScreen.allowHookInject &&
      unifiedOsName === 'Interactive Login SSH');

  return (
    <>
      {/* Same-PTY Alt-Screen TUI / Native Interactive Canvas (`CSI ?1049h` or `telnet`/`mysql`/`redis-cli`/manual toggle) */}
      {unifiedAltScreen.active && !activeInteractiveSession && (
        <div className="relative flex-1 min-h-0 flex flex-col">
          <UnifiedAltScreenCanvas
            key={`${session.id}-${unifiedAltScreen.openId || 0}`}
            sessionId={session.id}
            mode={unifiedAltScreen.mode}
            isFullscreenTui={unifiedAltScreen.isFullscreenTui}
            initialData={unifiedAltScreen.initialData}
            initialHistory={unifiedAltScreen.mode === 'native' ? nativeCanvasHistorySeed : undefined}
            isActive={isActive}
            onMeasuredSize={onMeasuredCanvasSize}
            onFinalSnapshot={onFinalCanvasSnapshot}
            onSwitchToBlocks={
              hasActiveRepl && unifiedAltScreen.mode === 'native' ? onSwitchReplToBlocks : undefined
            }
            onEnableBlockStream={
              unifiedAltScreen.mode === 'native' && unifiedAltScreen.allowHookInject
                ? onEnableBlockStreamFromCanvas
                : undefined
            }
            enablingBlocks={isEnablingBlocks}
            onForceFold={hideForceFold ? undefined : onForceFoldCanvas}
          />
          <CanvasAiDock
            session={session}
            aiConfig={aiConfig}
            isActive={isActive && isViewSelected}
            isAgentActive={isAgentActive}
            approvalMode={approvalMode}
            pendingApprovals={pendingApprovalBlocks}
            environment={environmentDescription}
            notice={canvasNotice}
            onDismissNotice={onDismissCanvasNotice}
            onApprove={onApproveBlock}
            onReject={onRejectBlock}
          />
        </div>
      )}

      {/* Full-screen interactive PTY viewport */}
      {activeInteractiveSession && (
        <div
          className="flex-1 min-h-0 relative w-full h-full"
          style={{
            backgroundColor: terminalBackground || '#0c1220',
          }}
        >
          <InteractiveTerminal
            id={activeInteractiveSession.id}
            remoteSession={activeInteractiveSession.remoteSession}
            command={activeInteractiveSession.command}
            cwd={activeInteractiveSession.cwd}
            isActive={isActive}
            isAgentActive={isAgentActive}
            aiConfig={aiConfig}
            parentSessionId={session.id}
            parentSessionName={session.name || session.host || session.id}
            environmentLabel={environmentDescription}
            initialHistory={activeInteractiveSession.initialHistory}
            onPromptChange={onInteractivePromptChange}
            onRegisterBufferReader={onRegisterBufferReader}
            onExit={onInteractiveExit}
          />
        </div>
      )}
    </>
  );
};
