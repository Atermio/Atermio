//! Cross-platform native OS file and folder dialogs.
//!
//! On Windows, uses in-process Win32 COM `IFileOpenDialog` / `IFileSaveDialog` owned by the
//! Tauri main window `HWND` and attaches an `IFileDialogEvents` callback that applies the
//! project's embedded `icon.ico` (`WM_SETICON` `ICON_SMALL` / `ICON_BIG`) to the dialog window.
//! This avoids slow PowerShell/WinForms subprocesses, removes generic PowerShell/WinForms icons,
//! and upgrades folder pickers to the modern Explorer folder selector (`FOS_PICKFOLDERS`).

use std::path::Path;
use tauri::AppHandle;
#[cfg(target_os = "windows")]
use tauri::Manager;

/// Extracts the native owner window handle from the Tauri `main` window (Windows `HWND`, else 0).
pub fn owner_hwnd_from_app(app: &AppHandle) -> isize {
    #[cfg(target_os = "windows")]
    {
        app.get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        0
    }
}

/// Parses WinForms-style filter strings (`"Label (*.ext)|*.ext|All Files (*.*)|*.*"`)
/// into `(label, pattern)` pairs, defaulting to `("All Files (*.*)", "*.*")` when empty.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) fn parse_filter_specs(filter: Option<&str>) -> Vec<(String, String)> {
    let mut specs = Vec::new();
    if let Some(raw) = filter {
        let parts: Vec<&str> = raw.split('|').collect();
        let mut i = 0;
        while i + 1 < parts.len() {
            let label = parts[i].trim();
            let pattern = parts[i + 1].trim();
            if !label.is_empty() && !pattern.is_empty() {
                specs.push((label.to_string(), pattern.to_string()));
            }
            i += 2;
        }
    }
    if specs.is_empty() {
        specs.push(("All Files (*.*)".to_string(), "*.*".to_string()));
    }
    specs
}

/// Infers a clean default extension (without leading dot) from the first filter pattern or
/// default file name, e.g. `"*.vv"` -> `Some("vv")`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn infer_default_extension(
    default_name: Option<&str>,
    specs: &[(String, String)],
) -> Option<String> {
    if let Some((_, first_pattern)) = specs.first() {
        let first_glob = first_pattern.split(';').next().unwrap_or("").trim();
        if let Some(ext) = first_glob.strip_prefix("*.") {
            let clean = ext.trim();
            if !clean.is_empty() && !clean.contains('*') && !clean.contains('?') {
                return Some(clean.to_string());
            }
        }
    }
    if let Some(name) = default_name {
        if let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) {
            let clean = ext.trim();
            if !clean.is_empty() && !clean.contains('*') && !clean.contains('?') {
                return Some(clean.to_string());
            }
        }
    }
    None
}

/// Opens a native single-file open dialog asynchronously without blocking the UI thread.
pub async fn pick_open_file(
    owner_hwnd: isize,
    title: impl Into<String>,
    filter: Option<String>,
) -> Result<Option<String>, String> {
    let title = title.into();
    let paths = pick_open_files_impl(owner_hwnd, title, filter, false).await?;
    Ok(paths.into_iter().next())
}

/// Opens a native single- or multi-file open dialog asynchronously.
pub async fn pick_open_files(
    owner_hwnd: isize,
    title: impl Into<String>,
    filter: Option<String>,
    allow_multi: bool,
) -> Result<Vec<String>, String> {
    pick_open_files_impl(owner_hwnd, title.into(), filter, allow_multi).await
}

/// Opens a native folder selection dialog asynchronously.
pub async fn pick_folder(
    owner_hwnd: isize,
    title: impl Into<String>,
) -> Result<Option<String>, String> {
    let title = title.into();
    tokio::task::spawn_blocking(move || pick_folder_blocking(owner_hwnd, &title))
        .await
        .map_err(|e| format!("Folder dialog task failed: {}", e))?
}

/// Opens a native save-file dialog asynchronously.
pub async fn pick_save_file(
    owner_hwnd: isize,
    title: impl Into<String>,
    default_name: Option<String>,
    filter: Option<String>,
) -> Result<Option<String>, String> {
    let title = title.into();
    tokio::task::spawn_blocking(move || {
        pick_save_file_blocking(
            owner_hwnd,
            &title,
            default_name.as_deref(),
            filter.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Save file dialog task failed: {}", e))?
}

async fn pick_open_files_impl(
    owner_hwnd: isize,
    title: String,
    filter: Option<String>,
    allow_multi: bool,
) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        pick_open_files_blocking(owner_hwnd, &title, filter.as_deref(), allow_multi)
    })
    .await
    .map_err(|e| format!("Open file dialog task failed: {}", e))?
}

/// Blocking folder picker for callers already running inside `spawn_blocking`.
pub fn pick_folder_blocking(owner_hwnd: isize, title: &str) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        win_impl::show_folder_dialog(owner_hwnd, title)
    }

    #[cfg(target_os = "macos")]
    {
        let _ = owner_hwnd;
        let script = format!(
            r#"POSIX path of (choose folder with prompt "{}")"#,
            title.replace('"', "'")
        );
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| format!("Failed to open macOS folder dialog: {}", e))?;
        if !output.status.success() {
            return Ok(None);
        }
        let res = String::from_utf8_lossy(&output.stdout)
            .trim()
            .trim_end_matches('/')
            .to_string();
        if !res.is_empty() && Path::new(&res).is_dir() {
            Ok(Some(res))
        } else {
            Ok(None)
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = owner_hwnd;
        if let Ok(out) = std::process::Command::new("zenity")
            .args(["--file-selection", "--directory", "--title", title])
            .output()
        {
            if out.status.success() {
                let res = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !res.is_empty() && Path::new(&res).is_dir() {
                    return Ok(Some(res));
                }
            }
        }
        if let Ok(out) = std::process::Command::new("kdialog")
            .args(["--getexistingdirectory", ".", "--title", title])
            .output()
        {
            if out.status.success() {
                let res = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !res.is_empty() && Path::new(&res).is_dir() {
                    return Ok(Some(res));
                }
            }
        }
        Ok(None)
    }
}

/// Blocking save-file picker for callers already running inside `spawn_blocking`.
pub fn pick_save_file_blocking(
    owner_hwnd: isize,
    title: &str,
    default_name: Option<&str>,
    filter: Option<&str>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        win_impl::show_save_dialog(owner_hwnd, title, default_name, filter)
    }

    #[cfg(target_os = "macos")]
    {
        let _ = (owner_hwnd, filter);
        let default_file = default_name.unwrap_or("downloaded_file").replace('"', "'");
        let script = format!(
            r#"POSIX path of (choose file name with prompt "{}" default name "{}")"#,
            title.replace('"', "'"),
            default_file
        );
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| format!("Failed to open macOS save dialog: {}", e))?;
        if !output.status.success() {
            return Ok(None);
        }
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() {
            Ok(Some(res))
        } else {
            Ok(None)
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = (owner_hwnd, filter);
        let mut args = vec![
            "--file-selection",
            "--save",
            "--confirm-overwrite",
            "--title",
            title,
        ];
        if let Some(def_name) = default_name {
            args.push("--filename");
            args.push(def_name);
        }
        if let Ok(out) = std::process::Command::new("zenity").args(&args).output() {
            if out.status.success() {
                let res = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !res.is_empty() {
                    return Ok(Some(res));
                }
            }
        }
        Ok(None)
    }
}

/// Blocking open-file(s) picker for callers already running inside `spawn_blocking`.
pub fn pick_open_files_blocking(
    owner_hwnd: isize,
    title: &str,
    filter: Option<&str>,
    allow_multi: bool,
) -> Result<Vec<String>, String> {
    #[cfg(target_os = "windows")]
    {
        win_impl::show_open_dialog(owner_hwnd, title, filter, allow_multi)
    }

    #[cfg(target_os = "macos")]
    {
        let _ = (owner_hwnd, filter);
        let safe_title = title.replace('"', "'");
        let script = if allow_multi {
            format!(
                r#"set chosen to choose file with prompt "{}" with multiple selections allowed
set out to ""
repeat with f in chosen
  set out to out & (POSIX path of f) & linefeed
end repeat
return out"#,
                safe_title
            )
        } else {
            format!(r#"POSIX path of (choose file with prompt "{}")"#, safe_title)
        };
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| format!("Failed to open macOS file dialog: {}", e))?;
        if !output.status.success() {
            return Ok(Vec::new());
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(stdout
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && Path::new(l).exists())
            .map(ToString::to_string)
            .collect())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = owner_hwnd;
        let mut args = vec!["--file-selection".to_string(), format!("--title={}", title)];
        if allow_multi {
            args.push("--multiple".to_string());
            args.push("--separator=\n".to_string());
        }
        if let Some(raw_filter) = filter {
            for (label, pattern) in parse_filter_specs(Some(raw_filter)) {
                let globs = pattern.replace(';', " ");
                args.push(format!("--file-filter={} | {}", label, globs));
            }
        }
        if let Ok(out) = std::process::Command::new("zenity").args(&args).output() {
            if out.status.success() {
                let stdout = String::from_utf8_lossy(&out.stdout);
                return Ok(stdout
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty() && Path::new(l).exists())
                    .map(ToString::to_string)
                    .collect());
            }
        }
        Ok(Vec::new())
    }
}

#[cfg(target_os = "windows")]
mod win_impl {
    use super::{infer_default_extension, parse_filter_specs};
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    const APP_ICON_ICO: &[u8] = include_bytes!("../icons/icon.ico");

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
    const CLSCTX_INPROC_SERVER: u32 = 0x1;

    const S_OK: i32 = 0;
    const S_FALSE: i32 = 1;
    const E_NOTIMPL: i32 = 0x8000_4001u32 as i32;
    const E_NOINTERFACE: i32 = 0x8000_4002u32 as i32;
    const RPC_E_CHANGED_MODE: i32 = 0x8001_0106u32 as i32;
    const HRESULT_ERROR_CANCELLED: i32 = 0x8007_04C7u32 as i32;

    const FOS_OVERWRITEPROMPT: u32 = 0x0000_0002;
    const FOS_NOCHANGEDIR: u32 = 0x0000_0008;
    const FOS_PICKFOLDERS: u32 = 0x0000_0020;
    const FOS_FORCEFILESYSTEM: u32 = 0x0000_0040;
    const FOS_ALLOWMULTISELECT: u32 = 0x0000_0200;
    const FOS_PATHMUSTEXIST: u32 = 0x0000_0800;
    const FOS_FILEMUSTEXIST: u32 = 0x0000_1000;

    const SIGDN_FILESYSPATH: i32 = -2147123200i32; // 0x80058000

    const WM_GETICON: u32 = 0x007F;
    const WM_SETICON: u32 = 0x0080;
    const ICON_SMALL: usize = 0;
    const ICON_BIG: usize = 1;
    const GCLP_HICON: i32 = -14;
    const GCLP_HICONSM: i32 = -34;

    #[repr(C)]
    #[derive(Clone, Copy, PartialEq, Eq)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    const IID_IUNKNOWN: Guid = Guid {
        data1: 0x0000_0000,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };
    const CLSID_FILE_OPEN_DIALOG: Guid = Guid {
        data1: 0xdc1c_5a9c,
        data2: 0xe88a,
        data3: 0x4dde,
        data4: [0xa5, 0xa1, 0x60, 0xf8, 0x2a, 0x20, 0xae, 0xf7],
    };
    const CLSID_FILE_SAVE_DIALOG: Guid = Guid {
        data1: 0xc0b4_e2f3,
        data2: 0xba21,
        data3: 0x4773,
        data4: [0x8d, 0xba, 0x33, 0x5e, 0xc9, 0x46, 0xeb, 0x8b],
    };
    const IID_IFILE_OPEN_DIALOG: Guid = Guid {
        data1: 0xd57c_7288,
        data2: 0xd4ad,
        data3: 0x4768,
        data4: [0xbe, 0x02, 0x9d, 0x96, 0x95, 0x32, 0xd9, 0x60],
    };
    const IID_IFILE_SAVE_DIALOG: Guid = Guid {
        data1: 0x84bc_cd23,
        data2: 0x5fde,
        data3: 0x4cdb,
        data4: [0xae, 0xa4, 0xaf, 0x64, 0xb8, 0x3d, 0x78, 0xab],
    };
    const IID_IFILE_DIALOG_EVENTS: Guid = Guid {
        data1: 0x9735_10db,
        data2: 0x7d7f,
        data3: 0x452b,
        data4: [0x89, 0x75, 0x74, 0xa8, 0x58, 0x28, 0xd3, 0x54],
    };
    const IID_IOLE_WINDOW: Guid = Guid {
        data1: 0x0000_0114,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };

    #[repr(C)]
    struct ComdlgFilterSpec {
        psz_name: *const u16,
        psz_spec: *const u16,
    }

    #[repr(C)]
    struct IUnknownVtbl {
        query_interface:
            unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    #[repr(C)]
    struct IModalWindowVtbl {
        base: IUnknownVtbl,
        show: unsafe extern "system" fn(*mut c_void, isize) -> i32,
    }

    #[repr(C)]
    struct IFileDialogVtbl {
        base: IModalWindowVtbl,
        set_file_types:
            unsafe extern "system" fn(*mut c_void, u32, *const ComdlgFilterSpec) -> i32,
        set_file_type_index: unsafe extern "system" fn(*mut c_void, u32) -> i32,
        get_file_type_index: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        advise: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut u32) -> i32,
        unadvise: unsafe extern "system" fn(*mut c_void, u32) -> i32,
        set_options: unsafe extern "system" fn(*mut c_void, u32) -> i32,
        get_options: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        set_default_folder: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        set_folder: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        get_folder: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        get_current_selection: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        set_file_name: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        get_file_name: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> i32,
        set_title: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        set_ok_button_label: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        set_file_name_label: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        get_result: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        add_place: unsafe extern "system" fn(*mut c_void, *mut c_void, i32) -> i32,
        set_default_extension: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        close: unsafe extern "system" fn(*mut c_void, i32) -> i32,
        set_client_guid: unsafe extern "system" fn(*mut c_void, *const Guid) -> i32,
        clear_client_data: unsafe extern "system" fn(*mut c_void) -> i32,
        set_filter: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
    }

    #[repr(C)]
    struct IFileOpenDialogVtbl {
        base: IFileDialogVtbl,
        get_results: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        get_selected_items: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct IShellItemVtbl {
        base: IUnknownVtbl,
        bind_to_handler: unsafe extern "system" fn(
            *mut c_void,
            *mut c_void,
            *const Guid,
            *const Guid,
            *mut *mut c_void,
        ) -> i32,
        get_parent: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        get_display_name: unsafe extern "system" fn(*mut c_void, i32, *mut *mut u16) -> i32,
        get_attributes: unsafe extern "system" fn(*mut c_void, u32, *mut u32) -> i32,
        compare: unsafe extern "system" fn(*mut c_void, *mut c_void, u32, *mut i32) -> i32,
    }

    #[repr(C)]
    struct IShellItemArrayVtbl {
        base: IUnknownVtbl,
        bind_to_handler: unsafe extern "system" fn(
            *mut c_void,
            *mut c_void,
            *const Guid,
            *const Guid,
            *mut *mut c_void,
        ) -> i32,
        get_property_store:
            unsafe extern "system" fn(*mut c_void, u32, *const Guid, *mut *mut c_void) -> i32,
        get_property_description_list:
            unsafe extern "system" fn(*mut c_void, *const c_void, *const Guid, *mut *mut c_void) -> i32,
        get_attributes: unsafe extern "system" fn(*mut c_void, i32, u32, *mut u32) -> i32,
        get_count: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        get_item_at: unsafe extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> i32,
        enum_items: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct IOleWindowVtbl {
        base: IUnknownVtbl,
        get_window: unsafe extern "system" fn(*mut c_void, *mut isize) -> i32,
        context_sensitive_help: unsafe extern "system" fn(*mut c_void, i32) -> i32,
    }

    #[repr(C)]
    struct IFileDialogEventsVtbl {
        base: IUnknownVtbl,
        on_file_ok: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        on_folder_changing: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void) -> i32,
        on_folder_change: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        on_selection_change: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        on_share_violation:
            unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void, *mut i32) -> i32,
        on_type_change: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        on_overwrite:
            unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void, *mut i32) -> i32,
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
        fn CoCreateInstance(
            rclsid: *const Guid,
            p_unk_outer: *mut c_void,
            dw_cls_context: u32,
            riid: *const Guid,
            ppv: *mut *mut c_void,
        ) -> i32;
        fn CoTaskMemFree(pv: *mut c_void);
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn SendMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        #[cfg(target_pointer_width = "64")]
        fn GetClassLongPtrW(hwnd: isize, index: i32) -> isize;
        #[cfg(target_pointer_width = "32")]
        fn GetClassLongW(hwnd: isize, index: i32) -> u32;
        fn CreateIconFromResourceEx(
            presbits: *const u8,
            dw_res_size: u32,
            f_icon: i32,
            dw_ver: u32,
            cx_desired: i32,
            cy_desired: i32,
            flags: u32,
        ) -> isize;
        fn DestroyIcon(hicon: isize) -> i32;
    }

    struct ComInitGuard {
        should_uninit: bool,
    }

    impl ComInitGuard {
        fn init_sta() -> Result<Self, String> {
            let hr = unsafe {
                CoInitializeEx(
                    ptr::null_mut(),
                    COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
                )
            };
            if hr == S_OK || hr == S_FALSE {
                Ok(Self {
                    should_uninit: true,
                })
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self {
                    should_uninit: false,
                })
            } else {
                Err(format!("CoInitializeEx failed with HRESULT 0x{:08X}", hr as u32))
            }
        }
    }

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct ComPtr(*mut c_void);

    impl ComPtr {
        fn as_ptr(&self) -> *mut c_void {
            self.0
        }
    }

    impl Drop for ComPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let vtbl = *(self.0 as *const *const IUnknownVtbl);
                    ((*vtbl).release)(self.0);
                }
                self.0 = ptr::null_mut();
            }
        }
    }

    struct OwnedIcon {
        hicon: isize,
        owned: bool,
    }

    impl Drop for OwnedIcon {
        fn drop(&mut self) {
            if self.owned && self.hicon != 0 {
                unsafe {
                    DestroyIcon(self.hicon);
                }
                self.hicon = 0;
            }
        }
    }

    /// Selects the best-matching `.ico` image directory entry for the requested pixel size.
    pub(super) fn pick_ico_entry(ico: &[u8], target_px: u16) -> Option<&[u8]> {
        if ico.len() < 6 {
            return None;
        }
        let reserved = u16::from_le_bytes([ico[0], ico[1]]);
        let kind = u16::from_le_bytes([ico[2], ico[3]]);
        let count = u16::from_le_bytes([ico[4], ico[5]]) as usize;
        if reserved != 0 || kind != 1 || count == 0 || ico.len() < 6 + count * 16 {
            return None;
        }

        let mut best: Option<(i32, usize, usize)> = None;
        for i in 0..count {
            let base = 6 + i * 16;
            let raw_w = ico[base] as u16;
            let width = if raw_w == 0 { 256 } else { raw_w };
            let size = u32::from_le_bytes([
                ico[base + 8],
                ico[base + 9],
                ico[base + 10],
                ico[base + 11],
            ]) as usize;
            let offset = u32::from_le_bytes([
                ico[base + 12],
                ico[base + 13],
                ico[base + 14],
                ico[base + 15],
            ]) as usize;
            if size == 0 || offset.checked_add(size).is_none_or(|end| end > ico.len()) {
                continue;
            }
            // Prefer exact match, then smallest entry >= target_px, then largest smaller entry
            let score = if width == target_px {
                0
            } else if width > target_px {
                (width - target_px) as i32
            } else {
                1000 + (target_px - width) as i32
            };
            if best.is_none_or(|(best_score, _, _)| score < best_score) {
                best = Some((score, offset, size));
            }
        }
        best.map(|(_, offset, size)| &ico[offset..offset + size])
    }

    fn create_hicon_from_embedded_ico(target_px: u16) -> Option<OwnedIcon> {
        let entry = pick_ico_entry(APP_ICON_ICO, target_px)?;
        let hicon = unsafe {
            CreateIconFromResourceEx(
                entry.as_ptr(),
                entry.len() as u32,
                1,
                0x0003_0000,
                target_px as i32,
                target_px as i32,
                0,
            )
        };
        if hicon != 0 {
            Some(OwnedIcon { hicon, owned: true })
        } else {
            None
        }
    }

    #[inline]
    unsafe fn get_class_long_ptr_w(hwnd: isize, index: i32) -> isize {
        #[cfg(target_pointer_width = "64")]
        unsafe {
            GetClassLongPtrW(hwnd, index)
        }
        #[cfg(target_pointer_width = "32")]
        unsafe {
            GetClassLongW(hwnd, index) as usize as isize
        }
    }

    fn resolve_app_icons(owner_hwnd: isize) -> (Option<OwnedIcon>, Option<OwnedIcon>) {
        let mut small = None;
        let mut big = None;

        if owner_hwnd != 0 {
            unsafe {
                let mut h_sm = SendMessageW(owner_hwnd, WM_GETICON, ICON_SMALL, 0);
                if h_sm == 0 {
                    h_sm = get_class_long_ptr_w(owner_hwnd, GCLP_HICONSM);
                }
                if h_sm != 0 {
                    small = Some(OwnedIcon {
                        hicon: h_sm,
                        owned: false,
                    });
                }

                let mut h_big = SendMessageW(owner_hwnd, WM_GETICON, ICON_BIG, 0);
                if h_big == 0 {
                    h_big = get_class_long_ptr_w(owner_hwnd, GCLP_HICON);
                }
                if h_big != 0 {
                    big = Some(OwnedIcon {
                        hicon: h_big,
                        owned: false,
                    });
                }
            }
        }

        if small.is_none() {
            small = create_hicon_from_embedded_ico(16);
        }
        if big.is_none() {
            big = create_hicon_from_embedded_ico(32);
        }
        (small, big)
    }

    /// Lightweight COM `IFileDialogEvents` sink that sets Atermio's `HICON` on the
    /// dialog's titlebar (`WM_SETICON`) as soon as `OnFolderChange` fires.
    #[repr(C)]
    struct DialogIconEvents {
        vtbl: *const IFileDialogEventsVtbl,
        ref_count: AtomicU32,
        applied: AtomicBool,
        small_icon: isize,
        big_icon: isize,
    }

    static DIALOG_ICON_EVENTS_VTBL: IFileDialogEventsVtbl = IFileDialogEventsVtbl {
        base: IUnknownVtbl {
            query_interface: events_query_interface,
            add_ref: events_add_ref,
            release: events_release,
        },
        on_file_ok: events_not_impl_1,
        on_folder_changing: events_not_impl_2,
        on_folder_change: events_on_folder_change,
        on_selection_change: events_not_impl_1,
        on_share_violation: events_not_impl_3,
        on_type_change: events_not_impl_1,
        on_overwrite: events_not_impl_3,
    };

    unsafe extern "system" fn events_query_interface(
        this: *mut c_void,
        riid: *const Guid,
        ppv: *mut *mut c_void,
    ) -> i32 {
        if ppv.is_null() || riid.is_null() {
            return E_NOINTERFACE;
        }
        let iid = unsafe { *riid };
        if iid == IID_IUNKNOWN || iid == IID_IFILE_DIALOG_EVENTS {
            unsafe {
                *ppv = this;
                events_add_ref(this);
            }
            S_OK
        } else {
            unsafe {
                *ppv = ptr::null_mut();
            }
            E_NOINTERFACE
        }
    }

    unsafe extern "system" fn events_add_ref(this: *mut c_void) -> u32 {
        let obj = unsafe { &*(this as *const DialogIconEvents) };
        obj.ref_count.fetch_add(1, Ordering::Relaxed) + 1
    }

    unsafe extern "system" fn events_release(this: *mut c_void) -> u32 {
        let obj = unsafe { &*(this as *const DialogIconEvents) };
        let prev = obj.ref_count.fetch_sub(1, Ordering::Release);
        if prev == 1 {
            std::sync::atomic::fence(Ordering::Acquire);
            unsafe {
                drop(Box::from_raw(this as *mut DialogIconEvents));
            }
            0
        } else {
            prev - 1
        }
    }

    unsafe extern "system" fn events_not_impl_1(_this: *mut c_void, _pfd: *mut c_void) -> i32 {
        E_NOTIMPL
    }

    unsafe extern "system" fn events_not_impl_2(
        _this: *mut c_void,
        _pfd: *mut c_void,
        _psi: *mut c_void,
    ) -> i32 {
        E_NOTIMPL
    }

    unsafe extern "system" fn events_not_impl_3(
        _this: *mut c_void,
        _pfd: *mut c_void,
        _psi: *mut c_void,
        _resp: *mut i32,
    ) -> i32 {
        E_NOTIMPL
    }

    unsafe extern "system" fn events_on_folder_change(
        this: *mut c_void,
        pfd: *mut c_void,
    ) -> i32 {
        let obj = unsafe { &*(this as *const DialogIconEvents) };
        if obj.applied.swap(true, Ordering::AcqRel) || pfd.is_null() {
            return S_OK;
        }
        let mut ole_win: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            let unk = *(pfd as *const *const IUnknownVtbl);
            ((*unk).query_interface)(pfd, &IID_IOLE_WINDOW, &mut ole_win)
        };
        if hr >= 0 && !ole_win.is_null() {
            let ole_guard = ComPtr(ole_win);
            let mut hwnd_dlg: isize = 0;
            let hr_win = unsafe {
                let vtbl = *(ole_guard.as_ptr() as *const *const IOleWindowVtbl);
                ((*vtbl).get_window)(ole_guard.as_ptr(), &mut hwnd_dlg)
            };
            if hr_win >= 0 && hwnd_dlg != 0 {
                unsafe {
                    if obj.small_icon != 0 {
                        SendMessageW(hwnd_dlg, WM_SETICON, ICON_SMALL, obj.small_icon);
                    }
                    if obj.big_icon != 0 {
                        SendMessageW(hwnd_dlg, WM_SETICON, ICON_BIG, obj.big_icon);
                    }
                }
            }
        }
        S_OK
    }

    struct AdviseGuard {
        dialog: *mut c_void,
        cookie: u32,
        _events: ComPtr,
        _small_icon: Option<OwnedIcon>,
        _big_icon: Option<OwnedIcon>,
    }

    impl AdviseGuard {
        unsafe fn attach(dialog: *mut c_void, owner_hwnd: isize) -> Option<Self> {
            let (small_icon, big_icon) = resolve_app_icons(owner_hwnd);
            let small_h = small_icon.as_ref().map(|i| i.hicon).unwrap_or(0);
            let big_h = big_icon.as_ref().map(|i| i.hicon).unwrap_or(0);
            if small_h == 0 && big_h == 0 {
                return None;
            }
            let raw_events = Box::into_raw(Box::new(DialogIconEvents {
                vtbl: &DIALOG_ICON_EVENTS_VTBL,
                ref_count: AtomicU32::new(1),
                applied: AtomicBool::new(false),
                small_icon: small_h,
                big_icon: big_h,
            })) as *mut c_void;
            let events_ptr = ComPtr(raw_events);
            let mut cookie: u32 = 0;
            let vtbl = unsafe { *(dialog as *const *const IFileDialogVtbl) };
            let hr = unsafe { ((*vtbl).advise)(dialog, events_ptr.as_ptr(), &mut cookie) };
            if hr >= 0 && cookie != 0 {
                Some(Self {
                    dialog,
                    cookie,
                    _events: events_ptr,
                    _small_icon: small_icon,
                    _big_icon: big_icon,
                })
            } else {
                None
            }
        }
    }

    impl Drop for AdviseGuard {
        fn drop(&mut self) {
            if !self.dialog.is_null() && self.cookie != 0 {
                unsafe {
                    let vtbl = *(self.dialog as *const *const IFileDialogVtbl);
                    let _ = ((*vtbl).unadvise)(self.dialog, self.cookie);
                }
                self.cookie = 0;
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn shell_item_to_path(item: *mut c_void) -> Result<String, String> {
        if item.is_null() {
            return Err("Shell item pointer was null".to_string());
        }
        let mut pwstr: *mut u16 = ptr::null_mut();
        let vtbl = unsafe { *(item as *const *const IShellItemVtbl) };
        let hr = unsafe { ((*vtbl).get_display_name)(item, SIGDN_FILESYSPATH, &mut pwstr) };
        if hr < 0 || pwstr.is_null() {
            return Err(format!(
                "IShellItem::GetDisplayName failed with HRESULT 0x{:08X}",
                hr as u32
            ));
        }
        let path = unsafe {
            let mut len = 0usize;
            while *pwstr.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(pwstr, len);
            let text = String::from_utf16_lossy(slice);
            CoTaskMemFree(pwstr as *mut c_void);
            text
        };
        Ok(path.replace('\\', "/"))
    }

    unsafe fn apply_common_config(
        dialog: *mut c_void,
        title: &str,
        extra_options: u32,
        filter: Option<&str>,
        default_name: Option<&str>,
        apply_default_ext: bool,
    ) -> Result<(), String> {
        let vtbl = unsafe { *(dialog as *const *const IFileDialogVtbl) };

        let mut opts: u32 = 0;
        let hr_get = unsafe { ((*vtbl).get_options)(dialog, &mut opts) };
        if hr_get >= 0 {
            let _ = unsafe { ((*vtbl).set_options)(dialog, opts | extra_options) };
        }

        if !title.trim().is_empty() {
            let title_w = to_wide_null(title);
            let _ = unsafe { ((*vtbl).set_title)(dialog, title_w.as_ptr()) };
        }

        let specs = if (extra_options & FOS_PICKFOLDERS) == 0 {
            let parsed = parse_filter_specs(filter);
            let wide_pairs: Vec<(Vec<u16>, Vec<u16>)> = parsed
                .iter()
                .map(|(label, pat)| (to_wide_null(label), to_wide_null(pat)))
                .collect();
            let raw_specs: Vec<ComdlgFilterSpec> = wide_pairs
                .iter()
                .map(|(l, p)| ComdlgFilterSpec {
                    psz_name: l.as_ptr(),
                    psz_spec: p.as_ptr(),
                })
                .collect();
            if !raw_specs.is_empty() {
                let _ = unsafe {
                    ((*vtbl).set_file_types)(dialog, raw_specs.len() as u32, raw_specs.as_ptr())
                };
                let _ = unsafe { ((*vtbl).set_file_type_index)(dialog, 1) };
            }
            parsed
        } else {
            Vec::new()
        };

        if let Some(name) = default_name.map(str::trim).filter(|s| !s.is_empty()) {
            let name_w = to_wide_null(name);
            let _ = unsafe { ((*vtbl).set_file_name)(dialog, name_w.as_ptr()) };
        }

        if apply_default_ext {
            if let Some(ext) = infer_default_extension(default_name, &specs) {
                let ext_w = to_wide_null(&ext);
                let _ = unsafe { ((*vtbl).set_default_extension)(dialog, ext_w.as_ptr()) };
            }
        }

        Ok(())
    }

    fn run_on_sta_thread<T, F>(f: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, String> + Send + 'static,
    {
        std::thread::Builder::new()
            .name("ait-win-dialog".to_string())
            .spawn(move || {
                let _com = ComInitGuard::init_sta()?;
                f()
            })
            .map_err(|e| format!("Failed to spawn dialog STA thread: {}", e))?
            .join()
            .map_err(|_| "Windows file dialog thread panicked".to_string())?
    }

    pub fn show_save_dialog(
        owner_hwnd: isize,
        title: &str,
        default_name: Option<&str>,
        filter: Option<&str>,
    ) -> Result<Option<String>, String> {
        let title = title.to_string();
        let default_name = default_name.map(ToString::to_string);
        let filter = filter.map(ToString::to_string);

        run_on_sta_thread(move || unsafe {
            let mut raw_dlg: *mut c_void = ptr::null_mut();
            let hr = CoCreateInstance(
                &CLSID_FILE_SAVE_DIALOG,
                ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IFILE_SAVE_DIALOG,
                &mut raw_dlg,
            );
            if hr < 0 || raw_dlg.is_null() {
                return Err(format!(
                    "Failed to create IFileSaveDialog (HRESULT 0x{:08X})",
                    hr as u32
                ));
            }
            let dlg = ComPtr(raw_dlg);
            let _icon_advise = AdviseGuard::attach(dlg.as_ptr(), owner_hwnd);

            apply_common_config(
                dlg.as_ptr(),
                &title,
                FOS_OVERWRITEPROMPT | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR,
                filter.as_deref(),
                default_name.as_deref(),
                true,
            )?;

            let vtbl = *(dlg.as_ptr() as *const *const IFileDialogVtbl);
            let hr_show = ((*vtbl).base.show)(dlg.as_ptr(), owner_hwnd);
            if hr_show == HRESULT_ERROR_CANCELLED {
                return Ok(None);
            }
            if hr_show < 0 {
                return Err(format!(
                    "Save file dialog failed (HRESULT 0x{:08X})",
                    hr_show as u32
                ));
            }

            let mut raw_item: *mut c_void = ptr::null_mut();
            let hr_res = ((*vtbl).get_result)(dlg.as_ptr(), &mut raw_item);
            if hr_res < 0 || raw_item.is_null() {
                return Ok(None);
            }
            let item = ComPtr(raw_item);
            Ok(Some(shell_item_to_path(item.as_ptr())?))
        })
    }

    pub fn show_folder_dialog(owner_hwnd: isize, title: &str) -> Result<Option<String>, String> {
        let title = title.to_string();
        run_on_sta_thread(move || unsafe {
            let mut raw_dlg: *mut c_void = ptr::null_mut();
            let hr = CoCreateInstance(
                &CLSID_FILE_OPEN_DIALOG,
                ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IFILE_OPEN_DIALOG,
                &mut raw_dlg,
            );
            if hr < 0 || raw_dlg.is_null() {
                return Err(format!(
                    "Failed to create IFileOpenDialog for folder selection (HRESULT 0x{:08X})",
                    hr as u32
                ));
            }
            let dlg = ComPtr(raw_dlg);
            let _icon_advise = AdviseGuard::attach(dlg.as_ptr(), owner_hwnd);

            apply_common_config(
                dlg.as_ptr(),
                &title,
                FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR,
                None,
                None,
                false,
            )?;

            let vtbl = *(dlg.as_ptr() as *const *const IFileDialogVtbl);
            let hr_show = ((*vtbl).base.show)(dlg.as_ptr(), owner_hwnd);
            if hr_show == HRESULT_ERROR_CANCELLED {
                return Ok(None);
            }
            if hr_show < 0 {
                return Err(format!(
                    "Folder dialog failed (HRESULT 0x{:08X})",
                    hr_show as u32
                ));
            }

            let mut raw_item: *mut c_void = ptr::null_mut();
            let hr_res = ((*vtbl).get_result)(dlg.as_ptr(), &mut raw_item);
            if hr_res < 0 || raw_item.is_null() {
                return Ok(None);
            }
            let item = ComPtr(raw_item);
            Ok(Some(shell_item_to_path(item.as_ptr())?))
        })
    }

    pub fn show_open_dialog(
        owner_hwnd: isize,
        title: &str,
        filter: Option<&str>,
        allow_multi: bool,
    ) -> Result<Vec<String>, String> {
        let title = title.to_string();
        let filter = filter.map(ToString::to_string);

        run_on_sta_thread(move || unsafe {
            let mut raw_dlg: *mut c_void = ptr::null_mut();
            let hr = CoCreateInstance(
                &CLSID_FILE_OPEN_DIALOG,
                ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IFILE_OPEN_DIALOG,
                &mut raw_dlg,
            );
            if hr < 0 || raw_dlg.is_null() {
                return Err(format!(
                    "Failed to create IFileOpenDialog (HRESULT 0x{:08X})",
                    hr as u32
                ));
            }
            let dlg = ComPtr(raw_dlg);
            let _icon_advise = AdviseGuard::attach(dlg.as_ptr(), owner_hwnd);

            let mut flags = FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR;
            if allow_multi {
                flags |= FOS_ALLOWMULTISELECT;
            }
            apply_common_config(dlg.as_ptr(), &title, flags, filter.as_deref(), None, false)?;

            let open_vtbl = *(dlg.as_ptr() as *const *const IFileOpenDialogVtbl);
            let hr_show = ((*open_vtbl).base.base.show)(dlg.as_ptr(), owner_hwnd);
            if hr_show == HRESULT_ERROR_CANCELLED {
                return Ok(Vec::new());
            }
            if hr_show < 0 {
                return Err(format!(
                    "Open file dialog failed (HRESULT 0x{:08X})",
                    hr_show as u32
                ));
            }

            if allow_multi {
                let mut raw_array: *mut c_void = ptr::null_mut();
                let hr_arr = ((*open_vtbl).get_results)(dlg.as_ptr(), &mut raw_array);
                if hr_arr < 0 || raw_array.is_null() {
                    return Ok(Vec::new());
                }
                let arr = ComPtr(raw_array);
                let arr_vtbl = *(arr.as_ptr() as *const *const IShellItemArrayVtbl);
                let mut count: u32 = 0;
                if ((*arr_vtbl).get_count)(arr.as_ptr(), &mut count) < 0 {
                    return Ok(Vec::new());
                }
                let mut out = Vec::with_capacity(count as usize);
                for idx in 0..count {
                    let mut raw_item: *mut c_void = ptr::null_mut();
                    if ((*arr_vtbl).get_item_at)(arr.as_ptr(), idx, &mut raw_item) >= 0
                        && !raw_item.is_null()
                    {
                        let item = ComPtr(raw_item);
                        if let Ok(path) = shell_item_to_path(item.as_ptr()) {
                            out.push(path);
                        }
                    }
                }
                Ok(out)
            } else {
                let mut raw_item: *mut c_void = ptr::null_mut();
                let hr_res = ((*open_vtbl).base.get_result)(dlg.as_ptr(), &mut raw_item);
                if hr_res < 0 || raw_item.is_null() {
                    return Ok(Vec::new());
                }
                let item = ComPtr(raw_item);
                Ok(vec![shell_item_to_path(item.as_ptr())?])
            }
        })
    }

    #[cfg(test)]
    pub(super) fn verify_com_dialogs_and_embedded_icon() -> Result<(), String> {
        run_on_sta_thread(|| unsafe {
            // Verify embedded icon.ico loads cleanly as both 16x16 and 32x32 Win32 HICONs
            let small = create_hicon_from_embedded_ico(16)
                .ok_or_else(|| "Failed to decode 16x16 HICON from embedded icon.ico".to_string())?;
            let big = create_hicon_from_embedded_ico(32)
                .ok_or_else(|| "Failed to decode 32x32 HICON from embedded icon.ico".to_string())?;
            assert_ne!(small.hicon, 0);
            assert_ne!(big.hicon, 0);

            // Instantiate and configure IFileSaveDialog + attach/detach IFileDialogEvents
            let mut raw_save: *mut c_void = ptr::null_mut();
            let hr_save = CoCreateInstance(
                &CLSID_FILE_SAVE_DIALOG,
                ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IFILE_SAVE_DIALOG,
                &mut raw_save,
            );
            if hr_save < 0 || raw_save.is_null() {
                return Err(format!("CoCreateInstance(FileSaveDialog) failed: 0x{:08X}", hr_save as u32));
            }
            let save_dlg = ComPtr(raw_save);
            let save_advise = AdviseGuard::attach(save_dlg.as_ptr(), 0)
                .ok_or_else(|| "AdviseGuard failed to attach to IFileSaveDialog".to_string())?;
            apply_common_config(
                save_dlg.as_ptr(),
                "Export .vv File",
                FOS_OVERWRITEPROMPT | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR,
                Some("SPICE VirtViewer Config (*.vv)|*.vv|All Files (*.*)|*.*"),
                Some("rocky9.vv"),
                true,
            )?;
            drop(save_advise);

            // Instantiate and configure IFileOpenDialog (file + folder modes) + attach/detach events
            let mut raw_open: *mut c_void = ptr::null_mut();
            let hr_open = CoCreateInstance(
                &CLSID_FILE_OPEN_DIALOG,
                ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IFILE_OPEN_DIALOG,
                &mut raw_open,
            );
            if hr_open < 0 || raw_open.is_null() {
                return Err(format!("CoCreateInstance(FileOpenDialog) failed: 0x{:08X}", hr_open as u32));
            }
            let open_dlg = ComPtr(raw_open);
            let open_advise = AdviseGuard::attach(open_dlg.as_ptr(), 0)
                .ok_or_else(|| "AdviseGuard failed to attach to IFileOpenDialog".to_string())?;
            apply_common_config(
                open_dlg.as_ptr(),
                "Select Folder",
                FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR,
                None,
                None,
                false,
            )?;
            drop(open_advise);

            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_winforms_filter_strings_and_infers_default_extension() {
        let specs = parse_filter_specs(Some(
            "SPICE VirtViewer Config (*.vv)|*.vv|All Files (*.*)|*.*",
        ));
        assert_eq!(
            specs,
            vec![
                ("SPICE VirtViewer Config (*.vv)".to_string(), "*.vv".to_string()),
                ("All Files (*.*)".to_string(), "*.*".to_string()),
            ]
        );
        assert_eq!(
            infer_default_extension(Some("rocky9"), &specs),
            Some("vv".to_string())
        );

        let fallback = parse_filter_specs(None);
        assert_eq!(
            fallback,
            vec![("All Files (*.*)".to_string(), "*.*".to_string())]
        );
        assert_eq!(
            infer_default_extension(Some("report.md"), &fallback),
            Some("md".to_string())
        );
        assert_eq!(infer_default_extension(Some("no_ext"), &fallback), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_com_file_dialogs_instantiate_advise_and_decode_project_ico() {
        let ico = include_bytes!("../icons/icon.ico");
        assert!(win_impl::pick_ico_entry(ico, 16).is_some());
        assert!(win_impl::pick_ico_entry(ico, 32).is_some());
        win_impl::verify_com_dialogs_and_embedded_icon()
            .expect("Windows COM IFileOpenDialog / IFileSaveDialog & project icon must initialize cleanly");
    }
}
