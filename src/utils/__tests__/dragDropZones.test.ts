// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  physicalToCssPoint,
  resolveDropZoneAtCssPoint,
  resolveDropZoneAtPhysicalPoint,
} from '../dragDropZones';
import {
  extractClipboardFiles,
  loadBrowserFilesAsAiAttachments,
} from '../aiAttachmentLoader';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

function mockElementRect(
  el: HTMLElement,
  rect: { left: number; top: number; width: number; height: number }
): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  });
}

describe('dragDropZones & aiAttachmentLoader', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('routes physical drop coordinates cleanly across File Manager, Terminal, Copilot, and non-drop chrome under DPI scaling', () => {
    const fileMgr = document.createElement('div');
    fileMgr.dataset.dropZone = 'file-manager-remote';
    fileMgr.dataset.dropZoneId = 'fm-1';
    fileMgr.dataset.dropPriority = '20';
    mockElementRect(fileMgr, { left: 260, top: 48, width: 320, height: 700 });

    const terminal = document.createElement('div');
    terminal.dataset.dropZone = 'terminal-ai';
    terminal.dataset.dropZoneId = 'sess-1';
    terminal.dataset.dropActive = 'true';
    terminal.dataset.dropPriority = '10';
    mockElementRect(terminal, { left: 580, top: 48, width: 620, height: 700 });

    const copilot = document.createElement('aside');
    copilot.dataset.dropZone = 'copilot-ai';
    copilot.dataset.dropZoneId = 'copilot';
    copilot.dataset.dropActive = 'true';
    copilot.dataset.dropPriority = '25';
    mockElementRect(copilot, { left: 1200, top: 48, width: 360, height: 700 });

    document.body.append(fileMgr, terminal, copilot);

    // 150% DPI scaling: physical (600, 300) -> CSS (400, 200) => inside File Manager remote pane
    expect(physicalToCssPoint({ x: 600, y: 300 }, 1.5)).toEqual({ x: 400, y: 200 });
    expect(resolveDropZoneAtPhysicalPoint({ x: 600, y: 300 }, 1.5)).toEqual({
      zone: 'file-manager-remote',
      zoneId: 'fm-1',
    });

    // Physical (1200, 300) @ 1.5x -> CSS (800, 200) => inside Terminal AI pane
    expect(resolveDropZoneAtPhysicalPoint({ x: 1200, y: 300 }, 1.5)).toEqual({
      zone: 'terminal-ai',
      zoneId: 'sess-1',
    });

    // Physical (1950, 300) @ 1.5x -> CSS (1300, 200) => inside Copilot drawer
    expect(resolveDropZoneAtPhysicalPoint({ x: 1950, y: 300 }, 1.5)).toEqual({
      zone: 'copilot-ai',
      zoneId: 'copilot',
    });

    // Left session sidebar (CSS x=100, y=200) => null (never triggers accidental SFTP upload)
    expect(resolveDropZoneAtCssPoint(100, 200)).toBeNull();

    // Inactive background pane (`data-drop-active="false"`) must not capture drops
    terminal.dataset.dropActive = 'false';
    expect(resolveDropZoneAtCssPoint(800, 200)).toBeNull();
  });

  it('prefers higher-priority fullscreen File Manager over underlying Terminal pane', () => {
    const terminal = document.createElement('div');
    terminal.dataset.dropZone = 'terminal-ai';
    terminal.dataset.dropZoneId = 'sess-1';
    terminal.dataset.dropPriority = '10';
    mockElementRect(terminal, { left: 0, top: 0, width: 1200, height: 800 });

    const fullscreenFm = document.createElement('div');
    fullscreenFm.dataset.dropZone = 'file-manager-remote';
    fullscreenFm.dataset.dropZoneId = 'fm-full';
    fullscreenFm.dataset.dropPriority = '40';
    mockElementRect(fullscreenFm, { left: 0, top: 0, width: 1200, height: 800 });

    document.body.append(terminal, fullscreenFm);
    expect(resolveDropZoneAtCssPoint(500, 400)).toEqual({
      zone: 'file-manager-remote',
      zoneId: 'fm-full',
    });
  });

  it('extracts both pasted images and pasted files from clipboard while ignoring plain text', () => {
    const imgFile = new File(['png'], 'clip.png', { type: 'image/png' });
    const logFile = new File(['ERR line 1'], 'server.log', { type: 'text/plain' });

    const mixedClipboard = {
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
        { kind: 'file', type: 'image/png', getAsFile: () => imgFile },
        { kind: 'file', type: 'text/plain', getAsFile: () => logFile },
      ],
      files: [imgFile, logFile],
    } as unknown as DataTransfer;

    expect(extractClipboardFiles(mixedClipboard)).toEqual([imgFile, logFile]);

    const textOnlyClipboard = {
      items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
      files: [],
    } as unknown as DataTransfer;

    expect(extractClipboardFiles(textOnlyClipboard)).toEqual([]);
  });

  it('loads valid text/image browser files and rejects >4 MiB and binary PDF files cleanly', async () => {
    const textFile = new File(['hello world\n'], 'notes.txt', { type: 'text/plain' });
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00]);
    const pdfFile = new File([pdfBytes], 'invoice.pdf', { type: 'application/pdf' });
    const hugeFile = new File([new Uint8Array(2048)], 'huge.log', { type: 'text/plain' });

    const summary = await loadBrowserFilesAsAiAttachments([textFile, pdfFile, hugeFile], 1024);
    expect(summary.attachments).toHaveLength(1);
    expect(summary.attachments[0].kind).toBe('text');
    expect(summary.attachments[0].name).toBe('notes.txt');
    expect(summary.attachments[0].content).toBe('hello world\n');
    expect(summary.skippedBinary).toBe(1);
    expect(summary.skippedTooLarge).toBe(1);
  });

  it('delegates modern Office (.docx/.xlsx) files to Rust extractor and flags legacy .doc/.xls cleanly', async () => {
    const mockedInvoke = vi.mocked(invoke);
    mockedInvoke.mockResolvedValueOnce({
      name: 'servers.xlsx',
      kind: 'text',
      content: '### Sheet: Sheet1\n| Host | IP |\n| --- | --- |\n| web-01 | 10.0.2.201 |',
      size_bytes: 128,
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });

    const xlsxFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'servers.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const legacyDoc = new File([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])], 'old.doc', {
      type: 'application/msword',
    });

    const summary = await loadBrowserFilesAsAiAttachments([xlsxFile, legacyDoc]);
    expect(mockedInvoke).toHaveBeenCalledWith(
      'extract_office_attachment_bytes',
      expect.objectContaining({ name: 'servers.xlsx' })
    );
    expect(summary.attachments).toHaveLength(1);
    expect(summary.attachments[0].kind).toBe('text');
    expect(summary.attachments[0].content).toContain('10.0.2.201');
    expect(summary.skippedLegacyOffice).toBe(1);
  });
});
