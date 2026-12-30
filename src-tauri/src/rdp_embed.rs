//! Native In-Tab Embedded RDP Engine (Windows MsTscAx / mstscax.dll + atl.dll).
//!
//! Hosts Microsoft's built-in RDP ActiveX Client Control inside a true Win32 `WS_CHILD`
//! window directly parented to the Tauri top-level `HWND` (matching `mstsc.exe` and
//! `MobaXterm`). A matching `SetWindowRgn` cutout on the sibling `WRY_WEBVIEW` container
//! lets the native RDP surface composite cleanly above WebView2's DirectComposition swapchain
//! while keeping top-level window activation, focus, drag/resize tracking, and kernel-level
//! `RIDEV_NOHOTKEYS` + `WH_KEYBOARD_LL` + `SendKeys` (`Win`, `Win+R`, `Win+E`, `Alt+Tab`) clean.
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

    const WS_CHILD: u32 = 0x4000_0000;
    const WS_CLIPSIBLINGS: u32 = 0x0400_0000;
    const WS_CLIPCHILDREN: u32 = 0x0200_0000;
    const GWL_STYLE: i32 = -16;
    const GWLP_WNDPROC: i32 = -4;
    const GA_ROOT: u32 = 2;
    const GW_HWNDNEXT: u32 = 2;
    const GW_CHILD: u32 = 5;
    const RGN_DIFF: i32 = 4;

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
    struct GuiThreadInfo {
        cb_size: u32,
        flags: u32,
        hwnd_active: Hwnd,
        hwnd_focus: Hwnd,
        hwnd_capture: Hwnd,
        hwnd_menu_owner: Hwnd,
        hwnd_move_size: Hwnd,
        hwnd_caret: Hwnd,
        rc_caret: Rect,
    }

    impl Default for GuiThreadInfo {
        fn default() -> Self {
            Self {
                cb_size: std::mem::size_of::<Self>() as u32,
                flags: 0,
                hwnd_active: ptr::null_mut(),
                hwnd_focus: ptr::null_mut(),
                hwnd_capture: ptr::null_mut(),
                hwnd_menu_owner: ptr::null_mut(),
                hwnd_move_size: ptr::null_mut(),
                hwnd_caret: ptr::null_mut(),
                rc_caret: Rect::default(),
            }
        }
    }

    #[repr(C)]
    struct RawInputDevice {
        us_usage_page: u16,
        us_usage: u16,
        dw_flags: u32,
        hwnd_target: Hwnd,
    }

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct RawInputHeader {
        dw_type: u32,
        dw_size: u32,
        h_device: *mut c_void,
        w_param: usize,
    }

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct RawKeyboard {
        make_code: u16,
        flags: u16,
        reserved: u16,
        vkey: u16,
        message: u32,
        extra_information: u32,
    }

    #[repr(C)]
    struct RawInputKeyboardBuf {
        header: RawInputHeader,
        keyboard: RawKeyboard,
        _pad: [u8; 16],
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

    /// Base IMsRdpClientNonScriptable interface (`{2F079C4C-87B2-4AFD-97AB-20CDB43038AE}`).
    /// Always query the base interface rather than versioned descendants for SendKeys reliability.
    const IID_IMSRDPCLIENTNONSCRIPTABLE: Guid = Guid {
        data1: 0x2F07_9C4C,
        data2: 0x87B2,
        data3: 0x4AFD,
        data4: [0x97, 0xAB, 0x20, 0xCD, 0xB4, 0x30, 0x38, 0xAE],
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

    /// COM vtable layout for `IMsRdpClientNonScriptable` (inherits `IUnknown` -> `IMsTscNonScriptable`).
    /// Verified directly against Windows `mstscax.dll` TypeLib:
    /// `slot 14: SendKeys(VT_I4 numKeys, PTR->VT_BOOL pbArrayKeyUp, PTR->VT_I4 plKeyData)`.
    /// `VT_BOOL` is COM `VARIANT_BOOL` (`i16`: `0` = `VARIANT_FALSE` key down, `-1` = `VARIANT_TRUE` key up),
    /// matching Microsoft's Sysinternals `RDCMan` (`fixed short keyUp[20]`).
    #[repr(C)]
    struct IMsRdpClientNonScriptableVtbl {
        base: IUnknownVtbl,
        _tsc_non_scriptable: [*const c_void; 10], // slots 3..=12
        _notify_redirect_device_change: *const c_void, // slot 13
        send_keys: unsafe extern "system" fn(*mut c_void, i32, *const i16, *const i32) -> Hresult, // slot 14
    }

    #[repr(C)]
    struct IMsRdpClientNonScriptable {
        vtbl: *const IMsRdpClientNonScriptableVtbl,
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
        fn ScreenToClient(hwnd: Hwnd, lp_point: *mut Point) -> Bool;
        fn GetClientRect(hwnd: Hwnd, lp_rect: *mut Rect) -> Bool;
        fn GetWindowRect(hwnd: Hwnd, lp_rect: *mut Rect) -> Bool;
        fn MapWindowPoints(hwnd_from: Hwnd, hwnd_to: Hwnd, lp_points: *mut Point, c_points: u32) -> i32;
        fn GetWindowLongW(hwnd: Hwnd, n_index: i32) -> i32;
        fn SetWindowLongW(hwnd: Hwnd, n_index: i32, dw_new_long: i32) -> i32;
        fn SetWindowRgn(hwnd: Hwnd, hrgn: *mut c_void, b_redraw: Bool) -> i32;
        fn GetAncestor(hwnd: Hwnd, ga_flags: u32) -> Hwnd;
        fn InvalidateRect(hwnd: Hwnd, lp_rect: *const Rect, b_erase: Bool) -> Bool;
        fn UpdateWindow(hwnd: Hwnd) -> Bool;
        fn GetWindow(hwnd: Hwnd, u_cmd: u32) -> Hwnd;
        fn GetForegroundWindow() -> Hwnd;
        fn SetForegroundWindow(hwnd: Hwnd) -> Bool;
        fn SetFocus(hwnd: Hwnd) -> Hwnd;
        fn GetCursorPos(lp_point: *mut Point) -> Bool;
        fn GetAsyncKeyState(v_key: i32) -> i16;
        fn CallWindowProcW(
            lp_prev_wnd_func: isize,
            hwnd: Hwnd,
            msg: u32,
            wparam: usize,
            lparam: isize,
        ) -> isize;
        fn SendMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn PostMessageW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> Bool;
        fn GetWindowThreadProcessId(hwnd: Hwnd, lpdw_process_id: *mut u32) -> u32;
        fn GetGUIThreadInfo(id_thread: u32, pgui: *mut GuiThreadInfo) -> Bool;
        fn AttachThreadInput(id_attach: u32, id_attach_to: u32, f_attach: Bool) -> Bool;
        fn EnumChildWindows(
            hwnd_parent: Hwnd,
            lp_enum_func: unsafe extern "system" fn(Hwnd, isize) -> Bool,
            l_param: isize,
        ) -> Bool;
        fn GetClassNameW(hwnd: Hwnd, lp_class_name: *mut u16, n_max_count: i32) -> i32;
        fn GetDC(hwnd: Hwnd) -> *mut c_void;
        fn ReleaseDC(hwnd: Hwnd, hdc: *mut c_void) -> i32;
        fn PrintWindow(hwnd: Hwnd, hdc_blt: *mut c_void, n_flags: u32) -> Bool;
        fn RegisterRawInputDevices(
            p_raw_input_devices: *const RawInputDevice,
            ui_num_devices: u32,
            cb_size: u32,
        ) -> Bool;
        fn GetRawInputData(
            h_raw_input: *mut c_void,
            ui_command: u32,
            p_data: *mut c_void,
            pcb_size: *mut u32,
            cb_size_header: u32,
        ) -> u32;
    }

    #[cfg(target_pointer_width = "64")]
    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetWindowLongPtrW(hwnd: Hwnd, n_index: i32, dw_new_long: isize) -> isize;
    }

    #[cfg(target_pointer_width = "32")]
    #[allow(non_snake_case)]
    #[inline]
    unsafe fn SetWindowLongPtrW(hwnd: Hwnd, n_index: i32, dw_new_long: isize) -> isize {
        unsafe { SetWindowLongW(hwnd, n_index, dw_new_long as i32) as isize }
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

    type SubclassProc =
        unsafe extern "system" fn(Hwnd, u32, usize, isize, usize, usize) -> isize;
    type FnSetWindowSubclass =
        unsafe extern "system" fn(Hwnd, SubclassProc, usize, usize) -> Bool;
    type FnRemoveWindowSubclass =
        unsafe extern "system" fn(Hwnd, SubclassProc, usize) -> Bool;
    type FnDefSubclassProc =
        unsafe extern "system" fn(Hwnd, u32, usize, isize) -> isize;

    struct Comctl32SubclassFns {
        set_window_subclass: FnSetWindowSubclass,
        remove_window_subclass: FnRemoveWindowSubclass,
        def_subclass_proc: FnDefSubclassProc,
    }

    /// Resolves `SetWindowSubclass` / `RemoveWindowSubclass` / `DefSubclassProc` dynamically from
    /// `comctl32.dll` (named exports on ComCtl32 v6, falling back to Win32 ordinals 410/412/413 on
    /// ComCtl32 v5.82 binaries without an SxS v6 manifest such as `cargo test` harnesses).
    fn comctl32_subclass_fns() -> Option<&'static Comctl32SubclassFns> {
        static FNS: std::sync::OnceLock<Option<Comctl32SubclassFns>> = std::sync::OnceLock::new();
        FNS.get_or_init(|| unsafe {
            let dll = to_wide("comctl32.dll");
            let hmod = LoadLibraryW(dll.as_ptr());
            if hmod.is_null() {
                return None;
            }
            let resolve = |name: &'static [u8], ordinal: usize| -> *mut c_void {
                let by_name = GetProcAddress(hmod, name.as_ptr());
                if !by_name.is_null() {
                    by_name
                } else {
                    GetProcAddress(hmod, ordinal as *const u8)
                }
            };
            let set_ptr = resolve(b"SetWindowSubclass\0", 410);
            let rem_ptr = resolve(b"RemoveWindowSubclass\0", 412);
            let def_ptr = resolve(b"DefSubclassProc\0", 413);
            if set_ptr.is_null() || rem_ptr.is_null() || def_ptr.is_null() {
                return None;
            }
            Some(Comctl32SubclassFns {
                set_window_subclass: std::mem::transmute(set_ptr),
                remove_window_subclass: std::mem::transmute(rem_ptr),
                def_subclass_proc: std::mem::transmute(def_ptr),
            })
        })
        .as_ref()
    }

    #[allow(non_snake_case)]
    unsafe fn SetWindowSubclass(
        hwnd: Hwnd,
        pfn_subclass: SubclassProc,
        u_id_subclass: usize,
        dw_ref_data: usize,
    ) -> Bool {
        match comctl32_subclass_fns() {
            Some(fns) => unsafe {
                (fns.set_window_subclass)(hwnd, pfn_subclass, u_id_subclass, dw_ref_data)
            },
            None => 0,
        }
    }

    #[allow(non_snake_case)]
    unsafe fn RemoveWindowSubclass(
        hwnd: Hwnd,
        pfn_subclass: SubclassProc,
        u_id_subclass: usize,
    ) -> Bool {
        match comctl32_subclass_fns() {
            Some(fns) => unsafe {
                (fns.remove_window_subclass)(hwnd, pfn_subclass, u_id_subclass)
            },
            None => 0,
        }
    }

    #[allow(non_snake_case)]
    unsafe fn DefSubclassProc(hwnd: Hwnd, u_msg: u32, wparam: usize, lparam: isize) -> isize {
        match comctl32_subclass_fns() {
            Some(fns) => unsafe { (fns.def_subclass_proc)(hwnd, u_msg, wparam, lparam) },
            None => unsafe { DefWindowProcW(hwnd, u_msg, wparam, lparam) },
        }
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn GetStockObject(i: i32) -> *mut c_void;
        fn CreateCompatibleDC(hdc: *mut c_void) -> *mut c_void;
        fn DeleteDC(hdc: *mut c_void) -> Bool;
        fn CreateCompatibleBitmap(hdc: *mut c_void, cx: i32, cy: i32) -> *mut c_void;
        fn SelectObject(hdc: *mut c_void, h: *mut c_void) -> *mut c_void;
        fn DeleteObject(ho: *mut c_void) -> Bool;
        fn CreateRectRgn(x1: i32, y1: i32, x2: i32, y2: i32) -> *mut c_void;
        fn CombineRgn(
            hrgn_dst: *mut c_void,
            hrgn_src1: *mut c_void,
            hrgn_src2: *mut c_void,
            i_mode: i32,
        ) -> i32;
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
        fn GetCurrentThreadId() -> u32;
        fn GetCurrentProcessId() -> u32;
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
        pub hook_rearmed_on_connect: bool,
        pub _tunnel: Option<SshPortTunnel>,
    }

    const RDP_HOST_CLASS_NAME: &str = "AtermioRdpHost";
    const WM_ACTIVATE: u32 = 0x0006;
    const WM_SETFOCUS: u32 = 0x0007;
    const WM_KILLFOCUS: u32 = 0x0008;
    const WM_MOUSEACTIVATE: u32 = 0x0021;
    const WM_NCDESTROY: u32 = 0x0082;
    const WM_INPUT: u32 = 0x00FF;
    const WM_KEYDOWN: u32 = 0x0100;
    const WM_KEYUP: u32 = 0x0101;
    const WM_CHAR: u32 = 0x0102;
    const WM_DEADCHAR: u32 = 0x0103;
    const WM_SYSKEYDOWN: u32 = 0x0104;
    const WM_SYSKEYUP: u32 = 0x0105;
    const WM_SYSCHAR: u32 = 0x0106;
    const WM_SYSDEADCHAR: u32 = 0x0107;
    const WM_PARENTNOTIFY: u32 = 0x0210;
    const WM_LBUTTONDOWN: u32 = 0x0201;
    const WM_RBUTTONDOWN: u32 = 0x0204;
    const WM_MBUTTONDOWN: u32 = 0x0207;
    const WM_XBUTTONDOWN: u32 = 0x020B;
    const WA_INACTIVE: usize = 0;
    const VK_LBUTTON: i32 = 0x01;
    const VK_RBUTTON: i32 = 0x02;
    const VK_CONTROL_I32: i32 = 0x11;
    const VK_MENU_I32: i32 = 0x12;
    const VK_LWIN_I32: i32 = 0x5B;
    const VK_RWIN_I32: i32 = 0x5C;
    const HID_USAGE_PAGE_GENERIC: u16 = 0x01;
    const HID_USAGE_GENERIC_KEYBOARD: u16 = 0x06;
    const RIDEV_REMOVE: u32 = 0x0000_0001;
    const RIDEV_NOHOTKEYS: u32 = 0x0000_0200;
    const RID_INPUT: u32 = 0x1000_0003;
    const RIM_TYPEKEYBOARD: u32 = 1;
    const RI_KEY_BREAK: u16 = 0x0001;
    const RI_KEY_E0: u16 = 0x0002;
    const RI_KEY_E1: u16 = 0x0004;
    const ATERMIO_OWNER_RDP_SUBCLASS_ID: usize = 0x4154_5244; // "ATRD"
    const MAX_IH_SUBCLASS_SLOTS: usize = 16;

    static RAW_INPUT_NOHOTKEYS_OWNER: std::sync::OnceLock<Mutex<usize>> =
        std::sync::OnceLock::new();

    /// Lock-free `GWLP_WNDPROC` subclass table for `mstscax.dll`'s `IHWindowClass` child HWNDs
    /// (`ih_hwnd -> orig_wndproc`), accessed from `ih_tid` without locking so `Win+<key>` chord
    /// characters (`r` / `e`) are swallowed directly at `IHWindowClass::WndProc`.
    static IH_SUBCLASS_HWNDS: [std::sync::atomic::AtomicUsize; MAX_IH_SUBCLASS_SLOTS] = {
        const ZERO: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        [ZERO; MAX_IH_SUBCLASS_SLOTS]
    };
    static IH_SUBCLASS_ORIG_PROCS: [std::sync::atomic::AtomicIsize; MAX_IH_SUBCLASS_SLOTS] = {
        const ZERO: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);
        [ZERO; MAX_IH_SUBCLASS_SLOTS]
    };
    static IH_SUBCLASS_HOST_OWNERS: [std::sync::atomic::AtomicUsize; MAX_IH_SUBCLASS_SLOTS] = {
        const ZERO: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        [ZERO; MAX_IH_SUBCLASS_SLOTS]
    };

    static SUBCLASS_ORIG_PROCS: std::sync::OnceLock<Mutex<HashMap<usize, isize>>> =
        std::sync::OnceLock::new();

    static OWNER_SUBCLASS_INSTALLED: std::sync::OnceLock<Mutex<std::collections::HashSet<usize>>> =
        std::sync::OnceLock::new();

    /// Tracks which `WS_CHILD` `AtermioRdpHost` currently owns keyboard focus inside each Tauri
    /// top-level `owner_hwnd`, so `owner_rdp_focus_subclass_proc` prevents `wry`'s WebView2
    /// `WM_SETFOCUS -> MoveFocus(PROGRAMMATIC)` subclass from stealing focus away from RDP.
    static RDP_FOCUS_OWNERS: std::sync::OnceLock<Mutex<HashMap<usize, usize>>> =
        std::sync::OnceLock::new();

    #[derive(Clone, PartialEq, Eq)]
    struct CutoutCacheEntry {
        wry_w: i32,
        wry_h: i32,
        holes: Vec<(i32, i32, i32, i32)>,
    }

    static WEBVIEW_CUTOUT_CACHE: std::sync::OnceLock<Mutex<HashMap<usize, CutoutCacheEntry>>> =
        std::sync::OnceLock::new();

    fn subclass_orig_procs() -> &'static Mutex<HashMap<usize, isize>> {
        SUBCLASS_ORIG_PROCS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn owner_subclass_installed() -> &'static Mutex<std::collections::HashSet<usize>> {
        OWNER_SUBCLASS_INSTALLED.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
    }

    fn rdp_focus_owners() -> &'static Mutex<HashMap<usize, usize>> {
        RDP_FOCUS_OWNERS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn raw_input_nohotkeys_owner() -> &'static Mutex<usize> {
        RAW_INPUT_NOHOTKEYS_OWNER.get_or_init(|| Mutex::new(0))
    }

    fn find_ih_orig_wndproc(ih_hwnd_key: usize) -> isize {
        use std::sync::atomic::Ordering;
        for idx in 0..MAX_IH_SUBCLASS_SLOTS {
            if IH_SUBCLASS_HWNDS[idx].load(Ordering::Acquire) == ih_hwnd_key {
                return IH_SUBCLASS_ORIG_PROCS[idx].load(Ordering::Acquire);
            }
        }
        0
    }

    /// Direct `GWLP_WNDPROC` subclass installed on `mstscax.dll`'s `IHWindowClass` child window.
    /// Unlike `SetWindowsHookExW(WH_GETMESSAGE)` (which endpoint anti-hook drivers can skip on
    /// `IHWindowClass`), direct `WndProc` replacement in our own process unconditionally swallows
    /// duplicate legacy `WM_KEYDOWN`/`WM_CHAR`/`WM_KEYUP` messages belonging to `WM_INPUT`
    /// `Win+<key>` chords (`Win+R`, `Win+E`), preventing trailing `'r'`/`'e'` letter leaks.
    unsafe extern "system" fn ih_wnd_subclass_proc(
        hwnd: Hwnd,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        use std::sync::atomic::Ordering;
        let hwnd_key = hwnd as usize;
        let orig_proc = find_ih_orig_wndproc(hwnd_key);

        // While Win32 focus is momentarily parked on WebView2 during an active `Alt` hold inside
        // Embedded RDP (so `WH_KEYBOARD_LL` can intercept `Alt+Tab` / `Alt+<key>`), suppress
        // `WM_KILLFOCUS` on `IHWindowClass` so `mstscax.dll` keeps `m_bHasFocus = TRUE`, accepts
        // `IMsRdpClientNonScriptable::SendKeys` on the first call without bouncing focus, and does
        // not prematurely release remote `Alt` between repeated `Alt + Tab + Tab` taps.
        if msg == WM_KILLFOCUS && crate::remote_key_hook::get_rdp_alt_focus_parked() != 0 {
            #[cfg(debug_assertions)]
            crate::write_debug_log(format!(
                "[RDP IH_SUBCLASS] suppressed WM_KILLFOCUS during Alt park ih=0x{:X}",
                hwnd_key
            ));
            return 0;
        }

        if matches!(
            msg,
            WM_KEYDOWN
                | WM_KEYUP
                | WM_CHAR
                | WM_DEADCHAR
                | WM_SYSKEYDOWN
                | WM_SYSKEYUP
                | WM_SYSCHAR
                | WM_SYSDEADCHAR
        ) && crate::remote_key_hook::should_swallow_rdp_legacy_key_msg(msg, wparam, lparam)
        {
            #[cfg(debug_assertions)]
            crate::write_debug_log(format!(
                "[RDP IH_SUBCLASS] swallowed msg=0x{:X} wparam=0x{:X} lparam=0x{:X}",
                msg, wparam, lparam
            ));
            return 0;
        }

        if msg == WM_NCDESTROY {
            for idx in 0..MAX_IH_SUBCLASS_SLOTS {
                if IH_SUBCLASS_HWNDS[idx]
                    .compare_exchange(hwnd_key, 0, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
                {
                    let prev = IH_SUBCLASS_ORIG_PROCS[idx].swap(0, Ordering::AcqRel);
                    IH_SUBCLASS_HOST_OWNERS[idx].store(0, Ordering::Release);
                    if prev != 0 {
                        unsafe {
                            let _ = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, prev);
                        }
                    }
                    break;
                }
            }
        }

        if orig_proc != 0 {
            unsafe { CallWindowProcW(orig_proc, hwnd, msg, wparam, lparam) }
        } else {
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
    }

    unsafe fn ensure_ih_window_subclass(host_hwnd: Hwnd, ih_hwnd: Hwnd) {
        use std::sync::atomic::Ordering;
        let host_key = host_hwnd as usize;
        let ih_key = ih_hwnd as usize;
        if host_key == 0 || ih_key == 0 || unsafe { IsWindow(ih_hwnd) } == 0 {
            return;
        }
        let mut ih_pid: u32 = 0;
        unsafe { GetWindowThreadProcessId(ih_hwnd, &mut ih_pid) };
        if ih_pid != unsafe { GetCurrentProcessId() } {
            return;
        }
        for idx in 0..MAX_IH_SUBCLASS_SLOTS {
            if IH_SUBCLASS_HWNDS[idx].load(Ordering::Acquire) == ih_key {
                return;
            }
        }
        let new_proc = ih_wnd_subclass_proc as *const () as usize as isize;
        for idx in 0..MAX_IH_SUBCLASS_SLOTS {
            if IH_SUBCLASS_HWNDS[idx]
                .compare_exchange(0, ih_key, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                let prev = unsafe { SetWindowLongPtrW(ih_hwnd, GWLP_WNDPROC, new_proc) };
                if prev != 0 && prev != new_proc {
                    IH_SUBCLASS_ORIG_PROCS[idx].store(prev, Ordering::Release);
                    IH_SUBCLASS_HOST_OWNERS[idx].store(host_key, Ordering::Release);
                    crate::write_debug_log(format!(
                        "[RDP IH_SUBCLASS] installed host=0x{:X} ih=0x{:X} orig=0x{:X}",
                        host_key, ih_key, prev as usize
                    ));
                } else {
                    if prev == new_proc {
                        // Already installed
                    }
                    IH_SUBCLASS_HWNDS[idx].store(0, Ordering::Release);
                }
                return;
            }
        }
    }

    unsafe fn remove_ih_window_subclass_for_host(host_hwnd: Hwnd) {
        use std::sync::atomic::Ordering;
        let host_key = host_hwnd as usize;
        if host_key == 0 {
            return;
        }
        for idx in 0..MAX_IH_SUBCLASS_SLOTS {
            if IH_SUBCLASS_HOST_OWNERS[idx].load(Ordering::Acquire) == host_key {
                let ih_key = IH_SUBCLASS_HWNDS[idx].swap(0, Ordering::AcqRel);
                let prev = IH_SUBCLASS_ORIG_PROCS[idx].swap(0, Ordering::AcqRel);
                IH_SUBCLASS_HOST_OWNERS[idx].store(0, Ordering::Release);
                if ih_key != 0 && prev != 0 && unsafe { IsWindow(ih_key as Hwnd) } != 0 {
                    unsafe {
                        let _ = SetWindowLongPtrW(ih_key as Hwnd, GWLP_WNDPROC, prev);
                    }
                    crate::write_debug_log(format!(
                        "[RDP IH_SUBCLASS] removed host=0x{:X} ih=0x{:X}",
                        host_key, ih_key
                    ));
                }
            }
        }
    }

    unsafe fn ensure_ih_window_subclass_for_host(host_hwnd: Hwnd) {
        if host_hwnd.is_null() || unsafe { IsWindow(host_hwnd) } == 0 {
            return;
        }
        let mut search = InputWndSearch {
            ih_hwnd: ptr::null_mut(),
            ui_main_hwnd: ptr::null_mut(),
            atl_hwnd: ptr::null_mut(),
            last_child: ptr::null_mut(),
        };
        unsafe {
            let _ = EnumChildWindows(
                host_hwnd,
                find_rdp_input_child_cb,
                &mut search as *mut InputWndSearch as isize,
            );
            if !search.ih_hwnd.is_null() {
                ensure_ih_window_subclass(host_hwnd, search.ih_hwnd);
            }
        }
    }

    /// Parks Win32 keyboard focus onto WebView2 (`Chrome_WidgetWin_1`) AND temporarily suspends
    /// `RIDEV_NOHOTKEYS` on `owner_hwnd` strictly while the user physically holds `Alt` inside
    /// Embedded RDP.
    ///
    /// Why both steps are required on Windows 11 24H2/25H2:
    /// 1. While `RegisterRawInputDevices(KEYBOARD, RIDEV_NOHOTKEYS, owner_hwnd)` is registered on
    ///    the foreground window, `win32kfull.sys` bypasses `WH_KEYBOARD_LL` for `owner_hwnd` even
    ///    after `GetFocus()` moves to `Chrome_WidgetWin_1`. Unregistering `RIDEV_NOHOTKEYS`
    ///    (`RIDEV_REMOVE`) on `Alt` DOWN immediately re-enables `WH_KEYBOARD_LL`.
    /// 2. Moving `SetFocus(owner_hwnd)` -> `wry` `MoveFocus(PROGRAMMATIC)` parks focus on
    ///    `Chrome_WidgetWin_1` while `ih_wnd_subclass_proc` suppresses `WM_KILLFOCUS` on
    ///    `IHWindowClass` so `SendKeys` succeeds on the first call and multi-tap `Alt+Tab+Tab`
    ///    keeps remote `Alt` held.
    /// On `Alt` UP, `restore_focus_after_alt_on_main_thread` immediately re-arms `RIDEV_NOHOTKEYS`
    /// and restores Win32 focus back to `IHWindowClass`.
    unsafe fn park_owner_focus_to_webview_for_alt(owner_hwnd: Hwnd, active_host: usize) {
        if owner_hwnd.is_null() || active_host == 0 {
            return;
        }
        crate::remote_key_hook::set_rdp_alt_focus_parked(active_host);
        sync_owner_raw_keyboard_nohotkeys(owner_hwnd, false);
        let prev_focus = unsafe { SetFocus(owner_hwnd) };
        if prev_focus == owner_hwnd {
            let _ = unsafe { SendMessageW(owner_hwnd as isize, WM_SETFOCUS, 0, 0) };
        }
        #[cfg(debug_assertions)]
        unsafe {
            let mut gti = GuiThreadInfo::default();
            let _ = GetGUIThreadInfo(0, &mut gti);
            crate::write_debug_log(format!(
                "[RDP ALT PARK] owner=0x{:X} host=0x{:X} prev_focus=0x{:X} gti_focus=0x{:X}",
                owner_hwnd as usize,
                active_host,
                prev_focus as usize,
                gti.hwnd_focus as usize
            ));
        }
    }

    unsafe fn flush_ih_killfocus_after_unpark(host_hwnd: usize) {
        let h = host_hwnd as Hwnd;
        if h.is_null() || unsafe { IsWindow(h) } == 0 {
            return;
        }
        let mut search = InputWndSearch {
            ih_hwnd: ptr::null_mut(),
            ui_main_hwnd: ptr::null_mut(),
            atl_hwnd: ptr::null_mut(),
            last_child: ptr::null_mut(),
        };
        unsafe {
            let _ = EnumChildWindows(
                h,
                find_rdp_input_child_cb,
                &mut search as *mut InputWndSearch as isize,
            );
            if !search.ih_hwnd.is_null() && IsWindow(search.ih_hwnd) != 0 {
                let _ = SendMessageW(search.ih_hwnd as isize, WM_KILLFOCUS, 0, 0);
            }
        }
    }

    pub unsafe fn restore_focus_after_alt_on_main_thread(host_hwnd: usize) {
        let _ = crate::remote_key_hook::clear_rdp_alt_focus_parked();
        let h = host_hwnd as Hwnd;
        if !h.is_null() && unsafe { IsWindow(h) } != 0 && unsafe { IsWindowVisible(h) } != 0 {
            let root = unsafe { GetAncestor(h, GA_ROOT) };
            if !root.is_null() {
                if unsafe { GetForegroundWindow() } == root {
                    set_rdp_focus_owner(root, h);
                    unsafe {
                        focus_rdp_input_window(h, false);
                    }
                } else {
                    unsafe {
                        flush_ih_killfocus_after_unpark(host_hwnd);
                    }
                }
            }
        }
    }

    /// Registers or unregisters kernel-level `RIDEV_NOHOTKEYS` keyboard Raw Input on the top-level
    /// Tauri `owner_hwnd` strictly while an embedded RDP viewport owns keyboard focus.
    /// This suppresses local Windows shell hotkeys (`Win` Start Menu, `Win+R`, `Win+E`, `Win+D`)
    /// at the Win32 kernel input layer whenever `owner_hwnd` is foreground, independent of
    /// `WH_KEYBOARD_LL` hook-chain ordering, while leaving `Alt+Tab`, `Ctrl+Alt+Del`, and all
    /// legacy `WM_KEYDOWN`/`WM_CHAR` typing untouched.
    fn sync_owner_raw_keyboard_nohotkeys(owner_hwnd: Hwnd, enable: bool) {
        let owner_key = owner_hwnd as usize;
        if let Ok(mut active) = raw_input_nohotkeys_owner().lock() {
            if enable {
                if owner_key == 0 || *active == owner_key {
                    return;
                }
                let rid = RawInputDevice {
                    us_usage_page: HID_USAGE_PAGE_GENERIC,
                    us_usage: HID_USAGE_GENERIC_KEYBOARD,
                    dw_flags: RIDEV_NOHOTKEYS,
                    hwnd_target: owner_hwnd,
                };
                let ok = unsafe {
                    RegisterRawInputDevices(
                        &rid,
                        1,
                        std::mem::size_of::<RawInputDevice>() as u32,
                    )
                };
                if ok != 0 {
                    *active = owner_key;
                }
                crate::write_debug_log(format!(
                    "[RDP RAWINPUT] register RIDEV_NOHOTKEYS owner=0x{:X} ok={}",
                    owner_key,
                    ok != 0
                ));
            } else {
                if *active == 0 || (owner_key != 0 && *active != owner_key) {
                    return;
                }
                let prev = *active;
                let rid = RawInputDevice {
                    us_usage_page: HID_USAGE_PAGE_GENERIC,
                    us_usage: HID_USAGE_GENERIC_KEYBOARD,
                    dw_flags: RIDEV_REMOVE,
                    hwnd_target: ptr::null_mut(),
                };
                let ok = unsafe {
                    RegisterRawInputDevices(
                        &rid,
                        1,
                        std::mem::size_of::<RawInputDevice>() as u32,
                    )
                };
                *active = 0;
                crate::remote_key_hook::reset_rdp_raw_win_state();
                crate::write_debug_log(format!(
                    "[RDP RAWINPUT] unregister RIDEV_REMOVE prev_owner=0x{:X} ok={}",
                    prev,
                    ok != 0
                ));
            }
        }
    }

    fn set_rdp_focus_owner(owner_hwnd: Hwnd, host_hwnd: Hwnd) {
        if owner_hwnd.is_null() {
            return;
        }
        if let Ok(mut map) = rdp_focus_owners().lock() {
            if host_hwnd.is_null() {
                map.remove(&(owner_hwnd as usize));
            } else {
                map.insert(owner_hwnd as usize, host_hwnd as usize);
            }
        }
        sync_owner_raw_keyboard_nohotkeys(owner_hwnd, !host_hwnd.is_null());
    }

    fn clear_rdp_focus_owner_if_matches(owner_hwnd: Hwnd, host_hwnd: Hwnd) {
        if owner_hwnd.is_null() {
            return;
        }
        let mut cleared = false;
        if let Ok(mut map) = rdp_focus_owners().lock() {
            if map.get(&(owner_hwnd as usize)).copied() == Some(host_hwnd as usize) {
                map.remove(&(owner_hwnd as usize));
                cleared = true;
            }
        }
        if cleared {
            sync_owner_raw_keyboard_nohotkeys(owner_hwnd, false);
        }
    }

    unsafe fn find_visible_rdp_host_at_cursor(owner_hwnd: Hwnd) -> Hwnd {
        if owner_hwnd.is_null() || unsafe { IsWindow(owner_hwnd) } == 0 {
            return ptr::null_mut();
        }
        let mut pt = Point::default();
        if unsafe { GetCursorPos(&mut pt) } == 0 {
            return ptr::null_mut();
        }
        unsafe {
            let mut child = GetWindow(owner_hwnd, GW_CHILD);
            let mut guard = 0usize;
            while !child.is_null() && guard < 128 {
                guard += 1;
                if IsWindowVisible(child) != 0 {
                    let mut buf = [0u16; 64];
                    let len = GetClassNameW(child, buf.as_mut_ptr(), buf.len() as i32);
                    if len > 0 {
                        let cls = String::from_utf16_lossy(&buf[..len as usize]);
                        if cls == RDP_HOST_CLASS_NAME {
                            let mut rc = Rect::default();
                            if GetWindowRect(child, &mut rc) != 0
                                && pt.x >= rc.left
                                && pt.x < rc.right
                                && pt.y >= rc.top
                                && pt.y < rc.bottom
                            {
                                return child;
                            }
                        }
                    }
                }
                child = GetWindow(child, GW_HWNDNEXT);
            }
        }
        ptr::null_mut()
    }

    /// Top-level `Tauri Window` subclass installed ABOVE `wry`'s `parent_subclass_proc` (LIFO).
    /// `wry` unconditionally calls `ICoreWebView2Controller::MoveFocus(PROGRAMMATIC)` on every
    /// `WM_SETFOCUS` sent to the Tauri window, which asynchronously steals Win32 focus away from
    /// `mstscax.dll`'s `IHWindowClass` and disables `mstscax.dll`'s native `KeyboardHookMode=1`
    /// (`GetFocus() == m_hwndIH`). When the user is interacting with a visible embedded RDP host,
    /// this subclass absorbs `WM_SETFOCUS` and keeps focus on `IHWindowClass` instead.
    unsafe extern "system" fn owner_rdp_focus_subclass_proc(
        hwnd: Hwnd,
        msg: u32,
        wparam: usize,
        lparam: isize,
        u_id_subclass: usize,
        _dw_ref_data: usize,
    ) -> isize {
        match msg {
            WM_PARENTNOTIFY => {
                let child_msg = (wparam & 0xFFFF) as u32;
                if matches!(
                    child_msg,
                    WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN
                ) {
                    let _ = crate::remote_key_hook::clear_rdp_alt_focus_parked();
                    let hit = unsafe { find_visible_rdp_host_at_cursor(hwnd) };
                    set_rdp_focus_owner(hwnd, hit);
                    if !hit.is_null() {
                        crate::remote_key_hook::mark_rdp_host_interacted(hit as usize, true);
                        // Promote top-level Tauri owner to foreground on real mouse clicks inside
                        // RDP so Windows 11 cloaked Shell overlays (`SearchHost`) or `Progman` do
                        // not stay stuck as `GetForegroundWindow()`.
                        if unsafe { GetForegroundWindow() } != hwnd {
                            unsafe {
                                let _ = SetForegroundWindow(hwnd);
                            }
                        }
                    } else {
                        crate::remote_key_hook::clear_rdp_host_interacted();
                    }
                }
            }
            WM_SETFOCUS => unsafe {
                // While focus is intentionally parked on WebView2 during an Alt chord, allow wry's
                // parent_subclass_proc to handle WM_SETFOCUS (`MoveFocus(PROGRAMMATIC)`).
                if crate::remote_key_hook::get_rdp_alt_focus_parked() != 0 {
                    if ((GetAsyncKeyState(VK_MENU_I32) as u16) & 0x8000) != 0 {
                        return DefSubclassProc(hwnd, msg, wparam, lparam);
                    }
                    let _ = crate::remote_key_hook::clear_rdp_alt_focus_parked();
                }
                let cursor_rdp = find_visible_rdp_host_at_cursor(hwnd);
                let target_host = if !cursor_rdp.is_null() {
                    set_rdp_focus_owner(hwnd, cursor_rdp);
                    cursor_rdp
                } else {
                    let mouse_down = ((GetAsyncKeyState(VK_LBUTTON) as u16) & 0x8000) != 0
                        || ((GetAsyncKeyState(VK_RBUTTON) as u16) & 0x8000) != 0;
                    if mouse_down {
                        // User clicked outside RDP (toolbar/tabs/sidebar): let WebView2 take focus
                        set_rdp_focus_owner(hwnd, ptr::null_mut());
                        ptr::null_mut()
                    } else {
                        let saved = rdp_focus_owners()
                            .lock()
                            .ok()
                            .and_then(|m| m.get(&(hwnd as usize)).copied())
                            .unwrap_or(0) as Hwnd;
                        if !saved.is_null()
                            && IsWindow(saved) != 0
                            && IsWindowVisible(saved) != 0
                        {
                            saved
                        } else {
                            ptr::null_mut()
                        }
                    }
                };

                if !target_host.is_null() {
                    crate::write_debug_log(format!(
                        "[RDP OWNER SUBCLASS] absorbed WM_SETFOCUS on owner=0x{:X} -> focus host=0x{:X}",
                        hwnd as usize, target_host as usize
                    ));
                    set_rdp_focus_owner(hwnd, target_host);
                    crate::remote_key_hook::mark_rdp_host_interacted(target_host as usize, true);
                    focus_rdp_input_window(target_host, false);
                    return 0;
                }
            },
            WM_ACTIVATE => {
                if (wparam & 0xFFFF) == WA_INACTIVE {
                    let unparked = crate::remote_key_hook::clear_rdp_alt_focus_parked();
                    if unparked != 0 {
                        unsafe {
                            flush_ih_killfocus_after_unpark(unparked);
                        }
                    }
                    crate::remote_key_hook::reset_rdp_raw_win_state();
                }
            }
            WM_INPUT => unsafe {
                let active_host = rdp_focus_owners()
                    .lock()
                    .ok()
                    .and_then(|m| m.get(&(hwnd as usize)).copied())
                    .unwrap_or(0);
                if active_host != 0
                    && IsWindow(active_host as Hwnd) != 0
                    && IsWindowVisible(active_host as Hwnd) != 0
                {
                    let mut buf = RawInputKeyboardBuf {
                        header: RawInputHeader::default(),
                        keyboard: RawKeyboard::default(),
                        _pad: [0u8; 16],
                    };
                    let mut size = std::mem::size_of::<RawInputKeyboardBuf>() as u32;
                    let got = GetRawInputData(
                        lparam as *mut c_void,
                        RID_INPUT,
                        &mut buf as *mut RawInputKeyboardBuf as *mut c_void,
                        &mut size,
                        std::mem::size_of::<RawInputHeader>() as u32,
                    );
                    if got != u32::MAX
                        && buf.header.dw_type == RIM_TYPEKEYBOARD
                        && (buf.keyboard.flags & RI_KEY_E1) == 0
                        && buf.keyboard.vkey != 0xFF
                    {
                        let down = (buf.keyboard.flags & RI_KEY_BREAK) == 0;
                        let extended = (buf.keyboard.flags & RI_KEY_E0) != 0;
                        let vk = buf.keyboard.vkey as u32;
                        #[cfg(debug_assertions)]
                        if matches!(vk, 0x09 | 0x12 | 0xA4 | 0xA5) {
                            let fg = GetForegroundWindow() as usize;
                            crate::write_debug_log(format!(
                                "[RDP WM_INPUT KEY] host=0x{:X} fg=0x{:X} vk=0x{:X} sc=0x{:X} ext={} down={}",
                                active_host,
                                fg,
                                vk,
                                buf.keyboard.make_code as u32,
                                extended,
                                down
                            ));
                        }
                        // Scoped Alt-hold focus parking: on pure Alt DOWN (without Ctrl/Win/Mouse),
                        // shift Win32 focus from IHWindowClass to WebView2 so WH_KEYBOARD_LL fires
                        // 80-200ms later when Tab DOWN arrives (`Alt+Tab`). Restore IHWindowClass
                        // focus immediately when Alt is released.
                        if matches!(vk, 0x12 | 0xA4 | 0xA5) {
                            if down {
                                if crate::remote_key_hook::get_rdp_alt_focus_parked() == 0 {
                                    let ctrl_down =
                                        ((GetAsyncKeyState(VK_CONTROL_I32) as u16) & 0x8000) != 0;
                                    let win_down =
                                        ((GetAsyncKeyState(VK_LWIN_I32) as u16) & 0x8000) != 0
                                            || ((GetAsyncKeyState(VK_RWIN_I32) as u16) & 0x8000)
                                                != 0;
                                    let mouse_down =
                                        ((GetAsyncKeyState(VK_LBUTTON) as u16) & 0x8000) != 0
                                            || ((GetAsyncKeyState(VK_RBUTTON) as u16) & 0x8000)
                                                != 0;
                                    if !ctrl_down
                                        && !win_down
                                        && !mouse_down
                                        && GetForegroundWindow() == hwnd
                                    {
                                        park_owner_focus_to_webview_for_alt(hwnd, active_host);
                                    }
                                }
                            } else if crate::remote_key_hook::get_rdp_alt_focus_parked() != 0 {
                                crate::remote_key_hook::release_parked_alt_on_raw_keyup(
                                    active_host,
                                    vk,
                                    extended,
                                );
                                restore_focus_after_alt_on_main_thread(active_host);
                            }
                        }
                        crate::remote_key_hook::handle_rdp_raw_win_key(
                            active_host,
                            vk,
                            buf.keyboard.make_code as u32,
                            extended,
                            down,
                        );
                    }
                }
            },
            WM_NCDESTROY => {
                sync_owner_raw_keyboard_nohotkeys(hwnd, false);
                if let Ok(mut set) = owner_subclass_installed().lock() {
                    set.remove(&(hwnd as usize));
                }
                if let Ok(mut map) = rdp_focus_owners().lock() {
                    map.remove(&(hwnd as usize));
                }
                unsafe {
                    let _ = RemoveWindowSubclass(hwnd, owner_rdp_focus_subclass_proc, u_id_subclass);
                }
            }
            _ => {}
        }
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    unsafe fn ensure_owner_focus_subclass(owner_hwnd: Hwnd) {
        if owner_hwnd.is_null() || unsafe { IsWindow(owner_hwnd) } == 0 {
            return;
        }
        let key = owner_hwnd as usize;
        let should_install = owner_subclass_installed()
            .lock()
            .map(|mut set| set.insert(key))
            .unwrap_or(false);
        if should_install {
            let ok = unsafe {
                SetWindowSubclass(
                    owner_hwnd,
                    owner_rdp_focus_subclass_proc,
                    ATERMIO_OWNER_RDP_SUBCLASS_ID,
                    0,
                )
            };
            if ok == 0 {
                if let Ok(mut set) = owner_subclass_installed().lock() {
                    set.remove(&key);
                }
            }
        }
    }

    fn webview_cutout_cache() -> &'static Mutex<HashMap<usize, CutoutCacheEntry>> {
        WEBVIEW_CUTOUT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    /// Synchronizes the `SetWindowRgn` cutout on `owner_hwnd`'s `WRY_WEBVIEW` child so that
    /// every visible `WS_CHILD` `AtermioRdpHost` renders unobstructed above WebView2's
    /// DirectComposition swapchain (`Intermediate D3D Window`), and immediately clears the
    /// region when no embedded RDP viewport is visible (tab switch, modal open, disconnect).
    unsafe fn sync_webview_cutout_region(owner_hwnd: Hwnd) {
        if owner_hwnd.is_null() || unsafe { IsWindow(owner_hwnd) } == 0 {
            return;
        }
        unsafe {
            // Ensure parent clips child windows so WebView2 / background never overpaints RDP
            let owner_style = GetWindowLongW(owner_hwnd, GWL_STYLE) as u32;
            if (owner_style & WS_CLIPCHILDREN) == 0 {
                let _ = SetWindowLongW(owner_hwnd, GWL_STYLE, (owner_style | WS_CLIPCHILDREN) as i32);
            }

            let mut wry_hwnd: Hwnd = ptr::null_mut();
            let mut visible_rdp_rects: Vec<Rect> = Vec::new();
            let mut child = GetWindow(owner_hwnd, GW_CHILD);
            let mut guard = 0usize;
            while !child.is_null() && guard < 128 {
                guard += 1;
                let mut buf = [0u16; 64];
                let len = GetClassNameW(child, buf.as_mut_ptr(), buf.len() as i32);
                if len > 0 {
                    let cls = String::from_utf16_lossy(&buf[..len as usize]);
                    if cls == RDP_HOST_CLASS_NAME {
                        if IsWindowVisible(child) != 0 {
                            let mut rc = Rect::default();
                            if GetWindowRect(child, &mut rc) != 0
                                && (rc.right - rc.left) >= 40
                                && (rc.bottom - rc.top) >= 40
                            {
                                visible_rdp_rects.push(rc);
                            }
                        }
                    } else if wry_hwnd.is_null()
                        && (cls.eq_ignore_ascii_case("WRY_WEBVIEW")
                            || cls.starts_with("Chrome_WidgetWin"))
                    {
                        wry_hwnd = child;
                    }
                }
                child = GetWindow(child, GW_HWNDNEXT);
            }

            if wry_hwnd.is_null() || IsWindow(wry_hwnd) == 0 {
                return;
            }

            let wry_style = GetWindowLongW(wry_hwnd, GWL_STYLE) as u32;
            if (wry_style & WS_CLIPSIBLINGS) == 0 {
                let _ = SetWindowLongW(wry_hwnd, GWL_STYLE, (wry_style | WS_CLIPSIBLINGS) as i32);
            }

            let wry_key = wry_hwnd as usize;
            if visible_rdp_rects.is_empty() {
                let had_cutout = webview_cutout_cache()
                    .lock()
                    .ok()
                    .and_then(|mut m| m.remove(&wry_key))
                    .is_some();
                if had_cutout {
                    let _ = SetWindowRgn(wry_hwnd, ptr::null_mut(), 1);
                }
                return;
            }

            let mut wry_rc = Rect::default();
            if GetClientRect(wry_hwnd, &mut wry_rc) == 0 {
                return;
            }
            let wry_w = (wry_rc.right - wry_rc.left).max(0);
            let wry_h = (wry_rc.bottom - wry_rc.top).max(0);
            if wry_w <= 0 || wry_h <= 0 {
                return;
            }

            let mut holes: Vec<(i32, i32, i32, i32)> = Vec::with_capacity(visible_rdp_rects.len());
            for mut sr in visible_rdp_rects {
                let _ = MapWindowPoints(
                    ptr::null_mut(),
                    wry_hwnd,
                    &mut sr as *mut Rect as *mut Point,
                    2,
                );
                let l = sr.left.clamp(0, wry_w);
                let t = sr.top.clamp(0, wry_h);
                let r = sr.right.clamp(l, wry_w);
                let b = sr.bottom.clamp(t, wry_h);
                if (r - l) >= 40 && (b - t) >= 40 {
                    holes.push((l, t, r, b));
                }
            }
            holes.sort_unstable();

            if holes.is_empty() {
                let had_cutout = webview_cutout_cache()
                    .lock()
                    .ok()
                    .and_then(|mut m| m.remove(&wry_key))
                    .is_some();
                if had_cutout {
                    let _ = SetWindowRgn(wry_hwnd, ptr::null_mut(), 1);
                }
                return;
            }

            let next_state = CutoutCacheEntry {
                wry_w,
                wry_h,
                holes: holes.clone(),
            };
            if let Ok(cache) = webview_cutout_cache().lock() {
                if cache.get(&wry_key) == Some(&next_state) {
                    return;
                }
            }

            let rgn = CreateRectRgn(0, 0, wry_w, wry_h);
            if rgn.is_null() {
                return;
            }
            for (l, t, r, b) in &holes {
                let hole = CreateRectRgn(*l, *t, *r, *b);
                if !hole.is_null() {
                    let _ = CombineRgn(rgn, rgn, hole, RGN_DIFF);
                    let _ = DeleteObject(hole);
                }
            }
            if SetWindowRgn(wry_hwnd, rgn, 1) == 0 {
                let _ = DeleteObject(rgn);
            } else if let Ok(mut cache) = webview_cutout_cache().lock() {
                cache.insert(wry_key, next_state);
            }
        }
    }

    /// Post-`AtlAxCreateControlEx` subclass WndProc for `AtermioRdpHost` (`WS_CHILD`).
    /// Restores ATL's original WndProc cleanly on `WM_NCDESTROY` and ensures clicking inside
    /// the child RDP surface promotes the top-level Tauri owner window to foreground.
    unsafe extern "system" fn rdp_host_subclass_proc(
        hwnd: Hwnd,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        let hwnd_key = hwnd as usize;
        // Fetch and release lock BEFORE calling any Win32 API that may re-enter WndProc
        let orig_proc = subclass_orig_procs()
            .lock()
            .ok()
            .and_then(|map| map.get(&hwnd_key).copied())
            .unwrap_or(0);

        match msg {
            WM_MOUSEACTIVATE => unsafe {
                let root = GetAncestor(hwnd, GA_ROOT);
                if !root.is_null() {
                    // Mark RDP as focus owner BEFORE SetForegroundWindow so our owner subclass
                    // absorbs WM_SETFOCUS and stops wry from calling WebView2::MoveFocus.
                    set_rdp_focus_owner(root, hwnd);
                    crate::remote_key_hook::mark_rdp_host_interacted(hwnd as usize, true);
                    if GetForegroundWindow() != root {
                        let _ = SetForegroundWindow(root);
                    }
                }
                let res = if orig_proc != 0 {
                    CallWindowProcW(orig_proc, hwnd, msg, wparam, lparam)
                } else {
                    DefWindowProcW(hwnd, msg, wparam, lparam)
                };
                focus_rdp_input_window(hwnd, false);
                return res;
            },
            WM_NCDESTROY => {
                if let Ok(mut map) = subclass_orig_procs().lock() {
                    map.remove(&hwnd_key);
                }
                if orig_proc != 0 {
                    unsafe {
                        let _ = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, orig_proc);
                    }
                }
            }
            _ => {}
        }

        if orig_proc != 0 {
            unsafe { CallWindowProcW(orig_proc, hwnd, msg, wparam, lparam) }
        } else {
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
    }

    unsafe fn install_host_post_subclass(host_hwnd: Hwnd) {
        if host_hwnd.is_null() {
            return;
        }
        let hwnd_key = host_hwnd as usize;
        let new_proc = rdp_host_subclass_proc as *const () as usize as isize;
        let prev_proc = unsafe { SetWindowLongPtrW(host_hwnd, GWLP_WNDPROC, new_proc) };
        if prev_proc != 0 && prev_proc != new_proc {
            if let Ok(mut map) = subclass_orig_procs().lock() {
                map.insert(hwnd_key, prev_proc);
            }
        }
    }

    unsafe fn remove_host_post_subclass(host_hwnd: Hwnd) {
        if host_hwnd.is_null() {
            return;
        }
        let hwnd_key = host_hwnd as usize;
        let orig = subclass_orig_procs()
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&hwnd_key));
        if let Some(prev_proc) = orig {
            if prev_proc != 0 && unsafe { IsWindow(host_hwnd) } != 0 {
                unsafe {
                    let _ = SetWindowLongPtrW(host_hwnd, GWLP_WNDPROC, prev_proc);
                }
            }
        }
    }

    /// Base class `WndProc` for `AtermioRdpHost` (underneath ATL's `CAxHostWindow` thunk).
    unsafe extern "system" fn rdp_host_wnd_proc(
        hwnd: Hwnd,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    unsafe fn ensure_host_window_class() -> Vec<u16> {
        static REGISTER_ONCE: Once = Once::new();
        let cls = to_wide(RDP_HOST_CLASS_NAME);
        REGISTER_ONCE.call_once(|| unsafe {
            let h_inst = GetModuleHandleW(ptr::null());
            let wcx = WndClassExW {
                cb_size: std::mem::size_of::<WndClassExW>() as u32,
                style: CS_DBLCLKS,
                lpfn_wnd_proc: rdp_host_wnd_proc,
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

    /// Computes clamped parent-client viewport bounds for a `WS_CHILD` RDP host inside `owner_hwnd`.
    unsafe fn compute_client_rect(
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

            Some((left, top, w, h))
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
        app: Option<tauri::AppHandle>,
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
            let title = to_wide("Atermio Embedded RDP");

            // Compute client-relative bounds inside the Tauri top-level window for the WS_CHILD host.
            let (child_x, child_y, w, h, should_show) = match compute_client_rect(owner, bounds) {
                Some((cx, cy, cw, ch)) => (cx, cy, cw, ch, true),
                None => (
                    bounds.x.max(0),
                    bounds.y.max(0),
                    bounds.width.max(640),
                    bounds.height.max(480),
                    false,
                ),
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
                // Host MsTscAx as a true WS_CHILD inside the Tauri top-level WS_OVERLAPPEDWINDOW
                // (identical to mstsc.exe and MobaXterm) so Win32 foreground activation, focus,
                // and mstscax.dll's native KeyboardHookMode=1 hook work natively on the first key.
                let candidate_hwnd = CreateWindowExW(
                    0,
                    host_cls.as_ptr(),
                    title.as_ptr(),
                    WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                    child_x,
                    child_y,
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

            // Subclass host_hwnd AFTER AtlAxCreateControlEx so WM_MOUSEACTIVATE reaches our
            // handler before ATL's CAxHostWindow thunk swallows it, and install our owner-window
            // focus subclass above wry so WebView2 never steals focus back from IHWindowClass.
            install_host_post_subclass(host_hwnd);
            ensure_owner_focus_subclass(owner);

            // Query IDispatch from the ActiveX control
            let mut disp_ptr: *mut c_void = ptr::null_mut();
            let unk = control_unk as *mut IUnknown;
            let qhr = ((*(*unk).vtbl).query_interface)(control_unk, &IID_IDISPATCH, &mut disp_ptr);
            release_unk(control_unk);
            if qhr < 0 || disp_ptr.is_null() {
                remove_host_post_subclass(host_hwnd);
                DestroyWindow(host_hwnd);
                release_unk(container_unk);
                return Err(format!("Failed querying IDispatch on RDP control (hr=0x{:08X})", qhr as u32));
            }
            let disp = disp_ptr as *mut IDispatch;

            // Configure server, credentials, desktop geometry, and color depth
            if let Err(e) = disp_put_variant(disp, "Server", Variant::from_str(target_host)) {
                remove_host_post_subclass(host_hwnd);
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
                    let _ = disp_put_variant(adv_disp, "EnableWindowsKey", Variant::from_i32(1));
                    let _ = disp_put_variant(adv_disp, "AcceleratorPassthrough", Variant::from_i32(1));
                    let _ = disp_put_variant(adv_disp, "allowBackgroundInput", Variant::from_i32(1));
                    let _ = disp_put_variant(adv_disp, "GrabFocusOnConnect", Variant::from_bool(true));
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

            // Configure SecuredSettings (AudioRedirectionMode & KeyboardHookMode reside on IMsRdpClientSecuredSettings).
            // Use KeyboardHookMode = 2 ("Only when using the full screen") for in-tab windowed RDP:
            // - Unlike KeyboardHookMode = 1, mstscax.dll does NOT install a competing windowed
            //   WH_KEYBOARD_LL hook on IHWindowClass's input thread that can preempt or conflict
            //   with our own WH_KEYBOARD_LL + RIDEV_NOHOTKEYS + SendKeys pipeline.
            // - Unlike KeyboardHookMode = 0 ("local only"), Windows keys remain enabled remotely
            //   (paired with EnableWindowsKey = 1) so IMsRdpClientNonScriptable::SendKeys forwards
            //   LWin / Win+<key> / Ctrl+Esc cleanly.
            let sec_var = disp_get_variant(disp, "SecuredSettings3")
                .or_else(|_| disp_get_variant(disp, "SecuredSettings2"))
                .or_else(|_| disp_get_variant(disp, "SecuredSettings"));
            let mut hook_mode_set = false;
            if let Ok(mut sec) = sec_var {
                if let Some(sec_disp) = sec.as_dispatch() {
                    let _ = disp_put_variant(
                        sec_disp,
                        "AudioRedirectionMode",
                        Variant::from_i32(opts.audio_mode.unwrap_or(0) as i32),
                    );
                    if disp_put_variant(sec_disp, "KeyboardHookMode", Variant::from_i32(2)).is_ok() {
                        hook_mode_set = true;
                    }
                }
                let _ = VariantClear(&mut sec);
            }
            if !hook_mode_set {
                if let Ok(mut sec) = disp_get_variant(disp, "SecuredSettings") {
                    if let Some(sec_disp) = sec.as_dispatch() {
                        let _ = disp_put_variant(sec_disp, "KeyboardHookMode", Variant::from_i32(2));
                    }
                    let _ = VariantClear(&mut sec);
                }
            }

            // Position & show WS_CHILD above sibling WRY_WEBVIEW (HWND_TOP) with matching WebView2
            // cutout before calling Connect() so the ActiveX control renders live frames immediately.
            if should_show {
                SetWindowPos(
                    host_hwnd,
                    ptr::null_mut(), // HWND_TOP above sibling WRY_WEBVIEW
                    child_x,
                    child_y,
                    w,
                    h,
                    SWP_SHOWWINDOW | SWP_NOACTIVATE,
                );
                ShowWindow(host_hwnd, SW_SHOWNOACTIVATE);
                sync_webview_cutout_region(owner);
                InvalidateRect(host_hwnd, ptr::null(), 0);
                UpdateWindow(host_hwnd);
            }

            if let Err(e) = disp_call_noargs(disp, "Connect") {
                remove_host_post_subclass(host_hwnd);
                DestroyWindow(host_hwnd);
                sync_webview_cutout_region(owner);
                release_unk(disp_ptr);
                release_unk(container_unk);
                return Err(format!("RDP Connect() failed: {}", e));
            }

            // Register the WS_CHILD RDP host with our scoped WH_KEYBOARD_LL hook so Win / Win+R /
            // Win+E / Alt+Tab are reliably intercepted on press #1 and injected via SendKeys even
            // when mstscax.dll's internal hook passes keys through on Windows 11.
            if should_show {
                set_rdp_focus_owner(owner, host_hwnd);
                crate::remote_key_hook::mark_rdp_host_interacted(host_hwnd as usize, true);
            }
            crate::remote_key_hook::register_rdp_host_window(app, host_hwnd as usize, should_show);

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
                    hook_rearmed_on_connect: false,
                    _tunnel: tunnel,
                },
                chosen_engine,
            ))
        }
    }

    /// Ensures the inner ActiveX child window created by AtlAxCreateControlEx fills `host_hwnd`.
    unsafe fn sync_inner_child_size(host_hwnd: Hwnd, w: i32, h: i32) {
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
        let was_visible = entry.visible;
        entry.last_bounds = bounds;
        entry.visible = visible;
        unsafe {
            let hwnd = entry.host_hwnd as Hwnd;
            let owner = entry.owner_hwnd as Hwnd;
            if hwnd.is_null() || IsWindow(hwnd) == 0 {
                return;
            }
            if !visible {
                clear_rdp_focus_owner_if_matches(owner, hwnd);
                crate::remote_key_hook::release_rdp_host_held_keys(hwnd as usize);
                crate::remote_key_hook::register_rdp_host_window(None, hwnd as usize, false);
                ShowWindow(hwnd, SW_HIDE);
                sync_webview_cutout_region(owner);
                return;
            }
            let Some((child_x, child_y, w, h)) = compute_client_rect(owner, bounds) else {
                clear_rdp_focus_owner_if_matches(owner, hwnd);
                crate::remote_key_hook::release_rdp_host_held_keys(hwnd as usize);
                crate::remote_key_hook::register_rdp_host_window(None, hwnd as usize, false);
                ShowWindow(hwnd, SW_HIDE);
                sync_webview_cutout_region(owner);
                return;
            };
            SetWindowPos(
                hwnd,
                ptr::null_mut(), // HWND_TOP above sibling WRY_WEBVIEW
                child_x,
                child_y,
                w,
                h,
                SWP_SHOWWINDOW | SWP_NOACTIVATE,
            );
            sync_inner_child_size(hwnd, w, h);
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            sync_webview_cutout_region(owner);
            crate::remote_key_hook::register_rdp_host_window(None, hwnd as usize, true);
            if !was_visible || force_display {
                set_rdp_focus_owner(owner, hwnd);
                crate::remote_key_hook::mark_rdp_host_interacted(hwnd as usize, true);
                let fg = GetForegroundWindow();
                if fg == owner || fg == hwnd {
                    focus_rdp_input_window(hwnd, false);
                }
            }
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

            // Once connected and visible, refresh IHWindowClass thread ID + re-arm our WH_KEYBOARD_LL
            // hook at the head of the Windows hook chain, and focus IHWindowClass if Atermio is foreground.
            if conn_code == 1 && entry.visible && !entry.hook_rearmed_on_connect {
                entry.hook_rearmed_on_connect = true;
                ensure_ih_window_subclass_for_host(hwnd);
                crate::remote_key_hook::refresh_rdp_host_window(hwnd as usize);
                set_rdp_focus_owner(entry.owner_hwnd as Hwnd, hwnd);
                crate::remote_key_hook::mark_rdp_host_interacted(hwnd as usize, true);
                let fg = GetForegroundWindow();
                if fg == entry.owner_hwnd as Hwnd || fg == hwnd {
                    focus_rdp_input_window(hwnd, false);
                }
            }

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

    /// Captures the live Embedded RDP host viewport on the Win32 UI thread as raw `(width, height, RGBA)`.
    pub fn capture_rgba_on_main_thread(entry: &EmbeddedRdpEntry) -> Result<(u32, u32, Vec<u8>), String> {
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
                if IsWindowVisible(hwnd) == 0 {
                    return Err("Embedded RDP surface is currently hidden or obscured (e.g. a modal dialog is open or the tab is inactive). Close the modal or focus the RDP tab and retry.".to_string());
                }
                return Err("Failed capturing embedded RDP surface".to_string());
            }

            // Convert BGRA -> opaque RGBA
            for px in bgra.chunks_exact_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }

            Ok((w as u32, h as u32, bgra))
        }
    }

    /// Captures the live Embedded RDP host viewport on the Win32 UI thread as a PNG data URL.
    pub fn capture_screenshot_on_main_thread(entry: &EmbeddedRdpEntry) -> Result<String, String> {
        let (w, h, rgba) = capture_rgba_on_main_thread(entry)?;
        let png_bytes = encode_rgba_to_png(w, h, &rgba)?;
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
        Ok(format!("data:image/png;base64,{}", b64))
    }

    /// Encodes a hardware AT Set-1 scan code for `IMsRdpClientNonScriptable::SendKeys`.
    ///
    /// Despite the legacy MSDN wording mentioning `WM_KEYDOWN` `lParam`, Windows `mstscax.dll`
    /// actually consumes the raw 8-bit AT Set-1 scan code in bits `0..=7` and the extended-key
    /// flag (`0x0100`) in bit `8` (e.g., `0x015B` for `LWin`, `0x0153` for extended `Delete`,
    /// `0x001D` for `LCtrl`, `0x0038` for `LAlt`, `0x0026` for `L`, `0x0013` for `R`).
    pub fn make_rdp_sendkeys_scancode(scan_code: u32, is_extended: bool) -> i32 {
        let sc = (scan_code & 0xFF) | if is_extended { 0x0100 } else { 0 };
        sc as i32
    }

    /// Builds ordered `(is_key_up, scan_code_with_ext)` steps for remote RDP special key sequences.
    ///
    /// Note: `Ctrl+Alt+Del` intentionally uses `0x0053` (non-extended Delete) sent atomically in a
    /// single `SendKeys(6, ...)` call — matching `1Remote`, `NETworkManager`, and `RDManager` —
    /// because Windows RDP SAS (`mstscax.dll` / `winlogon`) expects `[0x1D, 0x38, 0x53]` atomically.
    pub fn build_rdp_action_keys(action: &str) -> Result<Vec<(bool, i32)>, String> {
        // Hardware AT Set-1 scan codes
        const SC_ESC: u32 = 0x01;
        const SC_LCTRL: u32 = 0x1D;
        const SC_LALT: u32 = 0x38;
        const SC_DELETE_SAS: u32 = 0x53; // Non-extended 0x53 for atomic RDP SAS Ctrl+Alt+Del
        const SC_LWIN: u32 = 0x5B; // Extended -> 0x015B
        const SC_L: u32 = 0x26;

        match action {
            "ctrl_alt_del" => Ok(vec![
                (false, make_rdp_sendkeys_scancode(SC_LCTRL, false)),
                (false, make_rdp_sendkeys_scancode(SC_LALT, false)),
                (false, make_rdp_sendkeys_scancode(SC_DELETE_SAS, false)),
                (true, make_rdp_sendkeys_scancode(SC_DELETE_SAS, false)),
                (true, make_rdp_sendkeys_scancode(SC_LALT, false)),
                (true, make_rdp_sendkeys_scancode(SC_LCTRL, false)),
            ]),
            "lock_screen" => Ok(vec![
                (false, make_rdp_sendkeys_scancode(SC_LWIN, true)),
                (false, make_rdp_sendkeys_scancode(SC_L, false)),
                (true, make_rdp_sendkeys_scancode(SC_L, false)),
                (true, make_rdp_sendkeys_scancode(SC_LWIN, true)),
            ]),
            // Ctrl+Esc is the universal Win32 kernel Start Menu toggle that works reliably
            // through mstscax.dll's SendKeys even when standalone LWin (0x015B) is ignored.
            "win_key" => Ok(vec![
                (false, make_rdp_sendkeys_scancode(SC_LCTRL, false)),
                (false, make_rdp_sendkeys_scancode(SC_ESC, false)),
                (true, make_rdp_sendkeys_scancode(SC_ESC, false)),
                (true, make_rdp_sendkeys_scancode(SC_LCTRL, false)),
            ]),
            _ => Err(format!("Unsupported embedded RDP key action: {}", action)),
        }
    }

    struct InputWndSearch {
        ih_hwnd: Hwnd,
        ui_main_hwnd: Hwnd,
        atl_hwnd: Hwnd,
        last_child: Hwnd,
    }

    unsafe extern "system" fn find_rdp_input_child_cb(hwnd: Hwnd, l_param: isize) -> Bool {
        let state = unsafe { &mut *(l_param as *mut InputWndSearch) };
        let mut buf = [0u16; 64];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len > 0 {
            let cls = String::from_utf16_lossy(&buf[..len as usize]);
            if cls.eq_ignore_ascii_case("IHWindowClass") {
                state.ih_hwnd = hwnd;
            } else if cls.eq_ignore_ascii_case("UIMainClass") {
                state.ui_main_hwnd = hwnd;
            } else if cls.starts_with("ATL:") && state.atl_hwnd.is_null() {
                state.atl_hwnd = hwnd;
            }
        }
        state.last_child = hwnd;
        1
    }

    /// Activates the top-level Tauri window containing `host_hwnd` (`WS_CHILD`) and focuses
    /// `mstscax.dll`'s `IHWindowClass` WITHOUT ever detaching `mstscax.dll`'s own permanent
    /// `AttachThreadInput(ih_tid, main_tid, TRUE)` link created during `IHWindowClass::WM_CREATE`.
    unsafe fn focus_rdp_input_window(host_hwnd: Hwnd, force_bounce: bool) {
        if host_hwnd.is_null() || unsafe { IsWindow(host_hwnd) } == 0 {
            return;
        }
        unsafe {
            let root = {
                let r = GetAncestor(host_hwnd, GA_ROOT);
                if r.is_null() { host_hwnd } else { r }
            };
            let mut search = InputWndSearch {
                ih_hwnd: ptr::null_mut(),
                ui_main_hwnd: ptr::null_mut(),
                atl_hwnd: ptr::null_mut(),
                last_child: ptr::null_mut(),
            };
            let _ = EnumChildWindows(
                host_hwnd,
                find_rdp_input_child_cb,
                &mut search as *mut InputWndSearch as isize,
            );

            let fg_is_root = GetForegroundWindow() == root;
            let ih_tid = if !search.ih_hwnd.is_null() {
                ensure_ih_window_subclass(host_hwnd, search.ih_hwnd);
                GetWindowThreadProcessId(search.ih_hwnd, ptr::null_mut())
            } else {
                0
            };
            let ih_already_focused = if !search.ih_hwnd.is_null() && ih_tid != 0 {
                let mut gti = GuiThreadInfo::default();
                GetGUIThreadInfo(ih_tid, &mut gti) != 0 && gti.hwnd_focus == search.ih_hwnd
            } else {
                false
            };

            if !force_bounce && ih_already_focused {
                if !fg_is_root {
                    set_rdp_focus_owner(root, host_hwnd);
                }
                return;
            }

            if !fg_is_root {
                set_rdp_focus_owner(root, host_hwnd);
                let _ = SetForegroundWindow(root);
            }

            if force_bounce || search.ih_hwnd.is_null() {
                let same_thread_target = if !search.ui_main_hwnd.is_null() {
                    search.ui_main_hwnd
                } else if !search.atl_hwnd.is_null() {
                    search.atl_hwnd
                } else if !search.last_child.is_null() {
                    search.last_child
                } else {
                    host_hwnd
                };
                let _ = SetFocus(same_thread_target);
            }

            if !search.ih_hwnd.is_null() && (force_bounce || !ih_already_focused) {
                let _ = SetFocus(search.ih_hwnd);
                let mut check_gti = GuiThreadInfo::default();
                let landed = ih_tid != 0
                    && GetGUIThreadInfo(ih_tid, &mut check_gti) != 0
                    && check_gti.hwnd_focus == search.ih_hwnd;
                if !landed {
                    let cur_tid = GetCurrentThreadId();
                    if ih_tid != 0 && ih_tid != cur_tid {
                        let _ = AttachThreadInput(ih_tid, cur_tid, 1);
                    }
                    let _ = SetFocus(search.ih_hwnd);
                }
                crate::remote_key_hook::refresh_rdp_host_window(host_hwnd as usize);
            }

            #[cfg(debug_assertions)]
            {
                let fg_now = GetForegroundWindow() as usize;
                let mut ih_gti = GuiThreadInfo::default();
                if ih_tid != 0 {
                    let _ = GetGUIThreadInfo(ih_tid, &mut ih_gti);
                }
                let mut main_gti = GuiThreadInfo::default();
                let _ = GetGUIThreadInfo(GetCurrentThreadId(), &mut main_gti);
                let mut fg_gti = GuiThreadInfo::default();
                let _ = GetGUIThreadInfo(0, &mut fg_gti);
                crate::write_debug_log(format!(
                    "[RDP FOCUS] host=0x{:X} root=0x{:X} fg=0x{:X} ih=0x{:X} ih_tid={} ih_focus=0x{:X} main_focus=0x{:X} fg_focus=0x{:X}",
                    host_hwnd as usize,
                    root as usize,
                    fg_now,
                    search.ih_hwnd as usize,
                    ih_tid,
                    ih_gti.hwnd_focus as usize,
                    main_gti.hwnd_focus as usize,
                    fg_gti.hwnd_focus as usize,
                ));
            }
        }
    }

    /// Injects scan-code steps directly into `mstscax.dll` via `IMsRdpClientNonScriptable::SendKeys`.
    /// When `atomic_batch` is true (required for `Ctrl+Alt+Del` SAS), all steps are dispatched in
    /// one `SendKeys(N, ...)` call; otherwise each step is sent individually.
    pub fn send_scancode_steps_on_main_thread(
        entry: &EmbeddedRdpEntry,
        steps: &[(bool, i32)],
        focus_first: bool,
        atomic_batch: bool,
    ) -> Result<(), String> {
        if steps.is_empty() {
            return Ok(());
        }
        unsafe {
            let hwnd = entry.host_hwnd as Hwnd;
            if hwnd.is_null() || IsWindow(hwnd) == 0 || entry.control_disp == 0 {
                return Err("Embedded RDP session is not active".to_string());
            }
            let disp = entry.control_disp as *mut IDispatch;
            let connected = match disp_get_variant(disp, "Connected") {
                Ok(mut v) => {
                    let c = v.as_i32().unwrap_or(0);
                    let _ = VariantClear(&mut v);
                    c == 1
                }
                Err(_) => false,
            };
            if !connected {
                return Err("Embedded RDP session is not connected".to_string());
            }

            let mut ns_ptr: *mut c_void = ptr::null_mut();
            let unk = disp as *mut IUnknown;
            let qhr = ((*(*unk).vtbl).query_interface)(
                disp as *mut c_void,
                &IID_IMSRDPCLIENTNONSCRIPTABLE,
                &mut ns_ptr,
            );
            if qhr < 0 || ns_ptr.is_null() {
                return Err(format!(
                    "Failed querying IMsRdpClientNonScriptable (hr=0x{:08X})",
                    qhr as u32
                ));
            }

            let alt_parked =
                crate::remote_key_hook::get_rdp_alt_focus_parked() == entry.host_hwnd;
            if focus_first && !alt_parked {
                // Avoid forcing a focus bounce when IHWindowClass is already focused: bouncing
                // focus re-triggers mstscax.dll's WM_SETFOCUS and causes it to re-install its
                // own WH_KEYBOARD_LL hook above ours. Full bounce is reserved for E_FAIL retry.
                focus_rdp_input_window(hwnd, false);
            }

            const VARIANT_FALSE: i16 = 0;
            const VARIANT_TRUE: i16 = -1;

            let ns = ns_ptr as *mut IMsRdpClientNonScriptable;
            let invoke_send = |ns_iface: *mut IMsRdpClientNonScriptable| -> Hresult {
                let mut hr_out: Hresult = 0;
                if atomic_batch && steps.len() <= 20 {
                    let up_flags: Vec<i16> = steps
                        .iter()
                        .map(|&(is_up, _)| if is_up { VARIANT_TRUE } else { VARIANT_FALSE })
                        .collect();
                    let key_data: Vec<i32> = steps.iter().map(|&(_, kd)| kd).collect();
                    hr_out = ((*(*ns_iface).vtbl).send_keys)(
                        ns_ptr,
                        key_data.len() as i32,
                        up_flags.as_ptr(),
                        key_data.as_ptr(),
                    );
                } else {
                    for &(is_up, key_data) in steps {
                        let up_flag: i16 = if is_up { VARIANT_TRUE } else { VARIANT_FALSE };
                        let hr = ((*(*ns_iface).vtbl).send_keys)(ns_ptr, 1, &up_flag, &key_data);
                        if hr < 0 {
                            hr_out = hr;
                            break;
                        }
                    }
                }
                hr_out
            };

            let mut last_hr: Hresult = invoke_send(ns);
            // If mstscax rejected SendKeys with E_FAIL (0x80004005) (e.g. while focus is parked
            // on WebView2 during Alt+Tab), momentarily focus IHWindowClass to dispatch SendKeys,
            // then re-park onto WebView2 if Alt is still physically held so repeated Alt+Tab+Tab
            // taps keep hitting WH_KEYBOARD_LL.
            if last_hr == (0x8000_4005u32 as i32) {
                focus_rdp_input_window(hwnd, true);
                last_hr = invoke_send(ns);
                if alt_parked && ((GetAsyncKeyState(VK_MENU_I32) as u16) & 0x8000) != 0 {
                    park_owner_focus_to_webview_for_alt(
                        entry.owner_hwnd as Hwnd,
                        entry.host_hwnd,
                    );
                }
            }
            release_unk(ns_ptr);

            crate::write_debug_log(format!(
                "[RDP SENDKEYS] host=0x{:X} atomic={} len={} focus={} hr=0x{:08X} keys={:?}",
                entry.host_hwnd,
                atomic_batch,
                steps.len(),
                focus_first,
                last_hr as u32,
                steps
            ));

            if last_hr >= 0 {
                Ok(())
            } else {
                Err(format!(
                    "IMsRdpClientNonScriptable::SendKeys failed (hr=0x{:08X})",
                    last_hr as u32
                ))
            }
        }
    }

    /// Sends a single real-time scan-code press/release intercepted by `WH_KEYBOARD_LL`.
    pub fn send_single_scancode_on_main_thread(
        entry: &EmbeddedRdpEntry,
        scan_code: u32,
        extended: bool,
        down: bool,
    ) -> bool {
        let key_data = make_rdp_sendkeys_scancode(scan_code, extended);
        let focus_first = down || unsafe { GetForegroundWindow() == entry.owner_hwnd as Hwnd };
        send_scancode_steps_on_main_thread(entry, &[(!down, key_data)], focus_first, false).is_ok()
    }

    /// Sends a small batch of `(scan_code, extended, down)` steps (e.g. deferred `Win+<key>`
    /// chord start or standalone Start Menu `Ctrl+Esc`) in a single COM `SendKeys` call.
    pub fn send_scancode_batch_on_main_thread(
        entry: &EmbeddedRdpEntry,
        steps: &[(u32, bool, bool)],
        atomic_batch: bool,
    ) -> bool {
        let encoded: Vec<(bool, i32)> = steps
            .iter()
            .map(|&(sc, ext, down)| (!down, make_rdp_sendkeys_scancode(sc, ext)))
            .collect();
        send_scancode_steps_on_main_thread(entry, &encoded, true, atomic_batch).is_ok()
    }

    /// Sends a special key combination (e.g., `ctrl_alt_del`, `lock_screen`, `win_key`) via `IMsRdpClientNonScriptable::SendKeys`.
    pub fn send_action_on_main_thread(entry: &EmbeddedRdpEntry, action: &str) -> Result<(), String> {
        let steps = build_rdp_action_keys(action)?;
        let atomic = matches!(action, "ctrl_alt_del" | "win_key");
        send_scancode_steps_on_main_thread(entry, &steps, true, atomic)
    }

    /// Injects a Win32 mouse event directly into `mstscax.dll`'s `IHWindowClass` input window.
    /// Coordinates `(x, y)` are in the embedded RDP viewport's client pixel space.
    pub fn send_mouse_event_on_main_thread(
        entry: &EmbeddedRdpEntry,
        kind: &str,
        x: i32,
        y: i32,
        button: &str,
        delta_y: i32,
    ) -> Result<(), String> {
        const WM_MOUSEMOVE: u32 = 0x0200;
        const WM_LBUTTONDOWN: u32 = 0x0201;
        const WM_LBUTTONUP: u32 = 0x0202;
        const WM_LBUTTONDBLCLK: u32 = 0x0203;
        const WM_RBUTTONDOWN: u32 = 0x0204;
        const WM_RBUTTONUP: u32 = 0x0205;
        const WM_MBUTTONDOWN: u32 = 0x0207;
        const WM_MBUTTONUP: u32 = 0x0208;
        const WM_MOUSEWHEEL: u32 = 0x020A;
        const MK_LBUTTON: usize = 0x0001;
        const MK_RBUTTON: usize = 0x0002;
        const MK_MBUTTON: usize = 0x0010;

        fn pack_lparam(px: i32, py: i32) -> isize {
            let lo = (px as i16 as u16) as u32;
            let hi = (py as i16 as u16) as u32;
            ((hi << 16) | lo) as isize
        }

        unsafe {
            let host = entry.host_hwnd as Hwnd;
            if host.is_null() || IsWindow(host) == 0 {
                return Err("Embedded RDP window is not active".to_string());
            }
            let mut rc = Rect::default();
            if GetClientRect(host, &mut rc) == 0 {
                return Err("Failed reading RDP viewport dimensions".to_string());
            }
            let max_x = (rc.right - rc.left).saturating_sub(1).max(0);
            let max_y = (rc.bottom - rc.top).saturating_sub(1).max(0);
            let clamped_x = x.clamp(0, max_x);
            let clamped_y = y.clamp(0, max_y);

            let mut search = InputWndSearch {
                ih_hwnd: ptr::null_mut(),
                ui_main_hwnd: ptr::null_mut(),
                atl_hwnd: ptr::null_mut(),
                last_child: ptr::null_mut(),
            };
            let _ = EnumChildWindows(
                host,
                find_rdp_input_child_cb,
                &mut search as *mut InputWndSearch as isize,
            );
            let target = if !search.ih_hwnd.is_null() {
                search.ih_hwnd
            } else if !search.ui_main_hwnd.is_null() {
                search.ui_main_hwnd
            } else {
                host
            };

            let mut screen_pt = Point {
                x: clamped_x,
                y: clamped_y,
            };
            let _ = ClientToScreen(host, &mut screen_pt);
            let mut local_pt = screen_pt;
            let _ = ScreenToClient(target, &mut local_pt);
            let lp = pack_lparam(local_pt.x, local_pt.y);

            if kind != "move" {
                focus_rdp_input_window(host, false);
            }

            let btn_flags = match button {
                "right" => MK_RBUTTON,
                "middle" => MK_MBUTTON,
                _ => MK_LBUTTON,
            };

            match kind {
                "move" => {
                    let _ = PostMessageW(target, WM_MOUSEMOVE, 0, lp);
                }
                "move_pressed" => {
                    let _ = PostMessageW(target, WM_MOUSEMOVE, btn_flags, lp);
                }
                "down" => {
                    let _ = PostMessageW(target, WM_MOUSEMOVE, 0, lp);
                    let msg = match button {
                        "right" => WM_RBUTTONDOWN,
                        "middle" => WM_MBUTTONDOWN,
                        _ => WM_LBUTTONDOWN,
                    };
                    let _ = PostMessageW(target, msg, btn_flags, lp);
                }
                "up" => {
                    let msg = match button {
                        "right" => WM_RBUTTONUP,
                        "middle" => WM_MBUTTONUP,
                        _ => WM_LBUTTONUP,
                    };
                    let _ = PostMessageW(target, msg, 0, lp);
                }
                "dblclick" => {
                    let _ = PostMessageW(target, WM_MOUSEMOVE, 0, lp);
                    let _ = PostMessageW(target, WM_LBUTTONDBLCLK, MK_LBUTTON, lp);
                    let _ = PostMessageW(target, WM_LBUTTONUP, 0, lp);
                }
                "wheel" => {
                    let wheel_delta = (delta_y.clamp(-10, 10) * 120) as i16 as u16;
                    let wp = ((wheel_delta as usize) << 16) & 0xFFFF_0000;
                    // WM_MOUSEWHEEL uses screen coordinates in lParam per Win32 spec
                    let screen_lp = pack_lparam(screen_pt.x, screen_pt.y);
                    let _ = PostMessageW(target, WM_MOUSEWHEEL, wp, screen_lp);
                }
                other => {
                    return Err(format!("Unsupported RDP mouse event kind: {}", other));
                }
            }
            Ok(())
        }
    }

    pub fn destroy_on_main_thread(entry: EmbeddedRdpEntry) {
        unsafe {
            let owner = entry.owner_hwnd as Hwnd;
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
            // Restore ATL's WndProc before destroying host HWND so CAxHostWindow deactivates cleanly
            let hwnd = entry.host_hwnd as Hwnd;
            if crate::remote_key_hook::get_rdp_alt_focus_parked() == entry.host_hwnd {
                let _ = crate::remote_key_hook::clear_rdp_alt_focus_parked();
            }
            remove_ih_window_subclass_for_host(hwnd);
            clear_rdp_focus_owner_if_matches(owner, hwnd);
            crate::remote_key_hook::release_rdp_host_held_keys(hwnd as usize);
            crate::remote_key_hook::register_rdp_host_window(None, hwnd as usize, false);
            if !hwnd.is_null() && IsWindow(hwnd) != 0 {
                remove_host_post_subclass(hwnd);
                ShowWindow(hwnd, SW_HIDE);
                SetWindowPos(hwnd, ptr::null_mut(), 0, 0, 0, 0, SWP_NOZORDER | SWP_NOACTIVATE);
                DestroyWindow(hwnd);
            } else if !hwnd.is_null() {
                remove_host_post_subclass(hwnd);
            }
            // Immediately restore unclipped WebView2 region after hiding/destroying WS_CHILD host
            sync_webview_cutout_region(owner);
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
                    WS_CLIPCHILDREN, // hidden top-level parent window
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
                    0,
                    host_cls.as_ptr(),
                    empty.as_ptr(),
                    WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                    0,
                    0,
                    800,
                    600,
                    owner_hwnd,
                    ptr::null_mut(),
                    h_inst,
                    ptr::null_mut(),
                );
                assert!(!host_hwnd.is_null(), "WS_CHILD host HWND must be created");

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
                install_host_post_subclass(host_hwnd);
                assert!(
                    subclass_orig_procs()
                        .lock()
                        .unwrap()
                        .contains_key(&(host_hwnd as usize)),
                    "post-AtlAx subclass must record ATL orig WndProc"
                );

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
                disp_put_variant(adv_disp, "EnableWindowsKey", Variant::from_i32(1))
                    .expect("set EnableWindowsKey");
                disp_put_variant(adv_disp, "AcceleratorPassthrough", Variant::from_i32(1))
                    .expect("set AcceleratorPassthrough");
                disp_put_variant(adv_disp, "allowBackgroundInput", Variant::from_i32(1))
                    .expect("set allowBackgroundInput");
                disp_put_variant(adv_disp, "GrabFocusOnConnect", Variant::from_bool(true))
                    .expect("set GrabFocusOnConnect");
                disp_put_variant(adv_disp, "ClearTextPassword", Variant::from_str("test_pass"))
                    .expect("set ClearTextPassword");
                let _ = VariantClear(&mut adv);

                let mut sec = disp_get_variant(disp, "SecuredSettings3")
                    .or_else(|_| disp_get_variant(disp, "SecuredSettings2"))
                    .expect("get SecuredSettings");
                let sec_disp = sec.as_dispatch().expect("SecuredSettings dispatch");
                disp_put_variant(sec_disp, "AudioRedirectionMode", Variant::from_i32(0))
                    .expect("set AudioRedirectionMode");
                disp_put_variant(sec_disp, "KeyboardHookMode", Variant::from_i32(2))
                    .expect("set KeyboardHookMode=2");
                let mut khm = disp_get_variant(sec_disp, "KeyboardHookMode")
                    .expect("get KeyboardHookMode");
                assert_eq!(khm.as_i32(), Some(2), "KeyboardHookMode must read back as 2 (fullscreen-only)");
                let _ = VariantClear(&mut khm);
                let _ = VariantClear(&mut sec);

                // Verify Win32 Raw Input & direct GWLP_WNDPROC IHWindowClass subclass lifecycle
                assert!(std::mem::size_of::<RawInputDevice>() >= 12);
                assert_eq!(std::mem::size_of::<RawKeyboard>(), 16);
                assert!(
                    std::mem::size_of::<RawInputKeyboardBuf>()
                        >= std::mem::size_of::<RawInputHeader>() + std::mem::size_of::<RawKeyboard>()
                );
                let dummy_ih = CreateWindowExW(
                    0,
                    owner_cls.as_ptr(),
                    empty.as_ptr(),
                    WS_CHILD,
                    0,
                    0,
                    10,
                    10,
                    host_hwnd,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                );
                assert!(!dummy_ih.is_null());
                ensure_ih_window_subclass(host_hwnd, dummy_ih);
                assert!(
                    find_ih_orig_wndproc(dummy_ih as usize) != 0,
                    "direct GWLP_WNDPROC IHWindowClass subclass must record original WndProc"
                );
                // Verify WM_KILLFOCUS is absorbed strictly while Alt focus parking is active
                crate::remote_key_hook::set_rdp_alt_focus_parked(host_hwnd as usize);
                assert_eq!(
                    SendMessageW(dummy_ih as isize, WM_KILLFOCUS, 0, 0),
                    0,
                    "WM_KILLFOCUS on IHWindowClass must return 0 while Alt focus is parked"
                );
                let _ = crate::remote_key_hook::clear_rdp_alt_focus_parked();
                remove_ih_window_subclass_for_host(host_hwnd);
                assert_eq!(
                    find_ih_orig_wndproc(dummy_ih as usize),
                    0,
                    "remove_ih_window_subclass_for_host must restore and clear subclass slot"
                );
                DestroyWindow(dummy_ih);

                // Verify base IMsRdpClientNonScriptable interface (SendKeys host) is queryable
                let mut ns_ptr: *mut c_void = ptr::null_mut();
                let unk_disp = disp as *mut IUnknown;
                let ns_hr = ((*(*unk_disp).vtbl).query_interface)(
                    disp as *mut c_void,
                    &IID_IMSRDPCLIENTNONSCRIPTABLE,
                    &mut ns_ptr,
                );
                assert!(
                    ns_hr >= 0 && !ns_ptr.is_null(),
                    "QueryInterface(IMsRdpClientNonScriptable) failed: hr=0x{:08X}",
                    ns_hr as u32
                );
                release_unk(ns_ptr);

                // Verify SendKeys scan-code builders for Ctrl+Alt+Del and Lock Screen (Win+L)
                let cad_steps =
                    build_rdp_action_keys("ctrl_alt_del").expect("build ctrl_alt_del");
                assert_eq!(
                    cad_steps,
                    vec![
                        (false, 0x001D), // LCtrl down
                        (false, 0x0038), // LAlt down
                        (false, 0x0053), // Delete (SAS 0x53) down
                        (true, 0x0053),  // Delete (SAS 0x53) up
                        (true, 0x0038),  // LAlt up
                        (true, 0x001D),  // LCtrl up
                    ]
                );

                let lock_steps =
                    build_rdp_action_keys("lock_screen").expect("build lock_screen");
                assert_eq!(
                    lock_steps,
                    vec![
                        (false, 0x015B), // LWin (extended) down
                        (false, 0x0026), // L down
                        (true, 0x0026),  // L up
                        (true, 0x015B),  // LWin (extended) up
                    ]
                );

                let win_steps = build_rdp_action_keys("win_key").expect("build win_key");
                assert_eq!(
                    win_steps,
                    vec![
                        (false, 0x001D), // LCtrl down
                        (false, 0x0001), // Esc down
                        (true, 0x0001),  // Esc up
                        (true, 0x001D),  // LCtrl up
                    ]
                );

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
                    hook_rearmed_on_connect: false,
                    _tunnel: None,
                };
                let status = query_status_on_main_thread(&mut entry);
                assert_eq!(status.state, "disconnected");

                // Verify pure-Rust PNG encoder produces valid PNG header
                let sample_png = encode_rgba_to_png(2, 2, &[255u8; 16]).expect("encode PNG");
                assert_eq!(&sample_png[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);

                destroy_on_main_thread(entry);
                assert!(
                    !subclass_orig_procs()
                        .lock()
                        .unwrap()
                        .contains_key(&(host_hwnd as usize)),
                    "destroy must remove post-AtlAx subclass entry"
                );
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
    pub fn send_scancode_by_host_hwnd_on_main_thread(
        &self,
        host_hwnd: usize,
        scan_code: u32,
        extended: bool,
        down: bool,
    ) -> bool {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        for entry in guard.values() {
            if entry.host_hwnd == host_hwnd {
                return win_impl::send_single_scancode_on_main_thread(
                    entry, scan_code, extended, down,
                );
            }
        }
        false
    }

    #[cfg(target_os = "windows")]
    pub fn send_scancode_batch_by_host_hwnd_on_main_thread(
        &self,
        host_hwnd: usize,
        steps: &[(u32, bool, bool)],
        atomic_batch: bool,
    ) -> bool {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        for entry in guard.values() {
            if entry.host_hwnd == host_hwnd {
                return win_impl::send_scancode_batch_on_main_thread(entry, steps, atomic_batch);
            }
        }
        false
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

    pub fn has_session(&self, session_id: &str) -> bool {
        #[cfg(target_os = "windows")]
        {
            self.sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(session_id)
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = session_id;
            false
        }
    }

    pub async fn query_status_from_app(
        &self,
        app: &tauri::AppHandle,
        session_id: &str,
    ) -> EmbeddedRdpStatus {
        #[cfg(target_os = "windows")]
        {
            let Some(window) = app.get_webview_window("main") else {
                return EmbeddedRdpStatus {
                    active: false,
                    state: "disconnected".to_string(),
                    disconnect_reason: None,
                    error_message: Some("Main window unavailable".to_string()),
                };
            };
            let sessions_arc = Arc::clone(&self.sessions);
            let sid = session_id.to_string();
            let (tx, rx) = tokio::sync::oneshot::channel::<EmbeddedRdpStatus>();
            let scheduled = window.run_on_main_thread(move || {
                let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
                let st = if let Some(entry) = guard.get_mut(&sid) {
                    win_impl::query_status_on_main_thread(entry)
                } else {
                    EmbeddedRdpStatus {
                        active: false,
                        state: "disconnected".to_string(),
                        disconnect_reason: None,
                        error_message: None,
                    }
                };
                let _ = tx.send(st);
            });
            if scheduled.is_err() {
                return EmbeddedRdpStatus {
                    active: false,
                    state: "disconnected".to_string(),
                    disconnect_reason: None,
                    error_message: None,
                };
            }
            rx.await.unwrap_or(EmbeddedRdpStatus {
                active: false,
                state: "disconnected".to_string(),
                disconnect_reason: None,
                error_message: None,
            })
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (app, session_id);
            EmbeddedRdpStatus {
                active: false,
                state: "unsupported".to_string(),
                disconnect_reason: None,
                error_message: Some("Embedded RDP is supported on Windows only; use VNC for cross-platform MCP GUI control".to_string()),
            }
        }
    }

    pub async fn capture_rgba_from_app(
        &self,
        app: &tauri::AppHandle,
        session_id: &str,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        #[cfg(target_os = "windows")]
        {
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| "Main window unavailable for RDP capture".to_string())?;
            let sessions_arc = Arc::clone(&self.sessions);
            let sid = session_id.to_string();
            let (tx, rx) = tokio::sync::oneshot::channel::<Result<(u32, u32, Vec<u8>), String>>();
            window
                .run_on_main_thread(move || {
                    let guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
                    let res = if let Some(entry) = guard.get(&sid) {
                        win_impl::capture_rgba_on_main_thread(entry)
                    } else {
                        Err("Embedded RDP session is not active".to_string())
                    };
                    let _ = tx.send(res);
                })
                .map_err(|e| format!("Failed dispatching RDP capture to UI thread: {}", e))?;
            rx.await
                .map_err(|_| "RDP capture channel closed unexpectedly".to_string())?
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (app, session_id);
            Err("Embedded RDP screen capture is only available on Windows; use VNC on macOS/Linux".to_string())
        }
    }

    pub async fn send_mouse_event_from_app(
        &self,
        app: &tauri::AppHandle,
        session_id: &str,
        kind: &str,
        x: i32,
        y: i32,
        button: &str,
        delta_y: i32,
    ) -> Result<(), String> {
        #[cfg(target_os = "windows")]
        {
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| "Main window unavailable for RDP mouse injection".to_string())?;
            let sessions_arc = Arc::clone(&self.sessions);
            let sid = session_id.to_string();
            let kind_s = kind.to_string();
            let btn_s = button.to_string();
            let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
            window
                .run_on_main_thread(move || {
                    let guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
                    let res = if let Some(entry) = guard.get(&sid) {
                        win_impl::send_mouse_event_on_main_thread(entry, &kind_s, x, y, &btn_s, delta_y)
                    } else {
                        Err("Embedded RDP session is not active".to_string())
                    };
                    let _ = tx.send(res);
                })
                .map_err(|e| format!("Failed dispatching RDP mouse event to UI thread: {}", e))?;
            rx.await
                .map_err(|_| "RDP mouse channel closed unexpectedly".to_string())?
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (app, session_id, kind, x, y, button, delta_y);
            Err("Embedded RDP mouse injection is only available on Windows".to_string())
        }
    }

    pub async fn send_scancode_steps_from_app(
        &self,
        app: &tauri::AppHandle,
        session_id: &str,
        steps: Vec<(bool, i32)>,
        atomic: bool,
    ) -> Result<(), String> {
        #[cfg(target_os = "windows")]
        {
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| "Main window unavailable for RDP keyboard injection".to_string())?;
            let sessions_arc = Arc::clone(&self.sessions);
            let sid = session_id.to_string();
            let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
            window
                .run_on_main_thread(move || {
                    let guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
                    let res = if let Some(entry) = guard.get(&sid) {
                        win_impl::send_scancode_steps_on_main_thread(entry, &steps, true, atomic)
                    } else {
                        Err("Embedded RDP session is not active".to_string())
                    };
                    let _ = tx.send(res);
                })
                .map_err(|e| format!("Failed dispatching RDP keyboard event to UI thread: {}", e))?;
            rx.await
                .map_err(|_| "RDP keyboard channel closed unexpectedly".to_string())?
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (app, session_id, steps, atomic);
            Err("Embedded RDP keyboard injection is only available on Windows".to_string())
        }
    }
}

/// Maps a key name (e.g. "Ctrl", "Win", "Enter", "F5", "a") to AT Set-1 `(scan_code, is_extended)`.
pub fn map_key_name_to_at_scancode(key: &str) -> Option<(u32, bool)> {
    let lower = key.trim().to_ascii_lowercase();
    match lower.as_str() {
        "esc" | "escape" => Some((0x01, false)),
        "1" | "!" => Some((0x02, false)),
        "2" | "@" => Some((0x03, false)),
        "3" | "#" => Some((0x04, false)),
        "4" | "$" => Some((0x05, false)),
        "5" | "%" => Some((0x06, false)),
        "6" | "^" => Some((0x07, false)),
        "7" | "&" => Some((0x08, false)),
        "8" | "*" => Some((0x09, false)),
        "9" | "(" => Some((0x0A, false)),
        "0" | ")" => Some((0x0B, false)),
        "-" | "_" => Some((0x0C, false)),
        "=" | "+" => Some((0x0D, false)),
        "backspace" | "bs" => Some((0x0E, false)),
        "tab" => Some((0x0F, false)),
        "q" => Some((0x10, false)),
        "w" => Some((0x11, false)),
        "e" => Some((0x12, false)),
        "r" => Some((0x13, false)),
        "t" => Some((0x14, false)),
        "y" => Some((0x15, false)),
        "u" => Some((0x16, false)),
        "i" => Some((0x17, false)),
        "o" => Some((0x18, false)),
        "p" => Some((0x19, false)),
        "[" | "{" => Some((0x1A, false)),
        "]" | "}" => Some((0x1B, false)),
        "enter" | "return" => Some((0x1C, false)),
        "ctrl" | "control" | "lctrl" | "controlleft" => Some((0x1D, false)),
        "rctrl" | "controlright" => Some((0x1D, true)),
        "a" => Some((0x1E, false)),
        "s" => Some((0x1F, false)),
        "d" => Some((0x20, false)),
        "f" => Some((0x21, false)),
        "g" => Some((0x22, false)),
        "h" => Some((0x23, false)),
        "j" => Some((0x24, false)),
        "k" => Some((0x25, false)),
        "l" => Some((0x26, false)),
        ";" | ":" => Some((0x27, false)),
        "'" | "\"" => Some((0x28, false)),
        "`" | "~" => Some((0x29, false)),
        "shift" | "lshift" | "shiftleft" => Some((0x2A, false)),
        "\\" | "|" => Some((0x2B, false)),
        "z" => Some((0x2C, false)),
        "x" => Some((0x2D, false)),
        "c" => Some((0x2E, false)),
        "v" => Some((0x2F, false)),
        "b" => Some((0x30, false)),
        "n" => Some((0x31, false)),
        "m" => Some((0x32, false)),
        "," | "<" => Some((0x33, false)),
        "." | ">" => Some((0x34, false)),
        "/" | "?" => Some((0x35, false)),
        "rshift" | "shiftright" => Some((0x36, false)),
        "alt" | "lalt" | "altleft" | "option" => Some((0x38, false)),
        "ralt" | "altright" => Some((0x38, true)),
        "space" | " " => Some((0x39, false)),
        "capslock" => Some((0x3A, false)),
        "f1" => Some((0x3B, false)),
        "f2" => Some((0x3C, false)),
        "f3" => Some((0x3D, false)),
        "f4" => Some((0x3E, false)),
        "f5" => Some((0x3F, false)),
        "f6" => Some((0x40, false)),
        "f7" => Some((0x41, false)),
        "f8" => Some((0x42, false)),
        "f9" => Some((0x43, false)),
        "f10" => Some((0x44, false)),
        "f11" => Some((0x57, false)),
        "f12" => Some((0x58, false)),
        "home" => Some((0x47, true)),
        "up" | "arrowup" => Some((0x48, true)),
        "pageup" | "pgup" => Some((0x49, true)),
        "left" | "arrowleft" => Some((0x4B, true)),
        "right" | "arrowright" => Some((0x4D, true)),
        "end" => Some((0x4F, true)),
        "down" | "arrowdown" => Some((0x50, true)),
        "pagedown" | "pgdn" => Some((0x51, true)),
        "insert" | "ins" => Some((0x52, true)),
        "delete" | "del" => Some((0x53, true)),
        "win" | "super" | "meta" | "cmd" | "command" | "lwin" | "metaleft" => Some((0x5B, true)),
        "rwin" | "metaright" => Some((0x5C, true)),
        _ => None,
    }
}

/// Maps a printable ASCII character (plus `\n` / `\t`) to `(scan_code, is_extended, needs_shift)` for US keyboard layout.
pub fn ascii_char_to_at_scancode(ch: char) -> Option<(u32, bool, bool)> {
    match ch {
        '\n' | '\r' => Some((0x1C, false, false)),
        '\t' => Some((0x0F, false, false)),
        ' ' => Some((0x39, false, false)),
        'a'..='z' => {
            let (sc, ext) = map_key_name_to_at_scancode(&ch.to_string())?;
            Some((sc, ext, false))
        }
        'A'..='Z' => {
            let (sc, ext) = map_key_name_to_at_scancode(&ch.to_ascii_lowercase().to_string())?;
            Some((sc, ext, true))
        }
        '0'..='9' | '-' | '=' | '[' | ']' | '\\' | ';' | '\'' | '`' | ',' | '.' | '/' => {
            let (sc, ext) = map_key_name_to_at_scancode(&ch.to_string())?;
            Some((sc, ext, false))
        }
        '!' | '@' | '#' | '$' | '%' | '^' | '&' | '*' | '(' | ')' | '_' | '+' | '{' | '}' | '|'
        | ':' | '"' | '~' | '<' | '>' | '?' => {
            let (sc, ext) = map_key_name_to_at_scancode(&ch.to_string())?;
            Some((sc, ext, true))
        }
        _ => None,
    }
}

pub fn encode_at_scancode(scan_code: u32, is_extended: bool) -> i32 {
    ((scan_code & 0xFF) | if is_extended { 0x0100 } else { 0 }) as i32
}

/// Restores Win32 keyboard focus back to an embedded RDP host's `IHWindowClass` on the main UI
/// thread once an `Alt` chord finishes. Safe no-op on macOS and Linux.
pub fn restore_rdp_focus_after_alt_on_main_thread(host_hwnd: usize) {
    #[cfg(target_os = "windows")]
    unsafe {
        win_impl::restore_focus_after_alt_on_main_thread(host_hwnd);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = host_hwnd;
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

        let app_handle_for_rdp = window.app_handle().clone();
        window
            .run_on_main_thread(move || {
                let res = win_impl::create_and_connect_on_main_thread(
                    Some(app_handle_for_rdp),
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
pub async fn send_embedded_rdp_action(
    window: WebviewWindow,
    state: State<'_, EmbeddedRdpManager>,
    session_id: String,
    action: String,
) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state, session_id, action);
        return Err("Embedded RDP key injection is only available on Windows".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        let sessions_arc = Arc::clone(&state.sessions);
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        window
            .run_on_main_thread(move || {
                let guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
                let res = match guard.get(&session_id) {
                    Some(entry) => win_impl::send_action_on_main_thread(entry, &action),
                    None => Err("Embedded RDP session is not active".to_string()),
                };
                let _ = tx.send(res);
            })
            .map_err(|e| format!("Failed scheduling RDP key action on UI thread: {}", e))?;
        rx.await
            .map_err(|_| "RDP key action channel closed unexpectedly".to_string())?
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
