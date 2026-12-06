import { record } from 'rrweb';
import type { eventWithTime } from 'rrweb';
import { invoke } from '@tauri-apps/api/core';
import { RecordingMarker } from '../types';
import { ignoreNonFatal, reportNonFatalError } from './errorHandling';

interface SessionDomBuffer {
  queue: string[];
  flushChain: Promise<void>;
}

const activeBuffers = new Map<string, SessionDomBuffer>();
let stopRrwebObserver: (() => void) | null = null;
let flushInterval: ReturnType<typeof setInterval> | null = null;

const FLUSH_INTERVAL_MS = 1200;
const FLUSH_BATCH_SIZE = 60;

/**
 * Redacts common inline credential tokens before writing DOM input events to disk.
 */
function redactInlineSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9\-_.=]{16,}/g, '$1***REDACTED***')
    .replace(/\b(sk-|ghp_|github_pat_|glpat-|AKIA)[A-Za-z0-9\-_.=]{16,}/g, '$1***REDACTED***');
}

function isSensitiveInputElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (el.getAttribute('type')?.toLowerCase() === 'password') return true;
  if (el.getAttribute('data-sensitive') === 'true') return true;
  if (el.classList.contains('rr-mask') || el.closest('.rr-mask')) return true;
  return false;
}

function enqueueFlush(sessionId: string): Promise<void> {
  const buf = activeBuffers.get(sessionId);
  if (!buf) return Promise.resolve();
  if (buf.queue.length === 0) return buf.flushChain;

  const batch = buf.queue.splice(0, buf.queue.length);
  buf.flushChain = buf.flushChain
    .then(async () => {
      try {
        await invoke('append_recording_rrweb_events', {
          sessionId,
          eventsJson: batch,
        });
      } catch (err) {
        console.warn('[domRecorder] Failed flushing rrweb event batch:', err);
      }
    })
    .catch(ignoreNonFatal('domRecorder'));
  return buf.flushChain;
}

function ensureObserverRunning(isAdditionalSession: boolean): void {
  if (stopRrwebObserver) {
    if (isAdditionalSession) {
      try {
        record.takeFullSnapshot(true);
      } catch (err) {
        console.warn('[domRecorder] takeFullSnapshot failed for concurrent session:', err);
      }
    }
    return;
  }

  const stopFn = record({
    emit(event: eventWithTime) {
      let serialized: string;
      try {
        serialized = JSON.stringify(event);
      } catch {
        return;
      }
      for (const [sid, buf] of activeBuffers.entries()) {
        buf.queue.push(serialized);
        if (buf.queue.length >= FLUSH_BATCH_SIZE) {
          void enqueueFlush(sid);
        }
      }
    },
    sampling: {
      mousemove: 40,
      mouseInteraction: true,
      scroll: 60,
      input: 'all',
      media: 800,
    },
    inlineStylesheet: true,
    collectFonts: false,
    recordCanvas: false,
    blockClass: 'rr-block',
    maskTextClass: 'rr-mask',
    maskInputOptions: {
      password: true,
    },
    maskInputFn(text: string, element: HTMLElement | null): string {
      if (isSensitiveInputElement(element)) {
        return '*'.repeat(Math.min(Math.max(text.length, 6), 12));
      }
      return redactInlineSecrets(text);
    },
    maskTextFn(text: string): string {
      if (!text.trim()) return text;
      return '••••••';
    },
    slimDOMOptions: {
      script: true,
      comment: true,
      headFavicon: true,
      headWhitespace: true,
      headMetaDescKeywords: true,
      headMetaSocial: true,
      headMetaRobots: true,
      headMetaHttpEquiv: true,
      headMetaAuthorship: true,
      headMetaVerification: true,
    },
    errorHandler(err: unknown) {
      console.warn('[domRecorder] rrweb internal warning:', err);
      return true;
    },
  });

  stopRrwebObserver = stopFn || null;

  if (!flushInterval) {
    flushInterval = setInterval(() => {
      for (const sid of activeBuffers.keys()) {
        void enqueueFlush(sid);
      }
    }, FLUSH_INTERVAL_MS);
  }
}

function stopObserverIfIdle(): void {
  if (activeBuffers.size > 0) return;
  if (stopRrwebObserver) {
    try {
      stopRrwebObserver();
    } catch (nonFatalErr) {
      reportNonFatalError('domRecorder', nonFatalErr);
    }
    stopRrwebObserver = null;
  }
  if (flushInterval) {
    clearInterval(flushInterval);
    flushInterval = null;
  }
}

export function isDomRecordingSession(sessionId: string): boolean {
  return activeBuffers.has(sessionId);
}

/**
 * Formats a duration in seconds automatically into compact `h / m / s` units
 * (e.g. `45s`, `2m 05s`, `1h 04m 12s`).
 */
export function formatDurationHms(secs: number, round = false): string {
  const safe = Number.isFinite(secs) ? Math.max(0, secs) : 0;
  const total = round ? Math.round(safe) : Math.floor(safe);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  }
  if (m > 0) {
    return `${m}m ${String(s).padStart(2, '0')}s`;
  }
  return `${s}s`;
}

/**
 * Starts full cross-platform DOM UI recording (scrolling, typing, mouse movement, AI cards, xterm DOM)
 * synchronized with the Rust `.cast` recording for `sessionId`.
 */
export function startDomRecording(sessionId: string): void {
  if (activeBuffers.has(sessionId)) return;
  const hadOther = activeBuffers.size > 0;
  activeBuffers.set(sessionId, {
    queue: [],
    flushChain: Promise.resolve(),
  });
  ensureObserverRunning(hadOther);
}

/**
 * Stops DOM recording for `sessionId` and guarantees all buffered events are flushed to disk
 * before returning so the backend can safely close the sidecar file.
 */
export async function stopDomRecording(sessionId: string): Promise<void> {
  const buf = activeBuffers.get(sessionId);
  if (!buf) return;

  // Flush remaining events while buffer is still registered
  await enqueueFlush(sessionId);
  activeBuffers.delete(sessionId);
  stopObserverIfIdle();
}

export interface OfflineRrwebHtmlOptions {
  title: string;
  host: string;
  protocol: string;
  durationSecs: number;
  markers: RecordingMarker[];
  rrwebEventsJson: string;
}

/**
 * Generates a 100% offline, zero-CDN, single-file HTML player embedding rrweb Replayer
 * along with the recorded DOM stream, responsive auto-fit viewport, and chapter markers.
 */
export async function buildOfflineRrwebHtml(opts: OfflineRrwebHtmlOptions): Promise<string> {
  const rrwebUmdModule = await import('virtual:rrweb-umd');
  const rrwebScript = rrwebUmdModule.default.replace(/<\/script/gi, '<\\/script');
  const safeEventsJson = opts.rrwebEventsJson.replace(/<\/script/gi, '<\\/script');
  const safeMarkersJson = JSON.stringify(opts.markers || []).replace(/<\/script/gi, '<\\/script');
  const safeTitle = (opts.title || 'AITerminal Replay')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const safeSubtitle = [opts.host, opts.protocol ? opts.protocol.toUpperCase() : '']
    .filter(Boolean)
    .join(' · ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${safeTitle} — AITerminal UI Replay</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #060a14; color: #e2e8f0; display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
  header { padding: 10px 18px; border-bottom: 1px solid #1e293b; display: flex; align-items: center; justify-content: space-between; background: #0c1220; flex-shrink: 0; }
  header h1 { margin: 0; font-size: 14px; font-weight: 600; color: #f1f5f9; }
  .meta { font-size: 12px; color: #94a3b8; }
  main { flex: 1; display: flex; min-height: 0; overflow: hidden; }
  #stage { flex: 1; display: flex; align-items: center; justify-content: center; overflow: hidden; background: #050811; padding: 12px; position: relative; }
  #viewportBox { position: relative; overflow: hidden; border-radius: 10px; border: 1px solid #1e293b; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.65); background: #090d16; }
  #playerHost { transform-origin: top left; }
  aside { width: 250px; border-left: 1px solid #1e293b; background: #090f1d; padding: 12px; overflow-y: auto; flex-shrink: 0; }
  aside h2 { margin: 0 0 10px 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; }
  .marker { padding: 7px 9px; border-radius: 8px; cursor: pointer; font-size: 12px; margin-bottom: 6px; border: 1px solid #1e293b; background: #0f172a; transition: border-color 0.15s; }
  .marker:hover { border-color: #6366f1; }
  .marker-time { font-family: ui-monospace, Consolas, monospace; font-size: 10px; color: #38bdf8; }
  .marker-label { margin-top: 2px; color: #e2e8f0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  footer { padding: 10px 18px; border-top: 1px solid #1e293b; background: #0c1220; display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
  button, select { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; border-radius: 8px; padding: 6px 12px; cursor: pointer; font-size: 12px; }
  button.primary { background: #4f46e5; border-color: #6366f1; color: #fff; font-weight: 600; }
  button.active { background: rgba(79, 70, 229, 0.25); border-color: #6366f1; color: #c7d2fe; }
  button:hover { border-color: #6366f1; }
  input[type=range] { flex: 1; accent-color: #6366f1; cursor: pointer; }
  .replayer-wrapper { position: relative; display: block; }
  .replayer-wrapper iframe { border: none; display: block; background: #090d16; }
  .replayer-mouse {
    position: absolute; width: 22px; height: 22px; pointer-events: none; z-index: 9999;
    transition: left 0.05s linear, top 0.05s linear;
    background-size: contain; background-repeat: no-repeat;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24'%3E%3Cpath d='M4 2.5L4 20.5L9.2 15.6L13.1 22.4L15.7 21L11.8 14.3L18.8 14.3L4 2.5Z' fill='%23f8fafc' stroke='%230f172a' stroke-width='1.8' stroke-linejoin='round'/%3E%3C/svg%3E");
    filter: drop-shadow(0 2px 4px rgba(0,0,0,0.75));
  }
  .replayer-mouse::after {
    content: ''; display: inline-block; width: 20px; height: 20px;
    background: rgba(99, 102, 241, 0.75); border-radius: 100%;
    transform: translate(-50%, -50%); opacity: 0.35;
  }
  .replayer-mouse.active::after { animation: click 0.2s ease-in-out 1; }
  .replayer-mouse-tail { position: absolute; pointer-events: none; }
  @keyframes click { 0% { opacity: 0.4; width: 20px; height: 20px; } 50% { opacity: 0.8; width: 10px; height: 10px; } }
</style>
</head>
<body>
<header>
  <div>
    <h1>${safeTitle}</h1>
    <div class="meta">${safeSubtitle}</div>
  </div>
  <div class="meta">AITerminal Offline Interactive UI Replay</div>
</header>
<main>
  <div id="stage">
    <div id="viewportBox">
      <div id="playerHost"></div>
    </div>
  </div>
  <aside id="markersPane">
    <h2>Timeline Markers</h2>
    <div id="markersList"></div>
  </aside>
</main>
<footer>
  <button id="playBtn" class="primary">Play</button>
  <button id="restartBtn">Restart</button>
  <span id="timeLabel" class="meta" style="font-family: ui-monospace, Consolas, monospace; min-width: 92px; text-align: center;">00:00 / 00:00</span>
  <input id="seek" type="range" min="0" max="100" step="0.1" value="0" />
  <button id="skipBtn" class="active">Skip Idle</button>
  <select id="speed">
    <option value="0.5">0.5x</option>
    <option value="1" selected>1x</option>
    <option value="2">2x</option>
    <option value="4">4x</option>
    <option value="8">8x</option>
  </select>
</footer>
<script>${rrwebScript}</script>
<script>
(function() {
  const EVENTS = ${safeEventsJson};
  const MARKERS = ${safeMarkersJson};
  const stage = document.getElementById('stage');
  const viewportBox = document.getElementById('viewportBox');
  const playerHost = document.getElementById('playerHost');
  const playBtn = document.getElementById('playBtn');
  const restartBtn = document.getElementById('restartBtn');
  const seek = document.getElementById('seek');
  const skipBtn = document.getElementById('skipBtn');
  const speedSel = document.getElementById('speed');
  const timeLabel = document.getElementById('timeLabel');
  const markersList = document.getElementById('markersList');

  function fmt(sec) {
    const total = Math.max(0, Math.floor(sec));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return h + 'h ' + String(m).padStart(2, '0') + 'm ' + String(s).padStart(2, '0') + 's';
    if (m > 0) return m + 'm ' + String(s).padStart(2, '0') + 's';
    return s + 's';
  }

  let recW = 1280, recH = 800;
  for (const ev of EVENTS) {
    if (ev && ev.type === 4 && ev.data && ev.data.width && ev.data.height) {
      recW = ev.data.width;
      recH = ev.data.height;
      break;
    }
  }

  function updateScale() {
    const pad = 24;
    const availW = Math.max(200, stage.clientWidth - pad);
    const availH = Math.max(150, stage.clientHeight - pad);
    const scale = Math.min(availW / recW, availH / recH, 1.5);
    viewportBox.style.width = Math.round(recW * scale) + 'px';
    viewportBox.style.height = Math.round(recH * scale) + 'px';
    playerHost.style.width = recW + 'px';
    playerHost.style.height = recH + 'px';
    playerHost.style.transform = 'scale(' + scale + ')';
  }

  let skipInactive = true;
  let playing = false;
  let curSec = 0;

  const replayer = new window.rrweb.Replayer(EVENTS, {
    root: playerHost,
    speed: 1,
    skipInactive: true,
    showWarning: false,
    showDebug: false,
    triggerFocus: false,
    mouseTail: { duration: 400, lineCap: 'round', lineWidth: 2.5, strokeStyle: '#6366f1' }
  });

  const meta = replayer.getMetaData();
  const totalSec = Math.max((meta.totalTime || 0) / 1000, ${Math.max(opts.durationSecs, 0.1).toFixed(2)});
  seek.max = totalSec.toFixed(2);
  timeLabel.textContent = fmt(0) + ' / ' + fmt(totalSec);

  replayer.on('resize', (dim) => {
    if (dim && dim.width && dim.height) {
      recW = dim.width;
      recH = dim.height;
      updateScale();
    }
  });

  replayer.on('finish', () => {
    playing = false;
    curSec = totalSec;
    seek.value = totalSec;
    timeLabel.textContent = fmt(totalSec) + ' / ' + fmt(totalSec);
    playBtn.textContent = 'Replay';
    replayer.enableInteract();
  });

  function rafLoop() {
    if (playing) {
      curSec = Math.min(totalSec, Math.max(0, replayer.getCurrentTime() / 1000));
      seek.value = curSec;
      timeLabel.textContent = fmt(curSec) + ' / ' + fmt(totalSec);
      requestAnimationFrame(rafLoop);
    }
  }

  playBtn.onclick = () => {
    if (playing) {
      playing = false;
      replayer.pause(Math.round(curSec * 1000));
      replayer.enableInteract();
      playBtn.textContent = 'Play';
    } else {
      if (curSec >= totalSec - 0.05) curSec = 0;
      playing = true;
      replayer.disableInteract();
      replayer.play(Math.round(curSec * 1000));
      playBtn.textContent = 'Pause';
      requestAnimationFrame(rafLoop);
    }
  };

  restartBtn.onclick = () => {
    playing = false;
    curSec = 0;
    replayer.pause(0);
    replayer.enableInteract();
    seek.value = 0;
    timeLabel.textContent = fmt(0) + ' / ' + fmt(totalSec);
    playBtn.textContent = 'Play';
  };

  seek.oninput = () => {
    playing = false;
    curSec = parseFloat(seek.value || '0');
    replayer.pause(Math.round(curSec * 1000));
    replayer.enableInteract();
    timeLabel.textContent = fmt(curSec) + ' / ' + fmt(totalSec);
    playBtn.textContent = 'Play';
  };

  speedSel.onchange = () => {
    replayer.setConfig({ speed: parseFloat(speedSel.value || '1') });
  };

  skipBtn.onclick = () => {
    skipInactive = !skipInactive;
    skipBtn.classList.toggle('active', skipInactive);
    replayer.setConfig({ skipInactive });
  };

  if (MARKERS.length === 0) {
    markersList.innerHTML = '<div class="meta">No markers recorded.</div>';
  } else {
    MARKERS.forEach((m) => {
      const div = document.createElement('div');
      div.className = 'marker';
      const tDiv = document.createElement('div');
      tDiv.className = 'marker-time';
      tDiv.textContent = '[' + fmt(m.time) + '] ' + (m.kind || 'marker').toUpperCase();
      const lDiv = document.createElement('div');
      lDiv.className = 'marker-label';
      lDiv.textContent = m.label || '';
      div.appendChild(tDiv);
      div.appendChild(lDiv);
      div.onclick = () => {
        playing = false;
        curSec = Math.min(totalSec, Math.max(0, m.time || 0));
        replayer.pause(Math.round(curSec * 1000));
        replayer.enableInteract();
        seek.value = curSec;
        timeLabel.textContent = fmt(curSec) + ' / ' + fmt(totalSec);
        playBtn.textContent = 'Play';
      };
      markersList.appendChild(div);
    });
  }

  replayer.pause(0);
  replayer.enableInteract();
  updateScale();
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(updateScale).observe(stage);
  }
  window.addEventListener('resize', updateScale);
})();
</script>
</body>
</html>`;
}
