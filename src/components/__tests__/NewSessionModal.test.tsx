// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NewSessionModal } from '../NewSessionModal';
import { setLanguage } from '../../utils/i18n';
import type { SavedSession, SessionGroup, TotpEntrySummary, VaultStatus } from '../../types';

const vaultMocks = vi.hoisted(() => ({
  fetchVaultStatus: vi.fn<() => Promise<VaultStatus>>(),
  listManagedSshKeys: vi.fn(),
  listTotpEntries: vi.fn<() => Promise<TotpEntrySummary[]>>(),
}));

vi.mock('../../utils/vault', () => ({
  fetchVaultStatus: vaultMocks.fetchVaultStatus,
  listManagedSshKeys: vaultMocks.listManagedSshKeys,
  listTotpEntries: vaultMocks.listTotpEntries,
}));

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue([]),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
}));

const DEFAULT_GROUPS: SessionGroup[] = [{ id: 'default', name: 'Default', isDefault: true }];

const UNLOCKED_VAULT_STATUS: VaultStatus = {
  mode: 'os_keyring',
  unlocked: true,
  keyringAvailable: true,
  autoLockMinutes: 0,
  managedKeysCount: 0,
};

const SAMPLE_TOTP_ENTRY: TotpEntrySummary = {
  id: 'totp-prod-1',
  label: 'Prod Bastion (ops)',
  issuer: 'Bastion',
  account: 'ops',
  group: '',
  kind: 'totp',
  algorithm: 'SHA1',
  digits: 6,
  period: 30,
  counter: 0,
  createdAt: 1700000000,
  updatedAt: 1700000000,
};

describe('NewSessionModal tabbed protocol configuration', () => {
  beforeEach(() => {
    setLanguage('en-US');
    vaultMocks.fetchVaultStatus.mockReset().mockResolvedValue(UNLOCKED_VAULT_STATUS);
    vaultMocks.listManagedSshKeys.mockReset().mockResolvedValue([]);
    vaultMocks.listTotpEntries.mockReset().mockResolvedValue([]);
    coreMocks.invoke.mockReset().mockResolvedValue([]);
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

  it('explains empty 2FA vault state, opens 2FA Vault, refreshes on update, and guards autofill until bound', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    const onOpenTotpVault = vi.fn();
    const initial: SavedSession = {
      id: 'sess-2fa',
      name: 'Bastion SSH',
      type: 'ssh',
      groupId: 'default',
      host: '10.0.2.55',
      port: 22,
      user: 'ops',
      authType: 'password',
      savedAt: Date.now(),
    };

    render(
      <NewSessionModal
        isOpen={true}
        onClose={onClose}
        onSave={onSave}
        onOpenTotpVault={onOpenTotpVault}
        initialData={initial}
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
      />
    );

    // Switch to Terminal & 2FA tab
    fireEvent.click(document.querySelector('[data-section-tab="terminal"]')!);

    // Empty vault shows guidance + Manage 2FA Vault button + disabled autofill explanation
    expect(
      await screen.findByText(
        'No 2FA tokens saved yet. Add one in the 2FA Vault to bind it to this session.'
      )
    ).toBeTruthy();
    expect(
      screen.getByText('Select a bound 2FA token above to enable automatic code filling.')
    ).toBeTruthy();

    const autofillCheckbox = screen
      .getByText('Auto-fill 2FA on prompt (waits for next cycle if <3s left)')
      .closest('label')!
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(autofillCheckbox.disabled).toBe(true);

    // Clicking "Manage 2FA Vault" invokes callback
    fireEvent.click(screen.getByText('Manage 2FA Vault'));
    expect(onOpenTotpVault).toHaveBeenCalledTimes(1);

    // Simulate user adding a token in TotpVaultModal and broadcasting live refresh event
    vaultMocks.listTotpEntries.mockResolvedValue([SAMPLE_TOTP_ENTRY]);
    window.dispatchEvent(new CustomEvent('aiterminal_totp_updated'));

    await waitFor(() => {
      expect(screen.getByText('Prod Bastion (ops)')).toBeTruthy();
    });

    // Bind the newly available 2FA token -> enables autofill checkbox
    const totpSelect = screen.getByText('Prod Bastion (ops)').closest('select') as HTMLSelectElement;
    fireEvent.change(totpSelect, { target: { value: 'totp-prod-1' } });
    expect(autofillCheckbox.disabled).toBe(false);

    fireEvent.click(autofillCheckbox);
    expect(autofillCheckbox.checked).toBe(true);

    // Unbinding automatically clears autofill and disables checkbox again
    fireEvent.change(totpSelect, { target: { value: '' } });
    expect(autofillCheckbox.disabled).toBe(true);
    expect(autofillCheckbox.checked).toBe(false);

    // Re-bind, enable autofill, and save
    fireEvent.change(totpSelect, { target: { value: 'totp-prod-1' } });
    fireEvent.click(autofillCheckbox);
    fireEvent.submit(document.querySelector('form')!);

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0][0];
    expect(saved.totpEntryId).toBe('totp-prod-1');
    expect(saved.totpAutoFill).toBe(true);
  });

  it('displays locked vault guidance when credential vault is locked', async () => {
    vaultMocks.fetchVaultStatus.mockResolvedValue({
      mode: 'master_password',
      unlocked: false,
      keyringAvailable: true,
      autoLockMinutes: 15,
      managedKeysCount: 0,
    });

    const initial: SavedSession = {
      id: 'sess-locked',
      name: 'Locked Host',
      type: 'ssh',
      groupId: 'default',
      host: '10.0.2.60',
      port: 22,
      user: 'ops',
      authType: 'password',
      savedAt: Date.now(),
    };

    render(
      <NewSessionModal
        isOpen={true}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onOpenTotpVault={vi.fn()}
        initialData={initial}
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
      />
    );

    fireEvent.click(document.querySelector('[data-section-tab="terminal"]')!);

    expect(
      await screen.findByText(
        'Credential Vault is locked. Unlock it in the 2FA Vault to add tokens or generate auto-fill codes.'
      )
    ).toBeTruthy();
  });

  it('configures built-in SSH SOCKS5 proxy and post-connect remoteCommand, validates required proxy host, and saves cleanly', () => {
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

    // Select SSH and enter basic target credentials
    fireEvent.click(screen.getByText('SSH Remote Host'));
    fireEvent.change(screen.getByPlaceholderText('192.168.1.100 or example.com'), {
      target: { value: '10.20.30.40' },
    });
    fireEvent.change(screen.getByPlaceholderText('e.g. root or admin'), {
      target: { value: 'deploy' },
    });

    // Switch to Tunnel & Proxy tab and enable SOCKS5 proxy
    fireEvent.click(document.querySelector('[data-section-tab="tunnel"]')!);
    fireEvent.click(document.querySelector('[data-ssh-proxy-type="socks5"]')!);

    // Submitting without proxy host should trigger inline validation and not save
    fireEvent.submit(document.querySelector('form')!);
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText('Please enter the proxy server host address.')).toBeTruthy();

    // Fill proxy host, port, credentials, and post-connect remoteCommand
    fireEvent.change(screen.getByPlaceholderText('e.g. 127.0.0.1 or proxy.corp.local'), {
      target: { value: '127.0.0.1' },
    });
    fireEvent.change(screen.getByPlaceholderText('1080'), {
      target: { value: '7890' },
    });
    const optionalInputs = screen.getAllByPlaceholderText('Optional');
    fireEvent.change(optionalInputs[0], { target: { value: 'proxy-user' } });
    fireEvent.change(optionalInputs[1], { target: { value: 'proxy-pass' } });

    fireEvent.change(
      screen.getByPlaceholderText(
        'e.g. cd /opt/app && ls -la, sudo -i, or tmux new-session -A -s main'
      ),
      { target: { value: 'cd /opt/service && ls -la' } }
    );

    // Switching to HTTP without editing port keeps custom 7890; switching back to SOCKS5 works cleanly
    fireEvent.click(document.querySelector('[data-ssh-proxy-type="http"]')!);
    expect((screen.getByPlaceholderText('8080') as HTMLInputElement).value).toBe('7890');
    fireEvent.click(document.querySelector('[data-ssh-proxy-type="socks5"]')!);

    fireEvent.submit(document.querySelector('form')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    const payload = onSave.mock.calls[0][0];
    expect(payload.proxyType).toBe('socks5');
    expect(payload.proxyHost).toBe('127.0.0.1');
    expect(payload.proxyPort).toBe(7890);
    expect(payload.proxyUser).toBe('proxy-user');
    expect(payload.proxyPassword).toBe('proxy-pass');
    expect(payload.remoteCommand).toBe('cd /opt/service && ls -la');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('auto-copies and persists jumpHostTotpEntryId when reusing a 2FA-enabled SSH bastion for graphical sessions', async () => {
    vaultMocks.listTotpEntries.mockResolvedValue([SAMPLE_TOTP_ENTRY]);
    const onSave = vi.fn();
    const onClose = vi.fn();
    const savedSshBastion: SavedSession = {
      id: 'ssh-bastion-2fa',
      name: 'KVM Bastion',
      type: 'ssh',
      groupId: 'default',
      host: '10.0.2.200',
      port: 22,
      user: 'root',
      authType: 'password',
      password: 'bastion-secret-pass',
      totpEntryId: SAMPLE_TOTP_ENTRY.id,
      totpAutoFill: true,
      savedAt: Date.now(),
    };

    render(
      <NewSessionModal
        isOpen={true}
        onClose={onClose}
        onSave={onSave}
        initialData={null}
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
        savedSessions={[savedSshBastion]}
      />
    );

    fireEvent.click(screen.getByText('SPICE Console'));
    fireEvent.change(screen.getByPlaceholderText('192.168.1.100 or example.com'), {
      target: { value: '127.0.0.1' },
    });

    fireEvent.click(document.querySelector('[data-section-tab="tunnel"]')!);
    const reuseSelect = screen.getByDisplayValue('Select a saved SSH session...');
    fireEvent.change(reuseSelect, { target: { value: savedSshBastion.id } });

    await waitFor(() => {
      const jumpTotpSelect = screen.getByTestId('jump-host-totp-select') as HTMLSelectElement;
      expect(jumpTotpSelect.value).toBe(SAMPLE_TOTP_ENTRY.id);
    });

    fireEvent.submit(document.querySelector('form')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    const payload = onSave.mock.calls[0][0];
    expect(payload.type).toBe('spice');
    expect(payload.jumpHost).toBe('root@10.0.2.200:22');
    expect(payload.jumpHostPassword).toBe('bastion-secret-pass');
    expect(payload.jumpHostTotpEntryId).toBe(SAMPLE_TOTP_ENTRY.id);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('auto-selects preferred USB/Outgoing COM port and renders Bluetooth SPP direction & USB VID:PID metadata', async () => {
    coreMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'list_serial_ports_detailed') {
        return Promise.resolve([
          {
            port_name: 'COM5',
            port_type: 'bluetooth',
            description: 'Bluetooth SPP',
            vid: null,
            pid: null,
            bluetooth_device: null,
            bluetooth_direction: 'incoming',
            bluetooth_address: null,
          },
          {
            port_name: 'COM3',
            port_type: 'usb',
            description: 'FTDI FT232R USB UART',
            vid: 0x0403,
            pid: 0x6001,
            manufacturer: 'FTDI',
          },
          {
            port_name: 'COM7',
            port_type: 'bluetooth',
            description: 'Airconsole-4F2A · Bluetooth SPP',
            vid: null,
            pid: null,
            bluetooth_device: 'Airconsole-4F2A',
            bluetooth_direction: 'outgoing',
            bluetooth_address: '68:59:32:4D:BB:7A',
          },
        ]);
      }
      return Promise.resolve([]);
    });

    render(
      <NewSessionModal
        isOpen={true}
        onClose={vi.fn()}
        onSave={vi.fn()}
        initialData={null}
        groups={DEFAULT_GROUPS}
        defaultGroupId="default"
      />
    );

    fireEvent.click(screen.getByText('Serial Console'));

    await waitFor(() => {
      const sel = screen.getByTestId('serial-port-select') as HTMLSelectElement;
      // Should auto-prefer USB UART (COM3) over Incoming Bluetooth (COM5)
      expect(sel.value).toBe('COM3');
    });

    const badge = screen.getByTestId('serial-port-meta-badge');
    expect(badge.textContent).toContain('USB UART');
    expect(badge.textContent).toContain('0403:6001');

    // Switch to Outgoing Bluetooth SPP port -> shows paired device name, MAC & Outgoing pill
    fireEvent.change(screen.getByTestId('serial-port-select'), { target: { value: 'COM7' } });
    expect(screen.getByTestId('serial-port-meta-badge').textContent).toContain('Airconsole-4F2A');
    expect(screen.getByTestId('serial-port-meta-badge').textContent).toContain('Outgoing');
    expect(screen.getByTestId('serial-port-meta-badge').textContent).toContain('68:59:32:4D:BB:7A');

    // Switch to Incoming Bluetooth SPP port -> shows Incoming badge + guidance hint
    fireEvent.change(screen.getByTestId('serial-port-select'), { target: { value: 'COM5' } });
    expect(screen.getByTestId('serial-port-meta-badge').textContent).toContain('Incoming');
    expect(screen.getByTestId('serial-port-meta-badge').textContent).toContain('choose an Outgoing port');
  });
});
