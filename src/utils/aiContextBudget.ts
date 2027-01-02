import type { AiConfig, AtermioContextPreset } from '../types';

export interface TerminalContextBudget {
  preset: AtermioContextPreset;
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
  Exclude<AtermioContextPreset, 'custom'>,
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
  const preset: AtermioContextPreset =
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
      typeof localStorage !== 'undefined' ? localStorage.getItem('atermio_ai_config') : null;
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

export interface CompactableChatMessage {
  role: string;
  content: string;
  attachments?: unknown[];
}

/** Strips verbose fenced code blocks and condenses whitespace for compact conversation digests. */
function summarizeTurnSnippet(content: string, maxLen = 180): string {
  const noFences = (content || '')
    .replace(/```[\s\S]*?```/g, '[code block]')
    .replace(/\s+/g, ' ')
    .trim();
  if (noFences.length <= maxLen) return noFences;
  return `${noFences.slice(0, Math.max(20, maxLen - 1)).trimEnd()}…`;
}

/**
 * Builds a concise human- & LLM-readable digest of older Copilot turns for automatic or manual
 * conversation compaction so long debugging sessions stay within model context limits.
 */
export function buildCompactCopilotDigestText(
  earlierMessages: Array<{ role: string; content: string }>,
  lang?: string
): string {
  const isZh = (lang || '').toLowerCase().startsWith('zh');
  const header = isZh
    ? `[已压缩早期 ${earlierMessages.length} 条对话摘要]`
    : `[Compacted summary of ${earlierMessages.length} earlier conversation turn(s)]`;
  const lines: string[] = [header];
  let total = header.length;
  const maxDigestChars = 3_200;

  for (const m of earlierMessages) {
    const tag = m.role === 'user' ? (isZh ? '用户' : 'User') : 'AI';
    const line = `- ${tag}: ${summarizeTurnSnippet(m.content, 160)}`;
    if (total + line.length + 1 > maxDigestChars) {
      lines.push(isZh ? '- ...(更早记录已省略)' : '- ...(older turns omitted)');
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }

  return lines.join('\n');
}

/**
 * Automatically compacts long Copilot multi-turn API history when message count or total size
 * exceeds safe thresholds, keeping the most recent turns verbatim while summarizing earlier turns.
 */
export function compactCopilotApiHistory<T extends CompactableChatMessage>(
  messages: T[],
  options?: {
    maxMessages?: number;
    keepRecent?: number;
    maxTotalChars?: number;
    lang?: string;
  }
): { messages: T[]; compactedCount: number } {
  const maxMessages = options?.maxMessages ?? 16;
  const keepRecent = Math.max(2, Math.min(options?.keepRecent ?? 8, maxMessages - 1));
  const maxTotalChars = options?.maxTotalChars ?? 28_000;

  const totalChars = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
  if (messages.length <= maxMessages && totalChars <= maxTotalChars) {
    return { messages, compactedCount: 0 };
  }

  if (messages.length <= keepRecent) {
    // Few messages, but very large single messages -> trim older ones while keeping latest intact
    const trimmed = messages.map((m, idx) => {
      if (idx === messages.length - 1 || (m.content?.length || 0) <= 6_000) return m;
      return {
        ...m,
        content: truncateBlockOutput(m.content, 6_000),
      };
    });
    return { messages: trimmed, compactedCount: 0 };
  }

  const splitIdx = messages.length - keepRecent;
  const earlier = messages.slice(0, splitIdx);
  const recent = messages.slice(splitIdx).map((m, idx, arr) => {
    // Keep the newest 2 turns untouched; cap unusually huge intermediate recent replies
    if (idx >= arr.length - 2 || (m.content?.length || 0) <= 8_000) return m;
    return {
      ...m,
      content: truncateBlockOutput(m.content, 8_000),
    };
  });

  const digestMessage = {
    role: 'assistant',
    content: buildCompactCopilotDigestText(earlier, options?.lang),
  } as T;

  return {
    messages: [digestMessage, ...recent],
    compactedCount: earlier.length,
  };
}
