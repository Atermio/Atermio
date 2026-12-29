import React, { useEffect, useRef, useState, useMemo, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Replayer } from 'rrweb';
import type { eventWithTime } from 'rrweb';
import 'rrweb/dist/style.css';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Z_LAYER } from '../utils/zIndex';
import {
  Play,
  Pause,
  RotateCcw,
  Bookmark,
  Search,
  Download,
  FileCode2,
  Sparkles,
  BookOpen,
  Wrench,
  Loader2,
  Check,
  Copy,
  FastForward,
  MonitorPlay,
  Terminal as TerminalIcon,
  Maximize2,
  Minimize2,
  ZoomIn,
  ZoomOut,
  PanelRightOpen,
  PanelRightClose,
} from 'lucide-react';
import { AiConfig, CastPlaybackData, RecordingMeta } from '../types';
import { useI18n } from '../utils/i18n';
import { useTheme } from '../utils/theme';
import {
  getAppearance,
  getEffectiveTerminalFontFamily,
  useAppearance,
} from '../utils/appearance';
import { stripAnsi } from '../utils/logging';
import { getSavedAiSkills, parseSkillMarkdown, saveAiSkills } from '../utils/aiSkills';
import { PrivacyMasker, isPrivacyMaskingEnabled } from '../utils/privacyMasker';
import { buildOfflineRrwebHtml, formatDurationHms } from '../utils/domRecorder';
import { MarkdownRenderer } from './MarkdownRenderer';
import { reportNonFatalError } from '../utils/errorHandling';

interface SessionReplayPlayerProps {
  recording: RecordingMeta;
  aiConfig?: AiConfig;
}

export const SessionReplayPlayer: React.FC<SessionReplayPlayerProps> = ({
  recording,
  aiConfig,
}) => {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const { appearance, terminalFontFamily } = useAppearance();

  // Terminal (.cast) refs
  const termContainerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  // Full-UI (rrweb) refs
  const stageRef = useRef<HTMLDivElement>(null);
  const viewportBoxRef = useRef<HTMLDivElement>(null);
  const rrwebHostRef = useRef<HTMLDivElement>(null);
  const replayerRef = useRef<Replayer | null>(null);
  const recDimRef = useRef<{ width: number; height: number }>({ width: 1280, height: 800 });

  const [cast, setCast] = useState<CastPlaybackData | null>(null);
  const [domEvents, setDomEvents] = useState<eventWithTime[]>([]);
  const [domEventsRaw, setDomEventsRaw] = useState<string>('');
  const [viewMode, setViewMode] = useState<'ui' | 'terminal'>('terminal');
  const [uiDurationSecs, setUiDurationSecs] = useState<number>(0);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [speed, setSpeed] = useState<number>(1);
  const [compressIdle, setCompressIdle] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [exportingHtml, setExportingHtml] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showChapters, setShowChapters] = useState(false);
  const [zoomMode, setZoomMode] = useState<'fit' | number>('fit');
  const [computedZoomPct, setComputedZoomPct] = useState<number>(100);
  const zoomModeRef = useRef<'fit' | number>('fit');
  zoomModeRef.current = zoomMode;

  // AI distillation state
  const [aiBusy, setAiBusy] = useState<'report' | 'skill' | null>(null);
  const [aiResult, setAiResult] = useState<{ mode: 'report' | 'skill'; text: string } | null>(null);
  const [aiViewMode, setAiViewMode] = useState<'preview' | 'raw'>('preview');
  const [kbFilename, setKbFilename] = useState<string>('');
  const [skillNameInput, setSkillNameInput] = useState<string>('');
  const [skillSlashInput, setSkillSlashInput] = useState<string>('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [copiedAi, setCopiedAi] = useState(false);
  const aiScrollRef = useRef<HTMLDivElement>(null);

  const curEventIdxRef = useRef<number>(0);
  const curTimeRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);

  const hasDomReplay = domEvents.length >= 2;
  const totalDurationSecs =
    viewMode === 'ui' && hasDomReplay
      ? Math.max(uiDurationSecs, cast?.durationSecs || 0, 0.1)
      : Math.max(cast?.durationSecs || 0, 0);

  // Load both .cast data and optional .rrweb.ndjson sidecar
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPlaying(false);
    setCurrentTime(0);
    setAiResult(null);
    setDomEvents([]);
    setDomEventsRaw('');
    setUiDurationSecs(0);

    const loadAll = async () => {
      try {
        const [castData, rawDom] = await Promise.all([
          invoke<CastPlaybackData>('read_recording_cast', { path: recording.path }),
          recording.hasDomReplay
            ? invoke<string>('read_recording_rrweb', { castPath: recording.path }).catch(() => '[]')
            : Promise.resolve('[]'),
        ]);
        if (cancelled) return;

        let parsedDom: eventWithTime[] = [];
        if (rawDom && rawDom.length > 2) {
          try {
            const arr = JSON.parse(rawDom);
            if (Array.isArray(arr)) {
              parsedDom = arr as eventWithTime[];
            }
          } catch (parseErr) {
            console.warn('[SessionReplayPlayer] Failed parsing rrweb sidecar JSON:', parseErr);
          }
        }

        setCast(castData);
        setDomEvents(parsedDom);
        setDomEventsRaw(parsedDom.length >= 2 ? rawDom : '');
        setViewMode(parsedDom.length >= 2 ? 'ui' : 'terminal');
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(String(err));
          setLoading(false);
        }
      }
    };

    void loadAll();
    return () => {
      cancelled = true;
    };
  }, [recording.path, recording.hasDomReplay]);

  // Helper to scale rrweb stage viewport (auto-fit or manual 50%..200% zoom)
  const updateUiStageScale = useCallback(() => {
    const stage = stageRef.current;
    const box = viewportBoxRef.current;
    const host = rrwebHostRef.current;
    if (!stage || !box || !host) return;
    const availW = stage.clientWidth - 12;
    const availH = stage.clientHeight - 12;
    if (availW <= 40 || availH <= 40) return;

    const { width: recW, height: recH } = recDimRef.current;
    const zm = zoomModeRef.current;
    const scale =
      zm === 'fit'
        ? Math.max(0.2, Math.min(availW / recW, availH / recH, 2.0))
        : Math.max(0.4, Math.min(zm, 2.0));
    box.style.width = `${Math.round(recW * scale)}px`;
    box.style.height = `${Math.round(recH * scale)}px`;
    host.style.width = `${recW}px`;
    host.style.height = `${recH}px`;
    host.style.transform = `scale(${scale})`;
    setComputedZoomPct(Math.round(scale * 100));
  }, []);

  // Re-apply zoom immediately when user changes zoomMode, fullscreen, or sidebar visibility
  useEffect(() => {
    if (viewMode !== 'ui') return;
    requestAnimationFrame(updateUiStageScale);
    const tId = setTimeout(updateUiStageScale, 60);
    return () => clearTimeout(tId);
  }, [zoomMode, isFullscreen, showChapters, viewMode, updateUiStageScale]);

  // Allow Esc key to exit Theater Fullscreen cleanly
  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isFullscreen]);

  const speedRef = useRef(speed);
  speedRef.current = speed;
  const compressIdleRef = useRef(compressIdle);
  compressIdleRef.current = compressIdle;

  // Mount rrweb Replayer when in 'ui' mode
  useEffect(() => {
    if (viewMode !== 'ui' || domEvents.length < 2 || !rrwebHostRef.current) return;

    const host = rrwebHostRef.current;
    host.innerHTML = '';
    setPlaying(false);
    setCurrentTime(0);

    // Extract initial recorded viewport dimensions from Meta event (EventType.Meta === 4)
    let initW = 1280;
    let initH = 800;
    for (const ev of domEvents) {
      const meta = ev as { type?: number; data?: { width?: number; height?: number } };
      if (meta && meta.type === 4 && meta.data?.width && meta.data?.height) {
        initW = Number(meta.data.width);
        initH = Number(meta.data.height);
        break;
      }
    }
    recDimRef.current = { width: initW, height: initH };

    const replayer = new Replayer(domEvents, {
      root: host,
      speed: speedRef.current,
      skipInactive: compressIdleRef.current,
      showWarning: false,
      showDebug: false,
      triggerFocus: false,
      mouseTail: {
        duration: 420,
        lineCap: 'round',
        lineWidth: 2.5,
        strokeStyle: '#6366f1',
      },
    });
    replayerRef.current = replayer;

    const meta = replayer.getMetaData();
    const totalSec = Math.max((meta.totalTime || 0) / 1000, 0.1);
    setUiDurationSecs(totalSec);

    replayer.on('resize', (dim: unknown) => {
      const d = dim as { width?: number; height?: number } | null;
      if (d && d.width && d.height) {
        recDimRef.current = { width: d.width, height: d.height };
        updateUiStageScale();
      }
    });

    replayer.on('finish', () => {
      setPlaying(false);
      setCurrentTime(totalSec);
      try {
        replayer.enableInteract();
      } catch (nonFatalErr) { reportNonFatalError('SessionReplayPlayer', nonFatalErr); }
    });

    // Render initial frame at t=0 and allow selecting/copying text while paused
    replayer.pause(0);
    try {
      replayer.enableInteract();
    } catch (nonFatalErr) { reportNonFatalError('SessionReplayPlayer', nonFatalErr); }

    requestAnimationFrame(updateUiStageScale);
    const tFit = setTimeout(updateUiStageScale, 80);

    let resizeObserver: ResizeObserver | null = null;
    if (stageRef.current && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(updateUiStageScale);
      resizeObserver.observe(stageRef.current);
    }
    window.addEventListener('resize', updateUiStageScale);

    return () => {
      clearTimeout(tFit);
      window.removeEventListener('resize', updateUiStageScale);
      resizeObserver?.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      try {
        replayer.destroy();
      } catch (nonFatalErr) { reportNonFatalError('SessionReplayPlayer', nonFatalErr); }
      replayerRef.current = null;
      host.innerHTML = '';
    };
  }, [viewMode, domEvents, updateUiStageScale]);

  // Keep rrweb speed & skipInactive synced live without remounting Replayer
  useEffect(() => {
    if (replayerRef.current) {
      replayerRef.current.setConfig({ speed, skipInactive: compressIdle });
    }
  }, [speed, compressIdle]);

  // Smooth RAF timeline update while playing UI replay
  useEffect(() => {
    if (!playing || viewMode !== 'ui' || !replayerRef.current) return;
    let active = true;
    const tick = () => {
      if (!active || !replayerRef.current) return;
      const elapsedSec = Math.max(0, replayerRef.current.getCurrentTime() / 1000);
      setCurrentTime(Math.min(uiDurationSecs, elapsedSec));
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      active = false;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [playing, viewMode, uiDurationSecs]);

  const initialTerminalThemeRef = useRef(theme.terminal);
  initialTerminalThemeRef.current = theme.terminal;
  const emptyEventsNoticeRef = useRef(t('rec_empty_events_notice'));
  emptyEventsNoticeRef.current = t('rec_empty_events_notice');

  // Mount xterm canvas ONLY when in 'terminal' mode and `cast` changes
  useEffect(() => {
    if (viewMode !== 'terminal' || !termContainerRef.current || !cast) return;
    curEventIdxRef.current = 0;
    curTimeRef.current = 0;
    setCurrentTime(0);
    setPlaying(false);

    const initAppearance = getAppearance();
    const term = new Terminal({
      cursorBlink: false,
      disableStdin: true,
      convertEol: true,
      fontFamily: getEffectiveTerminalFontFamily(initAppearance),
      fontSize: Math.max(11, initAppearance.terminalFontSize),
      lineHeight: initAppearance.terminalLineHeight,
      theme: initialTerminalThemeRef.current,
      cols: Math.max(60, cast.width || 100),
      rows: Math.max(18, cast.height || 30),
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(termContainerRef.current);

    const doFit = () => {
      try {
        if (
          termContainerRef.current &&
          termContainerRef.current.clientWidth > 0 &&
          termContainerRef.current.clientHeight > 0
        ) {
          fit.fit();
        }
      } catch (nonFatalErr) { reportNonFatalError('SessionReplayPlayer', nonFatalErr); }
    };
    requestAnimationFrame(doFit);
    setTimeout(doFit, 80);

    termRef.current = term;
    fitRef.current = fit;

    const outputEventsCount = cast.events.filter((e) => e.code === 'o').length;
    if (outputEventsCount === 0) {
      term.writeln(`\x1b[33m[${emptyEventsNoticeRef.current}]\x1b[0m`);
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(doFit);
      resizeObserver.observe(termContainerRef.current);
    }
    window.addEventListener('resize', doFit);
    return () => {
      window.removeEventListener('resize', doFit);
      resizeObserver?.disconnect();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [viewMode, cast]);

  // Keep xterm theme & typography synced without remounting Terminal instance
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = theme.terminal;
    }
  }, [theme.terminal]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalFontFamily;
    term.options.fontSize = Math.max(11, appearance.terminalFontSize);
    term.options.lineHeight = appearance.terminalLineHeight;
    try {
      if (
        termContainerRef.current &&
        termContainerRef.current.clientWidth > 0 &&
        termContainerRef.current.clientHeight > 0
      ) {
        fitRef.current?.fit();
      }
    } catch (nonFatalErr) {
      reportNonFatalError('SessionReplayPlayer', nonFatalErr);
    }
  }, [terminalFontFamily, appearance.terminalFontSize, appearance.terminalLineHeight]);

  const resetToStart = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (viewMode === 'ui' && replayerRef.current) {
      replayerRef.current.pause(0);
      try {
        replayerRef.current.enableInteract();
      } catch (nonFatalErr) { reportNonFatalError('SessionReplayPlayer', nonFatalErr); }
      setCurrentTime(0);
      return;
    }
    termRef.current?.reset();
    curEventIdxRef.current = 0;
    curTimeRef.current = 0;
    setCurrentTime(0);
  }, [viewMode]);

  // Reconstruct exact frame at any target timestamp (works for both UI and Terminal modes)
  const seekTo = useCallback(
    (targetTime: number) => {
      if (viewMode === 'ui' && replayerRef.current) {
        const clamped = Math.max(0, Math.min(uiDurationSecs, targetTime));
        replayerRef.current.pause(Math.round(clamped * 1000));
        try {
          replayerRef.current.enableInteract();
        } catch (nonFatalErr) { reportNonFatalError('SessionReplayPlayer', nonFatalErr); }
        setCurrentTime(clamped);
        return;
      }
      if (!cast || !termRef.current) return;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const clamped = Math.max(0, Math.min(cast.durationSecs, targetTime));
      const term = termRef.current;
      term.reset();
      let idx = 0;
      const chunks: string[] = [];
      while (idx < cast.events.length && cast.events[idx].time <= clamped) {
        const ev = cast.events[idx];
        if (ev.code === 'o') {
          chunks.push(ev.data);
        }
        idx += 1;
      }
      if (chunks.length > 0) {
        term.write(chunks.join(''));
      }
      curEventIdxRef.current = idx;
      curTimeRef.current = clamped;
      setCurrentTime(clamped);
    },
    [viewMode, uiDurationSecs, cast]
  );

  // Terminal (.cast) playback scheduler
  useEffect(() => {
    if (viewMode !== 'terminal' || !playing || !cast || !termRef.current) return;
    if (cast.events.length === 0) {
      setPlaying(false);
      return;
    }
    let active = true;

    const step = () => {
      if (!active || !termRef.current) return;
      const idx = curEventIdxRef.current;
      if (idx >= cast.events.length) {
        setCurrentTime(cast.durationSecs);
        setPlaying(false);
        return;
      }

      const ev = cast.events[idx];
      let deltaSec = Math.max(0, ev.time - curTimeRef.current);
      if (compressIdle && deltaSec > 2.0) {
        deltaSec = 0.35;
      }
      const waitMs = Math.max(12, Math.round((deltaSec * 1000) / speed));

      timerRef.current = setTimeout(() => {
        if (!active || !termRef.current) return;
        if (ev.code === 'o') {
          termRef.current.write(ev.data);
        }
        curEventIdxRef.current = idx + 1;
        curTimeRef.current = ev.time;
        setCurrentTime(ev.time);
        step();
      }, waitMs);
    };

    step();
    return () => {
      active = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [viewMode, playing, cast, speed, compressIdle]);

  const handleTogglePlay = () => {
    if (viewMode === 'ui') {
      const replayer = replayerRef.current;
      if (!replayer) return;
      if (playing) {
        const nowSec = Math.min(uiDurationSecs, Math.max(0, replayer.getCurrentTime() / 1000));
        replayer.pause(Math.round(nowSec * 1000));
        try {
          replayer.enableInteract();
        } catch (nonFatalErr) { reportNonFatalError('SessionReplayPlayer', nonFatalErr); }
        setCurrentTime(nowSec);
        setPlaying(false);
      } else {
        const startSec = currentTime >= uiDurationSecs - 0.08 ? 0 : currentTime;
        try {
          replayer.disableInteract();
        } catch (nonFatalErr) { reportNonFatalError('SessionReplayPlayer', nonFatalErr); }
        replayer.play(Math.round(startSec * 1000));
        setCurrentTime(startSec);
        setPlaying(true);
      }
      return;
    }

    if (playing) {
      setPlaying(false);
    } else {
      if (!cast || cast.events.length === 0) {
        setStatusMsg(t('rec_empty_events_notice'));
        return;
      }
      if (curEventIdxRef.current >= cast.events.length) {
        resetToStart();
      }
      setPlaying(true);
    }
  };

  // Search across output events
  const searchHits = useMemo(() => {
    if (!cast || !searchQuery.trim()) return [];
    const q = searchQuery.trim().toLowerCase();
    const hits: { time: number; snippet: string }[] = [];
    for (const ev of cast.events) {
      if (ev.code !== 'o') continue;
      const clean = stripAnsi(ev.data).replace(/\r/g, '');
      const lower = clean.toLowerCase();
      const idx = lower.indexOf(q);
      if (idx !== -1) {
        const start = Math.max(0, idx - 24);
        const end = Math.min(clean.length, idx + q.length + 36);
        hits.push({
          time: ev.time,
          snippet: clean.slice(start, end).replace(/\n+/g, ' ').trim(),
        });
        if (hits.length >= 40) break;
      }
    }
    return hits;
  }, [cast, searchQuery]);

  const fmtTime = (secs: number) => formatDurationHms(secs);

  const handleExportHtml = async () => {
    setExportingHtml(true);
    try {
      const defaultName = `${recording.filename.replace(/\.cast$/i, '')}.html`;
      const savePath = await invoke<string | null>('pick_local_save_path', {
        defaultName,
        title: t('rec_export_html'),
        filter: 'HTML Replay (*.html)|*.html|All Files (*.*)|*.*',
        isDir: false,
      });
      if (!savePath) return;

      let html: string;
      if (hasDomReplay && domEventsRaw) {
        html = await buildOfflineRrwebHtml({
          title: cast?.title || recording.title,
          host: cast?.host || recording.host,
          protocol: cast?.protocol || recording.protocol,
          durationSecs: totalDurationSecs,
          markers: cast?.markers || [],
          rrwebEventsJson: domEventsRaw,
        });
      } else {
        html = await invoke<string>('export_recording_html', { castPath: recording.path });
      }
      await invoke('save_local_text_file', { path: savePath, content: html });
      setStatusMsg(t('rec_exported_ok'));
    } catch (err: unknown) {
      setStatusMsg(String(err));
    } finally {
      setExportingHtml(false);
    }
  };

  const handleExportCast = async () => {
    try {
      const raw = await invoke<string>('read_local_text_file', { path: recording.path });
      const savePath = await invoke<string | null>('pick_local_save_path', {
        defaultName: recording.filename,
        title: t('rec_export_cast'),
        filter: 'Asciinema Cast (*.cast)|*.cast|All Files (*.*)|*.*',
        isDir: false,
      });
      if (!savePath) return;
      await invoke('save_local_text_file', { path: savePath, content: raw });
      setStatusMsg(t('rec_exported_ok'));
    } catch (err: unknown) {
      setStatusMsg(String(err));
    }
  };

  const handleAiDistill = async (mode: 'report' | 'skill') => {
    const isLocalEndpoint =
      !!aiConfig?.baseUrl &&
      /(?:localhost|127\.0\.0\.1|0\.0\.0\.0)/i.test(aiConfig.baseUrl);
    if (!aiConfig?.apiKey && !isLocalEndpoint) {
      setStatusMsg(t('rec_ai_config_missing'));
      return;
    }
    const reqId = `rec-ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setAiBusy(mode);
    setAiViewMode(mode === 'report' ? 'preview' : 'raw');
    setAiResult({ mode, text: '' });
    setStatusMsg(null);

    let unlistenDelta: (() => void) | null = null;
    try {
      const rawTranscript = await invoke<string>('extract_recording_transcript', {
        castPath: recording.path,
        maxChars: 16000,
      });
      const privacyEnabled = isPrivacyMaskingEnabled();
      const masker = new PrivacyMasker();
      const safeTranscript = privacyEnabled ? masker.mask(rawTranscript) : rawTranscript;

      const prompt =
        mode === 'report'
          ? lang.startsWith('en')
            ? `Analyze this terminal session recording transcript and write a concise, structured Markdown Ops Postmortem / Runbook report (Background, Key Commands Executed, Issues Found, Root Cause & Resolution, Reusable Verification Commands):\n\n${safeTranscript}`
            : `请根据以下终端录屏轨迹，生成一份结构化的 Markdown 运维复盘与排障报告（包含：背景与目标、关键执行命令链、发现的问题与根因、解决步骤、可复用的验证命令）：\n\n${safeTranscript}`
          : lang.startsWith('en')
          ? `Distill the effective troubleshooting workflow from this terminal recording into a clean YAML-frontmatter SKILL.md document (fields: name, slash_command, scope, description, followed by clear reusable step-by-step instructions). Output ONLY the SKILL.md markdown:\n\n${safeTranscript}`
          : `请从以下终端录屏记录中去除试错噪音，提炼出一份标准 YAML Frontmatter 格式的 SKILL.md 技能文档（包含 name、slash_command、scope、description 及清晰可复用的分步排查指令）。请直接输出 SKILL.md 内容：\n\n${safeTranscript}`;

      const systemPrompt =
        mode === 'report'
          ? lang.startsWith('en')
            ? 'You are a senior SRE / DevOps postmortem analyst reviewing an offline historical terminal session recording. Summarize strictly from the provided transcript into a clean, well-structured Markdown Ops Postmortem / Runbook report. Never attempt to inspect a live host or invoke any tools.'
            : '你是资深 SRE / 运维复盘专家，正在离线审阅一份历史终端录屏文字轨迹。请严格基于提供的录屏记录直接输出清晰、结构化的 Markdown 运维复盘与排障报告，不要尝试连接或核验实时主机，不要调用任何工具。'
          : lang.startsWith('en')
          ? 'You are a DevOps automation architect distilling an offline historical terminal recording into a reusable Atermio SKILL.md document with YAML frontmatter (name, slash_command, scope, description) followed by clear step-by-step instructions. Output ONLY the clean SKILL.md markdown without tool calls.'
          : '你是运维自动化架构师，正在从历史终端录屏中离线提炼一份可复用的 Atermio SKILL.md 技能文档（含标准 YAML Frontmatter：name、slash_command、scope、description，以及去噪后的分步排查与操作指令）。请直接输出纯净的 SKILL.md 内容，不要调用任何工具。';

      let streamedRaw = '';
      let streamRafId: number | null = null;
      unlistenDelta = await listen<{ request_id?: string; delta?: string; reset?: boolean }>(
        'ai-chat-stream-delta',
        (ev) => {
          const payload = ev.payload;
          if (!payload || payload.request_id !== reqId) return;
          if (payload.reset) {
            streamedRaw = '';
          }
          if (payload.delta) {
            streamedRaw += payload.delta;
          }
          if (streamRafId === null) {
            streamRafId = requestAnimationFrame(() => {
              streamRafId = null;
              const display = privacyEnabled ? masker.restore(streamedRaw) : streamedRaw;
              setAiResult({ mode, text: display });
              if (aiScrollRef.current) {
                aiScrollRef.current.scrollTop = aiScrollRef.current.scrollHeight;
              }
            });
          }
        }
      );

      const envLabel = [cast?.protocol?.toUpperCase(), cast?.host].filter(Boolean).join(' · ') || null;
      const res = await invoke<{ reply: string }>('ask_ai_chat', {
        requestId: reqId,
        approvalMode: 'manual',
        history: [{ role: 'user', content: prompt }],
        terminalContext: '',
        apiKey: aiConfig.apiKey || null,
        baseUrl: aiConfig.baseUrl || null,
        model: aiConfig.model || null,
        systemPrompt,
        environment: envLabel,
        language: lang,
        toolsEnabled: false,
        sessionContext: null,
        kbSources: [],
        kbEnabled: false,
        mcpServers: [],
      });
      if (streamRafId !== null) {
        cancelAnimationFrame(streamRafId);
        streamRafId = null;
      }
      const finalReply = privacyEnabled ? masker.restore(res.reply || '') : (res.reply || '');
      setAiResult({ mode, text: finalReply });
      if (mode === 'report') {
        const safeBase = recording.filename.replace(/\.cast$/i, '');
        setKbFilename(`postmortem_${safeBase}.md`);
      } else {
        const cleaned = finalReply
          .replace(/^```(?:markdown|md)?\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        const parsed = parseSkillMarkdown(cleaned, recording.title || 'distilled-skill');
        setSkillNameInput(parsed.name || recording.title || 'Distilled Skill');
        setSkillSlashInput(parsed.slashCommand || '/distilled-skill');
      }
    } catch (err: unknown) {
      setStatusMsg(String(err));
      setAiResult((prev) => (prev && !prev.text ? null : prev));
    } finally {
      unlistenDelta?.();
      setAiBusy(null);
    }
  };

  const handleSaveAiToKb = async () => {
    if (!aiResult?.text) return;
    try {
      const safeTitle = recording.filename.replace(/\.cast$/i, '');
      const rawName = kbFilename.trim() || `postmortem_${safeTitle}.md`;
      const finalFilename = /\.md$/i.test(rawName) || /\.txt$/i.test(rawName) ? rawName : `${rawName}.md`;
      await invoke('save_managed_kb_note', {
        filename: finalFilename,
        content: aiResult.text,
      });
      setStatusMsg(`${t('rec_saved_to_kb_ok')} (${finalFilename})`);
    } catch (err: unknown) {
      setStatusMsg(String(err));
    }
  };

  const handleInstallAiSkill = () => {
    if (!aiResult?.text) return;
    const cleaned = aiResult.text
      .replace(/^```(?:markdown|md)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const parsed = parseSkillMarkdown(cleaned, recording.title || 'distilled-skill');
    const customName = skillNameInput.trim() || parsed.name;
    const rawSlash = (skillSlashInput.trim() || parsed.slashCommand || '/distilled-skill')
      .replace(/\s+/g, '-')
      .replace(/^\/+/, '');
    const customSlash = `/${rawSlash || 'distilled-skill'}`;
    const existing = getSavedAiSkills();
    saveAiSkills([
      ...existing,
      {
        ...parsed,
        id: `skill-rec-${Date.now()}`,
        name: customName,
        nameZh: lang.startsWith('zh') ? customName : parsed.nameZh,
        slashCommand: customSlash,
      },
    ]);
    setStatusMsg(`${t('rec_saved_to_skill_ok')} (${customSlash})`);
  };

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-slate-400 gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
        <span>{t('rec_loading')}</span>
      </div>
    );
  }

  if (error || !cast) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-rose-400 p-6">
        {error || t('rec_load_failed')}
      </div>
    );
  }

  const handleStepZoom = (delta: number) => {
    const base = zoomMode === 'fit' ? computedZoomPct / 100 : zoomMode;
    const next = Math.max(0.5, Math.min(2.0, Math.round((base + delta) * 20) / 20));
    setZoomMode(next);
  };

  return (
    <div
      className={
        isFullscreen
          ? `fixed inset-2 ${Z_LAYER.POPOVER} rounded-2xl border border-slate-700/90 shadow-2xl flex flex-col overflow-hidden bg-[#060a14] rr-block`
          : 'flex-1 flex flex-col min-h-0 overflow-hidden bg-[#060a14] rr-block'
      }
    >
      {/* Top Action Bar */}
      <div className="px-4 py-2 border-b border-slate-800/80 bg-[#080d18] flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="min-w-0 flex items-center gap-2.5">
          <div className="min-w-0">
            <div className="font-semibold text-slate-100 truncate">{cast.title}</div>
            <div className="text-[10px] text-slate-400 font-mono">
              {[cast.host, cast.protocol.toUpperCase(), fmtTime(totalDurationSecs)]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          {hasDomReplay && (
            <div className="bg-[#0b101d] p-0.5 rounded-lg border border-slate-700/80 flex items-center text-[11px] shrink-0">
              <button
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setViewMode('ui');
                }}
                className={`px-2 py-0.5 rounded transition-colors flex items-center gap-1 cursor-pointer ${
                  viewMode === 'ui'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <MonitorPlay className="w-3 h-3" />
                <span>{t('rec_mode_ui')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setViewMode('terminal');
                }}
                className={`px-2 py-0.5 rounded transition-colors flex items-center gap-1 cursor-pointer ${
                  viewMode === 'terminal'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <TerminalIcon className="w-3 h-3" />
                <span>{t('rec_mode_terminal')}</span>
              </button>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={aiBusy !== null}
            onClick={() => void handleAiDistill('report')}
            className="px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-300 flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            {aiBusy === 'report' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
            <span>{t('rec_ai_postmortem')}</span>
          </button>
          <button
            type="button"
            disabled={aiBusy !== null}
            onClick={() => void handleAiDistill('skill')}
            className="px-2.5 py-1 rounded-lg bg-cyan-600/15 hover:bg-cyan-600/30 border border-cyan-500/40 text-cyan-300 flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            {aiBusy === 'skill' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Wrench className="w-3 h-3" />}
            <span>{t('rec_ai_distill_skill')}</span>
          </button>
          <button
            type="button"
            disabled={exportingHtml}
            onClick={() => void handleExportHtml()}
            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            {exportingHtml ? (
              <Loader2 className="w-3 h-3 animate-spin text-emerald-400" />
            ) : (
              <FileCode2 className="w-3 h-3 text-emerald-400" />
            )}
            <span>{exportingHtml ? t('rec_exporting_html') : t('rec_export_html')}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleExportCast()}
            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1 cursor-pointer"
          >
            <Download className="w-3 h-3 text-sky-400" />
            <span>.cast</span>
          </button>
          <button
            type="button"
            onClick={() => setShowChapters((v) => !v)}
            className={`px-2 py-1 rounded-lg border flex items-center gap-1 cursor-pointer ${
              showChapters
                ? 'bg-indigo-600/20 border-indigo-500/40 text-indigo-300'
                : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300'
            }`}
            title={t('rec_toggle_chapters_tip')}
          >
            {showChapters ? <PanelRightClose className="w-3.5 h-3.5" /> : <PanelRightOpen className="w-3.5 h-3.5" />}
            <span>{t('rec_chapters_btn')} ({cast.markers.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setIsFullscreen((v) => !v)}
            className={`px-2 py-1 rounded-lg border flex items-center gap-1 cursor-pointer ${
              isFullscreen
                ? 'bg-indigo-600 text-white border-indigo-500'
                : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
            }`}
            title={isFullscreen ? t('rec_exit_fullscreen') : t('rec_fullscreen')}
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            <span>{isFullscreen ? t('rec_exit_fullscreen') : t('rec_fullscreen')}</span>
          </button>
        </div>
      </div>

      {statusMsg && (
        <div className="px-4 py-1.5 bg-indigo-500/10 border-b border-indigo-500/30 text-[11px] text-indigo-200 flex items-center justify-between">
          <span>{statusMsg}</span>
          <button
            type="button"
            onClick={() => setStatusMsg(null)}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            ×
          </button>
        </div>
      )}

      {/* Main Split: Replay Stage + Right Chapters/Search */}
      <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          {viewMode === 'ui' && hasDomReplay ? (
            <div
              ref={stageRef}
              className="flex-1 min-h-0 relative flex overflow-auto bg-[#050811] p-1.5"
            >
              <div
                ref={viewportBoxRef}
                className="relative m-auto shrink-0 overflow-hidden rounded-lg border border-slate-800 shadow-2xl bg-[#090d16]"
              >
                <div ref={rrwebHostRef} style={{ transformOrigin: 'top left' }} />
              </div>
              {!playing && (
                <div className="fixed md:absolute bottom-3 left-1/2 -translate-x-1/2 px-2.5 py-1 rounded-full bg-slate-950/85 border border-slate-700/80 text-[10px] text-slate-300 pointer-events-none select-none shadow-lg">
                  {t('rec_ui_pause_copy_hint')}
                </div>
              )}
            </div>
          ) : (
            <div ref={termContainerRef} className="flex-1 min-h-0 p-2 overflow-hidden bg-[#060a14]" />
          )}

          {/* AI Result Drawer (inline collapsible with live streaming & Markdown rendering) */}
          {aiResult && (
            <div className="max-h-80 min-h-[160px] border-t border-indigo-500/40 bg-[#0b1222] flex flex-col">
              <div className="px-3 py-1.5 border-b border-slate-800 flex items-center justify-between gap-2 text-xs flex-shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-semibold text-indigo-300 flex items-center gap-1.5 whitespace-nowrap">
                    {aiBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    {aiResult.mode === 'report' ? t('rec_ai_postmortem') : t('rec_ai_distill_skill')}
                  </span>
                  {aiBusy && (
                    <span className="text-[10px] text-indigo-300/80 animate-pulse whitespace-nowrap">
                      {t('rec_ai_streaming')}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-shrink-0">
                  {/* Rendered Markdown / Raw source toggle */}
                  <div className="inline-flex items-center rounded border border-slate-700/80 bg-[#070b14] p-0.5 text-[10px]">
                    <button
                      type="button"
                      onClick={() => setAiViewMode('preview')}
                      className={`px-1.5 py-0.5 rounded transition-colors cursor-pointer ${
                        aiViewMode === 'preview'
                          ? 'bg-indigo-600/80 text-white font-medium'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {t('rec_ai_view_preview')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAiViewMode('raw')}
                      className={`px-1.5 py-0.5 rounded transition-colors cursor-pointer ${
                        aiViewMode === 'raw'
                          ? 'bg-indigo-600/80 text-white font-medium'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {t('rec_ai_view_raw')}
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={!aiResult.text}
                    onClick={() => {
                      navigator.clipboard.writeText(aiResult.text).then(() => {
                        setCopiedAi(true);
                        setTimeout(() => setCopiedAi(false), 1800);
                      });
                    }}
                    className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 flex items-center gap-1 cursor-pointer disabled:opacity-40"
                  >
                    {copiedAi ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    {t('copy')}
                  </button>
                  {aiResult.mode === 'report' ? (
                    <button
                      type="button"
                      disabled={aiBusy !== null || !aiResult.text}
                      onClick={() => void handleSaveAiToKb()}
                      className="px-2 py-0.5 rounded bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-[11px] text-emerald-300 flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <BookOpen className="w-3 h-3" />
                      {t('rec_save_to_kb')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={aiBusy !== null || !aiResult.text}
                      onClick={handleInstallAiSkill}
                      className="px-2 py-0.5 rounded bg-indigo-600 hover:bg-indigo-500 text-[11px] text-white flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <Wrench className="w-3 h-3" />
                      {t('rec_install_skill')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setAiResult(null)}
                    className="px-1.5 text-slate-400 hover:text-white cursor-pointer"
                  >
                    ×
                  </button>
                </div>
              </div>
              {/* Editable target filename (KB report) or Skill name + slash command before saving */}
              {!aiBusy && aiResult.text && (
                <div className="px-3 py-1.5 border-b border-slate-800/80 bg-[#080d18] flex flex-wrap items-center gap-2 text-[11px] flex-shrink-0">
                  {aiResult.mode === 'report' ? (
                    <label className="flex items-center gap-1.5 flex-1 min-w-[200px]">
                      <span className="text-slate-400 whitespace-nowrap">
                        {t('rec_kb_filename_label')}:
                      </span>
                      <input
                        type="text"
                        value={kbFilename}
                        onChange={(e) => setKbFilename(e.target.value)}
                        placeholder={t('rec_kb_filename_placeholder')}
                        className="flex-1 min-w-0 bg-[#060a14] border border-slate-700/80 rounded px-2 py-0.5 text-[11px] font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                      />
                    </label>
                  ) : (
                    <>
                      <label className="flex items-center gap-1.5 flex-1 min-w-[160px]">
                        <span className="text-slate-400 whitespace-nowrap">
                          {t('rec_skill_name_label')}:
                        </span>
                        <input
                          type="text"
                          value={skillNameInput}
                          onChange={(e) => setSkillNameInput(e.target.value)}
                          className="flex-1 min-w-0 bg-[#060a14] border border-slate-700/80 rounded px-2 py-0.5 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 w-44">
                        <span className="text-slate-400 whitespace-nowrap">
                          {t('rec_skill_slash_label')}:
                        </span>
                        <input
                          type="text"
                          value={skillSlashInput}
                          onChange={(e) => setSkillSlashInput(e.target.value)}
                          className="flex-1 min-w-0 bg-[#060a14] border border-slate-700/80 rounded px-2 py-0.5 text-[11px] font-mono text-indigo-300 focus:outline-none focus:border-indigo-500"
                        />
                      </label>
                    </>
                  )}
                </div>
              )}
              <div
                ref={aiScrollRef}
                className="flex-1 overflow-auto p-3.5 text-xs select-text custom-scrollbar"
              >
                {!aiResult.text && aiBusy ? (
                  <div className="flex items-center gap-2 text-slate-400 py-4">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                    <span>{t('rec_ai_streaming')}</span>
                  </div>
                ) : aiViewMode === 'preview' ? (
                  <MarkdownRenderer content={aiResult.text} />
                ) : (
                  <pre className="text-[11px] font-mono text-slate-200 whitespace-pre-wrap leading-relaxed">
                    {aiResult.text}
                  </pre>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Sidebar: Chapters & Search Jump (collapsible for maximum viewport size) */}
        {showChapters && (
        <div className="w-full md:w-60 border-t md:border-t-0 md:border-l border-slate-800/80 bg-[#090f1d] flex flex-col flex-shrink-0 max-h-44 md:max-h-none">
          <div className="p-2.5 border-b border-slate-800/80">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('rec_search_jump_placeholder')}
                className="w-full pl-7 pr-2 py-1 rounded-lg bg-[#060a14] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
            {searchQuery.trim() ? (
              searchHits.length === 0 ? (
                <div className="text-[11px] text-slate-500 text-center py-6">{t('rec_no_search_hits')}</div>
              ) : (
                searchHits.map((h, i) => (
                  <button
                    key={i}
                    type="button"
                    onClick={() => {
                      setPlaying(false);
                      seekTo(h.time);
                    }}
                    className="w-full text-left p-2 rounded-lg bg-slate-900/70 hover:bg-indigo-600/20 border border-slate-800 hover:border-indigo-500/40 transition-colors cursor-pointer"
                  >
                    <div className="text-[10px] font-mono text-sky-400">{fmtTime(h.time)}</div>
                    <div className="text-[11px] font-mono text-slate-300 truncate">{h.snippet}</div>
                  </button>
                ))
              )
            ) : cast.markers.length === 0 ? (
              <div className="text-[11px] text-slate-500 text-center py-6">{t('rec_no_markers')}</div>
            ) : (
              cast.markers.map((m, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => {
                    setPlaying(false);
                    seekTo(m.time);
                  }}
                  className="w-full text-left p-2 rounded-lg bg-slate-900/70 hover:bg-indigo-600/20 border border-slate-800 hover:border-indigo-500/40 transition-colors cursor-pointer"
                >
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-amber-300 flex items-center gap-1">
                      <Bookmark className="w-2.5 h-2.5" />
                      {m.kind.toUpperCase()}
                    </span>
                    <span className="font-mono text-slate-400">{fmtTime(m.time)}</span>
                  </div>
                  <div className="text-[11px] text-slate-200 truncate mt-0.5">{m.label}</div>
                </button>
              ))
            )}
          </div>
        </div>
        )}
      </div>

      {/* Bottom Playback Transport Controls */}
      <div className="px-4 py-2.5 border-t border-slate-800/80 bg-[#080d18] flex items-center gap-2.5 select-none flex-wrap">
        <button
          type="button"
          onClick={handleTogglePlay}
          className="w-8 h-8 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white flex items-center justify-center cursor-pointer flex-shrink-0"
        >
          {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
        </button>
        <button
          type="button"
          onClick={() => {
            setPlaying(false);
            resetToStart();
          }}
          className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
          title={t('rec_restart')}
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>

        <span className="text-[11px] font-mono text-slate-400 min-w-[96px] text-center whitespace-nowrap flex-shrink-0">
          {fmtTime(currentTime)} / {fmtTime(totalDurationSecs)}
        </span>

        <input
          type="range"
          min={0}
          max={Math.max(totalDurationSecs, 0.1)}
          step={0.1}
          value={Math.min(currentTime, Math.max(totalDurationSecs, 0.1))}
          onChange={(e) => {
            setPlaying(false);
            seekTo(parseFloat(e.target.value));
          }}
          className="flex-1 accent-indigo-500 cursor-pointer"
        />

        {viewMode === 'ui' && hasDomReplay && (
          <div className="flex items-center gap-1 bg-slate-900 border border-slate-800 rounded-lg px-1 py-0.5 flex-shrink-0">
            <button
              type="button"
              onClick={() => handleStepZoom(-0.15)}
              className="p-1 rounded hover:bg-slate-800 text-slate-300 cursor-pointer"
              title={t('rec_zoom_out')}
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoomMode(zoomMode === 'fit' ? 1.0 : 'fit')}
              className={`px-1.5 py-0.5 rounded text-[11px] font-mono cursor-pointer transition-colors ${
                zoomMode === 'fit'
                  ? 'text-indigo-300 hover:bg-slate-800'
                  : 'bg-indigo-600/25 text-indigo-200'
              }`}
              title={t('rec_zoom_toggle_tip')}
            >
              {zoomMode === 'fit' ? `${t('rec_zoom_fit')} ${computedZoomPct}%` : `${computedZoomPct}%`}
            </button>
            <button
              type="button"
              onClick={() => handleStepZoom(0.15)}
              className="p-1 rounded hover:bg-slate-800 text-slate-300 cursor-pointer"
              title={t('rec_zoom_in')}
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoomMode(1.0)}
              className={`px-1.5 py-0.5 rounded text-[10px] font-mono cursor-pointer ${
                zoomMode === 1.0
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
              }`}
              title={t('rec_zoom_100_tip')}
            >
              1:1
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={() => setCompressIdle((v) => !v)}
          className={`px-2 py-1 rounded-lg border text-[11px] flex items-center gap-1 cursor-pointer flex-shrink-0 ${
            compressIdle
              ? 'bg-indigo-600/20 border-indigo-500/40 text-indigo-300'
              : 'bg-slate-900 border-slate-800 text-slate-400'
          }`}
          title={t('rec_skip_idle_tip')}
        >
          <FastForward className="w-3 h-3" />
          <span>{t('rec_skip_idle')}</span>
        </button>

        <select
          value={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
          className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200 cursor-pointer"
        >
          <option value={0.5}>0.5x</option>
          <option value={1}>1x</option>
          <option value={2}>2x</option>
          <option value={4}>4x</option>
          <option value={8}>8x</option>
        </select>
      </div>
    </div>
  );
};
