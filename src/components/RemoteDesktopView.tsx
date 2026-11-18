import React, { useState, useEffect, useRef, useCallback } from 'react';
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
  Maximize2,
  Minimize2,
  PowerOff,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Keyboard,
  Eye,
  Usb,
  Volume2,
  HardDrive,
  Network,
  Bot,
  Globe,
  Copy,
} from 'lucide-react';
import { Session, AiConfig, AiSuggestion, AiAttachment } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import { getKbConfig, getSavedMcpServers } from '../utils/aiEcosystem';

interface RemoteDesktopViewProps {
  session: Session;
  aiConfig: AiConfig;
  isActive?: boolean;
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

type VncRectOp =
  | { op: 'raw'; x: number; y: number; w: number; h: number; rgba_base64: string }
  | { op: 'copy_rect'; x: number; y: number; w: number; h: number; src_x: number; src_y: number }
  | { op: 'resize'; w: number; h: number };

interface VncFramePayload {
  rects: VncRectOp[];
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
  return null;
}

export const RemoteDesktopView: React.FC<RemoteDesktopViewProps> = ({
  session,
  aiConfig,
  onUpdateSessionStatus,
  onOpenCopilot,
}) => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();

  // VNC live canvas state
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const vncContainerRef = useRef<HTMLDivElement>(null);
  const buttonMaskRef = useRef<number>(0);
  const [vncConnected, setVncConnected] = useState<boolean>(false);
  const [vncConnecting, setVncConnecting] = useState<boolean>(false);
  const [vncInfo, setVncInfo] = useState<VncInitPayload | null>(null);
  const [vncError, setVncError] = useState<string | null>(null);
  const [vncScaleMode, setVncScaleMode] = useState<'fit' | 'actual'>(session.vncScaling || 'fit');
  const [vncViewOnly, setVncViewOnly] = useState<boolean>(Boolean(session.vncViewOnly));
  const [clipboardBanner, setClipboardBanner] = useState<string | null>(null);

  // Hybrid Render Mode & Local RFC 6455 WS-to-TCP Bridge state (RDP & SPICE)
  const [hybridMode, setHybridMode] = useState<'native' | 'web'>(
    session.webGatewayUrl ? 'web' : 'native'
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

  // Editable runtime RDP options
  const [rdpResolution, setRdpResolution] = useState<string>(session.rdpResolution || 'smart');
  const [rdpClipboard, setRdpClipboard] = useState<boolean>(session.rdpClipboard ?? true);
  const [rdpAudio, setRdpAudio] = useState<number>(session.rdpAudio ?? 0);
  const [rdpDrives, setRdpDrives] = useState<boolean>(session.rdpDrives ?? false);

  // Editable runtime SPICE options
  const [spiceHost, setSpiceHost] = useState<string>(session.host || '127.0.0.1');
  const [spicePort, setSpicePort] = useState<number>(session.port || 5900);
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

  // Connect Pure-Rust VNC RFB session
  const connectVnc = useCallback(async () => {
    if (session.type !== 'vnc') return;
    setVncConnecting(true);
    setVncError(null);
    setAiAdvice(null);
    onStatusRef.current?.('connecting');

    try {
      const initRes = await invoke<VncInitPayload>('connect_vnc_session', {
        options: {
          session_id: session.id,
          host: session.host || '127.0.0.1',
          port: session.port || 5900,
          password: session.password || null,
          view_only: vncViewOnly,
          jump_host: session.jumpHost || null,
          ssh_key_path: session.keyPath || null,
        },
      });
      setVncInfo(initRes);
      setVncConnected(true);
      onStatusRef.current?.('connected');

      if (canvasRef.current) {
        canvasRef.current.width = initRes.width;
        canvasRef.current.height = initRes.height;
        const ctx = canvasRef.current.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#0c1220';
          ctx.fillRect(0, 0, initRes.width, initRes.height);
        }
      }
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      setVncError(msg);
      setVncConnected(false);
      onStatusRef.current?.('error');
    } finally {
      setVncConnecting(false);
    }
  }, [session.id, session.type, session.host, session.port, session.password, session.jumpHost, session.keyPath, vncViewOnly]);

  // Setup VNC event listeners & lifecycle
  useEffect(() => {
    if (session.type !== 'vnc') return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const setup = async () => {
      const uFrame = await listen<VncFramePayload>(`vnc-frame-${session.id}`, (ev) => {
        if (disposed) return;
        const cvs = canvasRef.current;
        if (!cvs) return;
        const ctx = cvs.getContext('2d');
        if (!ctx) return;

        for (const rect of ev.payload.rects) {
          if (rect.op === 'raw') {
            try {
              const bin = window.atob(rect.rgba_base64);
              const bytes = new Uint8ClampedArray(bin.length);
              for (let i = 0; i < bin.length; i++) {
                bytes[i] = bin.charCodeAt(i);
              }
              if (bytes.length === rect.w * rect.h * 4) {
                const imgData = new ImageData(bytes, rect.w, rect.h);
                ctx.putImageData(imgData, rect.x, rect.y);
              }
            } catch {
              // Ignore malformed chunk
            }
          } else if (rect.op === 'copy_rect') {
            ctx.drawImage(cvs, rect.src_x, rect.src_y, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);
          } else if (rect.op === 'resize') {
            const snapshot = ctx.getImageData(0, 0, cvs.width, cvs.height);
            cvs.width = rect.w;
            cvs.height = rect.h;
            ctx.putImageData(snapshot, 0, 0);
            setVncInfo((prev) => (prev ? { ...prev, width: rect.w, height: rect.h } : prev));
          }
        }
      });

      const uClip = await listen<string>(`vnc-clipboard-${session.id}`, (ev) => {
        if (disposed || !ev.payload) return;
        navigator.clipboard?.writeText(ev.payload).catch(() => {});
      });

      const uClosed = await listen<string>(`vnc-closed-${session.id}`, (ev) => {
        if (disposed) return;
        setVncConnected(false);
        setVncError(ev.payload || null);
        onStatusRef.current?.('disconnected');
      });

      unlisteners.push(uFrame, uClip, uClosed);
      await connectVnc();
    };

    setup();

    return () => {
      disposed = true;
      unlisteners.forEach((u) => u());
      invoke('disconnect_vnc_session', { sessionId: session.id }).catch(() => {});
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
    } catch {
      // Ignore client scan errors
    }

    try {
      if (session.type === 'rdp') {
        const res = await invoke<ProtocolProbeResult>('probe_rdp_endpoint', {
          host: session.host || '127.0.0.1',
          port: session.port || 3389,
          jumpHost: session.jumpHost || null,
          password: session.password || null,
          sshKeyPath: session.keyPath || null,
        });
        setProbeResult(res);
        onStatusRef.current?.(activeExternalClient ? 'connected' : 'disconnected');
      } else {
        const targetPort = Number(spicePort) || Number(spiceTlsPort) || 5900;
        const res = await invoke<ProtocolProbeResult>('probe_spice_endpoint', {
          host: spiceHost || '127.0.0.1',
          port: targetPort,
          proxy: spiceProxy.trim() || null,
          jumpHost: session.jumpHost || null,
          password: spicePassword || null,
          sshKeyPath: session.keyPath || null,
        });
        setProbeResult(res);
        onStatusRef.current?.(activeExternalClient ? 'connected' : 'disconnected');
      }
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      setProbeError(msg);
      setProbeResult(null);
      onStatusRef.current?.('error');
    } finally {
      setProbeLoading(false);
    }
  }, [session.type, session.host, session.port, session.jumpHost, session.password, session.keyPath, spiceHost, spicePort, spiceTlsPort, spiceProxy, spicePassword, activeExternalClient]);

  useEffect(() => {
    if (session.type === 'rdp' || session.type === 'spice') {
      runEndpointProbe();
    }
  }, [session.id, session.type, session.connectNonce]);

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
      } catch {
        // Ignore poll error
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [session.id, session.type]);

  // VNC Canvas coordinate helper
  const mapPointerCoords = (e: React.MouseEvent<HTMLCanvasElement>): { x: number; y: number } | null => {
    const cvs = canvasRef.current;
    if (!cvs || !cvs.width || !cvs.height) return null;
    const rect = cvs.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.max(0, Math.min(cvs.width - 1, Math.floor(((e.clientX - rect.left) / rect.width) * cvs.width)));
    const y = Math.max(0, Math.min(cvs.height - 1, Math.floor(((e.clientY - rect.top) / rect.height) * cvs.height)));
    return { x, y };
  };

  const handleVncMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    canvasRef.current?.focus();
    if (!vncConnected || vncViewOnly) return;
    const coords = mapPointerCoords(e);
    if (!coords) return;
    const bit = e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0;
    buttonMaskRef.current |= bit;
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: buttonMaskRef.current,
      x: coords.x,
      y: coords.y,
    }).catch(() => {});
  };

  const handleVncMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (!vncConnected || vncViewOnly) return;
    const coords = mapPointerCoords(e);
    if (!coords) return;
    const bit = e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0;
    buttonMaskRef.current &= ~bit;
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: buttonMaskRef.current,
      x: coords.x,
      y: coords.y,
    }).catch(() => {});
  };

  const handleVncMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!vncConnected || vncViewOnly) return;
    const coords = mapPointerCoords(e);
    if (!coords) return;
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: buttonMaskRef.current,
      x: coords.x,
      y: coords.y,
    }).catch(() => {});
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
    }).catch(() => {});
    invoke('vnc_pointer_event', {
      sessionId: session.id,
      buttonMask: buttonMaskRef.current,
      x: coords.x,
      y: coords.y,
    }).catch(() => {});
  };

  const handleVncKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!vncConnected || vncViewOnly) return;
    e.preventDefault();
    e.stopPropagation();
    const sym = domKeyToX11Keysym(e);
    if (sym !== null) {
      invoke('vnc_key_event', { sessionId: session.id, down: true, keysym: sym }).catch(() => {});
    }
  };

  const handleVncKeyUp = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!vncConnected || vncViewOnly) return;
    e.preventDefault();
    e.stopPropagation();
    const sym = domKeyToX11Keysym(e);
    if (sym !== null) {
      invoke('vnc_key_event', { sessionId: session.id, down: false, keysym: sym }).catch(() => {});
    }
  };

  const handleSendCtrlAltDel = async () => {
    if (!vncConnected || vncViewOnly) return;
    const keys = [0xffe3, 0xffe9, 0xffff]; // Control_L, Alt_L, Delete
    for (const k of keys) {
      await invoke('vnc_key_event', { sessionId: session.id, down: true, keysym: k }).catch(() => {});
    }
    for (const k of [...keys].reverse()) {
      await invoke('vnc_key_event', { sessionId: session.id, down: false, keysym: k }).catch(() => {});
    }
  };

  const handleSyncClipboardToRemote = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        await invoke('vnc_client_cut_text', { sessionId: session.id, text });
        setClipboardBanner(t('vnc_clipboard_sent'));
        setTimeout(() => setClipboardBanner(null), 2000);
      }
    } catch {
      // Clipboard read denied
    }
  };

  const handleSaveScreenshot = () => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const url = cvs.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = `vnc_${session.host || 'remote'}_${Date.now()}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleAskAiWithScreen = () => {
    const cvs = canvasRef.current;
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
    setTimeout(() => {
      window.dispatchEvent(
        new CustomEvent('aiterminal-copilot-ask', {
          detail: {
            prompt: t('vnc_ask_ai_default_prompt'),
            attachment: att,
            autoSend: false,
          },
        })
      );
    }, 60);
  };

  const handleStartWsBridge = async () => {
    setWsBridgeLoading(true);
    setLaunchError(null);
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
          password: session.type === 'spice' ? spicePassword || null : session.password || null,
          sshKeyPath: session.keyPath || null,
        }
      );
      setWsBridge(res);
      onStatusRef.current?.('connected');
    } catch (err: any) {
      setLaunchError(String(err));
    } finally {
      setWsBridgeLoading(false);
    }
  };

  const handleStopWsBridge = async () => {
    await invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(() => {});
    setWsBridge(null);
  };

  useEffect(() => {
    return () => {
      invoke('stop_ws_tcp_bridge', { sessionId: session.id }).catch(() => {});
    };
  }, [session.id]);

  const handleLaunchRdp = async () => {
    setIsLaunching(true);
    setLaunchError(null);
    onStatusRef.current?.('connecting');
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
          ssh_key_path: session.keyPath || null,
        },
      });
      setActiveExternalClient(res.client_used);
      onStatusRef.current?.('connected');
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      setLaunchError(msg);
      onStatusRef.current?.('error');
    } finally {
      setIsLaunching(false);
    }
  };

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
      const blob = new Blob([content], { type: 'application/x-rdp' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(session.name || session.host || 'remote').replace(/[^a-zA-Z0-9_-]/g, '_')}.rdp`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      // Ignore export error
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
        if (parsed.port) setSpicePort(parsed.port);
        if (parsed.tls_port) setSpiceTlsPort(String(parsed.tls_port));
        if (parsed.password) setSpicePassword(parsed.password);
        if (parsed.proxy) setSpiceProxy(parsed.proxy);
        setVvNotice(t('spice_vv_imported'));
        setTimeout(() => setVvNotice(null), 3500);
      } catch (err: any) {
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
          ssh_key_path: session.keyPath || null,
          raw_vv_content: spiceRawVv || null,
        },
      });
      setActiveExternalClient(res.client_used);
      onStatusRef.current?.('connected');
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      setLaunchError(msg);
      onStatusRef.current?.('error');
    } finally {
      setIsLaunching(false);
    }
  };

  const handleExportSpiceVv = async () => {
    try {
      const vv = await invoke<string>('generate_spice_vv_text', {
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
          jump_host: null,
          ssh_key_path: null,
          raw_vv_content: null,
        },
      });
      const blob = new Blob([vv], { type: 'application/x-virt-viewer' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(session.name || spiceHost || 'console').replace(/[^a-zA-Z0-9_-]/g, '_')}.vv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      // Ignore
    }
  };

  const handleDisconnectExternal = async () => {
    await invoke('disconnect_graphical_session', { sessionId: session.id }).catch(() => {});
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
    } catch (err: any) {
      setLaunchError(typeof err === 'string' ? err : String(err));
    } finally {
      setAiDiagnosing(false);
    }
  };

  // ==========================================================================
  // Render 1: Built-in Interactive VNC Canvas Desktop
  // ==========================================================================
  if (session.type === 'vnc') {
    return (
      <div
        ref={vncContainerRef}
        className="w-full h-full flex flex-col overflow-hidden select-none"
        style={{ backgroundColor: theme.terminal.background || '#0c1220' }}
      >
        {/* VNC Control Bar */}
        <div className="h-9 px-3 border-b border-slate-800/90 bg-[#0a0f1c] flex items-center justify-between gap-2 text-xs flex-shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Monitor className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />
            <span className="font-semibold text-slate-200 truncate">
              {vncInfo?.desktop_name || session.name}
            </span>
            <span className="text-[11px] font-mono text-slate-400">
              ({session.host || '127.0.0.1'}:{session.port || 5900}
              {vncInfo ? ` · ${vncInfo.width}×${vncInfo.height} · ${vncInfo.protocol_version}` : ''})
            </span>
            {vncInfo?.via_tunnel && (
              <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-[10px]">
                {t('graphical_tunnel_active')}
              </span>
            )}
            {clipboardBanner && (
              <span className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[10px]">
                {clipboardBanner}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button
              type="button"
              onClick={() => setVncViewOnly((v) => !v)}
              className={`flex items-center gap-1 px-2 py-1 rounded border text-[11px] cursor-pointer transition-colors ${
                vncViewOnly
                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
              }`}
              title={t('vnc_view_only')}
            >
              <Eye className="w-3 h-3" />
            </button>

            <button
              type="button"
              onClick={() => setVncScaleMode((m) => (m === 'fit' ? 'actual' : 'fit'))}
              className="flex items-center gap-1 px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 text-[11px] cursor-pointer"
            >
              {vncScaleMode === 'fit' ? <Maximize2 className="w-3 h-3" /> : <Minimize2 className="w-3 h-3" />}
              <span>{vncScaleMode === 'fit' ? t('vnc_scale_fit') : t('vnc_scale_actual')}</span>
            </button>

            <button
              type="button"
              onClick={handleSendCtrlAltDel}
              disabled={!vncConnected || vncViewOnly}
              className="flex items-center gap-1 px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-rose-300 text-[11px] cursor-pointer"
            >
              <Keyboard className="w-3 h-3" />
              <span>{t('vnc_send_cad')}</span>
            </button>

            <button
              type="button"
              onClick={handleSyncClipboardToRemote}
              disabled={!vncConnected || vncViewOnly}
              className="flex items-center gap-1 px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-slate-300 text-[11px] cursor-pointer"
            >
              <Clipboard className="w-3 h-3" />
              <span>{t('vnc_clipboard_sync')}</span>
            </button>

            <button
              type="button"
              onClick={handleSaveScreenshot}
              disabled={!vncConnected}
              className="flex items-center gap-1 px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-slate-300 text-[11px] cursor-pointer"
            >
              <Camera className="w-3 h-3" />
              <span>{t('vnc_screenshot')}</span>
            </button>

            <button
              type="button"
              onClick={handleAskAiWithScreen}
              disabled={!vncConnected}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-gradient-to-r from-indigo-600/30 to-sky-600/30 hover:from-indigo-600/50 hover:to-sky-600/50 disabled:opacity-40 border border-indigo-500/50 text-indigo-200 text-[11px] font-medium cursor-pointer"
              title={t('vnc_ask_ai_screen_tip')}
            >
              <Bot className="w-3.5 h-3.5 text-sky-300" />
              <span>{t('vnc_ask_ai_screen')}</span>
            </button>

            <button
              type="button"
              onClick={() => invoke('vnc_request_refresh', { sessionId: session.id }).catch(() => {})}
              disabled={!vncConnected}
              className="p-1 rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-800 text-slate-300 cursor-pointer"
              title={t('vnc_refresh_screen')}
            >
              <RefreshCw className="w-3.5 h-3.5" />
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
              className="flex items-center gap-1 px-2 py-1 rounded bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-[11px] cursor-pointer"
              title={t('vnc_external_viewer')}
            >
              <ExternalLink className="w-3 h-3" />
            </button>
          </div>
        </div>

        {/* Interactive Framebuffer Viewport */}
        <div className="flex-1 relative flex items-center justify-center overflow-auto bg-[#070a12] p-2">
          <canvas
            ref={canvasRef}
            tabIndex={0}
            onContextMenu={(e) => e.preventDefault()}
            onMouseDown={handleVncMouseDown}
            onMouseUp={handleVncMouseUp}
            onMouseMove={handleVncMouseMove}
            onWheel={handleVncWheel}
            onKeyDown={handleVncKeyDown}
            onKeyUp={handleVncKeyUp}
            className={`outline-none shadow-2xl border border-slate-800/80 bg-black ${
              vncScaleMode === 'fit' ? 'max-w-full max-h-full object-contain' : ''
            } ${!vncConnected ? 'hidden' : 'cursor-crosshair'}`}
          />

          {vncConnecting && (
            <div className="flex flex-col items-center gap-3 text-slate-300">
              <Loader2 className="w-7 h-7 text-indigo-400 animate-spin" />
              <span className="text-xs font-mono">{t('vnc_connecting')}</span>
            </div>
          )}

          {!vncConnecting && !vncConnected && (
            <div className="max-w-md w-full p-5 rounded-2xl bg-[#0c1220] border border-slate-800 shadow-2xl space-y-3 text-center">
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
                  onClick={connectVnc}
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
            </div>
          )}
        </div>
      </div>
    );
  }

  // ==========================================================================
  // Render 2: Cross-Platform RDP & SPICE Console Workbench (Hybrid Native + In-Tab Web Gateway / WS Bridge)
  // ==========================================================================
  const isRdp = session.type === 'rdp';
  const hostDisplay = isRdp ? session.host || '127.0.0.1' : spiceHost;
  const portDisplay = isRdp ? session.port || 3389 : spicePort;
  const engineList = isRdp ? detectedClients?.rdp_clients || [] : detectedClients?.spice_clients || [];

  if (hybridMode === 'web' && activeWebUrl.trim()) {
    return (
      <div
        className="w-full h-full flex flex-col overflow-hidden"
        style={{ backgroundColor: theme.terminal.background || '#0c1220' }}
      >
        <div className="h-9 px-3 border-b border-slate-800/90 bg-[#0a0f1c] flex items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            <span className="font-semibold text-slate-200 truncate">{session.name}</span>
            <span className="font-mono text-[11px] text-slate-400 truncate max-w-md">
              {activeWebUrl}
            </span>
            {wsBridge && (
              <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-mono">
                {wsBridge.ws_url}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => onOpenCopilot?.()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-indigo-600/25 hover:bg-indigo-600/40 border border-indigo-500/40 text-indigo-200 text-[11px] cursor-pointer"
            >
              <Bot className="w-3.5 h-3.5" />
              <span>{t('copilot_toggle_btn')}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveWebUrl('')}
              className="px-2.5 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[11px] cursor-pointer"
            >
              {t('edit')}
            </button>
            <button
              type="button"
              onClick={() => setHybridMode('native')}
              className="px-2.5 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-indigo-300 text-[11px] cursor-pointer"
            >
              {t('hybrid_mode_native')}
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
                onClick={() => setHybridMode('native')}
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

          {/* Protocol Specific Runtime Parameters */}
          {isRdp ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="text-xs font-medium text-slate-300 mb-1.5 block">
                  {t('rdp_resolution_label')}
                </label>
                <select
                  value={rdpResolution}
                  onChange={(e) => setRdpResolution(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                >
                  <option value="smart">{t('rdp_res_smart')}</option>
                  <option value="1920x1080">1920 × 1080 (Full HD)</option>
                  <option value="1600x900">1600 × 900 (HD+)</option>
                  <option value="1366x768">1366 × 768 (WXGA)</option>
                  <option value="fullscreen">{t('rdp_res_fullscreen')}</option>
                </select>
              </div>

              <div>
                <label className="text-xs font-medium text-slate-300 mb-1.5 flex items-center gap-1.5">
                  <Volume2 className="w-3.5 h-3.5 text-indigo-400" />
                  {t('rdp_audio_label')}
                </label>
                <select
                  value={rdpAudio}
                  onChange={(e) => setRdpAudio(Number(e.target.value))}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                >
                  <option value={0}>{t('rdp_audio_local')}</option>
                  <option value={1}>{t('rdp_audio_remote')}</option>
                  <option value={2}>{t('rdp_audio_mute')}</option>
                </select>
              </div>

              <label className="flex items-center justify-between p-3 rounded-xl bg-slate-950/60 border border-slate-800 cursor-pointer">
                <span className="text-xs text-slate-200 flex items-center gap-2">
                  <Clipboard className="w-4 h-4 text-cyan-400" />
                  {t('rdp_clipboard_label')}
                </span>
                <input
                  type="checkbox"
                  checked={rdpClipboard}
                  onChange={(e) => setRdpClipboard(e.target.checked)}
                  className="w-4 h-4 rounded text-indigo-600"
                />
              </label>

              <label className="flex items-center justify-between p-3 rounded-xl bg-slate-950/60 border border-slate-800 cursor-pointer">
                <span className="text-xs text-slate-200 flex items-center gap-2">
                  <HardDrive className="w-4 h-4 text-emerald-400" />
                  {t('rdp_drives_label')}
                </span>
                <input
                  type="checkbox"
                  checked={rdpDrives}
                  onChange={(e) => setRdpDrives(e.target.checked)}
                  className="w-4 h-4 rounded text-indigo-600"
                />
              </label>
            </div>
          ) : (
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
                    value={spicePort}
                    onChange={(e) => setSpicePort(Number(e.target.value))}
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
    </div>
  );
};
