import { invoke } from '@tauri-apps/api/core';
import type { AiAttachment } from '../types';

export const DEFAULT_MAX_AI_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_OFFICE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const AI_ATTACHMENT_FILE_ACCEPT =
  '.log,.txt,.md,.json,.yaml,.yml,.toml,.conf,.cfg,.ini,.sh,.ps1,.py,.csv,.tsv,.xml,.sql,.docx,.xlsx,.pptx,image/*';

interface BackendLocalAttachmentResult {
  name: string;
  kind: 'image' | 'text';
  content: string;
  size_bytes: number;
  mime_type: string;
}

export interface AttachmentLoadSummary {
  attachments: AiAttachment[];
  skippedTooLarge: number;
  skippedDirectories: number;
  skippedLegacyOffice: number;
  skippedBinary: number;
  failed: number;
}

export function extractClipboardFiles(
  clipboardData: DataTransfer | null | undefined
): File[] {
  if (!clipboardData) return [];
  const collected: File[] = [];
  const items = clipboardData.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          collected.push(file);
        }
      }
    }
  }
  if (collected.length > 0) {
    return collected;
  }
  if (clipboardData.files && clipboardData.files.length > 0) {
    return Array.from(clipboardData.files);
  }
  return [];
}

function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/') && file.type !== 'image/svg+xml') {
    return true;
  }
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name || '');
}

function isModernOfficeFile(file: File): boolean {
  if (/\.(docx|xlsx|pptx)$/i.test(file.name || '')) {
    return true;
  }
  return (
    file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    file.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    file.type === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  );
}

function isLegacyOfficeFile(file: File): boolean {
  if (/\.(doc|xls|ppt)$/i.test(file.name || '')) {
    return true;
  }
  return (
    file.type === 'application/msword' ||
    file.type === 'application/vnd.ms-excel' ||
    file.type === 'application/vnd.ms-powerpoint'
  );
}

function bytesLookBinary(bytes: Uint8Array): boolean {
  if (bytes.length >= 2) {
    const isUtf16LeBom = bytes[0] === 0xff && bytes[1] === 0xfe;
    const isUtf16BeBom = bytes[0] === 0xfe && bytes[1] === 0xff;
    if (isUtf16LeBom || isUtf16BeBom) return false;
  }
  // PDF / ZIP / ELF magic signatures
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return true;
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    return true;
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46
  ) {
    return true;
  }
  const probeLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Failed to read image data'));
    reader.readAsDataURL(blob);
  });
}

function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error('Expected ArrayBuffer result'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read file bytes'));
    reader.readAsArrayBuffer(blob);
  });
}

function makeAttachmentId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function fallbackAttachmentName(file: File, isImg: boolean): string {
  if (file.name && file.name.trim()) return file.name;
  const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
  return isImg ? `screenshot_${stamp}.png` : `attachment_${stamp}.txt`;
}

/**
 * Converts browser `File` objects (from `<input type="file">`, clipboard paste, or HTML5 drop)
 * into sanitized `AiAttachment` objects while rejecting >4 MiB and unsupported binary payloads.
 */
export async function loadBrowserFilesAsAiAttachments(
  files: File[],
  maxBytes?: number
): Promise<AttachmentLoadSummary> {
  const summary: AttachmentLoadSummary = {
    attachments: [],
    skippedTooLarge: 0,
    skippedDirectories: 0,
    skippedLegacyOffice: 0,
    skippedBinary: 0,
    failed: 0,
  };

  for (const file of files) {
    if (isLegacyOfficeFile(file)) {
      summary.skippedLegacyOffice++;
      continue;
    }

    const isOffice = isModernOfficeFile(file);
    const effectiveLimit =
      maxBytes !== undefined
        ? maxBytes
        : isOffice
        ? DEFAULT_MAX_OFFICE_ATTACHMENT_BYTES
        : DEFAULT_MAX_AI_ATTACHMENT_BYTES;

    if (file.size > effectiveLimit) {
      summary.skippedTooLarge++;
      continue;
    }

    if (isOffice) {
      try {
        const buf = await readBlobAsArrayBuffer(file);
        const res = await invoke<BackendLocalAttachmentResult>('extract_office_attachment_bytes', {
          name: file.name || 'document.docx',
          bytes: Array.from(new Uint8Array(buf)),
        });
        summary.attachments.push({
          id: makeAttachmentId('office'),
          name: res.name,
          kind: 'text',
          content: res.content,
          sizeBytes: res.size_bytes,
          mimeType: res.mime_type,
        });
      } catch (err: unknown) {
        const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
        if (msg.startsWith('FILE_TOO_LARGE:')) {
          summary.skippedTooLarge++;
        } else if (msg.startsWith('LEGACY_OFFICE_UNSUPPORTED:')) {
          summary.skippedLegacyOffice++;
        } else {
          summary.failed++;
        }
      }
      continue;
    }

    const isImg = isImageFile(file);
    try {
      if (isImg) {
        const dataUrl = await readBlobAsDataUrl(file);
        if (!dataUrl) {
          summary.failed++;
          continue;
        }
        summary.attachments.push({
          id: makeAttachmentId('att'),
          name: fallbackAttachmentName(file, true),
          kind: 'image',
          content: dataUrl,
          sizeBytes: file.size,
          mimeType: file.type || 'image/png',
        });
      } else {
        const buf = await readBlobAsArrayBuffer(file);
        const bytes = new Uint8Array(buf);
        if (bytesLookBinary(bytes)) {
          summary.skippedBinary++;
          continue;
        }
        let text: string;
        if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
          text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
        } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
          text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
        } else {
          text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
        }
        summary.attachments.push({
          id: makeAttachmentId('att'),
          name: fallbackAttachmentName(file, false),
          kind: 'text',
          content: text,
          sizeBytes: file.size,
          mimeType: file.type || 'text/plain',
        });
      }
    } catch {
      summary.failed++;
    }
  }

  return summary;
}

/**
 * Loads OS filesystem paths (from Tauri v2 native `onDragDropEvent`) into `AiAttachment`s
 * using the size- and type-guarded Rust `read_local_attachment_file` command.
 */
export async function loadLocalPathsAsAiAttachments(
  paths: string[],
  maxBytes?: number
): Promise<AttachmentLoadSummary> {
  const summary: AttachmentLoadSummary = {
    attachments: [],
    skippedTooLarge: 0,
    skippedDirectories: 0,
    skippedLegacyOffice: 0,
    skippedBinary: 0,
    failed: 0,
  };

  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    try {
      const res = await invoke<BackendLocalAttachmentResult>('read_local_attachment_file', {
        path: trimmed,
        maxBytes: maxBytes ?? null,
      });
      summary.attachments.push({
        id: makeAttachmentId('drop'),
        name: res.name,
        kind: res.kind === 'image' ? 'image' : 'text',
        content: res.content,
        sizeBytes: res.size_bytes,
        mimeType: res.mime_type,
      });
    } catch (err: unknown) {
      const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
      if (msg.startsWith('FILE_TOO_LARGE:')) {
        summary.skippedTooLarge++;
      } else if (msg === 'DIRECTORY_NOT_SUPPORTED') {
        summary.skippedDirectories++;
      } else if (msg.startsWith('LEGACY_OFFICE_UNSUPPORTED:')) {
        summary.skippedLegacyOffice++;
      } else if (msg.startsWith('UNSUPPORTED_BINARY_FILE:')) {
        summary.skippedBinary++;
      } else {
        summary.failed++;
      }
    }
  }

  return summary;
}
