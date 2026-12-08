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

const DEFAULT_GROUPS: SessionGroup[] = [{ id: 'default', name: 'Default', isDefault: true }];

describe('NewSessionModal tabbed protocol configuration', () => {
  beforeEach(() => {
    setLanguage('en-US');
  });

  afterEach(() => {
    cleanup();
  });

  it('loads existing SSH session encoding and persists updated gb18030 encoding on save', () => {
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
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
      />
    );

    // Switch to Terminal & 2FA tab and update Character Encoding to gb18030
    const terminalTab = document.querySelector('[data-section-tab="terminal"]') as HTMLButtonElement;
    expect(terminalTab).toBeTruthy();
    fireEvent.click(terminalTab);

    expect(screen.getByText('Character Encoding')).toBeTruthy();
    const selects = Array.from(document.querySelectorAll('select'));
    const encodingSelect = selects.find((sel) =>
      Array.from(sel.options).some((opt) => opt.value === 'gb18030')
    ) as HTMLSelectElement | undefined;
    expect(encodingSelect).toBeTruthy();
    expect(encodingSelect!.value).toBe('auto');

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

  it('organizes SSH into 4 clean tabs, validates missing username from any tab, and persists tunnel + advanced options', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    render(
      <NewSessionModal
        isOpen={true}
        onClose={onClose}
        onSave={onSave}
        initialData={null}
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
      />
    );

    // Step 1 gallery -> pick SSH
    fireEvent.click(screen.getByText('SSH Remote Host'));

    const tabs = Array.from(document.querySelectorAll('[data-section-tab]')).map((el) =>
      el.getAttribute('data-section-tab')
    );
    expect(tabs).toEqual(['basic', 'tunnel', 'terminal', 'advanced']);

    // Navigate to Advanced tab and submit while username on Basic is empty
    fireEvent.click(document.querySelector('[data-section-tab="advanced"]')!);
    fireEvent.submit(document.querySelector('form')!);

    // Should block save, switch back to Basic, and display inline validation error
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText('Please enter a login username.')).toBeTruthy();

    // Fill host & username on Basic
    fireEvent.change(screen.getByPlaceholderText('192.168.1.100 or example.com'), {
      target: { value: '10.0.2.50' },
    });
    fireEvent.change(screen.getByPlaceholderText('e.g. root or admin'), {
      target: { value: 'ops' },
    });

    // Configure Jump Host in Tunnel tab
    fireEvent.click(document.querySelector('[data-section-tab="tunnel"]')!);
    fireEvent.change(screen.getByPlaceholderText('e.g. jumpuser@1.2.3.4:22 or 1.2.3.4'), {
      target: { value: 'bastion@10.0.0.1:22' },
    });

    // Enable X11 Forwarding in Advanced tab
    fireEvent.click(document.querySelector('[data-section-tab="advanced"]')!);
    const x11Checkbox = screen
      .getByText('Enable X11 Forwarding (ssh -Y / ForwardX11Trusted)')
      .closest('label')!
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(x11Checkbox);

    // Submit directly from Advanced tab
    fireEvent.submit(document.querySelector('form')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    const payload = onSave.mock.calls[0][0];
    expect(payload.type).toBe('ssh');
    expect(payload.host).toBe('10.0.2.50');
    expect(payload.user).toBe('ops');
    expect(payload.jumpHost).toBe('bastion@10.0.0.1:22');
    expect(payload.x11Forwarding).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('organizes SPICE into Basic, Tunnel, and Advanced tabs including TLS Host Subject and independent tunnel auth', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    render(
      <NewSessionModal
        isOpen={true}
        onClose={onClose}
        onSave={onSave}
        initialData={null}
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
      />
    );

    fireEvent.click(screen.getByText('SPICE Console'));
    const tabs = Array.from(document.querySelectorAll('[data-section-tab]')).map((el) =>
      el.getAttribute('data-section-tab')
    );
    expect(tabs).toEqual(['basic', 'tunnel', 'advanced']);

    // Configure host on Basic
    fireEvent.change(screen.getByPlaceholderText('192.168.1.100 or example.com'), {
      target: { value: '127.0.0.1' },
    });

    // Configure Jump Host + tunnel password on Tunnel tab
    fireEvent.click(document.querySelector('[data-section-tab="tunnel"]')!);
    fireEvent.change(screen.getByPlaceholderText('e.g. jumpuser@1.2.3.4:22 or 1.2.3.4'), {
      target: { value: 'root@10.0.2.201:22' },
    });

    // Configure TLS Port + Host Subject on Advanced tab
    fireEvent.click(document.querySelector('[data-section-tab="advanced"]')!);
    fireEvent.change(screen.getByPlaceholderText('5901'), { target: { value: '5905' } });
    fireEvent.change(screen.getByPlaceholderText('CN=pve.example.com'), {
      target: { value: 'CN=kvm01.internal' },
    });

    fireEvent.submit(document.querySelector('form')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    const payload = onSave.mock.calls[0][0];
    expect(payload.type).toBe('spice');
    expect(payload.jumpHost).toBe('root@10.0.2.201:22');
    expect(payload.spiceTlsPort).toBe(5905);
    expect(payload.spiceHostSubject).toBe('CN=kvm01.internal');
  });

  it('separates RDP Display & Devices and Serial UART Framing into clean secondary tabs, and exposes defaultMode for Local', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <NewSessionModal
        isOpen={true}
        onClose={onClose}
        onSave={onSave}
        initialData={null}
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
      />
    );

    // 1. RDP tabs: basic, display, tunnel
    fireEvent.click(screen.getByText('RDP Desktop'));
    expect(
      Array.from(document.querySelectorAll('[data-section-tab]')).map((el) =>
        el.getAttribute('data-section-tab')
      )
    ).toEqual(['basic', 'display', 'tunnel']);

    // Switch back to gallery -> Serial tabs: basic, advanced
    fireEvent.click(screen.getByText('Change Protocol'));
    fireEvent.click(screen.getByText('Serial Console'));
    expect(
      Array.from(document.querySelectorAll('[data-section-tab]')).map((el) =>
        el.getAttribute('data-section-tab')
      )
    ).toEqual(['basic', 'advanced']);
    expect(screen.getByText(/8-N-1/)).toBeTruthy();

    // Switch back to gallery -> Local tab: single clean basic tab with defaultMode selector
    fireEvent.click(screen.getByText('Change Protocol'));
    fireEvent.click(screen.getByText('Local Terminal'));
    expect(
      Array.from(document.querySelectorAll('[data-section-tab]')).map((el) =>
        el.getAttribute('data-section-tab')
      )
    ).toEqual(['basic']);
    expect(screen.getByText('Default Terminal Mode')).toBeTruthy();

    fireEvent.submit(document.querySelector('form')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].type).toBe('local');
    expect(onSave.mock.calls[0][0].defaultMode).toBe('agent');

    rerender(
      <NewSessionModal
        isOpen={false}
        onClose={onClose}
        onSave={onSave}
        initialData={null}
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
      />
    );
  });
});
