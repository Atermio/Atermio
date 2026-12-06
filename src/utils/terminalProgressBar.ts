import { reportNonFatalError } from './errorHandling';
const STORAGE_KEY_MODERN_PROGRESS_BAR = 'aiterminal_modern_progress_bar';
export const TERMINAL_PREFS_UPDATED_EVENT = 'aiterminal_terminal_prefs_updated';

export type ProgressBarTone = 'cyan' | 'emerald' | 'indigo' | 'amber';

export interface ParsedProgressBarLine {
  /** Leading label before the bar (filename, docker layer + phase, package, etc.) */
  label: string;
  /** Clamped 0..100 percentage, or null for indeterminate bouncing bars (e.g. dnf metadata) */
  percent: number | null;
  /** True when bar is an active indeterminate bounce (e.g. `[===   ] --- B/s`) */
  indeterminate?: boolean;
  /** Trailing metadata (transfer size, speed, ETA, elapsed) */
  meta: string;
  /** Accent color tone */
  tone: ProgressBarTone;
}

export function isModernProgressBarEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_MODERN_PROGRESS_BAR);
    return raw === null ? true : raw !== 'false';
  } catch {
    return true;
  }
}

export function setModernProgressBarEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY_MODERN_PROGRESS_BAR, enabled ? 'true' : 'false');
    window.dispatchEvent(new Event(TERMINAL_PREFS_UPDATED_EVENT));
  } catch (nonFatalErr) {
    reportNonFatalError('terminalProgressBar', nonFatalErr);
  }
}

function parseByteSize(valueStr: string, unitStr: string): number {
  const num = parseFloat(valueStr);
  if (!Number.isFinite(num) || num < 0) return 0;
  const u = unitStr.trim().toLowerCase();
  if (u === 'b' || u === '') return num;
  if (u === 'kb' || u === 'k') return num * 1000;
  if (u === 'kib') return num * 1024;
  if (u === 'mb' || u === 'm') return num * 1_000_000;
  if (u === 'mib') return num * 1_048_576;
  if (u === 'gb' || u === 'g') return num * 1_000_000_000;
  if (u === 'gib') return num * 1_073_741_824;
  if (u === 'tb' || u === 't') return num * 1_000_000_000_000;
  if (u === 'tib') return num * 1_099_511_627_776;
  return num;
}

function clampPercent(val: number): number | null {
  if (!Number.isFinite(val) || val < 0 || val > 100.5) return null;
  return Math.max(0, Math.min(100, Math.round(val * 10) / 10));
}

function hasAnyBarGlyph(track: string): boolean {
  return /[=>#█▉▊▋▌▍▎▏▓▒░━╺╸]/.test(track);
}

/**
 * Strictly parses a plain (ANSI-stripped) single terminal line into a structured graphical
 * progress bar ONLY when the line exhibits unambiguous full progress-bar syntax.
 *
 * Boundary safety guarantees:
 * - Never matches decorative dividers (`========`, `########`, `--------`, `━━━━━━━━`).
 * - Never matches Markdown headings (`### Heading`), comments, SQL/ASCII tables, or `df -h` rows.
 * - Preserves underlying raw terminal text untouched for copying, logs, and AI context.
 */
export function parseStrictProgressBarLine(
  plainLine: string,
  command?: string
): ParsedProgressBarLine | null {
  if (!plainLine || plainLine.length < 16 || plainLine.length > 600) {
    return null;
  }

  // Reject box-drawing borders / table frames immediately
  if (/[┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬]/.test(plainLine)) {
    return null;
  }

  // Fast-path exit: a genuine progress bar MUST contain `%`, `B/s`, `ETA`, or a ratio `/`
  if (
    !plainLine.includes('%') &&
    !plainLine.includes('/') &&
    !/B\/s/i.test(plainLine) &&
    !/ETA/i.test(plainLine)
  ) {
    return null;
  }

  const trimmedEnd = plainLine.trimEnd();

  // 1. `curl -#` hash progress bar:
  //    `####################                                       18.0%`
  //    Requires pure `[#O\-\s]+` track + trailing `NN.N%` and total width >= 20.
  const curlHashMatch = /^([#O\-\s]+)\s(\d{1,3}(?:\.\d+)?)%$/.exec(trimmedEnd);
  if (curlHashMatch && trimmedEnd.length >= 20) {
    const track = curlHashMatch[1];
    const pct = clampPercent(parseFloat(curlHashMatch[2]));
    const hasHash = track.includes('#');
    const isCurlZero =
      !hasHash &&
      pct !== null &&
      pct < 5 &&
      track.length >= 16 &&
      /\bcurl\b/i.test(command || '');
    if (pct !== null && (hasHash || isCurlZero)) {
      return {
        label: 'curl',
        percent: pct,
        meta: '',
        tone: pct >= 100 ? 'emerald' : 'cyan',
      };
    }
  }

  // 2. `wget --show-progress` / `dnf` percentage-before-bracket bar:
  //    `/tmp/ait_pb_efi.img   20%[========>           ]   1.53M   248KB/s    eta 25s`
  //    `tree-1.8.0.rpm        45% [=========>         ] 120 kB/s | 25 kB 00:01 ETA`
  const pctBeforeBracketMatch =
    /^(.+?)\s+(\d{1,3}(?:\.\d+)?)%\s*\[([=>#\-\s\.█▓▒░━─]{8,})\]\s*(.*)$/.exec(trimmedEnd);
  if (pctBeforeBracketMatch) {
    const label = pctBeforeBracketMatch[1].trim();
    const pct = clampPercent(parseFloat(pctBeforeBracketMatch[2]));
    const track = pctBeforeBracketMatch[3];
    const meta = pctBeforeBracketMatch[4].trim();
    if (pct !== null && hasAnyBarGlyph(track)) {
      return {
        label,
        percent: pct,
        meta,
        tone: pct >= 100 ? 'emerald' : 'cyan',
      };
    }
  }

  // 3. `docker pull` / `docker build` / `podman` layer progress:
  //    `3623869d224d: Downloading [======>                ]  4.21MB/28.4MB`
  //    `3623869d224d: Extracting  [===========>           ]  14.2MB/28.4MB`
  const dockerMatch =
    /^([a-f0-9]{6,64}:\s+(Downloading|Extracting|Pushing|Verifying|Waiting|Preparing))\s+\[([=>#\-\s]{10,})\]\s*(\d+(?:\.\d+)?)\s*([KMGTPE]?i?B)\s*\/\s*(\d+(?:\.\d+)?)\s*([KMGTPE]?i?B)(.*)$/i.exec(
      trimmedEnd.trimStart()
    );
  if (dockerMatch) {
    const label = dockerMatch[1].replace(/\s+/g, ' ').trim();
    const phase = dockerMatch[2].toLowerCase();
    const curVal = dockerMatch[4];
    const curUnit = dockerMatch[5];
    const totVal = dockerMatch[6];
    const totUnit = dockerMatch[7];
    const extra = dockerMatch[8].trim();
    const curBytes = parseByteSize(curVal, curUnit);
    const totBytes = parseByteSize(totVal, totUnit);
    if (totBytes > 0) {
      const pct = clampPercent((curBytes / totBytes) * 100);
      if (pct !== null) {
        const tone: ProgressBarTone =
          phase === 'extracting' || phase === 'verifying'
            ? 'emerald'
            : phase === 'pushing'
              ? 'indigo'
              : 'cyan';
        const meta = `${curVal}${curUnit} / ${totVal}${totUnit}${extra ? ` ${extra}` : ''}`;
        return {
          label,
          percent: pct,
          meta,
          tone,
        };
      }
    }
  }

  // 4a. `dnf` / `yum` indeterminate bouncing bar:
  //     `[===                                 ] ---  B/s |   0  B     --:-- ETA`
  const dnfIndeterminateMatch =
    /^(.*?)\[([=\s]{10,})\]\s*(---\s*[kKMGT]?i?B\/s\s*\|.*ETA.*)$/i.exec(trimmedEnd);
  if (dnfIndeterminateMatch) {
    const track = dnfIndeterminateMatch[2];
    if (track.includes('=') && track.includes(' ')) {
      return {
        label: dnfIndeterminateMatch[1].trim() || 'dnf',
        percent: null,
        indeterminate: true,
        meta: dnfIndeterminateMatch[3].replace(/\s+/g, ' ').trim(),
        tone: 'cyan',
      };
    }
  }

  // 4b. Bracketed bar followed by `%`, `B/s | ... ETA`, or `N/M` on known progress stages:
  //     `Building [=========>         ] 12/24: serde`
  //     `Downloading pkg [=========>  ] 45.2% 1.2 MB/s`
  const bracketAfterMatch =
    /^(.*?)\[([=>#\-\s\.█▓▒░━─]{8,})\]\s+(.+)$/.exec(trimmedEnd);
  if (bracketAfterMatch) {
    const label = bracketAfterMatch[1].trim();
    const track = bracketAfterMatch[2];
    const tail = bracketAfterMatch[3].trim();
    if (hasAnyBarGlyph(track)) {
      const pctTail = /^(\d{1,3}(?:\.\d+)?)%(.*)$/.exec(tail);
      if (pctTail) {
        const pct = clampPercent(parseFloat(pctTail[1]));
        if (pct !== null) {
          return {
            label,
            percent: pct,
            meta: pctTail[2].trim(),
            tone: pct >= 100 ? 'emerald' : 'indigo',
          };
        }
      }

      const ratioTail = /^(\d+)\s*\/\s*(\d+)(.*)$/.exec(tail);
      if (
        ratioTail &&
        /\b(?:building|compiling|fetching|downloading|installing|updating|extracting|checking|packaging|uploading|progress|transferring)\b/i.test(
          label
        )
      ) {
        const cur = parseInt(ratioTail[1], 10);
        const tot = parseInt(ratioTail[2], 10);
        if (tot > 0 && cur >= 0 && cur <= tot) {
          const pct = clampPercent((cur / tot) * 100);
          if (pct !== null) {
            return {
              label,
              percent: pct,
              meta: `${cur}/${tot}${ratioTail[3] ? ` ${ratioTail[3].trim()}` : ''}`,
              tone: pct >= 100 ? 'emerald' : 'indigo',
            };
          }
        }
      }
    }
  }

  // 5. `pip` / `tqdm` / `uv` / `rich` Unicode block/line bars (`█`, `━`, `▓`, `░`):
  //    ` 45%|████▌     | 45/100 [00:04<00:05, 10.00it/s]`
  //    `   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 12.5/12.5 MB 8.4 MB/s eta 0:00:00`
  const pipedUnicodeMatch = /\|([█▉▊▋▌▍▎▏▓▒░━╺╸─\s]{8,})\|/.exec(trimmedEnd);
  const bareUnicodeMatch = /([█▉▊▋▌▍▎▏▓▒░━╺╸─]{8,})/.exec(trimmedEnd);
  const unicodeTrackMatch = pipedUnicodeMatch || bareUnicodeMatch;
  const hasValidUnicodeBar = pipedUnicodeMatch
    ? /[█▉▊▋▌▍▎▏▓▒░━╺╸]/.test(pipedUnicodeMatch[1])
    : Boolean(bareUnicodeMatch && /[█▉▊▋▌▍▎▏▓▒░━╺╸]{6,}/.test(bareUnicodeMatch[1]));
  if (unicodeTrackMatch && hasValidUnicodeBar) {
    const beforeTrack = trimmedEnd.slice(0, unicodeTrackMatch.index).trim();
    const afterTrack = trimmedEnd
      .slice(unicodeTrackMatch.index + unicodeTrackMatch[0].length)
      .trim();

    const pctInLine =
      /(?:^|\s)(\d{1,3}(?:\.\d+)?)%(?:\s|$|\|)/.exec(beforeTrack) ||
      /(?:^|\s)(\d{1,3}(?:\.\d+)?)%(?:\s|$)/.exec(afterTrack);
    if (pctInLine) {
      const pct = clampPercent(parseFloat(pctInLine[1]));
      if (pct !== null) {
        const cleanLabel = beforeTrack.replace(/\d{1,3}(?:\.\d+)?%\s*$/, '').replace(/\|$/, '').trim();
        const cleanMeta = afterTrack.replace(/^\d{1,3}(?:\.\d+)?%\s*/, '').trim();
        return {
          label: cleanLabel,
          percent: pct,
          meta: cleanMeta,
          tone: pct >= 100 ? 'emerald' : 'indigo',
        };
      }
    }

    const byteRatioInAfter =
      /(\d+(?:\.\d+)?)\s*([KMGTPE]?i?B)?\s*\/\s*(\d+(?:\.\d+)?)\s*([KMGTPE]?i?B)/i.exec(afterTrack);
    if (byteRatioInAfter) {
      const unitA = byteRatioInAfter[2] || byteRatioInAfter[4];
      const curBytes = parseByteSize(byteRatioInAfter[1], unitA);
      const totBytes = parseByteSize(byteRatioInAfter[3], byteRatioInAfter[4]);
      if (totBytes > 0) {
        const pct = clampPercent((curBytes / totBytes) * 100);
        if (pct !== null) {
          return {
            label: beforeTrack,
            percent: pct,
            meta: afterTrack,
            tone: pct >= 100 ? 'emerald' : 'cyan',
          };
        }
      }
    }
  }

  // 6. `rsync --info=progress2` single-line transfer progress:
  //    `     46,465,024  73%   14.66MB/s    0:00:01`
  const rsyncMatch =
    /^\s*([\d,]+)\s+(\d{1,3})%\s+([\d.]+[kKMGT]?i?B\/s)\s+(\d+:\d{2}:\d{2}(?:\s+\(.*\))?)\s*$/i.exec(
      trimmedEnd
    );
  if (rsyncMatch) {
    const pct = clampPercent(parseFloat(rsyncMatch[2]));
    if (pct !== null) {
      return {
        label: 'rsync',
        percent: pct,
        meta: `${rsyncMatch[1]} B · ${rsyncMatch[3]} · ${rsyncMatch[4]}`,
        tone: pct >= 100 ? 'emerald' : 'cyan',
      };
    }
  }

  return null;
}
