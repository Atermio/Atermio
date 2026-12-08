//! Cross-platform native OS clipboard helpers for graphical remote sessions (SPICE / VNC).
//!
//! Uses zero-dependency in-process Win32 `CF_UNICODETEXT` APIs on Windows (immune to WebView2
//! focus/permission rejections), `pbpaste`/`pbcopy` on macOS, and `wl-paste`/`xclip`/`xsel` on Linux.

#[cfg(not(target_os = "windows"))]
use std::io::Write;
#[cfg(not(target_os = "windows"))]
use std::process::{Command, Stdio};

/// Maximum clipboard text length accepted (4 MiB UTF-8) to guard memory during remote sync.
const MAX_CLIPBOARD_TEXT_BYTES: usize = 4 * 1024 * 1024;

/// Normalizes CRLF / stray CR line endings to LF (`\n`).
pub fn normalize_line_endings_lf(input: &str) -> String {
    if !input.contains('\r') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                let _ = chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

/// Converts LF line endings to Windows CRLF (`\r\n`) without doubling existing `\r\n`.
pub fn normalize_line_endings_crlf(input: &str) -> String {
    let lf = normalize_line_endings_lf(input);
    if !lf.contains('\n') {
        return lf;
    }
    let mut out = String::with_capacity(lf.len() + lf.matches('\n').count());
    for ch in lf.chars() {
        if ch == '\n' {
            out.push_str("\r\n");
        } else {
            out.push(ch);
        }
    }
    out
}

#[cfg(target_os = "windows")]
mod win_clip {
    use super::{normalize_line_endings_crlf, normalize_line_endings_lf, MAX_CLIPBOARD_TEXT_BYTES};
    use std::ffi::c_void;
    use std::thread;
    use std::time::Duration;

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const HWND_MESSAGE: isize = -3;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
        fn GetClipboardData(format: u32) -> *mut c_void;
        fn SetClipboardData(format: u32, mem: *mut c_void) -> *mut c_void;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: *mut c_void,
            menu: *mut c_void,
            instance: *mut c_void,
            param: *mut c_void,
        ) -> *mut c_void;
        fn DestroyWindow(hwnd: *mut c_void) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
        fn GlobalFree(mem: *mut c_void) -> *mut c_void;
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
        fn GlobalSize(mem: *mut c_void) -> usize;
    }

    struct ClipboardGuard {
        temp_hwnd: *mut c_void,
    }

    impl ClipboardGuard {
        fn open(require_owner: bool) -> Result<Self, String> {
            let mut hwnd = std::ptr::null_mut();
            let mut temp_hwnd = std::ptr::null_mut();

            // Per MSDN EmptyClipboard & OpenClipboard thread-affinity rules:
            // 1. OpenClipboard(NULL) + EmptyClipboard() sets clipboard owner to NULL, causing SetClipboardData() to fail.
            // 2. OpenClipboard(hwnd) must receive an HWND created on the *exact same calling thread*.
            // Creating a lightweight same-thread HWND_MESSAGE ("STATIC") window guarantees both invariants
            // regardless of whether Tauri dispatches the command on the UI thread or a worker thread.
            if require_owner {
                let class_name: Vec<u16> = "STATIC\0".encode_utf16().collect();
                // SAFETY: Valid NUL-terminated UTF-16 built-in class name with HWND_MESSAGE parent.
                temp_hwnd = unsafe {
                    CreateWindowExW(
                        0,
                        class_name.as_ptr(),
                        std::ptr::null(),
                        0,
                        0,
                        0,
                        0,
                        0,
                        HWND_MESSAGE as *mut c_void,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    )
                };
                if temp_hwnd.is_null() {
                    return Err("Failed creating message-only clipboard owner window".to_string());
                }
                hwnd = temp_hwnd;
            }

            // Retry briefly in case another app (e.g. Clipboard History) momentarily holds the lock.
            for attempt in 0..8 {
                // SAFETY: `hwnd` is either our same-thread message-only HWND (for writes) or NULL (for reads).
                if unsafe { OpenClipboard(hwnd) } != 0 {
                    return Ok(Self { temp_hwnd });
                }
                if attempt < 7 {
                    thread::sleep(Duration::from_millis(6));
                }
            }
            if !temp_hwnd.is_null() {
                // SAFETY: We created `temp_hwnd` above and failed to open clipboard.
                unsafe {
                    let _ = DestroyWindow(temp_hwnd);
                }
            }
            Err("Windows clipboard is currently locked by another application".to_string())
        }
    }

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            // SAFETY: Always paired with a successful OpenClipboard in `ClipboardGuard::open`.
            unsafe {
                let _ = CloseClipboard();
                if !self.temp_hwnd.is_null() {
                    let _ = DestroyWindow(self.temp_hwnd);
                }
            }
        }
    }

    pub fn read_text() -> Result<Option<String>, String> {
        let _guard = ClipboardGuard::open(false)?;
        // SAFETY: Clipboard is open and owned for the duration of `_guard`.
        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } == 0 {
            return Ok(None);
        }
        let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if handle.is_null() {
            return Ok(None);
        }
        let byte_size = unsafe { GlobalSize(handle) };
        if byte_size < 2 {
            return Ok(None);
        }
        let max_u16 = (byte_size / 2).min((MAX_CLIPBOARD_TEXT_BYTES / 2) + 1);
        let ptr = unsafe { GlobalLock(handle) } as *const u16;
        if ptr.is_null() {
            return Err("Failed locking Windows clipboard memory".to_string());
        }
        // SAFETY: `ptr` is valid for at least `max_u16` u16 elements while locked.
        let slice = unsafe { std::slice::from_raw_parts(ptr, max_u16) };
        let nul_pos = slice.iter().position(|&w| w == 0).unwrap_or(slice.len());
        let decoded = String::from_utf16_lossy(&slice[..nul_pos]);
        // SAFETY: Balanced with `GlobalLock` above before `ClipboardGuard` closes clipboard.
        unsafe {
            let _ = GlobalUnlock(handle);
        }
        if decoded.is_empty() {
            return Ok(None);
        }
        Ok(Some(normalize_line_endings_lf(&decoded)))
    }

    pub fn write_text(text: &str) -> Result<(), String> {
        if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
            return Err("Clipboard text exceeds 4 MiB safety limit".to_string());
        }
        let crlf = normalize_line_endings_crlf(text);
        let mut wide: Vec<u16> = crlf.encode_utf16().collect();
        wide.push(0);
        let byte_len = wide.len().saturating_mul(2);

        let _guard = ClipboardGuard::open(true)?;
        // SAFETY: Clipboard is open with a valid owner HWND held by `_guard`.
        if unsafe { EmptyClipboard() } == 0 {
            return Err("Failed clearing Windows clipboard".to_string());
        }

        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, byte_len) };
        if hmem.is_null() {
            return Err("Failed allocating Windows clipboard memory".to_string());
        }

        let dst = unsafe { GlobalLock(hmem) } as *mut u16;
        if dst.is_null() {
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return Err("Failed locking allocated Windows clipboard memory".to_string());
        }

        // SAFETY: `dst` points to `byte_len` bytes (`wide.len()` u16 elements).
        unsafe {
            std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
            let _ = GlobalUnlock(hmem);
        }

        // SAFETY: On success, Windows takes ownership of `hmem`; on failure we free it.
        let res = unsafe { SetClipboardData(CF_UNICODETEXT, hmem) };
        if res.is_null() {
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return Err("Failed writing UTF-16 text to Windows clipboard".to_string());
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn verify_owner_open_non_destructive() -> Result<(), String> {
        let _guard = ClipboardGuard::open(true)?;
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod unix_clip {
    use super::{normalize_line_endings_lf, Command, Stdio, Write, MAX_CLIPBOARD_TEXT_BYTES};

    pub fn read_text() -> Result<Option<String>, String> {
        let out = Command::new("pbpaste")
            .output()
            .map_err(|e| format!("Failed invoking pbpaste: {}", e))?;
        if !out.status.success() {
            return Ok(None);
        }
        let slice = &out.stdout[..out.stdout.len().min(MAX_CLIPBOARD_TEXT_BYTES)];
        let s = String::from_utf8_lossy(slice).to_string();
        if s.is_empty() {
            Ok(None)
        } else {
            Ok(Some(normalize_line_endings_lf(&s)))
        }
    }

    pub fn write_text(text: &str) -> Result<(), String> {
        if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
            return Err("Clipboard text exceeds 4 MiB safety limit".to_string());
        }
        let mut child = Command::new("pbcopy")
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed invoking pbcopy: {}", e))?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(normalize_line_endings_lf(text).as_bytes());
        }
        let status = child
            .wait()
            .map_err(|e| format!("Failed waiting for pbcopy: {}", e))?;
        if status.success() {
            Ok(())
        } else {
            Err("pbcopy exited with non-zero status".to_string())
        }
    }
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
mod unix_clip {
    use super::{normalize_line_endings_lf, Command, Stdio, Write, MAX_CLIPBOARD_TEXT_BYTES};

    pub fn read_text() -> Result<Option<String>, String> {
        let candidates: &[(&str, &[&str])] = &[
            ("wl-paste", &["--no-newline", "--type", "text/plain;charset=utf-8"]),
            ("xclip", &["-o", "-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--output"]),
        ];
        for (bin, args) in candidates {
            if let Ok(out) = Command::new(bin).args(*args).output() {
                if out.status.success() {
                    let slice = &out.stdout[..out.stdout.len().min(MAX_CLIPBOARD_TEXT_BYTES)];
                    let s = String::from_utf8_lossy(slice).to_string();
                    return Ok(if s.is_empty() {
                        None
                    } else {
                        Some(normalize_line_endings_lf(&s))
                    });
                }
            }
        }
        Ok(None)
    }

    pub fn write_text(text: &str) -> Result<(), String> {
        if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
            return Err("Clipboard text exceeds 4 MiB safety limit".to_string());
        }
        let lf = normalize_line_endings_lf(text);
        let candidates: &[(&str, &[&str])] = &[
            ("wl-copy", &["--type", "text/plain;charset=utf-8"]),
            ("xclip", &["-i", "-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
        ];
        for (bin, args) in candidates {
            if let Ok(mut child) = Command::new(bin).args(*args).stdin(Stdio::piped()).spawn() {
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(lf.as_bytes());
                }
                if let Ok(status) = child.wait() {
                    if status.success() {
                        return Ok(());
                    }
                }
            }
        }
        Err("No supported Linux clipboard utility found (wl-copy/xclip/xsel)".to_string())
    }
}

#[tauri::command]
pub fn read_system_clipboard_text() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        win_clip::read_text()
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix_clip::read_text()
    }
}

#[tauri::command]
pub fn write_system_clipboard_text(text: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        win_clip::write_text(&text)
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix_clip::write_text(&text)
    }
}

#[cfg(test)]
mod tests {
    use super::{normalize_line_endings_crlf, normalize_line_endings_lf};

    #[test]
    fn line_ending_normalization_handles_mixed_and_cjk_text() {
        assert_eq!(
            normalize_line_endings_lf("你好\r\nworld\rline3\n"),
            "你好\nworld\nline3\n"
        );
        assert_eq!(
            normalize_line_endings_crlf("你好\r\nworld\n测试"),
            "你好\r\nworld\r\n测试"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn win_clipboard_owner_window_opens_without_touching_contents() {
        // Verifies same-thread HWND_MESSAGE creation + OpenClipboard + CloseClipboard + DestroyWindow
        // without calling EmptyClipboard / SetClipboardData (leaves the user's live clipboard untouched).
        let res = super::win_clip::verify_owner_open_non_destructive();
        assert!(res.is_ok(), "unexpected error: {:?}", res);
    }
}
