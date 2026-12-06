//! Windows ConPTY console helper process FFI and cross-platform process-tree BFS collector.

/// Pure BFS descendant collector (deepest-first) used by Windows forced child-tree stop.
/// Strictly excludes `root_pid` (the tab's PowerShell process), `self_pid` (AITerminal itself),
/// and console host processes (`conhost.exe`, `openconsole.exe`).
#[cfg(any(windows, test))]
pub(super) fn collect_descendant_pids(
    root_pid: u32,
    self_pid: u32,
    entries: &[(u32, u32, String)],
) -> Vec<u32> {
    use std::collections::{HashSet, VecDeque};
    let mut visited: HashSet<u32> = HashSet::new();
    visited.insert(root_pid);
    visited.insert(self_pid);

    let mut queue: VecDeque<u32> = VecDeque::new();
    queue.push_back(root_pid);
    let mut bfs_order: Vec<u32> = Vec::new();

    while let Some(parent) = queue.pop_front() {
        for (pid, ppid, exe) in entries {
            if *ppid != parent || *pid == 0 || !visited.insert(*pid) {
                continue;
            }
            let lower = exe.to_ascii_lowercase();
            if lower == "conhost.exe" || lower == "openconsole.exe" {
                continue;
            }
            bfs_order.push(*pid);
            queue.push_back(*pid);
        }
    }

    // Reverse BFS so grandchildren are terminated before their parent
    bfs_order.reverse();
    bfs_order
}

#[cfg(windows)]
mod imp {
    use super::collect_descendant_pids;
    use std::ffi::c_void;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const OPEN_EXISTING: u32 = 3;
    const ENABLE_PROCESSED_INPUT: u32 = 0x0001;
    const ENABLE_LINE_INPUT: u32 = 0x0002;
    const ENABLE_ECHO_INPUT: u32 = 0x0004;
    const ENABLE_VIRTUAL_TERMINAL_INPUT: u32 = 0x0200;
    const CTRL_C_EVENT: u32 = 0;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    #[repr(C)]
    pub(crate) struct ProcessEntry32W {
        pub dw_size: u32,
        pub cnt_usage: u32,
        pub th32_process_id: u32,
        pub th32_default_heap_id: usize,
        pub th32_module_id: u32,
        pub cnt_threads: u32,
        pub th32_parent_process_id: u32,
        pub pc_pri_class_base: i32,
        pub dw_flags: u32,
        pub sz_exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn FreeConsole() -> i32;
        fn AttachConsole(dw_process_id: u32) -> i32;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: *mut c_void,
        ) -> *mut c_void;
        fn GetConsoleMode(h_console_handle: *mut c_void, lp_mode: *mut u32) -> i32;
        fn SetConsoleMode(h_console_handle: *mut c_void, dw_mode: u32) -> i32;
        fn FlushConsoleInputBuffer(h_console_input: *mut c_void) -> i32;
        fn WriteConsoleW(
            h_console_output: *mut c_void,
            lp_buffer: *const u16,
            n_number_of_chars_to_write: u32,
            lp_number_of_chars_written: *mut u32,
            lp_reserved: *mut c_void,
        ) -> i32;
        fn SetConsoleCtrlHandler(
            handler_routine: Option<unsafe extern "system" fn(u32) -> i32>,
            add: i32,
        ) -> i32;
        fn GenerateConsoleCtrlEvent(dw_ctrl_event: u32, dw_process_group_id: u32) -> i32;
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> *mut c_void;
        fn Process32FirstW(h_snapshot: *mut c_void, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: *mut c_void, lppe: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn TerminateProcess(h_process: *mut c_void, u_exit_code: u32) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    /// Opens the attached console's real `CONIN$` or `CONOUT$` handle directly.
    /// Must NOT use `GetStdHandle` because the detached helper spawns with redirected `Stdio::null()`.
    unsafe fn open_console_device(name: &str) -> Option<*mut c_void> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let h = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        if !h.is_null() && h != INVALID_HANDLE_VALUE {
            Some(h)
        } else {
            None
        }
    }

    pub fn helper_ctrl_c(target_pid: u32) -> i32 {
        unsafe {
            let _ = FreeConsole();
            if AttachConsole(target_pid) == 0 {
                return 1;
            }
            let mut mode: u32 = 0;
            let got_mode = if let Some(h_in) = open_console_device("CONIN$") {
                let ok = GetConsoleMode(h_in, &mut mode) != 0;
                let _ = CloseHandle(h_in);
                ok
            } else {
                false
            };
            if got_mode && (mode & ENABLE_PROCESSED_INPUT) != 0 {
                let has_vt_in = (mode & ENABLE_VIRTUAL_TERMINAL_INPUT) != 0;
                let _ = FreeConsole();
                return if has_vt_in { 12 } else { 10 };
            }
            let _ = SetConsoleCtrlHandler(None, 1);
            let ok = GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
            std::thread::sleep(Duration::from_millis(45));
            let _ = FreeConsole();
            if ok != 0 { 11 } else { 2 }
        }
    }

    pub fn helper_reset_console(target_pid: u32, flush_input: bool) -> i32 {
        unsafe {
            let _ = FreeConsole();
            if AttachConsole(target_pid) == 0 {
                return 1;
            }
            // Disable ConPTY Win32 Input Mode (`CSI ?9001l`) on CONOUT$ so ConPTY stops encoding
            // regular input bytes into `^[[Vk;Sc;Uc;Kd;Cs;Rc_` escape sequences.
            if let Some(h_out) = open_console_device("CONOUT$") {
                let seq: Vec<u16> = "\x1b[?9001l".encode_utf16().collect();
                let mut written: u32 = 0;
                let _ = WriteConsoleW(
                    h_out,
                    seq.as_ptr(),
                    seq.len() as u32,
                    &mut written,
                    std::ptr::null_mut(),
                );
                let _ = CloseHandle(h_out);
            }
            if let Some(h_in) = open_console_device("CONIN$") {
                let mut mode: u32 = 0;
                if GetConsoleMode(h_in, &mut mode) != 0 {
                    let restored = (mode
                        | ENABLE_PROCESSED_INPUT
                        | ENABLE_LINE_INPUT
                        | ENABLE_ECHO_INPUT)
                        & !ENABLE_VIRTUAL_TERMINAL_INPUT;
                    if restored != mode {
                        let _ = SetConsoleMode(h_in, restored);
                    }
                }
                if flush_input {
                    let _ = FlushConsoleInputBuffer(h_in);
                }
                let _ = CloseHandle(h_in);
            }
            let _ = FreeConsole();
            0
        }
    }

    fn run_self_helper(args: &[&str], timeout: Duration) -> Option<i32> {
        let exe = std::env::current_exe().ok()?;
        let mut child = Command::new(exe)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW)
            .spawn()
            .ok()?;
        let deadline = Instant::now() + timeout;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return status.code(),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => return None,
            }
        }
    }

    pub fn invoke_ctrl_c(target_pid: u32) -> Option<i32> {
        let pid_str = target_pid.to_string();
        run_self_helper(&["--internal-win-ctrl-c", &pid_str], Duration::from_millis(1500))
    }

    pub fn invoke_reset_console(target_pid: u32, flush_input: bool) {
        let pid_str = target_pid.to_string();
        if flush_input {
            let _ = run_self_helper(
                &["--internal-win-reset-console", &pid_str, "flush"],
                Duration::from_millis(1500),
            );
        } else {
            let _ = run_self_helper(
                &["--internal-win-reset-console", &pid_str],
                Duration::from_millis(1500),
            );
        }
    }

    pub fn terminate_child_tree(root_pid: u32) -> usize {
        let mut entries: Vec<(u32, u32, String)> = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap.is_null() || snap == INVALID_HANDLE_VALUE {
                return 0;
            }
            let mut pe: ProcessEntry32W = std::mem::zeroed();
            pe.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
            if Process32FirstW(snap, &mut pe) != 0 {
                loop {
                    let nul = pe
                        .sz_exe_file
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(pe.sz_exe_file.len());
                    let exe = String::from_utf16_lossy(&pe.sz_exe_file[..nul]);
                    entries.push((pe.th32_process_id, pe.th32_parent_process_id, exe));
                    if Process32NextW(snap, &mut pe) == 0 {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
        }

        let targets = collect_descendant_pids(root_pid, std::process::id(), &entries);
        let mut terminated = 0usize;
        for pid in targets {
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
                if !h.is_null() {
                    if TerminateProcess(h, 130) != 0 {
                        terminated += 1;
                    }
                    let _ = CloseHandle(h);
                }
            }
        }
        terminated
    }
}

#[cfg(all(windows, test))]
pub(crate) use imp::ProcessEntry32W;
#[cfg(windows)]
pub(super) use imp::{
    helper_ctrl_c, helper_reset_console, invoke_ctrl_c, invoke_reset_console, terminate_child_tree,
};
