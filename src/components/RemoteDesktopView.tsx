import React, { useState, useEffect, useRef, useCallback, Suspense, lazy } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import {
  Monitor,
  Play,
  RefreshCw,
  Download,
  Upload,
  Camera,
  Clipboard,
  ShieldCheck,
  Sparkles,
  ExternalLink,
  Maximize,
  Minimize,
  Maximize2,
  Minimize2,
  PowerOff,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Keyboard,
  Eye,
  EyeOff,
  Lock,
  Usb,
  Network,
  Bot,
  Globe,
  Copy,
} from 'lucide-react';
import { Session, AiConfig, AiSuggestion, AiAttachment } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { getKbConfig, getSavedMcpServers } from '../utils/aiEcosystem';
import { getErrorMessage, ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import { exportTextFileWithDialog } from '../utils/exportTextFile';
import { requestCopilotAsk } from '../utils/copilotBridge';
import { readHostClipboardText, writeHostClipboardText } from '../utils/systemClipboard';
import {
  RemoteHookKeyPayload,
  setRemoteKeyboardCapture,
  vkToX11Keysym,
} from '../utils/remoteKeyboard';

const SpiceEmbeddedView = lazy(() =>
  import('./SpiceEmbeddedView').then((m) => ({ default: m.SpiceEmbeddedView }))
);

interface RemoteDesktopViewProps {
  session: Session;
  aiConfig: AiConfig;
  isActive?: boolean;
  isSplitMode?: boolean;
  isTabFullscreen?: boolean;
  onToggleTabFullscreen?: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onOpenCopilot?: () => void;
}

interface VncInitPayload {
  width: number;
  height: number;
  desktop_name: string;
  protocol_version: string;
  via_tunnel: boolean;
}

interface VncCursorPayload {
  data_url?: string | null;
  hot_x: number;
  hot_y: number;
}

interface ProtocolProbeResult {
  reachable: boolean;
  latency_ms: number;
  protocol_detail: string;
  security_mode: string;
  server_version?: string | null;
  via_tunnel: boolean;
  warning?: string | null;
}

interface DetectedClients {
  rdp_clients: string[];
  vnc_clients: string[];
  spice_clients: string[];
}

interface ExternalLaunchResult {
  client_used: string;
  pid: number;
  via_tunnel: boolean;
  local_endpoint: string;
}

/**
 * Translates DOM KeyboardEvent into X11 Keysym required by RFC 6143 VNC KeyEvent.
 */
function domKeyToX11Keysym(e: React.KeyboardEvent): number | null {
  switch (e.key) {
    case 'Backspace':
      return 0xff08;
    case 'Tab':
      return 0xff09;
    case 'Enter':
      return 0xff0d;
    case 'Escape':
      return 0xff1b;
    case 'Insert':
      return 0xff63;
    case 'Delete':
      return 0xffff;
    case 'Home':
      return 0xff50;
    case 'End':
      return 0xff57;
    case 'PageUp':
      return 0xff55;
    case 'PageDown':
      return 0xff56;
    case 'ArrowLeft':
      return 0xff51;
    case 'ArrowUp':
      return 0xff52;
    case 'ArrowRight':
      return 0xff53;
    case 'ArrowDown':
      return 0xff54;
    case 'Shift':
      return e.location === 2 ? 0xffe2 : 0xffe1;
    case 'Control':
      return e.location === 2 ? 0xffe4 : 0xffe3;
    case 'Alt':
      return e.location === 2 ? 0xffea : 0xffe9;
    case 'Meta':
      return e.location === 2 ? 0xffec : 0xffeb;
    case 'CapsLock':
      return 0xffe5;
    case 'F1':
      return 0xffbe;
    case 'F2':
      return 0xffbf;
    case 'F3':
      return 0xffc0;
    case 'F4':
      return 0xffc1;
    case 'F5':
      return 0xffc2;
    case 'F6':
      return 0xffc3;
    case 'F7':
      return 0xffc4;
    case 'F8':
      return 0xffc5;
    case 'F9':
      return 0xffc6;
    case 'F10':
      return 0xffc7;
    case 'F11':
      return 0xffc8;
    case 'F12':
      return 0xffc9;
    default:
      break;
  }

  if (e.key.length === 1) {
    const cp = e.key.codePointAt(0) ?? 0;
    if (cp >= 0x20 && cp <= 0xff) {
      return cp;
    }
    if (cp > 0xff) {
      return 0x01000000 | cp;
    }
  }

  // Fallback when Windows/macOS IME reports e.key === 'Process' during Ctrl/Alt/Meta shortcuts
  if ((e.ctrlKey || e.altKey || e.metaKey) && e.code) {
    if (e.code.startsWith('Key') && e.code.length === 4) {
      const ch = e.code.charCodeAt(3);
      if (ch >= 65 && ch <= 90) {
        return e.shiftKey ? ch : ch + 32;
      }
    }
    if (e.code.startsWith('Digit') && e.code.length === 6) {
      const ch = e.code.charCodeAt(5);
      if (ch >= 48 && ch <= 57) {
        return ch;
      }
    }
  }
  return null;
}

export const RemoteDesktopView: React.FC<RemoteDesktopViewProps> = (props) => {
  if (props.session.type === 'spice') {
    return (
      <Suspense
        fallback={
          <div className="w-full h-full flex items-center justify-center bg-[#090d16]">
            <Loader2 className="w-7 h-7 text-indigo-400 animate-spin" />
          </div>
        }
      >
        <SpiceEmbeddedView
          session={props.session}
          aiConfig={props.aiConfig}
          isActive={props.isActive}
          isSplitMode={props.isSplitMode}
          isTabFullscreen={props.isTabFullscreen}
          onToggleTabFullscreen={props.onToggleTabFullscreen}
          onUpdateSessionStatus={props.onUpdateSessionStatus}
          onOpenCopilot={props.onOpenCopilot}
        />
      </Suspense>
    );
  }
  return <VncRdpDesktopView {...props} />;
};

const VncRdpDesktopView: React.FC<RemoteDesktopViewProps> = ({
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
  const tRef = useRef(t);
  tRef.current = t;
  const { theme } = useTheme();

  // VNC live canvas state (backing 1:1 framebuffer canvas + HiDPI crisp display canvas)
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fbCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const vncContainerRef = useRef<HTMLDivElement>(null);
  const vncViewportRef = useRef<HTMLDivElement>(null);
  const buttonMaskRef = useRef<number>(0);
  const pendingMoveRef = useRef<{ x: number; y: number; mask: number } | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const renderRafRef = useRef<number | null>(null);
  const lastRequestedVncSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const [vncViewportSize, setVncViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [vncConnected, setVncConnected] = useState<boolean>(false);
  const [vncConnecting, setVncConnecting] = useState<boolean>(false);
  const [vncInfo, setVncInfo] = useState<VncInitPayload | null>(null);
  const [vncSupportsResize, setVncSupportsResize] = useState<boolean>(false);
  const [vncCursorCss, setVncCursorCss] = useState<string>('default');
  const [vncError, setVncError] = useState<string | null>(null);
  const [vncNeedsPassword, setVncNeedsPassword] = useState<boolean>(false);
  const [vncRuntimePassword, setVncRuntimePassword] = useState<string>('');
  const vncRuntimePasswordRef = useRef<string>('');
  const [vncShowPassword, setVncShowPassword] = useState<boolean>(false);
  const vncPasswordInputRef = useRef<HTMLInputElement>(null);
  // Independent runtime in-memory SSH tunnel password state (shared by VNC / RDP / SPICE)
  const [tunnelNeedsPassword, setTunnelNeedsPassword] = useState<boolean>(false);
  const [tunnelRuntimePassword, setTunnelRuntimePassword] = useState<string>('');
  const tunnelRuntimePasswordRef = useRef<string>('');
  const [tunnelShowPassword, setTunnelShowPassword] = useState<boolean>(false);
  const [tunnelAuthError, setTunnelAuthError] = useState<string | null>(null);
  const tunnelPasswordInputRef = useRef<HTMLInputElement>(null);
  const pendingTunnelActionRef = useRef<
    'vnc' | 'rdp_embedded' | 'rdp_external' | 'spice_external' | 'probe' | 'ws_bridge' | null
  >(null);
  const [vncScaleMode, setVncScaleMode] = useState<'fit' | 'actual'>(session.vncScaling || 'fit');
  const vncScaleModeRef = useRef<'fit' | 'actual'>(vncScaleMode);
  vncScaleModeRef.current = vncScaleMode;
  const vncViewportSizeRef = useRef<{ w: number; h: number }>(vncViewportSize);
  vncViewportSizeRef.current = vncViewportSize;
  const [vncViewOnly, setVncViewOnly] = useState<boolean>(Boolean(session.vncViewOnly));
  const [vncCanvasFocused, setVncCanvasFocused] = useState<boolean>(false);
  const [clipboardBanner, setClipboardBanner] = useState<string | null>(null);
  const lastSyncedVncClipRef = useRef<string>('');
  const vncKeyChainRef = useRef<Promise<void>>(Promise.resolve());
  const [rdpCapturing, setRdpCapturing] = useState<boolean>(false);
  const [rdpSaveDialogOpen, setRdpSaveDialogOpen] = useState<boolean>(false);
  const [rdpToast, setRdpToast] = useState<string | null>(null);
  const [mcpGuiLease, setMcpGuiLease] = useState<{
    active: boolean;
    expiresAtMs: number;
    clientHint: string;
  } | null>(null);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let active = true;
    listen<{ session_id: string; active: boolean; expires_at_ms: number; client_hint: string }>(
      'mcp-gui-control-state',
      (evt) => {
        if (!active || !evt.payload || evt.payload.session_id !== session.id) return;
        if (evt.payload.active) {
          setMcpGuiLease({
            active: true,
            expiresAtMs: evt.payload.expires_at_ms,
            clientHint: evt.payload.client_hint || 'MCP Agent',
          });
        } else {
          setMcpGuiLease(null);
        }
      }
    )
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(ignoreNonFatal('RemoteDesktopView'));
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [session.id]);

  useEffect(() => {
    if (!mcpGuiLease?.active || !mcpGuiLease.expiresAtMs) return;
    const remaining = mcpGuiLease.expiresAtMs - Date.now();
    if (remaining <= 0) {
      setMcpGuiLease(null);
      return;
    }
    if (remaining > 2_147_483_647) return;
    const timer = window.setTimeout(() => setMcpGuiLease(null), remaining + 200);
    return () => window.clearTimeout(timer);
  }, [mcpGuiLease]);

  const handleEmergencyStopMcpGui = () => {
    setMcpGuiLease(null);
    invoke('revoke_mcp_gui_control', { sessionId: session.id }).catch(
      ignoreNonFatal('RemoteDesktopView')
    );
  };

  // Hybrid Render Mode & Local RFC 6455 WS-to-TCP Bridge state (RDP & SPICE)
  const [hybridMode, setHybridMode] = useState<'native' | 'web'>(
    session.rdpDisplayMode === 'web' || session.webGatewayUrl ? 'web' : 'native'
  );
  const [webGatewayInput, setWebGatewayInput] = useState<string>(session.webGatewayUrl || '');
  const [activeWebUrl, setActiveWebUrl] = useState<string>(session.webGatewayUrl || '');
  const [wsBridge, setWsBridge] = useState<{
    ws_url: string;
    local_port: number;
    via_tunnel: boolean;
  } | null>(null);
  const [wsBridgeLoading, setWsBridgeLoading] = useState<boolean>(false);

  // RDP & SPICE workbench state
  const [probeLoading, setProbeLoading] = useState<boolean>(false);
  const [probeResult, setProbeResult] = useState<ProtocolProbeResult | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [detectedClients, setDetectedClients] = useState<DetectedClients | null>(null);
  const [activeExternalClient, setActiveExternalClient] = useState<string | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [isLaunching, setIsLaunching] = useState<boolean>(false);

  // Editable runtime RDP options (configured in Session Editor; kept in sync with session prop)
  const initialRdpMode: 'embedded' | 'external' | 'web' =
    session.rdpDisplayMode || (session.webGatewayUrl ? 'web' : 'embedded');
  const [rdpRuntimeMode, setRdpRuntimeMode] = useState<'embedded' | 'external' | 'web'>(initialRdpMode);
  const rdpResolution = session.rdpResolution || 'smart';
  const rdpClipboard = session.rdpClipboard ?? true;
  const rdpAudio = session.rdpAudio ?? 0;
  const rdpDrives = session.rdpDrives ?? false;

  useEffect(() => {
    if (session.type !== 'rdp') return;
    const nextMode: 'embedded' | 'external' | 'web' =
      session.rdpDisplayMode || (session.webGatewayUrl ? 'web' : 'embedded');
    setRdpRuntimeMode(nextMode);
    if (nextMode === 'web') {
      setHybridMode('web');
    }
  }, [session.id, session.type, session.rdpDisplayMode, session.webGatewayUrl]);

  // Native Embedded RDP (Windows MsTscAx child HWND hosted inside tab viewport)
  const rdpViewportRef = useRef<HTMLDivElement>(null);
  const rdpConnectStartedAtRef = useRef<number>(0);
  const [rdpEmbeddedState, setRdpEmbeddedState] = useState<'idle' | 'connecting' | 'connected' | 'disconnected'>('idle');
  const [rdpEmbeddedEngine, setRdpEmbeddedEngine] = useState<string | null>(null);
  const [rdpEmbeddedError, setRdpEmbeddedError] = useState<string | null>(null);
  const [isModalObscured, setIsModalObscured] = useState<boolean>(false);

  // Editable runtime SPICE options
  const [spiceHost, setSpiceHost] = useState<string>(session.host || '127.0.0.1');
  const [spicePort, setSpicePort] = useState<string>(String(session.port || 5900));
  const [spiceTlsPort, setSpiceTlsPort] = useState<string>(
    session.spiceTlsPort ? String(session.spiceTlsPort) : ''
  );
  const [spiceProxy, setSpiceProxy] = useState<string>(session.spiceProxy || '');
  const [spicePassword, setSpicePassword] = useState<string>(session.password || '');
  const [spiceUsb, setSpiceUsb] = useState<boolean>(session.spiceUsbRedirect ?? false);
  const [spiceRawVv, setSpiceRawVv] = useState<string>(session.spiceRawVv || '');
  const [vvNotice, setVvNotice] = useState<string | null>(null);

  // AI troubleshooting card state
  const [aiDiagnosing, setAiDiagnosing] = useState<boolean>(false);
  const [aiAdvice, setAiAdvice] = useState<AiSuggestion | null>(null);

  const vvFileInputRef = useRef<HTMLInputElement>(null);

  const onStatusRef = useRef(onUpdateSessionStatus);
  onStatusRef.current = onUpdateSessionStatus;
  const pendingBlitRectsRef = useRef<Array<[number, number, number, number]> | null>(null);

  // Blit 1:1 offscreen VNC framebuffer to HiDPI physical-pixel display canvas for maximum sharpness.
  // When 1:1 physical pixel mapping is active and only dirty sub-rectangles changed, copy ONLY those
  // dirty regions instead of redrawing the entire 1080p/2K display canvas every animation frame!
  const blitVncToDisplay = useCallback(() => {
    renderRafRef.current = null;
    const fb = fbCanvasRef.current;
    const display = canvasRef.current;
    if (!fb || !display || !fb.width || !fb.height) return;

    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const vp = vncViewportSizeRef.current;
    let cssW = fb.width / dpr;
    let cssH = fb.height / dpr;

    if (vncScaleModeRef.current === 'fit' && vp.w > 16 && vp.h > 16) {
      if (Math.abs(fb.width - vp.w * dpr) <= 6 && Math.abs(fb.height - vp.h * dpr) <= 6) {
        cssW = Math.min(vp.w, fb.width / dpr);
        cssH = Math.min(vp.h, fb.height / dpr);
      } else {
        const scale = Math.min(vp.w / fb.width, vp.h / fb.height);
        cssW = Math.max(1, Math.floor(fb.width * scale));
        cssH = Math.max(1, Math.floor(fb.height * scale));
      }
    }

    const physW = Math.max(1, Math.round(cssW * dpr));
    const physH = Math.max(1, Math.round(cssH * dpr));
    const canvasResized = display.width !== physW || display.height !== physH;
    if (canvasResized) {
      display.width = physW;
      display.height = physH;
    }

    const ctx = display.getContext('2d', { alpha: false });
    if (!ctx) return;

    const dirtyRects = pendingBlitRectsRef.current;
    pendingBlitRectsRef.current = [];

    const isExact1to1 = physW === fb.width && physH === fb.height;
    ctx.imageSmoothingEnabled = !isExact1to1;
    if (!isExact1to1 && 'imageSmoothingQuality' in ctx) {
      ctx.imageSmoothingQuality = 'high';
    }

    if (isExact1to1 && !canvasResized && dirtyRects && dirtyRects.length > 0) {
      for (const [rx, ry, rw, rh] of dirtyRects) {
        if (rw > 0 && rh > 0) {
          ctx.drawImage(fb, rx, ry, rw, rh, rx, ry, rw, rh);
        }
      }
    } else {
      ctx.drawImage(fb, 0, 0, fb.width, fb.height, 0, 0, physW, physH);
    }
  }, []);

  const scheduleVncBlit = useCallback((fullRedraw: boolean = false) => {
    if (fullRedraw) {
      pendingBlitRectsRef.current = null;
    }
    if (renderRafRef.current === null) {
      renderRafRef.current = requestAnimationFrame(blitVncToDisplay);
    }
  }, [blitVncToDisplay]);

  // Re-blit crisply when scale mode or viewport size changes
  useEffect(() => {
    if (session.type === 'vnc' && vncConnected) {
      scheduleVncBlit(true);
    }
  }, [session.type, vncConnected, vncScaleMode, vncViewportSize.w, vncViewportSize.h, scheduleVncBlit]);

  // Dynamically resize remote VNC framebuffer to exact 1:1 physical viewport pixels (zero blur, zero scrollbars)
  useEffect(() => {
    if (session.type !== 'vnc' || !vncConnected || !vncSupportsResize || vncScaleMode !== 'fit') return;
    if (vncViewportSize.w < 320 || vncViewportSize.h < 240) return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const targetW = Math.max(640, Math.min(3840, Math.floor((vncViewportSize.w * dpr) / 2) * 2));
    const targetH = Math.max(480, Math.min(2160, Math.floor((vncViewportSize.h * dpr) / 2) * 2));
    const curW = vncInfo?.width || 0;
    const curH = vncInfo?.height || 0;
    if (
      (Math.abs(targetW - curW) <= 4 && Math.abs(targetH - curH) <= 4) ||
      (Math.abs(targetW - lastRequestedVncSizeRef.current.w) <= 4 &&
        Math.abs(targetH - lastRequestedVncSizeRef.current.h) <= 4)
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      lastRequestedVncSizeRef.current = { w: targetW, h: targetH };
      invoke('vnc_set_desktop_size', {
        sessionId: session.id,
        width: targetW,
        height: targetH,
      }).catch(ignoreNonFatal('RemoteDesktopView'));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [session.id, session.type, vncConnected, vncSupportsResize, vncScaleMode, vncViewportSize.w, vncViewportSize.h, vncInfo?.width, vncInfo?.height]);

  // Auto-focus runtime password input whenever VNC or SSH tunnel authentication prompt appears
  useEffect(() => {
    if (tunnelNeedsPassword) {
      const id = requestAnimationFrame(() => {
        tunnelPasswordInputRef.current?.focus();
      });
      return () => cancelAnimationFrame(id);
    }
    if (session.type === 'vnc' && vncNeedsPassword && !vncConnecting && !vncConnected) {
      const id = requestAnimationFrame(() => {
        vncPasswordInputRef.current?.focus();
      });
      return () => cancelAnimationFrame(id);
    }
  }, [session.type, tunnelNeedsPassword, vncNeedsPassword, vncConnecting, vncConnected]);

  // Clear temporary in-memory VNC and SSH tunnel passwords when switching sessions or reconnecting fresh
  useEffect(() => {
    vncRuntimePasswordRef.current = '';
    setVncRuntimePassword('');
    setVncNeedsPassword(false);
    setVncShowPassword(false);
    tunnelRuntimePasswordRef.current = '';
    setTunnelRuntimePassword('');
    setTunnelNeedsPassword(false);
    setTunnelShowPassword(false);
    setTunnelAuthError(null);
    pendingTunnelActionRef.current = null;
  }, [session.id, session.connectNonce]);

  const formatGraphicalError = useCallback(
    (msg: string) =>
      msg.includes('SSH_TUNNEL_2FA_REQUIRED') ? t('tunnel_2fa_required_error') : msg,
    [t]
  );

  const handleTunnelAuthError = useCallback(
    (
      msg: string,
      action: 'vnc' | 'rdp_embedded' | 'rdp_external' | 'spice_external' | 'probe' | 'ws_bridge'
    ): boolean => {
      if (msg.includes('SSH_TUNNEL_2FA_REQUIRED')) return false;
      const isRequired = msg.includes('SSH_TUNNEL_AUTH_REQUIRED');
      const isFailed = msg.includes('SSH_TUNNEL_AUTH_FAILED');
      if (!isRequired && !isFailed) return false;
      tunnelRuntimePasswordRef.current = '';
      setTunnelRuntimePassword('');
      setTunnelNeedsPassword(true);
      setTunnelAuthError(
        isFailed ? msg.replace(/^SSH_TUNNEL_AUTH_FAILED:\s*/i, '') : null
      );
      pendingTunnelActionRef.current = action;
      onStatusRef.current?.(isFailed ? 'error' : 'disconnected');
      return true;
    },
    []
  );

  // Connect Pure-Rust VNC RFB session (supports in-memory runtime VNC & SSH tunnel passwords)
  const connectVnc = useCallback(async (passwordOverride?: string, tunnelPasswordOverride?: string, allowEmptyPassword: boolean = false) => {
    if (session.type !== 'vnc') return;

    const effectivePassword =
      passwordOverride !== undefined
        ? passwordOverride
        : vncRuntimePasswordRef.current || session.password || '';
    const effectiveTunnelPassword =
      tunnelPasswordOverride !== undefined
        ? tunnelPasswordOverride
        : tunnelRuntimePasswordRef.current || session.jumpHostPassword || '';

    // Avoid sending unauthenticated probe connections to TigerVNC/Xvnc when no VNC password is
    // saved (which increments TigerVNC's "Too many security failures" IP blacklist counter).
    if (!effectivePassword && !allowEmptyPassword) {
      const needsTunnelPrompt =
        Boolean(session.jumpHost?.trim()) &&
        !effectiveTunnelPassword &&
        session.jumpHostAuthType !== 'key' &&
        !session.keyPath?.trim() &&
        tunnelPasswordOverride === undefined;
      if (needsTunnelPrompt) {
        setTunnelNeedsPassword(true);
        setTunnelAuthError(null);
        setVncNeedsPassword(false);
        setVncError(null);
        pendingTunnelActionRef.current = 'vnc';
        setVncConnected(false);
        setVncConnecting(false);
        onStatusRef.current?.('disconnected');
        return;
      }
      setTunnelNeedsPassword(false);
      setTunnelAuthError(null);
      setVncNeedsPassword(true);
      setVncError(null);
      setVncConnected(false);
      setVncConnecting(false);
      onStatusRef.current?.('disconnected');
      return;
    }

    setVncConnecting(true);
    setVncError(null);
    setTunnelAuthError(null);
    setVncSupportsResize(false);
    setVncCursorCss('default');
    lastRequestedVncSizeRef.current = { w: 0, h: 0 };
    setAiAdvice(null);
    onStatusRef.current?.('connecting');

    try {
      const initRes = await invoke<VncInitPayload>('connect_vnc_session', {
        options: {
          session_id: session.id,
          host: session.host || '127.0.0.1',
          port: session.port || 5900,
          password: effectivePassword ? effectivePassword : null,
          view_only: vncViewOnly,
          jump_host: session.jumpHost || null,
          jump_host_password: effectiveTunnelPassword ? effectiveTunnelPassword : null,
          jump_host_totp_entry_id: session.jumpHostTotpEntryId || null,
          ssh_key_path: session.keyPath || null,
        },
      });
      setVncInfo(initRes);
      setVncNeedsPassword(false);
      setTunnelNeedsPassword(false);
      setVncConnected(true);
      onStatusRef.current?.('connected');

      if (!fbCanvasRef.current) {
        fbCanvasRef.current = document.createElement('canvas');
      }
      fbCanvasRef.current.width = initRes.width;
      fbCanvasRef.current.height = initRes.height;
      const fbCtx = fbCanvasRef.current.getContext('2d', { alpha: false });
      if (fbCtx) {
        fbCtx.fillStyle = '#0c1220';
        fbCtx.fillRect(0, 0, initRes.width, initRes.height);
      }
      scheduleVncBlit(true);
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (handleTunnelAuthError(msg, 'vnc')) {
        setVncConnected(false);
        return;
      }
      const isPasswordRequired = /requires a password/i.test(msg);
      const isAuthFailed = /authentication failed/i.test(msg);
      if (isPasswordRequired || isAuthFailed) {
        setTunnelNeedsPassword(false);
        setVncNeedsPassword(true);
        vncRuntimePasswordRef.current = '';
        setVncRuntimePassword('');
        setVncError(isAuthFailed ? msg : null);
        setVncConnected(false);
        onStatusRef.current?.(isAuthFailed ? 'error' : 'disconnected');
      } else {
        setVncError(formatGraphicalError(msg));
        setVncConnected(false);
        onStatusRef.current?.('error');
      }
    } finally {
      setVncConnecting(false);
    }
  }, [session.id, session.type, session.host, session.port, session.password, session.jumpHost, session.jumpHostAuthType, session.jumpHostPassword, session.jumpHostTotpEntryId, session.keyPath, vncViewOnly, scheduleVncBlit, handleTunnelAuthError, formatGraphicalError]);

  const scheduleVncBlitRef = useRef(scheduleVncBlit);
  scheduleVncBlitRef.current = scheduleVncBlit;
  const connectVncRef = useRef(connectVnc);
  connectVncRef.current = connectVnc;

  // Setup VNC event listeners & lifecycle (zero-Base64 raw binary pull IPC + hardware RichCursor)
  useEffect(() => {
    if (session.type !== 'vnc') return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    let pulling = false;
    let needsAnotherPull = false;

    const pullLatestFrame = async () => {
      if (pulling || disposed) {
        needsAnotherPull = true;
        return;
      }
      pulling = true;
      try {
        do {
          needsAnotherPull = false;
          const rawResp = await invoke<ArrayBuffer | Uint8Array | number[]>('vnc_pull_frame', {
            sessionId: session.id,
          });
          if (disposed || !rawResp) break;
          const bytes =
            rawResp instanceof ArrayBuffer
              ? new Uint8Array(rawResp)
              : rawResp instanceof Uint8Array
              ? rawResp
              : new Uint8Array(rawResp);
          if (bytes.byteLength < 8) break;

          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const fbW = view.getUint16(0, true);
          const fbH = view.getUint16(2, true);
          const isV2 = view.getUint16(6, true) === 0x5632;
          const flags = isV2 ? view.getUint8(4) : bytes.byteLength >= 16 ? view.getUint8(12) : 0;
          const supportsResize = (flags & 1) !== 0;
          const resized = (flags & 2) !== 0;

          if (supportsResize) {
            setVncSupportsResize(true);
          }

          if (!fbCanvasRef.current) {
            fbCanvasRef.current = document.createElement('canvas');
          }
          const fb = fbCanvasRef.current;
          let fbResized = false;
          if (fbW > 0 && fbH > 0 && (fb.width !== fbW || fb.height !== fbH)) {
            fbResized = true;
            const oldCtx = fb.getContext('2d', { alpha: false });
            const snap =
              fb.width > 0 && fb.height > 0 && oldCtx ? oldCtx.getImageData(0, 0, fb.width, fb.height) : null;
            fb.width = fbW;
            fb.height = fbH;
            const nextCtx = fb.getContext('2d', { alpha: false });
            if (nextCtx) {
              nextCtx.fillStyle = '#0c1220';
              nextCtx.fillRect(0, 0, fbW, fbH);
              if (snap) nextCtx.putImageData(snap, 0, 0);
            }
          }
          if (resized && fbW > 0 && fbH > 0) {
            setVncInfo((prev) =>
              prev && (prev.width !== fbW || prev.height !== fbH) ? { ...prev, width: fbW, height: fbH } : prev
            );
          }

          const fbCtx = fb.getContext('2d', { alpha: false });
          if (isV2 && fbCtx) {
            const rectCount = view.getUint8(5);
            let offset = 8;
            for (let r = 0; r < rectCount; r++) {
              if (offset + 8 > bytes.byteLength) break;
              const dx = view.getUint16(offset, true);
              const dy = view.getUint16(offset + 2, true);
              const dw = view.getUint16(offset + 4, true);
              const dh = view.getUint16(offset + 6, true);
              offset += 8;
              const pixelBytes = dw * dh * 4;
              if (dw > 0 && dh > 0 && offset + pixelBytes <= bytes.byteLength) {
                const rgbaView =
                  bytes.buffer instanceof ArrayBuffer
                    ? new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + offset, pixelBytes)
                    : new Uint8ClampedArray(bytes.slice(offset, offset + pixelBytes).buffer);
                fbCtx.putImageData(new ImageData(rgbaView, dw, dh), dx, dy);
                if (pendingBlitRectsRef.current !== null) {
                  pendingBlitRectsRef.current.push([dx, dy, dw, dh]);
                }
              }
              offset += pixelBytes;
            }
          } else if (!isV2 && bytes.byteLength >= 16 && fbCtx) {
            const dx = view.getUint16(4, true);
            const dy = view.getUint16(6, true);
            const dw = view.getUint16(8, true);
            const dh = view.getUint16(10, true);
            const pixelBytes = dw * dh * 4;
            if (dw > 0 && dh > 0 && bytes.byteLength >= 16 + pixelBytes) {
              const rgbaView =
                bytes.buffer instanceof ArrayBuffer
                  ? new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + 16, pixelBytes)
                  : new Uint8ClampedArray(bytes.slice(16, 16 + pixelBytes).buffer);
              fbCtx.putImageData(new ImageData(rgbaView, dw, dh), dx, dy);
              if (pendingBlitRectsRef.current !== null) {
                pendingBlitRectsRef.current.push([dx, dy, dw, dh]);
              }
            }
          }
          scheduleVncBlitRef.current(fbResized || resized);
        } while (needsAnotherPull && !disposed);
      } catch (nonFatalErr) {
        reportNonFatalError('RemoteDesktopView', nonFatalErr);
      } finally {
        pulling = false;
      }
    };

    const setup = async () => {
      const [uDirty, uCursor, uClip, uClosed] = await Promise.all([
        listen(`vnc-dirty-${session.id}`, () => {
          if (!disposed) {
            pullLatestFrame();
          }
        }),
        listen<VncCursorPayload>(`vnc-cursor-${session.id}`, (ev) => {
          if (disposed) return;
          const p = ev.payload;
          if (p?.data_url) {
            setVncCursorCss(`url("${p.data_url}") ${p.hot_x || 0} ${p.hot_y || 0}, default`);
          } else {
            setVncCursorCss('none');
          }
        }),
        listen<string>(`vnc-clipboard-${session.id}`, (ev) => {
          if (disposed || !ev.payload) return;
          lastSyncedVncClipRef.current = ev.payload;
          writeHostClipboardText(ev.payload)
            .then((ok) => {
              if (ok && !disposed) {
                setClipboardBanner(tRef.current('spice_clipboard_received'));
                setTimeout(() => setClipboardBanner(null), 1800);
              }
            })
            .catch(ignoreNonFatal('RemoteDesktopView'));
        }),
        listen<string>(`vnc-closed-${session.id}`, (ev) => {
          if (disposed) return;
          vncRuntimePasswordRef.current = '';
          setVncRuntimePassword('');
          tunnelRuntimePasswordRef.current = '';
          setTunnelRuntimePassword('');
          setVncConnected(false);
          setVncError(ev.payload || null);
          onStatusRef.current?.('disconnected');
        }),
      ]);

      // Guard against React StrictMode unmount during async listener registration so we
      // never leak listeners or open duplicate VNC/SSH connections simultaneously.
      if (disposed) {
        uDirty();
        uCursor();
        uClip();
        uClosed();
        return;
      }

      unlisteners.push(uDirty, uCursor, uClip, uClosed);
      await connectVncRef.current();
      if (!disposed) {
        pullLatestFrame();
      }
    };

    setup();

    return () => {
      disposed = true;
      if (renderRafRef.current !== null) {
        cancelAnimationFrame(renderRafRef.current);
        renderRafRef.current = null;
      }
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      unlisteners.forEach((u) => u());
      invoke('disconnect_vnc_session', { sessionId: session.id }).catch(ignoreNonFatal('RemoteDesktopView'));
    };
  }, [session.id, session.type, session.connectNonce]);

  // Run protocol probe & client detection for RDP and SPICE
  const runEndpointProbe = useCallback(async () => {
    if (session.type !== 'rdp' && session.type !== 'spice') return;
    setProbeLoading(true);
    setProbeError(null);

    try {
      const clients = await invoke<DetectedClients>('detect_graphical_protocol_clients');
      setDetectedClients(clients);
    } catch (nonFatalErr) {
      reportNonFatalError('RemoteDesktopView', nonFatalErr);
    }

    const effectiveTunnelPassword =
      tunnelRuntimePasswordRef.current || session.jumpHostPassword || null;

    try {
      if (session.type === 'rdp') {
        const res = await invoke<ProtocolProbeResult>('probe_rdp_endpoint', {
          host: session.host || '127.0.0.1',
          port: session.port || 3389,
          jumpHost: session.jumpHost || null,
          jumpHostPassword: effectiveTunnelPassword,
          jumpHostTotpEntryId: session.jumpHostTotpEntryId || null,
          password: null,
          sshKeyPath: session.keyPath || null,
        });
        setProbeResult(res);
        setTunnelNeedsPassword(false);
        onStatusRef.current?.(activeExternalClient ? 'connected' : 'disconnected');
      } else {
        const targetPort = Number(spicePort) || Number(spiceTlsPort) || 5900;
        const res = await invoke<ProtocolProbeResult>('probe_spice_endpoint', {
          host: spiceHost || '127.0.0.1',
          port: targetPort,
          proxy: spiceProxy.trim() || null,
          jumpHost: session.jumpHost || null,
          jumpHostPassword: effectiveTunnelPassword,
          jumpHostTotpEntryId: session.jumpHostTotpEntryId || null,
          password: null,
          sshKeyPath: session.keyPath || null,
        });
        setProbeResult(res);
        setTunnelNeedsPassword(false);
        onStatusRef.current?.(activeExternalClient ? 'connected' : 'disconnected');
      }
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (handleTunnelAuthError(msg, 'probe')) {
        setProbeResult(null);
        return;
      }
      setProbeError(formatGraphicalError(msg));
      setProbeResult(null);
      onStatusRef.current?.('error');
    } finally {
      setProbeLoading(false);
    }
  }, [session.type, session.host, session.port, session.jumpHost, session.jumpHostPassword, session.jumpHostTotpEntryId, session.keyPath, spiceHost, spicePort, spiceTlsPort, spiceProxy, activeExternalClient, handleTunnelAuthError, formatGraphicalError]);

  const runEndpointProbeRef = useRef(runEndpointProbe);
  runEndpointProbeRef.current = runEndpointProbe;

  useEffect(() => {
    if (session.type === 'spice') {
      runEndpointProbeRef.current();
    }
  }, [session.id, session.type, session.connectNonce]);

  // Helper to measure exact physical client coordinates of the in-tab RDP viewport for Win32 SetWindowPos
  const measureRdpBounds = useCallback(() => {
    const el = rdpViewportRef.current;
    const dpr = window.devicePixelRatio || 1;
    const scale_factor = Math.round(dpr * 100);
    if (!el) {
      return { x: 0, y: 0, width: 0, height: 0, scale_factor };
    }
    const rect = el.getBoundingClientRect();
    return {
      x: Math.round(rect.left * dpr),
      y: Math.round(rect.top * dpr),
      width: Math.max(0, Math.round(rect.width * dpr)),
      height: Math.max(0, Math.round(rect.height * dpr)),
      scale_factor,
    };
  }, []);

  const connectEmbeddedRdp = useCallback(async () => {
    if (session.type !== 'rdp') return;
    setRdpEmbeddedState('connecting');
    setRdpEmbeddedError(null);
    setLaunchError(null);
    rdpConnectStartedAtRef.current = Date.now();
    onStatusRef.current?.('connecting');

    // Wait one animation frame so layout & viewport bounds are fully measured
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    const bounds = measureRdpBounds();
    const safeBounds = {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(640, bounds.width),
      height: Math.max(480, bounds.height),
    };

    const effectiveTunnelPassword =
      tunnelRuntimePasswordRef.current || session.jumpHostPassword || null;

    try {
      const res = await invoke<{
        embedded: boolean;
        engine: string;
        via_tunnel: boolean;
        local_endpoint: string;
      }>('connect_embedded_rdp', {
        options: {
          session_id: session.id,
          name: session.name,
          host: session.host || '127.0.0.1',
          port: session.port || 3389,
          user: session.user || null,
          password: session.password || null,
          resolution: rdpResolution,
          clipboard: rdpClipboard,
          audio_mode: rdpAudio,
          redirect_drives: rdpDrives,
          jump_host: session.jumpHost || null,
          jump_host_password: effectiveTunnelPassword,
          jump_host_totp_entry_id: session.jumpHostTotpEntryId || null,
          ssh_key_path: session.keyPath || null,
        },
        bounds: safeBounds,
      });
      setRdpEmbeddedEngine(res.engine);
      setTunnelNeedsPassword(false);
      // Connect() is asynchronous; keep 'connecting' until MsTscAx.Connected reports 1
      setRdpEmbeddedState('connecting');
      onStatusRef.current?.('connecting');
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (msg.includes('EMBEDDED_RDP_UNSUPPORTED')) {
        // Cross-platform graceful fallback on macOS/Linux -> launch native external client
        setRdpRuntimeMode('external');
        setRdpEmbeddedState('disconnected');
        return;
      }
      if (handleTunnelAuthError(msg, 'rdp_embedded')) {
        setRdpEmbeddedState('disconnected');
        return;
      }
      setRdpEmbeddedError(formatGraphicalError(msg));
      setRdpEmbeddedState('disconnected');
      onStatusRef.current?.('error');
    }
  }, [
    session.id,
    session.name,
    session.type,
    session.host,
    session.port,
    session.user,
    session.password,
    session.jumpHost,
    session.jumpHostPassword,
    session.jumpHostTotpEntryId,
    session.keyPath,
    rdpResolution,
    rdpClipboard,
    rdpAudio,
    rdpDrives,
    measureRdpBounds,
    handleTunnelAuthError,
    formatGraphicalError,
  ]);

  const handleDisconnectEmbeddedRdp = useCallback(async () => {
    await invoke('disconnect_embedded_rdp', { sessionId: session.id }).catch(ignoreNonFatal('RemoteDesktopView'));
    setRdpEmbeddedState('disconnected');
    setRdpEmbeddedEngine(null);
    onStatusRef.current?.('disconnected');
  }, [session.id]);

  // Detect any React modal backdrop or floating menu so the native Win32 RDP HWND never covers dialogs
  useEffect(() => {
    if (session.type !== 'rdp' || rdpRuntimeMode !== 'embedded') return;
    const checkModalPresence = () => {
      const hasBackdrop = Boolean(
        document.querySelector('.fixed.inset-0, [data-rdp-obscure="true"]')
      );
      setIsModalObscured(hasBackdrop);
    };
    checkModalPresence();
    const observer = new MutationObserver(checkModalPresence);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'data-rdp-obscure'],
    });
    return () => observer.disconnect();
  }, [session.type, rdpRuntimeMode]);

  const connectEmbeddedRdpRef = useRef(connectEmbeddedRdp);
  connectEmbeddedRdpRef.current = connectEmbeddedRdp;
  const handleLaunchRdpRef = useRef<() => Promise<void> | void>(() => {});

  // Auto-connect RDP immediately when opened (guarded against React StrictMode double-mount)
  useEffect(() => {
    if (session.type !== 'rdp') return;
    let cancelled = false;
    if (rdpRuntimeMode === 'embedded') {
      const rafId = requestAnimationFrame(() => {
        if (!cancelled) {
          connectEmbeddedRdpRef.current();
        }
      });
      return () => {
        cancelled = true;
        cancelAnimationFrame(rafId);
        invoke('disconnect_embedded_rdp', { sessionId: session.id }).catch(ignoreNonFatal('RemoteDesktopView'));
      };
    }
    if (rdpRuntimeMode === 'external') {
      const rafId = requestAnimationFrame(() => {
        if (!cancelled) {
          handleLaunchRdpRef.current();
        }
      });
      return () => {
        cancelled = true;
        cancelAnimationFrame(rafId);
      };
    }
  }, [session.id, session.type, session.connectNonce, rdpRuntimeMode]);

  // Track inner VNC viewport dimensions (`clientWidth` / `clientHeight`) so 'fit' mode never overflows or spawns scrollbars
  useEffect(() => {
    if (session.type !== 'vnc') return;
    const el = vncViewportRef.current;
    if (!el) return;
    const updateSize = () => {
      const w = Math.floor(el.clientWidth);
      const h = Math.floor(el.clientHeight);
      setVncViewportSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    window.addEventListener('resize', updateSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, [session.id, session.type, vncScaleMode]);

  // Keep native Win32 RDP child HWND synchronized with viewport rect, tab focus, sidebar/copilot resize, and modals
  useEffect(() => {
    if (session.type !== 'rdp' || rdpRuntimeMode !== 'embedded') return;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let connectedSyncTimer: ReturnType<typeof setTimeout> | null = null;

    const pushBounds = (applyDisplay: boolean, forceDisplay = false) => {
      const bounds = measureRdpBounds();
      const visible =
        isActive &&
        !isModalObscured &&
        !rdpSaveDialogOpen &&
        (rdpEmbeddedState === 'connected' || rdpEmbeddedState === 'connecting') &&
        bounds.width >= 40 &&
        bounds.height >= 40;
      invoke('update_embedded_rdp_bounds', {
        sessionId: session.id,
        bounds,
        visible,
        applyDisplay,
        forceDisplay,
      }).catch(ignoreNonFatal('RemoteDesktopView'));
    };

    const syncBounds = () => {
      pushBounds(false, false);
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        pushBounds(true, false);
      }, 260);
    };

    syncBounds();
    if (rdpEmbeddedState === 'connected' && isActive && !isModalObscured && !rdpSaveDialogOpen) {
      connectedSyncTimer = setTimeout(() => {
        pushBounds(true, false);
      }, 450);
    }

    const ro = new ResizeObserver(syncBounds);
    if (rdpViewportRef.current) {
      ro.observe(rdpViewportRef.current);
    }
    ro.observe(document.documentElement);
    window.addEventListener('resize', syncBounds);
    window.addEventListener('transitionend', syncBounds);
    return () => {
      if (settleTimer) clearTimeout(settleTimer);
      if (connectedSyncTimer) clearTimeout(connectedSyncTimer);
      ro.disconnect();
      window.removeEventListener('resize', syncBounds);
      window.removeEventListener('transitionend', syncBounds);
    };
  }, [session.id, session.type, rdpRuntimeMode, isActive, isModalObscured, rdpSaveDialogOpen, rdpEmbeddedState, measureRdpBounds]);

  const handleFitRdpDisplay = useCallback(() => {
    if (session.type !== 'rdp' || rdpRuntimeMode !== 'embedded') return;
    const bounds = measureRdpBounds();
    const visible =
      isActive &&
      !isModalObscured &&
      !rdpSaveDialogOpen &&
      (rdpEmbeddedState === 'connected' || rdpEmbeddedState === 'connecting') &&
      bounds.width >= 40 &&
      bounds.height >= 40;
    invoke('update_embedded_rdp_bounds', {
      sessionId: session.id,
      bounds,
      visible,
      applyDisplay: true,
      forceDisplay: true,
    }).catch(ignoreNonFatal('RemoteDesktopView'));
  }, [session.id, session.type, rdpRuntimeMode, isActive, isModalObscured, rdpSaveDialogOpen, rdpEmbeddedState, measureRdpBounds]);

  // Re-sync native RDP HWND & dynamic desktop display size when toggling tab fullscreen
  useEffect(() => {
    if (session.type !== 'rdp' || rdpRuntimeMode !== 'embedded' || rdpEmbeddedState !== 'connected' || !isActive) {
      return;
    }
    const t1 = setTimeout(() => handleFitRdpDisplay(), 90);
    const t2 = setTimeout(() => handleFitRdpDisplay(), 320);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [isTabFullscreen, session.type, rdpRuntimeMode, rdpEmbeddedState, isActive, handleFitRdpDisplay]);

  const handleSendRdpAction = useCallback(
    async (action: 'ctrl_alt_del' | 'lock_screen') => {
      if (session.type !== 'rdp' || rdpRuntimeMode !== 'embedded' || rdpEmbeddedState !== 'connected') {
        return;
      }
      try {
        await invoke('send_embedded_rdp_action', { sessionId: session.id, action });
        setRdpToast(action === 'ctrl_alt_del' ? t('rdp_action_sent_cad') : t('rdp_action_sent_lock'));
        setTimeout(() => setRdpToast(null), 2200);
      } catch (err: unknown) {
        setRdpToast(t('rdp_action_failed', { error: getErrorMessage(err) }));
        setTimeout(() => setRdpToast(null), 3500);
      }
    },
    [session.id, session.type, rdpRuntimeMode, rdpEmbeddedState, t]
  );

  const handleRdpScreenshot = useCallback(async () => {
    if (session.type !== 'rdp' || rdpRuntimeMode !== 'embedded' || rdpCapturing) return;
    setRdpCapturing(true);
    try {
      // Capture live RDP surface BEFORE opening native OS Save File dialog
      const dataUrl = await invoke<string>('capture_embedded_rdp_screenshot', {
        sessionId: session.id,
      });
      const safeHost = (session.host || 'remote').replace(/[^a-zA-Z0-9._-]/g, '_');
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const defaultName = `rdp_${safeHost}_${stamp}.png`;

      // Temporarily pause the owned Win32 RDP popup so the Save As dialog is never obscured
      setRdpSaveDialogOpen(true);
      try {
        const savedPath = await invoke<string | null>('save_base64_image_with_dialog', {
          defaultName,
          dataUrl,
          title: t('screenshot_save_title'),
        });
        if (savedPath) {
          setRdpToast(t('screenshot_saved_toast', { path: savedPath }));
          setTimeout(() => setRdpToast(null), 3500);
        }
      } finally {
        setRdpSaveDialogOpen(false);
      }
    } catch (err: unknown) {
      setRdpEmbeddedError(String(err));
    } finally {
      setRdpCapturing(false);
    }
  }, [session.id, session.type, session.host, rdpRuntimeMode, rdpCapturing, t]);

  const handleRdpAskAiWithScreen = useCallback(async () => {
    if (session.type !== 'rdp' || rdpRuntimeMode !== 'embedded' || rdpCapturing) return;
    setRdpCapturing(true);
    try {
      const dataUrl = await invoke<string>('capture_embedded_rdp_screenshot', {
        sessionId: session.id,
      });
      const att: AiAttachment = {
        id: `rdp-snap-${Date.now()}`,
        name: `rdp_${session.host || 'desktop'}_${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`,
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
    } catch (err: unknown) {
      setRdpEmbeddedError(String(err));
    } finally {
      setRdpCapturing(false);
    }
  }, [session.id, session.type, session.host, rdpRuntimeMode, rdpCapturing, onOpenCopilot, t]);

  // Poll embedded RDP connection state so remote logoff/disconnect updates tab status cleanly
  useEffect(() => {
    if (session.type !== 'rdp' || rdpRuntimeMode !== 'embedded') return;
    if (rdpEmbeddedState === 'disconnected' || rdpEmbeddedState === 'idle') return;
    const timer = setInterval(async () => {
      try {
        const st = await invoke<{
          active: boolean;
          state: string;
          disconnect_reason?: number | null;
          error_message?: string | null;
        }>('check_embedded_rdp_status', { sessionId: session.id });
        if (st.state === 'connected') {
          setRdpEmbeddedState('connected');
          setRdpEmbeddedError(null);
          onStatusRef.current?.('connected');
        } else if (st.state === 'connecting') {
          setRdpEmbeddedState('connecting');
          onStatusRef.current?.('connecting');
        } else if (Date.now() - rdpConnectStartedAtRef.current > 2500) {
          if (st.error_message) {
            setRdpEmbeddedError(st.error_message);
          }
          setRdpEmbeddedState('disconnected');
          onStatusRef.current?.('disconnected');
          invoke('update_embedded_rdp_bounds', {
            sessionId: session.id,
            bounds: { x: 0, y: 0, width: 0, height: 0 },
            visible: false,
          }).catch(ignoreNonFatal('RemoteDesktopView'));
        }
      } catch (nonFatalErr) {
        reportNonFatalError('RemoteDesktopView', nonFatalErr);
      }
    }, 800);
    return () => clearInterval(timer);
  }, [session.id, session.type, rdpRuntimeMode, rdpEmbeddedState]);

  // Poll external RDP / SPICE process lifecycle
  useEffect(() => {
    if (session.type !== 'rdp' && session.type !== 'spice') return;
    const timer = setInterval(async () => {
      try {
        const aliveClient = await invoke<string | null>('check_graphical_process_alive', {
          sessionId: session.id,
        });
        setActiveExternalClient(aliveClient);
        if (aliveClient) {
          onStatusRef.current?.('connected');
        }
      } catch (nonFatalErr) {
        reportNonFatalError('RemoteDesktopView', nonFatalErr);
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [session.id, session.type]);

  // VNC Canvas coordinate helper (maps CSS pointer coords onto exact native remote framebuffer dimensions)
  const mapPointerCoords = useCallback(
    (e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
      const cvs = canvasRef.current;
      const fbW = fbCanvasRef.current?.width || vncInfo?.width || 0;
      const fbH = fbCanvasRef.current?.height || vncInfo?.height || 0;
      if (!cvs || !fbW || !fbH) return null;
      const rect = cvs.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const x = Math.max(0, Math.min(fbW - 1, Math.floor(((e.clientX - rect.left) / rect.width) * fbW)));
      const y = Math.max(0, Math.min(fbH - 1, Math.floor(((e.clientY - rect.top) / rect.height) * fbH)));
      return { x, y };
    },
    [vncInfo?.width, vncInfo?.height]
  );

  const flushPendingPointerMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const pending = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (!pending) return;
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: pending.mask,
      x: pending.x,
      y: pending.y,
    }).catch(ignoreNonFatal('RemoteDesktopView'));
  }, [session.id]);

  // Safety cleanup if mouse button is released outside canvas during fast window drag
  useEffect(() => {
    if (session.type !== 'vnc') return;
    const onWinMouseUp = (e: MouseEvent) => {
      if (buttonMaskRef.current === 0) return;
      buttonMaskRef.current = 0;
      pendingMoveRef.current = null;
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      const coords = mapPointerCoords(e);
      if (coords && vncConnected && !vncViewOnly) {
        invoke('vnc_pointer_event', {
          sessionId: session.id,
          buttonMask: 0,
          x: coords.x,
          y: coords.y,
        }).catch(ignoreNonFatal('RemoteDesktopView'));
      }
    };
    window.addEventListener('mouseup', onWinMouseUp);
    return () => window.removeEventListener('mouseup', onWinMouseUp);
  }, [session.id, session.type, vncConnected, vncViewOnly, mapPointerCoords]);

  const syncHostClipboardToVnc = useCallback(
    async (force: boolean): Promise<boolean> => {
      if (!vncConnected || vncViewOnly) return false;
      try {
        const text = await readHostClipboardText();
        if (!text) return false;
        if (!force && text === lastSyncedVncClipRef.current) {
          return false;
        }
        lastSyncedVncClipRef.current = text;
        await invoke('vnc_client_cut_text', { sessionId: session.id, text });
        if (force) {
          setClipboardBanner(t('vnc_clipboard_sent'));
          setTimeout(() => setClipboardBanner(null), 2000);
        }
        return true;
      } catch (nonFatalErr) {
        if (force) {
          reportNonFatalError('RemoteDesktopView', nonFatalErr);
        }
        return false;
      }
    },
    [session.id, t, vncConnected, vncViewOnly]
  );

  // Automatically keep remote VNC clipboard synced whenever the host clipboard may have changed
  useEffect(() => {
    if (session.type !== 'vnc' || hybridMode !== 'native' || !vncConnected || vncViewOnly) return;
    if (isActive) {
      void syncHostClipboardToVnc(false);
    }
    const onWindowFocus = () => {
      if (isActive) {
        void syncHostClipboardToVnc(false);
      }
    };
    const onLocalCopyOrCut = () => {
      // Allow browser/OS copy to settle before reading host clipboard
      setTimeout(() => {
        void syncHostClipboardToVnc(false);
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
  }, [session.type, hybridMode, vncConnected, vncViewOnly, isActive, syncHostClipboardToVnc]);

  const handleVncMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    canvasRef.current?.focus();
    setVncCanvasFocused(true);
    if (!vncConnected || vncViewOnly) return;
    if (e.button === 2 || e.button === 1) {
      // Right-click (context menu Paste) or middle-click (X11 paste): push latest host clipboard first
      void syncHostClipboardToVnc(false);
    }
    flushPendingPointerMove();
    const coords = mapPointerCoords(e);
    if (!coords) return;
    const bit = e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0;
    buttonMaskRef.current |= bit;
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: buttonMaskRef.current,
      x: coords.x,
      y: coords.y,
    }).catch(ignoreNonFatal('RemoteDesktopView'));
  };

  const handleVncMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (!vncConnected || vncViewOnly) return;
    flushPendingPointerMove();
    const coords = mapPointerCoords(e);
    if (!coords) return;
    const bit = e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0;
    buttonMaskRef.current &= ~bit;
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: buttonMaskRef.current,
      x: coords.x,
      y: coords.y,
    }).catch(ignoreNonFatal('RemoteDesktopView'));
  };

  const handleVncMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!vncConnected || vncViewOnly) return;
    const coords = mapPointerCoords(e);
    if (!coords) return;
    // Coalesce high-frequency mousemove events to 1 IPC packet per animation frame (60fps)
    // so dragging terminal/desktop windows never floods the remote Xvnc event queue!
    pendingMoveRef.current = { x: coords.x, y: coords.y, mask: buttonMaskRef.current };
    if (moveRafRef.current === null) {
      moveRafRef.current = requestAnimationFrame(() => {
        moveRafRef.current = null;
        const p = pendingMoveRef.current;
        pendingMoveRef.current = null;
        if (!p) return;
        invoke('vnc_pointer_event', {
          sessionId: session.id,
          buttonMask: p.mask,
          x: p.x,
          y: p.y,
        }).catch(ignoreNonFatal('RemoteDesktopView'));
      });
    }
  };

  const handleVncWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!vncConnected || vncViewOnly) return;
    const coords = mapPointerCoords(e);
    if (!coords) return;
    const wheelBit = e.deltaY < 0 ? 8 : 16;
    const downMask = buttonMaskRef.current | wheelBit;
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: downMask,
      x: coords.x,
      y: coords.y,
    }).catch(ignoreNonFatal('RemoteDesktopView'));
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: buttonMaskRef.current,
      x: coords.x,
      y: coords.y,
    }).catch(ignoreNonFatal('RemoteDesktopView'));
  };

  const enqueueVncKeyEvent = useCallback(
    (down: boolean, keysym: number, syncBefore = false) => {
      vncKeyChainRef.current = vncKeyChainRef.current.then(async () => {
        if (syncBefore) {
          await syncHostClipboardToVnc(false);
        }
        await invoke('vnc_key_event', { sessionId: session.id, down, keysym }).catch(
          ignoreNonFatal('RemoteDesktopView')
        );
      });
    },
    [session.id, syncHostClipboardToVnc]
  );

  // Auto-focus VNC canvas when connected & active so keyboard & Win-key passthrough work immediately
  useEffect(() => {
    if (session.type !== 'vnc' || !isActive || !vncConnected || vncViewOnly) return;
    const id = requestAnimationFrame(() => {
      canvasRef.current?.focus();
      if (document.activeElement === canvasRef.current) {
        setVncCanvasFocused(true);
      }
    });
    const onWinFocus = () => {
      if (document.activeElement === canvasRef.current) {
        setVncCanvasFocused(true);
        setRemoteKeyboardCapture(session.id, 'vnc', true);
      }
    };
    window.addEventListener('focus', onWinFocus);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener('focus', onWinFocus);
    };
  }, [session.id, session.type, isActive, vncConnected, vncViewOnly]);

  // Scoped Windows WH_KEYBOARD_LL hook forwarding Win / Win+R / Win+E / Win+D to focused VNC canvas
  useEffect(() => {
    if (session.type !== 'vnc') return;
    const shouldCapture = Boolean(isActive && vncConnected && !vncViewOnly && vncCanvasFocused);
    setRemoteKeyboardCapture(session.id, 'vnc', shouldCapture);
    return () => {
      setRemoteKeyboardCapture(session.id, 'vnc', false);
    };
  }, [session.id, session.type, isActive, vncConnected, vncViewOnly, vncCanvasFocused]);

  useEffect(() => {
    if (session.type !== 'vnc') return;
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<RemoteHookKeyPayload>('remote-hook-key', (ev) => {
      if (disposed || !vncConnected || vncViewOnly) return;
      const p = ev.payload;
      if (!p || p.session_id !== session.id || p.protocol !== 'vnc') return;
      const sym = vkToX11Keysym(p.vk, p.shift);
      if (sym !== null) {
        enqueueVncKeyEvent(p.down, sym, false);
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(ignoreNonFatal('RemoteDesktopView'));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [session.id, session.type, vncConnected, vncViewOnly, enqueueVncKeyEvent]);

  const handleVncKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!vncConnected || vncViewOnly) return;
    e.preventDefault();
    e.stopPropagation();
    const sym = domKeyToX11Keysym(e);
    if (sym !== null) {
      const isPasteShortcut =
        (e.ctrlKey && !e.altKey && (e.code === 'KeyV' || e.key.toLowerCase() === 'v')) ||
        (e.shiftKey && !e.ctrlKey && !e.altKey && e.key === 'Insert');
      enqueueVncKeyEvent(true, sym, isPasteShortcut);
    }
  };

  const handleVncKeyUp = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!vncConnected || vncViewOnly) return;
    e.preventDefault();
    e.stopPropagation();
    const sym = domKeyToX11Keysym(e);
    if (sym !== null) {
      enqueueVncKeyEvent(false, sym, false);
    }
  };

  const handleSendCtrlAltDel = async () => {
    if (!vncConnected || vncViewOnly) return;
    const keys = [0xffe3, 0xffe9, 0xffff]; // Control_L, Alt_L, Delete
    for (const k of keys) {
      await invoke('vnc_key_event', { sessionId: session.id, down: true, keysym: k }).catch(ignoreNonFatal('RemoteDesktopView'));
    }
    for (const k of [...keys].reverse()) {
      await invoke('vnc_key_event', { sessionId: session.id, down: false, keysym: k }).catch(ignoreNonFatal('RemoteDesktopView'));
    }
  };

  const handleSendVncLockScreen = async () => {
    if (!vncConnected || vncViewOnly) return;
    // Super_L (0xFFEB) + 'l' (0x006C)
    const keys = [0xffeb, 0x006c];
    for (const k of keys) {
      await invoke('vnc_key_event', { sessionId: session.id, down: true, keysym: k }).catch(ignoreNonFatal('RemoteDesktopView'));
    }
    for (const k of [...keys].reverse()) {
      await invoke('vnc_key_event', { sessionId: session.id, down: false, keysym: k }).catch(ignoreNonFatal('RemoteDesktopView'));
    }
    setClipboardBanner(t('remote_lock_screen_sent'));
    setTimeout(() => setClipboardBanner(null), 2000);
  };

  const handleSyncClipboardToRemote = async () => {
    await syncHostClipboardToVnc(true);
  };

  const handleSaveScreenshot = async () => {
    const cvs = fbCanvasRef.current || canvasRef.current;
    if (!cvs) return;
    try {
      const dataUrl = cvs.toDataURL('image/png');
      const safeHost = (session.host || 'remote').replace(/[^a-zA-Z0-9._-]/g, '_');
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const savedPath = await invoke<string | null>('save_base64_image_with_dialog', {
        defaultName: `vnc_${safeHost}_${stamp}.png`,
        dataUrl,
        title: t('screenshot_save_title'),
      });
      if (savedPath) {
        setClipboardBanner(t('screenshot_saved_toast', { path: savedPath }));
        setTimeout(() => setClipboardBanner(null), 3500);
      }
    } catch (err: unknown) {
      setVncError(String(err));
    }
  };

  const handleAskAiWithScreen = () => {
    const cvs = fbCanvasRef.current || canvasRef.current;
    if (!cvs) return;
    const dataUrl = cvs.toDataURL('image/png');
    const att: AiAttachment = {
      id: `vnc-snap-${Date.now()}`,
      name: `vnc_${session.host || 'desktop'}_${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`,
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

  const handleStartWsBridge = async () => {
    setWsBridgeLoading(true);
    setLaunchError(null);
    const effectiveTunnelPassword =
      tunnelRuntimePasswordRef.current || session.jumpHostPassword || null;
    try {
      const targetHost = session.type === 'rdp' ? session.host || '127.0.0.1' : spiceHost || '127.0.0.1';
      const targetPort =
        session.type === 'rdp'
          ? session.port || 3389
          : Number(spicePort) || Number(spiceTlsPort) || 5900;
      const res = await invoke<{ ws_url: string; local_port: number; via_tunnel: boolean }>(
        'start_ws_tcp_bridge',
        {
          sessionId: session.id,
          host: targetHost,
          port: targetPort,
          proxy: session.type === 'spice' && spiceProxy.trim() ? spiceProxy.trim() : null,
          jumpHost: session.jumpHost || null,
          jumpHostPassword: effectiveTunnelPassword,
          jumpHostTotpEntryId: session.jumpHostTotpEntryId || null,
          password: null,
          sshKeyPath: session.keyPath || null,
        }
      );
      setWsBridge(res);
      setTunnelNeedsPassword(false);
      onStatusRef.current?.('connected');
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (handleTunnelAuthError(msg, 'ws_bridge')) {
        return;
      }
      setLaunchError(formatGraphicalError(msg));
    } finally {
      setWsBridgeLoading(false);
    }
  };

  const handleStopWsBridge = async () => {
    await invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(ignoreNonFatal('RemoteDesktopView'));
    setWsBridge(null);
  };

  useEffect(() => {
    return () => {
      invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(ignoreNonFatal('RemoteDesktopView'));
    };
  }, [session.id]);

  const handleLaunchRdp = async () => {
    setIsLaunching(true);
    setLaunchError(null);
    onStatusRef.current?.('connecting');
    const effectiveTunnelPassword =
      tunnelRuntimePasswordRef.current || session.jumpHostPassword || null;
    try {
      const res = await invoke<ExternalLaunchResult>('launch_rdp_session', {
        options: {
          session_id: session.id,
          name: session.name,
          host: session.host || '127.0.0.1',
          port: session.port || 3389,
          user: session.user || null,
          password: session.password || null,
          resolution: rdpResolution,
          clipboard: rdpClipboard,
          audio_mode: rdpAudio,
          redirect_drives: rdpDrives,
          jump_host: session.jumpHost || null,
          jump_host_password: effectiveTunnelPassword,
          jump_host_totp_entry_id: session.jumpHostTotpEntryId || null,
          ssh_key_path: session.keyPath || null,
        },
      });
      setActiveExternalClient(res.client_used);
      setTunnelNeedsPassword(false);
      onStatusRef.current?.('connected');
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (handleTunnelAuthError(msg, 'rdp_external')) {
        return;
      }
      setLaunchError(formatGraphicalError(msg));
      onStatusRef.current?.('error');
    } finally {
      setIsLaunching(false);
    }
  };
  handleLaunchRdpRef.current = handleLaunchRdp;

  const handleExportRdpFile = async () => {
    try {
      const content = await invoke<string>('generate_rdp_file_text', {
        options: {
          session_id: session.id,
          name: session.name,
          host: session.host || '127.0.0.1',
          port: session.port || 3389,
          user: session.user || null,
          password: null,
          resolution: rdpResolution,
          clipboard: rdpClipboard,
          audio_mode: rdpAudio,
          redirect_drives: rdpDrives,
          jump_host: null,
          ssh_key_path: null,
        },
      });
      const res = await exportTextFileWithDialog({
        content,
        defaultName: session.name || session.host || 'remote',
        extension: 'rdp',
        title: t('rdp_export_profile'),
        filter: 'Remote Desktop Profile (*.rdp)|*.rdp|All Files (*.*)|*.*',
        mimeType: 'application/x-rdp;charset=utf-8',
      });
      if (res.status === 'saved') {
        setRdpToast(t('rdp_export_profile_saved', { path: res.filePath || 'remote.rdp' }));
        setTimeout(() => setRdpToast(null), 3500);
      } else if (res.status === 'error') {
        setRdpToast(t('rdp_export_profile_failed', { error: res.error }));
        setTimeout(() => setRdpToast(null), 3500);
        reportNonFatalError('RemoteDesktopView', res.error);
      }
    } catch (nonFatalErr) {
      setRdpToast(t('rdp_export_profile_failed', { error: getErrorMessage(nonFatalErr) }));
      setTimeout(() => setRdpToast(null), 3500);
      reportNonFatalError('RemoteDesktopView', nonFatalErr);
    }
  };

  const handleImportVvFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const raw = String(reader.result || '');
      try {
        const parsed = await invoke<{
          host: string;
          port?: number | null;
          tls_port?: number | null;
          password?: string | null;
          proxy?: string | null;
        }>('parse_spice_vv_content', { content: raw });
        setSpiceRawVv(raw);
        setSpiceHost(parsed.host);
        if (parsed.port) setSpicePort(String(parsed.port));
        if (parsed.tls_port) setSpiceTlsPort(String(parsed.tls_port));
        if (parsed.password) setSpicePassword(parsed.password);
        if (parsed.proxy) setSpiceProxy(parsed.proxy);
        setVvNotice(t('spice_vv_imported'));
        setTimeout(() => setVvNotice(null), 3500);
      } catch (err: unknown) {
        setLaunchError(typeof err === 'string' ? err : String(err));
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleLaunchSpice = async () => {
    setIsLaunching(true);
    setLaunchError(null);
    onStatusRef.current?.('connecting');
    const effectiveTunnelPassword =
      tunnelRuntimePasswordRef.current || session.jumpHostPassword || null;
    try {
      const res = await invoke<ExternalLaunchResult>('launch_spice_session', {
        options: {
          session_id: session.id,
          name: session.name,
          host: spiceHost || '127.0.0.1',
          port: spicePort ? Number(spicePort) : null,
          tls_port: spiceTlsPort ? Number(spiceTlsPort) : null,
          password: spicePassword || null,
          proxy: spiceProxy.trim() || null,
          ca_cert: session.spiceCaCert || null,
          host_subject: session.spiceHostSubject || null,
          usb_redirect: spiceUsb,
          fullscreen: false,
          jump_host: session.jumpHost || null,
          jump_host_password: effectiveTunnelPassword,
          jump_host_totp_entry_id: session.jumpHostTotpEntryId || null,
          ssh_key_path: session.keyPath || null,
          raw_vv_content: spiceRawVv || null,
        },
      });
      setActiveExternalClient(res.client_used);
      setTunnelNeedsPassword(false);
      onStatusRef.current?.('connected');
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (handleTunnelAuthError(msg, 'spice_external')) {
        return;
      }
      setLaunchError(formatGraphicalError(msg));
      onStatusRef.current?.('error');
    } finally {
      setIsLaunching(false);
    }
  };

  const handleSubmitTunnelPassword = (e: React.FormEvent) => {
    e.preventDefault();
    const pw = tunnelRuntimePassword;
    if (!pw) return;
    tunnelRuntimePasswordRef.current = pw;
    setTunnelNeedsPassword(false);
    setTunnelAuthError(null);
    const action = pendingTunnelActionRef.current;
    pendingTunnelActionRef.current = null;
    if (action === 'vnc') {
      connectVnc(undefined, pw);
    } else if (action === 'rdp_embedded') {
      connectEmbeddedRdp();
    } else if (action === 'rdp_external') {
      handleLaunchRdp();
    } else if (action === 'spice_external') {
      handleLaunchSpice();
    } else if (action === 'probe') {
      runEndpointProbe();
    } else if (action === 'ws_bridge') {
      handleStartWsBridge();
    }
  };

  const handleExportSpiceVv = async () => {
    try {
      const vv = await invoke<string>('generate_spice_vv_text', {
        options: {
          session_id: session.id,
          name: session.name || spiceHost || 'SPICE',
          host: spiceHost || '127.0.0.1',
          port: spicePort ? Number(spicePort) : !spiceTlsPort ? 5900 : null,
          tls_port: spiceTlsPort ? Number(spiceTlsPort) : null,
          password: spicePassword || null,
          proxy: spiceProxy.trim() || null,
          ca_cert: session.spiceCaCert || null,
          host_subject: session.spiceHostSubject || null,
          usb_redirect: spiceUsb,
          fullscreen: false,
          jump_host: null,
          jump_host_password: null,
          ssh_key_path: null,
          raw_vv_content: null,
        },
      });
      const res = await exportTextFileWithDialog({
        content: vv,
        defaultName: session.name || spiceHost || 'spice_console',
        extension: 'vv',
        title: t('spice_export_vv'),
        filter: 'SPICE VirtViewer Config (*.vv)|*.vv|All Files (*.*)|*.*',
        mimeType: 'application/x-virt-viewer;charset=utf-8',
      });
      if (res.status === 'saved') {
        setRdpToast(t('spice_export_vv_saved', { path: res.filePath || 'console.vv' }));
        setTimeout(() => setRdpToast(null), 3500);
      } else if (res.status === 'error') {
        setRdpToast(t('spice_export_vv_failed', { error: res.error }));
        setTimeout(() => setRdpToast(null), 3500);
        reportNonFatalError('RemoteDesktopView', res.error);
      }
    } catch (nonFatalErr) {
      setRdpToast(t('spice_export_vv_failed', { error: getErrorMessage(nonFatalErr) }));
      setTimeout(() => setRdpToast(null), 3500);
      reportNonFatalError('RemoteDesktopView', nonFatalErr);
    }
  };

  const handleDisconnectExternal = async () => {
    await invoke('disconnect_graphical_session', { sessionId: session.id }).catch(ignoreNonFatal('RemoteDesktopView'));
    setActiveExternalClient(null);
    onStatusRef.current?.('disconnected');
  };

  const handleAiDiagnose = async () => {
    setAiDiagnosing(true);
    try {
      const diagContext = [
        `Protocol: ${session.type.toUpperCase()}`,
        `Target: ${session.host || spiceHost}:${session.port || spicePort}`,
        session.jumpHost ? `JumpHost: ${session.jumpHost}` : '',
        probeResult ? `Probe: ${JSON.stringify(probeResult)}` : '',
        probeError ? `Probe Error: ${probeError}` : '',
        vncError ? `VNC Error: ${vncError}` : '',
        launchError ? `Client Launch Error: ${launchError}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const kbCfg = getKbConfig();
      const sug = await invoke<AiSuggestion>('ask_ai', {
        prompt: `Diagnose this ${session.type.toUpperCase()} remote desktop connection and provide a verification/fix command on the local host.`,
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
      setLaunchError(typeof err === 'string' ? err : String(err));
    } finally {
      setAiDiagnosing(false);
    }
  };

  // ==========================================================================
  // Render 1: Built-in Interactive VNC Canvas Desktop
  // ==========================================================================
  if (session.type === 'vnc') {
    const isNarrowVnc = isSplitMode || (vncViewportSize.w > 0 && vncViewportSize.w < 860);
    const isCompactVnc = vncViewportSize.w > 0 && vncViewportSize.w < 540;
    const isUltraCompactVnc = vncViewportSize.w > 0 && vncViewportSize.w < 380;
    const vncMetaFull = `${session.host || '127.0.0.1'}:${session.port || 5900}${
      vncInfo ? ` · ${vncInfo.width}×${vncInfo.height} · ${vncInfo.protocol_version}` : ''
    }`;
    const vncMetaShort = `${session.host || '127.0.0.1'}:${session.port || 5900}${
      vncInfo ? ` · ${vncInfo.width}×${vncInfo.height}` : ''
    }`;

    return (
      <div
        ref={vncContainerRef}
        className="w-full h-full min-h-0 min-w-0 flex flex-col overflow-hidden select-none"
        style={{ backgroundColor: theme.terminal.background || '#0c1220' }}
      >
        {/* VNC Control Bar */}
        <div className="h-9 px-2.5 border-b border-slate-800/90 bg-[#0a0f1c] flex items-center justify-between gap-2 text-xs flex-shrink-0 overflow-hidden">
          <div
            className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden"
            title={`${vncInfo?.desktop_name || session.name} (${vncMetaFull})`}
          >
            <Monitor className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />
            <span className="font-semibold text-slate-200 truncate min-w-0">
              {vncInfo?.desktop_name || session.name}
            </span>
            {!isUltraCompactVnc && (
              <span className="text-[11px] font-mono text-slate-400 truncate whitespace-nowrap min-w-0">
                ({isCompactVnc ? vncMetaShort : vncMetaFull})
              </span>
            )}
            {vncInfo?.via_tunnel && (
              <span
                className={`inline-flex items-center justify-center gap-1 h-6 ${
                  isCompactVnc ? 'w-6 px-0' : 'px-2'
                } rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-[11px] leading-none whitespace-nowrap flex-shrink-0`}
                title={t('graphical_tunnel_active')}
              >
                <ShieldCheck className="w-3.5 h-3.5 flex-shrink-0" />
                {!isCompactVnc && <span>{t('graphical_tunnel_active')}</span>}
              </span>
            )}
            {clipboardBanner && !isCompactVnc && (
              <span className="inline-flex items-center h-6 px-2 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[11px] leading-none whitespace-nowrap flex-shrink-0">
                {clipboardBanner}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 flex-shrink-0">
            <button
              type="button"
              onClick={() => setVncViewOnly((v) => !v)}
              className={`inline-flex items-center justify-center h-6 w-6 rounded border text-[11px] leading-none cursor-pointer transition-colors shrink-0 ${
                vncViewOnly
                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
              }`}
              title={t('vnc_view_only')}
            >
              <Eye className="w-3.5 h-3.5 shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => setVncScaleMode((m) => (m === 'fit' ? 'actual' : 'fit'))}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrowVnc ? 'w-6 px-0' : 'px-2'
              } rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
              title={vncScaleMode === 'fit' ? t('vnc_scale_fit') : t('vnc_scale_actual')}
            >
              {vncScaleMode === 'fit' ? (
                <Maximize2 className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <Minimize2 className="w-3.5 h-3.5 shrink-0" />
              )}
              {!isNarrowVnc && <span>{vncScaleMode === 'fit' ? t('vnc_scale_fit') : t('vnc_scale_actual')}</span>}
            </button>

            <button
              type="button"
              onClick={handleSendCtrlAltDel}
              disabled={!vncConnected || vncViewOnly}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrowVnc ? 'w-6 px-0' : 'px-2'
              } rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-rose-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
              title={t('vnc_send_cad')}
            >
              <Keyboard className="w-3.5 h-3.5 shrink-0" />
              {!isNarrowVnc && <span>{t('vnc_send_cad')}</span>}
            </button>

            <button
              type="button"
              onClick={handleSendVncLockScreen}
              disabled={!vncConnected || vncViewOnly}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrowVnc ? 'w-6 px-0' : 'px-2'
              } rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-amber-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
              title={t('remote_lock_screen_tip')}
            >
              <Lock className="w-3.5 h-3.5 shrink-0" />
              {!isNarrowVnc && <span>{t('remote_lock_screen')}</span>}
            </button>

            <button
              type="button"
              onClick={handleSyncClipboardToRemote}
              disabled={!vncConnected || vncViewOnly}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrowVnc ? 'w-6 px-0' : 'px-2'
              } rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-slate-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
              title={t('vnc_clipboard_sync')}
            >
              <Clipboard className="w-3.5 h-3.5 shrink-0" />
              {!isNarrowVnc && <span>{t('vnc_clipboard_sync')}</span>}
            </button>

            <button
              type="button"
              onClick={handleSaveScreenshot}
              disabled={!vncConnected}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrowVnc ? 'w-6 px-0' : 'px-2'
              } rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-slate-300 text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0`}
              title={t('vnc_screenshot')}
            >
              <Camera className="w-3.5 h-3.5 shrink-0" />
              {!isNarrowVnc && <span>{t('vnc_screenshot')}</span>}
            </button>

            <button
              type="button"
              onClick={handleAskAiWithScreen}
              disabled={!vncConnected}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isNarrowVnc ? 'w-6 px-0' : 'px-2.5'
              } rounded bg-gradient-to-r from-indigo-600/30 to-sky-600/30 hover:from-indigo-600/50 hover:to-sky-600/50 disabled:opacity-40 border border-indigo-500/50 text-indigo-200 text-[11px] leading-none font-medium cursor-pointer transition-colors whitespace-nowrap shrink-0`}
              title={t('vnc_ask_ai_screen_tip')}
            >
              <Bot className="w-3.5 h-3.5 text-sky-300 shrink-0" />
              {!isNarrowVnc && <span>{t('vnc_ask_ai_screen')}</span>}
            </button>

            <button
              type="button"
              onClick={() => invoke('vnc_request_refresh', { sessionId: session.id }).catch(ignoreNonFatal('RemoteDesktopView'))}
              disabled={!vncConnected}
              className="inline-flex items-center justify-center h-6 w-6 rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-slate-300 transition-colors cursor-pointer shrink-0"
              title={t('vnc_refresh_screen')}
            >
              <RefreshCw className="w-3.5 h-3.5 shrink-0" />
            </button>

            <button
              type="button"
              onClick={() =>
                invoke('launch_external_vnc_session', {
                  sessionId: session.id,
                  host: session.host || '127.0.0.1',
                  port: session.port || 5900,
                }).catch((e) => setVncError(String(e)))
              }
              className="inline-flex items-center justify-center h-6 w-6 rounded bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 transition-colors cursor-pointer shrink-0"
              title={t('vnc_external_viewer')}
            >
              <ExternalLink className="w-3.5 h-3.5 shrink-0" />
            </button>

            {onToggleTabFullscreen && (
              <button
                type="button"
                onClick={onToggleTabFullscreen}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isNarrowVnc && !isTabFullscreen ? 'w-6 px-0' : 'px-2'
                } rounded border text-[11px] leading-none cursor-pointer transition-colors whitespace-nowrap shrink-0 ${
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
                {(!isNarrowVnc || isTabFullscreen) && (
                  <span>{isTabFullscreen ? t('tab_exit_fullscreen') : t('tab_fullscreen')}</span>
                )}
              </button>
            )}
          </div>
        </div>

        {mcpGuiLease?.active && (
          <div className="h-8 px-3 bg-rose-950/90 border-b border-rose-500/50 flex items-center justify-between gap-2 text-xs text-rose-100 shrink-0 select-none">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full bg-rose-400 animate-pulse shrink-0" />
              <Bot className="w-3.5 h-3.5 text-rose-300 shrink-0" />
              <span className="truncate font-medium">
                {t('mcp_gui_active_banner').replace('{client}', mcpGuiLease.clientHint)}
              </span>
            </div>
            <button
              type="button"
              onClick={handleEmergencyStopMcpGui}
              className="px-2.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold cursor-pointer shrink-0 transition-colors"
            >
              {t('mcp_gui_emergency_stop')}
            </button>
          </div>
        )}

        {/* Interactive Framebuffer Viewport */}
        <div
          ref={vncViewportRef}
          className={`flex-1 min-h-0 min-w-0 relative w-full h-full bg-[#070a12] ${
            vncScaleMode === 'fit'
              ? 'flex items-center justify-center overflow-hidden'
              : 'overflow-auto grid place-items-center'
          }`}
        >
          {(() => {
            const fbW = fbCanvasRef.current?.width || vncInfo?.width || 0;
            const fbH = fbCanvasRef.current?.height || vncInfo?.height || 0;
            const dpr = Math.max(1, window.devicePixelRatio || 1);
            const effectiveCursor = vncViewOnly ? 'default' : vncCursorCss;
            let canvasStyle: React.CSSProperties = { cursor: effectiveCursor };
            if (fbW > 0 && fbH > 0) {
              if (vncScaleMode === 'fit') {
                if (vncViewportSize.w > 16 && vncViewportSize.h > 16) {
                  if (
                    Math.abs(fbW - vncViewportSize.w * dpr) <= 6 &&
                    Math.abs(fbH - vncViewportSize.h * dpr) <= 6
                  ) {
                    canvasStyle = {
                      width: `${Math.min(vncViewportSize.w, fbW / dpr)}px`,
                      height: `${Math.min(vncViewportSize.h, fbH / dpr)}px`,
                      cursor: effectiveCursor,
                    };
                  } else {
                    const scale = Math.min(vncViewportSize.w / fbW, vncViewportSize.h / fbH);
                    canvasStyle = {
                      width: `${Math.max(1, Math.floor(fbW * scale))}px`,
                      height: `${Math.max(1, Math.floor(fbH * scale))}px`,
                      cursor: effectiveCursor,
                    };
                  }
                } else {
                  canvasStyle = {
                    maxWidth: '100%',
                    maxHeight: '100%',
                    width: 'auto',
                    height: 'auto',
                    cursor: effectiveCursor,
                  };
                }
              } else {
                // True 1:1 physical pixel mapping on HiDPI screens (125% / 150% / 200% Windows scaling)
                canvasStyle = {
                  width: `${Math.max(1, Math.round(fbW / dpr))}px`,
                  height: `${Math.max(1, Math.round(fbH / dpr))}px`,
                  imageRendering: 'pixelated',
                  cursor: effectiveCursor,
                };
              }
            }
            return (
              <canvas
                ref={canvasRef}
                tabIndex={0}
                style={canvasStyle}
                onFocus={() => {
                  setVncCanvasFocused(true);
                  void syncHostClipboardToVnc(false);
                }}
                onBlur={() => {
                  setVncCanvasFocused(false);
                }}
                onContextMenu={(e) => e.preventDefault()}
                onMouseDown={handleVncMouseDown}
                onMouseUp={handleVncMouseUp}
                onMouseMove={handleVncMouseMove}
                onWheel={handleVncWheel}
                onKeyDown={handleVncKeyDown}
                onKeyUp={handleVncKeyUp}
                className={`block outline-none bg-black ${!vncConnected ? 'hidden' : ''}`}
              />
            );
          })()}

          {vncConnecting && (
            <div className="flex flex-col items-center gap-3 text-slate-300">
              <Loader2 className="w-7 h-7 text-indigo-400 animate-spin" />
              <span className="text-xs font-mono">{t('vnc_connecting')}</span>
            </div>
          )}

          {!vncConnecting && !vncConnected && (
            <div className="max-w-md w-full p-5 rounded-2xl bg-[#0c1220] border border-slate-800/90 shadow-2xl space-y-3 text-center">
              {tunnelNeedsPassword ? (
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
                  <div className="flex items-center justify-center gap-2 pt-0.5 flex-wrap">
                    <button
                      type="submit"
                      disabled={!tunnelRuntimePassword}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold cursor-pointer transition-colors"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>{t('tunnel_auth_connect')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        tunnelRuntimePasswordRef.current = '';
                        setTunnelRuntimePassword('');
                        setTunnelNeedsPassword(false);
                        setTunnelAuthError(null);
                        connectVnc(undefined, '');
                      }}
                      className="px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-slate-300 text-xs cursor-pointer transition-colors"
                    >
                      {t('tunnel_use_ssh_key')}
                    </button>
                  </div>
                  <div className="text-[11px] text-slate-500">{t('tunnel_auth_not_saved_hint')}</div>
                </form>
              ) : vncNeedsPassword ? (
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const pw = vncRuntimePassword;
                    if (!pw) return;
                    vncRuntimePasswordRef.current = pw;
                    connectVnc(pw);
                  }}
                >
                  <div className="w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center mx-auto">
                    <Lock className="w-5 h-5 text-indigo-400" />
                  </div>
                  <div className="space-y-1">
                    <div className="text-sm font-semibold text-slate-100">{t('vnc_auth_title')}</div>
                    <div className="text-xs text-slate-400">{t('vnc_auth_desc')}</div>
                  </div>
                  {vncError && (
                    <div className="text-xs font-mono text-rose-300 bg-rose-950/30 border border-rose-800/40 rounded-lg p-2.5 break-all">
                      {vncError}
                    </div>
                  )}
                  <div className="relative">
                    <input
                      ref={vncPasswordInputRef}
                      type={vncShowPassword ? 'text' : 'password'}
                      value={vncRuntimePassword}
                      onChange={(e) => setVncRuntimePassword(e.target.value)}
                      placeholder={t('vnc_auth_placeholder')}
                      autoComplete="off"
                      className="w-full px-3 py-2 pr-9 rounded-lg bg-slate-950 border border-slate-800/90 focus:border-indigo-500/70 focus:outline-none text-xs font-mono text-slate-100 placeholder:text-slate-500"
                    />
                    <button
                      type="button"
                      onClick={() => setVncShowPassword((v) => !v)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                      tabIndex={-1}
                    >
                      {vncShowPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  <div className="flex items-center justify-center gap-2 pt-0.5 flex-wrap">
                    <button
                      type="submit"
                      disabled={!vncRuntimePassword}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold cursor-pointer transition-colors"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>{t('vnc_auth_connect')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        vncRuntimePasswordRef.current = '';
                        setVncRuntimePassword('');
                        connectVnc('', undefined, true);
                      }}
                      className="px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-slate-300 text-xs cursor-pointer transition-colors"
                    >
                      {t('vnc_connect_without_password')}
                    </button>
                  </div>
                  <div className="text-[11px] text-slate-500">{t('vnc_auth_not_saved_hint')}</div>
                </form>
              ) : (
                <>
                  <AlertTriangle className="w-8 h-8 text-amber-400 mx-auto" />
                  <div className="text-sm font-semibold text-slate-100">{t('vnc_disconnected')}</div>
                  {vncError && (
                    <div className="text-xs font-mono text-rose-300 bg-rose-950/30 border border-rose-800/40 rounded-lg p-2.5 break-all">
                      {vncError}
                    </div>
                  )}
                  <div className="flex items-center justify-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => connectVnc()}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>{t('vnc_connect_now')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleAiDiagnose}
                      disabled={aiDiagnosing}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-cyan-300 text-xs cursor-pointer"
                    >
                      {aiDiagnosing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                      <span>{t('graphical_ai_diagnose_btn')}</span>
                    </button>
                  </div>
                  {aiAdvice && (
                    <div className="text-left p-3 rounded-lg bg-slate-900 border border-indigo-500/30 space-y-1.5 text-xs">
                      <div className="text-slate-300">{aiAdvice.explanation}</div>
                      {aiAdvice.command && (
                        <code className="block p-2 rounded bg-slate-950 text-amber-300 font-mono text-[11px] break-all select-text">
                          {aiAdvice.command}
                        </code>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // ==========================================================================
  // ==========================================================================
  // Render 2: Minimalist In-Tab RDP Desktop View
  // (All RDP parameters are configured in the Session Editor; double-click connects directly in-tab)
  // ==========================================================================
  const isRdp = session.type === 'rdp';
  const hostDisplay = isRdp ? session.host || '127.0.0.1' : spiceHost;
  const portDisplay = isRdp ? session.port || 3389 : Number(spicePort) || Number(spiceTlsPort) || 5900;
  const engineList = isRdp ? detectedClients?.rdp_clients || [] : detectedClients?.spice_clients || [];

  if (isRdp && rdpRuntimeMode !== 'web') {
    const isConnectedNow =
      rdpRuntimeMode === 'embedded'
        ? rdpEmbeddedState === 'connected'
        : Boolean(activeExternalClient);
    const isConnectingNow =
      rdpRuntimeMode === 'embedded' ? rdpEmbeddedState === 'connecting' : isLaunching;

    return (
      <div
        className="w-full h-full flex flex-col overflow-hidden"
        style={{ backgroundColor: theme.terminal.background || '#090d16' }}
      >
        {/* Slim MobaXterm-style RDP Action Bar */}
        <div className="h-9 px-2.5 border-b border-slate-800/90 bg-[#0a0f1c] flex items-center justify-between gap-2 text-xs shrink-0 select-none overflow-hidden">
          <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
            <Monitor className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <span
              className="font-mono text-slate-200 truncate min-w-0"
              title={`${session.user ? `${session.user}@` : ''}${hostDisplay}:${portDisplay}`}
            >
              {session.user ? `${session.user}@` : ''}
              {hostDisplay}:{portDisplay}
            </span>
            {!isSplitMode && session.jumpHost && (
              <span className="inline-flex items-center h-6 px-2 rounded bg-indigo-500/15 border border-indigo-500/30 text-[11px] leading-none text-indigo-300 font-mono truncate max-w-[120px] shrink-0">
                via {session.jumpHost}
              </span>
            )}
            <span
              title={`${
                isConnectedNow
                  ? rdpRuntimeMode === 'embedded'
                    ? t('rdp_embedded_connected')
                    : activeExternalClient || ''
                  : isConnectingNow
                  ? t('rdp_embedded_connecting')
                  : t('rdp_embedded_disconnected')
              }${rdpEmbeddedEngine ? ` · ${rdpEmbeddedEngine}` : ''}`}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isSplitMode ? 'w-6 px-0' : 'px-2'
              } rounded text-[11px] leading-none font-medium border shrink-0 whitespace-nowrap ${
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
              {!isSplitMode && (
                <span>
                  {isConnectedNow
                    ? rdpRuntimeMode === 'embedded'
                      ? t('rdp_embedded_connected')
                      : activeExternalClient
                    : isConnectingNow
                    ? t('rdp_embedded_connecting')
                    : t('rdp_embedded_disconnected')}
                </span>
              )}
            </span>
            {rdpToast && (
              <span
                className="inline-flex items-center h-6 px-2 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[11px] leading-none truncate max-w-[180px]"
                title={rdpToast}
              >
                {rdpToast}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {rdpRuntimeMode === 'embedded' && isConnectedNow && (
              <>
                <button
                  type="button"
                  onClick={() => void handleSendRdpAction('ctrl_alt_del')}
                  className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                    isSplitMode ? 'w-6 px-0' : 'px-2'
                  } rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-rose-300 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
                  title={t('vnc_send_cad')}
                >
                  <Keyboard className="w-3.5 h-3.5 shrink-0" />
                  {!isSplitMode && <span>{t('remote_send_cad_short')}</span>}
                </button>

                <button
                  type="button"
                  onClick={() => void handleSendRdpAction('lock_screen')}
                  className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                    isSplitMode ? 'w-6 px-0' : 'px-2'
                  } rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-amber-300 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
                  title={t('remote_lock_screen_tip')}
                >
                  <Lock className="w-3.5 h-3.5 shrink-0" />
                  {!isSplitMode && <span>{t('remote_lock_screen')}</span>}
                </button>

                <button
                  type="button"
                  onClick={handleFitRdpDisplay}
                  className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                    isSplitMode ? 'w-6 px-0' : 'px-2'
                  } rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
                  title={t('rdp_fit_window_tip')}
                >
                  <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                  {!isSplitMode && <span>{t('rdp_fit_window')}</span>}
                </button>

                <button
                  type="button"
                  onClick={handleRdpScreenshot}
                  disabled={rdpCapturing}
                  className="inline-flex items-center justify-center h-6 w-6 rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-700 text-slate-300 text-[11px] leading-none transition-colors cursor-pointer shrink-0"
                  title={t('vnc_screenshot')}
                >
                  <Camera className="w-3.5 h-3.5 shrink-0" />
                </button>

                <button
                  type="button"
                  onClick={handleRdpAskAiWithScreen}
                  disabled={rdpCapturing}
                  className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                    isSplitMode ? 'w-6 px-0' : 'px-2.5'
                  } rounded bg-gradient-to-r from-indigo-600/80 to-sky-600/80 hover:from-indigo-500 hover:to-sky-500 disabled:opacity-40 border border-indigo-400/40 text-white text-[11px] leading-none font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0`}
                  title={t('vnc_ask_ai_screen_tip')}
                >
                  {rdpCapturing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  )}
                  {!isSplitMode && <span>{t('vnc_ask_ai_screen')}</span>}
                </button>
              </>
            )}

            {onToggleTabFullscreen && (
              <button
                type="button"
                onClick={onToggleTabFullscreen}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isSplitMode && !isTabFullscreen ? 'w-6 px-0' : 'px-2'
                } rounded border text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  isTabFullscreen
                    ? 'bg-indigo-600/30 hover:bg-indigo-600/45 border-indigo-400/50 text-indigo-100'
                    : 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-200'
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

            <button
              type="button"
              onClick={() => {
                if (rdpRuntimeMode === 'embedded') {
                  connectEmbeddedRdp();
                } else {
                  handleLaunchRdp();
                }
              }}
              disabled={isConnectingNow}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isSplitMode ? 'w-6 px-0' : 'px-2.5'
              } rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 text-[11px] leading-none transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0`}
              title={t('rdp_reconnect')}
            >
              <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${isConnectingNow ? 'animate-spin text-indigo-400' : ''}`} />
              {!isSplitMode && <span>{t('rdp_reconnect')}</span>}
            </button>

            {rdpRuntimeMode === 'embedded' ? (
              <button
                type="button"
                onClick={async () => {
                  await handleDisconnectEmbeddedRdp();
                  setRdpRuntimeMode('external');
                }}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isSplitMode ? 'w-6 px-0' : 'px-2.5'
                } rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-sky-300 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
                title={t('rdp_popout_external')}
              >
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                {!isSplitMode && <span>{t('rdp_popout_external')}</span>}
              </button>
            ) : (
              <button
                type="button"
                onClick={async () => {
                  await handleDisconnectExternal();
                  setRdpRuntimeMode('embedded');
                }}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isSplitMode ? 'w-6 px-0' : 'px-2.5'
                } rounded bg-indigo-600/25 hover:bg-indigo-600/40 border border-indigo-500/40 text-indigo-200 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
                title={t('rdp_mode_embedded')}
              >
                <Monitor className="w-3.5 h-3.5 shrink-0" />
                {!isSplitMode && <span>{t('rdp_mode_embedded')}</span>}
              </button>
            )}

            <button
              type="button"
              onClick={handleExportRdpFile}
              className="inline-flex items-center justify-center h-6 w-6 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[11px] leading-none transition-colors cursor-pointer shrink-0"
              title={t('rdp_export_profile')}
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
            </button>

            {isConnectedNow && (
              <button
                type="button"
                onClick={() => {
                  if (rdpRuntimeMode === 'embedded') {
                    handleDisconnectEmbeddedRdp();
                  } else {
                    handleDisconnectExternal();
                  }
                }}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isSplitMode ? 'w-6 px-0' : 'px-2.5'
                } rounded bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/40 text-rose-300 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
                title={t('rdp_disconnect')}
              >
                <PowerOff className="w-3.5 h-3.5 shrink-0" />
                {!isSplitMode && <span>{t('rdp_disconnect')}</span>}
              </button>
            )}
          </div>
        </div>

        {mcpGuiLease?.active && (
          <div className="h-8 px-3 bg-rose-950/90 border-b border-rose-500/50 flex items-center justify-between gap-2 text-xs text-rose-100 shrink-0 select-none">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full bg-rose-400 animate-pulse shrink-0" />
              <Bot className="w-3.5 h-3.5 text-rose-300 shrink-0" />
              <span className="truncate font-medium">
                {t('mcp_gui_active_banner').replace('{client}', mcpGuiLease.clientHint)}
              </span>
            </div>
            <button
              type="button"
              onClick={handleEmergencyStopMcpGui}
              className="px-2.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold cursor-pointer shrink-0 transition-colors"
            >
              {t('mcp_gui_emergency_stop')}
            </button>
          </div>
        )}

        {/* Full-bleed Native Embedded RDP Viewport */}
        <div
          ref={rdpViewportRef}
          className="flex-1 min-h-0 relative w-full h-full bg-[#090d16] flex items-center justify-center overflow-hidden"
        >
          {rdpRuntimeMode === 'embedded' && isConnectingNow && (
            <div className="flex flex-col items-center gap-3 text-slate-300 select-none">
              <Loader2 className="w-8 h-8 text-indigo-400 animate-spin" />
              <div className="text-xs font-medium">{t('rdp_embedded_connecting')}</div>
              <div className="text-[11px] font-mono text-slate-500">
                {session.user ? `${session.user}@` : ''}
                {hostDisplay}:{portDisplay}
              </div>
            </div>
          )}

          {rdpRuntimeMode === 'embedded' && isConnectedNow && isModalObscured && (
            <div className="px-4 py-2 rounded-xl bg-slate-900/90 border border-slate-700/80 text-xs text-slate-400 select-none">
              {t('rdp_embedded_modal_paused')}
            </div>
          )}

          {rdpRuntimeMode === 'embedded' && rdpEmbeddedState === 'disconnected' && tunnelNeedsPassword && (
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

          {rdpRuntimeMode === 'embedded' && rdpEmbeddedState === 'disconnected' && !tunnelNeedsPassword && (
            <div className="max-w-md w-full mx-4 p-6 rounded-2xl bg-[#0d1424] border border-slate-800 shadow-2xl text-center space-y-4">
              <div className="w-11 h-11 mx-auto rounded-xl bg-indigo-500/15 border border-indigo-500/35 flex items-center justify-center text-indigo-300">
                <Monitor className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-slate-100">{t('rdp_embedded_disconnected')}</h3>
                <p className="text-xs font-mono text-slate-400 mt-1">
                  {session.user ? `${session.user}@` : ''}
                  {hostDisplay}:{portDisplay}
                </p>
              </div>
              {rdpEmbeddedError && (
                <div className="p-2.5 rounded-lg bg-rose-950/35 border border-rose-500/35 text-xs font-mono text-rose-300 break-all text-left">
                  {rdpEmbeddedError}
                </div>
              )}
              <div className="flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={connectEmbeddedRdp}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{t('rdp_reconnect')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRdpRuntimeMode('external')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs cursor-pointer"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>{t('rdp_popout_external')}</span>
                </button>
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

          {rdpRuntimeMode === 'external' && (
            <div className="max-w-md w-full mx-4 p-6 rounded-2xl bg-[#0d1424] border border-slate-800 shadow-2xl text-center space-y-4">
              <div className="w-11 h-11 mx-auto rounded-xl bg-sky-500/15 border border-sky-500/35 flex items-center justify-center text-sky-300">
                <ExternalLink className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  {activeExternalClient ? t('rdp_active_window') : t('rdp_mode_external')}
                </h3>
                <p className="text-xs font-mono text-slate-400 mt-1">
                  {activeExternalClient || `${hostDisplay}:${portDisplay}`}
                </p>
              </div>
              {launchError && (
                <div className="p-2.5 rounded-lg bg-rose-950/35 border border-rose-500/35 text-xs font-mono text-rose-300 break-all text-left">
                  {launchError}
                </div>
              )}
              <div className="flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleLaunchRdp}
                  disabled={isLaunching}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
                >
                  {isLaunching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                  <span>{t('rdp_reconnect')}</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await handleDisconnectExternal();
                    setRdpRuntimeMode('embedded');
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs cursor-pointer"
                >
                  <Monitor className="w-3.5 h-3.5" />
                  <span>{t('rdp_mode_embedded')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ==========================================================================
  // Render 3: SPICE & Web Gateway Workbench
  // ==========================================================================
  if ((hybridMode === 'web' || rdpRuntimeMode === 'web') && activeWebUrl.trim()) {
    return (
      <div
        className="w-full h-full flex flex-col overflow-hidden"
        style={{ backgroundColor: theme.terminal.background || '#0c1220' }}
      >
        <div className="h-9 px-3 border-b border-slate-800/90 bg-[#0a0f1c] flex items-center justify-between gap-2 text-xs shrink-0 overflow-hidden">
          <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
            <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            <span className="font-semibold text-slate-200 truncate">{session.name}</span>
            {!isSplitMode && (
              <span className="font-mono text-[11px] text-slate-400 truncate max-w-md">
                {activeWebUrl}
              </span>
            )}
            {!isSplitMode && wsBridge && (
              <span className="inline-flex items-center h-6 px-2 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] leading-none font-mono shrink-0">
                {wsBridge.ws_url}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onOpenCopilot?.()}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isSplitMode ? 'w-6 px-0' : 'px-2.5'
              } rounded bg-indigo-600/25 hover:bg-indigo-600/40 border border-indigo-500/40 text-indigo-200 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
              title={t('copilot_toggle_btn')}
            >
              <Bot className="w-3.5 h-3.5 shrink-0" />
              {!isSplitMode && <span>{t('copilot_toggle_btn')}</span>}
            </button>
            {onToggleTabFullscreen && (
              <button
                type="button"
                onClick={onToggleTabFullscreen}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  isSplitMode && !isTabFullscreen ? 'w-6 px-0' : 'px-2'
                } rounded border text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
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
            <button
              type="button"
              onClick={() => setActiveWebUrl('')}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isSplitMode ? 'w-6 px-0' : 'px-2.5'
              } rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
              title={t('edit')}
            >
              <Globe className="w-3.5 h-3.5 shrink-0" />
              {!isSplitMode && <span>{t('edit')}</span>}
            </button>
            <button
              type="button"
              onClick={() => {
                setHybridMode('native');
                if (isRdp) setRdpRuntimeMode('embedded');
              }}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                isSplitMode ? 'w-6 px-0' : 'px-2.5'
              } rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-indigo-300 text-[11px] leading-none transition-colors cursor-pointer whitespace-nowrap shrink-0`}
              title={t('hybrid_mode_native')}
            >
              <Monitor className="w-3.5 h-3.5 shrink-0" />
              {!isSplitMode && <span>{t('hybrid_mode_native')}</span>}
            </button>
          </div>
        </div>
        <iframe
          src={activeWebUrl}
          title={session.name}
          className="flex-1 w-full h-full border-0 bg-black"
          allow="clipboard-read; clipboard-write; fullscreen"
        />
      </div>
    );
  }

  return (
    <div
      className="w-full h-full overflow-y-auto p-6 flex items-start justify-center"
      style={{ backgroundColor: theme.terminal.background || '#0c1220' }}
    >
      <div className="w-full max-w-3xl rounded-2xl border border-slate-800/90 bg-[#0d1424]/95 shadow-2xl overflow-hidden text-slate-100">
        {/* Header Banner */}
        <div className="px-6 py-4 border-b border-slate-800 bg-gradient-to-r from-indigo-950/50 via-[#0d1424] to-sky-950/30 flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/20 border border-indigo-500/40 flex items-center justify-center text-indigo-300 flex-shrink-0">
              <Monitor className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white truncate">
                {isRdp ? t('rdp_config_title') : t('spice_config_title')}
              </h2>
              <p className="text-xs font-mono text-slate-400 truncate">
                {session.user ? `${session.user}@` : ''}
                {hostDisplay}:{portDisplay}
                {session.jumpHost ? `  ⇄  SSH Bastion (${session.jumpHost})` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            <div className="flex items-center rounded-lg bg-slate-950 p-0.5 border border-slate-800 text-xs">
              <button
                type="button"
                onClick={() => {
                  setHybridMode('native');
                  if (isRdp) setRdpRuntimeMode('embedded');
                }}
                className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                  hybridMode === 'native'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {t('hybrid_mode_native')}
              </button>
              <button
                type="button"
                onClick={() => setHybridMode('web')}
                className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                  hybridMode === 'web'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {t('hybrid_mode_web')}
              </button>
            </div>

            <button
              type="button"
              onClick={runEndpointProbe}
              disabled={probeLoading}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-slate-200 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probeLoading ? 'animate-spin text-indigo-400' : ''}`} />
              <span>{t('rdp_probe_btn')}</span>
            </button>
          </div>
        </div>

        <div className="p-6 space-y-5">
          {hybridMode === 'web' && (
            <div className="p-4 rounded-xl bg-indigo-950/25 border border-indigo-500/35 space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-indigo-200 block">
                  {t('web_gateway_url_label')}
                </label>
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
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-45 text-white text-xs font-semibold cursor-pointer"
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>{t('web_gateway_open_btn')}</span>
                  </button>
                </div>
              </div>

              <div className="pt-3 border-t border-indigo-500/20 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-slate-200">{t('ws_bridge_title')}</div>
                  <p className="text-[11px] text-slate-400 mt-0.5">{t('ws_bridge_desc')}</p>
                  {wsBridge && (
                    <div className="mt-2 inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-xs font-mono">
                      <span>
                        {t('ws_bridge_active_label')}: {wsBridge.ws_url}
                      </span>
                      <button
                        type="button"
                        onClick={() => navigator.clipboard.writeText(wsBridge.ws_url)}
                        className="text-emerald-200 hover:text-white cursor-pointer"
                        title={t('copy')}
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div>
                  {wsBridge ? (
                    <button
                      type="button"
                      onClick={handleStopWsBridge}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/40 text-rose-300 text-xs font-medium cursor-pointer"
                    >
                      <PowerOff className="w-3.5 h-3.5" />
                      <span>{t('ws_bridge_stop_btn')}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleStartWsBridge}
                      disabled={wsBridgeLoading}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                    >
                      {wsBridgeLoading ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Network className="w-3.5 h-3.5" />
                      )}
                      <span>{t('ws_bridge_start_btn')}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
          {/* Live Wire Handshake Probe Card */}
          <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800/90 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                <Network className="w-4 h-4 text-sky-400" />
                {t('graphical_probe_status')}
              </span>
              {probeLoading ? (
                <span className="text-xs text-slate-400 flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                  {t('graphical_probing')}
                </span>
              ) : probeResult?.reachable ? (
                <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] flex items-center gap-1">
                  <CheckCircle2 className="w-3 h-3" />
                  {t('graphical_reachable')} · {probeResult.latency_ms} ms
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded bg-rose-500/15 border border-rose-500/40 text-rose-300 text-[11px] flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3" />
                  {t('graphical_unreachable')}
                </span>
              )}
            </div>

            {probeResult && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1 text-xs">
                <div className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800">
                  <div className="text-[10px] text-slate-500">{t('graphical_security')}</div>
                  <div className="font-mono text-indigo-300 mt-0.5 truncate" title={probeResult.security_mode}>
                    {probeResult.security_mode}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800">
                  <div className="text-[10px] text-slate-500">{t('graphical_latency')}</div>
                  <div className="font-mono text-emerald-300 mt-0.5">{probeResult.latency_ms} ms</div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800">
                  <div className="text-[10px] text-slate-500">{t('graphical_detected_clients')}</div>
                  <div className="font-mono text-slate-200 mt-0.5 truncate">
                    {engineList.length > 0 ? engineList[0] : t('graphical_no_client_detected')}
                  </div>
                </div>
              </div>
            )}

            {probeError && (
              <div className="p-2.5 rounded-lg bg-rose-950/30 border border-rose-800/40 text-xs font-mono text-rose-300 break-all">
                {probeError}
              </div>
            )}
          </div>

          {/* Protocol Specific Runtime Parameters (SPICE) */}
          {!isRdp && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <input
                  ref={vvFileInputRef}
                  type="file"
                  accept=".vv,.ini,.txt"
                  onChange={handleImportVvFile}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => vvFileInputRef.current?.click()}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-xs font-medium cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{t('spice_import_vv')}</span>
                </button>

                {vvNotice && (
                  <span className="text-xs text-emerald-400 flex items-center gap-1">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    {vvNotice}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-xs text-slate-400 mb-1 block">{t('host_ip')}</label>
                  <input
                    type="text"
                    value={spiceHost}
                    onChange={(e) => setSpiceHost(e.target.value)}
                    className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-400 mb-1 block">{t('port')}</label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={spicePort}
                    onChange={(e) => setSpicePort(e.target.value.replace(/[^\d]/g, ''))}
                    placeholder="5900"
                    className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-400 mb-1 block">{t('spice_tls_port_label')}</label>
                  <input
                    type="number"
                    value={spiceTlsPort}
                    onChange={(e) => setSpiceTlsPort(e.target.value)}
                    placeholder="5901"
                    className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-400 mb-1 block">{t('spice_proxy_label')}</label>
                  <input
                    type="text"
                    value={spiceProxy}
                    onChange={(e) => setSpiceProxy(e.target.value)}
                    placeholder={t('spice_proxy_placeholder')}
                    className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200"
                  />
                </div>

                <label className="flex items-center justify-between p-3 rounded-xl bg-slate-950/60 border border-slate-800 cursor-pointer self-end">
                  <span className="text-xs text-slate-200 flex items-center gap-2">
                    <Usb className="w-4 h-4 text-amber-400" />
                    {t('spice_usb_redirect')}
                  </span>
                  <input
                    type="checkbox"
                    checked={spiceUsb}
                    onChange={(e) => setSpiceUsb(e.target.checked)}
                    className="w-4 h-4 rounded text-indigo-600"
                  />
                </label>
              </div>
            </div>
          )}

          {launchError && (
            <div className="p-3 rounded-xl bg-rose-950/30 border border-rose-700/50 text-xs font-mono text-rose-300 break-all">
              {launchError}
            </div>
          )}

          {aiAdvice && (
            <div className="p-3.5 rounded-xl bg-slate-950/90 border border-cyan-500/40 space-y-2 text-xs">
              <div className="font-semibold text-cyan-300 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                <span>{t('graphical_ai_diagnose_btn')}</span>
              </div>
              <div className="text-slate-300 leading-relaxed">{aiAdvice.explanation}</div>
              {aiAdvice.command && (
                <code className="block p-2 rounded bg-slate-900 text-amber-300 font-mono text-[11px] break-all select-text">
                  {aiAdvice.command}
                </code>
              )}
            </div>
          )}

          {/* Action Footer */}
          <div className="pt-3 border-t border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={isRdp ? handleExportRdpFile : handleExportSpiceVv}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-slate-300 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{isRdp ? t('rdp_export_profile') : t('spice_export_vv')}</span>
              </button>

              <button
                type="button"
                onClick={handleAiDiagnose}
                disabled={aiDiagnosing}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-cyan-300 cursor-pointer"
              >
                {aiDiagnosing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                <span>{t('graphical_ai_diagnose_btn')}</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              {activeExternalClient && (
                <>
                  <span className="px-2.5 py-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                    {isRdp ? t('rdp_active_window') : t('spice_active_window')}
                  </span>
                  <button
                    type="button"
                    onClick={handleDisconnectExternal}
                    className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/50 text-rose-300 text-xs font-medium cursor-pointer"
                  >
                    <PowerOff className="w-3.5 h-3.5" />
                    <span>{t('rdp_disconnect_btn')}</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={isRdp ? handleLaunchRdp : handleLaunchSpice}
                disabled={isLaunching}
                className="flex items-center gap-2 px-5 py-2 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 disabled:opacity-50 text-white text-xs font-semibold shadow-lg shadow-indigo-600/25 cursor-pointer"
              >
                {isLaunching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4 fill-current" />}
                <span>{isRdp ? t('rdp_launch_btn') : t('spice_launch_btn')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Runtime SSH Tunnel Password Modal for External RDP / SPICE / WebSocket Bridge */}
      {tunnelNeedsPassword && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-4">
          <div className="max-w-md w-full p-5 rounded-2xl bg-[#0c1220] border border-slate-800/90 shadow-2xl text-center space-y-3">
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
                  type="button"
                  onClick={() => {
                    setTunnelNeedsPassword(false);
                    setTunnelAuthError(null);
                    pendingTunnelActionRef.current = null;
                  }}
                  className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs cursor-pointer"
                >
                  {t('cancel')}
                </button>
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
        </div>
      )}
    </div>
  );
};
