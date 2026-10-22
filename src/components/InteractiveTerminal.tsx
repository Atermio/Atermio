import React, { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { colorizeStreamPayload } from '../utils/terminalColorizer';

interface InteractiveTerminalProps {
  /** PTY 会话 ID（同时用作事件名后缀） */
  id: string;
  /** 远程会话配置（null 表示本地） */
  remoteSession: any | null;
  command: string;
  cwd: string | null;
  isActive?: boolean;
  /** 前序历史命令与输出（注入 xterm 普通缓冲区，使用户在运行 top 等命令时可向上自由滚动查看历史） */
  initialHistory?: string;
  /** 程序退出：退出码 + 留下的文本 */
  onExit: (exitCode: number, transcript: string) => void;
}

/**
 * 真实伪终端视图：用于 top / htop / watch / vim / less / man / REPL 等全屏或交互式程序。
 * 键盘输入、窗口尺寸、屏幕缓冲区、鼠标滚动等全部由 xterm.js 原生处理，表现与原生 Linux 终端一致。
 */
export const InteractiveTerminal: React.FC<InteractiveTerminalProps> = ({
  id,
  remoteSession,
  command,
  cwd,
  isActive = true,
  initialHistory,
  onExit,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const isUserScrolledUpRef = useRef(false);
  const pendingPtyChunksRef = useRef<string[]>([]);
  const performScrollRef = useRef<(deltaY: number, lineCount?: number) => void>(() => {});
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  // 仅针对 top/htop 命令（含 sudo top）预填前序历史输出到 normal buffer，使其支持向上翻滚查看前序历史
  // 其余全屏程序（watch、vim、nano 等）严格遵循原生 Linux 行为，进入独占备用屏幕且不滚动历史
  const isTop = /^(sudo(\s+-[a-zA-Z]+(\s+\S+)?)*\s+)?(top|htop)\b/i.test(command.trim());

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let exited = false;
    const unlisteners: UnlistenFn[] = [];

    const term = new Terminal({
      fontFamily: '"Cascadia Mono", "JetBrains Mono", Consolas, "Courier New", monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 10000,
      scrollSensitivity: 1.5,
      fastScrollSensitivity: 5,
      convertEol: false,
      macOptionIsMeta: true,
      theme: {
        background: '#090d16',
        foreground: '#e2e8f0',
        cursor: '#34d399',
        cursorAccent: '#090d16',
        selectionBackground: '#334155',
        black: '#1e293b',
        red: '#f87171',
        green: '#34d399',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e2e8f0',
        brightBlack: '#64748b',
        brightRed: '#fca5a5',
        brightGreen: '#6ee7b7',
        brightYellow: '#fde68a',
        brightBlue: '#93c5fd',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#ffffff',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    // 打开终端后立即强制聚焦，防止焦点遗留在外层输入框或被浏览器抢走
    const ensureFocus = () => {
      if (disposed || exited) return;
      term.focus();
    };
    ensureFocus();
    requestAnimationFrame(ensureFocus);
    setTimeout(ensureFocus, 50);
    setTimeout(ensureFocus, 150);

    const safeFit = () => {
      if (!host.clientWidth || !host.clientHeight) return;
      try {
        fit.fit();
      } catch {
        /* 容器尚未布局完成 */
      }
    };
    safeFit();

    // 仅针对 top 命令（含 sudo top）预填前序历史输出到 normal buffer，使其支持向上翻滚查看前序历史
    // 关键机制：在历史末尾追加 term.rows 个换行符，将历史行完整推入 scrollback 缓冲区，
    // 从而防止 top 启动时的全屏重绘（\x1b[H\x1b[J）覆盖抹除视口内的前序历史行！
    if (isTop && initialHistory) {
      const historyFormatted = initialHistory.replace(/\r?\n/g, '\r\n');
      const padRows = Math.max(term.rows || 24, 30);
      term.write(historyFormatted + '\r\n' + '\r\n'.repeat(padRows), () => {
        term.scrollToBottom();
      });
    } else {
      const trimmedCmd = command.trim();
      const isSshOrShell = /^(sudo(\s+-[a-zA-Z]+(\s+\S+)?)*\s+)?(ssh|sftp|telnet|ftp|su\b|sudo\s+-i|sudo\s+-s)/i.test(trimmedCmd);
      if (isSshOrShell) {
        term.write(`\x1b[1;38;2;52;211;153m[● NESTED SESSION]\x1b[0m \x1b[38;2;103;232;249m${trimmedCmd}\x1b[0m\r\n\x1b[90mConnecting to remote host with xterm-256color...\x1b[0m\r\n\r\n`);
      }
    }

    // 统一的平滑滚轮/翻页处理核心逻辑（支持 top/htop 顺滑查阅前序命令历史）
    const performScroll = (deltaY: number, lineCount: number = 3) => {
      if (!isTop || !termRef.current) return;
      const term = termRef.current;

      if (deltaY < 0) {
        // 向上滚轮：向上顺滑翻阅前序命令与输出
        term.scrollLines(-lineCount);
        isUserScrolledUpRef.current = term.buffer.active.viewportY < term.buffer.active.baseY;
      } else {
        // 向下滚轮：向最新内容方向回滚
        term.scrollLines(lineCount);
        if (term.buffer.active.viewportY >= term.buffer.active.baseY) {
          isUserScrolledUpRef.current = false;
          // 视口已回到底部，立即刷新积压的最新 top live 画面
          const chunks = pendingPtyChunksRef.current.splice(0);
          if (chunks.length) {
            term.write(chunks.join(''));
          }
        }
      }
    };
    performScrollRef.current = performScroll;

    // 快捷键处理：Ctrl+C 复制/中断，Ctrl+V 粘贴，PageUp / PageDown 顺滑翻页
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const key = ev.key.toLowerCase();
      if ((ev.ctrlKey || ev.metaKey) && key === 'c' && term.hasSelection()) {
        navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && key === 'c') {
        if (term.hasSelection()) navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      if ((ev.ctrlKey || ev.metaKey) && key === 'v') {
        navigator.clipboard
          ?.readText()
          .then((t) => t && term.paste(t))
          .catch(() => {});
        return false;
      }
      if (isTop && (key === 'pageup' || (ev.shiftKey && key === 'pageup'))) {
        ev.preventDefault();
        performScroll(-1, Math.max(1, term.rows - 2));
        return false;
      }
      if (isTop && (key === 'pagedown' || (ev.shiftKey && key === 'pagedown'))) {
        ev.preventDefault();
        performScroll(1, Math.max(1, term.rows - 2));
        return false;
      }
      return true;
    });

    const scrollSub = term.onScroll((newY) => {
      if (isTop) {
        isUserScrolledUpRef.current = newY < term.buffer.active.baseY;
        if (!isUserScrolledUpRef.current && pendingPtyChunksRef.current.length > 0) {
          const chunks = pendingPtyChunksRef.current.splice(0);
          if (chunks.length) {
            term.write(chunks.join(''));
          }
        }
      }
    });

    const dataSub = term.onData((data) => {
      if (exited) return;
      if (isTop && isUserScrolledUpRef.current) {
        // 用户交互（按键、退出等）：立即拉回底部并刷新最新看板
        isUserScrolledUpRef.current = false;
        term.scrollToBottom();
        const chunks = pendingPtyChunksRef.current.splice(0);
        if (chunks.length) {
          term.write(chunks.join(''));
        }
      }
      if (!isTop) {
        term.scrollToBottom();
      }
      invoke('write_pty', { id, data }).catch(() => {});
    });
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (exited) return;
      invoke('resize_pty', { id, cols, rows }).catch(() => {});
    });

    const finish = (code: number) => {
      if (exited) return;
      exited = true;
      // 仅全屏独占且清理屏幕的 TUI 程序（vim/watch/htop）退出时不向终端主滚动视图追加遗留画面
      // more/less/ssh/man/git/apt 等命令退出后必须完整保留输出内容，与原生终端行为一致
      const isAlternateScreenExclusive = /^(top|watch|htop|atop|btop|vim|vi|nano|micro|emacs|tmux|screen)\b/i.test(command.trim());
      if (isAlternateScreenExclusive) {
        onExitRef.current(code, '');
        return;
      }
      const buf = term.buffer.normal;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        lines.push(buf.getLine(i)?.translateToString(true) ?? '');
      }
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      while (lines.length && !lines[0].trim()) lines.shift();
      onExitRef.current(code, lines.join('\n'));
    };

    const start = async () => {
      unlisteners.push(
        await listen<string>(`pty-data-${id}`, (e) => {
          let payload = e.payload;
          if (isTop) {
            // 关键：拦截所有鼠标捕获模式序列，确保滚轮始终用于平滑翻滚历史记录，避免被程序捕获为光标乱跳
            payload = payload.replace(/\x1b\[\?(?:9|100[0-7]|1015)[hl]/g, '');

            if (isUserScrolledUpRef.current) {
              // 用户正在主屏翻阅历史，将 top 的刷新帧暂存，切勿写入 normal 历史屏以免污染覆盖
              pendingPtyChunksRef.current.push(payload);
              if (pendingPtyChunksRef.current.length > 10) {
                pendingPtyChunksRef.current.shift();
              }
              return;
            }
          }

          let writeData = payload;
          if (!isTop && termRef.current) {
            const isAlt = termRef.current.buffer.active.type === 'alternate';
            writeData = colorizeStreamPayload(payload, isAlt);
          }

          term.write(writeData);
        })
      );
      unlisteners.push(await listen<number>(`pty-exit-${id}`, (e) => finish(Number(e.payload))));
      if (disposed) return;
      safeFit();
      try {
        await invoke('spawn_interactive_command', {
          id,
          session: remoteSession,
          command,
          cwd,
          cols: term.cols,
          rows: term.rows,
        });
      } catch (err) {
        term.write(`\r\n\x1b[31m${String(err)}\x1b[0m\r\n`);
        setTimeout(() => finish(-1), 50);
        return;
      }
      term.focus();
    };
    start();

    // 全局键盘事件兜底：若焦点短暂滑落至 body 或宿主外层，按下任意键自动拉回 xterm 辅助输入区
    const handleGlobalKeyDown = (_ev: KeyboardEvent) => {
      if (disposed || exited) return;
      const active = document.activeElement;
      if (!active || active === document.body || active === host || active.tagName === 'BODY') {
        term.focus();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown, true);

    // 关键：在 capture 捕获阶段拦截鼠标滚轮，确保在 xterm.js 内部 stopPropagation 之前先行处理
    // top 专属机制：滚轮向上切换到主屏 (normal buffer) 查阅命令历史，绝不污染重复 top 画面；滚轮向底部自动切回 live top 看板
    const handleHostWheel = (e: WheelEvent) => {
      if (isTop && termRef.current) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        performScroll(e.deltaY, 3);
      }
    };
    host.addEventListener('wheel', handleHostWheel, { capture: true, passive: false });


    const ro = new ResizeObserver(() => safeFit());
    ro.observe(host);

    return () => {
      disposed = true;
      host.removeEventListener('wheel', handleHostWheel, { capture: true });
      window.removeEventListener('keydown', handleGlobalKeyDown, true);
      ro.disconnect();
      unlisteners.forEach((u) => u());
      scrollSub.dispose();
      dataSub.dispose();
      resizeSub.dispose();
      if (!exited) {
        invoke('close_pty', { id }).catch(() => {});
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // 仅在挂载时启动一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // 切回该标签页 / 分屏时重新适配尺寸并聚焦
  useEffect(() => {
    if (!isActive) return;
    const t = setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* ignore */
      }
      termRef.current?.focus();
    }, 30);
    return () => clearTimeout(t);
  }, [isActive]);

  return (
    <div
      className="absolute inset-0 z-40 bg-[#090d16] px-2 py-1.5 outline-none focus:outline-none"
      onWheel={(e) => {
        if (isTop && termRef.current) {
          e.preventDefault();
          performScrollRef.current(e.deltaY, 3);
        }
      }}
      // 阻止冒泡：避免外层容器点击时把焦点抢回到命令输入框
      onClick={(e) => {
        e.stopPropagation();
        termRef.current?.focus();
      }}
      onMouseDown={(e) => {
        // 注意：切勿在此调用 e.preventDefault()，否则会导致浏览器滚动条无法被鼠标拖拽！
        e.stopPropagation();
        termRef.current?.focus();
      }}
      onContextMenu={(e) => {
        // 右键：有选中则复制，否则粘贴（与 PuTTY / Xshell / Windows Terminal 一致）
        e.preventDefault();
        e.stopPropagation();
        const term = termRef.current;
        if (!term) return;
        if (term.hasSelection()) {
          navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
          term.clearSelection();
        } else {
          navigator.clipboard
            ?.readText()
            .then((t) => t && term.paste(t))
            .catch(() => {});
        }
        term.focus();
      }}
    >
      <div ref={hostRef} className="w-full h-full" />
    </div>
  );
};
