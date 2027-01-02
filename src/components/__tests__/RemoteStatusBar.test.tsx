// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RemoteStatusBar } from '../RemoteStatusBar';
import { setTelemetryEnabled } from '../../utils/telemetryPrefs';
import { setLanguage } from '../../utils/i18n';
import type { Session } from '../../types';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const MOCK_METRICS = {
  os_name: 'Rocky Linux 9.5',
  os_kernel: '5.14.0-503.el9.x86_64',
  hostname: 'prod-web-01',
  cpu_usage: 24.5,
  cpu_cores: 8,
  memory_used_mb: 4096,
  memory_total_mb: 16384,
  memory_percent: 25,
  disk_used_gb: 40,
  disk_total_gb: 100,
  disk_percent: 40,
  disks: [
    { filesystem: '/dev/sda1', mount_point: '/', used_gb: 40, total_gb: 100, percent: 40 },
    { filesystem: '/dev/sdb1', mount_point: '/data', used_gb: 120, total_gb: 500, percent: 24 },
  ],
  uptime: '12d 4h',
  ip: '10.0.2.200',
  net_upload_speed: '12 KB/s',
  net_download_speed: '85 KB/s',
};

const SSH_SESSION: Session = {
  id: 'sess-status-1',
  name: 'Prod Web 01',
  type: 'ssh',
  host: '10.0.2.200',
  port: 22,
  user: 'root',
  authType: 'key',
  active: true,
  connectionStatus: 'connected',
};

describe('RemoteStatusBar bilingual i18n and metrics popovers', () => {
  beforeEach(() => {
    localStorage.clear();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(MOCK_METRICS);
  });

  afterEach(() => {
    cleanup();
    setLanguage('zh-CN');
  });

  it('renders localized zh-CN & en-US metrics and opens OS/CPU/Disk popovers with zero mixed-language leakage', async () => {
    setLanguage('en-US');
    const { container } = render(<RemoteStatusBar session={SSH_SESSION} />);

    // Wait for metrics hydration (accounts for 1000ms post-connect SSH stagger)
    await waitFor(
      () => {
        expect(screen.getByText('24.5%')).toBeTruthy();
      },
      { timeout: 2500 }
    );
    expect(screen.getByText('[8 Cores]')).toBeTruthy();

    // Open OS details popover and verify pure English labels
    const osTrigger = container.querySelector('[data-trigger="os"]');
    expect(osTrigger).not.toBeNull();
    fireEvent.mouseEnter(osTrigger!);
    expect(screen.getByText('Version:')).toBeTruthy();
    expect(screen.getByText('Kernel:')).toBeTruthy();
    expect(screen.getByText('x86_64 (64-bit)')).toBeTruthy();

    // Open Disk mount details popover
    const diskTrigger = container.querySelector('[data-trigger="disk"]');
    expect(diskTrigger).not.toBeNull();
    fireEvent.mouseEnter(diskTrigger!);
    expect(screen.getByText('Disk Mount Details')).toBeTruthy();
    expect(screen.getByText('2 Partitions')).toBeTruthy();

    // Switch dynamically to zh-CN and verify localized Chinese strings immediately appear
    setLanguage('zh-CN');
    await waitFor(() => {
      expect(screen.getByText('[8 核]')).toBeTruthy();
    });
    expect(screen.getByText('磁盘与分区挂载详情')).toBeTruthy();
    expect(screen.getByText('共 2 个分区')).toBeTruthy();
  });

  it('skips secondary SSH metrics polling on 2FA-bound SSH sessions', () => {
    const onDisconnected = vi.fn();
    const { container } = render(
      <RemoteStatusBar
        session={{ ...SSH_SESSION, totpEntryId: 'totp-1', totpAutoFill: true }}
        onSessionDisconnected={onDisconnected}
      />
    );
    expect(container.firstChild).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('silently disables itself without marking session disconnected when backend returns SSH_2FA_METRICS_DISABLED', async () => {
    invokeMock.mockRejectedValueOnce(
      'SSH_2FA_METRICS_DISABLED: Background SSH metrics polling is disabled for 2FA sessions.'
    );
    const onDisconnected = vi.fn();
    const { container } = render(
      <RemoteStatusBar session={SSH_SESSION} onSessionDisconnected={onDisconnected} />
    );
    await waitFor(
      () => {
        expect(invokeMock).toHaveBeenCalledTimes(1);
      },
      { timeout: 2500 }
    );
    await waitFor(() => {
      expect(container.firstChild).toBeNull();
    });
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('polls and renders local session metrics immediately even when connectionStatus is unset', async () => {
    setLanguage('en-US');
    invokeMock.mockResolvedValueOnce({
      ...MOCK_METRICS,
      os_name: 'macOS 15.2',
      os_kernel: 'Darwin 24.2.0 (arm64)',
      hostname: 'dev-macbook',
      cpu_usage: 14.2,
      cpu_cores: 10,
      uptime: '2d 5h',
    });
    const localSession: Session = {
      id: 'local-1',
      name: 'Local Terminal',
      type: 'local',
      groupId: 'default',
      active: true,
    };

    render(<RemoteStatusBar session={localSession} />);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('get_session_system_metrics', { session: null });
    });
    await waitFor(() => {
      expect(screen.getByText('14.2%')).toBeTruthy();
    });
    expect(screen.getByText('[10 Cores]')).toBeTruthy();
    expect(screen.getByText('2d 5h')).toBeTruthy();
  });

  it('reserves fixed tabular monospace width slots for upload and download speeds to prevent status bar jitter', async () => {
    setLanguage('en-US');
    const { container } = render(<RemoteStatusBar session={SSH_SESSION} />);

    await waitFor(
      () => {
        expect(screen.getByText('12 KB/s')).toBeTruthy();
      },
      { timeout: 2500 }
    );

    const uploadEl = container.querySelector('[data-metric="net-upload"]');
    const downloadEl = container.querySelector('[data-metric="net-download"]');
    expect(uploadEl).not.toBeNull();
    expect(downloadEl).not.toBeNull();
    expect(uploadEl?.className).toContain('min-w-[9ch]');
    expect(uploadEl?.className).toContain('tabular-nums');
    expect(uploadEl?.className).toContain('text-left');
    expect(downloadEl?.className).toContain('min-w-[9ch]');
    expect(downloadEl?.className).toContain('tabular-nums');
    expect(downloadEl?.className).toContain('text-left');
  });

  it('keeps the status bar compact without inline IP, reveals multi-IP details on hover, and matches traffic speeds when switching IP', async () => {
    setLanguage('en-US');
    invokeMock.mockResolvedValue({
      ...MOCK_METRICS,
      ip: '10.0.2.200',
      ips: ['10.0.2.200', '192.168.50.10', '172.16.8.4'],
      net_upload_speed: '99 KB/s',
      net_download_speed: '999 KB/s',
      net_interfaces: [
        { ip: '10.0.2.200', interface_name: 'eth0', upload_speed: '18.5 KB/s', download_speed: '142.0 KB/s' },
        { ip: '192.168.50.10', interface_name: 'eth1', upload_speed: '2.4 MB/s', download_speed: '9.8 MB/s' },
        { ip: '172.16.8.4', interface_name: 'docker0', upload_speed: '0 B/s', download_speed: '128 B/s' },
      ],
    });

    const { container, unmount } = render(<RemoteStatusBar session={SSH_SESSION} />);

    // Status bar stays compact: no inline IP text, displays matched speed for default primary IP (eth0)
    await waitFor(
      () => {
        expect(container.querySelector('[data-metric="net-upload"]')?.textContent).toBe('18.5 KB/s');
      },
      { timeout: 2500 }
    );
    expect(container.querySelector('[data-metric="net-download"]')?.textContent).toBe('142.0 KB/s');
    expect(container.querySelector('[data-metric="net-primary-ip"]')).toBeNull();
    expect(screen.queryByText('10.0.2.200')).toBeNull();

    // Hover over network telemetry to reveal multi-IP & per-interface traffic popover
    const netTrigger = container.querySelector('[data-trigger="net"]');
    expect(netTrigger).not.toBeNull();
    fireEvent.mouseEnter(netTrigger!);
    expect(screen.getByText('Network & IP Addresses')).toBeTruthy();
    expect(screen.getByText('3 IPs')).toBeTruthy();
    expect(container.querySelector('[data-metric="net-popover-active-ip"]')?.textContent).toBe('10.0.2.200');

    // Switch primary IP to 192.168.50.10 (eth1) and verify traffic stats immediately match eth1
    const secondIpRow = container.querySelector('[data-ip-row="192.168.50.10"]');
    expect(secondIpRow).not.toBeNull();
    fireEvent.click(secondIpRow!);

    expect(container.querySelector('[data-metric="net-popover-active-ip"]')?.textContent).toBe('192.168.50.10');
    expect(container.querySelector('[data-metric="net-upload"]')?.textContent).toBe('2.4 MB/s');
    expect(container.querySelector('[data-metric="net-download"]')?.textContent).toBe('9.8 MB/s');

    // Verify persisted IP selection & matched traffic survive remount
    unmount();
    const remounted = render(<RemoteStatusBar session={SSH_SESSION} />);
    await waitFor(
      () => {
        expect(remounted.container.querySelector('[data-metric="net-upload"]')?.textContent).toBe('2.4 MB/s');
      },
      { timeout: 2500 }
    );
    expect(remounted.container.querySelector('[data-metric="net-download"]')?.textContent).toBe('9.8 MB/s');
  });

  it('respects both per-session disableTelemetry and the global telemetry toggle (enabled by default)', async () => {
    // Per-session override skips polling and renders nothing
    const perHost = render(
      <RemoteStatusBar session={{ ...SSH_SESSION, disableTelemetry: true }} />
    );
    expect(perHost.container.innerHTML).toBe('');
    expect(invokeMock).not.toHaveBeenCalledWith('get_session_system_metrics', expect.anything());
    perHost.unmount();

    // Global toggle OFF hides bar and requests backend telemetry stop
    setTelemetryEnabled(false);
    const globalOff = render(<RemoteStatusBar session={SSH_SESSION} />);
    expect(globalOff.container.innerHTML).toBe('');
    expect(invokeMock).toHaveBeenCalledWith('stop_session_telemetry_only', {
      sessionId: SSH_SESSION.id,
    });
    expect(invokeMock).not.toHaveBeenCalledWith('get_session_system_metrics', expect.anything());
    setTelemetryEnabled(true);
  });
});
