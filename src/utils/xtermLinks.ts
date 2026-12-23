import type { IDisposable, ILink, ILinkHandler, Terminal } from '@xterm/xterm';
import { openUrl } from '@tauri-apps/plugin-opener';

const HTTP_URL_PREFIX_RE = /^https?:\/\//i;
const PLAIN_URL_RE = /https?:\/\/[^\s"'<>`\]\)\u0000-\u001f]+/g;

/**
 * Safely opens an HTTP/HTTPS URL from terminal output in the user's default system browser
 * using Tauri's opener plugin (avoiding WebView2's blocked `window.open` and `confirm` popup).
 */
export function openTerminalExternalUrl(rawUrl: string): void {
  const trimmed = rawUrl.trim();
  if (!HTTP_URL_PREFIX_RE.test(trimmed)) {
    return;
  }
  openUrl(trimmed).catch((err) => {
    console.warn('Failed to open external terminal URL:', err);
  });
}

/**
 * Custom `@xterm/xterm` OSC 8 hyperlink handler (`\x1b]8;;<url>\x1b\\...`).
 * Replaces xterm.js's built-in `confirm() + window.open()` fallback so CLI auth links
 * (e.g. `agy`, `claude`, `codex`, `gh auth login`) launch directly in the OS browser.
 */
export function createXtermLinkHandler(): ILinkHandler {
  return {
    allowNonHttpProtocols: false,
    activate(_event: MouseEvent, text: string) {
      openTerminalExternalUrl(text);
    },
  };
}

function trimTrailingUrlPunctuation(url: string): string {
  let clean = url;
  while (clean.length > 0) {
    const last = clean[clean.length - 1];
    if ('.,;:!?'.includes(last)) {
      clean = clean.slice(0, -1);
      continue;
    }
    if (last === ')' && (clean.match(/\(/g)?.length || 0) < (clean.match(/\)/g)?.length || 0)) {
      clean = clean.slice(0, -1);
      continue;
    }
    if (last === ']' && (clean.match(/\[/g)?.length || 0) < (clean.match(/\]/g)?.length || 0)) {
      clean = clean.slice(0, -1);
      continue;
    }
    break;
  }
  return clean;
}

/**
 * Registers a lightweight plain-text HTTP/HTTPS URL link provider on an `@xterm/xterm` instance.
 * Joins consecutive soft-wrapped (`isWrapped`) buffer rows so long OAuth/callback URLs remain
 * clickable across multiple wrapped lines.
 */
export function registerXtermUrlLinkProvider(term: Terminal): IDisposable {
  return term.registerLinkProvider({
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void) {
      const buf = term.buffer.active;
      const targetIdx = bufferLineNumber - 1;
      if (targetIdx < 0 || targetIdx >= buf.length) {
        callback(undefined);
        return;
      }

      // Walk backward/forward across soft-wrapped rows belonging to the same logical line
      let startIdx = targetIdx;
      while (startIdx > 0 && targetIdx - startIdx < 24) {
        const line = buf.getLine(startIdx);
        if (!line || !line.isWrapped) break;
        startIdx--;
      }
      let endIdx = targetIdx;
      while (endIdx + 1 < buf.length && endIdx - startIdx < 32) {
        const nextLine = buf.getLine(endIdx + 1);
        if (!nextLine || !nextLine.isWrapped) break;
        endIdx++;
      }

      // Build joined logical text and parallel 1-based `(x, y)` cell-position map per UTF-16 unit
      let text = '';
      const posX: number[] = [];
      const posY: number[] = [];
      const reusableCell = buf.getNullCell();

      for (let lineIdx = startIdx; lineIdx <= endIdx; lineIdx++) {
        const line = buf.getLine(lineIdx);
        if (!line) continue;
        const isLast = lineIdx === endIdx;
        const rawLine = line.translateToString(isLast);
        const targetLen = rawLine.length;
        let emitted = 0;

        for (let col = 0; col < line.length && emitted < targetLen; col++) {
          const cell = line.getCell(col, reusableCell);
          if (!cell) continue;
          const width = cell.getWidth();
          if (width === 0) continue;
          const chars = cell.getChars() || ' ';
          for (let k = 0; k < chars.length && emitted < targetLen; k++) {
            text += chars[k];
            posX.push(col + 1);
            posY.push(lineIdx + 1);
            emitted++;
          }
        }
      }

      if (!text.includes('http://') && !text.includes('https://')) {
        callback(undefined);
        return;
      }

      const links: ILink[] = [];
      PLAIN_URL_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PLAIN_URL_RE.exec(text)) !== null) {
        const cleanUrl = trimTrailingUrlPunctuation(match[0]);
        if (!cleanUrl || cleanUrl.length <= 8) continue;
        const startOffset = match.index;
        const endOffset = startOffset + cleanUrl.length - 1;
        if (startOffset >= posX.length || endOffset >= posX.length) continue;

        const startY = posY[startOffset];
        const endY = posY[endOffset];
        if (bufferLineNumber < startY || bufferLineNumber > endY) continue;

        links.push({
          range: {
            start: { x: posX[startOffset], y: startY },
            end: { x: posX[endOffset], y: endY },
          },
          text: cleanUrl,
          decorations: {
            pointerCursor: true,
            underline: true,
          },
          activate(_ev: MouseEvent, uri: string) {
            openTerminalExternalUrl(uri);
          },
        });
      }

      callback(links.length > 0 ? links : undefined);
    },
  });
}
