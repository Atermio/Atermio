// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BackupModal } from '../BackupModal';
import { setLanguage } from '../../utils/i18n';
import { STRUCTURED_CARD_PREFS_KEY } from '../../utils/structuredOutput';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

describe('BackupModal plaintext secret stripping & portable preferences export', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en-US');
    invokeMock.mockReset();
    localStorage.setItem(
      'aiterminal_ai_config',
      JSON.stringify({
        enabled: true,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-never-leak-plaintext',
      })
    );
    localStorage.setItem(STRUCTURED_CARD_PREFS_KEY, JSON.stringify({ docker_ps: 'raw' }));
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'pick_local_save_path') return Promise.resolve('C:\\temp\\backup.json');
      if (cmd === 'save_local_text_file') return Promise.resolve('C:\\temp\\backup.json');
      return Promise.resolve([]);
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('exports plaintext JSON with portable preferences included and AI API keys stripped', async () => {
    render(<BackupModal isOpen={true} onClose={vi.fn()} />);

    // Select plaintext JSON export mode
    const radios = document.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(radios.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(radios[1]);

    // Click primary export button in footer
    const exportButtons = screen.getAllByRole('button', { name: /Export/i });
    fireEvent.click(exportButtons[exportButtons.length - 1]);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'save_local_text_file',
        expect.objectContaining({ path: 'C:\\temp\\backup.json' })
      );
    });

    const saveCall = invokeMock.mock.calls.find((c) => c[0] === 'save_local_text_file');
    expect(saveCall).toBeTruthy();
    const writtenContent = (saveCall![1] as { content: string }).content;
    expect(writtenContent).not.toContain('sk-never-leak-plaintext');
    const parsed = JSON.parse(writtenContent);
    expect(parsed.encrypted).toBe(false);
    expect(parsed.data.aiConfig.apiKey).toBe('');
    expect(parsed.data.preferences.structuredCardPrefs).toEqual({ docker_ps: 'raw' });
  });
});
