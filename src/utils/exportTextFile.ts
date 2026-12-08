import { getErrorMessage } from './errorHandling';

export interface ExportTextFileOptions {
  content: string;
  defaultName: string;
  extension: string;
  title: string;
  filter: string;
  mimeType?: string;
}

export type ExportTextFileResult =
  | { status: 'saved'; filePath?: string }
  | { status: 'cancelled' }
  | { status: 'error'; error: string };

function normalizeExtension(extension: string): string {
  return extension.replace(/^\.+/, '').trim();
}

/**
 * Sanitizes a user/session-derived base name into a safe cross-platform filename
 * without PowerShell interpolation characters (`$`, `` ` ``, quotes) or OS-illegal symbols.
 */
export function sanitizeExportFilename(
  rawName: string,
  extension: string,
  fallbackBase = 'export'
): string {
  const ext = normalizeExtension(extension);
  const suffix = ext ? `.${ext}` : '';
  let base = (rawName || '').trim();
  if (suffix && base.toLowerCase().endsWith(suffix.toLowerCase())) {
    base = base.slice(0, -suffix.length);
  }
  base = base
    .replace(/[<>:"/\\|?*$`'\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  if (!base) {
    base = fallbackBase;
  }
  return `${base}${suffix}`;
}

/**
 * Ensures the chosen save path ends with the expected extension (case-insensitive).
 */
export function ensureFileExtension(filePath: string, extension: string): string {
  const ext = normalizeExtension(extension);
  if (!ext) return filePath;
  const suffix = `.${ext}`;
  if (filePath.toLowerCase().endsWith(suffix.toLowerCase())) {
    return filePath;
  }
  return `${filePath}${suffix}`;
}

function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__);
}

function triggerBrowserTextDownload(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

/**
 * Exports a UTF-8 text file via the native OS SaveFileDialog (`pick_local_save_path` +
 * `save_local_text_file`) when running inside Tauri, avoiding WebView2's non-functional
 * `<a download="blob:...">` behavior. Falls back to browser download only outside Tauri.
 */
export async function exportTextFileWithDialog(
  options: ExportTextFileOptions
): Promise<ExportTextFileResult> {
  const safeDefaultName = sanitizeExportFilename(options.defaultName, options.extension);
  const mimeType = options.mimeType || 'text/plain;charset=utf-8';

  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const chosenPath = await invoke<string | null>('pick_local_save_path', {
        defaultName: safeDefaultName,
        title: options.title,
        filter: options.filter,
        isDir: false,
      });

      if (!chosenPath) {
        return { status: 'cancelled' };
      }

      const targetPath = ensureFileExtension(chosenPath, options.extension);
      const savedPath = await invoke<string>('save_local_text_file', {
        path: targetPath,
        content: options.content,
      });

      return { status: 'saved', filePath: savedPath };
    } catch (err: unknown) {
      return { status: 'error', error: getErrorMessage(err) };
    }
  }

  try {
    triggerBrowserTextDownload(options.content, safeDefaultName, mimeType);
    return { status: 'saved', filePath: safeDefaultName };
  } catch (err: unknown) {
    return { status: 'error', error: getErrorMessage(err) };
  }
}
