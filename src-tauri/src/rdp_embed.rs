//! Native In-Tab Embedded RDP Engine (Windows MsTscAx / mstscax.dll + atl.dll).
//!
//! Hosts Microsoft's built-in RDP ActiveX Client Control inside an owned borderless
//! Win32 WS_POPUP tool window (`WS_EX_TOOLWINDOW`) synchronized to the Tauri
//! WebViewWindow viewport on the main STA UI thread. Using an owned popup ensures
//! DWM always composites the live RDP surface above WebView2's DirectComposition
//! layer while tracking window moves, resizes, minimize/restore, and z-order cleanly.
//!
//! On macOS and Linux, gracefully reports unsupported so the frontend falls back to
//! the cross-platform external RDP client (`xfreerdp` / macOS Windows App) or Web Console.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{State, WebviewWindow, Window};
#[cfg(target_os = "windows")]
use tauri::Manager;

use crate::graphical::RdpLaunchOptions;
#[cfg(target_os = "windows")]
use crate::graphical::{resolve_jump_host_otp, SshPortTunnel};

#[derive(Debug, Serialize, Deserialize, Clone, Copy, Default)]
pub struct RdpViewportBounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    #[serde(default)]
    pub scale_factor: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct EmbeddedRdpConnectResult {
    pub embedded: bool,
    pub engine: String,
    pub via_tunnel: bool,
    pub local_endpoint: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct EmbeddedRdpStatus {
    pub active: bool,
    pub state: String, // "connecting" | "connected" | "disconnected"
    pub disconnect_reason: Option<i32>,
    pub error_message: Option<String>,
}

#[cfg(target_os = "windows")]
mod win_impl {
    use super::*;
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::Once;

    type Hwnd = *mut c_void;
    type Hmodule = *mut c_void;
    type Hresult = i32;
    type Bool = i32;

    const WS_POPUP: u32 = 0x8000_0000;
    const WS_CLIPSIBLINGS: u32 = 0x0400_0000;
    const WS_CLIPCHILDREN: u32 = 0x0200_0000;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;

    const CS_DBLCLKS: u32 = 0x0008;
    const IDC_ARROW: *const u16 = 32512 as *const u16;
    const BLACK_BRUSH: i32 = 4;

    const SW_HIDE: i32 = 0;
    const SW_SHOWNOACTIVATE: i32 = 4;

    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_SHOWWINDOW: u32 = 0x0040;
    const SWP_NOZORDER: u32 = 0x0004;

    const DISPATCH_METHOD: u16 = 1;
    const DISPATCH_PROPERTYGET: u16 = 2;
    const DISPATCH_PROPERTYPUT: u16 = 4;
    const DISPID_PROPERTYPUT: i32 = -3;
    const LOCALE_USER_DEFAULT: u32 = 0x0400;

    const VT_EMPTY: u16 = 0;
    const VT_I4: u16 = 3;
    const VT_BSTR: u16 = 8;
    const VT_DISPATCH: u16 = 9;
    const VT_BOOL: u16 = 11;
    const VT_UI4: u16 = 19;

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct WndClassExW {
        cb_size: u32,
        style: u32,
        lpfn_wnd_proc: unsafe extern "system" fn(Hwnd, u32, usize, isize) -> isize,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: Hmodule,
        h_icon: *mut c_void,
        h_cursor: *mut c_void,
        hbr_background: *mut c_void,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
        h_icon_sm: *mut c_void,
    }

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    const GUID_NULL: Guid = Guid {
        data1: 0,
        data2: 0,
        data3: 0,
        data4: [0; 8],
    };

    const IID_IDISPATCH: Guid = Guid {
        data1: 0x0002_0400,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct Variant {
        vt: u16,
        w_reserved1: u16,
        w_reserved2: u16,
        w_reserved3: u16,
        data: [usize; 2],
    }

    impl Variant {
        fn empty() -> Self {
            Self {
                vt: VT_EMPTY,
                w_reserved1: 0,
                w_reserved2: 0,
                w_reserved3: 0,
                data: [0, 0],
            }
        }

        fn from_i32(v: i32) -> Self {
            let mut out = Self::empty();
            out.vt = VT_I4;
            out.data[0] = v as u32 as usize;
            out
        }

        fn from_u32(v: u32) -> Self {
            let mut out = Self::empty();
            out.vt = VT_UI4;
            out.data[0] = v as usize;
            out
        }

        fn from_bool(v: bool) -> Self {
            let mut out = Self::empty();
            out.vt = VT_BOOL;
            out.data[0] = if v { 0xFFFF } else { 0 };
            out
        }

        unsafe fn from_str(s: &str) -> Self {
            let wide: Vec<u16> = s.encode_utf16().chain(std::iter::once(0)).collect();
            let bstr = unsafe { SysAllocString(wide.as_ptr()) };
            let mut out = Self::empty();
            out.vt = VT_BSTR;
            out.data[0] = bstr as usize;
            out
        }

        fn as_i32(&self) -> Option<i32> {
            match self.vt {
                VT_I4 | VT_UI4 => Some(self.data[0] as u32 as i32),
                2 => Some((self.data[0] as u16) as i16 as i32), // VT_I2
                VT_BOOL => Some(if (self.data[0] as u16) != 0 { 1 } else { 0 }),
                _ => None,
            }
        }

        fn as_dispatch(&self) -> Option<*mut IDispatch> {
            if self.vt == VT_DISPATCH && self.data[0] != 0 {
                Some(self.data[0] as *mut IDispatch)
            } else {
                None
            }
        }
    }

    #[repr(C)]
    struct DispParams {
        rgvarg: *mut Variant,
        rgdispid_named_args: *mut i32,
        c_args: u32,
        c_named_args: u32,
    }

    #[repr(C)]
    struct IUnknownVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> Hresult,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    #[repr(C)]
    struct IUnknown {
        vtbl: *const IUnknownVtbl,
    }

    #[repr(C)]
    struct IDispatchVtbl {
        base: IUnknownVtbl,
        get_type_info_count: unsafe extern "system" fn(*mut IDispatch, *mut u32) -> Hresult,
        get_type_info: unsafe extern "system" fn(*mut IDispatch, u32, u32, *mut *mut c_void) -> Hresult,
        get_ids_of_names: unsafe extern "system" fn(
            *mut IDispatch,
            *const Guid,
            *const *const u16,
            u32,
            u32,
            *mut i32,
        ) -> Hresult,
        invoke: unsafe extern "system" fn(
            *mut IDispatch,
            i32,
            *const Guid,
            u32,
            u16,
            *mut DispParams,
            *mut Variant,
            *mut c_void,
            *mut u32,
        ) -> Hresult,
    }

    #[repr(C)]
    struct IDispatch {
        vtbl: *const IDispatchVtbl,
    }

    type FnAtlAxWinInit = unsafe extern "system" fn() -> Bool;
    type FnAtlAxCreateControlEx = unsafe extern "system" fn(
        lpsz_name: *const u16,
        hwnd: Hwnd,
        p_stream: *mut c_void,
        pp_unk_container: *mut *mut c_void,
        pp_unk_control: *mut *mut c_void,
        iid_sink: *const Guid,
        punk_sink: *mut c_void,
    ) -> Hresult;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClassExW(lpwcx: *const WndClassExW) -> u16;
        fn DefWindowProcW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn LoadCursorW(h_instance: Hmodule, lp_cursor_name: *const u16) -> *mut c_void;
        fn CreateWindowExW(
            dw_ex_style: u32,
            lp_class_name: *const u16,
            lp_window_name: *const u16,
            dw_style: u32,
            x: i32,
            y: i32,
            n_width: i32,
            n_height: i32,
            hwnd_parent: Hwnd,
            h_menu: *mut c_void,
            h_instance: *mut c_void,
            lp_param: *mut c_void,
        ) -> Hwnd;
        fn DestroyWindow(hwnd: Hwnd) -> Bool;
        fn ShowWindow(hwnd: Hwnd, n_cmd_show: i32) -> Bool;
        fn SetWindowPos(
            hwnd: Hwnd,
            hwnd_insert_after: Hwnd,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            u_flags: u32,
        ) -> Bool;
        fn IsWindow(hwnd: Hwnd) -> Bool;
        fn IsIconic(hwnd: Hwnd) -> Bool;
        fn IsWindowVisible(hwnd: Hwnd) -> Bool;
        fn ClientToScreen(hwnd: Hwnd, lp_point: *mut Point) -> Bool;
        fn GetClientRect(hwnd: Hwnd, lp_rect: *mut Rect) -> Bool;
        fn InvalidateRect(hwnd: Hwnd, lp_rect: *const Rect, b_erase: Bool) -> Bool;
        fn UpdateWindow(hwnd: Hwnd) -> Bool;
        fn GetWindow(hwnd: Hwnd, u_cmd: u32) -> Hwnd;
        fn GetDC(hwnd: Hwnd) -> *mut c_void;
        fn ReleaseDC(hwnd: Hwnd, hdc: *mut c_void) -> i32;
        fn PrintWindow(hwnd: Hwnd, hdc_blt: *mut c_void, n_flags: u32) -> Bool;
    }

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct BitmapInfoHeader {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct BitmapInfo {
        bmi_header: BitmapInfoHeader,
        bmi_colors: [u32; 1],
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn GetStockObject(i: i32) -> *mut c_void;
        fn CreateCompatibleDC(hdc: *mut c_void) -> *mut c_void;
        fn DeleteDC(hdc: *mut c_void) -> Bool;
        fn CreateCompatibleBitmap(hdc: *mut c_void, cx: i32, cy: i32) -> *mut c_void;
        fn SelectObject(hdc: *mut c_void, h: *mut c_void) -> *mut c_void;
        fn DeleteObject(ho: *mut c_void) -> Bool;
        fn BitBlt(
            hdc: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            hdc_src: *mut c_void,
            x1: i32,
            y1: i32,
            rop: u32,
        ) -> Bool;
        fn GetDIBits(
            hdc: *mut c_void,
            hbm: *mut c_void,
            start: u32,
            c_lines: u32,
            lpv_bits: *mut c_void,
            lpbmi: *mut BitmapInfo,
            usage: u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> Hmodule;
        fn LoadLibraryW(lp_lib_file_name: *const u16) -> Hmodule;
        fn GetProcAddress(h_module: Hmodule, lp_proc_name: *const u8) -> *mut c_void;
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn OleInitialize(pv_reserved: *mut c_void) -> Hresult;
    }

    #[link(name = "oleaut32")]
    unsafe extern "system" {
        fn SysAllocString(psz: *const u16) -> *mut u16;
        fn VariantClear(pvarg: *mut Variant) -> Hresult;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn release_unk(ptr: *mut c_void) {
        if !ptr.is_null() {
            let unk = ptr as *mut IUnknown;
            unsafe {
                ((*(*unk).vtbl).release)(ptr);
            }
        }
    }

    unsafe fn disp_get_id(disp: *mut IDispatch, name: &str) -> Result<i32, Hresult> {
        let wide = to_wide(name);
        let mut name_ptr = wide.as_ptr();
        let mut dispid: i32 = 0;
        let hr = unsafe {
            ((*(*disp).vtbl).get_ids_of_names)(
                disp,
                &GUID_NULL,
                &mut name_ptr,
                1,
                LOCALE_USER_DEFAULT,
                &mut dispid,
            )
        };
        if hr >= 0 {
            Ok(dispid)
        } else {
            Err(hr)
        }
    }

    unsafe fn disp_put_variant(disp: *mut IDispatch, name: &str, mut val: Variant) -> Result<(), String> {
        let dispid = unsafe { disp_get_id(disp, name) }
            .map_err(|hr| format!("Property '{}' not found (hr=0x{:08X})", name, hr as u32))?;
        let mut put_id = DISPID_PROPERTYPUT;
        let mut params = DispParams {
            rgvarg: &mut val,
            rgdispid_named_args: &mut put_id,
            c_args: 1,
            c_named_args: 1,
        };
        let hr = unsafe {
            ((*(*disp).vtbl).invoke)(
                disp,
                dispid,
                &GUID_NULL,
                LOCALE_USER_DEFAULT,
                DISPATCH_PROPERTYPUT,
                &mut params,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        unsafe {
            let _ = VariantClear(&mut val);
        }
        if hr >= 0 {
            Ok(())
        } else {
            Err(format!("Failed setting '{}' (hr=0x{:08X})", name, hr as u32))
        }
    }

    unsafe fn disp_get_variant(disp: *mut IDispatch, name: &str) -> Result<Variant, String> {
        let dispid = unsafe { disp_get_id(disp, name) }
            .map_err(|hr| format!("Property '{}' not found (hr=0x{:08X})", name, hr as u32))?;
        let mut params = DispParams {
            rgvarg: ptr::null_mut(),
            rgdispid_named_args: ptr::null_mut(),
            c_args: 0,
            c_named_args: 0,
        };
        let mut res = Variant::empty();
        let hr = unsafe {
            ((*(*disp).vtbl).invoke)(
                disp,
                dispid,
                &GUID_NULL,
                LOCALE_USER_DEFAULT,
                DISPATCH_PROPERTYGET,
                &mut params,
                &mut res,
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        if hr >= 0 {
            Ok(res)
        } else {
            Err(format!("Failed getting '{}' (hr=0x{:08X})", name, hr as u32))
        }
    }

    unsafe fn disp_call_noargs(disp: *mut IDispatch, name: &str) -> Result<(), String> {
        let dispid = unsafe { disp_get_id(disp, name) }
            .map_err(|hr| format!("Method '{}' not found (hr=0x{:08X})", name, hr as u32))?;
        let mut params = DispParams {
            rgvarg: ptr::null_mut(),
            rgdispid_named_args: ptr::null_mut(),
            c_args: 0,
            c_named_args: 0,
        };
        let mut res = Variant::empty();
        let hr = unsafe {
            ((*(*disp).vtbl).invoke)(
                disp,
                dispid,
                &GUID_NULL,
                LOCALE_USER_DEFAULT,
                DISPATCH_METHOD,
                &mut params,
                &mut res,
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        unsafe {
            let _ = VariantClear(&mut res);
        }
        if hr >= 0 {
            Ok(())
        } else {
            Err(format!("Method '{}' failed (hr=0x{:08X})", name, hr as u32))
        }
    }

    fn even_dim(v: i32, min: i32, max: i32) -> i32 {
        (v.clamp(min, max)) & !1
    }

    fn snap_rdp_scale_factor(raw: Option<u32>) -> u32 {
        const VALID: [u32; 12] = [100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500];
        let val = raw.unwrap_or(100);
        *VALID
            .iter()
            .min_by_key(|&&cand| cand.abs_diff(val))
            .unwrap_or(&100)
    }

    unsafe fn disp_call_update_display_once(
        disp: *mut IDispatch,
        w: u32,
        h: u32,
        desktop_scale: u32,
    ) -> bool {
        let Ok(dispid) = (unsafe { disp_get_id(disp, "UpdateSessionDisplaySettings") }) else {
            return false;
        };
        // IMsRdpClient9::UpdateSessionDisplaySettings requires even pixel dimensions in [200..=8192]
        let ew = (w.clamp(640, 8192)) & !1;
        let eh = (h.clamp(480, 4320)) & !1;
        // Physical size in millimeters (10..=10000 per IMsRdpClient9 spec, ~96 DPI approximation)
        let phys_w = ((ew as u64 * 254) / 960).clamp(10, 10000) as u32;
        let phys_h = ((eh as u64 * 254) / 960).clamp(10, 10000) as u32;
        // COM DISPPARAMS passes arguments in reverse order:
        // (ulDesktopWidth, ulDesktopHeight, ulPhysicalWidth, ulPhysicalHeight, ulOrientation, ulDesktopScaleFactor, ulDeviceScaleFactor)
        let mut args = [
            Variant::from_u32(100),           // deviceScaleFactor (must be 100, 140, or 180)
            Variant::from_u32(desktop_scale), // desktopScaleFactor (100..=500)
            Variant::from_u32(0),             // orientation
            Variant::from_u32(phys_h),        // physicalHeight (mm)
            Variant::from_u32(phys_w),        // physicalWidth (mm)
            Variant::from_u32(eh),            // desktopHeight (even)
            Variant::from_u32(ew),            // desktopWidth (even)
        ];
        let mut params = DispParams {
            rgvarg: args.as_mut_ptr(),
            rgdispid_named_args: ptr::null_mut(),
            c_args: args.len() as u32,
            c_named_args: 0,
        };
        let mut res = Variant::empty();
        let hr = unsafe {
            let hr = ((*(*disp).vtbl).invoke)(
                disp,
                dispid,
                &GUID_NULL,
                LOCALE_USER_DEFAULT,
                DISPATCH_METHOD,
                &mut params,
                &mut res,
                ptr::null_mut(),
                ptr::null_mut(),
            );
            let _ = VariantClear(&mut res);
            hr
        };
        hr >= 0
    }

    unsafe fn disp_call_update_display(
        disp: *mut IDispatch,
        w: u32,
        h: u32,
        scale_factor: Option<u32>,
    ) -> bool {
        let snapped = snap_rdp_scale_factor(scale_factor);
        if unsafe { disp_call_update_display_once(disp, w, h, snapped) } {
            return true;
        }
        if snapped != 100 {
            return unsafe { disp_call_update_display_once(disp, w, h, 100) };
        }
        false
    }

    /// Raw Win32/COM handle owned exclusively by the Tauri main STA UI thread.
    pub struct EmbeddedRdpEntry {
        pub owner_hwnd: usize,
        pub host_hwnd: usize,
        pub control_disp: usize,
        pub container_unk: usize,
        pub smart_sizing: bool,
        pub last_bounds: RdpViewportBounds,
        pub visible: bool,
        pub last_width: i32,
        pub last_height: i32,
        pub last_display_attempt: Option<std::time::Instant>,
        pub _tunnel: Option<SshPortTunnel>,
    }

    const RDP_HOST_CLASS_NAME: &str = "AITerminalRdpHost";

    unsafe fn ensure_host_window_class() -> Vec<u16> {
        static REGISTER_ONCE: Once = Once::new();
        let cls = to_wide(RDP_HOST_CLASS_NAME);
        REGISTER_ONCE.call_once(|| unsafe {
            let h_inst = GetModuleHandleW(ptr::null());
            let wcx = WndClassExW {
                cb_size: std::mem::size_of::<WndClassExW>() as u32,
                style: CS_DBLCLKS,
                lpfn_wnd_proc: DefWindowProcW,
                cb_cls_extra: 0,
                cb_wnd_extra: 0,
                h_instance: h_inst,
                h_icon: ptr::null_mut(),
                h_cursor: LoadCursorW(ptr::null_mut(), IDC_ARROW),
                hbr_background: GetStockObject(BLACK_BRUSH),
                lpsz_menu_name: ptr::null(),
                lpsz_class_name: cls.as_ptr(),
                h_icon_sm: ptr::null_mut(),
            };
            let _ = RegisterClassExW(&wcx);
        });
        cls
    }

    /// Converts client-relative viewport bounds of `owner_hwnd` into clamped screen coordinates.
    unsafe fn compute_screen_rect(
        owner_hwnd: Hwnd,
        bounds: RdpViewportBounds,
    ) -> Option<(i32, i32, i32, i32)> {
        unsafe {
            if owner_hwnd.is_null() || IsWindow(owner_hwnd) == 0 {
                return None;
            }
            if IsIconic(owner_hwnd) != 0 || IsWindowVisible(owner_hwnd) == 0 {
                return None;
            }
            let mut cr = Rect::default();
            if GetClientRect(owner_hwnd, &mut cr) == 0 {
                return None;
            }
            let client_w = (cr.right - cr.left).max(0);
            let client_h = (cr.bottom - cr.top).max(0);
            if client_w < 40 || client_h < 40 {
                return None;
            }

            let left = bounds.x.clamp(0, client_w);
            let top = bounds.y.clamp(0, client_h);
            let right = (bounds.x + bounds.width).clamp(left, client_w);
            let bottom = (bounds.y + bounds.height).clamp(top, client_h);
            let w = right - left;
            let h = bottom - top;
            if w < 40 || h < 40 {
                return None;
            }

            let mut pt = Point { x: left, y: top };
            if ClientToScreen(owner_hwnd, &mut pt) == 0 {
                return None;
            }
            Some((pt.x, pt.y, w, h))
        }
    }

    fn describe_extended_disconnect_reason(code: i32) -> Option<String> {
        match code {
            0 => None,
            1 => Some("Disconnected by user or local client".to_string()),
            2 => Some("Session logged off on remote host".to_string()),
            3 => Some("Disconnected by remote administrator".to_string()),
            4 => Some("Another user connected to the remote session".to_string()),
            5 => Some("Remote server out of memory".to_string()),
            6 => Some("Server denied the RDP connection (check Remote Desktop permissions)".to_string()),
            7 => Some("Server denied connection for security reasons".to_string()),
            8 => Some("User account lacks Remote Desktop login privilege".to_string()),
            9 => Some("User credentials are not fresh enough for NLA".to_string()),
            10 => Some("User account is locked out or restricted".to_string()),
            11 => Some("Disconnected by remote host or idle timeout".to_string()),
            12 => Some("Remote session replaced or logged off".to_string()),
            256..=512 => Some(format!("RDP licensing error (code {})", code)),
            768..=778 => Some(format!("RDP security / NLA / CredSSP handshake failed (code {})", code)),
            _ => Some(format!("RDP disconnected (extended code {})", code)),
        }
    }

    fn resolve_atl() -> Result<(FnAtlAxWinInit, FnAtlAxCreateControlEx), String> {
        unsafe {
            let dll_name = to_wide("atl.dll");
            let hmod = LoadLibraryW(dll_name.as_ptr());
            if hmod.is_null() {
                return Err("System atl.dll is unavailable on this Windows installation".to_string());
            }
            let init_ptr = GetProcAddress(hmod, b"AtlAxWinInit\0".as_ptr());
            let create_ptr = GetProcAddress(hmod, b"AtlAxCreateControlEx\0".as_ptr());
            if init_ptr.is_null() || create_ptr.is_null() {
                return Err("Required AtlAx exports missing from atl.dll".to_string());
            }
            let init_fn: FnAtlAxWinInit = std::mem::transmute(init_ptr);
            let create_fn: FnAtlAxCreateControlEx = std::mem::transmute(create_ptr);
            Ok((init_fn, create_fn))
        }
    }

    pub fn create_and_connect_on_main_thread(
        parent_hwnd: usize,
        target_host: &str,
        target_port: u16,
        opts: &RdpLaunchOptions,
        bounds: RdpViewportBounds,
        tunnel: Option<SshPortTunnel>,
    ) -> Result<(EmbeddedRdpEntry, String), String> {
        let (atl_init, atl_create_ex) = resolve_atl()?;

        unsafe {
            let _ = OleInitialize(ptr::null_mut());
            atl_init();

            let owner = parent_hwnd as Hwnd;
            let host_cls = ensure_host_window_class();
            let h_inst = GetModuleHandleW(ptr::null());
            let title = to_wide("AITerminal Embedded RDP");

            // Compute screen position relative to the Tauri owner window so the owned WS_POPUP
            // always renders above WebView2's DirectComposition surface without taskbar clutter.
            let (scr_x, scr_y, w, h, should_show) = match compute_screen_rect(owner, bounds) {
                Some((sx, sy, sw, sh)) => (sx, sy, sw, sh, true),
                None => {
                    let mut pt = Point { x: bounds.x, y: bounds.y };
                    let _ = ClientToScreen(owner, &mut pt);
                    (pt.x, pt.y, bounds.width.max(640), bounds.height.max(480), false)
                }
            };

            // Try Microsoft RDP Client ActiveX controls (v10 -> v11 -> v9 -> v8 -> v7)
            let clsids = [
                ("{8B918B82-7985-4C24-89DF-C33AD2BBFBCD}", "Microsoft RDP Client Control v10 (Embedded)"),
                ("{A0C63C30-F08D-4AB4-907C-34905D770C7D}", "Microsoft RDP Client Control v11 (Embedded)"),
                ("{A3BC03A0-041D-42E3-AD22-882B7865C9C5}", "Microsoft RDP Client Control v9 (Embedded)"),
                ("{54D38BF7-B1EF-4479-9674-1BD6EA465258}", "Microsoft RDP Client Control v8 (Embedded)"),
                ("{D2EA46A7-C2BF-426B-AF24-E19C44456399}", "Microsoft RDP Client Control v7 (Embedded)"),
            ];

            let mut host_hwnd: Hwnd = ptr::null_mut();
            let mut container_unk: *mut c_void = ptr::null_mut();
            let mut control_unk: *mut c_void = ptr::null_mut();
            let mut chosen_engine = String::new();
            let mut last_hr: Hresult = -1;

            for (clsid_str, label) in clsids {
                // Use a clean custom window class (not AtlAxWin) so AtlAxCreateControlEx attaches
                // a single CAxHostWindow without double-subclassing conflicts.
                let candidate_hwnd = CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    host_cls.as_ptr(),
                    title.as_ptr(),
                    WS_POPUP | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                    scr_x,
                    scr_y,
                    w,
                    h,
                    owner,
                    ptr::null_mut(),
                    h_inst,
                    ptr::null_mut(),
                );
                if candidate_hwnd.is_null() {
                    return Err("Failed creating native Win32 host window for embedded RDP".to_string());
                }

                let clsid_w = to_wide(clsid_str);
                // IMPORTANT: AtlAxCreateControlEx takes `REFIID iidSink` (const GUID& reference).
                // Always pass &GUID_NULL — never ptr::null().
                let hr = atl_create_ex(
                    clsid_w.as_ptr(),
                    candidate_hwnd,
                    ptr::null_mut(),
                    &mut container_unk,
                    &mut control_unk,
                    &GUID_NULL,
                    ptr::null_mut(),
                );
                if hr >= 0 && !control_unk.is_null() {
                    host_hwnd = candidate_hwnd;
                    chosen_engine = label.to_string();
                    break;
                }
                last_hr = hr;
                DestroyWindow(candidate_hwnd);
                release_unk(control_unk);
                release_unk(container_unk);
                container_unk = ptr::null_mut();
                control_unk = ptr::null_mut();
            }

            if control_unk.is_null() || host_hwnd.is_null() {
                if !host_hwnd.is_null() {
                    DestroyWindow(host_hwnd);
                }
                return Err(format!(
                    "Failed instantiating Microsoft RDP ActiveX control (hr=0x{:08X})",
                    last_hr as u32
                ));
            }

            // Query IDispatch from the ActiveX control
            let mut disp_ptr: *mut c_void = ptr::null_mut();
            let unk = control_unk as *mut IUnknown;
            let qhr = ((*(*unk).vtbl).query_interface)(control_unk, &IID_IDISPATCH, &mut disp_ptr);
            release_unk(control_unk);
            if qhr < 0 || disp_ptr.is_null() {
                DestroyWindow(host_hwnd);
                release_unk(container_unk);
                return Err(format!("Failed querying IDispatch on RDP control (hr=0x{:08X})", qhr as u32));
            }
            let disp = disp_ptr as *mut IDispatch;

            // Configure server, credentials, desktop geometry, and color depth
            if let Err(e) = disp_put_variant(disp, "Server", Variant::from_str(target_host)) {
                DestroyWindow(host_hwnd);
                release_unk(disp_ptr);
                release_unk(container_unk);
                return Err(e);
            }

            if let Some(raw_user) = opts.user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if let Some((dom, usr)) = raw_user.split_once('\\') {
                    let _ = disp_put_variant(disp, "Domain", Variant::from_str(dom));
                    let _ = disp_put_variant(disp, "UserName", Variant::from_str(usr));
                } else {
                    let _ = disp_put_variant(disp, "UserName", Variant::from_str(raw_user));
                }
            }

            let res_pref = opts.resolution.as_deref().unwrap_or("smart");
            let smart_sizing = res_pref == "smart" || res_pref == "fullscreen";
            let (desk_w, desk_h) = match res_pref {
                "1920x1080" => (1920, 1080),
                "1600x900" => (1600, 900),
                "1366x768" => (1366, 768),
                _ => (even_dim(w, 640, 8192), even_dim(h, 480, 4320)),
            };
            let _ = disp_put_variant(disp, "DesktopWidth", Variant::from_i32(desk_w));
            let _ = disp_put_variant(disp, "DesktopHeight", Variant::from_i32(desk_h));
            let _ = disp_put_variant(disp, "ColorDepth", Variant::from_i32(32));

            // Configure AdvancedSettings (v9 -> v7 -> v2)
            let adv_var = disp_get_variant(disp, "AdvancedSettings9")
                .or_else(|_| disp_get_variant(disp, "AdvancedSettings7"))
                .or_else(|_| disp_get_variant(disp, "AdvancedSettings2"));

            if let Ok(mut adv) = adv_var {
                if let Some(adv_disp) = adv.as_dispatch() {
                    let _ = disp_put_variant(adv_disp, "RDPPort", Variant::from_i32(target_port as i32));
                    let _ = disp_put_variant(adv_disp, "EnableCredSspSupport", Variant::from_bool(true));
                    let _ = disp_put_variant(adv_disp, "NegotiateSecurityLayer", Variant::from_bool(true));
                    let _ = disp_put_variant(adv_disp, "AuthenticationLevel", Variant::from_i32(0));
                    let _ = disp_put_variant(adv_disp, "SmartSizing", Variant::from_bool(true));
                    let _ = disp_put_variant(adv_disp, "DisplayConnectionBar", Variant::from_bool(false));
                    let _ = disp_put_variant(adv_disp, "RedirectClipboard", Variant::from_bool(opts.clipboard.unwrap_or(true)));
                    let _ = disp_put_variant(adv_disp, "RedirectDrives", Variant::from_bool(opts.redirect_drives.unwrap_or(false)));
                    let _ = disp_put_variant(adv_disp, "EnableAutoReconnect", Variant::from_bool(true));
                    let _ = disp_put_variant(adv_disp, "MaxReconnectAttempts", Variant::from_i32(3));
                    if let Some(pass) = opts.password.as_deref().filter(|s| !s.is_empty()) {
                        let _ = disp_put_variant(adv_disp, "ClearTextPassword", Variant::from_str(pass));
                    }
                }
                let _ = VariantClear(&mut adv);
            }

            // Configure SecuredSettings (AudioRedirectionMode resides on IMsRdpClientSecuredSettings)
            let sec_var = disp_get_variant(disp, "SecuredSettings3")
                .or_else(|_| disp_get_variant(disp, "SecuredSettings2"))
                .or_else(|_| disp_get_variant(disp, "SecuredSettings"));
            if let Ok(mut sec) = sec_var {
                if let Some(sec_disp) = sec.as_dispatch() {
                    let _ = disp_put_variant(
                        sec_disp,
                        "AudioRedirectionMode",
                        Variant::from_i32(opts.audio_mode.unwrap_or(0) as i32),
                    );
                }
                let _ = VariantClear(&mut sec);
            }

            // Position & show owned popup above WebView2 before calling Connect() so the
            // ActiveX control renders live frames and any NLA/certificate UI immediately.
            // Use SWP_NOZORDER because Win32 DWM automatically keeps an owned WS_POPUP
            // above its owner window without ever jumping over unrelated foreground apps.
            if should_show {
                SetWindowPos(
                    host_hwnd,
                    ptr::null_mut(),
                    scr_x,
                    scr_y,
                    w,
                    h,
                    SWP_NOZORDER | SWP_SHOWWINDOW | SWP_NOACTIVATE,
                );
                ShowWindow(host_hwnd, SW_SHOWNOACTIVATE);
                InvalidateRect(host_hwnd, ptr::null(), 0);
                UpdateWindow(host_hwnd);
            }

            if let Err(e) = disp_call_noargs(disp, "Connect") {
                DestroyWindow(host_hwnd);
                release_unk(disp_ptr);
                release_unk(container_unk);
                return Err(format!("RDP Connect() failed: {}", e));
            }

            Ok((
                EmbeddedRdpEntry {
                    owner_hwnd: parent_hwnd,
                    host_hwnd: host_hwnd as usize,
                    control_disp: disp_ptr as usize,
                    container_unk: container_unk as usize,
                    smart_sizing,
                    last_bounds: bounds,
                    visible: should_show,
                    last_width: desk_w,
                    last_height: desk_h,
                    last_display_attempt: None,
                    _tunnel: tunnel,
                },
                chosen_engine,
            ))
        }
    }

    /// Ensures the inner ActiveX child window created by AtlAxCreateControlEx fills `host_hwnd`.
    unsafe fn sync_inner_child_size(host_hwnd: Hwnd, w: i32, h: i32) {
        const GW_CHILD: u32 = 5;
        unsafe {
            let child = GetWindow(host_hwnd, GW_CHILD);
            if !child.is_null() && IsWindow(child) != 0 {
                let mut rc = Rect::default();
                if GetClientRect(child, &mut rc) != 0 {
                    let cw = rc.right - rc.left;
                    let ch = rc.bottom - rc.top;
                    if cw != w || ch != h {
                        SetWindowPos(
                            child,
                            ptr::null_mut(),
                            0,
                            0,
                            w,
                            h,
                            SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }
                }
            }
        }
    }

    pub fn sync_geometry_on_main_thread(entry: &mut EmbeddedRdpEntry) {
        let bounds = entry.last_bounds;
        let visible = entry.visible;
        update_bounds_on_main_thread(entry, bounds, visible, false, false);
    }

    pub fn update_bounds_on_main_thread(
        entry: &mut EmbeddedRdpEntry,
        bounds: RdpViewportBounds,
        visible: bool,
        apply_display: bool,
        force_display: bool,
    ) {
        entry.last_bounds = bounds;
        entry.visible = visible;
        unsafe {
            let hwnd = entry.host_hwnd as Hwnd;
            let owner = entry.owner_hwnd as Hwnd;
            if hwnd.is_null() || IsWindow(hwnd) == 0 {
                return;
            }
            if !visible {
                ShowWindow(hwnd, SW_HIDE);
                return;
            }
            let Some((scr_x, scr_y, w, h)) = compute_screen_rect(owner, bounds) else {
                ShowWindow(hwnd, SW_HIDE);
                return;
            };
            SetWindowPos(
                hwnd,
                ptr::null_mut(),
                scr_x,
                scr_y,
                w,
                h,
                SWP_NOZORDER | SWP_SHOWWINDOW | SWP_NOACTIVATE,
            );
            sync_inner_child_size(hwnd, w, h);
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            InvalidateRect(hwnd, ptr::null(), 0);

            let ew = even_dim(w, 640, 8192);
            let eh = even_dim(h, 480, 4320);
            let size_changed =
                (ew - entry.last_width).abs() >= 8 || (eh - entry.last_height).abs() >= 8;
            let should_sync_display =
                entry.control_disp != 0 && (force_display || (apply_display && entry.smart_sizing && size_changed));

            if should_sync_display {
                let disp = entry.control_disp as *mut IDispatch;
                if let Ok(mut conn_v) = disp_get_variant(disp, "Connected") {
                    let is_conn = conn_v.as_i32() == Some(1);
                    let _ = VariantClear(&mut conn_v);
                    if is_conn {
                        entry.last_display_attempt = Some(std::time::Instant::now());
                        if disp_call_update_display(disp, ew as u32, eh as u32, bounds.scale_factor) {
                            entry.last_width = ew;
                            entry.last_height = eh;
                        }
                    }
                }
            }
        }
    }

    pub fn query_status_on_main_thread(entry: &mut EmbeddedRdpEntry) -> EmbeddedRdpStatus {
        unsafe {
            let hwnd = entry.host_hwnd as Hwnd;
            if hwnd.is_null() || IsWindow(hwnd) == 0 || entry.control_disp == 0 {
                return EmbeddedRdpStatus {
                    active: false,
                    state: "disconnected".to_string(),
                    disconnect_reason: None,
                    error_message: None,
                };
            }
            let disp = entry.control_disp as *mut IDispatch;
            let conn_code = match disp_get_variant(disp, "Connected") {
                Ok(mut v) => {
                    let c = v.as_i32().unwrap_or(0);
                    let _ = VariantClear(&mut v);
                    c
                }
                Err(_) => 0,
            };

            // Self-healing dynamic display sync: if the window resized while connecting or while
            // the remote DISP virtual channel was still initializing, retry once settled.
            if conn_code == 1 && entry.smart_sizing && entry.visible {
                let cooldown_ok = entry
                    .last_display_attempt
                    .map(|t| t.elapsed() >= std::time::Duration::from_millis(1800))
                    .unwrap_or(true);
                if cooldown_ok {
                    let mut rc = Rect::default();
                    if GetClientRect(hwnd, &mut rc) != 0 {
                        let cw = rc.right - rc.left;
                        let ch = rc.bottom - rc.top;
                        if cw >= 640 && ch >= 480 {
                            let ew = even_dim(cw, 640, 8192);
                            let eh = even_dim(ch, 480, 4320);
                            if (ew - entry.last_width).abs() >= 16 || (eh - entry.last_height).abs() >= 16 {
                                entry.last_display_attempt = Some(std::time::Instant::now());
                                if disp_call_update_display(
                                    disp,
                                    ew as u32,
                                    eh as u32,
                                    entry.last_bounds.scale_factor,
                                ) {
                                    entry.last_width = ew;
                                    entry.last_height = eh;
                                }
                            }
                        }
                    }
                }
            }

            let reason = if conn_code == 0 {
                match disp_get_variant(disp, "ExtendedDisconnectReason") {
                    Ok(mut v) => {
                        let r = v.as_i32();
                        let _ = VariantClear(&mut v);
                        r
                    }
                    Err(_) => None,
                }
            } else {
                None
            };
            let error_message = reason.and_then(describe_extended_disconnect_reason);
            let state = match conn_code {
                1 => "connected",
                2 => "connecting",
                _ => "disconnected",
            };
            EmbeddedRdpStatus {
                active: conn_code != 0,
                state: state.to_string(),
                disconnect_reason: reason,
                error_message,
            }
        }
    }

    fn crc32_ieee(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xFFFF_FFFF;
        for &byte in data {
            crc ^= byte as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    fn png_append_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(payload);
        let mut crc_buf = Vec::with_capacity(4 + payload.len());
        crc_buf.extend_from_slice(chunk_type);
        crc_buf.extend_from_slice(payload);
        out.extend_from_slice(&crc32_ieee(&crc_buf).to_be_bytes());
    }

    pub fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;

        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|v| v.checked_mul(4))
            .ok_or_else(|| "PNG image dimensions overflow".to_string())?;
        if rgba.len() != expected {
            return Err("Invalid RGBA buffer length for PNG encoding".to_string());
        }

        let stride = (width as usize) * 4;
        let mut raw_scanlines = Vec::with_capacity((stride + 1) * (height as usize));
        for row in 0..(height as usize) {
            raw_scanlines.push(0u8); // Filter type 0 (None)
            let start = row * stride;
            raw_scanlines.extend_from_slice(&rgba[start..start + stride]);
        }

        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder
            .write_all(&raw_scanlines)
            .map_err(|e| format!("PNG deflate failed: {}", e))?;
        let compressed = encoder
            .finish()
            .map_err(|e| format!("PNG deflate finish failed: {}", e))?;

        let mut png = Vec::with_capacity(compressed.len() + 64);
        png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]); // PNG signature

        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.push(8); // Bit depth
        ihdr.push(6); // Color type: RGBA
        ihdr.push(0); // Compression method
        ihdr.push(0); // Filter method
        ihdr.push(0); // Interlace method
        png_append_chunk(&mut png, b"IHDR", &ihdr);
        png_append_chunk(&mut png, b"IDAT", &compressed);
        png_append_chunk(&mut png, b"IEND", &[]);
        Ok(png)
    }

    /// Captures the live Embedded RDP host viewport on the Win32 UI thread as a PNG data URL.
    pub fn capture_screenshot_on_main_thread(entry: &EmbeddedRdpEntry) -> Result<String, String> {
        const PW_CLIENTONLY: u32 = 0x0000_0001;
        const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;
        const SRCCOPY: u32 = 0x00CC_0020;
        const DIB_RGB_COLORS: u32 = 0;

        unsafe {
            let hwnd = entry.host_hwnd as Hwnd;
            if hwnd.is_null() || IsWindow(hwnd) == 0 {
                return Err("Embedded RDP window is not active".to_string());
            }
            let mut rc = Rect::default();
            if GetClientRect(hwnd, &mut rc) == 0 {
                return Err("Failed reading RDP viewport dimensions".to_string());
            }
            let w = rc.right - rc.left;
            let h = rc.bottom - rc.top;
            if w <= 0 || h <= 0 {
                return Err("RDP viewport has zero size".to_string());
            }

            let screen_dc = GetDC(ptr::null_mut());
            if screen_dc.is_null() {
                return Err("Failed acquiring Win32 screen DC".to_string());
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                ReleaseDC(ptr::null_mut(), screen_dc);
                return Err("Failed creating memory DC for RDP capture".to_string());
            }
            let hbm = CreateCompatibleBitmap(screen_dc, w, h);
            if hbm.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(ptr::null_mut(), screen_dc);
                return Err("Failed allocating capture bitmap".to_string());
            }
            let old_obj = SelectObject(mem_dc, hbm);

            let mut bmi = BitmapInfo {
                bmi_header: BitmapInfoHeader {
                    bi_size: std::mem::size_of::<BitmapInfoHeader>() as u32,
                    bi_width: w,
                    bi_height: -h, // Top-down DIB
                    bi_planes: 1,
                    bi_bit_count: 32,
                    bi_compression: 0, // BI_RGB
                    bi_size_image: 0,
                    bi_x_pels_per_meter: 0,
                    bi_y_pels_per_meter: 0,
                    bi_clr_used: 0,
                    bi_clr_important: 0,
                },
                bmi_colors: [0],
            };

            let mut bgra = vec![0u8; (w as usize) * (h as usize) * 4];
            let mut captured = false;

            // Attempt 1: PrintWindow with full DWM content rendering (works even if partially occluded)
            if PrintWindow(hwnd, mem_dc, PW_CLIENTONLY | PW_RENDERFULLCONTENT) != 0 {
                if GetDIBits(
                    mem_dc,
                    hbm,
                    0,
                    h as u32,
                    bgra.as_mut_ptr() as *mut c_void,
                    &mut bmi,
                    DIB_RGB_COLORS,
                ) > 0
                {
                    let non_black = bgra
                        .chunks_exact(4)
                        .step_by(17)
                        .any(|px| px[0] != 0 || px[1] != 0 || px[2] != 0);
                    if non_black {
                        captured = true;
                    }
                }
            }

            // Attempt 2: Direct screen BitBlt at host_hwnd client coordinates (handles hardware-accelerated MsTscAx)
            if !captured && IsWindowVisible(hwnd) != 0 {
                let mut origin = Point { x: 0, y: 0 };
                if ClientToScreen(hwnd, &mut origin) != 0 {
                    if BitBlt(mem_dc, 0, 0, w, h, screen_dc, origin.x, origin.y, SRCCOPY) != 0 {
                        if GetDIBits(
                            mem_dc,
                            hbm,
                            0,
                            h as u32,
                            bgra.as_mut_ptr() as *mut c_void,
                            &mut bmi,
                            DIB_RGB_COLORS,
                        ) > 0
                        {
                            captured = true;
                        }
                    }
                }
            }

            SelectObject(mem_dc, old_obj);
            DeleteObject(hbm);
            DeleteDC(mem_dc);
            ReleaseDC(ptr::null_mut(), screen_dc);

            if !captured {
                return Err("Failed capturing embedded RDP surface".to_string());
            }

            // Convert BGRA -> opaque RGBA
            for px in bgra.chunks_exact_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }

            let png_bytes = encode_rgba_to_png(w as u32, h as u32, &bgra)?;
            use base64::Engine;
            let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
            Ok(format!("data:image/png;base64,{}", b64))
        }
    }

    pub fn destroy_on_main_thread(entry: EmbeddedRdpEntry) {
        unsafe {
            if entry.control_disp != 0 {
                let disp = entry.control_disp as *mut IDispatch;
                let should_disconnect = match disp_get_variant(disp, "Connected") {
                    Ok(mut v) => {
                        let code = v.as_i32().unwrap_or(0);
                        let _ = VariantClear(&mut v);
                        code != 0
                    }
                    Err(_) => false,
                };
                if should_disconnect {
                    let _ = disp_call_noargs(disp, "Disconnect");
                }
            }
            // Destroy host HWND while COM interface refs are still alive so CAxHostWindow deactivates cleanly
            let hwnd = entry.host_hwnd as Hwnd;
            if !hwnd.is_null() && IsWindow(hwnd) != 0 {
                ShowWindow(hwnd, SW_HIDE);
                SetWindowPos(hwnd, ptr::null_mut(), 0, 0, 0, 0, SWP_NOZORDER | SWP_NOACTIVATE);
                DestroyWindow(hwnd);
            }
            if entry.control_disp != 0 {
                release_unk(entry.control_disp as *mut c_void);
            }
            if entry.container_unk != 0 {
                release_unk(entry.container_unk as *mut c_void);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn test_embedded_rdp_activex_instantiate_and_teardown() {
            const GW_CHILD: u32 = 5;
            let (atl_init, atl_create_ex) = resolve_atl().expect("atl.dll must resolve");
            unsafe {
                let _ = OleInitialize(ptr::null_mut());
                atl_init();

                let owner_cls = to_wide("STATIC");
                let title = to_wide("rdp_test_owner");
                let owner_hwnd = CreateWindowExW(
                    0,
                    owner_cls.as_ptr(),
                    title.as_ptr(),
                    0, // hidden top-level owner window
                    100,
                    100,
                    1000,
                    700,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                );
                assert!(!owner_hwnd.is_null(), "owner HWND must be created");

                let host_cls = ensure_host_window_class();
                let h_inst = GetModuleHandleW(ptr::null());
                let empty = to_wide("");
                let host_hwnd = CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    host_cls.as_ptr(),
                    empty.as_ptr(),
                    WS_POPUP | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                    100,
                    100,
                    800,
                    600,
                    owner_hwnd,
                    ptr::null_mut(),
                    h_inst,
                    ptr::null_mut(),
                );
                assert!(!host_hwnd.is_null(), "owned WS_POPUP host HWND must be created");

                let clsid_w = to_wide("{8B918B82-7985-4C24-89DF-C33AD2BBFBCD}");
                let mut container_unk: *mut c_void = ptr::null_mut();
                let mut control_unk: *mut c_void = ptr::null_mut();
                let hr = atl_create_ex(
                    clsid_w.as_ptr(),
                    host_hwnd,
                    ptr::null_mut(),
                    &mut container_unk,
                    &mut control_unk,
                    &GUID_NULL,
                    ptr::null_mut(),
                );
                assert!(hr >= 0, "AtlAxCreateControlEx failed with hr=0x{:08X}", hr as u32);
                assert!(!control_unk.is_null(), "control_unk must not be null");

                // Verify MsTscAx actually created its inner rendering child window with full client size
                let child = GetWindow(host_hwnd, GW_CHILD);
                assert!(!child.is_null(), "MsTscAx must create an inner child rendering HWND");
                let mut child_rc = Rect::default();
                assert!(GetClientRect(child, &mut child_rc) != 0);
                assert_eq!(child_rc.right - child_rc.left, 800, "child width must match host");
                assert_eq!(child_rc.bottom - child_rc.top, 600, "child height must match host");

                let mut disp_ptr: *mut c_void = ptr::null_mut();
                let unk = control_unk as *mut IUnknown;
                let qhr = ((*(*unk).vtbl).query_interface)(control_unk, &IID_IDISPATCH, &mut disp_ptr);
                release_unk(control_unk);
                assert!(qhr >= 0 && !disp_ptr.is_null(), "IDispatch query failed");

                let disp = disp_ptr as *mut IDispatch;
                disp_put_variant(disp, "Server", Variant::from_str("127.0.0.1"))
                    .expect("set Server property");
                disp_put_variant(disp, "DesktopWidth", Variant::from_i32(1280))
                    .expect("set DesktopWidth");
                disp_put_variant(disp, "DesktopHeight", Variant::from_i32(720))
                    .expect("set DesktopHeight");

                let mut adv = disp_get_variant(disp, "AdvancedSettings9")
                    .expect("get AdvancedSettings9");
                let adv_disp = adv.as_dispatch().expect("AdvancedSettings9 dispatch");
                disp_put_variant(adv_disp, "RDPPort", Variant::from_i32(3389))
                    .expect("set RDPPort");
                disp_put_variant(adv_disp, "EnableCredSspSupport", Variant::from_bool(true))
                    .expect("set EnableCredSspSupport");
                disp_put_variant(adv_disp, "NegotiateSecurityLayer", Variant::from_bool(true))
                    .expect("set NegotiateSecurityLayer");
                disp_put_variant(adv_disp, "AuthenticationLevel", Variant::from_i32(0))
                    .expect("set AuthenticationLevel");
                disp_put_variant(adv_disp, "SmartSizing", Variant::from_bool(true))
                    .expect("set SmartSizing");
                disp_put_variant(adv_disp, "ClearTextPassword", Variant::from_str("test_pass"))
                    .expect("set ClearTextPassword");
                let _ = VariantClear(&mut adv);

                let mut sec = disp_get_variant(disp, "SecuredSettings3")
                    .or_else(|_| disp_get_variant(disp, "SecuredSettings2"))
                    .expect("get SecuredSettings");
                let sec_disp = sec.as_dispatch().expect("SecuredSettings dispatch");
                disp_put_variant(sec_disp, "AudioRedirectionMode", Variant::from_i32(0))
                    .expect("set AudioRedirectionMode");
                let _ = VariantClear(&mut sec);

                let mut entry = EmbeddedRdpEntry {
                    owner_hwnd: owner_hwnd as usize,
                    host_hwnd: host_hwnd as usize,
                    control_disp: disp_ptr as usize,
                    container_unk: container_unk as usize,
                    smart_sizing: true,
                    last_bounds: RdpViewportBounds { x: 0, y: 0, width: 800, height: 600, scale_factor: Some(100) },
                    visible: false,
                    last_width: 800,
                    last_height: 600,
                    last_display_attempt: None,
                    _tunnel: None,
                };
                let status = query_status_on_main_thread(&mut entry);
                assert_eq!(status.state, "disconnected");

                // Verify pure-Rust PNG encoder produces valid PNG header
                let sample_png = encode_rgba_to_png(2, 2, &[255u8; 16]).expect("encode PNG");
                assert_eq!(&sample_png[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);

                destroy_on_main_thread(entry);
                DestroyWindow(owner_hwnd);
            }
        }
    }
}

#[derive(Clone, Default)]
pub struct EmbeddedRdpManager {
    #[cfg(target_os = "windows")]
    sessions: Arc<Mutex<HashMap<String, win_impl::EmbeddedRdpEntry>>>,
    #[cfg(not(target_os = "windows"))]
    _marker: Arc<Mutex<HashMap<String, ()>>>,
}

impl EmbeddedRdpManager {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(target_os = "windows")]
    pub fn close_session_on_window(&self, window: &WebviewWindow, session_id: &str) {
        let entry_opt = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(session_id)
        };
        if let Some(entry) = entry_opt {
            let _ = window.run_on_main_thread(move || {
                win_impl::destroy_on_main_thread(entry);
            });
        }
    }

    #[cfg(target_os = "windows")]
    pub fn sync_owner_window_geometry(&self, window: &Window) {
        let sessions_arc = Arc::clone(&self.sessions);
        let owner_hwnd = window.hwnd().map(|h| h.0 as usize).unwrap_or(0);
        if owner_hwnd == 0 {
            return;
        }
        let _ = window.run_on_main_thread(move || {
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            for entry in guard.values_mut() {
                if entry.owner_hwnd == owner_hwnd {
                    win_impl::sync_geometry_on_main_thread(entry);
                }
            }
        });
    }

    #[cfg(target_os = "windows")]
    pub fn close_all_on_window(&self, window: &Window) {
        let entries: Vec<win_impl::EmbeddedRdpEntry> = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, v)| v).collect()
        };
        if !entries.is_empty() {
            let _ = window.run_on_main_thread(move || {
                for entry in entries {
                    win_impl::destroy_on_main_thread(entry);
                }
            });
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn close_session_on_window(&self, _window: &WebviewWindow, _session_id: &str) {}

    #[cfg(not(target_os = "windows"))]
    pub fn sync_owner_window_geometry(&self, _window: &Window) {}

    #[cfg(not(target_os = "windows"))]
    pub fn close_all_on_window(&self, _window: &Window) {}
}

#[tauri::command]
pub async fn connect_embedded_rdp(
    window: WebviewWindow,
    state: State<'_, EmbeddedRdpManager>,
    options: RdpLaunchOptions,
    bounds: RdpViewportBounds,
) -> Result<EmbeddedRdpConnectResult, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state, options, bounds);
        return Err("EMBEDDED_RDP_UNSUPPORTED: Native in-tab RDP embedding requires Windows (mstscax.dll)".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        let host_trimmed = options.host.trim().to_string();
        if host_trimmed.is_empty() {
            return Err("RDP host cannot be empty".to_string());
        }

        // Tear down any prior embedded instance for this session first
        state.close_session_on_window(&window, &options.session_id);

        // Establish optional SSH Bastion Jump Host local TCP forwarder off the UI thread
        let jump_otp = resolve_jump_host_otp(
            window.app_handle(),
            options.jump_host_totp_entry_id.as_deref(),
        );
        let opts_for_tunnel = options.clone();
        let (target_host, target_port, via_tunnel, tunnel) = tokio::task::spawn_blocking(move || {
            if let Some(jh) = opts_for_tunnel
                .jump_host
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let tun = SshPortTunnel::establish_with_otp(
                    jh,
                    &host_trimmed,
                    opts_for_tunnel.port,
                    opts_for_tunnel.jump_host_password.as_deref(),
                    opts_for_tunnel.ssh_key_path.as_deref(),
                    jump_otp.as_deref(),
                )?;
                let lp = tun.local_port;
                Ok::<_, String>(("127.0.0.1".to_string(), lp, true, Some(tun)))
            } else {
                Ok::<_, String>((host_trimmed, opts_for_tunnel.port, false, None))
            }
        })
        .await
        .map_err(|e| format!("RDP tunnel task failed: {}", e))??;

        let parent_hwnd = window
            .hwnd()
            .map_err(|e| format!("Failed retrieving main window handle: {}", e))?
            .0 as usize;

        let local_endpoint = format!("{}:{}", target_host, target_port);
        let session_id = options.session_id.clone();
        let sessions_arc = Arc::clone(&state.sessions);
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();

        window
            .run_on_main_thread(move || {
                let res = win_impl::create_and_connect_on_main_thread(
                    parent_hwnd,
                    &target_host,
                    target_port,
                    &options,
                    bounds,
                    tunnel,
                );
                match res {
                    Ok((entry, engine_name)) => {
                        let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(old) = guard.insert(session_id, entry) {
                            win_impl::destroy_on_main_thread(old);
                        }
                        let _ = tx.send(Ok(engine_name));
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e));
                    }
                }
            })
            .map_err(|e| format!("Failed scheduling embedded RDP on UI thread: {}", e))?;

        let engine = rx
            .await
            .map_err(|_| "Embedded RDP initialization channel closed unexpectedly".to_string())??;

        Ok(EmbeddedRdpConnectResult {
            embedded: true,
            engine,
            via_tunnel,
            local_endpoint,
        })
    }
}

#[tauri::command]
pub async fn update_embedded_rdp_bounds(
    window: WebviewWindow,
    state: State<'_, EmbeddedRdpManager>,
    session_id: String,
    bounds: RdpViewportBounds,
    visible: bool,
    apply_display: Option<bool>,
    force_display: Option<bool>,
) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state, session_id, bounds, visible, apply_display, force_display);
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        let sessions_arc = Arc::clone(&state.sessions);
        let apply = apply_display.unwrap_or(false);
        let force = force_display.unwrap_or(false);
        let _ = window.run_on_main_thread(move || {
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = guard.get_mut(&session_id) {
                win_impl::update_bounds_on_main_thread(entry, bounds, visible, apply, force);
            }
        });
        Ok(())
    }
}

#[tauri::command]
pub async fn capture_embedded_rdp_screenshot(
    window: WebviewWindow,
    state: State<'_, EmbeddedRdpManager>,
    session_id: String,
) -> Result<String, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state, session_id);
        return Err("Embedded RDP screenshot is only available on Windows".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        let sessions_arc = Arc::clone(&state.sessions);
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
        window
            .run_on_main_thread(move || {
                let guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
                let res = match guard.get(&session_id) {
                    Some(entry) => win_impl::capture_screenshot_on_main_thread(entry),
                    None => Err("Embedded RDP session is not active".to_string()),
                };
                let _ = tx.send(res);
            })
            .map_err(|e| format!("Failed scheduling RDP screenshot on UI thread: {}", e))?;
        rx.await
            .map_err(|_| "RDP screenshot channel closed unexpectedly".to_string())?
    }
}

#[tauri::command]
pub async fn disconnect_embedded_rdp(
    window: WebviewWindow,
    state: State<'_, EmbeddedRdpManager>,
    session_id: String,
) -> Result<(), String> {
    state.close_session_on_window(&window, &session_id);
    Ok(())
}

#[tauri::command]
pub async fn check_embedded_rdp_status(
    window: WebviewWindow,
    state: State<'_, EmbeddedRdpManager>,
    session_id: String,
) -> Result<EmbeddedRdpStatus, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state, session_id);
        return Ok(EmbeddedRdpStatus {
            active: false,
            state: "disconnected".to_string(),
            disconnect_reason: None,
            error_message: None,
        });
    }

    #[cfg(target_os = "windows")]
    {
        let sessions_arc = Arc::clone(&state.sessions);
        let (tx, rx) = tokio::sync::oneshot::channel::<EmbeddedRdpStatus>();
        let _ = window.run_on_main_thread(move || {
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            let st = match guard.get_mut(&session_id) {
                Some(entry) => win_impl::query_status_on_main_thread(entry),
                None => EmbeddedRdpStatus {
                    active: false,
                    state: "disconnected".to_string(),
                    disconnect_reason: None,
                    error_message: None,
                },
            };
            let _ = tx.send(st);
        });
        rx.await
            .map_err(|_| "Failed reading embedded RDP status".to_string())
    }
}
