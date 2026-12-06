// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SettingsModal } from '../SettingsModal';
import { setLanguage } from '../../utils/i18n';
import { SSH_HOST_KEY_POLICY_KEY, getSshHostKeyPolicy } from '../../utils/preferencesSync';
import { getSavedSessions } from '../../utils/sessionStorage';
import type { AiConfig } from '../../types';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

describe('SettingsModal SSH host key policy & preferences.json mirror controls', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en-US');
    invokeMock.mockReset();
    let currentCustomDir: string | null = null;
    const defaultDir = 'C:\\Users\\demo\\AppData\\Roaming\\com.baiyong.aiterminal';
    const buildStorageInfo = (hasSessions: boolean, hasPrefs: boolean) => {
      const activeDir = currentCustomDir || defaultDir;
      return {
        activeDir,
        defaultDir,
        customDir: currentCustomDir,
        isCustom: Boolean(currentCustomDir),
        sessionsFilePath: `${activeDir}\\sessions.json`,
        preferencesFilePath: `${activeDir}\\preferences.json`,
        hasSessionsFile: hasSessions,
        hasPreferencesFile: hasPrefs,
      };
    };

    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_data_storage_info') {
        return Promise.resolve(buildStorageInfo(true, true));
      }
      if (cmd === 'pick_directory') {
        return Promise.resolve('D:\\OpsSync\\AITerminal');
      }
      if (cmd === 'set_custom_data_directory') {
        const nextDir = (args?.dir as string | null | undefined) || null;
        currentCustomDir = nextDir;
        // Simulate an existing sessions.json in the picked folder to verify safe conflict handling
        return Promise.resolve(buildStorageInfo(Boolean(nextDir), Boolean(nextDir)));
      }
      if (cmd === 'load_portable_sessions_file') {
        return Promise.resolve(
          JSON.stringify({
            version: 1,
            updatedAt: '2026-12-06T00:00:00.000Z',
            groups: [{ id: 'default', name: 'Default Group', isDefault: true, collapsed: false }],
            sessions: [
              {
                id: 'saved-migrated-1',
                name: 'Migrated Prod Host',
                type: 'ssh',
                groupId: 'default',
                host: '10.10.10.20',
                port: 22,
                user: 'ops',
                savedAt: 1700000000000,
              },
            ],
          })
        );
      }
      if (cmd === 'save_portable_sessions_file') {
        return Promise.resolve(`${currentCustomDir || defaultDir}\\sessions.json`);
      }
      if (cmd === 'get_portable_preferences_path') {
        return Promise.resolve(`${currentCustomDir || defaultDir}\\preferences.json`);
      }
      if (cmd === 'load_portable_preferences_file') {
        return Promise.resolve(
          JSON.stringify({ version: 1, sshHostKeyPolicy: 'no', modernProgressBar: false })
        );
      }
      if (cmd === 'save_portable_preferences_file') {
        return Promise.resolve(`${currentCustomDir || defaultDir}\\preferences.json`);
      }
      if (cmd === 'vault_get_status') {
        return Promise.resolve({
          mode: 'os_keyring',
          unlocked: true,
          keyringAvailable: true,
          autoLockMinutes: 0,
          managedKeysCount: 0,
        });
      }
      if (cmd === 'vault_decrypt_batch' || cmd === 'vault_encrypt_batch') {
        return Promise.resolve({});
      }
      if (cmd === 'get_default_log_dir' || cmd === 'get_managed_kb_folder') {
        return Promise.resolve(defaultDir);
      }
      if (cmd === 'get_inbound_mcp_status') {
        return Promise.resolve({ running: false, port: 17380, endpoint: '', active_sessions: 0 });
      }
      if (cmd === 'list_kb_docs') {
        return Promise.resolve([]);
      }
      if (cmd === 'get_close_to_tray') {
        return Promise.resolve(true);
      }
      return Promise.resolve(null);
    });
  });

  afterEach(() => {
    cleanup();
  });

  const baseConfig: AiConfig = {
    enabled: true,
    apiKey: '',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    autoReviewResult: true,
    agentMode: true,
    maxAgentSteps: 8,
  };

  it('switches SSH host key verification policy to Strict (yes) and persists on Save', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    render(
      <SettingsModal
        config={baseConfig}
        isOpen={true}
        initialTab="terminal"
        onClose={onClose}
        onSave={onSave}
      />
    );

    expect(screen.getByText('SSH Host Key Verification Policy')).toBeTruthy();
    fireEvent.click(screen.getByText('Strict Verification'));

    const form = document.querySelector('form')!;
    fireEvent.submit(form);

    expect(localStorage.getItem(SSH_HOST_KEY_POLICY_KEY)).toBe('yes');
    expect(getSshHostKeyPolicy()).toBe('yes');
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('displays preferences.json path in Backup tab and reloads preferences from disk', async () => {
    render(
      <SettingsModal
        config={baseConfig}
        isOpen={true}
        initialTab="backup"
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    );

    expect(screen.getByText('Readable Preferences Mirror (preferences.json)')).toBeTruthy();
    await waitFor(() => {
      expect(
        screen.getByText('C:\\Users\\demo\\AppData\\Roaming\\com.baiyong.aiterminal\\preferences.json')
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /Reload from Disk/i }));
    await waitFor(() => {
      expect(screen.getByText('Reloaded preferences from preferences.json')).toBeTruthy();
    });
    expect(getSshHostKeyPolicy()).toBe('no');
  });

  it('allows changing session storage directory, safely loads existing sessions.json, and resets to default', async () => {
    render(
      <SettingsModal
        config={baseConfig}
        isOpen={true}
        initialTab="backup"
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    );

    // Wait for default active directory to hydrate
    await waitFor(() => {
      const input = screen.getByDisplayValue(
        'C:\\Users\\demo\\AppData\\Roaming\\com.baiyong.aiterminal'
      );
      expect(input).toBeTruthy();
    });
    expect(screen.getByText('Default')).toBeTruthy();

    // Pick custom directory that already contains sessions.json -> shows safe choice banner
    fireEvent.click(screen.getByRole('button', { name: /Change Location/i }));
    await waitFor(() => {
      expect(screen.getByDisplayValue('D:\\OpsSync\\AITerminal')).toBeTruthy();
      expect(screen.getByText('Custom')).toBeTruthy();
      expect(screen.getByRole('button', { name: /Load Existing Config/i })).toBeTruthy();
    });

    // Preferences mirror path automatically follows the newly selected directory
    expect(screen.getByText('D:\\OpsSync\\AITerminal\\preferences.json')).toBeTruthy();

    // Load existing sessions from the selected directory
    fireEvent.click(screen.getByRole('button', { name: /Load Existing Config/i }));
    await waitFor(() => {
      expect(
        screen.getByText('Switched directory and loaded existing sessions & preferences from disk')
      ).toBeTruthy();
    });
    const sessions = getSavedSessions();
    expect(sessions.some((s) => s.id === 'saved-migrated-1' && s.host === '10.10.10.20')).toBe(true);

    // Reset back to default storage directory
    fireEvent.click(screen.getByRole('button', { name: /Reset to Default/i }));
    await waitFor(() => {
      expect(screen.getByText('Default')).toBeTruthy();
      expect(
        screen.getByText('Restored default storage directory and synced current configuration')
      ).toBeTruthy();
    });
  });
});
