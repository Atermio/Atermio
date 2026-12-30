//! Scoped Windows Low-Level Keyboard Capture for Embedded Remote Desktops (RDP / VNC / SPICE / X11).
//!
//! On Windows, local Explorer intercepts `Win`, `Win+R`, `Win+E`, `Win+D`, `Win+Tab`, `Alt+Tab`, etc.
//! before WebView2 or an owned `WS_POPUP` ActiveX RDP container receives them.
//! This module installs a lightweight `WH_KEYBOARD_LL` hook ONLY while either:
//!   1. An embedded RDP host window (`AtermioRdpHost`) is active & visible, OR
//!   2. An embedded VNC, SPICE, or X11 canvas holds keyboard focus inside the Atermio window.
//!
//! Routing inside `WH_KEYBOARD_LL`:
//! - Fast-path O(1) atomic filter skips 99.9% of ordinary typing with zero Win32 API calls.
//! - If `GetForegroundWindow()` (or active foreground `GUITHREADINFO` focus / topmost Z-order fallback
//!   under cloaked Windows 11 Shell overlays) resides inside a registered visible `AtermioRdpHost` HWND:
//!   suppresses `VK_LWIN`/`VK_RWIN`, `Win+<key>` chords, and `Alt+Tab` / `Alt+Shift+Tab` locally
//!   (`return 1`) and injects the exact hardware AT Set-1 scan code directly into `mstscax.dll` via
//!   `IMsRdpClientNonScriptable::SendKeys` on the main STA thread (with direct `PostMessageW` to
//!   `IHWindowClass` as fallback before full session connect).
//! - If `GetForegroundWindow()` is Atermio's main WebView2 HWND while VNC/SPICE/X11 capture
//!   is armed: suppresses `Win`/`Win+<key>`/`Alt+Tab` locally (`return 1`) and emits `"remote-hook-key"`
//!   to the frontend session.
//! - Otherwise (background app, SSH/Local terminal, unfocused canvas): immediate `CallNextHookEx`.
//!
//! Safety guarantees:
//! - Hook callback performs zero blocking locks and zero synchronous IPC (atomics + mpsc send).
//! - Suppressed chord keys are tracked in `[AtomicBool; 256]` so releasing `Win` before releasing
//!   the chord key still forwards the matching key-up event cleanly.
//! - Window unfocus (`Focused(false)`) releases any held keys without wiping active session
//!   ownership, so returning to Atermio works immediately without requiring blur+refocus.

use serde::Serialize;
#[cfg(target_os = "windows")]
use tauri::Manager;
use tauri::{State, WebviewWindow};

#[derive(Debug, Clone, Serialize)]
pub struct RemoteHookKeyEvent {
    pub session_id: String,
    pub protocol: String,
    pub vk: u32,
    pub scan_code: u32,
    pub extended: bool,
    pub down: bool,
    pub shift: bool,
}

#[cfg(target_os = "windows")]
mod win_hook {
    use super::RemoteHookKeyEvent;
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc, Mutex, OnceLock};
    use tauri::{AppHandle, Emitter, Manager};

    type Hwnd = *mut c_void;
    type Hhook = *mut c_void;
    type HwinEventHook = *mut c_void;
    type Hmodule = *mut c_void;
    type Bool = i32;

    const WH_KEYBOARD_LL: i32 = 13;
    const WM_KEYDOWN: u32 = 0x0100;
    const WM_KEYUP: u32 = 0x0101;
    const WM_SYSKEYDOWN: u32 = 0x0104;
    const WM_SYSKEYUP: u32 = 0x0105;
    const WM_TIMER: u32 = 0x0113;
    const WM_QUIT: u32 = 0x0012;
    const WM_APP_INSTALL: u32 = 0x8001;
    const WM_APP_UNINSTALL: u32 = 0x8002;
    const WM_APP_REARM: u32 = 0x8003;
    const PM_NOREMOVE: u32 = 0x0000;

    const EVENT_SYSTEM_FOREGROUND: u32 = 0x0003;
    const EVENT_OBJECT_FOCUS: u32 = 0x8005;
    const WINEVENT_OUTOFCONTEXT: u32 = 0x0000;
    const HOOK_SETTLE_DELAY_FAST_MS: u32 = 60;
    const HOOK_SETTLE_DELAY_SLOW_MS: u32 = 250;

    const LLKHF_EXTENDED: u32 = 0x0001;
    const LLKHF_ALTDOWN: u32 = 0x0020;
    const ATERMIO_HOOK_EXTRA_TAG: usize = 0x4154_4D49; // "ATMI" guard if we ever inject synthetic input
    const MSTSCAX_INJECT_EXTRA_TAG: usize = 0x4321_DCBA; // mstscax.dll synthetic keybd_event tag

    const VK_TAB: u32 = 0x09;
    const VK_MENU: u32 = 0x12;
    const VK_ESCAPE: u32 = 0x1B;
    #[allow(dead_code)]
    const VK_SPACE: u32 = 0x20;
    const VK_LWIN: u32 = 0x5B;
    const VK_RWIN: u32 = 0x5C;
    const VK_LSHIFT: u32 = 0xA0;
    const VK_RSHIFT: u32 = 0xA1;
    const VK_LCONTROL: u32 = 0xA2;
    const VK_LMENU: u32 = 0xA4;
    const VK_RMENU: u32 = 0xA5;
    const VK_SHIFT: i32 = 0x10;
    const VK_CONTROL_I32: i32 = 0x11;
    const VK_MENU_I32: i32 = 0x12;
    const VK_RMENU_I32: i32 = 0xA5;

    const SC_ESC: u32 = 0x01;
    const SC_TAB: u32 = 0x0F;
    const SC_LCTRL: u32 = 0x1D;
    const SC_LSHIFT: u32 = 0x2A;
    const SC_LALT: u32 = 0x38;

    const MAPVK_VK_TO_VSC: u32 = 0;
    const GA_ROOT: u32 = 2;

    const MAX_RDP_HOSTS: usize = 16;

    #[repr(C)]
    struct KbdLlHookStruct {
        vk_code: u32,
        scan_code: u32,
        flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Default)]
    struct Msg {
        hwnd: Hwnd,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt_x: i32,
        pt_y: i32,
    }

    #[repr(C)]
    #[derive(Default)]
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

    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: unsafe extern "system" fn(i32, usize, isize) -> isize,
            hmod: Hmodule,
            dw_thread_id: u32,
        ) -> Hhook;
        fn UnhookWindowsHookEx(hhk: Hhook) -> Bool;
        fn CallNextHookEx(hhk: Hhook, n_code: i32, w_param: usize, l_param: isize) -> isize;
        fn SetWinEventHook(
            event_min: u32,
            event_max: u32,
            hmod_win_event_proc: Hmodule,
            pfn_win_event_proc: unsafe extern "system" fn(
                HwinEventHook,
                u32,
                Hwnd,
                i32,
                i32,
                u32,
                u32,
            ),
            id_process: u32,
            id_thread: u32,
            dw_flags: u32,
        ) -> HwinEventHook;
        fn UnhookWinEvent(h_win_event_hook: HwinEventHook) -> Bool;
        fn SetTimer(
            hwnd: Hwnd,
            n_id_event: usize,
            u_elapse: u32,
            lp_timer_func: *const c_void,
        ) -> usize;
        fn KillTimer(hwnd: Hwnd, u_id_event: usize) -> Bool;
        fn DispatchMessageW(lp_msg: *const Msg) -> isize;
        fn GetMessageW(
            lp_msg: *mut Msg,
            hwnd: Hwnd,
            w_msg_filter_min: u32,
            w_msg_filter_max: u32,
        ) -> Bool;
        fn PeekMessageW(
            lp_msg: *mut Msg,
            hwnd: Hwnd,
            w_msg_filter_min: u32,
            w_msg_filter_max: u32,
            w_remove_msg: u32,
        ) -> Bool;
        fn PostThreadMessageW(
            id_thread: u32,
            msg: u32,
            w_param: usize,
            l_param: isize,
        ) -> Bool;
        fn PostMessageW(hwnd: Hwnd, msg: u32, w_param: usize, l_param: isize) -> Bool;
        fn GetForegroundWindow() -> Hwnd;
        fn GetAncestor(hwnd: Hwnd, ga_flags: u32) -> Hwnd;
        fn GetAsyncKeyState(v_key: i32) -> i16;
        fn MapVirtualKeyW(u_code: u32, u_map_type: u32) -> u32;
        fn GetWindowThreadProcessId(hwnd: Hwnd, lpdw_process_id: *mut u32) -> u32;
        fn GetGUIThreadInfo(id_thread: u32, pgui: *mut GuiThreadInfo) -> Bool;
        fn EnumChildWindows(
            hwnd_parent: Hwnd,
            lp_enum_func: unsafe extern "system" fn(Hwnd, isize) -> Bool,
            l_param: isize,
        ) -> Bool;
        fn GetClassNameW(hwnd: Hwnd, lp_class_name: *mut u16, n_max_count: i32) -> i32;
        fn IsWindow(hwnd: Hwnd) -> Bool;
        fn IsChild(hwnd_parent: Hwnd, hwnd: Hwnd) -> Bool;
        fn IsWindowVisible(hwnd: Hwnd) -> Bool;
        fn IsIconic(hwnd: Hwnd) -> Bool;
        fn GetWindowRect(hwnd: Hwnd, lp_rect: *mut Rect) -> Bool;
        fn GetWindow(hwnd: Hwnd, u_cmd: u32) -> Hwnd;
        fn GetWindowLongW(hwnd: Hwnd, n_index: i32) -> i32;
    }

    const GW_HWNDPREV: u32 = 3;
    const GW_OWNER: u32 = 4;
    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TOPMOST: i32 = 0x0000_0008;

    #[link(name = "dwmapi")]
    unsafe extern "system" {
        fn DwmGetWindowAttribute(
            hwnd: Hwnd,
            dw_attribute: u32,
            pv_attribute: *mut c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    const DWMWA_CLOAKED: u32 = 14;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentThreadId() -> u32;
        fn GetCurrentProcessId() -> u32;
        fn GetLastError() -> u32;
        fn GetModuleHandleW(lp_module_name: *const u16) -> Hmodule;
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum KeyRoute {
        Webview,
        RdpHost(usize),
    }

    #[derive(Clone, Copy)]
    struct RawHookKey {
        route: KeyRoute,
        vk: u32,
        scan_code: u32,
        extended: bool,
        down: bool,
        alt: bool,
        shift: bool,
    }

    #[derive(Clone)]
    struct ActiveTarget {
        app: AppHandle,
        session_id: String,
        protocol: String,
    }

    #[derive(Clone, Copy)]
    struct RdpBatchStep {
        vk: u32,
        scan_code: u32,
        extended: bool,
        down: bool,
    }

    impl RdpBatchStep {
        const EMPTY: Self = Self {
            vk: 0,
            scan_code: 0,
            extended: false,
            down: false,
        };
    }

    #[derive(Clone, Copy)]
    struct RdpBatchMsg {
        host_hwnd: usize,
        steps: [RdpBatchStep; 4],
        len: u8,
        atomic: bool,
    }

    #[derive(Clone, Copy)]
    enum EmitterMsg {
        Key(RawHookKey),
        RdpBatch(RdpBatchMsg),
        RestoreRdpAfterAlt {
            host_hwnd: usize,
        },
        #[cfg(debug_assertions)]
        DebugRaw {
            tid: u32,
            vk: u32,
            msg: u32,
            flags: u32,
            extra: usize,
            fg: usize,
            gti_focus: usize,
            suppressed: bool,
            elapsed_us: u64,
        },
        #[cfg(debug_assertions)]
        DebugWinMiss {
            vk: u32,
            flags: u32,
            fg: usize,
            rdp0_hwnd: usize,
            last_active: usize,
        },
    }

    static WEBVIEW_CAPTURE_ACTIVE: AtomicBool = AtomicBool::new(false);
    static WEBVIEW_TARGET_HWND: AtomicUsize = AtomicUsize::new(0);
    static RDP_HOST_HWNDS: [AtomicUsize; MAX_RDP_HOSTS] = {
        const ZERO: AtomicUsize = AtomicUsize::new(0);
        [ZERO; MAX_RDP_HOSTS]
    };
    static RDP_HOST_IH_TIDS: [AtomicU32; MAX_RDP_HOSTS] = {
        const ZERO: AtomicU32 = AtomicU32::new(0);
        [ZERO; MAX_RDP_HOSTS]
    };
    static RDP_ACTIVE_COUNT: AtomicU32 = AtomicU32::new(0);
    static HOOK_INSTALLED: AtomicBool = AtomicBool::new(false);
    static LAST_ACTIVE_RDP_HWND: AtomicUsize = AtomicUsize::new(0);

    static LWIN_HELD: AtomicBool = AtomicBool::new(false);
    static RWIN_HELD: AtomicBool = AtomicBool::new(false);
    static WIN_HELD: AtomicBool = AtomicBool::new(false);
    static WIN_DOWN_DELIVERED: AtomicBool = AtomicBool::new(false);
    static WIN_DOWN_VK: AtomicU32 = AtomicU32::new(VK_LWIN);
    static WIN_DOWN_SCAN: AtomicU32 = AtomicU32::new(0x5B);
    static LAST_WIN_RDP_HWND: AtomicUsize = AtomicUsize::new(0);

    static RAW_WIN_HELD: AtomicBool = AtomicBool::new(false);
    static RAW_WIN_DELIVERED: AtomicBool = AtomicBool::new(false);
    static RAW_WIN_VK: AtomicU32 = AtomicU32::new(VK_LWIN);
    static RAW_WIN_SCAN: AtomicU32 = AtomicU32::new(0x5B);
    static RAW_WIN_RDP_HWND: AtomicUsize = AtomicUsize::new(0);
    static RAW_SUPPRESSED_KEYS: [AtomicBool; 256] = {
        const FALSE: AtomicBool = AtomicBool::new(false);
        [FALSE; 256]
    };
    static RAW_SUPPRESSED_SCANCODES: [AtomicU32; 256] = {
        const ZERO: AtomicU32 = AtomicU32::new(0);
        [ZERO; 256]
    };
    static RAW_SWALLOW_SCAN_UNTIL_MS: [AtomicU64; 256] = {
        const ZERO: AtomicU64 = AtomicU64::new(0);
        [ZERO; 256]
    };

    static ALT_TAB_ACTIVE: AtomicBool = AtomicBool::new(false);
    static ALT_TAB_RDP_HWND: AtomicUsize = AtomicUsize::new(0);
    static ALT_TAB_USE_RALT: AtomicBool = AtomicBool::new(false);
    static ALT_TAB_SHIFT_SENT: AtomicBool = AtomicBool::new(false);
    static ALT_PARKED_RDP_HWND: AtomicUsize = AtomicUsize::new(0);

    static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
    static MAIN_HOOK_HANDLE: AtomicUsize = AtomicUsize::new(0);
    static MAIN_HOOK_LAST_REARM_MS: AtomicU64 = AtomicU64::new(0);
    static MONOTONIC_EPOCH: OnceLock<std::time::Instant> = OnceLock::new();

    #[derive(Clone, Copy)]
    enum MainHookOp {
        Install,
        Rearm { force: bool },
        Uninstall,
    }

    fn monotonic_ms() -> u64 {
        let epoch = MONOTONIC_EPOCH.get_or_init(std::time::Instant::now);
        epoch.elapsed().as_millis() as u64
    }

    /// Installs, re-arms, or uninstalls `WH_KEYBOARD_LL` directly on the Tauri main STA UI thread
    /// (`main_tid`, which owns the top-level `Tauri Window` and shares input attachment with
    /// `mstscax.dll`'s `IHWindowClass`). Running the hook on `main_tid` avoids cross-thread
    /// low-level hook filtering when our own window is foreground.
    unsafe fn apply_main_thread_hook_op(op: MainHookOp) {
        let tid = unsafe { GetCurrentThreadId() };
        match op {
            MainHookOp::Install => {
                let need = WEBVIEW_CAPTURE_ACTIVE.load(Ordering::Acquire)
                    || RDP_ACTIVE_COUNT.load(Ordering::Acquire) > 0;
                if !need || MAIN_HOOK_HANDLE.load(Ordering::Acquire) != 0 {
                    return;
                }
                let hmod = unsafe { GetModuleHandleW(ptr::null()) };
                let mut h = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, low_level_kb_proc, hmod, 0) };
                if h.is_null() {
                    h = unsafe {
                        SetWindowsHookExW(WH_KEYBOARD_LL, low_level_kb_proc, ptr::null_mut(), 0)
                    };
                }
                let err = if h.is_null() {
                    unsafe { GetLastError() }
                } else {
                    0
                };
                if !h.is_null() {
                    MAIN_HOOK_HANDLE.store(h as usize, Ordering::Release);
                    MAIN_HOOK_LAST_REARM_MS.store(monotonic_ms(), Ordering::Release);
                    HOOK_INSTALLED.store(true, Ordering::Release);
                }
                crate::write_debug_log(format!(
                    "[KEY HOOK] install main_tid={} hhook=0x{:X} err={}",
                    tid, h as usize, err
                ));
            }
            MainHookOp::Rearm { force } => {
                let need = WEBVIEW_CAPTURE_ACTIVE.load(Ordering::Acquire)
                    || RDP_ACTIVE_COUNT.load(Ordering::Acquire) > 0;
                if !need {
                    return;
                }
                let now_ms = monotonic_ms();
                if !force {
                    let prev_ms = MAIN_HOOK_LAST_REARM_MS.load(Ordering::Acquire);
                    if prev_ms != 0 && now_ms.saturating_sub(prev_ms) < 15 {
                        return;
                    }
                }
                let hmod = unsafe { GetModuleHandleW(ptr::null()) };
                let mut new_h =
                    unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, low_level_kb_proc, hmod, 0) };
                if new_h.is_null() {
                    new_h = unsafe {
                        SetWindowsHookExW(WH_KEYBOARD_LL, low_level_kb_proc, ptr::null_mut(), 0)
                    };
                }
                let err = if new_h.is_null() {
                    unsafe { GetLastError() }
                } else {
                    0
                };
                if !new_h.is_null() {
                    let old_h = MAIN_HOOK_HANDLE.swap(new_h as usize, Ordering::AcqRel);
                    if old_h != 0 {
                        unsafe {
                            let _ = UnhookWindowsHookEx(old_h as Hhook);
                        }
                    }
                    MAIN_HOOK_LAST_REARM_MS.store(now_ms, Ordering::Release);
                    HOOK_INSTALLED.store(true, Ordering::Release);
                }
                crate::write_debug_log(format!(
                    "[KEY HOOK] rearm main_tid={} hhook=0x{:X} err={}",
                    tid, new_h as usize, err
                ));
            }
            MainHookOp::Uninstall => {
                let old_h = MAIN_HOOK_HANDLE.swap(0, Ordering::AcqRel);
                if old_h != 0 {
                    unsafe {
                        let _ = UnhookWindowsHookEx(old_h as Hhook);
                    }
                    crate::write_debug_log(format!(
                        "[KEY HOOK] uninstall main_tid={} prev_hhook=0x{:X}",
                        tid, old_h
                    ));
                }
                HOOK_INSTALLED.store(false, Ordering::Release);
            }
        }
    }

    fn dispatch_main_thread_hook_op(op: MainHookOp) -> bool {
        let Some(app) = RDP_APP_HANDLE.get() else {
            return false;
        };
        app.run_on_main_thread(move || unsafe {
            apply_main_thread_hook_op(op);
        })
        .is_ok()
    }

    static SUPPRESSED_KEYS: [AtomicBool; 256] = {
        const FALSE: AtomicBool = AtomicBool::new(false);
        [FALSE; 256]
    };
    static SUPPRESSED_SCANCODES: [AtomicU32; 256] = {
        const ZERO: AtomicU32 = AtomicU32::new(0);
        [ZERO; 256]
    };

    static EVENT_TX: OnceLock<mpsc::Sender<EmitterMsg>> = OnceLock::new();
    static ACTIVE_TARGET: OnceLock<Mutex<Option<ActiveTarget>>> = OnceLock::new();
    static RDP_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
    static MANAGER_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

    fn active_target_lock() -> &'static Mutex<Option<ActiveTarget>> {
        ACTIVE_TARGET.get_or_init(|| Mutex::new(None))
    }

    fn manager_lock() -> &'static Mutex<()> {
        MANAGER_LOCK.get_or_init(|| Mutex::new(()))
    }

    fn is_shift_held() -> bool {
        unsafe { (GetAsyncKeyState(VK_SHIFT) as u16 & 0x8000) != 0 }
    }

    fn is_ctrl_held() -> bool {
        unsafe { (GetAsyncKeyState(VK_CONTROL_I32) as u16 & 0x8000) != 0 }
    }

    fn is_ralt_held() -> bool {
        unsafe { (GetAsyncKeyState(VK_RMENU_I32) as u16 & 0x8000) != 0 }
    }

    fn is_alt_held() -> bool {
        unsafe { (GetAsyncKeyState(VK_MENU_I32) as u16 & 0x8000) != 0 }
    }

    pub fn set_rdp_alt_focus_parked(host_hwnd: usize) {
        ALT_PARKED_RDP_HWND.store(host_hwnd, Ordering::Release);
    }

    pub fn clear_rdp_alt_focus_parked() -> usize {
        ALT_PARKED_RDP_HWND.swap(0, Ordering::AcqRel)
    }

    pub fn get_rdp_alt_focus_parked() -> usize {
        ALT_PARKED_RDP_HWND.load(Ordering::Acquire)
    }

    /// Fallback `Alt` UP cleanup invoked from `WM_INPUT` if `Alt` was released while focus was
    /// parked on WebView2 before `WH_KEYBOARD_LL` handled the release.
    pub fn release_parked_alt_on_raw_keyup(host_hwnd: usize, vk: u32, extended: bool) {
        let unpark_host = clear_rdp_alt_focus_parked();
        let target_host = if unpark_host != 0 {
            unpark_host
        } else {
            host_hwnd
        };
        if target_host == 0 {
            return;
        }
        let rel_route = KeyRoute::RdpHost(target_host);
        if let Some(tx) = EVENT_TX.get() {
            if ALT_TAB_ACTIVE.swap(false, Ordering::AcqRel) {
                ALT_TAB_RDP_HWND.store(0, Ordering::Release);
                if !WIN_HELD.load(Ordering::Acquire) {
                    for sup_vk in 0..256usize {
                        if SUPPRESSED_KEYS[sup_vk].swap(false, Ordering::AcqRel) {
                            let packed = SUPPRESSED_SCANCODES[sup_vk].swap(0, Ordering::AcqRel);
                            let sc = packed & 0xFFFF;
                            if sc != 0 && (sc as usize) < 256 {
                                RAW_SWALLOW_SCAN_UNTIL_MS[sc as usize]
                                    .store(monotonic_ms().saturating_add(250), Ordering::Release);
                            }
                            let _ = tx.send(EmitterMsg::Key(RawHookKey {
                                route: rel_route,
                                vk: sup_vk as u32,
                                scan_code: sc,
                                extended: (packed & 0x0001_0000) != 0,
                                down: false,
                                alt: true,
                                shift: false,
                            }));
                        }
                    }
                }
                if ALT_TAB_SHIFT_SENT.swap(false, Ordering::AcqRel) {
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route: rel_route,
                        vk: VK_LSHIFT,
                        scan_code: SC_LSHIFT,
                        extended: false,
                        down: false,
                        alt: true,
                        shift: false,
                    }));
                }
                let use_ralt = ALT_TAB_USE_RALT.swap(false, Ordering::AcqRel);
                let _ = tx.send(EmitterMsg::Key(RawHookKey {
                    route: rel_route,
                    vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                    scan_code: SC_LALT,
                    extended: use_ralt,
                    down: false,
                    alt: false,
                    shift: false,
                }));
            } else {
                let use_ralt = vk == VK_RMENU || extended;
                let _ = tx.send(EmitterMsg::Key(RawHookKey {
                    route: rel_route,
                    vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                    scan_code: SC_LALT,
                    extended: use_ralt,
                    down: false,
                    alt: false,
                    shift: false,
                }));
            }
        }
    }

    pub fn make_win32_key_lparam(
        scan_code: u32,
        is_key_up: bool,
        is_extended: bool,
        alt_down: bool,
    ) -> isize {
        let mut lp: u32 = 1; // Repeat count = 1
        lp |= (scan_code & 0xFF) << 16;
        if is_extended {
            lp |= 1u32 << 24;
        }
        if alt_down {
            lp |= 1u32 << 29;
        }
        if is_key_up {
            lp |= (1u32 << 30) | (1u32 << 31);
        }
        (lp as i32) as isize
    }

    /// Returns true if `hwnd` is a cloaked Windows Shell UWP overlay (such as `SearchHost`
    /// `Windows.UI.Core.CoreWindow` with `DWMWA_CLOAKED != 0`), which Windows 11 occasionally
    /// leaves as `GetForegroundWindow()` while an owned `WS_EX_TOOLWINDOW` popup (`AtermioRdpHost`)
    /// is actively receiving user input via its separate `IHWindowClass` thread.
    unsafe fn is_window_cloaked(hwnd: Hwnd) -> bool {
        if hwnd.is_null() {
            return false;
        }
        let mut cloaked: u32 = 0;
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                std::mem::size_of::<u32>() as u32,
            )
        };
        hr >= 0 && cloaked != 0
    }

    /// Returns true if `hwnd` is a Windows Shell surface rather than a real application window:
    /// UWP Shell `Windows.UI.Core.CoreWindow` overlays (SearchHost, Start menu, ShellExperienceHost,
    /// TextInputHost), taskbar windows, or DWM-cloaked overlays. Checking class name before
    /// `DwmGetWindowAttribute` keeps the common Shell overlay path free of DWM RPC latency.
    unsafe fn is_shell_overlay_window(hwnd: Hwnd) -> bool {
        if hwnd.is_null() {
            return false;
        }
        let mut buf = [0u16; 64];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len > 0 {
            let cls = String::from_utf16_lossy(&buf[..len as usize]);
            if matches!(
                cls.as_str(),
                "Windows.UI.Core.CoreWindow"
                    | "Shell_TrayWnd"
                    | "Shell_SecondaryTrayWnd"
                    | "XamlExplorerHostIslandWindow"
                    | "MultitaskingViewFrame"
                    | "TaskSwitcherWnd"
                    | "ForegroundStaging"
            ) {
                return true;
            }
            // Regular desktop shell (`Progman` / `WorkerW`) is checked separately with strict
            // IHWindowClass focus + topmost validation so clicking the desktop is never stolen.
            if matches!(cls.as_str(), "Progman" | "WorkerW") {
                return false;
            }
        }
        unsafe { is_window_cloaked(hwnd) }
    }

    /// Returns true if `hwnd` is the Windows Explorer desktop shell (`Progman` / `WorkerW`).
    unsafe fn is_desktop_shell_window(hwnd: Hwnd) -> bool {
        if hwnd.is_null() {
            return false;
        }
        let mut buf = [0u16; 32];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return false;
        }
        let cls = String::from_utf16_lossy(&buf[..len as usize]);
        matches!(cls.as_str(), "Progman" | "WorkerW")
    }

    /// Walks UPWARD in the Win32 Z-order (`GW_HWNDPREV`) starting from `host_hwnd`'s top-level
    /// root window (`GA_ROOT`, supporting both `WS_CHILD` and popup hosts) to verify that no other
    /// real, visible, uncloaked, non-topmost application window covers Atermio.
    unsafe fn is_rdp_host_topmost_normal_window(host_hwnd: Hwnd) -> bool {
        if host_hwnd.is_null()
            || unsafe { IsWindow(host_hwnd) } == 0
            || unsafe { IsWindowVisible(host_hwnd) } == 0
            || unsafe { IsIconic(host_hwnd) } != 0
        {
            return false;
        }
        let top_hwnd = {
            let root = unsafe { GetAncestor(host_hwnd, GA_ROOT) };
            if !root.is_null() { root } else { host_hwnd }
        };
        if unsafe { IsWindowVisible(top_hwnd) } == 0 || unsafe { IsIconic(top_hwnd) } != 0 {
            return false;
        }
        let owner = unsafe { GetWindow(top_hwnd, GW_OWNER) };
        if !owner.is_null()
            && (unsafe { IsWindowVisible(owner) } == 0 || unsafe { IsIconic(owner) } != 0)
        {
            return false;
        }
        let mut top_rc = Rect::default();
        let has_top_rc = unsafe { GetWindowRect(top_hwnd, &mut top_rc) } != 0
            && top_rc.right > top_rc.left
            && top_rc.bottom > top_rc.top;
        let my_pid = unsafe { GetCurrentProcessId() };
        let mut cur = unsafe { GetWindow(top_hwnd, GW_HWNDPREV) };
        let mut steps = 0usize;
        let mut dwm_queries = 0usize;
        while !cur.is_null() && steps < 512 {
            steps += 1;
            // Cheapest filters first so DwmGetWindowAttribute is rarely called inside WH_KEYBOARD_LL
            if unsafe { IsWindowVisible(cur) } != 0 {
                let ex = unsafe { GetWindowLongW(cur, GWL_EXSTYLE) };
                if (ex & WS_EX_TOPMOST) == 0 && unsafe { IsIconic(cur) } == 0 {
                    let mut rc = Rect::default();
                    let has_real_size = unsafe { GetWindowRect(cur, &mut rc) } != 0
                        && (rc.right - rc.left) > 16
                        && (rc.bottom - rc.top) > 16;
                    let overlaps_top = !has_top_rc
                        || (rc.left < top_rc.right
                            && rc.right > top_rc.left
                            && rc.top < top_rc.bottom
                            && rc.bottom > top_rc.top);
                    if has_real_size && overlaps_top {
                        let mut pid: u32 = 0;
                        unsafe { GetWindowThreadProcessId(cur, &mut pid) };
                        if pid != my_pid {
                            if dwm_queries >= 16 {
                                // Bound DWM RPC budget inside WH_KEYBOARD_LL to avoid LowLevelHooksTimeout
                                return false;
                            }
                            dwm_queries += 1;
                            if !unsafe { is_window_cloaked(cur) } {
                                // Another visible, uncloaked, non-topmost app window covers our RDP host
                                return false;
                            }
                        }
                    }
                }
            }
            cur = unsafe { GetWindow(cur, GW_HWNDPREV) };
        }
        true
    }

    /// Finds the topmost visible registered `AtermioRdpHost` when `GetForegroundWindow()` is
    /// NULL or a cloaked Windows 11 Shell CoreWindow (`SearchHost` / `StartMenuExperienceHost`).
    unsafe fn find_topmost_visible_rdp_host_in_zorder() -> Option<usize> {
        // Prefer the most recently interacted RDP host first
        let last = LAST_ACTIVE_RDP_HWND.load(Ordering::Acquire);
        if last != 0 {
            for slot in &RDP_HOST_HWNDS {
                if slot.load(Ordering::Acquire) == last
                    && unsafe { is_rdp_host_topmost_normal_window(last as Hwnd) }
                {
                    return Some(last);
                }
            }
        }
        for slot in &RDP_HOST_HWNDS {
            let h = slot.load(Ordering::Acquire);
            if h != 0 && unsafe { is_rdp_host_topmost_normal_window(h as Hwnd) } {
                return Some(h);
            }
        }
        None
    }

    fn match_rdp_host(fg_hwnd: usize) -> Option<usize> {
        if RDP_ACTIVE_COUNT.load(Ordering::Acquire) == 0 {
            return None;
        }
        // Fast path -1: while Alt is physically held and Win32 focus is intentionally parked on
        // WebView2 (`Chrome_WidgetWin_1`) so `WH_KEYBOARD_LL` fires for `Alt+Tab` / `Alt+<key>`,
        // route directly to the parked RDP host if its owner window is still active.
        let parked = ALT_PARKED_RDP_HWND.load(Ordering::Acquire);
        if parked != 0 {
            if is_alt_held() || ALT_TAB_ACTIVE.load(Ordering::Acquire) {
                if unsafe { IsWindow(parked as Hwnd) } != 0
                    && unsafe { IsWindowVisible(parked as Hwnd) } != 0
                {
                    let parked_root = unsafe { GetAncestor(parked as Hwnd, GA_ROOT) as usize };
                    if fg_hwnd == 0
                        || fg_hwnd == parked
                        || fg_hwnd == parked_root
                        || unsafe { is_shell_overlay_window(fg_hwnd as Hwnd) }
                    {
                        return Some(parked);
                    }
                }
            } else {
                ALT_PARKED_RDP_HWND.store(0, Ordering::Release);
            }
        }
        if fg_hwnd == 0 {
            return unsafe { find_topmost_visible_rdp_host_in_zorder() };
        }
        // Fast path 0: direct match (`GetForegroundWindow() == host_hwnd`)
        for slot in &RDP_HOST_HWNDS {
            let h = slot.load(Ordering::Acquire);
            if h != 0 && h == fg_hwnd {
                return Some(h);
            }
        }
        // Fallback 1: check root ancestor in case an inner child/owned window inside mstscax is active
        let root = unsafe { GetAncestor(fg_hwnd as Hwnd, GA_ROOT) as usize };
        if root != 0 && root != fg_hwnd {
            for slot in &RDP_HOST_HWNDS {
                let h = slot.load(Ordering::Acquire);
                if h != 0 && h == root {
                    return Some(h);
                }
            }
        }
        // Fallback 2: query the system foreground GUI thread (idThread = 0) so we catch
        // mstscax's separate IHWindowClass input thread even if focus lives on a child thread.
        let mut gti = GuiThreadInfo::default();
        if unsafe { GetGUIThreadInfo(0, &mut gti) } != 0 {
            for candidate in [gti.hwnd_focus, gti.hwnd_active] {
                if candidate.is_null() {
                    continue;
                }
                let cand_usize = candidate as usize;
                let cand_root = unsafe { GetAncestor(candidate, GA_ROOT) as usize };
                for slot in &RDP_HOST_HWNDS {
                    let h = slot.load(Ordering::Acquire);
                    if h != 0
                        && (h == cand_usize
                            || h == cand_root
                            || unsafe { IsChild(h as Hwnd, candidate) } != 0)
                    {
                        return Some(h);
                    }
                }
            }
        }
        // Fallback 3: also inspect fg_hwnd's own thread GUI focus
        let mut fg_pid: u32 = 0;
        let tid = unsafe { GetWindowThreadProcessId(fg_hwnd as Hwnd, &mut fg_pid) };
        if tid != 0 {
            let mut fg_gti = GuiThreadInfo::default();
            if unsafe { GetGUIThreadInfo(tid, &mut fg_gti) } != 0 && !fg_gti.hwnd_focus.is_null() {
                let focus_root = unsafe { GetAncestor(fg_gti.hwnd_focus, GA_ROOT) as usize };
                for slot in &RDP_HOST_HWNDS {
                    let h = slot.load(Ordering::Acquire);
                    if h != 0
                        && (h == fg_gti.hwnd_focus as usize
                            || h == focus_root
                            || unsafe { IsChild(h as Hwnd, fg_gti.hwnd_focus) } != 0)
                    {
                        return Some(h);
                    }
                }
            }
        }
        // Fallback 4: inspect each registered RDP host's separate `IHWindowClass` input thread
        // whenever `fg_hwnd` belongs to Atermio OR to a Windows 11 Shell overlay (`SearchHost`).
        // Do NOT gate this on `fg_thread_focus.is_null()`: because `IHWindowClass` lives on its
        // own Win32 thread, clicking inside RDP sets `ih_tid`'s `hwnd_focus = IHWindowClass`
        // while `main_tid`'s `hwnd_focus` can still point to WebView2 if `owner_hwnd` stayed
        // foreground. Conversely, clicking Atermio's toolbar/modals clears `ih_tid`'s `hwnd_focus`
        // to NULL, so checking `ih_tid`'s `hwnd_focus` distinguishes RDP vs WebView2 accurately.
        let my_pid = unsafe { GetCurrentProcessId() };
        let fg_is_shell = fg_pid != my_pid && unsafe { is_shell_overlay_window(fg_hwnd as Hwnd) };
        let fg_is_desktop =
            fg_pid != my_pid && !fg_is_shell && unsafe { is_desktop_shell_window(fg_hwnd as Hwnd) };
        if fg_is_shell || fg_pid == my_pid || fg_is_desktop {
            let last_active = LAST_ACTIVE_RDP_HWND.load(Ordering::Acquire);
            for (idx, slot) in RDP_HOST_HWNDS.iter().enumerate() {
                let h = slot.load(Ordering::Acquire);
                if h == 0 {
                    continue;
                }
                let mut ih_tid = RDP_HOST_IH_TIDS[idx].load(Ordering::Acquire);
                if ih_tid == 0 {
                    ih_tid = discover_rdp_ih_tid(h);
                    if ih_tid != 0 {
                        RDP_HOST_IH_TIDS[idx].store(ih_tid, Ordering::Release);
                    }
                }
                if ih_tid != 0 {
                    let mut ih_gti = GuiThreadInfo::default();
                    if unsafe { GetGUIThreadInfo(ih_tid, &mut ih_gti) } != 0
                        && !ih_gti.hwnd_focus.is_null()
                        && (ih_gti.hwnd_focus as usize == h
                            || unsafe { IsChild(h as Hwnd, ih_gti.hwnd_focus) } != 0)
                    {
                        if fg_is_desktop {
                            // Windows 11 occasionally leaves `Progman`/`WorkerW` as foreground
                            // right after dismissing Start Menu while the user is clicking inside
                            // `IHWindowClass` (`WS_EX_NOPARENTNOTIFY`). Only match if this exact
                            // host is still the last active RDP host AND Atermio is topmost.
                            if last_active == h
                                && unsafe { is_rdp_host_topmost_normal_window(h as Hwnd) }
                            {
                                return Some(h);
                            }
                        } else {
                            LAST_ACTIVE_RDP_HWND.store(h, Ordering::Release);
                            return Some(h);
                        }
                    }
                }
            }
            // Fallback 4b: when Atermio's own top-level window is foreground (`fg_pid == my_pid`)
            // and the user has an active visible embedded RDP host inside `fg_hwnd` (e.g. right
            // after opening/switching to an RDP tab before clicking inside the canvas) and no
            // VNC/SPICE/X11 webview canvas has explicitly claimed keyboard capture, route Win /
            // Win+<key> / Alt+Tab to that RDP host so press #1 never leaks to the local Start Menu.
            if fg_pid == my_pid && !WEBVIEW_CAPTURE_ACTIVE.load(Ordering::Acquire) {
                if last_active != 0 {
                    for slot in &RDP_HOST_HWNDS {
                        if slot.load(Ordering::Acquire) == last_active
                            && unsafe { IsWindow(last_active as Hwnd) } != 0
                            && unsafe { IsWindowVisible(last_active as Hwnd) } != 0
                            && unsafe { GetAncestor(last_active as Hwnd, GA_ROOT) as usize }
                                == fg_hwnd
                        {
                            return Some(last_active);
                        }
                    }
                }
            }
            // Fallback 5: if Windows 11 left a Shell overlay (`SearchHost` / Start menu, cloaked or
            // not) in foreground, verify via upward Z-order walk that our `AtermioRdpHost` is the
            // frontmost visible normal application window, i.e. what the user is actually working in.
            if fg_is_shell {
                if let Some(top_rdp) = unsafe { find_topmost_visible_rdp_host_in_zorder() } {
                    return Some(top_rdp);
                }
            }
        }
        None
    }

    /// Records the currently interacted `AtermioRdpHost` HWND (called from host `WndProc` on
    /// `WM_MOUSEACTIVATE` / `WM_ACTIVATE` / `WM_PARENTNOTIFY`).
    pub fn mark_rdp_host_interacted(host_hwnd: usize, active: bool) {
        if active {
            LAST_ACTIVE_RDP_HWND.store(host_hwnd, Ordering::Release);
        } else if LAST_ACTIVE_RDP_HWND.load(Ordering::Acquire) == host_hwnd {
            LAST_ACTIVE_RDP_HWND.store(0, Ordering::Release);
        }
    }

    /// Clears active RDP host ownership when the user clicks outside the RDP canvas inside
    /// Atermio (e.g. into a split terminal pane or Copilot drawer).
    pub fn clear_rdp_host_interacted() {
        LAST_ACTIVE_RDP_HWND.store(0, Ordering::Release);
    }

    /// Clears any in-flight `WM_INPUT` fallback Win-key state (e.g. when the owner window
    /// deactivates or focus moves outside the embedded RDP viewport).
    pub fn reset_rdp_raw_win_state() {
        let was_held = RAW_WIN_HELD.swap(false, Ordering::AcqRel);
        let was_delivered = RAW_WIN_DELIVERED.swap(false, Ordering::AcqRel);
        let prev_host = RAW_WIN_RDP_HWND.swap(0, Ordering::AcqRel);
        if let Some(tx) = EVENT_TX.get() {
            for vk in 0..256usize {
                if RAW_SUPPRESSED_KEYS[vk].swap(false, Ordering::AcqRel) {
                    let packed = RAW_SUPPRESSED_SCANCODES[vk].swap(0, Ordering::AcqRel);
                    let sc = packed & 0xFFFF;
                    if (sc as usize) < 256 {
                        RAW_SWALLOW_SCAN_UNTIL_MS[sc as usize].store(0, Ordering::Release);
                    }
                    if prev_host != 0 {
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route: KeyRoute::RdpHost(prev_host),
                            vk: vk as u32,
                            scan_code: sc,
                            extended: (packed & 0x0001_0000) != 0,
                            down: false,
                            alt: false,
                            shift: false,
                        }));
                    }
                }
            }
            if was_held && was_delivered && prev_host != 0 {
                let win_vk = RAW_WIN_VK.load(Ordering::Acquire);
                let win_scan = RAW_WIN_SCAN.load(Ordering::Acquire);
                let _ = tx.send(EmitterMsg::Key(RawHookKey {
                    route: KeyRoute::RdpHost(prev_host),
                    vk: win_vk,
                    scan_code: win_scan,
                    extended: true,
                    down: false,
                    alt: false,
                    shift: false,
                }));
            }
        } else {
            for vk in 0..256usize {
                RAW_SUPPRESSED_KEYS[vk].store(false, Ordering::Release);
                RAW_SUPPRESSED_SCANCODES[vk].store(0, Ordering::Release);
                RAW_SWALLOW_SCAN_UNTIL_MS[vk].store(0, Ordering::Release);
            }
        }
    }

    /// Returns true if a legacy Win32 keyboard message queued to `mstscax.dll`'s `IHWindowClass`
    /// belongs to an active or just-completed `WM_INPUT` (`RIDEV_NOHOTKEYS`) `Win` / `Win+<key>`
    /// chord and must be swallowed so the chord key (e.g. `r` in `Win+R` or `e` in `Win+E`) does
    /// not leak as a duplicate typed character into the remote RDP session.
    pub fn should_swallow_rdp_legacy_key_msg(msg: u32, wparam: usize, lparam: isize) -> bool {
        const WM_CHAR: u32 = 0x0102;
        const WM_DEADCHAR: u32 = 0x0103;
        const WM_SYSCHAR: u32 = 0x0106;
        const WM_SYSDEADCHAR: u32 = 0x0107;

        let is_key_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        let is_key_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
        let is_char = matches!(msg, WM_CHAR | WM_DEADCHAR | WM_SYSCHAR | WM_SYSDEADCHAR);
        if !is_key_down && !is_key_up && !is_char {
            return false;
        }
        if RAW_WIN_HELD.load(Ordering::Acquire) {
            return true;
        }
        if (is_key_down || is_key_up)
            && wparam < 256
            && RAW_SUPPRESSED_KEYS[wparam].load(Ordering::Acquire)
        {
            return true;
        }
        if is_key_up || is_char {
            let sc = (((lparam as usize) >> 16) & 0xFF) as usize;
            if sc != 0 && sc < 256 {
                let until = RAW_SWALLOW_SCAN_UNTIL_MS[sc].load(Ordering::Acquire);
                if until != 0 && monotonic_ms() <= until {
                    return true;
                }
            }
        }
        false
    }

    /// Fallback `WM_INPUT` (`RAWKEYBOARD`) Win / `Win+<key>` handler paired with
    /// `RegisterRawInputDevices(RIDEV_NOHOTKEYS)` on the top-level owner window.
    /// When `WH_KEYBOARD_LL` intercepts and suppresses a key (`return 1`), `WM_INPUT` does not
    /// receive it; if any external hook/OS quirk ever bypasses `WH_KEYBOARD_LL` while Atermio
    /// is foreground, `RIDEV_NOHOTKEYS` still blocks the local Start Menu / Run / Explorer and
    /// this handler injects the exact scan-code sequence into the embedded RDP session while
    /// our thread-local `IHWindowClass` `WH_GETMESSAGE` filter prevents legacy `WM_KEYDOWN`/`WM_CHAR`
    /// chord characters (`r`, `e`, etc.) from leaking into the remote desktop.
    pub fn handle_rdp_raw_win_key(
        host_hwnd: usize,
        vk: u32,
        scan_code: u32,
        extended: bool,
        down: bool,
    ) {
        if host_hwnd == 0 || WIN_HELD.load(Ordering::Acquire) {
            return;
        }
        let is_win = vk == VK_LWIN || vk == VK_RWIN;
        let raw_held_now = RAW_WIN_HELD.load(Ordering::Acquire);
        let vk_idx = if vk < 256 { Some(vk as usize) } else { None };
        let is_raw_suppressed_up = !down
            && vk_idx
                .map(|idx| RAW_SUPPRESSED_KEYS[idx].load(Ordering::Acquire))
                .unwrap_or(false);

        if !is_win && !raw_held_now && !is_raw_suppressed_up {
            // A fresh normal key-down immediately ends any trailing swallow grace window for this
            // scan code so typing right after `Win+R` (e.g. `regedit`) never drops the first letter.
            if down {
                let sc = (scan_code & 0xFF) as usize;
                if sc != 0 && sc < 256 && RAW_SWALLOW_SCAN_UNTIL_MS[sc].load(Ordering::Acquire) != 0
                {
                    RAW_SWALLOW_SCAN_UNTIL_MS[sc].store(0, Ordering::Release);
                }
            }
            return;
        }
        // Ignore OS auto-repeat keydown floods while holding Win for a chord (Win+R / Win+E)
        if is_win && down && raw_held_now {
            return;
        }
        let Some(tx) = EVENT_TX.get() else {
            return;
        };

        crate::write_debug_log(format!(
            "[RDP WM_INPUT] host=0x{:X} vk=0x{:X} sc=0x{:X} ext={} down={} raw_held={}",
            host_hwnd, vk, scan_code, extended, down, raw_held_now
        ));

        if is_win {
            let scan = if scan_code != 0 {
                scan_code
            } else if vk == VK_LWIN {
                0x5B
            } else {
                0x5C
            };
            if down {
                if !RAW_WIN_HELD.swap(true, Ordering::AcqRel) {
                    RAW_WIN_VK.store(vk, Ordering::Release);
                    RAW_WIN_SCAN.store(scan, Ordering::Release);
                    RAW_WIN_RDP_HWND.store(host_hwnd, Ordering::Release);
                    RAW_WIN_DELIVERED.store(false, Ordering::Release);
                }
                let sc_idx = (scan & 0xFF) as usize;
                if sc_idx < 256 {
                    RAW_SWALLOW_SCAN_UNTIL_MS[sc_idx]
                        .store(monotonic_ms().saturating_add(250), Ordering::Release);
                }
            } else if RAW_WIN_HELD.swap(false, Ordering::AcqRel) {
                let target_host = RAW_WIN_RDP_HWND.load(Ordering::Acquire);
                let host = if target_host != 0 { target_host } else { host_hwnd };
                let was_delivered = RAW_WIN_DELIVERED.swap(false, Ordering::AcqRel);
                let sc_idx = (scan & 0xFF) as usize;
                if sc_idx < 256 {
                    RAW_SWALLOW_SCAN_UNTIL_MS[sc_idx]
                        .store(monotonic_ms().saturating_add(150), Ordering::Release);
                }
                if was_delivered {
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route: KeyRoute::RdpHost(host),
                        vk,
                        scan_code: scan,
                        extended: true,
                        down: false,
                        alt: false,
                        shift: false,
                    }));
                } else if !is_ctrl_held() && !is_shift_held() {
                    let _ = tx.send(EmitterMsg::RdpBatch(RdpBatchMsg {
                        host_hwnd: host,
                        steps: [
                            RdpBatchStep {
                                vk: VK_LCONTROL,
                                scan_code: SC_LCTRL,
                                extended: false,
                                down: true,
                            },
                            RdpBatchStep {
                                vk: VK_ESCAPE,
                                scan_code: SC_ESC,
                                extended: false,
                                down: true,
                            },
                            RdpBatchStep {
                                vk: VK_ESCAPE,
                                scan_code: SC_ESC,
                                extended: false,
                                down: false,
                            },
                            RdpBatchStep {
                                vk: VK_LCONTROL,
                                scan_code: SC_LCTRL,
                                extended: false,
                                down: false,
                            },
                        ],
                        len: 4,
                        atomic: true,
                    }));
                }
            }
            return;
        }

        if raw_held_now {
            let target_host = RAW_WIN_RDP_HWND.load(Ordering::Acquire);
            let host = if target_host != 0 { target_host } else { host_hwnd };
            let sc_idx = (scan_code & 0xFF) as usize;
            if sc_idx != 0 && sc_idx < 256 {
                RAW_SWALLOW_SCAN_UNTIL_MS[sc_idx]
                    .store(monotonic_ms().saturating_add(200), Ordering::Release);
            }
            if down {
                let already_down = vk_idx
                    .map(|idx| {
                        let prev = RAW_SUPPRESSED_KEYS[idx].swap(true, Ordering::AcqRel);
                        let packed =
                            (scan_code & 0xFFFF) | if extended { 0x0001_0000 } else { 0 };
                        RAW_SUPPRESSED_SCANCODES[idx].store(packed, Ordering::Release);
                        prev
                    })
                    .unwrap_or(false);
                if !RAW_WIN_DELIVERED.swap(true, Ordering::AcqRel) {
                    let win_vk = RAW_WIN_VK.load(Ordering::Acquire);
                    let win_scan = RAW_WIN_SCAN.load(Ordering::Acquire);
                    let _ = tx.send(EmitterMsg::RdpBatch(RdpBatchMsg {
                        host_hwnd: host,
                        steps: [
                            RdpBatchStep {
                                vk: win_vk,
                                scan_code: win_scan,
                                extended: true,
                                down: true,
                            },
                            RdpBatchStep {
                                vk,
                                scan_code,
                                extended,
                                down: true,
                            },
                            RdpBatchStep::EMPTY,
                            RdpBatchStep::EMPTY,
                        ],
                        len: 2,
                        atomic: true,
                    }));
                } else {
                    // Suppress OS key-repeat floods for letter chords (e.g. holding Win+R/Win+E),
                    // while still allowing repeat for navigation keys (Tab, Left/Up/Right/Down).
                    let allow_repeat = matches!(vk, VK_TAB | 0x25..=0x28);
                    if !already_down || allow_repeat {
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route: KeyRoute::RdpHost(host),
                            vk,
                            scan_code,
                            extended,
                            down: true,
                            alt: false,
                            shift: is_shift_held(),
                        }));
                    }
                }
            } else {
                if let Some(idx) = vk_idx {
                    RAW_SUPPRESSED_KEYS[idx].store(false, Ordering::Release);
                    RAW_SUPPRESSED_SCANCODES[idx].store(0, Ordering::Release);
                }
                if RAW_WIN_DELIVERED.load(Ordering::Acquire) {
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route: KeyRoute::RdpHost(host),
                        vk,
                        scan_code,
                        extended,
                        down: false,
                        alt: false,
                        shift: is_shift_held(),
                    }));
                }
            }
            return;
        }

        // User released Win before releasing the chord key (e.g. fast Win+R / Win+E release):
        // still deliver the matching key-up via SendKeys and keep the trailing swallow window active
        // so the remote desktop never sees a stuck or leaked character.
        if is_raw_suppressed_up {
            if let Some(idx) = vk_idx {
                if RAW_SUPPRESSED_KEYS[idx].swap(false, Ordering::AcqRel) {
                    let packed = RAW_SUPPRESSED_SCANCODES[idx].swap(0, Ordering::AcqRel);
                    let sc = if scan_code != 0 {
                        scan_code
                    } else {
                        packed & 0xFFFF
                    };
                    let ext = extended || (packed & 0x0001_0000) != 0;
                    let sc_idx = (sc & 0xFF) as usize;
                    if sc_idx != 0 && sc_idx < 256 {
                        RAW_SWALLOW_SCAN_UNTIL_MS[sc_idx]
                            .store(monotonic_ms().saturating_add(150), Ordering::Release);
                    }
                    let target_host = RAW_WIN_RDP_HWND.load(Ordering::Acquire);
                    let host = if target_host != 0 { target_host } else { host_hwnd };
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route: KeyRoute::RdpHost(host),
                        vk,
                        scan_code: sc,
                        extended: ext,
                        down: false,
                        alt: false,
                        shift: is_shift_held(),
                    }));
                }
            }
        }
    }

    /// Releases any held `Win` / `Alt+Tab` keys previously sent to `host_hwnd` when it loses
    /// activation (non-blocking via `EVENT_TX` so it is safe to call inside `WM_ACTIVATE`).
    pub fn release_rdp_host_held_keys(host_hwnd: usize) {
        if RAW_WIN_RDP_HWND.load(Ordering::Acquire) == host_hwnd {
            reset_rdp_raw_win_state();
        }
        let win_owned = WIN_HELD.load(Ordering::Acquire)
            && LAST_WIN_RDP_HWND.load(Ordering::Acquire) == host_hwnd;
        let alt_tab_owned = ALT_TAB_ACTIVE.load(Ordering::Acquire)
            && ALT_TAB_RDP_HWND.load(Ordering::Acquire) == host_hwnd;
        if !win_owned && !alt_tab_owned {
            return;
        }
        let route = KeyRoute::RdpHost(host_hwnd);
        if let Some(tx) = EVENT_TX.get() {
            if win_owned {
                LAST_WIN_RDP_HWND.store(0, Ordering::Release);
                let win_delivered = WIN_DOWN_DELIVERED.swap(false, Ordering::AcqRel);
                for vk in 0..256usize {
                    if SUPPRESSED_KEYS[vk].swap(false, Ordering::AcqRel) {
                        let packed = SUPPRESSED_SCANCODES[vk].swap(0, Ordering::AcqRel);
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route,
                            vk: vk as u32,
                            scan_code: packed & 0xFFFF,
                            extended: (packed & 0x0001_0000) != 0,
                            down: false,
                            alt: false,
                            shift: false,
                        }));
                    }
                }
                if LWIN_HELD.swap(false, Ordering::AcqRel) && win_delivered {
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route,
                        vk: VK_LWIN,
                        scan_code: 0x5B,
                        extended: true,
                        down: false,
                        alt: false,
                        shift: false,
                    }));
                }
                if RWIN_HELD.swap(false, Ordering::AcqRel) && win_delivered {
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route,
                        vk: VK_RWIN,
                        scan_code: 0x5C,
                        extended: true,
                        down: false,
                        alt: false,
                        shift: false,
                    }));
                }
                WIN_HELD.store(false, Ordering::Release);
            }
            if alt_tab_owned && ALT_TAB_ACTIVE.swap(false, Ordering::AcqRel) {
                ALT_TAB_RDP_HWND.store(0, Ordering::Release);
                if SUPPRESSED_KEYS[VK_TAB as usize].swap(false, Ordering::AcqRel) {
                    SUPPRESSED_SCANCODES[VK_TAB as usize].store(0, Ordering::Release);
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route,
                        vk: VK_TAB,
                        scan_code: SC_TAB,
                        extended: false,
                        down: false,
                        alt: true,
                        shift: false,
                    }));
                }
                if ALT_TAB_SHIFT_SENT.swap(false, Ordering::AcqRel) {
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route,
                        vk: VK_LSHIFT,
                        scan_code: SC_LSHIFT,
                        extended: false,
                        down: false,
                        alt: true,
                        shift: false,
                    }));
                }
                let use_ralt = ALT_TAB_USE_RALT.swap(false, Ordering::AcqRel);
                let _ = tx.send(EmitterMsg::Key(RawHookKey {
                    route,
                    vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                    scan_code: SC_LALT,
                    extended: use_ralt,
                    down: false,
                    alt: false,
                    shift: false,
                }));
            }
        }
    }

    fn discover_rdp_ih_tid(host_hwnd: usize) -> u32 {
        unsafe {
            let h = host_hwnd as Hwnd;
            if h.is_null() || IsWindow(h) == 0 {
                return 0;
            }
            let mut search = IhSearch {
                ih_hwnd: ptr::null_mut(),
                last_child: ptr::null_mut(),
            };
            let _ = EnumChildWindows(h, find_ih_window_cb, &mut search as *mut IhSearch as isize);
            if !search.ih_hwnd.is_null() {
                GetWindowThreadProcessId(search.ih_hwnd, ptr::null_mut())
            } else {
                0
            }
        }
    }

    struct IhSearch {
        ih_hwnd: Hwnd,
        last_child: Hwnd,
    }

    unsafe extern "system" fn find_ih_window_cb(hwnd: Hwnd, l_param: isize) -> Bool {
        let state = unsafe { &mut *(l_param as *mut IhSearch) };
        let mut buf = [0u16; 64];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len > 0 {
            let cls = String::from_utf16_lossy(&buf[..len as usize]);
            if cls.eq_ignore_ascii_case("IHWindowClass") {
                state.ih_hwnd = hwnd;
                return 0;
            }
        }
        state.last_child = hwnd;
        1
    }

    unsafe fn resolve_rdp_input_hwnd(host_hwnd: Hwnd) -> Hwnd {
        if host_hwnd.is_null() || unsafe { IsWindow(host_hwnd) } == 0 {
            return ptr::null_mut();
        }
        // Always prefer mstscax.dll's dedicated `IHWindowClass` child window first, since it
        // may live on a separate input thread and is the actual RDP keyboard capture sink.
        let mut search = IhSearch {
            ih_hwnd: ptr::null_mut(),
            last_child: ptr::null_mut(),
        };
        unsafe {
            let _ = EnumChildWindows(
                host_hwnd,
                find_ih_window_cb,
                &mut search as *mut IhSearch as isize,
            );
        }
        if !search.ih_hwnd.is_null() {
            return search.ih_hwnd;
        }
        let mut gti = GuiThreadInfo::default();
        if unsafe { GetGUIThreadInfo(0, &mut gti) } != 0
            && !gti.hwnd_focus.is_null()
            && unsafe { IsChild(host_hwnd, gti.hwnd_focus) } != 0
        {
            return gti.hwnd_focus;
        }
        if !search.last_child.is_null() {
            search.last_child
        } else {
            host_hwnd
        }
    }

    fn post_key_to_rdp_host_fallback(host_hwnd_raw: usize, ev: RawHookKey, scan: u32) {
        unsafe {
            let host = host_hwnd_raw as Hwnd;
            let target = resolve_rdp_input_hwnd(host);
            if target.is_null() || IsWindow(target) == 0 {
                return;
            }
            let msg = if ev.alt {
                if ev.down { WM_SYSKEYDOWN } else { WM_SYSKEYUP }
            } else if ev.down {
                WM_KEYDOWN
            } else {
                WM_KEYUP
            };
            let lparam = make_win32_key_lparam(scan, !ev.down, ev.extended, ev.alt);
            let _ = PostMessageW(target, msg, ev.vk as usize, lparam);
        }
    }

    /// Delivers a hooked Win / Win+<key> event into Embedded RDP via `IMsRdpClientNonScriptable::SendKeys`
    /// on the main STA thread (bypassing `WM_KEYDOWN` local hook filtering), falling back to direct
    /// `PostMessageW` to `IHWindowClass` if the RDP control is not yet in connected state.
    fn deliver_key_to_rdp_host(host_hwnd_raw: usize, ev: RawHookKey) {
        let scan = if ev.scan_code != 0 {
            ev.scan_code
        } else {
            unsafe { MapVirtualKeyW(ev.vk, MAPVK_VK_TO_VSC) }
        };
        if scan == 0 {
            return;
        }
        if let Some(app) = RDP_APP_HANDLE.get() {
            let app_clone = app.clone();
            let scheduled = app.run_on_main_thread(move || {
                let sent = app_clone
                    .try_state::<crate::rdp_embed::EmbeddedRdpManager>()
                    .map(|mgr| {
                        mgr.send_scancode_by_host_hwnd_on_main_thread(
                            host_hwnd_raw,
                            scan,
                            ev.extended,
                            ev.down,
                        )
                    })
                    .unwrap_or(false);
                if !sent {
                    post_key_to_rdp_host_fallback(host_hwnd_raw, ev, scan);
                }
            });
            if scheduled.is_ok() {
                return;
            }
        }
        post_key_to_rdp_host_fallback(host_hwnd_raw, ev, scan);
    }

    /// Delivers a small atomic/ordered scan-code batch into Embedded RDP via
    /// `IMsRdpClientNonScriptable::SendKeys` on the main STA thread (e.g., deferred `Win+<key>`
    /// chord start or standalone Start Menu `Ctrl+Esc`), with `PostMessageW` fallback.
    fn deliver_rdp_batch_to_host(batch: RdpBatchMsg) {
        let count = (batch.len as usize).min(batch.steps.len());
        if count == 0 {
            return;
        }
        let mut resolved: Vec<(u32, u32, bool, bool)> = Vec::with_capacity(count);
        for step in &batch.steps[..count] {
            let scan = if step.scan_code != 0 {
                step.scan_code
            } else {
                unsafe { MapVirtualKeyW(step.vk, MAPVK_VK_TO_VSC) }
            };
            if scan != 0 {
                resolved.push((step.vk, scan, step.extended, step.down));
            }
        }
        if resolved.is_empty() {
            return;
        }
        let send_steps: Vec<(u32, bool, bool)> = resolved
            .iter()
            .map(|&(_, sc, ext, down)| (sc, ext, down))
            .collect();
        let host_hwnd_raw = batch.host_hwnd;
        let atomic = batch.atomic;
        if let Some(app) = RDP_APP_HANDLE.get() {
            let app_clone = app.clone();
            let resolved_fallback = resolved.clone();
            let scheduled = app.run_on_main_thread(move || {
                let sent = app_clone
                    .try_state::<crate::rdp_embed::EmbeddedRdpManager>()
                    .map(|mgr| {
                        mgr.send_scancode_batch_by_host_hwnd_on_main_thread(
                            host_hwnd_raw,
                            &send_steps,
                            atomic,
                        )
                    })
                    .unwrap_or(false);
                if !sent {
                    for (vk, scan, extended, down) in resolved_fallback {
                        post_key_to_rdp_host_fallback(
                            host_hwnd_raw,
                            RawHookKey {
                                route: KeyRoute::RdpHost(host_hwnd_raw),
                                vk,
                                scan_code: scan,
                                extended,
                                down,
                                alt: false,
                                shift: false,
                            },
                            scan,
                        );
                    }
                }
            });
            if scheduled.is_ok() {
                return;
            }
        }
        for (vk, scan, extended, down) in resolved {
            post_key_to_rdp_host_fallback(
                host_hwnd_raw,
                RawHookKey {
                    route: KeyRoute::RdpHost(host_hwnd_raw),
                    vk,
                    scan_code: scan,
                    extended,
                    down,
                    alt: false,
                    shift: false,
                },
                scan,
            );
        }
    }

    fn reset_key_states_and_emit_releases() {
        reset_rdp_raw_win_state();
        let target_opt = active_target_lock().lock().ok().and_then(|g| g.clone());
        let rdp_hwnd = LAST_WIN_RDP_HWND.swap(0, Ordering::AcqRel);
        let alt_rdp_hwnd = ALT_TAB_RDP_HWND.swap(0, Ordering::AcqRel);
        let win_route = if rdp_hwnd != 0 {
            KeyRoute::RdpHost(rdp_hwnd)
        } else {
            KeyRoute::Webview
        };
        let alt_route = if alt_rdp_hwnd != 0 {
            KeyRoute::RdpHost(alt_rdp_hwnd)
        } else {
            KeyRoute::Webview
        };

        let mut releases: Vec<RawHookKey> = Vec::new();
        for vk in 0..256usize {
            if SUPPRESSED_KEYS[vk].swap(false, Ordering::AcqRel) {
                let packed = SUPPRESSED_SCANCODES[vk].swap(0, Ordering::AcqRel);
                let route = if vk == VK_TAB as usize && ALT_TAB_ACTIVE.load(Ordering::Acquire) {
                    alt_route
                } else {
                    win_route
                };
                releases.push(RawHookKey {
                    route,
                    vk: vk as u32,
                    scan_code: packed & 0xFFFF,
                    extended: (packed & 0x0001_0000) != 0,
                    down: false,
                    alt: false,
                    shift: false,
                });
            }
        }
        let win_delivered = WIN_DOWN_DELIVERED.swap(false, Ordering::AcqRel);
        if LWIN_HELD.swap(false, Ordering::AcqRel) && win_delivered {
            releases.push(RawHookKey {
                route: win_route,
                vk: VK_LWIN,
                scan_code: 0x5B,
                extended: true,
                down: false,
                alt: false,
                shift: false,
            });
        }
        if RWIN_HELD.swap(false, Ordering::AcqRel) && win_delivered {
            releases.push(RawHookKey {
                route: win_route,
                vk: VK_RWIN,
                scan_code: 0x5C,
                extended: true,
                down: false,
                alt: false,
                shift: false,
            });
        }
        WIN_HELD.store(false, Ordering::Release);

        if ALT_TAB_ACTIVE.swap(false, Ordering::AcqRel) {
            if ALT_TAB_SHIFT_SENT.swap(false, Ordering::AcqRel) {
                releases.push(RawHookKey {
                    route: alt_route,
                    vk: VK_LSHIFT,
                    scan_code: SC_LSHIFT,
                    extended: false,
                    down: false,
                    alt: true,
                    shift: false,
                });
            }
            let use_ralt = ALT_TAB_USE_RALT.swap(false, Ordering::AcqRel);
            releases.push(RawHookKey {
                route: alt_route,
                vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                scan_code: SC_LALT,
                extended: use_ralt,
                down: false,
                alt: false,
                shift: false,
            });
        }

        for ev in releases {
            match ev.route {
                KeyRoute::RdpHost(h) => deliver_key_to_rdp_host(h, ev),
                KeyRoute::Webview => {
                    if let Some(ref target) = target_opt {
                        let _ = target.app.emit(
                            "remote-hook-key",
                            RemoteHookKeyEvent {
                                session_id: target.session_id.clone(),
                                protocol: target.protocol.clone(),
                                vk: ev.vk,
                                scan_code: ev.scan_code,
                                extended: ev.extended,
                                down: ev.down,
                                shift: ev.shift,
                            },
                        );
                    }
                }
            }
        }
    }

    unsafe extern "system" fn low_level_kb_proc(
        n_code: i32,
        w_param: usize,
        l_param: isize,
    ) -> isize {
        #[cfg(debug_assertions)]
        {
            if n_code >= 0 && RDP_ACTIVE_COUNT.load(Ordering::Acquire) > 0 {
                let kb = unsafe { &*(l_param as *const KbdLlHookStruct) };
                let vk = kb.vk_code;
                if vk == VK_LWIN
                    || vk == VK_RWIN
                    || vk == VK_TAB
                    || vk == VK_LMENU
                    || vk == VK_RMENU
                    || vk == VK_SPACE
                    || (WIN_HELD.load(Ordering::Acquire) && (vk == 0x52 || vk == 0x45))
                {
                    let started = std::time::Instant::now();
                    let fg = unsafe { GetForegroundWindow() as usize };
                    let res = unsafe { low_level_kb_proc_inner(n_code, w_param, l_param) };
                    let mut gti = GuiThreadInfo::default();
                    let _ = unsafe { GetGUIThreadInfo(0, &mut gti) };
                    if let Some(tx) = EVENT_TX.get() {
                        let _ = tx.send(EmitterMsg::DebugRaw {
                            tid: unsafe { GetCurrentThreadId() },
                            vk,
                            msg: w_param as u32,
                            flags: kb.flags,
                            extra: kb.dw_extra_info,
                            fg,
                            gti_focus: gti.hwnd_focus as usize,
                            suppressed: res == 1,
                            elapsed_us: started.elapsed().as_micros() as u64,
                        });
                    }
                    return res;
                }
            }
        }
        unsafe { low_level_kb_proc_inner(n_code, w_param, l_param) }
    }

    unsafe fn low_level_kb_proc_inner(
        n_code: i32,
        w_param: usize,
        l_param: isize,
    ) -> isize {
        if n_code < 0 {
            return unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) };
        }

        let rdp_any = RDP_ACTIVE_COUNT.load(Ordering::Acquire) > 0;
        let web_any = WEBVIEW_CAPTURE_ACTIVE.load(Ordering::Acquire);
        if !rdp_any && !web_any {
            return unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) };
        }

        let kb = unsafe { &*(l_param as *const KbdLlHookStruct) };
        // Do NOT skip `LLKHF_INJECTED`: remote-control tools (ToDesk/RustDesk/Sunlogin),
        // PowerToys Keyboard Manager, AutoHotkey, and VM guest keyboards legitimately inject
        // user keystrokes with LLKHF_INJECTED set. Atermio never calls SendInput (it injects
        // via COM SendKeys / PostMessageW / IPC emit), so there is zero re-entry risk.
        if kb.dw_extra_info == ATERMIO_HOOK_EXTRA_TAG
            || kb.dw_extra_info == MSTSCAX_INJECT_EXTRA_TAG
        {
            return unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) };
        }

        let msg = w_param as u32;
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
        if !is_down && !is_up {
            return unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) };
        }

        let vk = kb.vk_code;
        let extended = (kb.flags & LLKHF_EXTENDED) != 0;
        let alt = (kb.flags & LLKHF_ALTDOWN) != 0 || msg == WM_SYSKEYDOWN || msg == WM_SYSKEYUP;
        let vk_idx = if vk < 256 { Some(vk as usize) } else { None };

        let is_win_key = vk == VK_LWIN || vk == VK_RWIN;
        let win_held_now = WIN_HELD.load(Ordering::Acquire);
        let is_suppressed_up = is_up
            && vk_idx
                .map(|idx| SUPPRESSED_KEYS[idx].load(Ordering::Acquire))
                .unwrap_or(false);
        let alt_tab_active_now = ALT_TAB_ACTIVE.load(Ordering::Acquire);
        let is_alt_key = vk == VK_LMENU || vk == VK_RMENU || vk == VK_MENU;
        let is_shift_key = vk == VK_LSHIFT || vk == VK_RSHIFT;
        let mut alt_parked_now = ALT_PARKED_RDP_HWND.load(Ordering::Acquire) != 0;
        if alt_parked_now && !alt && !is_alt_key && !is_alt_held() {
            let stale_host = clear_rdp_alt_focus_parked();
            alt_parked_now = false;
            if stale_host != 0 {
                if let Some(tx) = EVENT_TX.get() {
                    let _ = tx.send(EmitterMsg::RestoreRdpAfterAlt {
                        host_hwnd: stale_host,
                    });
                }
            }
        }
        let is_alt_tab_key = (vk == VK_TAB && (alt || alt_tab_active_now))
            || ((alt_tab_active_now || alt_parked_now) && (is_alt_key || is_shift_key))
            || (alt_parked_now && alt && !is_win_key);

        // O(1) fast-path exit for normal typing: zero Win32 API calls inside WH_KEYBOARD_LL.
        if !is_win_key && !win_held_now && !is_suppressed_up && !is_alt_tab_key {
            return unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) };
        }

        // Always finish an already-active Alt+Tab / Alt-parked release cleanly even if foreground
        // shifted momentarily, and pass Alt UP through CallNextHookEx so local OS never has a stuck Alt.
        if (alt_tab_active_now || alt_parked_now) && is_alt_key && is_up {
            let unpark_host = clear_rdp_alt_focus_parked();
            if ALT_TAB_ACTIVE.swap(false, Ordering::AcqRel) {
                let saved_rdp = ALT_TAB_RDP_HWND.swap(0, Ordering::AcqRel);
                let rel_route = if saved_rdp != 0 {
                    KeyRoute::RdpHost(saved_rdp)
                } else if unpark_host != 0 {
                    KeyRoute::RdpHost(unpark_host)
                } else {
                    KeyRoute::Webview
                };
                if let Some(tx) = EVENT_TX.get() {
                    // Users routinely release Alt 50-70ms BEFORE lifting Tab (`Alt DOWN -> Tab DOWN
                    // -> Alt UP -> Tab UP`). Flush any still-held chord key (e.g. Tab UP) BEFORE
                    // sending Alt UP so the remote task switcher receives a complete release pair
                    // and `IHWindowClass` swallows the trailing physical Tab UP via grace window.
                    if !WIN_HELD.load(Ordering::Acquire) {
                        for sup_vk in 0..256usize {
                            if SUPPRESSED_KEYS[sup_vk].swap(false, Ordering::AcqRel) {
                                let packed =
                                    SUPPRESSED_SCANCODES[sup_vk].swap(0, Ordering::AcqRel);
                                let sc = packed & 0xFFFF;
                                if sc != 0 && (sc as usize) < 256 {
                                    RAW_SWALLOW_SCAN_UNTIL_MS[sc as usize].store(
                                        monotonic_ms().saturating_add(250),
                                        Ordering::Release,
                                    );
                                }
                                let _ = tx.send(EmitterMsg::Key(RawHookKey {
                                    route: rel_route,
                                    vk: sup_vk as u32,
                                    scan_code: sc,
                                    extended: (packed & 0x0001_0000) != 0,
                                    down: false,
                                    alt: true,
                                    shift: false,
                                }));
                            }
                        }
                    }
                    if ALT_TAB_SHIFT_SENT.swap(false, Ordering::AcqRel) {
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route: rel_route,
                            vk: VK_LSHIFT,
                            scan_code: SC_LSHIFT,
                            extended: false,
                            down: false,
                            alt: true,
                            shift: false,
                        }));
                    }
                    let use_ralt = ALT_TAB_USE_RALT.swap(false, Ordering::AcqRel);
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route: rel_route,
                        vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                        scan_code: SC_LALT,
                        extended: use_ralt,
                        down: false,
                        alt: false,
                        shift: false,
                    }));
                    if unpark_host != 0 {
                        let _ = tx.send(EmitterMsg::RestoreRdpAfterAlt {
                            host_hwnd: unpark_host,
                        });
                    }
                }
            } else if unpark_host != 0 {
                // Standalone Alt tap: IHWindowClass received Alt DOWN before focus parked on
                // WebView2 (and WM_KILLFOCUS was suppressed), so deliver the matching Alt UP
                // followed strictly in FIFO order by restoring RIDEV_NOHOTKEYS and IHWindowClass focus.
                if let Some(tx) = EVENT_TX.get() {
                    let use_ralt = vk == VK_RMENU || extended;
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route: KeyRoute::RdpHost(unpark_host),
                        vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                        scan_code: SC_LALT,
                        extended: use_ralt,
                        down: false,
                        alt: false,
                        shift: false,
                    }));
                    let _ = tx.send(EmitterMsg::RestoreRdpAfterAlt {
                        host_hwnd: unpark_host,
                    });
                }
            }
            return unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) };
        }

        // Keep Shift state balanced during an active Alt+Tab sequence without blocking local Shift.
        if alt_tab_active_now && is_shift_key && is_up {
            if ALT_TAB_SHIFT_SENT.swap(false, Ordering::AcqRel) {
                let saved_rdp = ALT_TAB_RDP_HWND.load(Ordering::Acquire);
                let rel_route = if saved_rdp != 0 {
                    KeyRoute::RdpHost(saved_rdp)
                } else {
                    KeyRoute::Webview
                };
                if let Some(tx) = EVENT_TX.get() {
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route: rel_route,
                        vk: VK_LSHIFT,
                        scan_code: SC_LSHIFT,
                        extended: false,
                        down: false,
                        alt: true,
                        shift: false,
                    }));
                }
            }
            return unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) };
        }

        let fg = unsafe { GetForegroundWindow() as usize };
        let route = if let Some(rdp_hwnd) = match_rdp_host(fg) {
            Some(KeyRoute::RdpHost(rdp_hwnd))
        } else if web_any {
            let web_hwnd = WEBVIEW_TARGET_HWND.load(Ordering::Acquire);
            if web_hwnd != 0 {
                let fg_matches_web = fg == web_hwnd
                    || (fg != 0
                        && unsafe { GetAncestor(fg as Hwnd, GA_ROOT) as usize } == web_hwnd)
                    || ((fg == 0 || unsafe { is_shell_overlay_window(fg as Hwnd) })
                        && unsafe { is_rdp_host_topmost_normal_window(web_hwnd as Hwnd) });
                if fg_matches_web {
                    Some(KeyRoute::Webview)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };

        let Some(route) = route else {
            #[cfg(debug_assertions)]
            if rdp_any && (is_win_key || (vk == VK_TAB && alt)) {
                // Keep WH_KEYBOARD_LL sub-millisecond: defer all diagnostic Win32/DWM queries
                // to the background emitter thread.
                let rdp0 = RDP_HOST_HWNDS
                    .iter()
                    .map(|s| s.load(Ordering::Acquire))
                    .find(|&h| h != 0)
                    .unwrap_or(0);
                if let Some(tx) = EVENT_TX.get() {
                    let _ = tx.send(EmitterMsg::DebugWinMiss {
                        vk,
                        flags: kb.flags,
                        fg,
                        rdp0_hwnd: rdp0,
                        last_active: LAST_ACTIVE_RDP_HWND.load(Ordering::Acquire),
                    });
                }
            }
            // If a previously suppressed Win key or chord key is being released after focus moved,
            // release it cleanly on the previous remote target and suppress the orphan local key-up.
            if is_up && is_win_key && win_held_now {
                let was_held = if vk == VK_LWIN {
                    LWIN_HELD.swap(false, Ordering::AcqRel)
                } else {
                    RWIN_HELD.swap(false, Ordering::AcqRel)
                };
                let any_win =
                    LWIN_HELD.load(Ordering::Acquire) || RWIN_HELD.load(Ordering::Acquire);
                WIN_HELD.store(any_win, Ordering::Release);
                let prev_rdp = if !any_win {
                    LAST_WIN_RDP_HWND.swap(0, Ordering::AcqRel)
                } else {
                    LAST_WIN_RDP_HWND.load(Ordering::Acquire)
                };
                if was_held {
                    let was_delivered = if !any_win {
                        WIN_DOWN_DELIVERED.swap(false, Ordering::AcqRel)
                    } else {
                        WIN_DOWN_DELIVERED.load(Ordering::Acquire)
                    };
                    if was_delivered {
                        let rel_route = if prev_rdp != 0 {
                            KeyRoute::RdpHost(prev_rdp)
                        } else {
                            KeyRoute::Webview
                        };
                        if let Some(tx) = EVENT_TX.get() {
                            let _ = tx.send(EmitterMsg::Key(RawHookKey {
                                route: rel_route,
                                vk,
                                scan_code: if vk == VK_LWIN { 0x5B } else { 0x5C },
                                extended: true,
                                down: false,
                                alt,
                                shift: false,
                            }));
                        }
                    }
                    return 1;
                }
            }
            if is_suppressed_up {
                if let Some(idx) = vk_idx {
                    if SUPPRESSED_KEYS[idx].swap(false, Ordering::AcqRel) {
                        let packed = SUPPRESSED_SCANCODES[idx].swap(0, Ordering::AcqRel);
                        let prev_rdp = LAST_WIN_RDP_HWND.load(Ordering::Acquire);
                        let rel_route = if prev_rdp != 0 {
                            KeyRoute::RdpHost(prev_rdp)
                        } else {
                            KeyRoute::Webview
                        };
                        if let Some(tx) = EVENT_TX.get() {
                            let _ = tx.send(EmitterMsg::Key(RawHookKey {
                                route: rel_route,
                                vk,
                                scan_code: packed & 0xFFFF,
                                extended: (packed & 0x0001_0000) != 0,
                                down: false,
                                alt,
                                shift: false,
                            }));
                        }
                        return 1;
                    }
                }
            }
            return unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) };
        };

        // Handle Alt+Tab / Alt+Shift+Tab passthrough into the remote desktop
        if vk == VK_TAB && (alt || alt_tab_active_now) && !win_held_now {
            let tab_scan = if kb.scan_code != 0 {
                kb.scan_code
            } else {
                SC_TAB
            };
            if is_down {
                SUPPRESSED_KEYS[VK_TAB as usize].store(true, Ordering::Release);
                SUPPRESSED_SCANCODES[VK_TAB as usize].store(tab_scan & 0xFFFF, Ordering::Release);
                let shift_now = is_shift_held();
                let was_active = ALT_TAB_ACTIVE.swap(true, Ordering::AcqRel);
                match route {
                    KeyRoute::RdpHost(h) => ALT_TAB_RDP_HWND.store(h, Ordering::Release),
                    KeyRoute::Webview => ALT_TAB_RDP_HWND.store(0, Ordering::Release),
                }
                if let Some(tx) = EVENT_TX.get() {
                    if let KeyRoute::RdpHost(host_hwnd) = route {
                        if !was_active {
                            let use_ralt = is_ralt_held();
                            ALT_TAB_USE_RALT.store(use_ralt, Ordering::Release);
                            let mut steps = [RdpBatchStep::EMPTY; 4];
                            let mut len = 0u8;
                            steps[len as usize] = RdpBatchStep {
                                vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                                scan_code: SC_LALT,
                                extended: use_ralt,
                                down: true,
                            };
                            len += 1;
                            if shift_now {
                                ALT_TAB_SHIFT_SENT.store(true, Ordering::Release);
                                steps[len as usize] = RdpBatchStep {
                                    vk: VK_LSHIFT,
                                    scan_code: SC_LSHIFT,
                                    extended: false,
                                    down: true,
                                };
                                len += 1;
                            }
                            steps[len as usize] = RdpBatchStep {
                                vk: VK_TAB,
                                scan_code: tab_scan,
                                extended: false,
                                down: true,
                            };
                            len += 1;
                            let _ = tx.send(EmitterMsg::RdpBatch(RdpBatchMsg {
                                host_hwnd,
                                steps,
                                len,
                                atomic: true,
                            }));
                            return 1;
                        }
                    } else if !was_active {
                        let use_ralt = is_ralt_held();
                        ALT_TAB_USE_RALT.store(use_ralt, Ordering::Release);
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route,
                            vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                            scan_code: SC_LALT,
                            extended: use_ralt,
                            down: true,
                            alt: true,
                            shift: shift_now,
                        }));
                    }
                    if shift_now && !ALT_TAB_SHIFT_SENT.swap(true, Ordering::AcqRel) {
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route,
                            vk: VK_LSHIFT,
                            scan_code: SC_LSHIFT,
                            extended: false,
                            down: true,
                            alt: true,
                            shift: true,
                        }));
                    } else if !shift_now && ALT_TAB_SHIFT_SENT.swap(false, Ordering::AcqRel) {
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route,
                            vk: VK_LSHIFT,
                            scan_code: SC_LSHIFT,
                            extended: false,
                            down: false,
                            alt: true,
                            shift: false,
                        }));
                    }
                    let _ = tx.send(EmitterMsg::Key(RawHookKey {
                        route,
                        vk: VK_TAB,
                        scan_code: tab_scan,
                        extended: false,
                        down: true,
                        alt: true,
                        shift: shift_now,
                    }));
                }
                return 1;
            } else {
                // Only suppress Tab UP if we actually intercepted the matching Alt+Tab DOWN.
                let was_suppressed = SUPPRESSED_KEYS[VK_TAB as usize].swap(false, Ordering::AcqRel);
                if was_suppressed || alt_tab_active_now {
                    SUPPRESSED_SCANCODES[VK_TAB as usize].store(0, Ordering::Release);
                    if let Some(tx) = EVENT_TX.get() {
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route,
                            vk: VK_TAB,
                            scan_code: tab_scan,
                            extended: false,
                            down: false,
                            alt: true,
                            shift: is_shift_held(),
                        }));
                    }
                    return 1;
                }
            }
        }

        // While focus is temporarily parked on WebView2 for an Alt chord in Embedded RDP, forward
        // any non-Tab `Alt+<key>` combination (e.g. `Alt+F4`, `Alt+T`, `Alt+Esc`) to the remote RDP
        // session and suppress it locally so WebView2 / local Windows never consumes it.
        if alt_parked_now
            && alt
            && !win_held_now
            && !is_win_key
            && !is_alt_key
            && !is_shift_key
            && vk != VK_TAB
        {
            if let KeyRoute::RdpHost(host_hwnd) = route {
                let key_scan = if kb.scan_code != 0 {
                    kb.scan_code
                } else {
                    unsafe { MapVirtualKeyW(vk, MAPVK_VK_TO_VSC) }
                };
                if is_down {
                    if let Some(idx) = vk_idx {
                        SUPPRESSED_KEYS[idx].store(true, Ordering::Release);
                        let packed =
                            (key_scan & 0xFFFF) | if extended { 0x0001_0000 } else { 0 };
                        SUPPRESSED_SCANCODES[idx].store(packed, Ordering::Release);
                    }
                    let shift_now = is_shift_held();
                    let was_active = ALT_TAB_ACTIVE.swap(true, Ordering::AcqRel);
                    ALT_TAB_RDP_HWND.store(host_hwnd, Ordering::Release);
                    if let Some(tx) = EVENT_TX.get() {
                        if !was_active {
                            let use_ralt = is_ralt_held();
                            ALT_TAB_USE_RALT.store(use_ralt, Ordering::Release);
                            let mut steps = [RdpBatchStep::EMPTY; 4];
                            let mut len = 0u8;
                            steps[len as usize] = RdpBatchStep {
                                vk: if use_ralt { VK_RMENU } else { VK_LMENU },
                                scan_code: SC_LALT,
                                extended: use_ralt,
                                down: true,
                            };
                            len += 1;
                            if shift_now {
                                ALT_TAB_SHIFT_SENT.store(true, Ordering::Release);
                                steps[len as usize] = RdpBatchStep {
                                    vk: VK_LSHIFT,
                                    scan_code: SC_LSHIFT,
                                    extended: false,
                                    down: true,
                                };
                                len += 1;
                            }
                            steps[len as usize] = RdpBatchStep {
                                vk,
                                scan_code: key_scan,
                                extended,
                                down: true,
                            };
                            len += 1;
                            let _ = tx.send(EmitterMsg::RdpBatch(RdpBatchMsg {
                                host_hwnd,
                                steps,
                                len,
                                atomic: true,
                            }));
                        } else {
                            let _ = tx.send(EmitterMsg::Key(RawHookKey {
                                route,
                                vk,
                                scan_code: key_scan,
                                extended,
                                down: true,
                                alt: true,
                                shift: shift_now,
                            }));
                        }
                    }
                    return 1;
                } else {
                    if let Some(idx) = vk_idx {
                        SUPPRESSED_KEYS[idx].store(false, Ordering::Release);
                        SUPPRESSED_SCANCODES[idx].store(0, Ordering::Release);
                    }
                    if let Some(tx) = EVENT_TX.get() {
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route,
                            vk,
                            scan_code: key_scan,
                            extended,
                            down: false,
                            alt: true,
                            shift: is_shift_held(),
                        }));
                    }
                    return 1;
                }
            }
        }

        if is_win_key {
            let prev = if vk == VK_LWIN {
                LWIN_HELD.swap(is_down, Ordering::AcqRel)
            } else {
                RWIN_HELD.swap(is_down, Ordering::AcqRel)
            };
            let any_win =
                LWIN_HELD.load(Ordering::Acquire) || RWIN_HELD.load(Ordering::Acquire);
            WIN_HELD.store(any_win, Ordering::Release);
            match route {
                KeyRoute::RdpHost(h) if any_win => LAST_WIN_RDP_HWND.store(h, Ordering::Release),
                _ if !any_win => LAST_WIN_RDP_HWND.store(0, Ordering::Release),
                _ => {}
            }

            let scan = if kb.scan_code != 0 {
                kb.scan_code
            } else if vk == VK_LWIN {
                0x5B
            } else {
                0x5C
            };

            match route {
                KeyRoute::RdpHost(host_hwnd) => {
                    if is_down {
                        // Defer sending LWin/RWin DOWN for Embedded RDP until either a chord key
                        // arrives (flushing `[Win DOWN, key DOWN]` atomically) or Win is released
                        // alone (sending atomic `Ctrl+Esc` to toggle the remote Start Menu reliably).
                        if !prev {
                            WIN_DOWN_VK.store(vk, Ordering::Release);
                            WIN_DOWN_SCAN.store(scan, Ordering::Release);
                            WIN_DOWN_DELIVERED.store(false, Ordering::Release);
                        }
                    } else if prev {
                        let was_delivered = if !any_win {
                            WIN_DOWN_DELIVERED.swap(false, Ordering::AcqRel)
                        } else {
                            WIN_DOWN_DELIVERED.load(Ordering::Acquire)
                        };
                        if let Some(tx) = EVENT_TX.get() {
                            if was_delivered {
                                let _ = tx.send(EmitterMsg::Key(RawHookKey {
                                    route,
                                    vk,
                                    scan_code: scan,
                                    extended: true,
                                    down: false,
                                    alt,
                                    shift: is_shift_held(),
                                }));
                            } else if !any_win && !is_ctrl_held() && !is_shift_held() && !alt {
                                // Pure standalone Win tap -> atomic Ctrl+Esc Start Menu toggle
                                let _ = tx.send(EmitterMsg::RdpBatch(RdpBatchMsg {
                                    host_hwnd,
                                    steps: [
                                        RdpBatchStep {
                                            vk: VK_LCONTROL,
                                            scan_code: SC_LCTRL,
                                            extended: false,
                                            down: true,
                                        },
                                        RdpBatchStep {
                                            vk: VK_ESCAPE,
                                            scan_code: SC_ESC,
                                            extended: false,
                                            down: true,
                                        },
                                        RdpBatchStep {
                                            vk: VK_ESCAPE,
                                            scan_code: SC_ESC,
                                            extended: false,
                                            down: false,
                                        },
                                        RdpBatchStep {
                                            vk: VK_LCONTROL,
                                            scan_code: SC_LCTRL,
                                            extended: false,
                                            down: false,
                                        },
                                    ],
                                    len: 4,
                                    atomic: true,
                                }));
                            } else if !any_win {
                                // Modified standalone Win tap -> atomic Win down + up
                                let _ = tx.send(EmitterMsg::RdpBatch(RdpBatchMsg {
                                    host_hwnd,
                                    steps: [
                                        RdpBatchStep {
                                            vk,
                                            scan_code: scan,
                                            extended: true,
                                            down: true,
                                        },
                                        RdpBatchStep {
                                            vk,
                                            scan_code: scan,
                                            extended: true,
                                            down: false,
                                        },
                                        RdpBatchStep::EMPTY,
                                        RdpBatchStep::EMPTY,
                                    ],
                                    len: 2,
                                    atomic: true,
                                }));
                            }
                        }
                    }
                }
                KeyRoute::Webview => {
                    WIN_DOWN_DELIVERED.store(any_win, Ordering::Release);
                    // Suppress OS auto-repeat down floods for Win key while still blocking local Explorer
                    if !(is_down && prev) {
                        if let Some(tx) = EVENT_TX.get() {
                            let _ = tx.send(EmitterMsg::Key(RawHookKey {
                                route,
                                vk,
                                scan_code: scan,
                                extended: true,
                                down: is_down,
                                alt,
                                shift: is_shift_held(),
                            }));
                        }
                    }
                }
            }
            return 1;
        }

        if win_held_now {
            if let Some(idx) = vk_idx {
                if is_down {
                    SUPPRESSED_KEYS[idx].store(true, Ordering::Release);
                    let packed = (kb.scan_code & 0xFFFF) | if extended { 0x0001_0000 } else { 0 };
                    SUPPRESSED_SCANCODES[idx].store(packed, Ordering::Release);
                } else {
                    SUPPRESSED_KEYS[idx].store(false, Ordering::Release);
                    SUPPRESSED_SCANCODES[idx].store(0, Ordering::Release);
                }
            }
            if let Some(tx) = EVENT_TX.get() {
                if let KeyRoute::RdpHost(host_hwnd) = route {
                    if is_down && !WIN_DOWN_DELIVERED.swap(true, Ordering::AcqRel) {
                        let win_vk = WIN_DOWN_VK.load(Ordering::Acquire);
                        let win_scan = WIN_DOWN_SCAN.load(Ordering::Acquire);
                        let _ = tx.send(EmitterMsg::RdpBatch(RdpBatchMsg {
                            host_hwnd,
                            steps: [
                                RdpBatchStep {
                                    vk: win_vk,
                                    scan_code: win_scan,
                                    extended: true,
                                    down: true,
                                },
                                RdpBatchStep {
                                    vk,
                                    scan_code: kb.scan_code,
                                    extended,
                                    down: true,
                                },
                                RdpBatchStep::EMPTY,
                                RdpBatchStep::EMPTY,
                            ],
                            len: 2,
                            atomic: true,
                        }));
                        return 1;
                    }
                }
                let _ = tx.send(EmitterMsg::Key(RawHookKey {
                    route,
                    vk,
                    scan_code: kb.scan_code,
                    extended,
                    down: is_down,
                    alt,
                    shift: is_shift_held(),
                }));
            }
            return 1;
        }

        // If the user released Win/Alt before releasing the chord key (e.g., Win+R or Alt+Tab fast
        // release), still forward and suppress the chord key's key-up so it neither sticks remotely
        // nor leaks locally.
        if is_suppressed_up {
            if let Some(idx) = vk_idx {
                if SUPPRESSED_KEYS[idx].swap(false, Ordering::AcqRel) {
                    SUPPRESSED_SCANCODES[idx].store(0, Ordering::Release);
                    if let Some(tx) = EVENT_TX.get() {
                        let _ = tx.send(EmitterMsg::Key(RawHookKey {
                            route,
                            vk,
                            scan_code: kb.scan_code,
                            extended,
                            down: false,
                            alt,
                            shift: is_shift_held(),
                        }));
                    }
                    return 1;
                }
            }
        }

        unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) }
    }

    /// Process-scoped WinEvent callback running on `atermio-remote-key-hook`.
    /// Catches `IHWindowClass` focus acquisition (including direct clicks that bypass
    /// `WM_PARENTNOTIFY` due to `WS_EX_NOPARENTNOTIFY`) and top-level Atermio foreground
    /// transitions so our `WH_KEYBOARD_LL` hook is always re-armed strictly ABOVE
    /// `mstscax.dll`'s own `KeyboardHookMode=1` hook.
    unsafe extern "system" fn win_event_proc(
        _h_win_event_hook: HwinEventHook,
        event: u32,
        hwnd: Hwnd,
        _id_object: i32,
        _id_child: i32,
        id_event_thread: u32,
        _dwms_event_time: u32,
    ) {
        if hwnd.is_null() || RDP_ACTIVE_COUNT.load(Ordering::Acquire) == 0 {
            return;
        }
        let hwnd_usize = hwnd as usize;
        match event {
            EVENT_OBJECT_FOCUS => {
                for (idx, slot) in RDP_HOST_HWNDS.iter().enumerate() {
                    let h = slot.load(Ordering::Acquire);
                    if h != 0
                        && (h == hwnd_usize || unsafe { IsChild(h as Hwnd, hwnd) } != 0)
                    {
                        let mut ih_tid = discover_rdp_ih_tid(h);
                        if ih_tid == 0 {
                            ih_tid = id_event_thread;
                        }
                        if ih_tid != 0 {
                            RDP_HOST_IH_TIDS[idx].store(ih_tid, Ordering::Release);
                        }
                        LAST_ACTIVE_RDP_HWND.store(h, Ordering::Release);
                        let hook_tid = HOOK_THREAD_ID.load(Ordering::Acquire);
                        if hook_tid != 0 {
                            unsafe {
                                let _ = PostThreadMessageW(hook_tid, WM_APP_REARM, 1, 0);
                            }
                        }
                        crate::write_debug_log(format!(
                            "[KEY HOOK WINEVENT] focus in RDP host=0x{:X} hwnd=0x{:X} ih_tid={} -> rearm",
                            h, hwnd_usize, ih_tid
                        ));
                        return;
                    }
                }
                // If focus moved to a non-RDP child window inside our process (e.g. WebView2
                // toolbar, sidebar, terminal pane, or modal), clear active RDP host ownership —
                // EXCEPT while we intentionally parked focus on WebView2 during an Alt chord.
                if ALT_PARKED_RDP_HWND.load(Ordering::Acquire) == 0 {
                    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
                    if !root.is_null() && root != hwnd {
                        clear_rdp_host_interacted();
                    }
                }
            }
            EVENT_SYSTEM_FOREGROUND => {
                for slot in &RDP_HOST_HWNDS {
                    let h = slot.load(Ordering::Acquire);
                    if h != 0
                        && unsafe { IsWindowVisible(h as Hwnd) } != 0
                        && unsafe { GetAncestor(h as Hwnd, GA_ROOT) } == hwnd
                    {
                        let hook_tid = HOOK_THREAD_ID.load(Ordering::Acquire);
                        if hook_tid != 0 {
                            unsafe {
                                let _ = PostThreadMessageW(hook_tid, WM_APP_REARM, 1, 0);
                            }
                        }
                        crate::write_debug_log(format!(
                            "[KEY HOOK WINEVENT] foreground owner=0x{:X} rdp_host=0x{:X} -> rearm",
                            hwnd_usize, h
                        ));
                        return;
                    }
                }
            }
            _ => {}
        }
    }

    fn ensure_threads_started() {
        let _ = EVENT_TX.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<EmitterMsg>();
            std::thread::Builder::new()
                .name("atermio-remote-key-emitter".to_string())
                .spawn(move || {
                    while let Ok(msg) = rx.recv() {
                        match msg {
                            #[cfg(debug_assertions)]
                            EmitterMsg::DebugRaw {
                                tid,
                                vk,
                                msg,
                                flags,
                                extra,
                                fg,
                                gti_focus,
                                suppressed,
                                elapsed_us,
                            } => {
                                crate::write_debug_log(format!(
                                    "[KEY HOOK RAW] tid={} vk=0x{:X} msg=0x{:X} flags=0x{:X} extra=0x{:X} fg=0x{:X} focus=0x{:X} suppressed={} elapsed_us={}",
                                    tid, vk, msg, flags, extra, fg, gti_focus, suppressed, elapsed_us
                                ));
                            }
                            #[cfg(debug_assertions)]
                            EmitterMsg::DebugWinMiss {
                                vk,
                                flags,
                                fg,
                                rdp0_hwnd,
                                last_active,
                            } => unsafe {
                                let mut cls_buf = [0u16; 64];
                                let cls_len = if fg != 0 {
                                    GetClassNameW(
                                        fg as Hwnd,
                                        cls_buf.as_mut_ptr(),
                                        cls_buf.len() as i32,
                                    )
                                } else {
                                    0
                                };
                                let fg_cls = if cls_len > 0 {
                                    String::from_utf16_lossy(&cls_buf[..cls_len as usize])
                                } else {
                                    String::new()
                                };
                                let mut dbg_gti = GuiThreadInfo::default();
                                let _ = GetGUIThreadInfo(0, &mut dbg_gti);
                                let fg_shell = fg != 0 && is_shell_overlay_window(fg as Hwnd);
                                let rdp0_vis =
                                    rdp0_hwnd != 0 && IsWindowVisible(rdp0_hwnd as Hwnd) != 0;
                                let rdp0_topmost = rdp0_hwnd != 0
                                    && is_rdp_host_topmost_normal_window(rdp0_hwnd as Hwnd);
                                let ih_tid = RDP_HOST_IH_TIDS[0].load(Ordering::Acquire);
                                let mut ih_gti = GuiThreadInfo::default();
                                if ih_tid != 0 {
                                    let _ = GetGUIThreadInfo(ih_tid, &mut ih_gti);
                                }
                                crate::write_debug_log(format!(
                                    "[KEY HOOK MISS] vk=0x{:X} flags=0x{:X} fg=0x{:X}({}) shell={} gti_focus=0x{:X} ih_focus=0x{:X} rdp0=0x{:X} vis={} top={} last=0x{:X}",
                                    vk,
                                    flags,
                                    fg,
                                    fg_cls,
                                    fg_shell,
                                    dbg_gti.hwnd_focus as usize,
                                    ih_gti.hwnd_focus as usize,
                                    rdp0_hwnd,
                                    rdp0_vis,
                                    rdp0_topmost,
                                    last_active
                                ));
                            },
                            EmitterMsg::RdpBatch(batch) => {
                                crate::write_debug_log(format!(
                                    "[KEY HOOK BATCH RDP] host=0x{:X} len={} atomic={}",
                                    batch.host_hwnd, batch.len, batch.atomic
                                ));
                                deliver_rdp_batch_to_host(batch);
                            }
                            EmitterMsg::RestoreRdpAfterAlt { host_hwnd } => {
                                if let Some(app) = RDP_APP_HANDLE.get() {
                                    let _ = app.run_on_main_thread(move || {
                                        crate::rdp_embed::restore_rdp_focus_after_alt_on_main_thread(
                                            host_hwnd,
                                        );
                                    });
                                }
                            }
                            EmitterMsg::Key(ev) => match ev.route {
                                KeyRoute::RdpHost(host_hwnd) => {
                                    crate::write_debug_log(format!(
                                        "[KEY HOOK HIT RDP] host=0x{:X} vk=0x{:X} sc=0x{:X} ext={} down={}",
                                        host_hwnd, ev.vk, ev.scan_code, ev.extended, ev.down
                                    ));
                                    deliver_key_to_rdp_host(host_hwnd, ev);
                                }
                                KeyRoute::Webview => {
                                    let target_opt =
                                        active_target_lock().lock().ok().and_then(|g| g.clone());
                                    if let Some(target) = target_opt {
                                        let _ = target.app.emit(
                                            "remote-hook-key",
                                            RemoteHookKeyEvent {
                                                session_id: target.session_id,
                                                protocol: target.protocol,
                                                vk: ev.vk,
                                                scan_code: ev.scan_code,
                                                extended: ev.extended,
                                                down: ev.down,
                                                shift: ev.shift,
                                            },
                                        );
                                    }
                                }
                            },
                        }
                    }
                })
                .ok();
            tx
        });

        if HOOK_THREAD_ID.load(Ordering::Acquire) != 0 {
            return;
        }

        let (ready_tx, ready_rx) = mpsc::channel::<u32>();
        let spawned = std::thread::Builder::new()
            .name("atermio-remote-key-hook".to_string())
            .spawn(move || unsafe {
                let tid = GetCurrentThreadId();
                let mut msg = Msg::default();
                // Force creation of this thread's Win32 message queue before signaling ready
                let _ = PeekMessageW(&mut msg, ptr::null_mut(), 0, 0, PM_NOREMOVE);
                let _ = ready_tx.send(tid);

                let install_hook = || -> Hhook {
                    let hmod = GetModuleHandleW(ptr::null());
                    let mut h = SetWindowsHookExW(WH_KEYBOARD_LL, low_level_kb_proc, hmod, 0);
                    if h.is_null() {
                        h = SetWindowsHookExW(
                            WH_KEYBOARD_LL,
                            low_level_kb_proc,
                            ptr::null_mut(),
                            0,
                        );
                    }
                    let err = if h.is_null() { GetLastError() } else { 0 };
                    HOOK_INSTALLED.store(!h.is_null(), Ordering::Release);
                    crate::write_debug_log(format!(
                        "[KEY HOOK] install tid={} hhook=0x{:X} err={}",
                        tid, h as usize, err
                    ));
                    h
                };

                let mut hhook: Hhook = ptr::null_mut();
                let mut ev_focus_hook: HwinEventHook = ptr::null_mut();
                let mut ev_fg_hook: HwinEventHook = ptr::null_mut();
                let mut settle_timer_fast: usize = 0;
                let mut settle_timer_slow: usize = 0;
                let mut last_rearm_at: Option<std::time::Instant> = None;

                let ensure_win_event_hooks =
                    |ev_focus: &mut HwinEventHook, ev_fg: &mut HwinEventHook| {
                        if RDP_ACTIVE_COUNT.load(Ordering::Acquire) == 0 {
                            return;
                        }
                        let my_pid = GetCurrentProcessId();
                        if ev_focus.is_null() {
                            *ev_focus = SetWinEventHook(
                                EVENT_OBJECT_FOCUS,
                                EVENT_OBJECT_FOCUS,
                                ptr::null_mut(),
                                win_event_proc,
                                my_pid,
                                0,
                                WINEVENT_OUTOFCONTEXT,
                            );
                        }
                        if ev_fg.is_null() {
                            *ev_fg = SetWinEventHook(
                                EVENT_SYSTEM_FOREGROUND,
                                EVENT_SYSTEM_FOREGROUND,
                                ptr::null_mut(),
                                win_event_proc,
                                my_pid,
                                0,
                                WINEVENT_OUTOFCONTEXT,
                            );
                        }
                    };

                let arm_settle_timers = |t_fast: &mut usize, t_slow: &mut usize| {
                    if RDP_ACTIVE_COUNT.load(Ordering::Acquire) == 0 {
                        return;
                    }
                    let id_fast =
                        SetTimer(ptr::null_mut(), *t_fast, HOOK_SETTLE_DELAY_FAST_MS, ptr::null());
                    if id_fast != 0 {
                        *t_fast = id_fast;
                    }
                    let id_slow =
                        SetTimer(ptr::null_mut(), *t_slow, HOOK_SETTLE_DELAY_SLOW_MS, ptr::null());
                    if id_slow != 0 {
                        *t_slow = id_slow;
                    }
                };

                let cancel_settle_timers = |t_fast: &mut usize, t_slow: &mut usize| {
                    if *t_fast != 0 {
                        let _ = KillTimer(ptr::null_mut(), *t_fast);
                        *t_fast = 0;
                    }
                    if *t_slow != 0 {
                        let _ = KillTimer(ptr::null_mut(), *t_slow);
                        *t_slow = 0;
                    }
                };

                let rearm_hook =
                    |cur_hook: &mut Hhook, last_at: &mut Option<std::time::Instant>, force: bool| {
                        if !force {
                            if let Some(prev) = *last_at {
                                if prev.elapsed() < std::time::Duration::from_millis(15) {
                                    return;
                                }
                            }
                        }
                        // Install replacement hook BEFORE unhooking old handle so there is
                        // zero unhooked gap where a Win keypress could leak to Explorer.
                        let new_hook = install_hook();
                        if !new_hook.is_null() {
                            if !cur_hook.is_null() {
                                let _ = UnhookWindowsHookEx(*cur_hook);
                            }
                            *cur_hook = new_hook;
                            *last_at = Some(std::time::Instant::now());
                        }
                    };

                while GetMessageW(&mut msg, ptr::null_mut(), 0, 0) > 0 {
                    match msg.message {
                        WM_APP_INSTALL => {
                            if dispatch_main_thread_hook_op(MainHookOp::Install) {
                                if !hhook.is_null() {
                                    let _ = UnhookWindowsHookEx(hhook);
                                    hhook = ptr::null_mut();
                                }
                            } else if hhook.is_null() {
                                hhook = install_hook();
                                last_rearm_at = Some(std::time::Instant::now());
                            }
                            ensure_win_event_hooks(&mut ev_focus_hook, &mut ev_fg_hook);
                            arm_settle_timers(&mut settle_timer_fast, &mut settle_timer_slow);
                        }
                        WM_APP_REARM => {
                            ensure_win_event_hooks(&mut ev_focus_hook, &mut ev_fg_hook);
                            if dispatch_main_thread_hook_op(MainHookOp::Rearm { force: false }) {
                                if !hhook.is_null() {
                                    let _ = UnhookWindowsHookEx(hhook);
                                    hhook = ptr::null_mut();
                                }
                            } else {
                                rearm_hook(&mut hhook, &mut last_rearm_at, false);
                            }
                            arm_settle_timers(&mut settle_timer_fast, &mut settle_timer_slow);
                        }
                        WM_TIMER => {
                            if msg.w_param == settle_timer_fast && settle_timer_fast != 0 {
                                let _ = KillTimer(ptr::null_mut(), settle_timer_fast);
                                settle_timer_fast = 0;
                                if RDP_ACTIVE_COUNT.load(Ordering::Acquire) > 0 {
                                    if !dispatch_main_thread_hook_op(MainHookOp::Rearm {
                                        force: true,
                                    }) && !hhook.is_null()
                                    {
                                        rearm_hook(&mut hhook, &mut last_rearm_at, true);
                                    }
                                }
                            } else if msg.w_param == settle_timer_slow && settle_timer_slow != 0 {
                                let _ = KillTimer(ptr::null_mut(), settle_timer_slow);
                                settle_timer_slow = 0;
                                if RDP_ACTIVE_COUNT.load(Ordering::Acquire) > 0 {
                                    if !dispatch_main_thread_hook_op(MainHookOp::Rearm {
                                        force: true,
                                    }) && !hhook.is_null()
                                    {
                                        rearm_hook(&mut hhook, &mut last_rearm_at, true);
                                    }
                                }
                            }
                        }
                        WM_APP_UNINSTALL => {
                            cancel_settle_timers(&mut settle_timer_fast, &mut settle_timer_slow);
                            if !ev_focus_hook.is_null() {
                                let _ = UnhookWinEvent(ev_focus_hook);
                                ev_focus_hook = ptr::null_mut();
                            }
                            if !ev_fg_hook.is_null() {
                                let _ = UnhookWinEvent(ev_fg_hook);
                                ev_fg_hook = ptr::null_mut();
                            }
                            let _ = dispatch_main_thread_hook_op(MainHookOp::Uninstall);
                            if !hhook.is_null() {
                                let _ = UnhookWindowsHookEx(hhook);
                                hhook = ptr::null_mut();
                            }
                            HOOK_INSTALLED.store(false, Ordering::Release);
                        }
                        _ => {
                            if !msg.hwnd.is_null() {
                                let _ = DispatchMessageW(&msg);
                            }
                        }
                    }
                }
                cancel_settle_timers(&mut settle_timer_fast, &mut settle_timer_slow);
                if !ev_focus_hook.is_null() {
                    let _ = UnhookWinEvent(ev_focus_hook);
                }
                if !ev_fg_hook.is_null() {
                    let _ = UnhookWinEvent(ev_fg_hook);
                }
                if !hhook.is_null() {
                    let _ = UnhookWindowsHookEx(hhook);
                }
                HOOK_INSTALLED.store(false, Ordering::Release);
                HOOK_THREAD_ID.store(0, Ordering::Release);
            });

        if spawned.is_ok() {
            if let Ok(tid) = ready_rx.recv_timeout(std::time::Duration::from_secs(2)) {
                HOOK_THREAD_ID.store(tid, Ordering::Release);
            }
        }
    }

    fn sync_hook_installation_locked() {
        let need_hook = WEBVIEW_CAPTURE_ACTIVE.load(Ordering::Acquire)
            || RDP_ACTIVE_COUNT.load(Ordering::Acquire) > 0;
        if need_hook {
            ensure_threads_started();
            if !HOOK_INSTALLED.load(Ordering::Acquire) {
                let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
                if tid != 0 {
                    unsafe {
                        let _ = PostThreadMessageW(tid, WM_APP_INSTALL, 0, 0);
                    }
                }
            }
        } else if HOOK_INSTALLED.load(Ordering::Acquire) {
            let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_APP_UNINSTALL, 0, 0);
                }
            }
        }
    }

    pub fn register_rdp_host_window(app: Option<AppHandle>, host_hwnd: usize, visible: bool) {
        if let Some(handle) = app {
            let _ = RDP_APP_HANDLE.set(handle);
        }
        if host_hwnd == 0 {
            return;
        }
        let _lock = manager_lock().lock().unwrap_or_else(|e| e.into_inner());
        if visible {
            let ih_tid = discover_rdp_ih_tid(host_hwnd);
            let mut found_idx: Option<usize> = None;
            let mut free_idx: Option<usize> = None;
            for (idx, slot) in RDP_HOST_HWNDS.iter().enumerate() {
                let v = slot.load(Ordering::Acquire);
                if v == host_hwnd {
                    found_idx = Some(idx);
                    break;
                }
                if v == 0 && free_idx.is_none() {
                    free_idx = Some(idx);
                }
            }
            if let Some(idx) = found_idx {
                if ih_tid != 0 {
                    RDP_HOST_IH_TIDS[idx].store(ih_tid, Ordering::Release);
                }
            } else if let Some(idx) = free_idx {
                RDP_HOST_HWNDS[idx].store(host_hwnd, Ordering::Release);
                RDP_HOST_IH_TIDS[idx].store(ih_tid, Ordering::Release);
            }
        } else {
            for (idx, slot) in RDP_HOST_HWNDS.iter().enumerate() {
                if slot.load(Ordering::Acquire) == host_hwnd {
                    slot.store(0, Ordering::Release);
                    RDP_HOST_IH_TIDS[idx].store(0, Ordering::Release);
                }
            }
            if LAST_WIN_RDP_HWND.load(Ordering::Acquire) == host_hwnd
                || ALT_TAB_RDP_HWND.load(Ordering::Acquire) == host_hwnd
            {
                reset_key_states_and_emit_releases();
            }
            if LAST_ACTIVE_RDP_HWND.load(Ordering::Acquire) == host_hwnd {
                LAST_ACTIVE_RDP_HWND.store(0, Ordering::Release);
            }
        }
        let count = RDP_HOST_HWNDS
            .iter()
            .filter(|s| s.load(Ordering::Acquire) != 0)
            .count() as u32;
        let prev_count = RDP_ACTIVE_COUNT.swap(count, Ordering::AcqRel);
        sync_hook_installation_locked();
        if prev_count == 0 && count > 0 && HOOK_INSTALLED.load(Ordering::Acquire) {
            let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_APP_INSTALL, 0, 0);
                }
            }
        }
    }

    /// Refreshes the cached `IHWindowClass` input thread ID for an already-connected RDP host
    /// and re-arms `WH_KEYBOARD_LL` at the head of the Windows hook chain (ahead of mstscax /
    /// PowerToys / AutoHotkey) so `Win` / `Win+R` / `Win+E` are intercepted first while focused.
    pub fn refresh_rdp_host_window(host_hwnd: usize) {
        if host_hwnd == 0 {
            return;
        }
        let _lock = manager_lock().lock().unwrap_or_else(|e| e.into_inner());
        let ih_tid = discover_rdp_ih_tid(host_hwnd);
        let mut matched = false;
        for (idx, slot) in RDP_HOST_HWNDS.iter().enumerate() {
            if slot.load(Ordering::Acquire) == host_hwnd {
                if ih_tid != 0 {
                    RDP_HOST_IH_TIDS[idx].store(ih_tid, Ordering::Release);
                }
                matched = true;
                break;
            }
        }
        if matched {
            ensure_threads_started();
            let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_APP_REARM, 0, 0);
                }
            }
            crate::write_debug_log(format!(
                "[KEY HOOK] refreshed RDP host=0x{:X} ih_tid={} rearmed hook_tid={}",
                host_hwnd, ih_tid, tid
            ));
        }
    }

    #[derive(Clone, Default)]
    pub struct InnerManager {
        _marker: Arc<()>,
    }

    impl InnerManager {
        pub fn set_capture(
            &self,
            app: AppHandle,
            owner_hwnd: usize,
            session_id: String,
            protocol: String,
            active: bool,
        ) {
            let _lock = manager_lock().lock().unwrap_or_else(|e| e.into_inner());
            if active {
                let switching_session = active_target_lock()
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|t| t.session_id != session_id))
                    .unwrap_or(false);
                if switching_session {
                    reset_key_states_and_emit_releases();
                }
                if let Ok(mut g) = active_target_lock().lock() {
                    let _ = RDP_APP_HANDLE.set(app.clone());
                    *g = Some(ActiveTarget {
                        app,
                        session_id,
                        protocol,
                    });
                }
                WEBVIEW_TARGET_HWND.store(owner_hwnd, Ordering::Release);
                WEBVIEW_CAPTURE_ACTIVE.store(true, Ordering::Release);
                sync_hook_installation_locked();
            } else {
                // Only disarm if the calling session currently owns capture (prevents stale blur
                // from an older tab disarming a newly focused tab's capture).
                let is_owner = active_target_lock()
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|t| t.session_id == session_id))
                    .unwrap_or(false);
                if is_owner {
                    WEBVIEW_CAPTURE_ACTIVE.store(false, Ordering::Release);
                    reset_key_states_and_emit_releases();
                    WEBVIEW_TARGET_HWND.store(0, Ordering::Release);
                    if let Ok(mut g) = active_target_lock().lock() {
                        *g = None;
                    }
                    sync_hook_installation_locked();
                }
            }
        }

        /// Releases any held Win / Alt+Tab / chord keys when the app loses focus without tearing down
        /// session ownership, so returning focus to an active VNC/SPICE/RDP view works immediately.
        pub fn release_held_keys(&self) {
            let _lock = manager_lock().lock().unwrap_or_else(|e| e.into_inner());
            if WIN_HELD.load(Ordering::Acquire) || ALT_TAB_ACTIVE.load(Ordering::Acquire) {
                reset_key_states_and_emit_releases();
            }
        }

        pub fn shutdown(&self) {
            let _lock = manager_lock().lock().unwrap_or_else(|e| e.into_inner());
            WEBVIEW_CAPTURE_ACTIVE.store(false, Ordering::Release);
            for (idx, slot) in RDP_HOST_HWNDS.iter().enumerate() {
                slot.store(0, Ordering::Release);
                RDP_HOST_IH_TIDS[idx].store(0, Ordering::Release);
            }
            RDP_ACTIVE_COUNT.store(0, Ordering::Release);
            reset_key_states_and_emit_releases();
            WEBVIEW_TARGET_HWND.store(0, Ordering::Release);
            if let Ok(mut g) = active_target_lock().lock() {
                *g = None;
            }
            let _ = dispatch_main_thread_hook_op(MainHookOp::Uninstall);
            let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_QUIT, 0, 0);
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn test_win32_lparam_and_rdp_host_registry() {
            let lp_win_down = make_win32_key_lparam(0x5B, false, true, false) as u32;
            assert_eq!(lp_win_down, 0x015B_0001);
            let lp_win_up = make_win32_key_lparam(0x5B, true, true, false) as u32;
            assert_eq!(lp_win_up, 0xC15B_0001);
            let lp_r_down = make_win32_key_lparam(0x13, false, false, false) as u32;
            assert_eq!(lp_r_down, 0x0013_0001);

            register_rdp_host_window(None, 0x1234_5678, true);
            assert_eq!(RDP_ACTIVE_COUNT.load(Ordering::Acquire), 1);
            assert_eq!(match_rdp_host(0x1234_5678), Some(0x1234_5678));

            register_rdp_host_window(None, 0x1234_5678, false);
            assert_eq!(RDP_ACTIVE_COUNT.load(Ordering::Acquire), 0);
            assert_eq!(match_rdp_host(0x1234_5678), None);

            // Verify upward Z-order and desktop-shell guards cleanly reject invalid/null HWNDs
            assert!(!unsafe { is_rdp_host_topmost_normal_window(ptr::null_mut()) });
            assert!(!unsafe { is_rdp_host_topmost_normal_window(0x1234_5678 as Hwnd) });
            assert!(!unsafe { is_desktop_shell_window(ptr::null_mut()) });
            assert!(!unsafe { is_shell_overlay_window(ptr::null_mut()) });

            // Verify legacy IHWindowClass swallow predicate for Win+R fast release (Win UP before R UP)
            reset_rdp_raw_win_state();
            let lp_r_down = make_win32_key_lparam(0x13, false, false, false);
            let lp_r_up = make_win32_key_lparam(0x13, true, false, false);
            assert!(!should_swallow_rdp_legacy_key_msg(WM_KEYDOWN, 0x52, lp_r_down));
            RAW_WIN_HELD.store(true, Ordering::Release);
            RAW_SUPPRESSED_KEYS[0x52].store(true, Ordering::Release);
            RAW_SWALLOW_SCAN_UNTIL_MS[0x13].store(monotonic_ms().saturating_add(200), Ordering::Release);
            assert!(should_swallow_rdp_legacy_key_msg(WM_KEYDOWN, 0x52, lp_r_down));
            assert!(should_swallow_rdp_legacy_key_msg(0x0102, 0x72, lp_r_down)); // WM_CHAR 'r'
            // Release Win before R: R repeat WM_KEYDOWN and R WM_KEYUP must still be swallowed
            RAW_WIN_HELD.store(false, Ordering::Release);
            assert!(should_swallow_rdp_legacy_key_msg(WM_KEYDOWN, 0x52, lp_r_down));
            assert!(should_swallow_rdp_legacy_key_msg(WM_KEYUP, 0x52, lp_r_up));
            // Release R: trailing WM_CHAR / WM_KEYUP still swallowed by grace window, but a fresh R WM_KEYDOWN passes
            RAW_SUPPRESSED_KEYS[0x52].store(false, Ordering::Release);
            assert!(should_swallow_rdp_legacy_key_msg(WM_KEYUP, 0x52, lp_r_up));
            assert!(should_swallow_rdp_legacy_key_msg(0x0102, 0x72, lp_r_down));
            assert!(!should_swallow_rdp_legacy_key_msg(WM_KEYDOWN, 0x52, lp_r_down));
            reset_rdp_raw_win_state();
        }
    }
}

/// Registers or unregisters an active visible Windows Embedded RDP host HWND with the
/// low-level `Win` / `Win+<key>` passthrough hook. Safe no-op on macOS and Linux.
pub fn register_rdp_host_window(app: Option<tauri::AppHandle>, host_hwnd: usize, visible: bool) {
    #[cfg(target_os = "windows")]
    win_hook::register_rdp_host_window(app, host_hwnd, visible);
    #[cfg(not(target_os = "windows"))]
    let _ = (app, host_hwnd, visible);
}

/// Refreshes the cached `IHWindowClass` input thread ID once an embedded RDP session connects
/// and re-arms `WH_KEYBOARD_LL` at the head of the hook chain. Safe no-op on macOS and Linux.
pub fn refresh_rdp_host_window(host_hwnd: usize) {
    #[cfg(target_os = "windows")]
    win_hook::refresh_rdp_host_window(host_hwnd);
    #[cfg(not(target_os = "windows"))]
    let _ = host_hwnd;
}

/// Tracks active user interaction with an embedded RDP host window.
pub fn mark_rdp_host_interacted(host_hwnd: usize, active: bool) {
    #[cfg(target_os = "windows")]
    win_hook::mark_rdp_host_interacted(host_hwnd, active);
    #[cfg(not(target_os = "windows"))]
    let _ = (host_hwnd, active);
}

/// Clears active RDP host ownership when user clicks outside the RDP surface inside Atermio.
pub fn clear_rdp_host_interacted() {
    #[cfg(target_os = "windows")]
    win_hook::clear_rdp_host_interacted();
}

/// Releases any held Win / Alt+Tab keys associated with an embedded RDP host losing activation.
pub fn release_rdp_host_held_keys(host_hwnd: usize) {
    #[cfg(target_os = "windows")]
    win_hook::release_rdp_host_held_keys(host_hwnd);
    #[cfg(not(target_os = "windows"))]
    let _ = host_hwnd;
}

/// Handles a fallback `WM_INPUT` (`RAWKEYBOARD`) Win / `Win+<key>` event from the owner window
/// when `RIDEV_NOHOTKEYS` is active for an embedded RDP viewport. Safe no-op on macOS and Linux.
pub fn handle_rdp_raw_win_key(
    host_hwnd: usize,
    vk: u32,
    scan_code: u32,
    extended: bool,
    down: bool,
) {
    #[cfg(target_os = "windows")]
    win_hook::handle_rdp_raw_win_key(host_hwnd, vk, scan_code, extended, down);
    #[cfg(not(target_os = "windows"))]
    let _ = (host_hwnd, vk, scan_code, extended, down);
}

/// Resets any pending `WM_INPUT` Win-key state when the owner window deactivates or leaves RDP.
pub fn reset_rdp_raw_win_state() {
    #[cfg(target_os = "windows")]
    win_hook::reset_rdp_raw_win_state();
}

/// Returns true if a legacy Win32 keyboard message queued to `mstscax.dll`'s `IHWindowClass`
/// belongs to an active or just-completed `WM_INPUT` `Win` / `Win+<key>` chord and must be
/// swallowed before `IHWindowClass` forwards a duplicate character to the remote session.
pub fn should_swallow_rdp_legacy_key_msg(msg: u32, wparam: usize, lparam: isize) -> bool {
    #[cfg(target_os = "windows")]
    {
        win_hook::should_swallow_rdp_legacy_key_msg(msg, wparam, lparam)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (msg, wparam, lparam);
        false
    }
}

pub fn set_rdp_alt_focus_parked(host_hwnd: usize) {
    #[cfg(target_os = "windows")]
    win_hook::set_rdp_alt_focus_parked(host_hwnd);
    #[cfg(not(target_os = "windows"))]
    let _ = host_hwnd;
}

pub fn clear_rdp_alt_focus_parked() -> usize {
    #[cfg(target_os = "windows")]
    {
        win_hook::clear_rdp_alt_focus_parked()
    }
    #[cfg(not(target_os = "windows"))]
    {
        0
    }
}

pub fn get_rdp_alt_focus_parked() -> usize {
    #[cfg(target_os = "windows")]
    {
        win_hook::get_rdp_alt_focus_parked()
    }
    #[cfg(not(target_os = "windows"))]
    {
        0
    }
}

pub fn release_parked_alt_on_raw_keyup(host_hwnd: usize, vk: u32, extended: bool) {
    #[cfg(target_os = "windows")]
    win_hook::release_parked_alt_on_raw_keyup(host_hwnd, vk, extended);
    #[cfg(not(target_os = "windows"))]
    let _ = (host_hwnd, vk, extended);
}

#[derive(Clone, Default)]
pub struct RemoteKeyHookManager {
    #[cfg(target_os = "windows")]
    inner: win_hook::InnerManager,
}

impl RemoteKeyHookManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn release_held_keys(&self) {
        #[cfg(target_os = "windows")]
        self.inner.release_held_keys();
    }

    pub fn shutdown(&self) {
        #[cfg(target_os = "windows")]
        self.inner.shutdown();
    }
}

#[tauri::command]
pub fn set_remote_keyboard_capture(
    window: WebviewWindow,
    state: State<'_, RemoteKeyHookManager>,
    session_id: String,
    protocol: String,
    active: bool,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd = window.hwnd().map(|h| h.0 as usize).unwrap_or(0);
        state.inner.set_capture(
            window.app_handle().clone(),
            hwnd,
            session_id,
            protocol,
            active,
        );
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state, session_id, protocol, active);
        Ok(())
    }
}
