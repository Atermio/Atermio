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
  Maximize2,
  Minimize2,
  ExternalLink,
  Cpu,
} from 'lucide-react';
import { Session, X11ServerStatus, X11WindowSummary } from '../types';
import { useI18n } from '../utils/i18n';

interface X11FrameEventPayload {
  width: number;
  height: number;
  rgba_base64: string;
  windows: X11WindowSummary[];
  connected_clients: number;
}

interface X11ServerViewProps {
  session: Session;
  isActive?: boolean;
  onUpdateSessionStatus?: (status: Session['connectionStatus']) => void;
  onOpenCopilot?: () => void;
}

function domKeyToX11Keysym(e: React.KeyboardEvent): number | null {
  if (e.key === 'Enter') return 0xff0d;
  if (e.key === 'Backspace') return 0xff08;
  if (e.key === 'Tab') return 0xff09;
  if (e.key === 'Escape') return 0xff1b;
  if (e.key.length === 1) {
    const code = e.key.charCodeAt(0);
    if (code >= 32 && code <= 126) {
      return code;
    }
  }
  return null;
}

export const X11ServerView: React.FC<X11ServerViewProps> = ({
  session,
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
  const [copiedDisplay, setCopiedDisplay] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hasReceivedFrame, setHasReceivedFrame] = useState(false);

  const refreshStatus = useCallback(async () => {
    try {
      const st = await invoke<X11ServerStatus>('get_x11_server_status');
      setStatus(st);
      onUpdateSessionStatus?.(st.running ? 'connected' : 'disconnected');
      return st;
    } catch (err: any) {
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
          invoke('x11_request_refresh').catch(() => {});
        }
      } catch (err: any) {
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
      onUpdateSessionStatus?.('disconnected');
    } catch (err: any) {
      setErrorMsg(String(err));
    }
  };

  // Auto-initialize X11 Server on mount if not already running
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const current = await refreshStatus();
      if (cancelled) return;
      if (!current?.running) {
        await handleStartServer(session.x11Mode || 'embedded');
      } else if (current.mode === 'embedded') {
        invoke('x11_request_refresh').catch(() => {});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session.id]);

  // Subscribe to live composited RGBA frames from Rust X11R6 server
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<X11FrameEventPayload>('x11-frame', (ev) => {
      if (disposed) return;
      const payload = ev.payload;
      if (!payload || !canvasRef.current) return;
      const canvas = canvasRef.current;
      if (canvas.width !== payload.width || canvas.height !== payload.height) {
        canvas.width = payload.width;
        canvas.height = payload.height;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      try {
        const bin = atob(payload.rgba_base64);
        const bytes = new Uint8ClampedArray(bin.length);
        for (let i = 0; i < bin.length; i++) {
          bytes[i] = bin.charCodeAt(i);
        }
        if (bytes.length === payload.width * payload.height * 4) {
          const imgData = new ImageData(bytes, payload.width, payload.height);
          ctx.putImageData(imgData, 0, 0);
          setHasReceivedFrame(true);
        }
      } catch {
        // Ignore transient decode frame issue
      }

      setStatus((prev) =>
        prev
          ? {
              ...prev,
              running: true,
              mode: 'embedded',
              screen_width: payload.width,
              screen_height: payload.height,
              windows: payload.windows,
              connected_clients: payload.connected_clients,
            }
          : prev
      );
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const mapCanvasCoordinates = (e: React.MouseEvent<HTMLCanvasElement>): { x: number; y: number } => {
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
    if (kind === 'down') {
      viewportRef.current?.focus();
    }
    const { x, y } = mapCanvasCoordinates(e);
    const button = mapMouseButton(e.button);
    invoke('x11_pointer_event', { x, y, button, kind }).catch(() => {});
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!status?.running || status.mode !== 'embedded') return;
    const keysym = domKeyToX11Keysym(e);
    if (keysym !== null) {
      e.preventDefault();
      invoke('x11_key_event', { keysym, pressed: true }).catch(() => {});
    }
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!status?.running || status.mode !== 'embedded') return;
    const keysym = domKeyToX11Keysym(e);
    if (keysym !== null) {
      e.preventDefault();
      invoke('x11_key_event', { keysym, pressed: false }).catch(() => {});
    }
  };

  const handleCopyDisplay = () => {
    const disp = status?.display_env || '127.0.0.1:0.0';
    navigator.clipboard.writeText(`export DISPLAY=${disp}`);
    setCopiedDisplay(true);
    setTimeout(() => setCopiedDisplay(false), 1600);
  };

  const handleSaveScreenshot = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dataUrl = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `x11_display_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleAskAiWithScreen = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dataUrl = canvas.toDataURL('image/png');
    onOpenCopilot?.();
    window.dispatchEvent(
      new CustomEvent('aiterminal-copilot-ask', {
        detail: {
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
        },
      })
    );
  };

  const isRunning = Boolean(status?.running);
  const windows = status?.windows || [];

  return (
    <div className="w-full h-full flex flex-col bg-[#0c1220] text-slate-200 overflow-hidden select-none">
      {/* Control Toolbar */}
      <div className="px-3 py-2 border-b border-slate-800/90 bg-slate-950/80 flex items-center justify-between gap-2 flex-wrap text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-medium ${
              isRunning
                ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                : 'bg-slate-900 border-slate-800 text-slate-400'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isRunning ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'
              }`}
            />
            <span>{isRunning ? t('x11_status_running') : t('x11_status_stopped')}</span>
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
            className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700/80 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
          >
            <option value="embedded">{t('x11_mode_embedded')}</option>
            <option value="external">{t('x11_mode_external')}</option>
          </select>

          {/* Active DISPLAY Copy Pill */}
          <button
            type="button"
            onClick={handleCopyDisplay}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] font-mono text-cyan-300 transition-colors cursor-pointer"
            title={t('copy')}
          >
            <span className="text-slate-400">{t('x11_display_label')}:</span>
            <span>{status?.display_env || '127.0.0.1:0.0'}</span>
            {copiedDisplay ? (
              <Check className="w-3 h-3 text-emerald-400" />
            ) : (
              <Copy className="w-3 h-3 text-slate-400" />
            )}
          </button>

          <span className="px-2 py-0.5 rounded bg-slate-900/90 border border-slate-800 text-[11px] text-slate-400 font-mono">
            {t('x11_clients_label')}: <strong className="text-slate-200">{status?.connected_clients ?? 0}</strong>
          </span>
        </div>

        {/* Right Actions */}
        <div className="flex items-center gap-1.5">
          {status?.mode === 'embedded' && isRunning && (
            <>
              <button
                type="button"
                onClick={() => setScaleMode((m) => (m === 'fit' ? 'actual' : 'fit'))}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] text-slate-300 cursor-pointer"
                title={scaleMode === 'fit' ? t('vnc_scale_actual') : t('vnc_scale_fit')}
              >
                {scaleMode === 'fit' ? (
                  <Maximize2 className="w-3.5 h-3.5 text-sky-400" />
                ) : (
                  <Minimize2 className="w-3.5 h-3.5 text-sky-400" />
                )}
                <span>{scaleMode === 'fit' ? t('vnc_scale_fit') : t('vnc_scale_actual')}</span>
              </button>

              <button
                type="button"
                onClick={handleSaveScreenshot}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] text-slate-300 cursor-pointer"
              >
                <Camera className="w-3.5 h-3.5 text-cyan-400" />
                <span>{t('x11_screenshot_btn')}</span>
              </button>

              <button
                type="button"
                onClick={handleAskAiWithScreen}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-gradient-to-r from-indigo-600/80 to-sky-600/80 hover:from-indigo-500 hover:to-sky-500 text-white text-[11px] font-medium shadow-xs cursor-pointer"
                title={t('vnc_ask_ai_screen_tip')}
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{t('vnc_ask_ai_screen')}</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => {
              refreshStatus();
              invoke('x11_request_refresh').catch(() => {});
            }}
            className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-400 hover:text-white cursor-pointer"
            title={t('refresh')}
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>

          {isRunning ? (
            <button
              type="button"
              onClick={handleStopServer}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/40 text-rose-300 text-[11px] font-medium cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>{t('x11_stop_btn')}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => handleStartServer()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold cursor-pointer"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>{t('x11_start_btn')}</span>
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
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onContextMenu={(e) => e.preventDefault()}
        className="flex-1 min-h-0 relative flex items-center justify-center overflow-auto bg-[#070b14] outline-none p-2"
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
            <canvas
              ref={canvasRef}
              width={status?.screen_width || 1280}
              height={status?.screen_height || 800}
              onMouseDown={(e) => handlePointerEvent(e, 'down')}
              onMouseMove={(e) => handlePointerEvent(e, 'move')}
              onMouseUp={(e) => handlePointerEvent(e, 'up')}
              className={`rounded-lg border border-slate-800/90 shadow-2xl bg-[#0c1220] ${
                scaleMode === 'fit' ? 'max-w-full max-h-full object-contain' : ''
              }`}
            />

            {/* Helpful Quick-Start Overlay when 0 X11 Windows are Mapped */}
            {isRunning && windows.length === 0 && (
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
                    onClick={() => invoke('x11_close_window', { windowId: win.id }).catch(() => {})}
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
