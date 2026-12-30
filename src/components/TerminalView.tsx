import React, { useEffect, useState, useRef, useCallback, lazy, Suspense } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Session, AiConfig } from '../types';
import { AgentStreamView } from './AgentStreamView';
import { TerminalBackgroundLayer } from './TerminalBackgroundLayer';
import { Terminal as TerminalIcon, Sparkles, Blocks, Monitor, AppWindow, Circle, Square, Bookmark, FolderOpen, Maximize, Minimize } from 'lucide-react';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';

const NativeTerminal = lazy(() =>
  import('./NativeTerminal').then((m) => ({ default: m.NativeTerminal }))
);
const RemoteDesktopView = lazy(() =>
  import('./RemoteDesktopView').then((m) => ({ default: m.RemoteDesktopView }))
);
const X11ServerView = lazy(() =>
  import('./X11ServerView').then((m) => ({ default: m.X11ServerView }))
);
const FileManager = lazy(() =>
  import('./FileManager').then((m) => ({ default: m.FileManager }))
);
import { getCustomLogDir } from '../utils/logging';
import { startDomRecording, stopDomRecording, isDomRecordingSession, formatDurationHms } from '../utils/domRecorder';
import { RecordingStatus } from '../types';
import { useI18n } from '../utils/i18n';
import { isIndustrialTheme, useTheme } from '../utils/theme';
import { formatLocalizedSessionName } from '../utils/localShell';

interface TerminalViewProps {
  session: Session;
  aiConfig: AiConfig;
  isActive?: boolean;
  onOpenSettings?: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onUpdateSessionCredentials?: (user?: string, pass?: string) => void;
  onOpenJumpSession?: (target: { host: string; port?: number; user?: string; jumpHost?: string; name?: string }) => void;
  onSplitScreen?: (direction: 'right' | 'down' | 'left' | 'up') => void;
  isSplitMode?: boolean;
  onUnsplitPane?: () => void;
  onCloseSplit?: () => void;
  onRestoreSingle?: () => void;
  onCloseSession?: () => void;
  isFileManagerOpen?: boolean;
  showLocalFiles?: boolean;
  onToggleShowLocalFiles?: () => void;
  onCloseFileManager?: () => void;
  onAutoOpenFileManager?: () => void;
  isFileManagerFullscreen?: boolean;
  onToggleFileManagerFullscreen?: () => void;
  isTabFullscreen?: boolean;
  onToggleTabFullscreen?: () => void;
  onCwdChange?: (cwd: string) => void;
  onOpenCopilot?: () => void;
}

export type TerminalWorkbenchMode = 'native' | 'shell' | 'agent';

export const TerminalView: React.FC<TerminalViewProps> = ({
  session,
  aiConfig,
  isActive = true,
  onOpenSettings,
  onUpdateSessionStatus,
  onUpdateSessionCredentials,
  onOpenJumpSession: _onOpenJumpSession,
  onSplitScreen,
  isSplitMode,
  onUnsplitPane,
  onCloseSplit,
  onRestoreSingle,
  onCloseSession,
  isFileManagerOpen = false,
  showLocalFiles = false,
  onToggleShowLocalFiles,
  onCloseFileManager,
  onAutoOpenFileManager,
  isFileManagerFullscreen = false,
  onToggleFileManagerFullscreen,
  isTabFullscreen = false,
  onToggleTabFullscreen,
  onCwdChange,
  onOpenCopilot,
}) => {
  const { t } = useI18n();
  const { theme } = useTheme();

  // Mode switcher: 'native' (pure xterm) vs 'shell' (modern block terminal) vs 'agent' (AI smart workbench)
  const [activeMode, setActiveMode] = useState<TerminalWorkbenchMode>(() => {
    if (session.defaultMode) return session.defaultMode;
    try {
      const saved = localStorage.getItem(`atermio_mode_${session.id}`);
      if (saved === 'native' || saved === 'shell' || saved === 'agent') return saved as TerminalWorkbenchMode;
    } catch (nonFatalErr) { reportNonFatalError('TerminalView', nonFatalErr); }
    return 'agent';
  });

  // Lazy activation: mount on first visit; once activated, remain permanently in DOM under CSS hidden
  const [nativeActivated, setNativeActivated] = useState<boolean>(() => activeMode === 'native');
  const [streamActivated, setStreamActivated] = useState<boolean>(() => activeMode !== 'native');
  const [serialHandoffNonce, setSerialHandoffNonce] = useState<number>(0);

  // Terminal cwd & File Manager state
  const [terminalCwd, setTerminalCwd] = useState<string>('~');
  const [sftpShowLocalFiles, setSftpShowLocalFiles] = useState<boolean>(true);
  const [sftpFullscreen, setSftpFullscreen] = useState<boolean>(false);
  const hasAutoOpenedRef = useRef<number | null>(null);
  const handleStreamCwdChange = useCallback(
    (cwd: string) => {
      setTerminalCwd(cwd);
      onCwdChange?.(cwd);
    },
    [onCwdChange]
  );

  // Vector terminal recording state (.cast)
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [recElapsed, setRecElapsed] = useState<number>(0);

  useEffect(() => {
    let disposed = false;
    invoke<RecordingStatus>('get_recording_status', { sessionId: session.id })
      .then((st) => {
        if (disposed) return;
        setIsRecording(st.recording);
        setRecElapsed(Math.floor(st.elapsedSecs || 0));
        if (st.recording && !isDomRecordingSession(session.id)) {
          startDomRecording(session.id);
        }
      })
      .catch(ignoreNonFatal('TerminalView'));
    return () => {
      disposed = true;
      if (isDomRecordingSession(session.id)) {
        void stopDomRecording(session.id).finally(() => {
          invoke('stop_session_recording', { sessionId: session.id }).catch(ignoreNonFatal('TerminalView'));
        });
      }
    };
  }, [session.id]);

  useEffect(() => {
    if (!isRecording) return;
    const timer = setInterval(() => setRecElapsed((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [isRecording]);

  const handleToggleRecording = async () => {
    try {
      if (isRecording) {
        await stopDomRecording(session.id);
        await invoke('stop_session_recording', { sessionId: session.id });
        setIsRecording(false);
        setRecElapsed(0);
      } else {
        await invoke('start_session_recording', {
          sessionId: session.id,
          title: session.name || session.id,
          host: session.host || null,
          protocol: session.type,
          cols: 110,
          rows: 32,
          redactSecrets: true,
          customLogDir: getCustomLogDir() || null,
        });
        startDomRecording(session.id);
        await invoke('record_session_chunk', {
          sessionId: session.id,
          text: `\x1b[36m[Atermio Recording Started · ${session.name || session.id}]\x1b[0m\r\n`,
          markerKind: 'manual',
          markerLabel: 'Recording Started',
        }).catch(ignoreNonFatal('TerminalView'));
        setIsRecording(true);
        setRecElapsed(0);
      }
    } catch (err) {
      console.error('Recording toggle failed:', err);
    }
  };

  const handleAddRecordingBookmark = async () => {
    const label = window.prompt(t('rec_marker_prompt'));
    if (!label || !label.trim()) return;
    await invoke('add_recording_marker', {
      sessionId: session.id,
      kind: 'manual',
      label: label.trim(),
    }).catch(ignoreNonFatal('TerminalView'));
  };

  const formatRecElapsed = (secs: number) => formatDurationHms(secs);

  // Auto-open SFTP file manager for active SSH sessions once the terminal connection is established.
  // Waiting for `connectionStatus === 'connected'` guarantees SFTP never races with initial SSH auth
  // or steals a JumpServer token before the terminal authenticates; for JumpServer API sessions
  // FileManager automatically mints a dedicated persistent SFTP token. Standalone `sftpOnly` tabs
  // already render their own full-viewport dual-pane FileManager, so skip opening the sidebar drawer.
  useEffect(() => {
    if (isActive && session.type === 'ssh' && !session.sftpOnly && session.connectionStatus === 'connected') {
      const nonce = session.connectNonce || 1;
      if (hasAutoOpenedRef.current !== nonce) {
        hasAutoOpenedRef.current = nonce;
        try {
          const autoOpen = localStorage.getItem('atermio_sftp_auto_open');
          if (autoOpen !== 'false') {
            onAutoOpenFileManager?.();
          }
        } catch {
          onAutoOpenFileManager?.();
        }
      }
    }
  }, [isActive, session.type, session.sftpOnly, session.connectionStatus, session.connectNonce, onAutoOpenFileManager]);

  const handleModeChange = async (mode: TerminalWorkbenchMode) => {
    const prevMode = activeMode;
    if (mode === prevMode) return;

    // Exclusive OS Serial Port (COMx / /dev/ttyUSBx) handoff:
    // Release the inactive view's physical serial handle before the newly active view acquires it,
    // preventing "Access is denied" port lock conflicts when switching Native <-> Modern/Agent.
    if (session.type === 'serial') {
      const switchingToNative = mode === 'native' && prevMode !== 'native';
      const switchingFromNative = mode !== 'native' && prevMode === 'native';
      if (switchingToNative) {
        await invoke('close_telnet_session', { sessionId: session.id }).catch(ignoreNonFatal('TerminalView'));
        setSerialHandoffNonce((n) => n + 1);
      } else if (switchingFromNative) {
        await invoke('close_pty', { id: `native-pty-${session.id}` }).catch(ignoreNonFatal('TerminalView'));
        setSerialHandoffNonce((n) => n + 1);
      }
    }

    setActiveMode(mode);
    if (mode === 'native') setNativeActivated(true);
    if (mode !== 'native') setStreamActivated(true);
    try {
      localStorage.setItem(`atermio_mode_${session.id}`, mode);
    } catch (nonFatalErr) { reportNonFatalError('TerminalView', nonFatalErr); }
  };

  const isGraphicalSession =
    session.type === 'rdp' ||
    session.type === 'vnc' ||
    session.type === 'spice' ||
    session.type === 'x11';
  const isSftpOnlySession = Boolean(session.sftpOnly);

  // Global hotkey: Alt+I toggles Modern Terminal (Shell) <-> Agent strictly on the active tab,
  // delegating through `handleModeChange` so switching from Native activates `streamActivated`
  // and performs serial port handoff instead of rendering a blank viewport.
  const handleModeChangeRef = useRef(handleModeChange);
  handleModeChangeRef.current = handleModeChange;
  const activeModeRef = useRef(activeMode);
  activeModeRef.current = activeMode;

  // Sync live workbench mode when the user edits an already-open session's `defaultMode`
  // (e.g. changing a local or SSH session's Default Terminal Mode in the Edit Session modal)
  // without interfering with manual in-tab toolbar switches.
  const prevDefaultModeRef = useRef<{ id: string; mode: Session['defaultMode'] }>({
    id: session.id,
    mode: session.defaultMode,
  });
  useEffect(() => {
    const prev = prevDefaultModeRef.current;
    prevDefaultModeRef.current = { id: session.id, mode: session.defaultMode };
    if (prev.id === session.id && session.defaultMode && session.defaultMode !== prev.mode) {
      void handleModeChangeRef.current(session.defaultMode);
    }
  }, [session.id, session.defaultMode]);
  useEffect(() => {
    if (!isActive || isGraphicalSession || isSftpOnlySession) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key === 'I' || e.key === 'i' || e.code === 'KeyI')
      ) {
        e.preventDefault();
        const next: TerminalWorkbenchMode = activeModeRef.current === 'agent' ? 'shell' : 'agent';
        void handleModeChangeRef.current(next);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isActive, isGraphicalSession, isSftpOnlySession, session.id]);

  return (
    <div
      className="relative w-full h-full flex flex-col overflow-hidden"
      style={{ backgroundColor: theme.terminal.background, color: theme.terminal.foreground }}
    >
      {/* Top Toolbar (hidden in fullscreen for graphical tabs since each graphical view owns its action bar) */}
      {!(isTabFullscreen && isGraphicalSession) && (
      <div
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        className="h-8 border-b px-3 flex items-center justify-between text-xs select-none flex-shrink-0 z-20"
        style={{
          backgroundColor: theme.ui.topbarBg,
          borderColor: theme.ui.borderColor,
          color: theme.ui.textColor,
        }}
      >
        <div className="flex items-center gap-2 text-slate-300 font-mono text-xs min-w-0 flex-1 overflow-hidden mr-2">
          <span
            className="font-semibold text-slate-200 truncate"
            title={formatLocalizedSessionName(session.name, session.type, t)}
          >
            {formatLocalizedSessionName(session.name, session.type, t)}
          </span>
          {session.type === 'ssh' && session.x11Forwarding && (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-fuchsia-500/15 border border-fuchsia-500/35 text-fuchsia-300 text-[10px] shrink-0"
              title={t('x11_forwarding_badge')}
            >
              <AppWindow className="w-2.5 h-2.5" />
              {!isSplitMode && <span>{t('x11_forwarding_badge')}</span>}
            </span>
          )}
        </div>

        {/* Right Toolbar Controls */}
        <div className="flex items-center gap-2 shrink-0">
          {isSftpOnlySession ? (
            <div
              className={`${isSplitMode ? 'px-1.5' : 'px-2.5'} py-0.5 rounded-md bg-sky-500/15 border border-sky-500/30 text-sky-300 text-[11px] font-mono flex items-center gap-1.5`}
              title={t('sftp_standalone_badge')}
            >
              <FolderOpen className="w-3.5 h-3.5 text-sky-400" />
              {!isSplitMode && <span>{t('sftp_standalone_badge')}</span>}
            </div>
          ) : isGraphicalSession ? (
            <div
              className={`${isSplitMode ? 'px-1.5' : 'px-2.5'} py-0.5 rounded-md bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 text-[11px] font-mono flex items-center gap-1.5`}
              title={session.type.toUpperCase()}
            >
              <Monitor className="w-3.5 h-3.5 text-cyan-400" />
              {!isSplitMode && <span>{session.type.toUpperCase()}</span>}
            </div>
          ) : (
          <div className="flex items-center gap-1.5">
          {/* Vector Session Recorder Controls */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void handleToggleRecording()}
              className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] font-medium transition-all cursor-pointer ${
                isRecording
                  ? 'bg-rose-500/20 border-rose-500/50 text-rose-300 shadow-xs'
                  : 'bg-[#070b14] border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
              }`}
              title={isRecording ? t('rec_stop_btn') : t('rec_start_btn')}
            >
              {isRecording ? (
                <>
                  <Square className="w-2.5 h-2.5 fill-rose-400 text-rose-400 animate-pulse" />
                  <span className="font-mono">{formatRecElapsed(recElapsed)}</span>
                </>
              ) : (
                <>
                  <Circle className="w-2.5 h-2.5 fill-rose-500 text-rose-500" />
                  {!isSplitMode && <span>{t('rec_btn_short')}</span>}
                </>
              )}
            </button>
            {isRecording && (
              <button
                type="button"
                onClick={() => void handleAddRecordingBookmark()}
                className="p-1 rounded-lg bg-[#070b14] border border-amber-500/40 text-amber-300 hover:bg-amber-500/15 cursor-pointer"
                title={t('rec_add_marker_tip')}
              >
                <Bookmark className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* Tri-mode workbench switcher */}
          <div
            className={`p-0.5 rounded-lg border flex items-center gap-0.5 ${
              isIndustrialTheme(theme)
                ? theme.isLight
                  ? 'bg-[#eaeef2] border-[#d0d7de]'
                  : 'bg-[#141417] border-[#2c2c32]'
                : 'bg-[#070b14] border-slate-800 shadow-inner'
            }`}
          >
            {/* 1. Native Terminal Mode */}
            <button
              type="button"
              onClick={() => handleModeChange('native')}
              className={`flex items-center gap-1.5 ${isSplitMode ? 'px-2' : 'px-2.5'} py-1 rounded text-xs transition-all cursor-pointer ${
                activeMode === 'native'
                  ? isIndustrialTheme(theme)
                    ? theme.isLight
                      ? 'bg-[#0969da] text-white font-medium'
                      : 'bg-[#2563eb] text-white font-medium'
                    : 'bg-emerald-600/90 text-white font-medium shadow-sm shadow-emerald-900/40 ring-1 ring-emerald-400/30'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
              title={`${t('native_terminal')} · ${t('native_mode_tip')}`}
              aria-label={t('native_terminal')}
            >
              <TerminalIcon
                className={`w-3.5 h-3.5 ${
                  isIndustrialTheme(theme) ? 'text-current' : 'text-emerald-300'
                }`}
              />
              {!isSplitMode && <span>{t('native_terminal')}</span>}
            </button>

            {/* 2. Modern Block Terminal Mode */}
            <button
              type="button"
              onClick={() => handleModeChange('shell')}
              className={`flex items-center gap-1.5 ${isSplitMode ? 'px-2' : 'px-2.5'} py-1 rounded text-xs transition-all cursor-pointer ${
                activeMode === 'shell'
                  ? isIndustrialTheme(theme)
                    ? theme.isLight
                      ? 'bg-[#0969da] text-white font-medium'
                      : 'bg-[#2563eb] text-white font-medium'
                    : 'bg-indigo-600 text-white font-medium shadow-sm shadow-indigo-900/40 ring-1 ring-indigo-400/30'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
              title={`${t('terminal')} · ${t('terminal_mode_tip')}`}
              aria-label={t('terminal')}
            >
              <Blocks
                className={`w-3.5 h-3.5 ${
                  isIndustrialTheme(theme) ? 'text-current' : 'text-indigo-300'
                }`}
              />
              {!isSplitMode && <span>{t('terminal')}</span>}
            </button>

            {/* 3. Intelligent Agent Mode */}
            <button
              type="button"
              onClick={() => handleModeChange('agent')}
              className={`flex items-center gap-1.5 ${isSplitMode ? 'px-2' : 'px-2.5'} py-1 rounded text-xs transition-all cursor-pointer ${
                activeMode === 'agent'
                  ? isIndustrialTheme(theme)
                    ? theme.isLight
                      ? 'bg-[#0969da] text-white font-medium'
                      : 'bg-[#2563eb] text-white font-medium'
                    : 'bg-blue-600 text-white font-medium shadow-md shadow-blue-600/30 ring-1 ring-blue-400/30'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
              title={`${t('agent_mode')} · ${t('agent_mode_tip')}`}
              aria-label={t('agent_mode')}
            >
              <Sparkles
                className={`w-3.5 h-3.5 ${
                  isIndustrialTheme(theme) ? 'text-current' : 'text-cyan-300'
                }`}
              />
              {!isSplitMode && <span>{t('agent_mode')}</span>}
            </button>
          </div>
          </div>
          )}

          {onToggleTabFullscreen && !isGraphicalSession && (
            <button
              type="button"
              onClick={onToggleTabFullscreen}
              className={`inline-flex items-center justify-center gap-1 h-6 ${
                isTabFullscreen ? 'px-2' : 'w-6 px-0'
              } rounded-lg border text-[11px] leading-none transition-colors cursor-pointer shrink-0 ${
                isTabFullscreen
                  ? 'bg-indigo-600/25 border-indigo-400/50 text-indigo-200 hover:bg-indigo-600/40'
                  : 'bg-[#070b14] border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
              }`}
              title={isTabFullscreen ? t('tab_exit_fullscreen_tip') : t('tab_fullscreen_tip')}
              aria-label={isTabFullscreen ? t('tab_exit_fullscreen') : t('tab_fullscreen')}
            >
              {isTabFullscreen ? (
                <>
                  <Minimize className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('tab_exit_fullscreen')}</span>
                </>
              ) : (
                <Maximize className="w-3.5 h-3.5 shrink-0" />
              )}
            </button>
          )}
        </div>
      </div>
      )}

      {/* Unified Terminal / Graphical Remote Desktop / X11 / Standalone SFTP Viewport */}
      <div className="flex-1 min-h-0 relative overflow-hidden flex flex-col">
        {isSftpOnlySession ? (
          <Suspense fallback={null}>
            <FileManager
              session={session}
              terminalCwd={session.sftpInitialPath || '~'}
              isOpen={true}
              onClose={onCloseSession || onCloseFileManager}
              isFullscreen={sftpFullscreen}
              onToggleFullscreen={() => setSftpFullscreen((prev) => !prev)}
              layoutMode="tab"
              showLocalFiles={sftpShowLocalFiles}
              onToggleShowLocalFiles={() => setSftpShowLocalFiles((prev) => !prev)}
            />
          </Suspense>
        ) : session.type === 'x11' ? (
          <Suspense fallback={null}>
            <X11ServerView
              session={session}
              isActive={isActive}
              isSplitMode={isSplitMode}
              isTabFullscreen={isTabFullscreen}
              onToggleTabFullscreen={onToggleTabFullscreen}
              onUpdateSessionStatus={onUpdateSessionStatus}
              onOpenCopilot={onOpenCopilot}
            />
          </Suspense>
        ) : isGraphicalSession ? (
          <Suspense fallback={null}>
            <RemoteDesktopView
              session={session}
              aiConfig={aiConfig}
              isActive={isActive}
              isSplitMode={isSplitMode}
              isTabFullscreen={isTabFullscreen}
              onToggleTabFullscreen={onToggleTabFullscreen}
              onUpdateSessionStatus={onUpdateSessionStatus}
              onOpenCopilot={onOpenCopilot}
            />
          </Suspense>
        ) : (
        <div className={`w-full flex-1 min-h-0 relative flex flex-col overflow-hidden ${isActive && isFileManagerOpen && showLocalFiles && isFileManagerFullscreen ? 'hidden' : ''}`}>
          {/* Terminal-only solid background + optional custom background image layer */}
          <TerminalBackgroundLayer />
          {nativeActivated && (
            <div className={`relative z-10 w-full h-full flex-1 flex flex-col ${activeMode === 'native' ? '' : 'hidden'}`}>
              <Suspense fallback={null}>
                <NativeTerminal
                  session={session.type === 'serial' ? { ...session, connectNonce: (session.connectNonce || 0) + serialHandoffNonce } : session}
                  isActive={isActive && activeMode === 'native'}
                  isViewSelected={activeMode === 'native'}
                  onUpdateSessionStatus={(status) => {
                    if (activeMode === 'native') {
                      onUpdateSessionStatus?.(status);
                    }
                  }}
                  onUpdateSessionCredentials={onUpdateSessionCredentials}
                  onOpenSettings={onOpenSettings}
                  onSplitScreen={onSplitScreen}
                  isSplitMode={isSplitMode}
                  onUnsplitPane={onUnsplitPane}
                  onCloseSplit={onCloseSplit}
                  onRestoreSingle={onRestoreSingle}
                />
              </Suspense>
            </div>
          )}
          {streamActivated && (
            <div className={`relative z-10 w-full h-full flex-1 flex flex-col ${activeMode !== 'native' ? '' : 'hidden'}`}>
              <AgentStreamView
                session={session.type === 'serial' ? { ...session, connectNonce: (session.connectNonce || 0) + serialHandoffNonce } : session}
                aiConfig={aiConfig}
                isActive={isActive && activeMode !== 'native'}
                isViewSelected={activeMode !== 'native'}
                isAgentActive={activeMode === 'agent'}
                onSwitchToNativeMode={() => handleModeChange('native')}
                onToggleAgent={() => handleModeChange(activeMode === 'agent' ? 'shell' : 'agent')}
                onOpenSettings={onOpenSettings}
                onUpdateSessionStatus={(status) => {
                  if (activeMode !== 'native') {
                    onUpdateSessionStatus?.(status);
                  }
                }}
                onUpdateSessionCredentials={onUpdateSessionCredentials}
                onSplitScreen={onSplitScreen}
                isSplitMode={isSplitMode}
                onUnsplitPane={onUnsplitPane}
                onCloseSplit={onCloseSplit}
                onRestoreSingle={onRestoreSingle}
                onCloseSession={onCloseSession}
                onCwdChange={handleStreamCwdChange}
              />
            </div>
          )}
        </div>
        )}

        {/* FTP/SFTP File Manager Panel in Dock Mode (When showLocalFiles is TRUE) */}
        {!isSftpOnlySession && isActive && isFileManagerOpen && showLocalFiles && (
          <Suspense fallback={null}>
            <FileManager
              session={session}
              terminalCwd={terminalCwd}
              isOpen={true}
              onClose={onCloseFileManager}
              isFullscreen={isFileManagerFullscreen}
              onToggleFullscreen={onToggleFileManagerFullscreen}
              layoutMode="dock"
              showLocalFiles={true}
              onToggleShowLocalFiles={onToggleShowLocalFiles}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
};
