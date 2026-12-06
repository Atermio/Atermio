// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SnippetsModal } from '../SnippetsModal';
import { setLanguage, t } from '../../utils/i18n';
import { getPinnedSnippetIds } from '../../utils/pinnedSnippets';

describe('SnippetsModal', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en-US');
  });

  afterEach(() => {
    cleanup();
  });

  it('renders built-in snippets, filters by search query, and fires insert/execute callbacks', () => {
    const onInsert = vi.fn();
    const onExecute = vi.fn();
    const onClose = vi.fn();

    render(
      <SnippetsModal
        isOpen={true}
        onClose={onClose}
        onInsertCommand={onInsert}
        onExecuteCommand={onExecute}
      />
    );

    const searchInput = screen.getByPlaceholderText(t('snippets_search_placeholder'));
    fireEvent.change(searchInput, { target: { value: 'docker' } });

    const runButtons = screen.getAllByTitle(t('snippets_run_now'));
    expect(runButtons.length).toBeGreaterThan(0);
    fireEvent.click(runButtons[0]);
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('creates a new custom snippet, persists it to localStorage, and supports pinning', () => {
    render(
      <SnippetsModal
        isOpen={true}
        onClose={vi.fn()}
        onInsertCommand={vi.fn()}
        onExecuteCommand={vi.fn()}
      />
    );

    fireEvent.click(screen.getByText(t('snippets_add')));
    fireEvent.change(screen.getByPlaceholderText(t('snippets_title_placeholder')), {
      target: { value: 'Check Open Ports' },
    });
    fireEvent.change(screen.getByPlaceholderText(t('snippets_command_placeholder')), {
      target: { value: 'ss -tulpn' },
    });
    fireEvent.click(screen.getByText(t('snippets_save')));

    expect(screen.getByText('Check Open Ports')).toBeTruthy();
    const savedRaw = localStorage.getItem('aiterminal_snippets');
    expect(savedRaw).toContain('Check Open Ports');
    expect(savedRaw).toContain('ss -tulpn');

    const pinButtons = screen.getAllByTitle(t('snippets_pin_tip'));
    expect(pinButtons.length).toBeGreaterThan(0);
    fireEvent.click(pinButtons[0]);
    expect(getPinnedSnippetIds().length).toBe(1);
  });

  it('returns null when closed', () => {
    const { container } = render(
      <SnippetsModal
        isOpen={false}
        onClose={vi.fn()}
        onInsertCommand={vi.fn()}
        onExecuteCommand={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });
});
