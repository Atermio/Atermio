// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureFileExtension,
  exportTextFileWithDialog,
  sanitizeExportFilename,
} from '../exportTextFile';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

describe('exportTextFile utilities', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    delete (window as unknown as Record<string, unknown>).__TAURI__;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sanitizes filenames across Unicode, PowerShell metacharacters, illegal symbols, and duplicate extensions', () => {
    expect(sanitizeExportFilename('Rocky Linux 9.7', 'vv')).toBe('Rocky_Linux_9.7.vv');
    expect(sanitizeExportFilename('测试虚拟机$1`cmd`/a:b*c', 'vv')).toBe('测试虚拟机_1_cmd_a_b_c.vv');
    expect(sanitizeExportFilename('console.vv', '.vv')).toBe('console.vv');
    expect(sanitizeExportFilename('...   ', 'vv', 'spice_console')).toBe('spice_console.vv');
  });

  it('appends the required extension only when absent (case-insensitive)', () => {
    expect(ensureFileExtension('C:/Users/demo/vm', 'vv')).toBe('C:/Users/demo/vm.vv');
    expect(ensureFileExtension('C:/Users/demo/vm.vv', 'vv')).toBe('C:/Users/demo/vm.vv');
    expect(ensureFileExtension('C:/Users/demo/vm.VV', '.vv')).toBe('C:/Users/demo/vm.VV');
  });

  it('uses native Tauri SaveFileDialog + save_local_text_file and handles save, cancel, and error cleanly', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    // 1. Successful save appends missing .vv extension
    invokeMock
      .mockResolvedValueOnce('C:/Users/demo/rocky9')
      .mockResolvedValueOnce('C:/Users/demo/rocky9.vv');

    const ok = await exportTextFileWithDialog({
      content: '[virt-viewer]\ntype=spice\nhost=127.0.0.1\nport=5900\n',
      defaultName: 'Rocky 9.7',
      extension: 'vv',
      title: 'Export .vv File',
      filter: 'SPICE VirtViewer Config (*.vv)|*.vv|All Files (*.*)|*.*',
    });
    expect(ok).toEqual({ status: 'saved', filePath: 'C:/Users/demo/rocky9.vv' });
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'pick_local_save_path', {
      defaultName: 'Rocky_9.7.vv',
      title: 'Export .vv File',
      filter: 'SPICE VirtViewer Config (*.vv)|*.vv|All Files (*.*)|*.*',
      isDir: false,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'save_local_text_file', {
      path: 'C:/Users/demo/rocky9.vv',
      content: '[virt-viewer]\ntype=spice\nhost=127.0.0.1\nport=5900\n',
    });

    // 2. User cancels dialog
    invokeMock.mockReset();
    invokeMock.mockResolvedValueOnce(null);
    const cancelled = await exportTextFileWithDialog({
      content: 'test',
      defaultName: 'vm',
      extension: 'vv',
      title: 'Export',
      filter: 'All Files (*.*)|*.*',
    });
    expect(cancelled).toEqual({ status: 'cancelled' });
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // 3. Backend error returns structured error without swallowing silently
    invokeMock.mockReset();
    invokeMock.mockRejectedValueOnce(new Error('Disk full'));
    const failed = await exportTextFileWithDialog({
      content: 'test',
      defaultName: 'vm',
      extension: 'vv',
      title: 'Export',
      filter: 'All Files (*.*)|*.*',
    });
    expect(failed).toEqual({ status: 'error', error: 'Disk full' });
  });

  it('falls back to deferred browser Blob download outside Tauri without revoking URL synchronously', async () => {
    vi.useFakeTimers();
    const createObjSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-vv');
    const revokeObjSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const res = await exportTextFileWithDialog({
      content: '[virt-viewer]\ntype=spice\n',
      defaultName: 'demo',
      extension: 'vv',
      title: 'Export .vv File',
      filter: 'SPICE (*.vv)|*.vv',
      mimeType: 'application/x-virt-viewer;charset=utf-8',
    });

    expect(res).toEqual({ status: 'saved', filePath: 'demo.vv' });
    expect(createObjSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    // Must not revoke synchronously before async download reads the Blob
    expect(revokeObjSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(revokeObjSpy).toHaveBeenCalledWith('blob:mock-vv');
  });
});
