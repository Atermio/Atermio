import React, { useEffect, useRef, useState, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  Monitor,
  Play,
  Square,
  RefreshCw,
  Copy,
  Check,
  Sparkles,
  Camera,
  AppWindow,
  X,
  Maximize,
  Minimize,
  Maximize2,
  Minimize2,
  ExternalLink,
  Cpu,
} from 'lucide-react';
import { Session, X11ServerStatus, X11WindowSummary } from '../types';
import { useI18n } from '../utils/i18n';
import { requestCopilotAsk } from '../utils/copilotBridge';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import {
  RemoteHookKeyPayload,
  setRemoteKeyboardCapture,
  vkToX11Keysym,
} from '../utils/remoteKeyboard';

interface X11WindowLayer {
  id: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  override_redirect: boolean;
  focused: boolean;
  png_base64: string;
}

interface X11FrameEventPayload {
  width: number;
  height: number;
  layers: X11WindowLayer[];
  windows: X11WindowSummary[];
  connected_clients: number;
}

const X11_TITLEBAR_H = 24;

interface X11ServerViewProps {
  session: Session;
  isActive?: boolean;
  isSplitMode?: boolean;
  isTabFullscreen?: boolean;
  onToggleTabFullscreen?: () => void;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onOpenCopilot?: () => void;
}

function domKeyToX11Keysym(e: React.KeyboardEvent): number | null {
  switch (e.key) {
    case 'Enter':
      return 0xff0d;
    case 'Backspace':
      return 0xff08;
    case 'Tab':
      return 0xff09;
    case 'Escape':
      return 0xff1b;
    case 'Delete':
      return 0xffff;
    case 'Home':
      return 0xff50;
    case 'ArrowLeft':
      return 0xff51;
    case 'ArrowUp':
      return 0xff52;
    case 'ArrowRight':
      return 0xff53;
    case 'ArrowDown':
      return 0xff54;
    case 'PageUp':
      return 0xff55;
    case 'PageDown':
      return 0xff56;
    case 'End':
      return 0xff57;
    case 'Shift':
      return e.location === 2 ? 0xffe2 : 0xffe1;
    case 'Control':
      return e.location === 2 ? 0xffe4 : 0xffe3;
    case 'Alt':
      return e.location === 2 ? 0xffea : 0xffe9;
    case 'Meta':
      return e.location === 2 ? 0xffec : 0xffeb;
    default:
      break;
  }
  if (e.key.length === 1) {
    const code = e.key.charCodeAt(0);
    if (code >= 32 && code <= 126) {
      return code;
    }
  }
  return null;
}

function domKeyModifiersToX11Mask(e: React.KeyboardEvent): number {
  let mask = 0;
  if (e.shiftKey) mask |= 1; // ShiftMask
  if (e.ctrlKey) mask |= 4; // ControlMask
  if (e.altKey) mask |= 8; // Mod1Mask
  if (e.metaKey) mask |= 64; // Mod4Mask (Super / Win)
  return mask;
}

export const X11ServerView: React.FC<X11ServerViewProps> = ({
  session,
  isActive = true,
  isSplitMode = false,
  isTabFullscreen = false,
  onToggleTabFullscreen,
  onUpdateSessionStatus,
  onOpenCopilot,
}) => {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const [status, setStatus] = useState<X11ServerStatus | null>(null);
  const [selectedMode, setSelectedMode] = useState<'embedded' | 'external'>(
    session.x11Mode || 'embedded'
  );
  const [scaleMode, setScaleMode] = useState<'fit' | 'actual'>('fit');
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [copiedDisplay, setCopiedDisplay] = useState(false);
  const [savedToast, setSavedToast] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hasReceivedFrame, setHasReceivedFrame] = useState(false);
  const [layerCount, setLayerCount] = useState(0);
  const [viewportFocused, setViewportFocused] = useState(false);

  const lastMoveSentRef = useRef<number>(0);
  const lastRequestedSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      setViewportSize({ w: Math.floor(rect.width), h: Math.floor(rect.height) });
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    window.addEventListener('resize', updateSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, []);

  // Dynamically resize the embedded X11 framebuffer to match the container viewport (eliminates black bars)
  useEffect(() => {
    if (!status?.running || status.mode !== 'embedded' || scaleMode !== 'fit') return;
    const targetW = Math.max(640, Math.min(3840, Math.floor(viewportSize.w / 2) * 2));
    const targetH = Math.max(480, Math.min(2160, Math.floor(viewportSize.h / 2) * 2));
    if (viewportSize.w < 320 || viewportSize.h < 240) return;
    if (
      Math.abs(targetW - lastRequestedSizeRef.current.w) < 4 &&
      Math.abs(targetH - lastRequestedSizeRef.current.h) < 4
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      lastRequestedSizeRef.current = { w: targetW, h: targetH };
      invoke('x11_resize_screen', { width: targetW, height: targetH }).catch(ignoreNonFatal('X11ServerView'));
    }, 100);
    return () => window.clearTimeout(timer);
  }, [status?.running, status?.mode, scaleMode, viewportSize.w, viewportSize.h]);

  const refreshStatus = useCallback(async () => {
    try {
      const st = await invoke<X11ServerStatus>('get_x11_server_status');
      setStatus(st);
      if (st.running && (st.mode === 'embedded' || st.mode === 'external')) {
        setSelectedMode(st.mode);
      }
      onUpdateSessionStatus?.(st.running ? 'connected' : 'disconnected');
      return st;
    } catch (err: unknown) {
      setErrorMsg(String(err));
      return null;
    }
  }, [onUpdateSessionStatus]);

  const handleStartServer = useCallback(
    async (modeOverride?: 'embedded' | 'external') => {
      const targetMode = modeOverride || selectedMode;
      setErrorMsg(null);
      try {
        const st = await invoke<X11ServerStatus>('start_x11_server', {
          mode: targetMode,
          displayNum: 0,
          width: 1280,
          height: 800,
        });
        setStatus(st);
        onUpdateSessionStatus?.(st.running ? 'connected' : 'disconnected');
        if (st.mode === 'embedded') {
          invoke('x11_request_refresh').catch(ignoreNonFatal('X11ServerView'));
        }
      } catch (err: unknown) {
        setErrorMsg(String(err));
        onUpdateSessionStatus?.('error');
      }
    },
    [selectedMode, onUpdateSessionStatus]
  );

  const handleStopServer = async () => {
    setErrorMsg(null);
    try {
      const st = await invoke<X11ServerStatus>('stop_x11_server');
      setStatus(st);
      setHasReceivedFrame(false);
      setLayerCount(0);
      onUpdateSessionStatus?.('disconnected');
    } catch (err: unknown) {
      setErrorMsg(String(err));
    }
  };

  const refreshStatusRef = useRef(refreshStatus);
  refreshStatusRef.current = refreshStatus;
  const handleStartServerRef = useRef(handleStartServer);
  handleStartServerRef.current = handleStartServer;
  const initialX11ModeRef = useRef(session.x11Mode);
  initialX11ModeRef.current = session.x11Mode;

  // Auto-initialize X11 Server on mount if not already running
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const current = await refreshStatusRef.current();
      if (cancelled) return;
      if (!current?.running) {
        await handleStartServerRef.current(initialX11ModeRef.current || 'embedded');
      } else if (current.mode === 'embedded') {
        invoke('x11_request_refresh').catch(ignoreNonFatal('X11ServerView'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session.id]);

  // Subscribe to compact per-window PNG layers from Rust X11R6 server and composite on GPU Canvas
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let rafId: number | null = null;
    let latestFrame: { width: number; height: number; layers: X11WindowLayer[] } | null = null;
    const bitmapCache = new Map<number, { b64: string; img: CanvasImageSource }>();
    const decodingIds = new Set<number>();
    const pendingLayerB64 = new Map<number, string>();
    let bgPattern: CanvasPattern | null = null;

    const decodeLayerBitmap = (winId: number, b64: string) => {
      if (disposed) return;
      if (decodingIds.has(winId)) {
        // Coalesce intermediate frames while GPU/worker decode is in flight (latest frame always wins!)
        pendingLayerB64.set(winId, b64);
        return;
      }
      decodingIds.add(winId);
      const finishNext = () => {
        decodingIds.delete(winId);
        const nextB64 = pendingLayerB64.get(winId);
        if (nextB64 !== undefined) {
          pendingLayerB64.delete(winId);
          if (!disposed && bitmapCache.get(winId)?.b64 !== nextB64) {
            decodeLayerBitmap(winId, nextB64);
          }
        }
      };

      const dataUrl = `data:image/png;base64,${b64}`;
      if (typeof createImageBitmap === 'function') {
        fetch(dataUrl)
          .then((r) => r.blob())
          .then((blob) => createImageBitmap(blob))
          .then((bmp) => {
            if (disposed) {
              bmp.close?.();
              return;
            }
            const prev = bitmapCache.get(winId);
            if (prev && 'close' in prev.img && typeof (prev.img as ImageBitmap).close === 'function') {
              try {
                (prev.img as ImageBitmap).close();
              } catch (nonFatalErr) { reportNonFatalError('X11ServerView', nonFatalErr); }
            }
            bitmapCache.set(winId, { b64, img: bmp });
            scheduleDraw();
          })
          .catch(ignoreNonFatal('X11ServerView'))
          .finally(finishNext);
      } else {
        const img = new Image();
        img.onload = () => {
          if (!disposed) {
            bitmapCache.set(winId, { b64, img });
            scheduleDraw();
          }
          finishNext();
        };
        img.onerror = finishNext;
        img.src = dataUrl;
      }
    };

    const getBgPattern = (ctx: CanvasRenderingContext2D): CanvasPattern | null => {
      if (bgPattern) return bgPattern;
      const tile = document.createElement('canvas');
      tile.width = 28;
      tile.height = 28;
      const tctx = tile.getContext('2d');
      if (tctx) {
        tctx.fillStyle = '#0c1220';
        tctx.fillRect(0, 0, 28, 28);
        tctx.fillStyle = '#23304a';
        tctx.fillRect(0, 0, 1, 1);
        bgPattern = ctx.createPattern(tile, 'repeat');
      }
      return bgPattern;
    };

    const drawFrameNow = () => {
      rafId = null;
      if (disposed || !latestFrame || !canvasRef.current) return;
      const canvas = canvasRef.current;
      if (canvas.width !== latestFrame.width || canvas.height !== latestFrame.height) {
        canvas.width = latestFrame.width;
        canvas.height = latestFrame.height;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const pat = getBgPattern(ctx);
      ctx.fillStyle = pat || '#0c1220';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      for (const layer of latestFrame.layers) {
        const wx = layer.x;
        const wy = layer.y;
        const ww = layer.width;
        const wh = layer.height;
        const hasDecor = !layer.override_redirect;
        const contentY = hasDecor ? wy + X11_TITLEBAR_H : wy;

        if (hasDecor) {
          // Outer border
          ctx.fillStyle = layer.focused ? '#6366f1' : '#334155';
          ctx.fillRect(wx - 1, wy - 1, ww + 2, wh + X11_TITLEBAR_H + 2);
          // Titlebar background
          ctx.fillStyle = layer.focused ? '#1e2945' : '#131b2e';
          ctx.fillRect(wx, wy, ww, X11_TITLEBAR_H);
          // Close button [x] (matches Rust hit_test_window bounds: wx + ww - 22 .. wx + ww - 4)
          ctx.fillStyle = '#be2d41';
          ctx.fillRect(wx + ww - 20, wy + 4, 16, 16);
          ctx.fillStyle = '#ffffff';
          ctx.font = 'bold 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          ctx.textBaseline = 'middle';
          ctx.fillText('×', wx + ww - 15, wy + 12);
          // Crisp clipped window title
          ctx.save();
          ctx.beginPath();
          ctx.rect(wx + 6, wy, Math.max(0, ww - 30), X11_TITLEBAR_H);
          ctx.clip();
          ctx.fillStyle = '#e2e8f0';
          ctx.font = '12px system-ui, -apple-system, Segoe UI, sans-serif';
          ctx.textBaseline = 'middle';
          ctx.fillText(layer.title || `X11 Window`, wx + 8, wy + 12);
          ctx.restore();
        }

        const cached = bitmapCache.get(layer.id);
        if (cached) {
          ctx.drawImage(cached.img, wx, contentY, ww, wh);
        } else {
          ctx.fillStyle = '#1e293b';
          ctx.fillRect(wx, contentY, ww, wh);
        }
      }
      setHasReceivedFrame(true);
    };

    const scheduleDraw = () => {
      if (rafId === null && !disposed) {
        rafId = requestAnimationFrame(drawFrameNow);
      }
    };

    listen<X11FrameEventPayload>('x11-frame', (ev) => {
      if (disposed) return;
      const payload = ev.payload;
      if (!payload) return;
      const layers = Array.isArray(payload.layers) ? payload.layers : [];
      latestFrame = { width: payload.width, height: payload.height, layers };
      setLayerCount((prev) => (prev === layers.length ? prev : layers.length));

      const liveIds = new Set<number>();
      for (const layer of layers) {
        liveIds.add(layer.id);
        const existing = bitmapCache.get(layer.id);
        if (!existing || existing.b64 !== layer.png_base64) {
          decodeLayerBitmap(layer.id, layer.png_base64);
        }
      }
      for (const id of Array.from(bitmapCache.keys())) {
        if (!liveIds.has(id)) {
          const old = bitmapCache.get(id);
          if (old && 'close' in old.img && typeof (old.img as ImageBitmap).close === 'function') {
            try {
              (old.img as ImageBitmap).close();
            } catch (nonFatalErr) { reportNonFatalError('X11ServerView', nonFatalErr); }
          }
          bitmapCache.delete(id);
          pendingLayerB64.delete(id);
        }
      }

      scheduleDraw();

      setStatus((prev) => {
        if (!prev) return prev;
        // Avoid unnecessary React toolbar re-renders when metadata hasn't changed
        const sameWinCount = prev.windows.length === payload.windows.length;
        const sameWinMeta =
          sameWinCount &&
          prev.windows.every(
            (w, i) =>
              w.id === payload.windows[i]?.id &&
              w.title === payload.windows[i]?.title &&
              w.width === payload.windows[i]?.width &&
              w.height === payload.windows[i]?.height
          );
        if (
          prev.running &&
          prev.mode === 'embedded' &&
          prev.screen_width === payload.width &&
          prev.screen_height === payload.height &&
          prev.connected_clients === payload.connected_clients &&
          sameWinMeta
        ) {
          return prev;
        }
        return {
          ...prev,
          running: true,
          mode: 'embedded',
          screen_width: payload.width,
          screen_height: payload.height,
          windows: payload.windows,
          connected_clients: payload.connected_clients,
        };
      });
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(ignoreNonFatal('X11ServerView'));

    return () => {
      disposed = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      unlisten?.();
      bitmapCache.clear();
    };
  }, []);

  const mapCanvasCoordinates = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: Math.round((e.clientX - rect.left) * scaleX),
      y: Math.round((e.clientY - rect.top) * scaleY),
    };
  };

  const mapMouseButton = (btn: number): number => {
    if (btn === 0) return 1;
    if (btn === 1) return 2;
    if (btn === 2) return 3;
    return 1;
  };

  const handlePointerEvent = (
    e: React.MouseEvent<HTMLCanvasElement>,
    kind: 'down' | 'up' | 'move'
  ) => {
    if (!status?.running || status.mode !== 'embedded') return;
    if (kind === 'move') {
      const now = performance.now();
      if (now - lastMoveSentRef.current < 16) return;
      lastMoveSentRef.current = now;
    } else if (kind === 'down') {
      viewportRef.current?.focus();
      setViewportFocused(true);
    }
    const { x, y } = mapCanvasCoordinates(e);
    const button = kind === 'move' ? 0 : mapMouseButton(e.button);
    invoke('x11_pointer_event', { x, y, button, kind }).catch(ignoreNonFatal('X11ServerView'));
  };

  const handleCanvasMouseLeave = () => {
    if (!status?.running || status.mode !== 'embedded') return;
    invoke('x11_pointer_event', { x: -1, y: -1, button: 0, kind: 'move' }).catch(
      ignoreNonFatal('X11ServerView')
    );
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!status?.running || status.mode !== 'embedded') return;
    const keysym = domKeyToX11Keysym(e);
    if (keysym !== null) {
      e.preventDefault();
      const modifiers = domKeyModifiersToX11Mask(e);
      invoke('x11_key_event', { keysym, pressed: true, modifiers }).catch(ignoreNonFatal('X11ServerView'));
    }
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!status?.running || status.mode !== 'embedded') return;
    const keysym = domKeyToX11Keysym(e);
    if (keysym !== null) {
      e.preventDefault();
      const modifiers = domKeyModifiersToX11Mask(e);
      invoke('x11_key_event', { keysym, pressed: false, modifiers }).catch(ignoreNonFatal('X11ServerView'));
    }
  };

  // Register a non-passive native wheel listener on the X11 canvas with requestAnimationFrame
  // coalescing so WebView2 never ignores preventDefault() and high-rate wheel gestures stay smooth
  // without flooding Firefox with hundreds of backlogged scroll repaints.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !status?.running || status.mode !== 'embedded') return;
    let accumY = 0;
    let accumX = 0;
    let lastX = 0;
    let lastY = 0;
    let wheelRaf: number | null = null;

    const flushWheel = () => {
      wheelRaf = null;
      const dy = accumY;
      const dx = accumX;
      accumY = 0;
      accumX = 0;
      if (Math.abs(dy) >= Math.abs(dx)) {
        if (dy === 0) return;
        const button = dy < 0 ? 4 : 5;
        const ticks = Math.min(2, Math.max(1, Math.round(Math.abs(dy) / 90)));
        for (let i = 0; i < ticks; i++) {
          invoke('x11_pointer_event', { x: lastX, y: lastY, button, kind: 'wheel' }).catch(ignoreNonFatal('X11ServerView'));
        }
      } else if (dx !== 0) {
        const button = dx < 0 ? 6 : 7;
        invoke('x11_pointer_event', { x: lastX, y: lastY, button, kind: 'wheel' }).catch(ignoreNonFatal('X11ServerView'));
      }
    };

    const onNativeWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const coords = mapCanvasCoordinates(e);
      lastX = coords.x;
      lastY = coords.y;
      const scale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 320 : 1;
      accumY += e.deltaY * scale;
      accumX += e.deltaX * scale;
      if (wheelRaf === null) {
        wheelRaf = requestAnimationFrame(flushWheel);
      }
    };

    canvas.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      if (wheelRaf !== null) cancelAnimationFrame(wheelRaf);
      canvas.removeEventListener('wheel', onNativeWheel);
    };
  }, [status?.running, status?.mode]);

  const handleCopyDisplay = () => {
    const disp = status?.display_env || '127.0.0.1:0.0';
    navigator.clipboard.writeText(`export DISPLAY=${disp}`);
    setCopiedDisplay(true);
    setTimeout(() => setCopiedDisplay(false), 1600);
  };

  const handleSaveScreenshot = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const dataUrl = canvas.toDataURL('image/png');
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const savedPath = await invoke<string | null>('save_base64_image_with_dialog', {
        defaultName: `x11_display_${stamp}.png`,
        dataUrl,
        title: t('screenshot_save_title'),
      });
      if (savedPath) {
        setSavedToast(t('screenshot_saved_toast', { path: savedPath }));
        setTimeout(() => setSavedToast(null), 3500);
      }
    } catch (err: unknown) {
      setErrorMsg(String(err));
    }
  };

  const handleAskAiWithScreen = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dataUrl = canvas.toDataURL('image/png');
    onOpenCopilot?.();
    requestCopilotAsk({
      prompt: t('vnc_ask_ai_default_prompt'),
      attachment: {
        id: `x11-shot-${Date.now()}`,
        name: `x11_screen_${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`,
        kind: 'image',
        content: dataUrl,
        sizeBytes: Math.round(dataUrl.length * 0.75),
        mimeType: 'image/png',
      },
      autoSend: false,
    });
  };

  const isRunning = Boolean(status?.running);
  const windows = status?.windows || [];
  const isEmbeddedMode = (status?.mode || selectedMode) === 'embedded';
  const canInteractEmbedded = isRunning && status?.mode === 'embedded';

  useEffect(() => {
    const shouldCapture = Boolean(isActive && canInteractEmbedded && viewportFocused);
    setRemoteKeyboardCapture(session.id, 'x11', shouldCapture);
    return () => {
      setRemoteKeyboardCapture(session.id, 'x11', false);
    };
  }, [session.id, isActive, canInteractEmbedded, viewportFocused]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<RemoteHookKeyPayload>('remote-hook-key', (ev) => {
      if (disposed || !canInteractEmbedded) return;
      const p = ev.payload;
      if (!p || p.session_id !== session.id || p.protocol !== 'x11') return;
      const keysym = vkToX11Keysym(p.vk, p.shift);
      if (keysym !== null) {
        const modifiers = (p.shift ? 1 : 0) | 64; // Mod4Mask
        invoke('x11_key_event', { keysym, pressed: p.down, modifiers }).catch(
          ignoreNonFatal('X11ServerView')
        );
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(ignoreNonFatal('X11ServerView'));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [session.id, canInteractEmbedded]);
  const compactToolbar = isSplitMode || (viewportSize.w > 0 && viewportSize.w < 860);
  const ultraCompactToolbar = viewportSize.w > 0 && viewportSize.w < 540;
  const hideDisplayPill = viewportSize.w > 0 && viewportSize.w < 380;

  return (
    <div
      onContextMenu={(e) => e.preventDefault()}
      className="w-full h-full min-h-0 min-w-0 flex flex-col bg-[#0c1220] text-slate-200 overflow-hidden select-none"
    >
      {/* Control Toolbar */}
      <div className="h-9 px-2.5 border-b border-slate-800/90 bg-slate-950/80 flex items-center justify-between gap-2 text-xs shrink-0 overflow-hidden">
        <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
          <span
            className={`inline-flex items-center justify-center gap-1.5 h-6 ${
              compactToolbar ? 'w-6 px-0' : 'px-2'
            } rounded border text-[11px] leading-none font-medium shrink-0 whitespace-nowrap ${
              isRunning
                ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                : 'bg-slate-900 border-slate-800 text-slate-400'
            }`}
            title={isRunning ? t('x11_status_running') : t('x11_status_stopped')}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                isRunning ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'
              }`}
            />
            {!compactToolbar && <span>{isRunning ? t('x11_status_running') : t('x11_status_stopped')}</span>}
          </span>

          {/* Mode Selector */}
          <select
            value={selectedMode}
            onChange={(e) => {
              const nextMode = e.target.value as 'embedded' | 'external';
              setSelectedMode(nextMode);
              if (isRunning) {
                handleStartServer(nextMode);
              }
            }}
            className={`h-6 px-2 rounded bg-slate-900 border border-slate-700/80 text-[11px] leading-none text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer min-w-0 ${
              ultraCompactToolbar ? 'max-w-[96px]' : compactToolbar ? 'max-w-[140px]' : 'max-w-[260px]'
            } truncate`}
          >
            <option value="embedded">{t('x11_mode_embedded')}</option>
            <option value="external">{t('x11_mode_external')}</option>
          </select>

          {/* Active DISPLAY Copy Pill */}
          {!hideDisplayPill && (
            <button
              type="button"
              onClick={handleCopyDisplay}
              className="inline-flex items-center gap-1 h-6 px-2 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] leading-none font-mono text-cyan-300 transition-colors cursor-pointer min-w-0 truncate"
              title={`${t('copy')}: export DISPLAY=${status?.display_env || '127.0.0.1:0.0'}`}
            >
              {!compactToolbar && <span className="text-slate-400 shrink-0">{t('x11_display_label')}:</span>}
              <span className="truncate">{status?.display_env || '127.0.0.1:0.0'}</span>
              {copiedDisplay ? (
                <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              ) : (
                <Copy className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              )}
            </button>
          )}

          {!compactToolbar && (
            <span className="inline-flex items-center gap-1 h-6 px-2 rounded bg-slate-900/90 border border-slate-800 text-[11px] leading-none text-slate-400 font-mono shrink-0 whitespace-nowrap">
              {t('x11_clients_label')}: <strong className="text-slate-200">{status?.connected_clients ?? 0}</strong>
            </span>
          )}

          {savedToast && !ultraCompactToolbar && (
            <span
              className="inline-flex items-center h-6 px-2 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[11px] leading-none truncate max-w-[180px]"
              title={savedToast}
            >
              {savedToast}
            </span>
          )}
        </div>

        {/* Right Actions */}
        <div className="flex items-center gap-1 shrink-0">
          {isEmbeddedMode && (
            <>
              <button
                type="button"
                disabled={!canInteractEmbedded}
                onClick={() => setScaleMode((m) => (m === 'fit' ? 'actual' : 'fit'))}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  compactToolbar ? 'w-6 px-0' : 'px-2'
                } rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] leading-none text-slate-300 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0`}
                title={scaleMode === 'fit' ? t('vnc_scale_fit') : t('vnc_scale_actual')}
              >
                {scaleMode === 'fit' ? (
                  <Maximize2 className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                ) : (
                  <Minimize2 className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                )}
                {!compactToolbar && <span>{scaleMode === 'fit' ? t('vnc_scale_fit') : t('vnc_scale_actual')}</span>}
              </button>

              <button
                type="button"
                disabled={!canInteractEmbedded}
                onClick={handleSaveScreenshot}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  compactToolbar ? 'w-6 px-0' : 'px-2'
                } rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] leading-none text-slate-300 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0`}
                title={t('x11_screenshot_btn')}
              >
                <Camera className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                {!compactToolbar && <span>{t('x11_screenshot_btn')}</span>}
              </button>

              <button
                type="button"
                disabled={!canInteractEmbedded}
                onClick={handleAskAiWithScreen}
                className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                  compactToolbar ? 'w-6 px-0' : 'px-2.5'
                } rounded bg-gradient-to-r from-indigo-600/80 to-sky-600/80 hover:from-indigo-500 hover:to-sky-500 border border-indigo-400/40 text-white text-[11px] leading-none font-medium shadow-xs transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0`}
                title={t('vnc_ask_ai_screen_tip')}
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                {!compactToolbar && <span>{t('vnc_ask_ai_screen')}</span>}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => {
              refreshStatus();
              invoke('x11_request_refresh').catch(ignoreNonFatal('X11ServerView'));
            }}
            className="inline-flex items-center justify-center h-6 w-6 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer shrink-0"
            title={t('refresh')}
          >
            <RefreshCw className="w-3.5 h-3.5 shrink-0" />
          </button>

          {onToggleTabFullscreen && (
            <button
              type="button"
              onClick={onToggleTabFullscreen}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                compactToolbar && !isTabFullscreen ? 'w-6 px-0' : 'px-2'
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
              {(!compactToolbar || isTabFullscreen) && (
                <span>{isTabFullscreen ? t('tab_exit_fullscreen') : t('tab_fullscreen')}</span>
              )}
            </button>
          )}

          {isRunning ? (
            <button
              type="button"
              onClick={handleStopServer}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                compactToolbar ? 'w-6 px-0' : 'px-2.5'
              } rounded bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/40 text-rose-300 text-[11px] leading-none font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0`}
              title={t('x11_stop_btn')}
            >
              <Square className="w-3.5 h-3.5 fill-current shrink-0" />
              {!compactToolbar && <span>{t('x11_stop_btn')}</span>}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => handleStartServer()}
              className={`inline-flex items-center justify-center gap-1.5 h-6 ${
                compactToolbar ? 'w-6 px-0' : 'px-2.5'
              } rounded bg-emerald-600 hover:bg-emerald-500 border border-emerald-500/40 text-white text-[11px] leading-none font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0`}
              title={t('x11_start_btn')}
            >
              <Play className="w-3.5 h-3.5 fill-current shrink-0" />
              {!compactToolbar && <span>{t('x11_start_btn')}</span>}
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="px-4 py-2 bg-rose-950/60 border-b border-rose-700/50 text-xs text-rose-200 flex items-center justify-between">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-rose-300 hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main X11 Display Viewport */}
      <div
        ref={viewportRef}
        tabIndex={0}
        onFocus={() => setViewportFocused(true)}
        onBlur={() => setViewportFocused(false)}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onContextMenu={(e) => e.preventDefault()}
        className={`flex-1 min-h-0 min-w-0 relative flex items-center justify-center bg-[#070b14] outline-none ${
          scaleMode === 'fit' ? 'overflow-hidden' : 'overflow-auto p-2'
        }`}
      >
        {status?.mode === 'external' && isRunning ? (
          <div className="max-w-lg rounded-2xl border border-slate-800/90 bg-slate-900/75 p-6 text-center space-y-3 shadow-2xl">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-indigo-500/20 border border-indigo-500/40 flex items-center justify-center text-indigo-300">
              <ExternalLink className="w-6 h-6" />
            </div>
            <h4 className="text-sm font-semibold text-white">{t('x11_external_running_title')}</h4>
            <p className="text-xs text-slate-400 leading-relaxed">{t('x11_external_running_desc')}</p>
            {status.external_client_used && (
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-slate-950 border border-slate-800 font-mono text-[11px] text-cyan-300">
                <Cpu className="w-3.5 h-3.5 text-indigo-400" />
                <span>{status.external_client_used}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="relative flex items-center justify-center w-full h-full">
            {(() => {
              const fbW = status?.screen_width || 1280;
              const fbH = status?.screen_height || 800;
              let fitStyle: React.CSSProperties | undefined;
              if (scaleMode === 'fit' && fbW > 0 && fbH > 0 && viewportSize.w > 32 && viewportSize.h > 32) {
                const availW = Math.max(1, viewportSize.w);
                const availH = Math.max(1, viewportSize.h);
                const scale = Math.min(availW / fbW, availH / fbH);
                fitStyle = {
                  width: `${Math.max(1, Math.floor(fbW * scale))}px`,
                  height: `${Math.max(1, Math.floor(fbH * scale))}px`,
                };
              }
              return (
                <canvas
                  ref={canvasRef}
                  width={fbW}
                  height={fbH}
                  style={fitStyle}
                  onMouseDown={(e) => handlePointerEvent(e, 'down')}
                  onMouseMove={(e) => handlePointerEvent(e, 'move')}
                  onMouseUp={(e) => handlePointerEvent(e, 'up')}
                  onMouseLeave={handleCanvasMouseLeave}
                  className={`bg-[#0c1220] ${
                    scaleMode === 'fit' ? 'block' : 'rounded-lg border border-slate-800/90 shadow-2xl'
                  } ${
                    scaleMode === 'fit' && !fitStyle ? 'w-full h-full' : ''
                  }`}
                />
              );
            })()}

            {/* Helpful Quick-Start Overlay when 0 X11 Windows or Floating Override-Redirect Layers are Mapped */}
            {isRunning && windows.length === 0 && layerCount === 0 && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
                <div className="max-w-md rounded-2xl border border-slate-800/90 bg-slate-950/88 backdrop-blur-md p-5 text-left space-y-2.5 shadow-2xl">
                  <div className="flex items-center gap-2.5">
                    <div className="p-2 rounded-xl bg-indigo-500/20 border border-indigo-500/35 text-indigo-300">
                      <Monitor className="w-5 h-5" />
                    </div>
                    <div>
                      <h4 className="text-xs font-semibold text-white">{t('x11_guide_title')}</h4>
                      <p className="text-[11px] font-mono text-cyan-300">
                        DISPLAY={status?.display_env || '127.0.0.1:0.0'} (TCP {status?.listen_port || 6000})
                      </p>
                    </div>
                  </div>
                  <div className="space-y-1.5 text-[11px] text-slate-300 leading-relaxed pt-1">
                    <p>{t('x11_guide_step1')}</p>
                    <p>{t('x11_guide_step2')}</p>
                    <p>{t('x11_guide_step3')}</p>
                  </div>
                  {!hasReceivedFrame && (
                    <div className="text-[10px] text-slate-500 font-mono pt-1">
                      X11R6 Core Protocol · BIG-REQUESTS · 24/32-bit TrueColor
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom Active X11 Window Taskbar */}
      <div className="h-9 px-3 border-t border-slate-800/90 bg-slate-950/85 flex items-center justify-between gap-2 text-[11px] overflow-x-auto">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-slate-400 font-medium shrink-0 flex items-center gap-1">
            <AppWindow className="w-3.5 h-3.5 text-indigo-400" />
            <span>{t('x11_windows_label')}:</span>
          </span>
          {windows.length === 0 ? (
            <span className="text-slate-500">{t('x11_no_windows')}</span>
          ) : (
            <div className="flex items-center gap-1.5">
              {windows.map((win) => (
                <div
                  key={win.id}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-slate-200"
                >
                  <span className="truncate max-w-[160px] font-medium">{win.title}</span>
                  <span className="text-[10px] font-mono text-slate-500">
                    {win.width}×{win.height}
                  </span>
                  <button
                    type="button"
                    onClick={() => invoke('x11_close_window', { windowId: win.id }).catch(ignoreNonFatal('X11ServerView'))}
                    className="text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
                    title={t('x11_close_win_tip')}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
