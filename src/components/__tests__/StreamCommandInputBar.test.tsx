// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StreamCommandInputBar } from '../StreamCommandInputBar';
import { resetAppearance, updateAppearance } from '../../utils/appearance';
import { setLanguage } from '../../utils/i18n';
import type { Session } from '../../types';

const demoSession: Session = {
  id: 'local-1',
  name: 'Local PowerShell',
  type: 'local',
  active: true,
};

function renderInputBar(
  input: string,
  overrides: Partial<React.ComponentProps<typeof StreamCommandInputBar>> = {}
) {
  const inputRef = React.createRef<HTMLTextAreaElement>();
  const view = render(
    <StreamCommandInputBar
      session={demoSession}
      input={input}
      inputRef={inputRef}
      isInputDisabled={false}
      isInputFocused={true}
      isAgentActive={true}
      isExecuting={false}
      isAiThinking={false}
      isAiReviewing={false}
      isRemoteNotConnected={false}
      isLoginPrompt={false}
      loginPromptStage="idle"
      isInteractivePasswordPrompt={false}
      isSubshellPasswordPrompt={false}
      subshellPasswordPromptLabel=""
      subshellConfirmPrompt={null}
      interactivePromptInfo={null}
      isInteractivePromptWaiting={false}
      isPagerActive={false}
      isUnifiedStdinPassthrough={false}
      isUnifiedSecretInput={false}
      isReplIdle={false}
      replSession={null}
      promptLabel="baiyong@BAIYONG ~ $"
      ghostSuggestion={null}
      ghostCandidatesCount={0}
      showGhostList={false}
      inlineTypoHint={null}
      showShellOffer={false}
      liveWillUseAi={false}
      intentRouteOverride="auto"
      onFocusInput={vi.fn()}
      onBlurInput={vi.fn()}
      onCompositionStart={vi.fn()}
      onCompositionEnd={vi.fn()}
      onPasswordChange={vi.fn()}
      onTextChange={vi.fn()}
      onKeyDown={vi.fn()}
      onPasteFiles={vi.fn()}
      onSwitchReplToCanvas={vi.fn()}
      onApplyTypoFix={vi.fn()}
      onAcceptShellOffer={vi.fn()}
      onTogglePasswordMask={vi.fn()}
      onSendStdinEof={vi.fn()}
      onEnterNativeCanvas={vi.fn()}
      onCycleIntentRoute={vi.fn()}
      {...overrides}
    />
  );
  return { ...view, inputRef };
}

describe('StreamCommandInputBar custom cursor rendering', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en-US');
    resetAppearance();
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps rendering block cursor when input has text, including mid-text inverted glyph', () => {
    updateAppearance({ cursorStyle: 'block', cursorBlink: true });

    const { rerender, inputRef } = renderInputBar('');
    expect(screen.getByTestId('terminal-custom-cursor').getAttribute('data-cursor-style')).toBe(
      'block'
    );

    // Type text: block cursor must remain rendered instead of falling back to native bar caret
    rerender(
      <StreamCommandInputBar
        session={demoSession}
        input="ipconfig"
        inputRef={inputRef}
        isInputDisabled={false}
        isInputFocused={true}
        isAgentActive={true}
        isExecuting={false}
        isAiThinking={false}
        isAiReviewing={false}
        isRemoteNotConnected={false}
        isLoginPrompt={false}
        loginPromptStage="idle"
        isInteractivePasswordPrompt={false}
        isSubshellPasswordPrompt={false}
        subshellPasswordPromptLabel=""
        subshellConfirmPrompt={null}
        interactivePromptInfo={null}
        isInteractivePromptWaiting={false}
        isPagerActive={false}
        isUnifiedStdinPassthrough={false}
        isUnifiedSecretInput={false}
        isReplIdle={false}
        replSession={null}
        promptLabel="baiyong@BAIYONG ~ $"
        ghostSuggestion={null}
        ghostCandidatesCount={0}
        showGhostList={false}
        inlineTypoHint={null}
        showShellOffer={false}
        liveWillUseAi={false}
        intentRouteOverride="auto"
        onFocusInput={vi.fn()}
        onBlurInput={vi.fn()}
        onCompositionStart={vi.fn()}
        onCompositionEnd={vi.fn()}
        onPasswordChange={vi.fn()}
        onTextChange={vi.fn()}
        onKeyDown={vi.fn()}
        onPasteFiles={vi.fn()}
        onSwitchReplToCanvas={vi.fn()}
        onApplyTypoFix={vi.fn()}
        onAcceptShellOffer={vi.fn()}
        onTogglePasswordMask={vi.fn()}
        onSendStdinEof={vi.fn()}
        onEnterNativeCanvas={vi.fn()}
        onCycleIntentRoute={vi.fn()}
      />
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.style.caretColor).toBe('transparent');
    expect(screen.getByTestId('terminal-custom-cursor').getAttribute('data-cursor-style')).toBe(
      'block'
    );

    // Move caret onto index 2 ('c'): block cursor should wrap and invert 'c'
    textarea.setSelectionRange(2, 2);
    fireEvent.select(textarea);
    const midCursor = screen.getByTestId('terminal-custom-cursor');
    expect(midCursor.getAttribute('data-cursor-style')).toBe('block');
    expect(midCursor.textContent).toBe('c');

    // Selecting a text range hides the custom cursor overlay so native selection stays clear
    textarea.setSelectionRange(0, 4);
    fireEvent.select(textarea);
    expect(screen.queryByTestId('terminal-custom-cursor')).toBeNull();
  });

  it('keeps rendering underline cursor with non-empty text and yields during IME composition', () => {
    updateAppearance({ cursorStyle: 'underline', cursorBlink: false });
    renderInputBar('docker ps');

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.style.caretColor).toBe('transparent');
    const cursor = screen.getByTestId('terminal-custom-cursor');
    expect(cursor.getAttribute('data-cursor-style')).toBe('underline');
    expect(cursor.className).not.toContain('terminal-cursor-blink');

    fireEvent.compositionStart(textarea);
    expect(screen.queryByTestId('terminal-custom-cursor')).toBeNull();

    fireEvent.compositionEnd(textarea);
    expect(screen.getByTestId('terminal-custom-cursor').getAttribute('data-cursor-style')).toBe(
      'underline'
    );
  });
});
