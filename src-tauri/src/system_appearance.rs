//! Cross-platform system appearance helpers:
//! - Enumerate installed OS font families with monospace detection (`list_system_fonts`)
//! - Native window opacity control (`set_window_opacity`, clamped safely to 70%..100%)
//! - Native terminal background image picker & base64 data-URL loader (stored in app config dir)

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

const MIN_WINDOW_OPACITY: f64 = 0.70;
const MAX_WINDOW_OPACITY: f64 = 1.00;
const MAX_BG_IMAGE_BYTES: u64 = 15 * 1024 * 1024; // 15 MB safety guard

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SystemFontInfo {
    pub family: String,
    pub is_monospace: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackgroundImageResult {
    pub path: String,
    pub data_url: String,
}

static SYSTEM_FONTS_CACHE: OnceLock<Vec<SystemFontInfo>> = OnceLock::new();

pub(crate) fn clamp_window_opacity(raw: f64) -> f64 {
    if !raw.is_finite() {
        return MAX_WINDOW_OPACITY;
    }
    raw.clamp(MIN_WINDOW_OPACITY, MAX_WINDOW_OPACITY)
}

pub(crate) fn mime_type_for_image_ext(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

/// Heuristic fallback for fonts whose OS monospace bit is occasionally unset (e.g. dual-width CJK Nerd/Sarasa fonts).
fn looks_like_monospace_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("mono")
        || lower.contains("consolas")
        || lower.contains("courier")
        || lower.contains("menlo")
        || lower.contains("monaco")
        || lower.contains("fira code")
        || lower.contains("firacode")
        || lower.contains("cascadia")
        || lower.contains("jetbrains")
        || lower.contains("hack")
        || lower.contains("iosevka")
        || lower.contains("sarasa term")
        || lower.contains("sarasa fixed")
        || lower.contains("meslo")
        || lower.contains("inconsolata")
        || lower.contains("source code")
        || lower.contains("nerd font")
        || lower.contains("maple")
        || lower.contains("victor")
        || lower.contains("ubuntu mono")
        || lower.contains("dejavu sans mono")
        || lower.contains("liberation mono")
        || lower.contains("sf mono")
}

#[cfg(target_os = "windows")]
fn enumerate_system_fonts_platform() -> Vec<SystemFontInfo> {
    use std::ffi::c_void;

    const LF_FACESIZE: usize = 32;
    const DEFAULT_CHARSET: u8 = 1;
    const FIXED_PITCH: u8 = 1;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct LogFontW {
        lf_height: i32,
        lf_width: i32,
        lf_escapement: i32,
        lf_orientation: i32,
        lf_weight: i32,
        lf_italic: u8,
        lf_underline: u8,
        lf_strike_out: u8,
        lf_char_set: u8,
        lf_out_precision: u8,
        lf_clip_precision: u8,
        lf_quality: u8,
        lf_pitch_and_family: u8,
        lf_face_name: [u16; LF_FACESIZE],
    }

    #[repr(C)]
    struct EnumLogFontExW {
        elf_log_font: LogFontW,
        elf_full_name: [u16; 64],
        elf_style: [u16; 32],
        elf_script: [u16; 32],
    }

    type FontEnumProcW = unsafe extern "system" fn(
        lpelfe: *const EnumLogFontExW,
        lpntme: *const c_void,
        font_type: u32,
        lparam: isize,
    ) -> i32;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetDC(hwnd: *mut c_void) -> *mut c_void;
        fn ReleaseDC(hwnd: *mut c_void, hdc: *mut c_void) -> i32;
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn EnumFontFamiliesExW(
            hdc: *mut c_void,
            lp_logfont: *mut LogFontW,
            lp_proc: FontEnumProcW,
            lparam: isize,
            dw_flags: u32,
        ) -> i32;
    }

    unsafe extern "system" fn enum_cb(
        lpelfe: *const EnumLogFontExW,
        _lpntme: *const c_void,
        _font_type: u32,
        lparam: isize,
    ) -> i32 {
        if lpelfe.is_null() || lparam == 0 {
            return 1;
        }
        // SAFETY: `lpelfe` is provided by Win32 GDI for the duration of the callback; `lparam`
        // points to our stack-owned `BTreeMap<String, bool>` inside `enumerate_system_fonts_platform`.
        let elf = unsafe { &*lpelfe };
        let map = unsafe { &mut *(lparam as *mut BTreeMap<String, bool>) };

        let face_slice = &elf.elf_log_font.lf_face_name;
        let nul_pos = face_slice
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(face_slice.len());
        if nul_pos == 0 {
            return 1;
        }
        let family = String::from_utf16_lossy(&face_slice[..nul_pos])
            .trim()
            .to_string();
        if family.is_empty() || family.starts_with('@') {
            return 1;
        }

        let is_mono =
            (elf.elf_log_font.lf_pitch_and_family & 0x03) == FIXED_PITCH || looks_like_monospace_name(&family);
        map.entry(family)
            .and_modify(|existing| *existing = *existing || is_mono)
            .or_insert(is_mono);
        1
    }

    let mut collected: BTreeMap<String, bool> = BTreeMap::new();
    let mut lf = LogFontW {
        lf_height: 0,
        lf_width: 0,
        lf_escapement: 0,
        lf_orientation: 0,
        lf_weight: 0,
        lf_italic: 0,
        lf_underline: 0,
        lf_strike_out: 0,
        lf_char_set: DEFAULT_CHARSET,
        lf_out_precision: 0,
        lf_clip_precision: 0,
        lf_quality: 0,
        lf_pitch_and_family: 0,
        lf_face_name: [0; LF_FACESIZE],
    };

    // SAFETY: Standard Win32 screen DC acquisition and synchronous font family enumeration.
    unsafe {
        let hdc = GetDC(std::ptr::null_mut());
        if !hdc.is_null() {
            let map_ptr = (&mut collected as *mut BTreeMap<String, bool>) as isize;
            let _ = EnumFontFamiliesExW(hdc, &mut lf, enum_cb, map_ptr, 0);
            let _ = ReleaseDC(std::ptr::null_mut(), hdc);
        }
    }

    finalize_font_list(collected)
}

#[cfg(target_os = "macos")]
fn enumerate_system_fonts_platform() -> Vec<SystemFontInfo> {
    use std::ffi::{c_char, c_void, CStr};

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CT_FONT_TRAIT_MONOSPACE: u32 = 1 << 10;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(the_array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
        fn CFStringGetLength(the_string: *const c_void) -> isize;
        fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
        fn CFStringGetCString(
            the_string: *const c_void,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreText", kind = "framework")]
    unsafe extern "C" {
        fn CTFontManagerCopyAvailableFontFamilyNames() -> *const c_void;
        fn CTFontCreateWithName(
            name: *const c_void,
            size: f64,
            matrix: *const c_void,
        ) -> *const c_void;
        fn CTFontGetSymbolicTraits(font: *const c_void) -> u32;
    }

    let mut collected: BTreeMap<String, bool> = BTreeMap::new();
    // SAFETY: CoreText/CoreFoundation APIs follow standard Create/Copy ownership rules; every
    // owned CFArrayRef and CTFontRef is released before returning.
    unsafe {
        let families = CTFontManagerCopyAvailableFontFamilyNames();
        if !families.is_null() {
            let count = CFArrayGetCount(families);
            for i in 0..count {
                let cf_name = CFArrayGetValueAtIndex(families, i);
                if cf_name.is_null() {
                    continue;
                }
                let len = CFStringGetLength(cf_name);
                let max_size = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
                if max_size <= 1 || max_size > 4096 {
                    continue;
                }
                let mut buf = vec![0u8; max_size as usize];
                if CFStringGetCString(
                    cf_name,
                    buf.as_mut_ptr() as *mut c_char,
                    max_size,
                    K_CF_STRING_ENCODING_UTF8,
                ) {
                    if let Ok(cstr) = CStr::from_bytes_until_nul(&buf) {
                        if let Ok(raw) = cstr.to_str() {
                            let family = raw.trim().to_string();
                            if family.is_empty() || family.starts_with('.') {
                                continue;
                            }
                            let mut is_mono = looks_like_monospace_name(&family);
                            if !is_mono {
                                let ct_font = CTFontCreateWithName(cf_name, 12.0, std::ptr::null());
                                if !ct_font.is_null() {
                                    let traits = CTFontGetSymbolicTraits(ct_font);
                                    is_mono = (traits & K_CT_FONT_TRAIT_MONOSPACE) != 0;
                                    CFRelease(ct_font);
                                }
                            }
                            collected
                                .entry(family)
                                .and_modify(|existing| *existing = *existing || is_mono)
                                .or_insert(is_mono);
                        }
                    }
                }
            }
            CFRelease(families);
        }
    }

    finalize_font_list(collected)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn enumerate_system_fonts_platform() -> Vec<SystemFontInfo> {
    use std::process::Command;

    let output = match Command::new("fc-list")
        .args([":", "family", "spacing"])
        .output()
    {
        Ok(out) if out.status.success() => out,
        _ => return Vec::new(),
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_fc_list_output(&stdout)
}

/// Parses `fc-list : family spacing` stdout into deduplicated, sorted font entries.
#[cfg_attr(any(target_os = "windows", target_os = "macos"), allow(dead_code))]
pub(crate) fn parse_fc_list_output(stdout: &str) -> Vec<SystemFontInfo> {
    let mut collected: BTreeMap<String, bool> = BTreeMap::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (families_part, meta_part) = match trimmed.split_once(':') {
            Some((f, m)) => (f, m),
            None => (trimmed, ""),
        };
        let spacing_mono = meta_part.contains("spacing=100") || meta_part.contains("spacing=90");
        // Take primary family name before any localized comma-separated aliases
        let primary = families_part.split(',').next().unwrap_or("").trim();
        if primary.is_empty() {
            continue;
        }
        let is_mono = spacing_mono || looks_like_monospace_name(primary);
        collected
            .entry(primary.to_string())
            .and_modify(|existing| *existing = *existing || is_mono)
            .or_insert(is_mono);
    }
    finalize_font_list(collected)
}

fn finalize_font_list(collected: BTreeMap<String, bool>) -> Vec<SystemFontInfo> {
    let mut list: Vec<SystemFontInfo> = collected
        .into_iter()
        .map(|(family, is_monospace)| SystemFontInfo {
            family,
            is_monospace,
        })
        .collect();
    list.sort_by(|a, b| {
        b.is_monospace
            .cmp(&a.is_monospace)
            .then_with(|| a.family.to_ascii_lowercase().cmp(&b.family.to_ascii_lowercase()))
    });
    list
}

#[tauri::command]
pub async fn list_system_fonts() -> Result<Vec<SystemFontInfo>, String> {
    if let Some(cached) = SYSTEM_FONTS_CACHE.get() {
        return Ok(cached.clone());
    }
    let fonts = tokio::task::spawn_blocking(enumerate_system_fonts_platform)
        .await
        .map_err(|e| format!("Failed to enumerate system fonts: {}", e))?;
    let _ = SYSTEM_FONTS_CACHE.set(fonts.clone());
    Ok(fonts)
}

/// Applies whole-window opacity safely (`0.70..=1.00`).
/// Returns `Ok(true)` when applied natively (Windows/macOS), or `Ok(false)` on unsupported targets.
#[tauri::command]
pub fn set_window_opacity(app: AppHandle, opacity: f64) -> Result<bool, String> {
    let clamped = clamp_window_opacity(opacity);

    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;

        const GWL_EXSTYLE: i32 = -20;
        const WS_EX_LAYERED: isize = 0x0008_0000;
        const LWA_ALPHA: u32 = 0x0000_0002;
        const SWP_NOSIZE: u32 = 0x0001;
        const SWP_NOMOVE: u32 = 0x0002;
        const SWP_NOZORDER: u32 = 0x0004;
        const SWP_FRAMECHANGED: u32 = 0x0020;

        #[link(name = "user32")]
        unsafe extern "system" {
            #[cfg(target_pointer_width = "64")]
            fn GetWindowLongPtrW(hwnd: *mut c_void, nindex: i32) -> isize;
            #[cfg(target_pointer_width = "64")]
            fn SetWindowLongPtrW(hwnd: *mut c_void, nindex: i32, dw_new_long: isize) -> isize;
            #[cfg(target_pointer_width = "32")]
            fn GetWindowLongW(hwnd: *mut c_void, nindex: i32) -> i32;
            #[cfg(target_pointer_width = "32")]
            fn SetWindowLongW(hwnd: *mut c_void, nindex: i32, dw_new_long: i32) -> i32;
            fn SetLayeredWindowAttributes(
                hwnd: *mut c_void,
                cr_key: u32,
                b_alpha: u8,
                dw_flags: u32,
            ) -> i32;
            fn SetWindowPos(
                hwnd: *mut c_void,
                hwnd_insert_after: *mut c_void,
                x: i32,
                y: i32,
                cx: i32,
                cy: i32,
                uflags: u32,
            ) -> i32;
        }

        let Some(window) = app.get_webview_window("main") else {
            return Ok(false);
        };
        let hwnd = window
            .hwnd()
            .map_err(|e| format!("Failed to acquire window HWND: {}", e))?;
        let hwnd_ptr = hwnd.0 as *mut c_void;
        let alpha = (clamped * 255.0).round().clamp(178.0, 255.0) as u8;

        // SAFETY: `hwnd_ptr` is the live Tauri main window HWND on this process.
        unsafe {
            #[cfg(target_pointer_width = "64")]
            let ex_style = GetWindowLongPtrW(hwnd_ptr, GWL_EXSTYLE);
            #[cfg(target_pointer_width = "32")]
            let ex_style = GetWindowLongW(hwnd_ptr, GWL_EXSTYLE) as isize;

            if alpha >= 255 {
                if (ex_style & WS_EX_LAYERED) != 0 {
                    let next_style = ex_style & !WS_EX_LAYERED;
                    #[cfg(target_pointer_width = "64")]
                    let _ = SetWindowLongPtrW(hwnd_ptr, GWL_EXSTYLE, next_style);
                    #[cfg(target_pointer_width = "32")]
                    let _ = SetWindowLongW(hwnd_ptr, GWL_EXSTYLE, next_style as i32);
                    let _ = SetWindowPos(
                        hwnd_ptr,
                        std::ptr::null_mut(),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED,
                    );
                }
            } else {
                if (ex_style & WS_EX_LAYERED) == 0 {
                    let next_style = ex_style | WS_EX_LAYERED;
                    #[cfg(target_pointer_width = "64")]
                    let _ = SetWindowLongPtrW(hwnd_ptr, GWL_EXSTYLE, next_style);
                    #[cfg(target_pointer_width = "32")]
                    let _ = SetWindowLongW(hwnd_ptr, GWL_EXSTYLE, next_style as i32);
                }
                let _ = SetLayeredWindowAttributes(hwnd_ptr, 0, alpha, LWA_ALPHA);
            }
        }
        return Ok(true);
    }

    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, c_void};

        #[link(name = "objc")]
        unsafe extern "C" {
            fn sel_registerName(name: *const c_char) -> *const c_void;
            fn objc_msgSend();
        }

        let Some(window) = app.get_webview_window("main") else {
            return Ok(false);
        };
        let ns_win = window
            .ns_window()
            .map_err(|e| format!("Failed to acquire NSWindow: {}", e))?;
        if ns_win.is_null() {
            return Ok(false);
        }

        // SAFETY: Invoking `-[NSWindow setAlphaValue:]` on the live main NSWindow with typed ABI.
        unsafe {
            let sel = sel_registerName(c"setAlphaValue:".as_ptr());
            let send_f64: unsafe extern "C" fn(*mut c_void, *const c_void, f64) =
                std::mem::transmute(objc_msgSend as *const ());
            send_f64(ns_win, sel, clamped);
        }
        return Ok(true);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, clamped);
        Ok(false)
    }
}

fn read_image_as_data_url(path: &Path) -> Result<String, String> {
    let mime = mime_type_for_image_ext(path)
        .ok_or_else(|| "Unsupported image format. Please choose PNG, JPG, WEBP, GIF, BMP, or AVIF.".to_string())?;
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("Failed to inspect background image: {}", e))?;
    if meta.len() > MAX_BG_IMAGE_BYTES {
        return Err("Background image exceeds the 15 MB size limit.".to_string());
    }
    let bytes = std::fs::read(path)
        .map_err(|e| format!("Failed to read background image: {}", e))?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:{};base64,{}", mime, encoded))
}

#[tauri::command]
pub async fn pick_terminal_background_image(
    app: AppHandle,
) -> Result<Option<BackgroundImageResult>, String> {
    let owner = crate::native_dialog::owner_hwnd_from_app(&app);
    let filter = Some(
        "Image Files (*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp;*.avif)|*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp;*.avif|All Files (*.*)|*.*"
            .to_string(),
    );
    let Some(picked_raw) = crate::native_dialog::pick_open_file(
        owner,
        "Select Terminal Background Image",
        filter,
    )
    .await?
    else {
        return Ok(None);
    };

    let src_path = PathBuf::from(&picked_raw);
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "png".to_string());
    if mime_type_for_image_ext(&src_path).is_none() {
        return Err("Unsupported image format. Please choose PNG, JPG, WEBP, GIF, BMP, or AVIF.".to_string());
    }

    // Copy into app config directory so deleting/moving the original download never breaks the background
    let dest_path = match app.path().app_config_dir() {
        Ok(cfg_dir) => {
            let bg_dir = cfg_dir.join("backgrounds");
            if std::fs::create_dir_all(&bg_dir).is_ok() {
                let target = bg_dir.join(format!("terminal_bg.{}", ext));
                if std::fs::copy(&src_path, &target).is_ok() {
                    target
                } else {
                    src_path.clone()
                }
            } else {
                src_path.clone()
            }
        }
        Err(_) => src_path.clone(),
    };

    let data_url = tokio::task::spawn_blocking({
        let p = dest_path.clone();
        move || read_image_as_data_url(&p)
    })
    .await
    .map_err(|e| format!("Failed to encode background image: {}", e))??;

    Ok(Some(BackgroundImageResult {
        path: dest_path.to_string_lossy().to_string(),
        data_url,
    }))
}

#[tauri::command]
pub async fn load_terminal_background_image(path: String) -> Result<Option<String>, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let pb = PathBuf::from(trimmed);
    if !pb.is_file() {
        return Ok(None);
    }
    let data_url = tokio::task::spawn_blocking(move || read_image_as_data_url(&pb))
        .await
        .map_err(|e| format!("Failed to load background image: {}", e))??;
    Ok(Some(data_url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_clamp_window_opacity_enforces_safe_bounds() {
        assert!((clamp_window_opacity(0.2) - 0.70).abs() < 1e-9);
        assert!((clamp_window_opacity(0.85) - 0.85).abs() < 1e-9);
        assert!((clamp_window_opacity(1.5) - 1.0).abs() < 1e-9);
        assert!((clamp_window_opacity(f64::NAN) - 1.0).abs() < 1e-9);
    }

    #[test]
    fn test_mime_type_for_image_ext_only_allows_safe_raster_formats() {
        assert_eq!(mime_type_for_image_ext(Path::new("wall.PNG")), Some("image/png"));
        assert_eq!(mime_type_for_image_ext(Path::new("bg.jpeg")), Some("image/jpeg"));
        assert_eq!(mime_type_for_image_ext(Path::new("bg.webp")), Some("image/webp"));
        assert_eq!(mime_type_for_image_ext(Path::new("vector.svg")), None);
        assert_eq!(mime_type_for_image_ext(Path::new("script.sh")), None);
    }

    #[test]
    fn test_parse_fc_list_output_classifies_monospace_and_deduplicates() {
        let sample = "\
JetBrains Mono,JetBrains Mono Medium:spacing=100
Noto Sans CJK SC,思源黑体:
Cascadia Code:
DejaVu Sans Mono:spacing=100
JetBrains Mono:spacing=100
Arial:
";
        let list = parse_fc_list_output(sample);
        assert_eq!(list.len(), 5);
        // Monospace fonts sorted first alphabetically
        assert_eq!(list[0], SystemFontInfo { family: "Cascadia Code".into(), is_monospace: true });
        assert_eq!(list[1], SystemFontInfo { family: "DejaVu Sans Mono".into(), is_monospace: true });
        assert_eq!(list[2], SystemFontInfo { family: "JetBrains Mono".into(), is_monospace: true });
        assert_eq!(list[3], SystemFontInfo { family: "Arial".into(), is_monospace: false });
        assert_eq!(list[4], SystemFontInfo { family: "Noto Sans CJK SC".into(), is_monospace: false });
    }

    #[test]
    fn test_platform_font_enumeration_returns_non_empty_clean_names() {
        let fonts = enumerate_system_fonts_platform();
        assert!(!fonts.is_empty(), "Expected at least one installed OS font");
        assert!(fonts.iter().all(|f| !f.family.is_empty() && !f.family.starts_with('@')));
    }
}
