import { invoke } from '@tauri-apps/api/core';

function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

/**
 * Reads plain UTF-8 text from the host OS clipboard (with `\n` line endings).
 * Prefers the native Rust clipboard command in Tauri (bypassing WebView2 focus/permission
 * drops) and falls back cleanly to `navigator.clipboard.readText()`.
 */
export async function readHostClipboardText(): Promise<string | null> {
  if (isTauriRuntime()) {
    try {
      const nativeText = await invoke<string | null>('read_system_clipboard_text');
      if (typeof nativeText === 'string') {
        return nativeText;
      }
      return null;
    } catch {
      // Fall through to Web Clipboard API if native clipboard is temporarily busy
    }
  }

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      const text = await navigator.clipboard.readText();
      return text ? text.replace(/\r\n?/g, '\n') : null;
    }
  } catch {
    // Ignore permission or focus errors when clipboard cannot be read
  }
  return null;
}

/**
 * Writes plain UTF-8 text to the host OS clipboard.
 * Prefers the native Rust clipboard command in Tauri so background/unfocused remote
 * copies (SPICE / VNC) always land in the Windows/macOS/Linux clipboard reliably.
 */
export async function writeHostClipboardText(text: string): Promise<boolean> {
  if (isTauriRuntime()) {
    try {
      await invoke('write_system_clipboard_text', { text });
      return true;
    } catch {
      // Fall through to Web Clipboard API
    }
  }

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Ignore permission or focus errors
  }
  return false;
}
