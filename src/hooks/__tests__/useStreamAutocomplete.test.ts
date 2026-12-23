// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useStreamAutocomplete } from '../useStreamAutocomplete';

function buildOptions(input: string, overrides: Partial<Parameters<typeof useStreamAutocomplete>[0]> = {}) {
  return {
    input,
    setInput: vi.fn(),
    setIsInputFocused: vi.fn(),
    setIsHistoryBrowsing: vi.fn(),
    inputRef: { current: null },
    scrollContainerRef: { current: null },
    historyRef: { current: [] },
    historyIndexRef: { current: 0 },
    isInputFocused: true,
    isAgentActive: true,
    isBusy: false,
    isInputDisabled: false,
    isRemoteNotConnected: false,
    isSwitch: false,
    liveWillUseAi: false,
    hasActiveInteractiveSession: false,
    hasActiveSubCli: false,
    hasReplSession: false,
    isImeComposing: false,
    isHistoryBrowsing: false,
    hasContextMenu: false,
    loginPromptStage: 'idle',
    isInteractivePasswordPrompt: false,
    isSubshellPasswordPrompt: false,
    hasSubshellConfirmPrompt: false,
    isInteractivePromptWaiting: false,
    isPagerActive: false,
    skillsPopoverOpen: false,
    activeTabCandidateCount: 0,
    savedSkills: [],
    historyRevision: 0,
    ...overrides,
  };
}

describe('useStreamAutocomplete @ -> @ai ghost completion', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('shows immediate @ai ghost completion when typing @, @a, or @ai in agent mode', () => {
    const { result, rerender } = renderHook(
      ({ input, liveWillUseAi }) => useStreamAutocomplete(buildOptions(input, { liveWillUseAi })),
      { initialProps: { input: '@', liveWillUseAi: false } }
    );

    expect(result.current.ghostSuggestion).not.toBeNull();
    expect(result.current.ghostSuggestion?.fullText).toBe('@ai ');
    expect(result.current.ghostSuggestion?.suffix).toBe('ai ');

    act(() => {
      rerender({ input: '@a', liveWillUseAi: false });
    });
    expect(result.current.ghostSuggestion?.fullText).toBe('@ai ');
    expect(result.current.ghostSuggestion?.suffix).toBe('i ');

    // Even once `@ai` switches liveWillUseAi to true, trailing space ghost still aligns cleanly
    act(() => {
      rerender({ input: '@ai', liveWillUseAi: true });
    });
    expect(result.current.ghostSuggestion?.fullText).toBe('@ai ');
    expect(result.current.ghostSuggestion?.suffix).toBe(' ');

    // Once user completes `@ai `, ghost clears
    act(() => {
      rerender({ input: '@ai ', liveWillUseAi: true });
    });
    expect(result.current.ghostSuggestion).toBeNull();
  });

  it('does not show @ai ghost completion when AI agent mode is off', () => {
    const { result } = renderHook(() =>
      useStreamAutocomplete(buildOptions('@', { isAgentActive: false }))
    );
    expect(result.current.ghostSuggestion).toBeNull();
  });
});
