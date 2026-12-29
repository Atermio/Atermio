// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SettingsAppearanceTab } from '../settings/SettingsAppearanceAndUpdaterTabs';
import { getAppearance, resetAppearance } from '../../utils/appearance';
import { getActiveTheme, setTheme } from '../../utils/theme';

describe('SettingsAppearanceTab', () => {
  afterEach(() => {
    cleanup();
    resetAppearance();
    setTheme('default');
  });

  it('renders live terminal preview and switches terminal color schemes without changing UI theme', () => {
    setTheme('default');
    const { container } = render(<SettingsAppearanceTab />);

    expect(screen.getByTestId('appearance-live-preview')).toBeTruthy();

    // Switch terminal scheme to Dracula while keeping Midnight Navy UI
    const draculaBtn = container.querySelector('[data-terminal-scheme-option="dracula"]');
    expect(draculaBtn).not.toBeNull();
    fireEvent.click(draculaBtn!);

    expect(getAppearance().terminalSchemeId).toBe('dracula');
    expect(getActiveTheme().id).toBe('default');
    expect(getActiveTheme().terminal.background).toBe('#282a36');
  });

  it('forks a custom scheme, opens the palette editor, and updates contrast badge live', () => {
    const { container } = render(<SettingsAppearanceTab />);

    const customizeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /自定义 \/ 编辑色板|Customize \/ Edit Palette/i.test(b.textContent || '')
    );
    expect(customizeBtn).toBeDefined();
    fireEvent.click(customizeBtn!);

    expect(screen.getByTestId('custom-scheme-editor')).toBeTruthy();
    expect(screen.getByTestId('scheme-contrast-badge')).toBeTruthy();
    expect(getAppearance().customSchemes).toHaveLength(1);
    expect(getAppearance().terminalSchemeId).toBe(getAppearance().customSchemes[0].id);
  });

  it('imports a Windows Terminal JSON color scheme and applies it immediately', () => {
    const { container } = render(<SettingsAppearanceTab />);

    const importToggleBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /导入 JSON|Import JSON/i.test(b.textContent || '')
    );
    expect(importToggleBtn).toBeDefined();
    fireEvent.click(importToggleBtn!);

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    fireEvent.change(textarea!, {
      target: {
        value: JSON.stringify({
          name: 'Cobalt Test',
          background: '#193549',
          foreground: '#ffffff',
          cursorColor: '#ffc600',
        }),
      },
    });

    const applyImportBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /导入并应用|Import & Apply/i.test(b.textContent || '')
    );
    expect(applyImportBtn).toBeDefined();
    fireEvent.click(applyImportBtn!);

    expect(getActiveTheme().terminal.background).toBe('#193549');
    expect(getActiveTheme().terminal.cursor).toBe('#ffc600');
  });

  it('updates accent color, font size, and cursor style in appearance preferences', () => {
    const { container } = render(<SettingsAppearanceTab />);

    const emeraldBtn = container.querySelector('[data-accent-preset="emerald"]');
    expect(emeraldBtn).not.toBeNull();
    fireEvent.click(emeraldBtn!);
    expect(getAppearance().accentColor).toBe('#10b981');
    expect(getActiveTheme().ui.accentColor).toBe('#10b981');

    expect(getAppearance().cursorStyle).toBe('bar');
    const blockCursorBtn = container.querySelector('[data-cursor-style-option="block"]');
    expect(blockCursorBtn).not.toBeNull();
    fireEvent.click(blockCursorBtn!);
    expect(getAppearance().cursorStyle).toBe('block');
  });
});
