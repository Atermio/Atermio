import type { StreamBlock } from '../types';
import {
  colorizeBannerToAnsi,
  colorizeOutputToAnsi,
  colorizePromptToAnsi,
} from './terminalColorizer';

/**
 * Snapshots recent Block Stream history once per primary-buffer NativeCanvas open so scrolling up
 * inside primary-buffer TUIs (e.g. `top`, `claude`) or REPLs reveals genuine prior command output.
 */
export function buildNativeCanvasHistorySeed(
  blocks: StreamBlock[],
  getFormattedPrompt: () => string,
  isSwitch: boolean
): string | undefined {
  const historyLines: string[] = [];
  const recentBlocks = blocks.slice(-40);
  for (const b of recentBlocks) {
    if (!b || !b.data) continue;
    if (b.type === 'user_prompt') {
      if (!b.data.isWelcome && !b.data.isAiIntent) {
        const prefix = b.data.promptPrefix || getFormattedPrompt();
        historyLines.push(colorizePromptToAnsi(prefix, b.data.promptText || ''));
      }
    } else if (b.type === 'command_output') {
      // Skip a non-REPL currently running command's partial output because `UnifiedAltScreenCanvas`
      // receives that exact command's output verbatim via `initialData` (avoiding duplicate banners).
      // Smart REPL headers (`replHeader`) DO stay in `initialHistory` because the backend seeds
      // strictly the active prompt row (`cur_abs`) for Smart REPL canvas entries — preventing
      // duplicate banners, statements, and archived transcripts across Blocks <-> Canvas switches.
      if (b.data.status === 'running' && !b.data.replHeader) continue;
      if (b.data.bannerInfo) {
        historyLines.push(colorizeBannerToAnsi(b.data.bannerInfo));
      } else if (b.data.output && b.data.output.trim()) {
        historyLines.push(colorizeOutputToAnsi(b.data.output, isSwitch));
      }
    }
  }
  const clean = historyLines.filter((l) => !/bash-[0-9.]+[#$]/.test(l) && !/sh-[0-9.]+[#$]/.test(l));
  return clean.length > 0 ? clean.join('\r\n') : undefined;
}
