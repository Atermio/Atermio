import { cleanPagerLine, isPagerMarker, stripTerminalEscapes } from './terminalColorizer';

export interface StreamChunkMergeState {
  output: string;
  lastWasCr: boolean;
  awaitingInlinePrompt: boolean;
  detectedRemoteSwitch: boolean;
}

/**
 * Returns true if a standalone line looks like a complete interactive prompt
 * (e.g. `[Y/N]:`, `overwrite? [Y/N]:`, `(To leave the existing filename unchanged, press the enter key):`,
 * `Password:`, `Username:`). Such lines must NEVER be glued onto the end of a preceding prompt line.
 */
export function looksLikeStandaloneInteractivePrompt(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (/(?:\[y\/n\]|\(y\/n\)|\[yes\/no\]|\(yes\/no\)|\[y\/d\/n\]|\[confirm\])[?:：\s]*$/i.test(t)) {
    return true;
  }
  if (t.length >= 10 && /[:：?？]\s*$/.test(t)) {
    return true;
  }
  if (/^(?:password|passphrase|username|login|verify|pin|密码|口令)[^:\n：]*[:：]\s*$/i.test(t)) {
    return true;
  }
  return false;
}

/**
 * Returns true when a confirmation prompt explicitly requires a Y/N choice with NO bracketed default
 * (e.g. H3C/Huawei `[Y/N]:`, `(y/n)`, `[yes/no]`).
 * Returns false for prompts that accept bare Enter (`[confirm]`, `[Y/n]`, `[y/N]`, `(Y/n)`, `(y/N)`).
 */
export function confirmPromptRequiresExplicitChoice(prompt: string | null | undefined): boolean {
  const raw = (prompt || '').trim();
  if (!raw) return false;
  if (/\[confirm\]/i.test(raw)) return false;
  // Mixed-case hints like [Y/n], [y/N], (Y/n), (y/N) explicitly advertise a bare-Enter default
  if (/[\[(](?:Y\/n|y\/N|Yes\/no|yes\/No)[\])]/.test(raw)) return false;
  // Uniform-case [Y/N], [y/n], (Y/N), (y/n), [YES/NO], [yes/no], [Y/D/N] require an explicit key
  return /[\[(](?:Y\/N|y\/n|YES\/NO|yes\/no|Y\/D\/N|y\/d\/n)[\])]/.test(raw);
}

/**
 * Pure, deterministic reducer merging a batch of `command-output-chunk` lines into a running
 * command block's output. Handles:
 * - Seamless backend reset sentinel (`\x1f__AITERM_RESET__`)
 * - Live interactive prompt sentinel (`\x1e`)
 * - In-place `\r` progress bar overwrites & pager marker cleanup
 * - Whitespace-normalized deduplication of echoed interactive prompts (both answered like
 *   `Are you sure? [Y/N]: y` vs `:y` and bare-Enter committed prompts like `(To leave...):`)
 * - Strict protection against gluing a new interactive prompt onto the tail of a previous prompt
 */
export function mergeStreamOutputChunks(
  initial: Pick<StreamChunkMergeState, 'output' | 'lastWasCr' | 'awaitingInlinePrompt'>,
  rawBatch: string[],
  isSwitch: boolean
): StreamChunkMergeState {
  let out = initial.output || '';
  let lastWasCr = Boolean(initial.lastWasCr);
  let awaitingInlinePrompt = Boolean(initial.awaitingInlinePrompt);
  let detectedRemoteSwitch = false;

  for (const rawLine of rawBatch) {
    if (rawLine === '\x1f__AITERM_RESET__') {
      out = '';
      lastWasCr = false;
      awaitingInlinePrompt = false;
      continue;
    }
    if (rawLine === '\n') {
      lastWasCr = false;
      continue;
    }

    const isLivePromptChunk = rawLine.startsWith('\x1e');
    const payloadLine = isLivePromptChunk ? rawLine.slice(1) : rawLine;
    const isCrUpdate = !isLivePromptChunk && payloadLine.startsWith('\r');
    const strippedLine = stripTerminalEscapes(
      cleanPagerLine(isCrUpdate ? payloadLine.slice(1) : payloadLine),
      true
    );

    if (isLivePromptChunk) {
      awaitingInlinePrompt = true;
    } else if (!isCrUpdate && strippedLine.trim().length > 0) {
      awaitingInlinePrompt = false;
    }

    if (strippedLine.includes('---- More') || strippedLine.includes('--More--')) {
      detectedRemoteSwitch = true;
    }
    if (isSwitch && (strippedLine.trim() === '^C' || strippedLine.trim().startsWith('^C'))) {
      continue;
    }

    if (out.includes('---- More') || out.includes('--More--')) {
      const prevLines = out.split('\n');
      while (prevLines.length > 0) {
        const last = prevLines[prevLines.length - 1].trim();
        if (last === '' || isPagerMarker(last)) {
          prevLines.pop();
        } else {
          break;
        }
      }
      out = prevLines.join('\n');
    }

    if (lastWasCr) {
      const lastNl = out.lastIndexOf('\n');
      out = lastNl >= 0 ? `${out.slice(0, lastNl + 1)}${strippedLine}` : strippedLine;
      lastWasCr = isCrUpdate;
      continue;
    }

    if (!strippedLine) {
      // Preserve explicit blank lines (e.g. between H3C `dis acl all` ACL sections) during live streaming,
      // while ignoring lines that only contained ANSI codes or pager markers stripped to empty.
      if (payloadLine.trim() === '' && !isCrUpdate && !isLivePromptChunk && out.length > 0) {
        out = out.endsWith('\n') ? `${out}\n` : `${out}\n\n`;
      }
      lastWasCr = isCrUpdate;
      continue;
    }

    const trimmedIncoming = strippedLine.trim();
    const compactIncoming = trimmedIncoming.replace(/\s+/g, '');
    const prevNonEmpty = out
      .split('\n')
      .filter((l: string) => l.trim().length > 0)
      .pop()
      ?.trim();

    if (!isCrUpdate && prevNonEmpty) {
      const compactPrev = prevNonEmpty.replace(/\s+/g, '');

      // 1. Open trailing line (no trailing '\n'): drop duplicate prompt re-emissions or suffix repeats
      if (
        !out.endsWith('\n') &&
        (trimmedIncoming === prevNonEmpty ||
          compactIncoming === compactPrev ||
          (looksLikeStandaloneInteractivePrompt(trimmedIncoming) &&
            compactPrev.endsWith(compactIncoming)))
      ) {
        continue;
      }

      // 2. Committed prompt line (ends with '\n'): drop device's committed echo after user answered
      //    with text (e.g. `Are you sure? [Y/N]: y` vs `Are you sure? [Y/N]:y`) OR bare Enter
      //    (e.g. `(To leave the existing filename unchanged, press the enter key):`).
      if (out.endsWith('\n')) {
        const prevWasPromptWithAnswer = /[:：?？]\s*\S+$/.test(prevNonEmpty);
        const prevWasBarePrompt = looksLikeStandaloneInteractivePrompt(prevNonEmpty);
        if (
          compactIncoming === compactPrev ||
          (prevWasPromptWithAnswer &&
            (prevNonEmpty.endsWith(`: ${trimmedIncoming}`) ||
              prevNonEmpty.endsWith(`:${trimmedIncoming}`))) ||
          (prevWasBarePrompt && trimmedIncoming === prevNonEmpty)
        ) {
          continue;
        }
      }
    }

    // Only glue a short non-prompt continuation fragment (e.g. echoed 'y' or partial line) onto an
    // unfinished prompt; NEVER glue a brand-new standalone interactive prompt onto the previous one.
    const isNewPrompt = looksLikeStandaloneInteractivePrompt(trimmedIncoming);
    const isPromptContinuation =
      !isNewPrompt &&
      trimmedIncoming.length <= 24 &&
      !out.endsWith('\n') &&
      (/[:：?？][ \t]*$/.test(out) ||
        /\b(?:\[y\/n\]|\(y\/n\)|\[yes\/no\]|\(yes\/no\))[ \t]*$/i.test(out));

    out = out
      ? isPromptContinuation
        ? `${out}${out.endsWith(' ') ? '' : ' '}${strippedLine}`
        : `${out.endsWith('\n') ? out : `${out}\n`}${strippedLine}`
      : strippedLine;
    lastWasCr = isCrUpdate;
  }

  return {
    output: out,
    lastWasCr,
    awaitingInlinePrompt,
    detectedRemoteSwitch,
  };
}
