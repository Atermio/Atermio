import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import {
  Activity,
  AlertTriangle,
  Bot,
  Camera,
  Clipboard,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Keyboard,
  Loader2,
  Lock,
  Maximize,
  Minimize,
  Maximize2,
  Minimize2,
  Monitor,
  Play,
  PowerOff,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { AiAttachment, AiConfig, AiSuggestion, Session } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { getKbConfig, getSavedMcpServers } from '../utils/aiEcosystem';
import { getErrorMessage, ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import { exportTextFileWithDialog } from '../utils/exportTextFile';
import { requestCopilotAsk } from '../utils/copilotBridge';
import { readHostClipboardText, writeHostClipboardText } from '../utils/systemClipboard';
import {
  EmbeddedSpiceSession,
  SpiceCompressionMode,
  SpiceDiagnosticsSnapshot,
} from '../utils/spiceClient';
import { RemoteHookKeyPayload, setRemoteKeyboardCapture } from '../utils/remoteKeyboard';

interface SpiceEmbeddedViewProps {
  session: Session;
  aiConfig: AiConfig;
  isActive?: boolean;
  isSplitMode?: boolean;
  isTabFullscreen?: boolean;
  onToggleTabFullscreen?: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onOpenCopilot?: () => void;
}

interface WsBridgeInfo {
  ws_url: string;
  local_port: number;
  via_tunnel: boolean;
}

interface ExternalLaunchResult {
  client_used: string;
  pid: number;
  via_tunnel: boolean;
  local_endpoint: string;
}

function isTunnelAuthFailure(msg: string): boolean {
  const lower = msg.toLowerCase();
  if (lower.includes('ssh_tunnel_2fa_required')) return false;
  return (
    lower.includes('ssh_tunnel_auth_required') ||
    lower.includes('ssh_tunnel_auth_failed') ||
    lower.includes('ssh tunnel authentication required') ||
    lower.includes('ssh tunnel password authentication failed') ||
    (lower.includes('ssh tunnel') &&
      (lower.includes('permission denied') || lower.includes('auth') || lower.includes('password')))
  );
}

export const SpiceEmbeddedView: React.FC<SpiceEmbeddedViewProps> = ({
  session,
  aiConfig,
  isActive = true,
  isSplitMode = false,
  isTabFullscreen = false,
  onToggleTabFullscreen,
  onUpdateSessionStatus,
  onOpenCopilot,
}) => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const screenId = `spice-screen-${reactId}`;

  const initialMode: 'embedded' | 'external' | 'web' =
    session.spiceDisplayMode || (session.webGatewayUrl ? 'web' : 'embedded');
  const [runtimeMode, setRuntimeMode] = useState<'embedded' | 'external' | 'web'>(initialMode);

  // Embedded SPICE canvas state
  const viewportRef = useRef<HTMLDivElement>(null);
  const spiceRef = useRef<EmbeddedSpiceSession | null>(null);
  const connectSeqRef = useRef<number>(0);

  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [surfaceSize, setSurfaceSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [spiceState, setSpiceState] = useState<'idle' | 'connecting' | 'connected' | 'disconnected'>('idle');
  const [viaTunnel, setViaTunnel] = useState<boolean>(false);
  const [agentReady, setAgentReady] = useState<boolean>(false);
  const [clipboardReady, setClipboardReady] = useState<boolean>(false);
  const lastSyncedSpiceClipRef = useRef<string>('');
  const syncHostClipboardToSpiceRef = useRef<(force: boolean) => Promise<boolean>>(async () => false);
  const [scaleMode, setScaleMode] = useState<'fit' | 'actual'>(session.spiceScaling || 'fit');
  const [viewOnly, setViewOnly] = useState<boolean>(false);
  const [canvasFocused, setCanvasFocused] = useState<boolean>(false);
  const viewOnlyRef = useRef<boolean>(false);
  viewOnlyRef.current = viewOnly;
  useEffect(() => {
    spiceRef.current?.syncCursorForViewOnly();
  }, [viewOnly]);
  const [compressionMode, setCompressionMode] = useState<SpiceCompressionMode>('auto');
  const compressionModeRef = useRef<SpiceCompressionMode>('auto');
  compressionModeRef.current = compressionMode;

  const [spiceError, setSpiceError] = useState<string | null>(null);
  const [spiceErrorKind, setSpiceErrorKind] = useState<'auth' | 'tls' | 'network' | 'protocol' | null>(null);
  const [spiceNeedsPassword, setSpiceNeedsPassword] = useState<boolean>(false);
  const [spiceRuntimePassword, setSpiceRuntimePassword] = useState<string>('');
  const spiceRuntimePasswordRef = useRef<string>('');
  const [spiceShowPassword, setSpiceShowPassword] = useState<boolean>(false);
  const spicePasswordInputRef = useRef<HTMLInputElement>(null);

  // Independent SSH tunnel password prompt (in-memory only)
  const [tunnelNeedsPassword, setTunnelNeedsPassword] = useState<boolean>(false);
  const [tunnelRuntimePassword, setTunnelRuntimePassword] = useState<string>('');
  const tunnelRuntimePasswordRef = useRef<string>('');
  const [tunnelShowPassword, setTunnelShowPassword] = useState<boolean>(false);
  const [tunnelAuthError, setTunnelAuthError] = useState<string | null>(null);
  const tunnelPasswordInputRef = useRef<HTMLInputElement>(null);
  const pendingTunnelActionRef = useRef<'embedded' | 'external' | null>(null);

  // External VirtViewer / spicy client state
  const [isLaunchingExternal, setIsLaunchingExternal] = useState<boolean>(false);
  const [activeExternalClient, setActiveExternalClient] = useState<string | null>(null);
  const [externalError, setExternalError] = useState<string | null>(null);

  // Web console fallback state
  const [webGatewayInput, setWebGatewayInput] = useState<string>(session.webGatewayUrl || '');
  const [activeWebUrl, setActiveWebUrl] = useState<string>(session.webGatewayUrl || '');

  // Toast, live diagnostics & AI troubleshooting state
  const [toast, setToast] = useState<string | null>(null);
  const exportingVvRef = useRef<boolean>(false);
  const [showDiagnostics, setShowDiagnostics] = useState<boolean>(false);
  const [diagSnapshot, setDiagSnapshot] = useState<SpiceDiagnosticsSnapshot | null>(null);
  const [uiMaxGapMs, setUiMaxGapMs] = useState<number>(0);
  const [aiDiagnosing, setAiDiagnosing] = useState<boolean>(false);
  const [aiAdvice, setAiAdvice] = useState<AiSuggestion | null>(null);

  const onStatusRef = useRef(onUpdateSessionStatus);
  onStatusRef.current = onUpdateSessionStatus;

  const targetHost = (session.host || '127.0.0.1').trim();
  const targetPort = session.port || session.spiceTlsPort || 5900;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2600);
  }, []);

  const handleToggleCompression = useCallback(() => {
    const next: SpiceCompressionMode = compressionModeRef.current === 'auto' ? 'glz' : 'auto';
    setCompressionMode(next);
    compressionModeRef.current = next;
    spiceRef.current?.setPreferredCompression(next);
    showToast(next === 'auto' ? t('spice_codec_switched_auto') : t('spice_codec_switched_lz'));
  }, [showToast, t]);

  // Sync mode/options when switching between SPICE sessions
  useEffect(() => {
    const nextMode: 'embedded' | 'external' | 'web' =
      session.spiceDisplayMode || (session.webGatewayUrl ? 'web' : 'embedded');
    setRuntimeMode(nextMode);
    setScaleMode(session.spiceScaling || 'fit');
    setWebGatewayInput(session.webGatewayUrl || '');
    setActiveWebUrl(session.webGatewayUrl || '');
    setTunnelNeedsPassword(false);
    setTunnelAuthError(null);
    setTunnelRuntimePassword('');
    tunnelRuntimePasswordRef.current = '';
    setSpiceNeedsPassword(false);
    setSpiceRuntimePassword('');
    spiceRuntimePasswordRef.current = '';
    setSpiceError(null);
    setSpiceErrorKind(null);
    setExternalError(null);
    setAiAdvice(null);
  }, [session.id, session.spiceDisplayMode, session.spiceScaling, session.webGatewayUrl]);

  // Track exact viewport dimensions via ResizeObserver for crisp fit scaling
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setViewportSize({ w: Math.floor(rect.width), h: Math.floor(rect.height) });
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [runtimeMode]);

  // Auto-focus inline password inputs when required
  useEffect(() => {
    if (tunnelNeedsPassword) {
      setTimeout(() => tunnelPasswordInputRef.current?.focus(), 40);
    }
  }, [tunnelNeedsPassword]);

  useEffect(() => {
    if (spiceNeedsPassword && !tunnelNeedsPassword) {
      setTimeout(() => spicePasswordInputRef.current?.focus(), 40);
    }
  }, [spiceNeedsPassword, tunnelNeedsPassword]);

  const stopEmbeddedInternal = useCallback(async () => {
    connectSeqRef.current += 1;
    if (spiceRef.current) {
      spiceRef.current.stop();
      spiceRef.current = null;
    }
    await invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(ignoreNonFatal('SpiceEmbeddedView'));
  }, [session.id]);

  const connectEmbeddedSpice = useCallback(
    async (overrideSpicePassword?: string, overrideTunnelPassword?: string) => {
      const seq = ++connectSeqRef.current;
      if (spiceRef.current) {
        spiceRef.current.stop();
        spiceRef.current = null;
      }
      await invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(ignoreNonFatal('SpiceEmbeddedView'));
      if (connectSeqRef.current !== seq) return;

      setSpiceState('connecting');
      setSpiceError(null);
      setSpiceErrorKind(null);
      setSpiceNeedsPassword(false);
      setTunnelNeedsPassword(false);
      setTunnelAuthError(null);
      setAgentReady(false);
      setClipboardReady(false);
      setSurfaceSize({ w: 0, h: 0 });
      setAiAdvice(null);
      onStatusRef.current?.('connecting');

      const effectiveTunnelPassword =
        overrideTunnelPassword ?? (tunnelRuntimePasswordRef.current || session.jumpHostPassword || undefined);
      const effectiveSpicePassword =
        overrideSpicePassword ?? (spiceRuntimePasswordRef.current || session.password || '');

      try {
        const bridge = await invoke<WsBridgeInfo>('start_ws_tcp_bridge', {
          sessionId: session.id,
          host: targetHost,
          port: targetPort,
          proxy: session.spiceProxy?.trim() || null,
          jumpHost: session.jumpHost?.trim() || null,
          jumpHostPassword: effectiveTunnelPassword || null,
          jumpHostTotpEntryId: session.jumpHostTotpEntryId || null,
          password: null,
          sshKeyPath: session.keyPath || null,
        });

        if (connectSeqRef.current !== seq) {
          invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(ignoreNonFatal('SpiceEmbeddedView'));
          return;
        }

        setViaTunnel(bridge.via_tunnel);

        // Wait one animation frame to ensure `#${screenId}` is mounted in the DOM
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
        if (connectSeqRef.current !== seq) {
          invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(ignoreNonFatal('SpiceEmbeddedView'));
          return;
        }

        const client = new EmbeddedSpiceSession({
          wsUrl: bridge.ws_url,
          screenId,
          password: effectiveSpicePassword,
          compressionMode: compressionModeRef.current,
          isViewOnly: () => viewOnlyRef.current,
          onConnected: () => {
            if (connectSeqRef.current !== seq) return;
            setSpiceState('connected');
            setSpiceError(null);
            setSpiceErrorKind(null);
            setSpiceNeedsPassword(false);
            onStatusRef.current?.('connected');
          },
          onAgentReady: () => {
            if (connectSeqRef.current !== seq) return;
            setAgentReady(true);
          },
          onAgentStateChange: (connected, clipReady) => {
            if (connectSeqRef.current !== seq) return;
            setAgentReady(connected);
            setClipboardReady(connected && clipReady);
            if (connected && clipReady && !viewOnlyRef.current) {
              void syncHostClipboardToSpiceRef.current(false);
            }
          },
          onRemoteClipboardText: (remoteText) => {
            if (connectSeqRef.current !== seq || !remoteText) return;
            lastSyncedSpiceClipRef.current = remoteText;
            writeHostClipboardText(remoteText)
              .then((ok) => {
                if (ok && connectSeqRef.current === seq) {
                  showToast(t('spice_clipboard_received'));
                }
              })
              .catch(ignoreNonFatal('SpiceEmbeddedView'));
          },
          onBeforePasteShortcut: async () => {
            if (connectSeqRef.current !== seq || viewOnlyRef.current) return;
            await syncHostClipboardToSpiceRef.current(false);
          },
          onCanvasFocusOrRightClick: () => {
            if (connectSeqRef.current !== seq || viewOnlyRef.current) return;
            void syncHostClipboardToSpiceRef.current(false);
          },
          onCanvasFocusChange: (focused) => {
            if (connectSeqRef.current !== seq) return;
            setCanvasFocused(focused);
          },
          onSurfaceResize: (width, height) => {
            if (connectSeqRef.current !== seq) return;
            setSurfaceSize({ w: width, h: height });
            setSpiceState('connected');
            onStatusRef.current?.('connected');
          },
          onError: (msg, kind) => {
            if (connectSeqRef.current !== seq) return;
            if (spiceRef.current === client) {
              client.stop();
              spiceRef.current = null;
            }
            invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(ignoreNonFatal('SpiceEmbeddedView'));
            setSpiceState('disconnected');
            setAgentReady(false);
            setClipboardReady(false);
            setSpiceError(msg);
            setSpiceErrorKind(kind);
            if (kind === 'auth') {
              setSpiceNeedsPassword(true);
            }
            onStatusRef.current?.('error');
          },
        });

        spiceRef.current = client;
      } catch (err: unknown) {
        if (connectSeqRef.current !== seq) return;
        const msg = getErrorMessage(err);
        setSpiceState('disconnected');
        if (session.jumpHost?.trim() && isTunnelAuthFailure(msg)) {
          pendingTunnelActionRef.current = 'embedded';
          setTunnelNeedsPassword(true);
          setTunnelAuthError(
            msg.toLowerCase().includes('authentication failed') || msg.toLowerCase().includes('permission denied')
              ? msg
              : null
          );
          onStatusRef.current?.('disconnected');
          return;
        }
        setSpiceError(
          msg.includes('SSH_TUNNEL_2FA_REQUIRED') ? t('tunnel_2fa_required_error') : msg
        );
        setSpiceErrorKind(msg.includes('SSH_TUNNEL_2FA_REQUIRED') ? 'auth' : 'network');
        onStatusRef.current?.('error');
      }
    },
    [
      session.id,
      session.jumpHost,
      session.jumpHostPassword,
      session.jumpHostTotpEntryId,
      session.keyPath,
      session.password,
      session.spiceProxy,
      targetHost,
      targetPort,
      screenId,
      showToast,
      t,
    ]
  );

  const syncHostClipboardToSpice = useCallback(
    async (force: boolean): Promise<boolean> => {
      const client = spiceRef.current;
      if (!client || viewOnlyRef.current) return false;
      if (!client.isAgentConnected() || !client.hasClipboardSupport()) {
        if (force) {
          showToast(t('spice_clipboard_no_agent'));
        }
        return false;
      }
      try {
        const text = await readHostClipboardText();
        if (!text) return false;
        if (!force && text === lastSyncedSpiceClipRef.current) {
          return false;
        }
        lastSyncedSpiceClipRef.current = text;
        const ok = client.syncHostClipboard(text);
        if (ok && force) {
          showToast(t('spice_clipboard_synced'));
        }
        return ok;
      } catch (err: unknown) {
        if (force) {
          reportNonFatalError('SpiceEmbeddedView', err);
        }
        return false;
      }
    },
    [showToast, t]
  );
  syncHostClipboardToSpiceRef.current = syncHostClipboardToSpice;

  // Automatically sync host clipboard to SPICE guest on focus, tab switch, or local copy/cut
  useEffect(() => {
    if (runtimeMode !== 'embedded' || spiceState !== 'connected' || !clipboardReady || viewOnly) {
      return;
    }
    if (isActive) {
      void syncHostClipboardToSpice(false);
    }
    const onWindowFocus = () => {
      if (isActive) {
        void syncHostClipboardToSpice(false);
      }
    };
    const onLocalCopyOrCut = () => {
      setTimeout(() => {
        void syncHostClipboardToSpice(false);
      }, 30);
    };
    window.addEventListener('focus', onWindowFocus);
    document.addEventListener('copy', onLocalCopyOrCut);
    document.addEventListener('cut', onLocalCopyOrCut);
    return () => {
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('copy', onLocalCopyOrCut);
      document.removeEventListener('cut', onLocalCopyOrCut);
    };
  }, [runtimeMode, spiceState, clipboardReady, viewOnly, isActive, syncHostClipboardToSpice]);

  const handleDisconnectEmbedded = useCallback(async () => {
    await stopEmbeddedInternal();
    setSpiceState('disconnected');
    setAgentReady(false);
    setClipboardReady(false);
    setSurfaceSize({ w: 0, h: 0 });
    onStatusRef.current?.('disconnected');
  }, [stopEmbeddedInternal]);

  const handleLaunchExternal = useCallback(
    async (overrideTunnelPassword?: string) => {
      setIsLaunchingExternal(true);
      setExternalError(null);
      setTunnelNeedsPassword(false);
      setTunnelAuthError(null);
      onStatusRef.current?.('connecting');

      const effectiveTunnelPassword =
        overrideTunnelPassword ?? (tunnelRuntimePasswordRef.current || session.jumpHostPassword || null);

      try {
        const res = await invoke<ExternalLaunchResult>('launch_spice_session', {
          options: {
            session_id: session.id,
            name: session.name,
            host: targetHost,
            port: session.port || null,
            tls_port: session.spiceTlsPort || null,
            password: spiceRuntimePasswordRef.current || session.password || null,
            proxy: session.spiceProxy?.trim() || null,
            ca_cert: session.spiceCaCert || null,
            host_subject: session.spiceHostSubject || null,
            usb_redirect: session.spiceUsbRedirect ?? false,
            fullscreen: false,
            jump_host: session.jumpHost || null,
            jump_host_password: effectiveTunnelPassword,
            jump_host_totp_entry_id: session.jumpHostTotpEntryId || null,
            ssh_key_path: session.keyPath || null,
            raw_vv_content: session.spiceRawVv || null,
          },
        });
        setActiveExternalClient(res.client_used);
        setViaTunnel(res.via_tunnel);
        onStatusRef.current?.('connected');
      } catch (err: unknown) {
        const msg = getErrorMessage(err);
        if (session.jumpHost?.trim() && isTunnelAuthFailure(msg)) {
          pendingTunnelActionRef.current = 'external';
          setTunnelNeedsPassword(true);
          setTunnelAuthError(
            msg.toLowerCase().includes('authentication failed') || msg.toLowerCase().includes('permission denied')
              ? msg
              : null
          );
          onStatusRef.current?.('disconnected');
          return;
        }
        setExternalError(
          msg.includes('SSH_TUNNEL_2FA_REQUIRED') ? t('tunnel_2fa_required_error') : msg
        );
        onStatusRef.current?.('error');
      } finally {
        setIsLaunchingExternal(false);
      }
    },
    [
      session.id,
      session.name,
      session.port,
      session.spiceTlsPort,
      session.password,
      session.spiceProxy,
      session.spiceCaCert,
      session.spiceHostSubject,
      session.spiceUsbRedirect,
      session.jumpHost,
      session.jumpHostPassword,
      session.jumpHostTotpEntryId,
      session.keyPath,
      session.spiceRawVv,
      targetHost,
      t,
    ]
  );

  const handleDisconnectExternal = useCallback(async () => {
    await invoke('disconnect_graphical_session', { sessionId: session.id }).catch(
      ignoreNonFatal('SpiceEmbeddedView')
    );
    setActiveExternalClient(null);
    onStatusRef.current?.('disconnected');
  }, [session.id]);

  // Auto-connect immediately upon opening or reconnecting SPICE session (matching VNC & RDP)
  const connectEmbeddedRef = useRef(connectEmbeddedSpice);
  connectEmbeddedRef.current = connectEmbeddedSpice;
  const launchExternalRef = useRef(handleLaunchExternal);
  launchExternalRef.current = handleLaunchExternal;

  useEffect(() => {
    if (runtimeMode === 'embedded') {
      connectEmbeddedRef.current();
    } else if (runtimeMode === 'external') {
      launchExternalRef.current();
    } else if (runtimeMode === 'web' && activeWebUrl.trim()) {
      onStatusRef.current?.('connected');
    }

    return () => {
      connectSeqRef.current += 1;
      if (spiceRef.current) {
        spiceRef.current.stop();
        spiceRef.current = null;
      }
      invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(ignoreNonFatal('SpiceEmbeddedView'));
      invoke('disconnect_graphical_session', { sessionId: session.id }).catch(
        ignoreNonFatal('SpiceEmbeddedView')
      );
    };
  }, [session.id, session.connectNonce, runtimeMode, activeWebUrl]);

  // Poll live SPICE diagnostics and main-thread rAF jank only when diagnostics HUD is open
  useEffect(() => {
    if (!showDiagnostics || runtimeMode !== 'embedded') {
      setDiagSnapshot(null);
      setUiMaxGapMs(0);
      return;
    }

    let disposed = false;
    let rafId: number | null = null;
    let prevFrameTs: number | null = null;
    let inSyncTick = false;
    const recentGaps: Array<{ ts: number; gap: number }> = [];

    const onFrame = (ts: number) => {
      if (disposed) return;
      if (prevFrameTs !== null && ts > prevFrameTs) {
        recentGaps.push({ ts, gap: ts - prevFrameTs });
        const cutoff = ts - 2000;
        let drop = 0;
        while (drop < recentGaps.length && recentGaps[drop].ts < cutoff) {
          drop++;
        }
        if (drop > 0) {
          recentGaps.splice(0, drop);
        }
      }
      prevFrameTs = ts;
      if (!inSyncTick) {
        inSyncTick = true;
        rafId = window.requestAnimationFrame(onFrame);
        inSyncTick = false;
      }
    };
    inSyncTick = true;
    rafId = window.requestAnimationFrame(onFrame);
    inSyncTick = false;

    const sample = () => {
      if (spiceRef.current) {
        setDiagSnapshot(spiceRef.current.getDiagnostics());
      } else {
        setDiagSnapshot(null);
      }
      const nowTs = performance.now();
      const cutoff = nowTs - 2000;
      let maxGap = 0;
      for (let i = 0; i < recentGaps.length; i++) {
        if (recentGaps[i].ts >= cutoff && recentGaps[i].gap > maxGap) {
          maxGap = recentGaps[i].gap;
        }
      }
      setUiMaxGapMs(maxGap);
    };
    sample();
    const timer = window.setInterval(sample, 400);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [showDiagnostics, runtimeMode, spiceState]);

  // Poll external client process liveness when popped out
  useEffect(() => {
    if (runtimeMode !== 'external' || !activeExternalClient) return;
    const timer = setInterval(async () => {
      try {
        const alive = await invoke<string | null>('check_graphical_process_alive', {
          sessionId: session.id,
        });
        if (!alive) {
          setActiveExternalClient(null);
          onStatusRef.current?.('disconnected');
        }
      } catch (nonFatalErr) {
        reportNonFatalError('SpiceEmbeddedView', nonFatalErr);
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [runtimeMode, activeExternalClient, session.id]);

  const handleSubmitTunnelPassword = (e: React.FormEvent) => {
    e.preventDefault();
    const pw = tunnelRuntimePassword;
    if (!pw) return;
    tunnelRuntimePasswordRef.current = pw;
    setTunnelNeedsPassword(false);
    setTunnelAuthError(null);
    const action = pendingTunnelActionRef.current;
    pendingTunnelActionRef.current = null;
    if (action === 'external') {
      handleLaunchExternal(pw);
    } else {
      connectEmbeddedSpice(undefined, pw);
    }
  };

  const handleSubmitSpicePassword = (e: React.FormEvent) => {
    e.preventDefault();
    const pw = spiceRuntimePassword;
    if (!pw) return;
    spiceRuntimePasswordRef.current = pw;
    setSpiceNeedsPassword(false);
    connectEmbeddedSpice(pw, undefined);
  };

  const handleSendCtrlAltDel = () => {
    if (spiceRef.current?.sendCtrlAltDel()) {
      showToast(t('vnc_send_cad'));
    }
  };

  const handleSendLockScreen = () => {
    if (spiceRef.current?.sendLockScreen()) {
      showToast(t('remote_lock_screen_sent'));
    }
  };

  // Auto-focus SPICE canvas on connect & tab activation so Win-key passthrough arms immediately
  useEffect(() => {
    if (!isActive || runtimeMode !== 'embedded' || spiceState !== 'connected' || viewOnly) return;
    const id = requestAnimationFrame(() => {
      spiceRef.current?.focusCanvas();
    });
    return () => cancelAnimationFrame(id);
  }, [isActive, runtimeMode, spiceState, viewOnly]);

  // Scoped Windows WH_KEYBOARD_LL hook forwarding Win / Win+R / Win+E / Win+D to focused SPICE canvas
  useEffect(() => {
    const shouldCapture = Boolean(
      isActive && runtimeMode === 'embedded' && spiceState === 'connected' && !viewOnly && canvasFocused
    );
    setRemoteKeyboardCapture(session.id, 'spice', shouldCapture);
    return () => {
      setRemoteKeyboardCapture(session.id, 'spice', false);
    };
  }, [session.id, isActive, runtimeMode, spiceState, viewOnly, canvasFocused]);

  useEffect(() => {
    if (runtimeMode !== 'embedded') return;
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<RemoteHookKeyPayload>('remote-hook-key', (ev) => {
      if (disposed || viewOnlyRef.current) return;
      const p = ev.payload;
      if (!p || p.session_id !== session.id || p.protocol !== 'spice') return;
      spiceRef.current?.sendAtScancode(p.scan_code, p.extended, p.down);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(ignoreNonFatal('SpiceEmbeddedView'));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [session.id, runtimeMode]);

  const handleFitGuestResolution = () => {
    if (!spiceRef.current || viewportSize.w < 320 || viewportSize.h < 240) return;
    if (spiceRef.current.resizeGuest(viewportSize.w, viewportSize.h)) {
      showToast(t('spice_fit_guest_res'));
    }
  };

  const handleSaveScreenshot = async () => {
    const dataUrl = spiceRef.current?.capturePngDataUrl();
    if (!dataUrl) return;
    try {
      const safeHost = (session.name || targetHost || 'spice').replace(/[^a-zA-Z0-9._-]/g, '_');
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const savedPath = await invoke<string | null>('save_base64_image_with_dialog', {
        defaultName: `spice_${safeHost}_${stamp}.png`,
        dataUrl,
        title: t('screenshot_save_title'),
      });
      if (savedPath) {
        showToast(t('screenshot_saved_toast', { path: savedPath }));
      }
    } catch (err: unknown) {
      setSpiceError(getErrorMessage(err));
    }
  };

  const handleAskAiWithScreen = () => {
    const dataUrl = spiceRef.current?.capturePngDataUrl();
    if (!dataUrl) return;
    const att: AiAttachment = {
      id: `spice-shot-${Date.now()}`,
      name: `spice-${targetHost}-${surfaceSize.w}x${surfaceSize.h}.png`,
      kind: 'image',
      content: dataUrl,
      sizeBytes: Math.round((dataUrl.length * 3) / 4),
      mimeType: 'image/png',
    };
    onOpenCopilot?.();
    requestCopilotAsk({
      prompt: t('vnc_ask_ai_default_prompt'),
      attachment: att,
      autoSend: false,
    });
  };

  const handleExportSpiceVv = async () => {
    if (exportingVvRef.current) return;
    exportingVvRef.current = true;
    try {
      const vv = await invoke<string>('generate_spice_vv_text', {
        options: {
          session_id: session.id,
          name: session.name || targetHost || 'SPICE',
          host: targetHost,
          port: session.port || (!session.spiceTlsPort ? targetPort : null),
          tls_port: session.spiceTlsPort || null,
          password: spiceRuntimePasswordRef.current || session.password || null,
          proxy: session.spiceProxy?.trim() || null,
          ca_cert: session.spiceCaCert || null,
          host_subject: session.spiceHostSubject || null,
          usb_redirect: session.spiceUsbRedirect ?? false,
          fullscreen: false,
          jump_host: null,
          jump_host_password: null,
          ssh_key_path: null,
          raw_vv_content: null,
        },
      });
      const res = await exportTextFileWithDialog({
        content: vv,
        defaultName: session.name || targetHost || 'spice_console',
        extension: 'vv',
        title: t('spice_export_vv'),
        filter: 'SPICE VirtViewer Config (*.vv)|*.vv|All Files (*.*)|*.*',
        mimeType: 'application/x-virt-viewer;charset=utf-8',
      });
      if (res.status === 'saved') {
        showToast(t('spice_export_vv_saved', { path: res.filePath || 'console.vv' }));
      } else if (res.status === 'error') {
        showToast(t('spice_export_vv_failed', { error: res.error }));
        reportNonFatalError('SpiceEmbeddedView', res.error);
      }
    } catch (nonFatalErr) {
      showToast(t('spice_export_vv_failed', { error: getErrorMessage(nonFatalErr) }));
      reportNonFatalError('SpiceEmbeddedView', nonFatalErr);
    } finally {
      exportingVvRef.current = false;
    }
  };

  const handleAiDiagnose = async () => {
    setAiDiagnosing(true);
    try {
      const diagContext = [
        'Protocol: SPICE',
        `Target: ${targetHost}:${targetPort}`,
        session.jumpHost ? `JumpHost: ${session.jumpHost}` : '',
        spiceError ? `Embedded SPICE Error: ${spiceError}` : '',
        externalError ? `External Client Error: ${externalError}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const kbCfg = getKbConfig();
      const sug = await invoke<AiSuggestion>('ask_ai', {
        prompt: 'Diagnose this SPICE remote desktop connection and provide a verification/fix command.',
        context: diagContext,
        apiKey: aiConfig.apiKey ? aiConfig.apiKey.trim() : null,
        baseUrl: aiConfig.baseUrl ? aiConfig.baseUrl.trim() : null,
        model: aiConfig.model ? aiConfig.model.trim() : null,
        systemPrompt: aiConfig.systemPrompt || null,
        environment: undefined,
        language: lang,
        toolsEnabled: true,
        kbSources: kbCfg.sources,
        kbEnabled: kbCfg.enabled,
        mcpServers: getSavedMcpServers(),
      });
      setAiAdvice(sug);
    } catch (err: unknown) {
      setSpiceError(getErrorMessage(err));
    } finally {
      setAiDiagnosing(false);
    }
  };

  // Web Console mode (only when user explicitly chose Web mode or configured a Web Gateway URL)
  if (runtimeMode === 'web') {
    return (
      <div
        className="w-full h-full flex flex-col overflow-hidden"
        style={{ backgroundColor: theme.terminal.background || '#0c1220' }}
      >
        <div className="h-9 px-2.5 border-b border-slate-800/90 bg-[#0a0f1c] flex items-center justify-between gap-2 text-xs shrink-0 overflow-hidden select-none">
          <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
            <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            <span className="font-semibold text-slate-200 truncate">{session.name}</span>
            {!isSplitMode && activeWebUrl && (
              <span className="font-mono text-[11px] text-slate-400 truncate max-w-md">{activeWebUrl}</span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onOpenCopilot?.()}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${isSplitMode ? 'w-6 px-0' : 'px-2'} rounded bg-indigo-600/25 hover:bg-indigo-600/40 border border-indigo-500/40 text-indigo-200 text-[11px] leading-none cursor-pointer whitespace-nowrap shrink-0`}
              title={t('copilot_toggle_btn')}
            >
              <Bot className="w-3.5 h-3.5 shrink-0" />
              {!isSplitMode && <span>{t('copilot_toggle_btn')}</span>}
            </button>
            <button
              type="button"
              onClick={() => setRuntimeMode('embedded')}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${isSplitMode ? 'w-6 px-0' : 'px-2'} rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-indigo-300 text-[11px] leading-none cursor-pointer whitespace-nowrap shrink-0`}
              title={t('spice_mode_embedded')}
            >
              <Monitor className="w-3.5 h-3.5 shrink-0" />
              {!isSplitMode && <span>{t('spice_mode_embedded')}</span>}
            </button>
            {onToggleTabFullscreen && (
              <button
                type="button"
                onClick={onToggleTabFullscreen}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isSplitMode && !isTabFullscreen ? 'w-6 px-0' : 'px-2'
                } rounded border text-[11px] leading-none cursor-pointer whitespace-nowrap shrink-0 ${
                  isTabFullscreen
                    ? 'bg-indigo-600/30 hover:bg-indigo-600/45 border-indigo-400/50 text-indigo-100'
                    : 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-300'
                }`}
                title={isTabFullscreen ? t('tab_exit_fullscreen_tip') : t('tab_fullscreen_tip')}
              >
                {isTabFullscreen ? (
                  <Minimize className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <Maximize className="w-3.5 h-3.5 shrink-0" />
                )}
                {(!isSplitMode || isTabFullscreen) && (
                  <span>{isTabFullscreen ? t('tab_exit_fullscreen') : t('tab_fullscreen')}</span>
                )}
              </button>
            )}
          </div>
        </div>
        {activeWebUrl.trim() ? (
          <iframe
            src={activeWebUrl}
            title={session.name}
            className="flex-1 w-full h-full border-0 bg-black"
            allow="clipboard-read; clipboard-write; fullscreen"
          />
        ) : (
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="max-w-md w-full p-6 rounded-2xl bg-[#0d1424] border border-slate-800 shadow-2xl space-y-4">
              <div className="text-sm font-semibold text-slate-100">{t('web_gateway_url_label')}</div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={webGatewayInput}
                  onChange={(e) => setWebGatewayInput(e.target.value)}
                  placeholder={t('web_gateway_url_placeholder')}
                  className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  disabled={!webGatewayInput.trim()}
                  onClick={() => setActiveWebUrl(webGatewayInput.trim())}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-45 text-white text-xs font-semibold cursor-pointer"
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>{t('web_gateway_open_btn')}</span>
                </button>
              </div>
              <button
                type="button"
                onClick={() => setRuntimeMode('embedded')}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs cursor-pointer"
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>{t('spice_mode_embedded')}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const isMedium = isSplitMode || (viewportSize.w > 0 && viewportSize.w < 1180);
  const isNarrow = isSplitMode || (viewportSize.w > 0 && viewportSize.w < 860);
  const isCompact = viewportSize.w > 0 && viewportSize.w < 540;
  const isUltraCompact = viewportSize.w > 0 && viewportSize.w < 380;
  const isConnectedNow =
    runtimeMode === 'embedded' ? spiceState === 'connected' : Boolean(activeExternalClient);
  const isConnectingNow =
    runtimeMode === 'embedded' ? spiceState === 'connecting' : isLaunchingExternal;

  const metaText = `${targetHost}:${targetPort}${
    surfaceSize.w > 0 && surfaceSize.h > 0 ? ` · ${surfaceSize.w}×${surfaceSize.h}` : ''
  }`;

  // Compute CSS transform scale so canvas fits crisply while preserving exact 1:1 local MouseEvent.offsetX/offsetY
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  let canvasScale = 1;
  if (surfaceSize.w > 0 && surfaceSize.h > 0) {
    if (scaleMode === 'fit') {
      if (viewportSize.w > 16 && viewportSize.h > 16) {
        canvasScale = Math.max(
          0.05,
          Math.min(viewportSize.w / surfaceSize.w, viewportSize.h / surfaceSize.h)
        );
      }
    } else {
      canvasScale = 1 / dpr;
    }
  }
  const scaledW = surfaceSize.w > 0 ? Math.max(1, Math.floor(surfaceSize.w * canvasScale)) : 0;
  const scaledH = surfaceSize.h > 0 ? Math.max(1, Math.floor(surfaceSize.h * canvasScale)) : 0;
  const hasVisibleSurface = runtimeMode === 'embedded' && spiceState === 'connected' && surfaceSize.w > 0;

  return (
    <div
      className="w-full h-full min-h-0 min-w-0 flex flex-col overflow-hidden select-none"
      style={{ backgroundColor: theme.terminal.background || '#090d16' }}
    >
      {/* Slim VNC/RDP-style SPICE Action Bar */}
      <div className="h-9 px-2.5 border-b border-slate-800/90 bg-[#0a0f1c] flex items-center justify-between gap-2 text-xs shrink-0 overflow-hidden">
        <div
          className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden"
          title={`${session.name} (${metaText})`}
        >
          <Monitor className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
          <span className="font-semibold text-slate-200 truncate min-w-0">{session.name}</span>
          {!isUltraCompact && (
            <span className="text-[11px] font-mono text-slate-400 truncate whitespace-nowrap min-w-0">
              ({metaText})
            </span>
          )}
          {viaTunnel && (
            <span
              className={`inline-flex items-center justify-center gap-1 h-6 ${
                isMedium ? 'w-6 px-0' : 'px-2'
              } rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-[11px] leading-none whitespace-nowrap shrink-0`}
              title={t('graphical_tunnel_active')}
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              {!isMedium && <span>{t('graphical_tunnel_active')}</span>}
            </span>
          )}
          {!isCompact && (
            <span
              className={`inline-flex items-center gap-1.5 h-6 px-2 rounded text-[11px] leading-none font-medium border shrink-0 whitespace-nowrap ${
                isConnectedNow
                  ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                  : isConnectingNow
                  ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                  : 'bg-slate-800/80 border-slate-700 text-slate-400'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  isConnectedNow
                    ? 'bg-emerald-400'
                    : isConnectingNow
                    ? 'bg-amber-400 animate-pulse'
                    : 'bg-slate-500'
                }`}
              />
              <span>
                {isConnectedNow
                  ? runtimeMode === 'embedded'
                    ? t('spice_embedded_connected')
                    : activeExternalClient || t('spice_active_window')
                  : isConnectingNow
                  ? t('spice_embedded_connecting')
                  : t('spice_embedded_disconnected')}
              </span>
            </span>
          )}
          {toast && !isCompact && (
            <span
              className="inline-flex items-center h-6 px-2 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[11px] leading-none whitespace-nowrap shrink-0 max-w-[260px] truncate"
              title={toast}
            >
              {toast}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0" data-spice-toolbar-actions>
          {runtimeMode === 'embedded' && (
            <>
              <button
                type="button"
                onClick={handleToggleCompression}
                disabled={!isConnectedNow}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isNarrow ? 'w-6 px-0' : 'px-2'
                } rounded border text-[11px] leading-none cursor-pointer disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 ${
                  compressionMode === 'auto'
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/25'
                    : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
                }`}
                title={t('spice_codec_toggle_tip')}
              >
                <Zap className="w-3.5 h-3.5 shrink-0" />
                {!isNarrow && (
                  <span>{compressionMode === 'auto' ? t('spice_codec_auto') : t('spice_codec_lz')}</span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setShowDiagnostics((v) => !v)}
                className={`inline-flex items-center justify-center h-6 w-6 rounded border text-[11px] leading-none cursor-pointer transition-colors shrink-0 ${
                  showDiagnostics
                    ? 'bg-sky-500/20 border-sky-500/50 text-sky-300'
                    : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
                }`}
                title={t('spice_diag_toggle_tip')}
              >
                <Activity className="w-3.5 h-3.5 shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => setViewOnly((v) => !v)}
                className={`inline-flex items-center justify-center h-6 w-6 rounded border text-[11px] leading-none cursor-pointer transition-colors shrink-0 ${
                  viewOnly
                    ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                    : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
                }`}
                title={t('vnc_view_only')}
              >
                <Eye className="w-3.5 h-3.5 shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => setScaleMode((m) => (m === 'fit' ? 'actual' : 'fit'))}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isMedium ? 'w-6 px-0' : 'px-2'
                } rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
                title={scaleMode === 'fit' ? t('vnc_scale_fit') : t('vnc_scale_actual')}
              >
                {scaleMode === 'fit' ? (
                  <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <Minimize2 className="w-3.5 h-3.5 shrink-0" />
                )}
                {!isMedium && <span>{scaleMode === 'fit' ? t('vnc_scale_fit') : t('vnc_scale_actual')}</span>}
              </button>

              {agentReady && isConnectedNow && (
                <button
                  type="button"
                  onClick={handleFitGuestResolution}
                  className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                    isMedium ? 'w-6 px-0' : 'px-2'
                  } rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-sky-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
                  title={t('spice_fit_guest_res_tip')}
                >
                  <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                  {!isMedium && <span>{t('spice_fit_guest_res')}</span>}
                </button>
              )}

              <button
                type="button"
                onClick={handleSendCtrlAltDel}
                disabled={!isConnectedNow || viewOnly}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isNarrow ? 'w-6 px-0' : 'px-2'
                } rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-rose-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
                title={t('vnc_send_cad')}
              >
                <Keyboard className="w-3.5 h-3.5 shrink-0" />
                {!isNarrow && <span>{t('vnc_send_cad')}</span>}
              </button>

              <button
                type="button"
                onClick={handleSendLockScreen}
                disabled={!isConnectedNow || viewOnly}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isNarrow ? 'w-6 px-0' : 'px-2'
                } rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-amber-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
                title={t('remote_lock_screen_tip')}
              >
                <Lock className="w-3.5 h-3.5 shrink-0" />
                {!isNarrow && <span>{t('remote_lock_screen')}</span>}
              </button>

              <button
                type="button"
                onClick={() => {
                  void syncHostClipboardToSpice(true);
                }}
                disabled={!isConnectedNow || viewOnly}
                className={`inline-flex items-center justify-center h-6 w-6 rounded border text-[11px] leading-none cursor-pointer disabled:opacity-40 transition-colors shrink-0 ${
                  clipboardReady
                    ? 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-sky-300'
                    : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-slate-400'
                }`}
                title={clipboardReady ? t('vnc_clipboard_sync') : t('spice_clipboard_no_agent')}
              >
                <Clipboard className="w-3.5 h-3.5 shrink-0" />
              </button>

              <button
                type="button"
                onClick={handleSaveScreenshot}
                disabled={!hasVisibleSurface}
                className="inline-flex items-center justify-center h-6 w-6 rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-slate-300 text-[11px] leading-none cursor-pointer transition-colors shrink-0"
                title={t('vnc_screenshot')}
              >
                <Camera className="w-3.5 h-3.5 shrink-0" />
              </button>

              <button
                type="button"
                onClick={handleAskAiWithScreen}
                disabled={!hasVisibleSurface}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isNarrow ? 'w-6 px-0' : 'px-2.5'
                } rounded bg-gradient-to-r from-indigo-600/30 to-sky-600/30 hover:from-indigo-600/50 hover:to-sky-600/50 disabled:opacity-40 border border-indigo-500/50 text-indigo-200 text-[11px] leading-none font-medium cursor-pointer transition-colors whitespace-nowrap shrink-0`}
                title={t('vnc_ask_ai_screen_tip')}
              >
                <Bot className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                {!isNarrow && <span>{t('vnc_ask_ai_screen')}</span>}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => {
              if (runtimeMode === 'embedded') {
                connectEmbeddedSpice();
              } else {
                handleLaunchExternal();
              }
            }}
            disabled={isConnectingNow}
            className={`inline-flex items-center justify-center gap-1.5 h-6 ${
              isMedium ? 'w-6 px-0' : 'px-2'
            } rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-200 text-[11px] leading-none transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0`}
            title={t('rdp_reconnect')}
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${isConnectingNow ? 'animate-spin text-indigo-400' : ''}`} />
            {!isMedium && <span>{t('rdp_reconnect')}</span>}
          </button>

          {runtimeMode === 'embedded' ? (
            <button
              type="button"
              onClick={async () => {
                await handleDisconnectEmbedded();
                setRuntimeMode('external');
              }}
              className="inline-flex items-center justify-center h-6 w-6 rounded bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-[11px] leading-none transition-colors cursor-pointer shrink-0"
              title={t('rdp_popout_external')}
            >
              <ExternalLink className="w-3.5 h-3.5 shrink-0" />
            </button>
          ) : (
            <button
              type="button"
              onClick={async () => {
                await handleDisconnectExternal();
                setRuntimeMode('embedded');
              }}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrow ? 'w-6 px-0' : 'px-2.5'
              } rounded bg-indigo-600/25 hover:bg-indigo-600/40 border border-indigo-500/40 text-indigo-200 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
              title={t('spice_mode_embedded')}
            >
              <Monitor className="w-3.5 h-3.5 shrink-0" />
              {!isNarrow && <span>{t('spice_mode_embedded')}</span>}
            </button>
          )}

          <button
            type="button"
            onClick={handleExportSpiceVv}
            className="inline-flex items-center justify-center h-6 w-6 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 text-[11px] leading-none transition-colors cursor-pointer shrink-0"
            title={t('spice_export_vv')}
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
          </button>

          {onToggleTabFullscreen && (
            <button
              type="button"
              onClick={onToggleTabFullscreen}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrow && !isTabFullscreen ? 'w-6 px-0' : 'px-2'
              } rounded border text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                isTabFullscreen
                  ? 'bg-indigo-600/30 hover:bg-indigo-600/45 border-indigo-400/50 text-indigo-100'
                  : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-slate-300'
              }`}
              title={isTabFullscreen ? t('tab_exit_fullscreen_tip') : t('tab_fullscreen_tip')}
            >
              {isTabFullscreen ? (
                <Minimize className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <Maximize className="w-3.5 h-3.5 shrink-0" />
              )}
              {(!isNarrow || isTabFullscreen) && (
                <span>{isTabFullscreen ? t('tab_exit_fullscreen') : t('tab_fullscreen')}</span>
              )}
            </button>
          )}

          {isConnectedNow && (
            <button
              type="button"
              onClick={() => {
                if (runtimeMode === 'embedded') {
                  handleDisconnectEmbedded();
                } else {
                  handleDisconnectExternal();
                }
              }}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrow ? 'w-6 px-0' : 'px-2'
              } rounded bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/40 text-rose-300 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
              title={t('rdp_disconnect')}
            >
              <PowerOff className="w-3.5 h-3.5 shrink-0" />
              {!isNarrow && <span>{t('rdp_disconnect')}</span>}
            </button>
          )}
        </div>
      </div>

      {/* Full-bleed Interactive SPICE Viewport */}
      <div
        ref={viewportRef}
        className={`flex-1 min-h-0 min-w-0 relative w-full h-full bg-[#070a12] ${
          scaleMode === 'fit' || !hasVisibleSurface
            ? 'flex items-center justify-center overflow-hidden'
            : 'overflow-auto grid place-items-center'
        }`}
      >
        {/* Persistent SPICE Canvas Mount Target (always mounted in embedded mode so SURFACE_CREATE attaches immediately) */}
        {runtimeMode === 'embedded' && (
          <div
            style={
              hasVisibleSurface
                ? {
                    width: `${scaledW}px`,
                    height: `${scaledH}px`,
                    position: 'relative',
                    overflow: 'hidden',
                    flexShrink: 0,
                  }
                : undefined
            }
            className={hasVisibleSurface ? 'bg-black shadow-2xl' : 'invisible pointer-events-none absolute w-0 h-0 overflow-hidden'}
          >
            <div
              id={screenId}
              style={
                hasVisibleSurface
                  ? {
                      width: `${surfaceSize.w}px`,
                      height: `${surfaceSize.h}px`,
                      transform: `scale(${canvasScale})`,
                      transformOrigin: 'top left',
                      imageRendering: scaleMode === 'actual' ? 'pixelated' : undefined,
                      touchAction: 'none',
                    }
                  : undefined
              }
            />
          </div>
        )}

        {/* Toggleable Live SPICE Protocol Diagnostics HUD */}
        {runtimeMode === 'embedded' && showDiagnostics && diagSnapshot && (
          <div className="absolute top-3 right-3 z-40 w-[24rem] max-w-[calc(100%-1.5rem)] rounded-xl bg-[#0a0f1c]/92 backdrop-blur-md border border-slate-700/80 shadow-2xl p-3 text-[11px] text-slate-200 space-y-2 select-text">
            <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-800/90">
              <div className="flex items-center gap-1.5 font-semibold text-sky-300">
                <Activity className="w-3.5 h-3.5 shrink-0" />
                <span>{t('spice_diag_title')}</span>
              </div>
              <button
                type="button"
                onClick={() => setShowDiagnostics(false)}
                className="p-0.5 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
                title={t('close')}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-[10.5px]">
              <span className="text-slate-400">{t('spice_diag_channels')}</span>
              <span className="text-right text-slate-200 truncate">
                M:{diagSnapshot.mainState} · D:{diagSnapshot.displayState} · I:{diagSnapshot.inputsState} · C:{diagSnapshot.cursorState}
              </span>

              <span className="text-slate-400">{t('spice_diag_mouse_mode')}</span>
              <span
                className={`text-right font-semibold ${
                  diagSnapshot.mouseMode === 'client'
                    ? 'text-emerald-300'
                    : diagSnapshot.mouseMode === 'server'
                    ? 'text-amber-300'
                    : 'text-slate-400'
                }`}
              >
                {diagSnapshot.mouseMode === 'client'
                  ? t('spice_diag_mouse_client')
                  : diagSnapshot.mouseMode === 'server'
                  ? t('spice_diag_mouse_server')
                  : t('spice_diag_mouse_unknown')}
              </span>

              <span className="text-slate-400">{t('spice_diag_input_tx')}</span>
              <span className="text-right text-slate-200">
                mv:{diagSnapshot.mouseMoveTx} · ack:{diagSnapshot.mouseAckRx} · q:{diagSnapshot.mouseInFlight} · clk:{diagSnapshot.mouseClickTx} · key:{diagSnapshot.keyTx}
              </span>

              <span className="text-slate-400">{t('spice_diag_last_pos')}</span>
              <span className="text-right text-slate-300">
                {diagSnapshot.lastMouseX !== null && diagSnapshot.lastMouseY !== null
                  ? `(${diagSnapshot.lastMouseX}, ${diagSnapshot.lastMouseY})`
                  : '—'}
              </span>

              <span className="text-slate-400">{t('spice_diag_display_codec')}</span>
              <span className="text-right text-slate-200">
                [{diagSnapshot.preferredCompression}] {diagSnapshot.fps}fps · GLZ:{diagSnapshot.framesGlz} JPG:{diagSnapshot.framesJpeg} LZ:{diagSnapshot.framesLz} HIT:{diagSnapshot.framesSurface} BMP:{diagSnapshot.framesBitmap} QUIC:{diagSnapshot.framesQuic} CP:{diagSnapshot.framesCopyBits}
              </span>

              <span className="text-slate-400">{t('spice_diag_decode_time')}</span>
              <span className="text-right text-slate-200">
                last {diagSnapshot.lastDecodeMs.toFixed(1)}ms · avg {diagSnapshot.avgDecodeMs.toFixed(1)}ms
              </span>

              <span className="text-slate-400">{t('spice_diag_link_wire')}</span>
              <span className="text-right text-slate-200">
                RTT {diagSnapshot.ackRttLastMs !== null ? `${Math.round(diagSnapshot.ackRttLastMs)}ms` : '—'}
                {diagSnapshot.ackRttMaxMs !== null ? ` (max ${Math.round(diagSnapshot.ackRttMaxMs)})` : ''} · {diagSnapshot.dispKbps} KB/s · Q:{diagSnapshot.pendingDraws}/{diagSnapshot.maxPendingDraws}
              </span>

              <span className="text-slate-400">{t('spice_diag_payload_ui')}</span>
              <span className="text-right text-slate-200">
                {diagSnapshot.framesGlz > 0
                  ? `GLZ ${diagSnapshot.avgGlzKb.toFixed(1)}KB · `
                  : ''}
                LZ {diagSnapshot.avgLzKb.toFixed(1)}KB · JPG {diagSnapshot.avgJpgKb.toFixed(1)}KB · VID:{diagSnapshot.framesMjpeg} · UI {Math.round(uiMaxGapMs)}ms
              </span>

              <span className="text-slate-400">{t('spice_diag_agent_clipboard')}</span>
              <span
                className={`text-right font-semibold ${
                  diagSnapshot.agentConnected && diagSnapshot.clipboardSupported
                    ? 'text-emerald-300'
                    : diagSnapshot.agentConnected
                    ? 'text-amber-300'
                    : 'text-slate-400'
                }`}
              >
                {diagSnapshot.agentConnected && diagSnapshot.clipboardSupported
                  ? t('spice_diag_agent_ready')
                  : diagSnapshot.agentConnected
                  ? t('spice_diag_agent_connected_no_clip')
                  : t('spice_diag_agent_offline')}
              </span>
            </div>

            {diagSnapshot.mouseMode === 'server' && (
              <div className="p-2 rounded-lg bg-amber-950/40 border border-amber-500/35 text-[10.5px] text-amber-200 leading-relaxed">
                {t('spice_diag_mouse_server_hint')}
              </div>
            )}

            {(diagSnapshot.inputsError || diagSnapshot.cursorError || diagSnapshot.lastWarning) && (
              <div className="p-2 rounded-lg bg-rose-950/40 border border-rose-500/35 text-[10.5px] font-mono text-rose-200 break-all">
                {t('spice_diag_warning')}: {[diagSnapshot.inputsError, diagSnapshot.cursorError, diagSnapshot.lastWarning].filter(Boolean).join(' | ')}
              </div>
            )}
          </div>
        )}

        {/* Embedded Connecting Spinner */}
        {runtimeMode === 'embedded' && (spiceState === 'connecting' || (spiceState === 'connected' && surfaceSize.w === 0)) && (
          <div className="flex flex-col items-center gap-3 text-slate-300 select-none">
            <Loader2 className="w-8 h-8 text-indigo-400 animate-spin" />
            <div className="text-xs font-medium">{t('spice_embedded_connecting')}</div>
            <div className="text-[11px] font-mono text-slate-500">
              {targetHost}:{targetPort}
              {session.jumpHost ? `  ⇄  ${session.jumpHost}` : ''}
            </div>
          </div>
        )}

        {/* Inline SSH Tunnel Password Prompt (in-memory only, identical to VNC/RDP) */}
        {!isConnectingNow && !isConnectedNow && tunnelNeedsPassword && (
          <div className="max-w-md w-full mx-4 p-6 rounded-2xl bg-[#0c1220] border border-slate-800/90 shadow-2xl text-center space-y-3">
            <form className="space-y-3" onSubmit={handleSubmitTunnelPassword}>
              <div className="w-10 h-10 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center mx-auto">
                <Lock className="w-5 h-5 text-sky-400" />
              </div>
              <div className="space-y-1">
                <div className="text-sm font-semibold text-slate-100">{t('tunnel_auth_title')}</div>
                <div className="text-xs text-slate-400">
                  {t('tunnel_auth_desc').replace('{host}', session.jumpHost || '')}
                </div>
              </div>
              {tunnelAuthError && (
                <div className="text-xs font-mono text-rose-300 bg-rose-950/30 border border-rose-800/40 rounded-lg p-2.5 break-all">
                  {tunnelAuthError}
                </div>
              )}
              <div className="relative">
                <input
                  ref={tunnelPasswordInputRef}
                  type={tunnelShowPassword ? 'text' : 'password'}
                  value={tunnelRuntimePassword}
                  onChange={(e) => setTunnelRuntimePassword(e.target.value)}
                  placeholder={t('tunnel_auth_placeholder')}
                  autoComplete="off"
                  className="w-full px-3 py-2 pr-9 rounded-lg bg-slate-950 border border-slate-800/90 focus:border-indigo-500/70 focus:outline-none text-xs font-mono text-slate-100 placeholder:text-slate-500"
                />
                <button
                  type="button"
                  onClick={() => setTunnelShowPassword((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                  tabIndex={-1}
                >
                  {tunnelShowPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <div className="flex items-center justify-center gap-2 pt-0.5">
                <button
                  type="submit"
                  disabled={!tunnelRuntimePassword}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold cursor-pointer transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{t('tunnel_auth_connect')}</span>
                </button>
              </div>
              <div className="text-[11px] text-slate-500">{t('tunnel_auth_not_saved_hint')}</div>
            </form>
          </div>
        )}

        {/* Inline SPICE Ticket/Password Prompt (mirrors VNC password card) */}
        {runtimeMode === 'embedded' &&
          spiceState === 'disconnected' &&
          !tunnelNeedsPassword &&
          spiceNeedsPassword && (
            <div className="max-w-md w-full mx-4 p-6 rounded-2xl bg-[#0c1220] border border-slate-800/90 shadow-2xl text-center space-y-3">
              <form className="space-y-3" onSubmit={handleSubmitSpicePassword}>
                <div className="w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center mx-auto">
                  <Lock className="w-5 h-5 text-indigo-400" />
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-semibold text-slate-100">{t('spice_password_title')}</div>
                  <div className="text-xs text-slate-400">{t('spice_password_desc')}</div>
                </div>
                {spiceError && (
                  <div className="text-xs font-mono text-rose-300 bg-rose-950/30 border border-rose-800/40 rounded-lg p-2.5 break-all">
                    {spiceError}
                  </div>
                )}
                <div className="relative">
                  <input
                    ref={spicePasswordInputRef}
                    type={spiceShowPassword ? 'text' : 'password'}
                    value={spiceRuntimePassword}
                    onChange={(e) => setSpiceRuntimePassword(e.target.value)}
                    placeholder={t('spice_password_placeholder')}
                    autoComplete="off"
                    className="w-full px-3 py-2 pr-9 rounded-lg bg-slate-950 border border-slate-800/90 focus:border-indigo-500/70 focus:outline-none text-xs font-mono text-slate-100 placeholder:text-slate-500"
                  />
                  <button
                    type="button"
                    onClick={() => setSpiceShowPassword((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                    tabIndex={-1}
                  >
                    {spiceShowPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <div className="flex items-center justify-center gap-2 pt-0.5">
                  <button
                    type="submit"
                    disabled={!spiceRuntimePassword}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold cursor-pointer transition-colors"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>{t('tunnel_auth_connect')}</span>
                  </button>
                </div>
              </form>
            </div>
          )}

        {/* Embedded Disconnected / Error Card */}
        {runtimeMode === 'embedded' &&
          spiceState === 'disconnected' &&
          !tunnelNeedsPassword &&
          !spiceNeedsPassword && (
            <div className="max-w-md w-full mx-4 p-6 rounded-2xl bg-[#0d1424] border border-slate-800 shadow-2xl text-center space-y-4">
              <div className="w-11 h-11 mx-auto rounded-xl bg-indigo-500/15 border border-indigo-500/35 flex items-center justify-center text-indigo-300">
                {spiceError ? <AlertTriangle className="w-5 h-5 text-amber-400" /> : <Monitor className="w-5 h-5" />}
              </div>
              <div>
                <h3 className="text-sm font-semibold text-slate-100">{t('spice_embedded_disconnected')}</h3>
                <p className="text-xs font-mono text-slate-400 mt-1">
                  {targetHost}:{targetPort}
                  {session.jumpHost ? `  ⇄  ${session.jumpHost}` : ''}
                </p>
              </div>
              {spiceError && (
                <div className="p-2.5 rounded-lg bg-rose-950/35 border border-rose-500/35 text-xs font-mono text-rose-300 break-all text-left">
                  {spiceError}
                </div>
              )}
              {spiceErrorKind === 'tls' && (
                <div className="p-2.5 rounded-lg bg-amber-950/30 border border-amber-500/35 text-xs text-amber-200 text-left leading-relaxed">
                  {t('spice_tls_hint')}
                </div>
              )}
              <div className="flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => connectEmbeddedSpice()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{t('rdp_reconnect')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRuntimeMode('external')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs cursor-pointer"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>{t('rdp_popout_external')}</span>
                </button>
                {session.webGatewayUrl && (
                  <button
                    type="button"
                    onClick={() => setRuntimeMode('web')}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 text-xs cursor-pointer"
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>{t('hybrid_mode_web')}</span>
                  </button>
                )}
                {aiConfig.enabled && (
                  <button
                    type="button"
                    onClick={handleAiDiagnose}
                    disabled={aiDiagnosing}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/35 text-indigo-300 text-xs cursor-pointer"
                  >
                    {aiDiagnosing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                    <span>{t('graphical_ai_diagnose_btn')}</span>
                  </button>
                )}
              </div>
              {aiAdvice && (
                <div className="p-3 rounded-xl bg-slate-950/80 border border-indigo-500/30 text-left text-xs text-slate-300 space-y-1">
                  <div className="font-semibold text-indigo-300">{aiAdvice.explanation}</div>
                  {aiAdvice.command && (
                    <code className="block p-1.5 rounded bg-black/50 text-cyan-300 font-mono text-[11px]">
                      {aiAdvice.command}
                    </code>
                  )}
                </div>
              )}
            </div>
          )}

        {/* External VirtViewer Mode Card (mirrors RDP external mode) */}
        {runtimeMode === 'external' && !tunnelNeedsPassword && (
          <div className="max-w-md w-full mx-4 p-6 rounded-2xl bg-[#0d1424] border border-slate-800 shadow-2xl text-center space-y-4">
            <div className="w-11 h-11 mx-auto rounded-xl bg-sky-500/15 border border-sky-500/35 flex items-center justify-center text-sky-300">
              <ExternalLink className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                {activeExternalClient ? t('spice_active_window') : t('spice_mode_external')}
              </h3>
              <p className="text-xs font-mono text-slate-400 mt-1">
                {activeExternalClient || `${targetHost}:${targetPort}`}
              </p>
            </div>
            {externalError && (
              <div className="p-2.5 rounded-lg bg-rose-950/35 border border-rose-500/35 text-xs font-mono text-rose-300 break-all text-left">
                {externalError}
              </div>
            )}
            <div className="flex items-center justify-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => handleLaunchExternal()}
                disabled={isLaunchingExternal}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
              >
                {isLaunchingExternal ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                <span>{t('rdp_reconnect')}</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  await handleDisconnectExternal();
                  setRuntimeMode('embedded');
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs cursor-pointer"
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>{t('spice_mode_embedded')}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
