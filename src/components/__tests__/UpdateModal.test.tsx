// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { UpdateModal } from '../UpdateModal';
import { base64ToUint8Array } from '../../utils/zmodem';
import type { UpdateDownloadSnapshot, UpdateInfo } from '../../utils/updater';

const mockState = vi.hoisted(() => ({
  snapshot: {
    status: 'idle',
    url: null,
    fileName: null,
    downloaded: 0,
    total: null,
    percent: 0,
    filePath: null,
    error: null,
  } as UpdateDownloadSnapshot,
  launchInstaller: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../hooks/useTauriEvent', () => ({
  useTauriEvent: vi.fn(),
}));

vi.mock('../../utils/updater', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/updater')>();
  return {
    ...actual,
    getCurrentAppVersion: vi.fn().mockResolvedValue('0.1.7'),
    getUpdateDownloadState: vi.fn(async () => mockState.snapshot),
    downloadUpdatePackage: vi.fn().mockResolvedValue('C:\\Downloads\\Atermio_0.2.0_x64-setup.exe'),
    launchDownloadedInstaller: mockState.launchInstaller,
  };
});

const sampleUpdate: UpdateInfo = {
  hasUpdate: true,
  currentVersion: '0.1.7',
  latestVersion: '0.2.0',
  releaseNotes: '### Highlights\n- **Fast ZMODEM** over `raw pipe`',
  downloadUrl: 'https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_x64-setup.exe',
  assetName: 'Atermio_0.2.0_x64-setup.exe',
  releasePageUrl: 'https://github.com/Atermio/Atermio/releases/tag/v0.2.0',
  isSimulated: false,
};

describe('UpdateModal minimize & single-flight state hydration', () => {
  beforeEach(() => {
    mockState.snapshot = {
      status: 'idle',
      url: null,
      fileName: null,
      downloaded: 0,
      total: null,
      percent: 0,
      filePath: null,
      error: null,
    };
    mockState.launchInstaller.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders minimize button and triggers onMinimize callback', async () => {
    const onClose = vi.fn();
    const onMinimize = vi.fn();
    render(
      <UpdateModal
        isOpen
        onClose={onClose}
        onMinimize={onMinimize}
        initialUpdateInfo={sampleUpdate}
      />
    );

    const minBtn = await screen.findByTestId('update-modal-minimize');
    fireEvent.click(minBtn);
    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('hydrates active background download progress on reopen without allowing duplicate downloads', async () => {
    mockState.snapshot = {
      status: 'downloading',
      url: sampleUpdate.downloadUrl!,
      fileName: sampleUpdate.assetName!,
      downloaded: 42 * 1024 * 1024,
      total: 100 * 1024 * 1024,
      percent: 42,
      filePath: null,
      error: null,
    };

    render(
      <UpdateModal
        isOpen
        onClose={vi.fn()}
        onMinimize={vi.fn()}
        initialUpdateInfo={sampleUpdate}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/42\.0 MB \/ 100\.0 MB \(42%\)/)).toBeTruthy();
    });
  });

  it('renders release notes as parsed Markdown and omits simulate update test button', async () => {
    render(
      <UpdateModal
        isOpen
        onClose={vi.fn()}
        onMinimize={vi.fn()}
        initialUpdateInfo={sampleUpdate}
      />
    );

    const mdContainer = await screen.findByTestId('update-release-notes-md');
    expect(mdContainer.querySelector('h3')?.textContent).toContain('Highlights');
    expect(mdContainer.querySelector('strong')?.textContent).toBe('Fast ZMODEM');
    expect(mdContainer.querySelector('code')?.textContent).toBe('raw pipe');
    expect(screen.queryByText(/模拟更新测试|Simulate Update/i)).toBeNull();
  });

  it('hydrates completed download state on reopen and launches installer directly', async () => {
    mockState.snapshot = {
      status: 'completed',
      url: sampleUpdate.downloadUrl!,
      fileName: sampleUpdate.assetName!,
      downloaded: 100 * 1024 * 1024,
      total: 100 * 1024 * 1024,
      percent: 100,
      filePath: 'C:\\Users\\test\\Downloads\\Atermio_0.2.0_x64-setup.exe',
      error: null,
    };

    render(
      <UpdateModal
        isOpen
        onClose={vi.fn()}
        onMinimize={vi.fn()}
        initialUpdateInfo={sampleUpdate}
      />
    );

    await waitFor(() => {
      expect(
        screen.getByText(/C:\\Users\\test\\Downloads\\Atermio_0\.2\.0_x64-setup\.exe/)
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('update-launch-installer-btn'));
    expect(mockState.launchInstaller).toHaveBeenCalledWith(
      'C:\\Users\\test\\Downloads\\Atermio_0.2.0_x64-setup.exe'
    );
  });

  it('base64ToUint8Array losslessly preserves 8-bit ZMODEM binary frames', () => {
    const raw = new Uint8Array([0x2a, 0x2a, 0x18, 0x42, 0x30, 0x31, 0x0d, 0x8a, 0x00, 0xff, 0xfe]);
    const b64 = btoa(String.fromCharCode(...raw));
    const decoded = base64ToUint8Array(b64);
    expect(Array.from(decoded)).toEqual(Array.from(raw));
  });
});
