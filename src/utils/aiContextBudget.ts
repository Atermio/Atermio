import type { AiConfig, AiTerminalContextPreset } from '../types';

export interface TerminalContextBudget {
  preset: AiTerminalContextPreset;
  maxBlocks: number;
  maxCharsPerBlock: number;
  totalMaxChars: number;
  bufferLines: number;
  reviewMaxLines: number;
}

export const AI_CONTEXT_LIMITS = {
  minBlocks: 4,
  maxBlocks: 200,
  minCharsPerBlock: 300,
  maxCharsPerBlock: 30_000,
  minTotalChars: 2_000,
  maxTotalChars: 120_000,
  minBufferLines: 60,
  maxBufferLines: 800,
  minReviewLines: 40,
  maxReviewLines: 500,
} as const;

export const AI_TERMINAL_CONTEXT_PRESETS: Record<
  Exclude<AiTerminalContextPreset, 'custom'>,
  Omit<TerminalContextBudget, 'preset'>
> = {
  compact: {
    maxBlocks: 8,
    maxCharsPerBlock: 800,
    totalMaxChars: 6_000,
    bufferLines: 60,
    reviewMaxLines: 60,
  },
  standard: {
    maxBlocks: 16,
    maxCharsPerBlock: 1_200,
    totalMaxChars: 14_000,
    bufferLines: 120,
    reviewMaxLines: 90,
  },
  extended: {
    maxBlocks: 32,
    maxCharsPerBlock: 3_000,
    totalMaxChars: 32_000,
    bufferLines: 250,
    reviewMaxLines: 180,
  },
  deep: {
    maxBlocks: 60,
    maxCharsPerBlock: 6_000,
    totalMaxChars: 80_000,
    bufferLines: 500,
    reviewMaxLines: 320,
  },
};

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolveTerminalContextBudget(
  aiConfig?: Partial<AiConfig> | null
): TerminalContextBudget {
  const rawPreset = aiConfig?.terminalContextPreset;
  const preset: AiTerminalContextPreset =
    rawPreset === 'compact' ||
    rawPreset === 'standard' ||
    rawPreset === 'extended' ||
    rawPreset === 'deep' ||
    rawPreset === 'custom'
      ? rawPreset
      : 'standard';

  if (preset !== 'custom') {
    return {
      preset,
      ...AI_TERMINAL_CONTEXT_PRESETS[preset],
    };
  }

  const std = AI_TERMINAL_CONTEXT_PRESETS.standard;
  const maxBlocks = clampInt(
    aiConfig?.terminalContextMaxBlocks,
    std.maxBlocks,
    AI_CONTEXT_LIMITS.minBlocks,
    AI_CONTEXT_LIMITS.maxBlocks
  );
  const maxCharsPerBlock = clampInt(
    aiConfig?.terminalContextMaxCharsPerBlock,
    std.maxCharsPerBlock,
    AI_CONTEXT_LIMITS.minCharsPerBlock,
    AI_CONTEXT_LIMITS.maxCharsPerBlock
  );
  const totalMaxChars = clampInt(
    aiConfig?.terminalContextTotalMaxChars,
    std.totalMaxChars,
    AI_CONTEXT_LIMITS.minTotalChars,
    AI_CONTEXT_LIMITS.maxTotalChars
  );
  const bufferLines = clampInt(
    Math.round(totalMaxChars / 120),
    std.bufferLines,
    AI_CONTEXT_LIMITS.minBufferLines,
    AI_CONTEXT_LIMITS.maxBufferLines
  );
  const reviewMaxLines = clampInt(
    Math.round(maxCharsPerBlock / 14),
    std.reviewMaxLines,
    AI_CONTEXT_LIMITS.minReviewLines,
    AI_CONTEXT_LIMITS.maxReviewLines
  );

  return {
    preset: 'custom',
    maxBlocks,
    maxCharsPerBlock,
    totalMaxChars,
    bufferLines,
    reviewMaxLines,
  };
}

export function getSavedTerminalContextBudget(): TerminalContextBudget {
  try {
    const raw =
      typeof localStorage !== 'undefined' ? localStorage.getItem('aiterminal_ai_config') : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AiConfig>;
      return resolveTerminalContextBudget(parsed);
    }
  } catch {
    // Fallback to standard preset on malformed storage
  }
  return resolveTerminalContextBudget(null);
}

/**
 * Truncates a single command output block keeping head + tail so both the opening context
 * and the final error/summary remain visible.
 */
export function truncateBlockOutput(rawOut: string, maxChars: number): string {
  const trimmed = rawOut.trim();
  const limit = Math.max(AI_CONTEXT_LIMITS.minCharsPerBlock, maxChars);
  if (trimmed.length <= limit) return trimmed;
  const marker = '\n...[output truncated]...\n';
  const usable = Math.max(60, limit - marker.length);
  const headLen = Math.floor(usable * 0.52);
  const tailLen = Math.max(20, usable - headLen);
  return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(-tailLen)}`;
}

/**
 * Enforces the total character budget while preserving the MOST RECENT (tail) terminal context.
 */
export function truncateTerminalContextTail(text: string, maxChars: number): string {
  const limit = Math.max(AI_CONTEXT_LIMITS.minTotalChars, maxChars);
  if (text.length <= limit) return text;
  const prefix = '...[earlier terminal context omitted]...\n';
  const tailBudget = Math.max(200, limit - prefix.length);
  return `${prefix}${text.slice(-tailBudget)}`;
}
