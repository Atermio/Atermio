// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NewSessionModal } from '../NewSessionModal';
import { setLanguage } from '../../utils/i18n';
import type { SavedSession, SessionGroup } from '../../types';

vi.mock('../../utils/vault', () => ({
  listManagedSshKeys: vi.fn().mockResolvedValue([]),
  listTotpEntries: vi.fn().mockResolvedValue([]),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue([]),
}));

describe('NewSessionModal per-session encoding configuration', () => {
  beforeEach(() => {
    setLanguage('en-US');
  });

  afterEach(() => {
    cleanup();
  });

  it('loads existing SSH session encoding and persists updated gb18030 encoding on save', () => {
    const groups: SessionGroup[] = [{ id: 'default', name: 'Default', isDefault: true }];
    const initial: SavedSession = {
      id: 'sess-1',
      name: 'Legacy AIX',
      type: 'ssh',
      groupId: 'default',
      host: '10.0.2.200',
      port: 22,
      user: 'root',
      authType: 'password',
      encoding: 'auto',
      savedAt: Date.now(),
    };
    const onSave = vi.fn();
    const onClose = vi.fn();

    render(
      <NewSessionModal
        isOpen={true}
        onClose={onClose}
        onSave={onSave}
        initialData={initial}
        groups={groups}
        defaultGroupId="default"
      />
    );

    // Character Encoding dropdown renders with initial 'auto' value
    expect(screen.getByText('Character Encoding')).toBeTruthy();
    const selects = Array.from(document.querySelectorAll('select'));
    const encodingSelect = selects.find((sel) =>
      Array.from(sel.options).some((opt) => opt.value === 'gb18030')
    ) as HTMLSelectElement | undefined;
    expect(encodingSelect).toBeTruthy();
    expect(encodingSelect!.value).toBe('auto');

    // Change encoding to gb18030 and submit form
    fireEvent.change(encodingSelect!, { target: { value: 'gb18030' } });
    expect(encodingSelect!.value).toBe('gb18030');

    const form = document.querySelector('form')!;
    fireEvent.submit(form);

    expect(onSave).toHaveBeenCalledTimes(1);
    const savedPayload = onSave.mock.calls[0][0];
    expect(savedPayload.host).toBe('10.0.2.200');
    expect(savedPayload.encoding).toBe('gb18030');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
