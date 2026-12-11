// @vitest-environment happy-dom
import { describe, expect, it, beforeEach } from 'vitest';
import {
  AI_CONTEXT_LIMITS,
  AI_TERMINAL_CONTEXT_PRESETS,
  getSavedTerminalContextBudget,
  resolveTerminalContextBudget,
  truncateBlockOutput,
  truncateTerminalContextTail,
} from '../aiContextBudget';

describe('aiContextBudget', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults to standard preset when config is absent or unknown', () => {
    const budget = resolveTerminalContextBudget(null);
    expect(budget.preset).toBe('standard');
    expect(budget.maxBlocks).toBe(AI_TERMINAL_CONTEXT_PRESETS.standard.maxBlocks);
    expect(budget.maxCharsPerBlock).toBe(AI_TERMINAL_CONTEXT_PRESETS.standard.maxCharsPerBlock);
    expect(budget.totalMaxChars).toBe(AI_TERMINAL_CONTEXT_PRESETS.standard.totalMaxChars);
  });

  it('resolves compact, extended, and deep presets cleanly', () => {
    expect(resolveTerminalContextBudget({ terminalContextPreset: 'compact' }).totalMaxChars).toBe(6_000);
    expect(resolveTerminalContextBudget({ terminalContextPreset: 'extended' }).totalMaxChars).toBe(32_000);
    expect(resolveTerminalContextBudget({ terminalContextPreset: 'deep' }).totalMaxChars).toBe(80_000);
  });

  it('clamps custom preset bounds safely', () => {
    const low = resolveTerminalContextBudget({
      terminalContextPreset: 'custom',
      terminalContextMaxBlocks: 1,
      terminalContextMaxCharsPerBlock: 50,
      terminalContextTotalMaxChars: 100,
    });
    expect(low.maxBlocks).toBe(AI_CONTEXT_LIMITS.minBlocks);
    expect(low.maxCharsPerBlock).toBe(AI_CONTEXT_LIMITS.minCharsPerBlock);
    expect(low.totalMaxChars).toBe(AI_CONTEXT_LIMITS.minTotalChars);

    const high = resolveTerminalContextBudget({
      terminalContextPreset: 'custom',
      terminalContextMaxBlocks: 9999,
      terminalContextMaxCharsPerBlock: 999999,
      terminalContextTotalMaxChars: 999999,
    });
    expect(high.maxBlocks).toBe(AI_CONTEXT_LIMITS.maxBlocks);
    expect(high.maxCharsPerBlock).toBe(AI_CONTEXT_LIMITS.maxCharsPerBlock);
    expect(high.totalMaxChars).toBe(AI_CONTEXT_LIMITS.maxTotalChars);
  });

  it('reads persisted budget from localStorage safely', () => {
    localStorage.setItem(
      'aiterminal_ai_config',
      JSON.stringify({ terminalContextPreset: 'deep' })
    );
    expect(getSavedTerminalContextBudget().totalMaxChars).toBe(80_000);

    localStorage.setItem('aiterminal_ai_config', '{broken');
    expect(getSavedTerminalContextBudget().preset).toBe('standard');
  });

  it('preserves head and tail in truncateBlockOutput and keeps newest tail in truncateTerminalContextTail', () => {
    const block = `HEAD_MARKER_${'x'.repeat(2000)}_TAIL_MARKER`;
    const clippedBlock = truncateBlockOutput(block, 500);
    expect(clippedBlock.length).toBeLessThanOrEqual(500);
    expect(clippedBlock).toContain('HEAD_MARKER');
    expect(clippedBlock).toContain('TAIL_MARKER');

    const longCtx = `OLD_LINE\n${'a'.repeat(5000)}\nLATEST_CRITICAL_ERROR`;
    const tailOnly = truncateTerminalContextTail(longCtx, 2500);
    expect(tailOnly.length).toBeLessThanOrEqual(2500);
    expect(tailOnly).not.toContain('OLD_LINE');
    expect(tailOnly).toContain('LATEST_CRITICAL_ERROR');
  });
});
