pub mod ai;
pub mod bastion;
pub mod cloud_sync;
pub mod completion;
pub mod device;
pub mod file_manager;
pub mod git_info;
pub mod graphical;
pub mod hub;
pub mod kb;
pub mod mcp;
pub mod native_clipboard;
pub mod native_dialog;
pub mod privacy;
pub mod proxy_bridge;
pub mod pty;
pub mod pty_shell;
pub mod rdp_embed;
pub mod recorder;
pub mod remote;
pub mod remote_key_hook;
pub mod repl_dialect;
pub mod scheduler;
pub mod session_import;
pub mod session_logs;
pub mod sftp_client;
pub mod ssh_config;
pub mod storage_prefs;
pub mod system_appearance;
pub mod toolbox;
pub mod totp;
pub mod updater;
pub mod vault;
pub mod x11;

pub use session_logs::strip_ansi_and_control_chars;

use ai::{
    AiAttachmentPayload, AiChatMessage, AiChatResponse, AiEngine, AiSuggestion, ExecutionReview,
    RiskLevel,
};
use device::{DeviceSessionManager, RawSerialManager, SerialOpenConfig};
use graphical::GraphicalSessionManager;
use pty::{PtyManager, SpawnPtyOptions};
use pty_shell::{UnifiedPtyManager, UnifiedSessionInfo};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use x11::X11ServerManager;

#[tauri::command]
fn spawn_pty(
    app: AppHandle,
    state: State<'_, PtyManager>,
    opts: SpawnPtyOptions,
) -> Result<(), String> {
    state.spawn(app, opts)
}

pub(crate) fn write_debug_log(msg: String) {
    #[cfg(debug_assertions)]
    {
        use std::io::Write;
        let path = std::env::temp_dir().join("atermio_debug.log");
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "{} {}", chrono::Local::now().format("%H:%M:%S%.3f"), msg);
        }
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = msg;
    }
}

/// Resolves the persistent crash log path under the OS app data directory (`com.atermio.app/logs/crash.log`).
/// Falls back to the system temp directory if no user data directory can be resolved.
fn resolve_crash_log_path() -> std::path::PathBuf {
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .map(|p| p.join("com.atermio.app"));
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .map(|p| p.join("Library").join("Application Support").join("com.atermio.app"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(std::path::PathBuf::from)
                .map(|p| p.join(".local").join("share"))
        })
        .map(|p| p.join("com.atermio.app"));

    if let Some(dir) = base {
        let log_dir = dir.join("logs");
        if std::fs::create_dir_all(&log_dir).is_ok() {
            return log_dir.join("crash.log");
        }
    }
    std::env::temp_dir().join("atermio_crash.log")
}

/// Installs a global panic hook that appends structured crash diagnostics (timestamp, version,
/// OS/arch, thread, location, message, and forced backtrace) to `crash.log` in both debug and
/// release builds while chaining the previous panic hook.
pub fn install_panic_hook() {
    static HOOK_ONCE: std::sync::Once = std::sync::Once::new();
    HOOK_ONCE.call_once(|| {
        let prev_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            use std::io::Write;
            let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f %z");
            let current_thread = std::thread::current();
            let thread_name = current_thread.name().unwrap_or("<unnamed>");
            let location = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "<unknown>".to_string());
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "<non-string panic payload>".to_string()
            };
            let bt = std::backtrace::Backtrace::force_capture();
            let entry = format!(
                "========================================\n\
                 [PANIC] {timestamp}\n\
                 Version: {}\n\
                 Platform: {} ({})\n\
                 Thread: {} ({:?})\n\
                 Location: {location}\n\
                 Message: {payload}\n\
                 Backtrace:\n{bt}\n",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH,
                thread_name,
                current_thread.id(),
            );

            let path = resolve_crash_log_path();
            const MAX_CRASH_LOG_BYTES: u64 = 2 * 1024 * 1024;
            if let Ok(meta) = std::fs::metadata(&path) {
                if meta.len() > MAX_CRASH_LOG_BYTES {
                    let backup = path.with_extension("log.1");
                    let _ = std::fs::rename(&path, &backup);
                }
            }
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
            {
                let _ = file.write_all(entry.as_bytes());
                let _ = file.flush();
            }

            prev_hook(info);
        }));
    });
}

#[cfg(windows)]
mod win_seh_logger {
    use core::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};

    const EXCEPTION_CONTINUE_SEARCH: i32 = 0;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const OPEN_ALWAYS: u32 = 4;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
    const FILE_END: u32 = 2;
    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;

    #[repr(C)]
    struct ExceptionRecord {
        exception_code: u32,
        exception_flags: u32,
        exception_record: *mut ExceptionRecord,
        exception_address: *mut c_void,
        number_parameters: u32,
        exception_information: [usize; 15],
    }

    #[repr(C)]
    struct ExceptionPointers {
        exception_record: *mut ExceptionRecord,
        context_record: *mut c_void,
    }

    type UnhandledExceptionFilter =
        unsafe extern "system" fn(exception_info: *mut ExceptionPointers) -> i32;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetUnhandledExceptionFilter(
            lp_top_level_exception_filter: Option<UnhandledExceptionFilter>,
        ) -> Option<UnhandledExceptionFilter>;
        fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: *mut c_void,
        ) -> *mut c_void;
        fn SetFilePointerEx(
            h_file: *mut c_void,
            li_distance_to_move: i64,
            lp_new_file_pointer: *mut i64,
            dw_move_method: u32,
        ) -> i32;
        fn WriteFile(
            h_file: *mut c_void,
            lp_buffer: *const u8,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut c_void,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    static IN_FILTER: AtomicBool = AtomicBool::new(false);
    // Pre-encoded UTF-16 null-terminated crash log path populated once at startup (no heap alloc in handler).
    static mut LOG_PATH_UTF16: [u16; 520] = [0; 520];
    static mut LOG_PATH_LEN: usize = 0;

    fn write_hex_usize(buf: &mut [u8], pos: &mut usize, val: usize) {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let prefix = b"0x";
        for &b in prefix {
            if *pos < buf.len() {
                buf[*pos] = b;
                *pos += 1;
            }
        }
        let width = core::mem::size_of::<usize>() * 2;
        for i in (0..width).rev() {
            let nibble = (val >> (i * 4)) & 0xF;
            if *pos < buf.len() {
                buf[*pos] = HEX[nibble];
                *pos += 1;
            }
        }
    }

    fn write_hex_u32(buf: &mut [u8], pos: &mut usize, val: u32) {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        for &b in b"0x" {
            if *pos < buf.len() {
                buf[*pos] = b;
                *pos += 1;
            }
        }
        for i in (0..8).rev() {
            let nibble = ((val >> (i * 4)) & 0xF) as usize;
            if *pos < buf.len() {
                buf[*pos] = HEX[nibble];
                *pos += 1;
            }
        }
    }

    fn write_bytes(buf: &mut [u8], pos: &mut usize, src: &[u8]) {
        for &b in src {
            if *pos < buf.len() {
                buf[*pos] = b;
                *pos += 1;
            }
        }
    }

    unsafe extern "system" fn seh_exception_filter(info: *mut ExceptionPointers) -> i32 {
        if IN_FILTER.swap(true, Ordering::SeqCst) {
            return EXCEPTION_CONTINUE_SEARCH;
        }
        if info.is_null() {
            return EXCEPTION_CONTINUE_SEARCH;
        }
        let rec = unsafe { (*info).exception_record };
        if rec.is_null() {
            return EXCEPTION_CONTINUE_SEARCH;
        }
        let rec_ref = unsafe { &*rec };
        let base = unsafe { GetModuleHandleW(core::ptr::null()) } as usize;
        let addr = rec_ref.exception_address as usize;
        let offset = addr.saturating_sub(base);

        // Stack-only formatting to avoid touching the heap during memory corruption crashes.
        let mut buf = [0u8; 768];
        let mut pos = 0usize;
        write_bytes(&mut buf, &mut pos, b"========================================\n[WIN32 SEH EXCEPTION]\nVersion: ");
        write_bytes(&mut buf, &mut pos, env!("CARGO_PKG_VERSION").as_bytes());
        write_bytes(&mut buf, &mut pos, b"\nArch: ");
        write_bytes(&mut buf, &mut pos, std::env::consts::ARCH.as_bytes());
        write_bytes(&mut buf, &mut pos, b"\nCode: ");
        write_hex_u32(&mut buf, &mut pos, rec_ref.exception_code);
        write_bytes(&mut buf, &mut pos, b"\nModuleBase: ");
        write_hex_usize(&mut buf, &mut pos, base);
        write_bytes(&mut buf, &mut pos, b"\nFaultAddress: ");
        write_hex_usize(&mut buf, &mut pos, addr);
        write_bytes(&mut buf, &mut pos, b"\nFaultOffset: ");
        write_hex_usize(&mut buf, &mut pos, offset);
        if rec_ref.exception_code == 0xC000_0005 && rec_ref.number_parameters >= 2 {
            let kind = match rec_ref.exception_information[0] {
                0 => b"READ" as &[u8],
                1 => b"WRITE",
                8 => b"DEP_EXEC",
                _ => b"UNKNOWN",
            };
            write_bytes(&mut buf, &mut pos, b"\nAccessType: ");
            write_bytes(&mut buf, &mut pos, kind);
            write_bytes(&mut buf, &mut pos, b"\nTargetAddress: ");
            write_hex_usize(&mut buf, &mut pos, rec_ref.exception_information[1]);
        }
        write_bytes(&mut buf, &mut pos, b"\n\n");

        let path_len = unsafe { core::ptr::read(core::ptr::addr_of!(LOG_PATH_LEN)) };
        if path_len > 0 {
            let path_ptr = core::ptr::addr_of!(LOG_PATH_UTF16) as *const u16;
            let handle = unsafe {
                CreateFileW(
                    path_ptr,
                    GENERIC_WRITE,
                    FILE_SHARE_READ,
                    core::ptr::null(),
                    OPEN_ALWAYS,
                    FILE_ATTRIBUTE_NORMAL,
                    core::ptr::null_mut(),
                )
            };
            if handle != INVALID_HANDLE_VALUE && !handle.is_null() {
                let mut new_pos: i64 = 0;
                unsafe {
                    let _ = SetFilePointerEx(handle, 0, &mut new_pos, FILE_END);
                    let mut written: u32 = 0;
                    let _ = WriteFile(
                        handle,
                        buf.as_ptr(),
                        pos as u32,
                        &mut written,
                        core::ptr::null_mut(),
                    );
                    let _ = CloseHandle(handle);
                }
            }
        }
        EXCEPTION_CONTINUE_SEARCH
    }

    pub fn install(path: &std::path::Path) {
        use std::os::windows::ffi::OsStrExt;
        let encoded: Vec<u16> = path.as_os_str().encode_wide().chain(core::iter::once(0)).collect();
        if encoded.len() <= 520 {
            unsafe {
                let dst = core::ptr::addr_of_mut!(LOG_PATH_UTF16) as *mut u16;
                core::ptr::copy_nonoverlapping(encoded.as_ptr(), dst, encoded.len());
                LOG_PATH_LEN = encoded.len();
                let _ = SetUnhandledExceptionFilter(Some(seh_exception_filter));
            }
        }
    }
}

#[tauri::command]
fn log_debug(msg: String) {
    write_debug_log(msg);
}

#[tauri::command]
fn write_pty(
    pty_state: State<'_, PtyManager>,
    device_state: State<'_, DeviceSessionManager>,
    serial_state: State<'_, RawSerialManager>,
    id: String,
    data: String,
) -> Result<(), String> {
    if serial_state.has_session(&id) {
        return serial_state.write(&id, data.as_bytes());
    }
    if device_state.has_session(&id) {
        return device_state.send_raw(&id, data.as_bytes());
    }
    pty_state.write(&id, &data)
}

#[tauri::command]
fn write_pty_raw(
    pty_state: State<'_, PtyManager>,
    device_state: State<'_, DeviceSessionManager>,
    serial_state: State<'_, RawSerialManager>,
    id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    if serial_state.has_session(&id) {
        return serial_state.write(&id, &data);
    }
    if device_state.has_session(&id) {
        return device_state.send_raw(&id, &data);
    }
    pty_state.write_raw(&id, &data)
}

#[tauri::command]
fn send_serial_break(
    serial_state: State<'_, RawSerialManager>,
    id: String,
    duration_ms: Option<u64>,
) -> Result<(), String> {
    serial_state.send_break(&id, duration_ms.unwrap_or(250))
}

#[tauri::command]
fn set_serial_dtr_rts(
    serial_state: State<'_, RawSerialManager>,
    id: String,
    dtr: Option<bool>,
    rts: Option<bool>,
) -> Result<(), String> {
    serial_state.set_control_lines(&id, dtr, rts)
}

#[tauri::command]
fn set_pty_raw_mode(
    pty_state: State<'_, PtyManager>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    pty_state.set_raw_mode(&id, enabled)
}

#[tauri::command]
fn save_zmodem_file(
    filename: String,
    data: Vec<u8>,
    target_dir: Option<String>,
    full_path: Option<String>,
) -> Result<String, String> {
    if let Some(explicit) = full_path.filter(|s| !s.trim().is_empty()) {
        let dest_path = std::path::PathBuf::from(explicit);
        if let Some(parent) = dest_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create download directory: {}", e))?;
            }
        }
        std::fs::write(&dest_path, &data)
            .map_err(|e| format!("Failed to write downloaded file: {}", e))?;
        return Ok(dest_path.to_string_lossy().to_string());
    }

    let dest_dir = if let Some(d) = target_dir.filter(|s| !s.trim().is_empty()) {
        std::path::PathBuf::from(d)
    } else {
        #[cfg(target_os = "windows")]
        let base = std::env::var("USERPROFILE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        #[cfg(not(target_os = "windows"))]
        let base = std::env::var("HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        let downloads = base.join("Downloads");
        if downloads.exists() {
            downloads
        } else {
            base.join("Documents").join("Atermio").join("downloads")
        }
    };

    std::fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("Failed to create download directory: {}", e))?;

    // Sanitize ZMODEM filename to prevent directory traversal outside destination folder
    let safe_basename = std::path::Path::new(&filename)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty() && s != "." && s != "..")
        .unwrap_or_else(|| format!("zmodem_download_{}.bin", uuid::Uuid::new_v4()));

    let file_path = dest_dir.join(&safe_basename);
    std::fs::write(&file_path, &data)
        .map_err(|e| format!("Failed to write downloaded file: {}", e))?;

    Ok(file_path.to_string_lossy().to_string())
}

/// Safely wraps a string into POSIX shell single-quoted literal
pub fn sh_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Resolves full path to system OpenSSH client binary
pub fn resolve_ssh_binary() -> String {
    #[cfg(target_os = "windows")]
    {
        let system_ssh = r"C:\Windows\System32\OpenSSH\ssh.exe";
        if std::path::Path::new(system_ssh).exists() {
            return system_ssh.to_string();
        }
    }
    "ssh".to_string()
}

/// Builds command line and environment variables for interactive SSH PTY
pub fn build_ssh_pty_args_and_envs(
    sess: &remote::RemoteSessionConfig,
    remote_cmd: &str,
) -> Result<(String, Vec<String>, Vec<(String, String)>, Option<std::path::PathBuf>), String> {
    let endpoint = proxy_bridge::resolve_ssh_proxy_endpoint(sess)?;
    let host = endpoint.connect_host;
    let port = endpoint.connect_port;
    let target = match sess.user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => format!("{}@{}", u, host),
        None => host.clone(),
    };

    let mut envs: Vec<(String, String)> = vec![
        ("TERM".to_string(), "xterm-256color".to_string()),
        ("COLORTERM".to_string(), "truecolor".to_string()),
        ("CLICOLOR".to_string(), "1".to_string()),
    ];

    let has_jump_host = endpoint.effective_jump_host.is_some();
    let has_proxy_command = !endpoint.uses_proxy_bridge
        && sess
            .proxy_command
            .as_deref()
            .map(str::trim)
            .is_some_and(|pc| !pc.is_empty() && !pc.eq_ignore_ascii_case("none"));

    let mut args: Vec<String> = vec![
        "-tt".into(),
        "-p".into(),
        port.to_string(),
    ];
    args.extend(remote::build_common_ssh_transport_args(
        &remote::SshTransportOptions {
            connect_timeout_secs: if has_jump_host || has_proxy_command { 30 } else { 10 },
            server_alive_interval_secs: 15,
            server_alive_count_max: None,
            num_password_prompts: 3,
            log_level_error: true,
            batch_mode_no: false,
            low_delay_qos: true,
            disable_compression: true,
            canonicalize_hostname_no: true,
            check_host_ip_no: true,
            tcp_keepalive: true,
            algorithms: sess.ssh_algorithms.as_deref(),
        },
    ));
    if sess.key_path.is_some() || has_jump_host {
        args.push("-o".into());
        args.push("PreferredAuthentications=publickey,keyboard-interactive,password".into());
    } else if sess.password.is_some() {
        args.push("-o".into());
        args.push("PreferredAuthentications=keyboard-interactive,password".into());
    }
    for extra in &endpoint.extra_ssh_args {
        args.push(extra.clone());
    }
    args.extend(remote::build_proxy_jump_or_command_args(
        sess,
        endpoint.effective_jump_host.as_deref(),
        endpoint.uses_proxy_bridge,
    ));
    args.extend(remote::build_ssh_control_master_args(
        sess,
        &host,
        port,
        endpoint.effective_jump_host.as_deref(),
        endpoint.uses_proxy_bridge,
    ));
    if let Some(k) = sess.key_path.as_deref().filter(|k| !k.is_empty()) {
        args.push("-i".into());
        args.push(vault::expand_portable_key_path(k));
    }

    let resolved_x11_display = if sess.x11_forwarding == Some(true) {
        args.push("-Y".into());
        args.push("-o".into());
        args.push("ForwardX11=yes".into());
        args.push("-o".into());
        args.push("ForwardX11Trusted=yes".into());
        args.push("-C".into());
        args.push("-o".into());
        args.push("Compression=yes".into());
        Some(
            sess.x11_display
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(x11::get_active_x11_display_env)
                .unwrap_or_else(|| "127.0.0.1:0.0".to_string()),
        )
    } else {
        None
    };

    let mut cleanup: Option<std::path::PathBuf> = None;
    let otp_code = sess
        .one_time_otp
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let jump_pass = sess
        .jump_host_password
        .as_deref()
        .filter(|p| !p.is_empty());
    let jump_otp = sess
        .jump_host_one_time_otp
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let jump_uses_key = sess
        .jump_host_auth_type
        .as_deref()
        .map(|m| m.eq_ignore_ascii_case("key"))
        .unwrap_or(false)
        || sess
            .jump_host_key_path
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());

    // When a jump host is configured WITHOUT a saved jump-host password or key auth,
    // defer to OpenSSH's native interactive PTY prompts so the operator is prompted right
    // inside the terminal for the jump host password (instead of SSH_ASKPASS_REQUIRE=prefer
    // suppressing the TTY prompt and failing or feeding the wrong password).
    let defer_jump_to_interactive_pty =
        has_jump_host && jump_pass.is_none() && !jump_uses_key;

    // When user bound a 2FA token with auto-fill OFF in NativeTerminal, let OpenSSH prompt
    // interactively on the PTY so NativeTerminal's built-in 2FA confirmation bar handles it.
    let defer_native_totp_to_pty =
        otp_code.is_none()
            && sess
                .totp_entry_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some()
            && sess.totp_auto_fill != Some(true);

    let target_pass = sess.password.as_deref().filter(|p| !p.is_empty());
    if !defer_native_totp_to_pty && !defer_jump_to_interactive_pty {
        if target_pass.is_some() || otp_code.is_some() || jump_pass.is_some() || jump_otp.is_some() {
            let jump_cfg = endpoint.effective_jump_host.as_deref().map(|jh| {
                remote::AskpassJumpConfig {
                    host: jh,
                    password: jump_pass,
                    otp: jump_otp,
                }
            });
            if let Some((script_path, auth_dir)) = remote::create_ssh_askpass_dir_with_jump(
                target_pass.unwrap_or(""),
                otp_code,
                jump_cfg,
                "pty",
            ) {
                envs.push(("SSH_ASKPASS".into(), script_path.to_string_lossy().to_string()));
                envs.push(("ATERMIO_ASKPASS_DIR".into(), auth_dir.to_string_lossy().to_string()));
                envs.push((
                    "SSH_ASKPASS_REQUIRE".into(),
                    if otp_code.is_some() || jump_otp.is_some() {
                        "force"
                    } else {
                        "prefer"
                    }
                    .into(),
                ));
                if resolved_x11_display.is_none() {
                    envs.push(("DISPLAY".into(), "1".into()));
                }
                cleanup = Some(auth_dir);
            }
        }
    }
    if let Some(disp) = resolved_x11_display {
        envs.push(("DISPLAY".into(), disp));
    }

    args.push(target);
    if !remote_cmd.trim().is_empty() {
        args.push(remote_cmd.to_string());
    }

    Ok((resolve_ssh_binary(), args, envs, cleanup))
}

/// Returns true when the command invokes a ZMODEM file transfer utility (`rz`, `sz`, `rc`, `zc`).
fn is_zmodem_command(trimmed_cmd: &str) -> bool {
    let first = trimmed_cmd
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(first.as_str(), "rz" | "sz" | "rc" | "zc")
}

/// Builds 8-bit clean binary SSH pipe arguments (`-T`, no remote PTY) for ZMODEM transfers
/// so Windows ConPTY never corrupts arbitrary `0x80..0xFF` ZMODEM binary frames.
fn build_ssh_raw_pipe_args_and_envs(
    sess: &remote::RemoteSessionConfig,
    remote_cmd: &str,
) -> Result<(String, Vec<String>, Vec<(String, String)>, Option<std::path::PathBuf>), String> {
    let endpoint = proxy_bridge::resolve_ssh_proxy_endpoint(sess)?;
    let host = endpoint.connect_host;
    let port = endpoint.connect_port;
    let target = match sess.user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => format!("{}@{}", u, host),
        None => host.clone(),
    };

    let mut envs: Vec<(String, String)> = vec![("TERM".to_string(), "xterm-256color".to_string())];

    let has_jump_host = endpoint.effective_jump_host.is_some();
    let has_proxy_command = !endpoint.uses_proxy_bridge
        && sess
            .proxy_command
            .as_deref()
            .map(str::trim)
            .is_some_and(|pc| !pc.is_empty() && !pc.eq_ignore_ascii_case("none"));

    let mut args: Vec<String> = vec![
        "-T".into(),
        "-e".into(),
        "none".into(),
        "-p".into(),
        port.to_string(),
    ];
    args.extend(remote::build_common_ssh_transport_args(
        &remote::SshTransportOptions {
            connect_timeout_secs: if has_jump_host || has_proxy_command { 30 } else { 10 },
            server_alive_interval_secs: 15,
            server_alive_count_max: None,
            num_password_prompts: 1,
            log_level_error: true,
            batch_mode_no: false,
            low_delay_qos: true,
            disable_compression: true,
            canonicalize_hostname_no: true,
            check_host_ip_no: true,
            tcp_keepalive: true,
            algorithms: sess.ssh_algorithms.as_deref(),
        },
    ));
    if sess.key_path.is_some() || has_jump_host {
        args.push("-o".into());
        args.push("PreferredAuthentications=publickey,keyboard-interactive,password".into());
    } else if sess.password.is_some() {
        args.push("-o".into());
        args.push("PreferredAuthentications=keyboard-interactive,password".into());
    }
    for extra in &endpoint.extra_ssh_args {
        args.push(extra.clone());
    }
    args.extend(remote::build_proxy_jump_or_command_args(
        sess,
        endpoint.effective_jump_host.as_deref(),
        endpoint.uses_proxy_bridge,
    ));
    args.extend(remote::build_ssh_control_master_args(
        sess,
        &host,
        port,
        endpoint.effective_jump_host.as_deref(),
        endpoint.uses_proxy_bridge,
    ));
    if let Some(k) = sess.key_path.as_deref().filter(|k| !k.is_empty()) {
        args.push("-i".into());
        args.push(vault::expand_portable_key_path(k));
    }

    let mut cleanup: Option<std::path::PathBuf> = None;
    let otp_code = sess
        .one_time_otp
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let jump_pass = sess
        .jump_host_password
        .as_deref()
        .filter(|p| !p.is_empty());
    let jump_otp = sess
        .jump_host_one_time_otp
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_pass = sess.password.as_deref().filter(|p| !p.is_empty());

    if target_pass.is_some() || otp_code.is_some() || jump_pass.is_some() || jump_otp.is_some() {
        let jump_cfg = endpoint.effective_jump_host.as_deref().map(|jh| {
            remote::AskpassJumpConfig {
                host: jh,
                password: jump_pass,
                otp: jump_otp,
            }
        });
        if let Some((script_path, auth_dir)) = remote::create_ssh_askpass_dir_with_jump(
            target_pass.unwrap_or(""),
            otp_code,
            jump_cfg,
            "zmodem",
        ) {
            envs.push(("SSH_ASKPASS".into(), script_path.to_string_lossy().to_string()));
            envs.push(("ATERMIO_ASKPASS_DIR".into(), auth_dir.to_string_lossy().to_string()));
            envs.push(("SSH_ASKPASS_REQUIRE".into(), "force".into()));
            envs.push(("DISPLAY".into(), "1".into()));
            cleanup = Some(auth_dir);
        }
    }

    args.push(target);
    args.push(remote_cmd.to_string());
    Ok((resolve_ssh_binary(), args, envs, cleanup))
}


/// Warms up interactive SSH PTY channel in background
#[tauri::command]
fn prewarm_interactive_session(
    app: AppHandle,
    state: State<'_, PtyManager>,
    x11_state: State<'_, X11ServerManager>,
    session: remote::RemoteSessionConfig,
) {
    if session.session_type == "ssh" {
        // Never prewarm ephemeral one-time JumpServer token sessions (`JMS-...`)
        if session
            .user
            .as_deref()
            .map(str::trim)
            .is_some_and(|u| u.to_ascii_uppercase().starts_with("JMS-"))
        {
            return;
        }
        if session.x11_forwarding == Some(true) {
            let _ = x11::ensure_x11_display_for_ssh(&app, x11_state.inner());
        }
        if let Ok((prog, args, envs, cleanup)) = build_ssh_pty_args_and_envs(
            &session,
            "export PS1='' PS2='' PROMPT_COMMAND='' LINES=24 COLUMNS=80 TERM=xterm-256color VIMINIT='set t_RV= timeoutlen=100 ttimeoutlen=10'; stty -echo 2>/dev/null; if [ -x /bin/bash ]; then exec /bin/bash --norc --noprofile -s; elif command -v bash >/dev/null 2>&1; then exec bash --norc --noprofile -s; else exec sh -s; fi",
        ) {
            state.prewarm_ssh_pty(app, session.id, prog, args, envs, cleanup, session.encoding);
        }
    }
}

/// Runs interactive fullscreen programs in real pseudo terminal (top, vim, watch, less, etc.)
/// - SSH session: attempts to acquire warmed PTY channel for instant startup
/// - Local session: runs in host pseudo-terminal (ConPTY / Unix PTY)
#[tauri::command]
fn spawn_interactive_command(
    app: AppHandle,
    state: State<'_, PtyManager>,
    device_state: State<'_, DeviceSessionManager>,
    serial_state: State<'_, RawSerialManager>,
    x11_state: State<'_, X11ServerManager>,
    id: String,
    session: Option<remote::RemoteSessionConfig>,
    command: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let envs: Vec<(String, String)> = vec![
        ("TERM".to_string(), "xterm-256color".to_string()),
        ("COLORTERM".to_string(), "truecolor".to_string()),
        ("CLICOLOR".to_string(), "1".to_string()),
        ("PYTHONIOENCODING".to_string(), "utf-8".to_string()),
        ("PYTHONLEGACYWINDOWSSTDIO".to_string(), "0".to_string()),
        ("LC_ALL".to_string(), "C.UTF-8".to_string()),
        ("LANG".to_string(), "zh_CN.UTF-8".to_string()),
    ];

    if let Some(sess) = session.as_ref().filter(|s| s.session_type == "serial") {
        let cfg = SerialOpenConfig {
            port_name: sess
                .serial_port
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "COM1".to_string()),
            baud_rate: sess.baud_rate.unwrap_or(9600),
            data_bits: sess.data_bits.unwrap_or(8),
            stop_bits: sess.stop_bits.unwrap_or(1),
            parity: sess.parity.clone().unwrap_or_else(|| "none".to_string()),
            flow_control: sess.flow_control.clone().unwrap_or_else(|| "none".to_string()),
            dtr: true,
            rts: true,
            encoding: sess.encoding.clone(),
        };
        // Release any active Smart/Device or prior RawSerial holder on this COM port
        // before acquiring exclusive OS serial access.
        device_state.close_session(&sess.id);
        device_state.close_sessions_for_port(&cfg.port_name);
        serial_state.close_by_port(&cfg.port_name);
        serial_state.spawn(app, id.clone(), cfg)?;
        if !command.trim().is_empty() {
            let payload = format!("{}\r\n", command.trim());
            let _ = serial_state.write(&id, payload.as_bytes());
        }
        return Ok(());
    }

    if let Some(sess) = session.as_ref().filter(|s| s.session_type == "telnet") {
        let host = sess.host.clone().unwrap_or_else(|| "127.0.0.1".to_string());
        let port = sess.port.unwrap_or(23);
        #[cfg(target_os = "windows")]
        let (program, args) = (
            "cmd.exe".to_string(),
            vec!["/c".to_string(), format!("telnet {} {}", host, port)],
        );
        #[cfg(not(target_os = "windows"))]
        let (program, args) = (
            "telnet".to_string(),
            vec![host, port.to_string()],
        );
        return state.spawn_program(
            app,
            id,
            cols,
            rows,
            program,
            args,
            envs,
            None,
            None,
            sess.encoding.clone(),
        );
    }

    if let Some(mut sess) = session.filter(|s| s.session_type == "ssh") {
        if sess.jump_host_one_time_otp.is_none() {
            sess.jump_host_one_time_otp = remote::resolve_jump_host_otp(Some(&app), &sess);
        }
        if sess.x11_forwarding == Some(true) {
            let _ = x11::ensure_x11_display_for_ssh(&app, x11_state.inner());
        }
        let session_key = sess.id.clone();

        let trimmed_cmd = command.trim();
        let is_nested_session = trimmed_cmd == "ssh"
            || trimmed_cmd.starts_with("ssh ")
            || trimmed_cmd == "telnet"
            || trimmed_cmd.starts_with("telnet ")
            || trimmed_cmd == "sftp"
            || trimmed_cmd.starts_with("sftp ")
            || trimmed_cmd == "ftp"
            || trimmed_cmd.starts_with("ftp ")
            || trimmed_cmd == "su"
            || trimmed_cmd.starts_with("su ")
            || trimmed_cmd == "sudo su"
            || trimmed_cmd.starts_with("sudo su ")
            || trimmed_cmd == "sudo -i"
            || trimmed_cmd.starts_with("sudo -i ")
            || trimmed_cmd == "sudo -s"
            || trimmed_cmd.starts_with("sudo -s ")
            || trimmed_cmd.starts_with("sudo ssh ");

        let is_zmodem = is_zmodem_command(trimmed_cmd);

        // Acquire warmed SSH PTY channel if available for instant startup
        // Isolation: do not reuse warmed channel for login shells, nested ssh/telnet/su sessions, or ZMODEM binary transfers
        if !trimmed_cmd.is_empty() && !is_nested_session && !is_zmodem && state.try_claim_standby_pty(
            app.clone(),
            &session_key,
            &id,
            &command,
            cwd.as_deref(),
            cols,
            rows,
        ) {
            // Immediately trigger next background warmup connection for subsequent commands
            let app_prewarm = app.clone();
            let state_prewarm = state.inner().clone();
            let sess_prewarm = sess.clone();
            std::thread::spawn(move || {
                if let Ok((prog, args, envs, cleanup)) = build_ssh_pty_args_and_envs(
                    &sess_prewarm,
                    "export PS1='' PS2='' PROMPT_COMMAND='' LINES=24 COLUMNS=80 TERM=xterm-256color VIMINIT='set t_RV= timeoutlen=100 ttimeoutlen=10'; stty -echo 2>/dev/null; if [ -x /bin/bash ]; then exec /bin/bash --norc --noprofile -s; elif command -v bash >/dev/null 2>&1; then exec bash --norc --noprofile -s; else exec sh -s; fi",
                ) {
                    state_prewarm.prewarm_ssh_pty(
                        app_prewarm,
                        sess_prewarm.id,
                        prog,
                        args,
                        envs,
                        cleanup,
                        sess_prewarm.encoding,
                    );
                }
            });
            return Ok(());
        }

        // Fallback branch: establish native dedicated PTY channel and exec
        let remote_cmd = if is_nested_session {
            // Inner ssh requires direct foreground process group ownership; avoid chained compound statements
            // Chained subshells cause kernel SIGTTIN/SIGTTOU without proper foreground control
            // Use exec env to replace child process so inner ssh directly handles terminal prompts
            let mut effective_cmd = trimmed_cmd.to_string();
            // Inject SSH performance optimization flags (disable GSSAPI/DNS delays, keepalive, skip hostkey prompts)
            if trimmed_cmd.starts_with("ssh ") || trimmed_cmd == "ssh" || trimmed_cmd.starts_with("sudo ssh ") {
                let mut fast_opts = String::new();
                if !trimmed_cmd.contains("ConnectTimeout") {
                    fast_opts.push_str(" -o ConnectTimeout=10");
                }
                fast_opts.push_str(&remote::get_nested_ssh_host_key_opts(trimmed_cmd));
                if !trimmed_cmd.contains("LogLevel") {
                    fast_opts.push_str(" -o LogLevel=ERROR");
                }
                if !trimmed_cmd.contains("GSSAPIAuthentication") {
                    fast_opts.push_str(" -o GSSAPIAuthentication=no");
                }
                if !trimmed_cmd.contains("ServerAliveInterval") {
                    fast_opts.push_str(" -o ServerAliveInterval=15");
                }
                if !trimmed_cmd.contains("TCPKeepAlive") {
                    fast_opts.push_str(" -o TCPKeepAlive=yes");
                }

                if trimmed_cmd == "ssh" {
                    effective_cmd = format!("ssh{}", fast_opts);
                } else if trimmed_cmd.starts_with("ssh ") {
                    effective_cmd = trimmed_cmd.replacen("ssh ", &format!("ssh{} ", fast_opts), 1);
                } else if trimmed_cmd.starts_with("sudo ssh ") {
                    effective_cmd = trimmed_cmd.replacen("sudo ssh ", &format!("sudo ssh{} ", fast_opts), 1);
                }
            }

            let cd_part = match cwd.as_deref().map(str::trim) {
                Some(d) if !d.is_empty() && d != "~" => format!("cd {} 2>/dev/null; ", sh_single_quote(d)),
                _ => String::new(),
            };
            let escaped_hist = command.trim().replace('\'', "'\\''");
            let hist_part = if !escaped_hist.is_empty() && !escaped_hist.contains('\n') {
                format!(
                    "history -s '{}' 2>/dev/null; printf '%s\\n' '{}' >> \"${{HISTFILE:-$HOME/.bash_history}}\" 2>/dev/null; ",
                    escaped_hist, escaped_hist
                )
            } else {
                String::new()
            };
            format!("{}{}exec env TERM=xterm-256color COLORTERM=truecolor {}", cd_part, hist_part, effective_cmd)
        } else {
            let cd_part = match cwd.as_deref().map(str::trim) {
                Some(d) if !d.is_empty() && d != "~" => format!("cd {} 2>/dev/null; ", sh_single_quote(d)),
                _ => String::new(),
            };
            let escaped_hist = command.trim().replace('\'', "'\\''");
            let hist_part = if !escaped_hist.is_empty() && !escaped_hist.contains('\n') {
                format!(
                    "history -s '{}' 2>/dev/null; printf '%s\\n' '{}' >> \"${{HISTFILE:-$HOME/.bash_history}}\" 2>/dev/null; ",
                    escaped_hist, escaped_hist
                )
            } else {
                String::new()
            };
            let env_part = format!(
                "export LINES={} COLUMNS={} TERM=xterm-256color VIMINIT='set t_RV= timeoutlen=100 ttimeoutlen=10'; ",
                rows.max(5),
                cols.max(20)
            );
            if command.trim().is_empty() {
                sess.remote_command
                    .as_deref()
                    .map(str::trim)
                    .filter(|rc| !rc.is_empty() && !rc.eq_ignore_ascii_case("none"))
                    .map(str::to_string)
                    .unwrap_or_default()
            } else {
                let run_part = format!("exec {}", command);
                format!("{}{}{}{}", cd_part, hist_part, env_part, run_part)
            }
        };
        let mut resolved_sess = sess.clone();
        if resolved_sess.key_path.as_deref().map(str::trim).unwrap_or("").is_empty() {
            if let Some(mk_id) = resolved_sess.managed_key_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                use tauri::Manager;
                if let Some(vm) = app.try_state::<vault::VaultManager>() {
                    if let Ok((key_path, key_pass)) = vm.materialize_managed_key_path(mk_id) {
                        resolved_sess.key_path = Some(key_path.to_string_lossy().to_string());
                        if resolved_sess.password.as_deref().map(str::trim).unwrap_or("").is_empty() {
                            if let Some(kp) = key_pass {
                                resolved_sess.password = Some(kp);
                            }
                        }
                    }
                }
            }
        }
        if resolved_sess
            .one_time_otp
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
            && resolved_sess.totp_auto_fill == Some(true)
        {
            if let Some(tid) = resolved_sess
                .totp_entry_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                use tauri::Manager;
                if let Some(vm) = app.try_state::<vault::VaultManager>() {
                    if let Ok(live) = totp::generate_code_for_entry(&vm, tid, 4) {
                        resolved_sess.one_time_otp = Some(live.code);
                    }
                }
            }
        }
        if is_zmodem {
            let has_jump_host = resolved_sess
                .jump_host
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty());
            let jump_pass = resolved_sess
                .jump_host_password
                .as_deref()
                .filter(|p| !p.is_empty());
            let jump_uses_key = resolved_sess
                .jump_host_auth_type
                .as_deref()
                .map(|m| m.eq_ignore_ascii_case("key"))
                .unwrap_or(false)
                || resolved_sess
                    .jump_host_key_path
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty());
            let defer_jump_to_interactive_pty =
                has_jump_host && jump_pass.is_none() && !jump_uses_key;
            let defer_native_totp_to_pty = resolved_sess
                .one_time_otp
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
                && resolved_sess
                    .totp_entry_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_some()
                && resolved_sess.totp_auto_fill != Some(true);

            if !defer_jump_to_interactive_pty && !defer_native_totp_to_pty {
                let cd_part = match cwd.as_deref().map(str::trim) {
                    Some(d) if !d.is_empty() && d != "~" => {
                        format!("cd {} 2>/dev/null; ", sh_single_quote(d))
                    }
                    _ => String::new(),
                };
                let zmodem_remote_cmd = format!("{}exec {}", cd_part, trimmed_cmd);
                let (program, args, envs, cleanup) =
                    build_ssh_raw_pipe_args_and_envs(&resolved_sess, &zmodem_remote_cmd)?;
                return state.spawn_raw_pipe_program(
                    app,
                    id,
                    program,
                    args,
                    envs,
                    None,
                    cleanup,
                    resolved_sess.encoding,
                );
            }
        }

        let (program, args, envs, cleanup) = build_ssh_pty_args_and_envs(&resolved_sess, &remote_cmd)?;
        return state.spawn_program(
            app,
            id,
            cols,
            rows,
            program,
            args,
            envs,
            None,
            cleanup,
            resolved_sess.encoding,
        );

    }

    // Local session: use fast shell invocation to avoid cold-start overhead
    remote::append_local_system_history(&command);
    let local_cwd = cwd
        .filter(|d| !d.trim().is_empty() && d.trim() != "~")
        .or_else(|| std::env::var("USERPROFILE").ok())
        .or_else(|| std::env::var("HOME").ok());

    #[cfg(target_os = "windows")]
    let (program, args) = if command.trim().is_empty() {
        (
            "powershell.exe".to_string(),
            vec![
                "-NoLogo".to_string(),
                "-NoExit".to_string(),
                "-Command".to_string(),
                "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()".to_string(),
            ],
        )
    } else {
        (
            "cmd.exe".to_string(),
            vec![
                "/c".to_string(),
                command.clone(),
            ],
        )
    };
    #[cfg(not(target_os = "windows"))]
    let (program, args) = if command.trim().is_empty() {
        (
            std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string()),
            vec!["-l".to_string()],
        )
    } else {
        ("bash".to_string(), vec!["-lc".to_string(), command.clone()])
    };

    state.spawn_program(app, id, cols, rows, program, args, envs, local_cwd, None, None)
}

/// Computes inner window size and outer top-left position fitted strictly inside the monitor's
/// work area (excluding the OS taskbar/dock) while accounting for non-client window frame metrics.
fn compute_work_area_fit(
    wa_x: i32,
    wa_y: i32,
    wa_w: u32,
    wa_h: u32,
    inner_w: u32,
    inner_h: u32,
    frame_w: u32,
    frame_h: u32,
    cur_pos: Option<(i32, i32)>,
    center_if_no_saved: bool,
) -> (u32, u32, Option<(i32, i32)>) {
    let max_inner_w = wa_w.saturating_sub(frame_w).max(320);
    let max_inner_h = wa_h.saturating_sub(frame_h).max(240);
    let target_w = inner_w.min(max_inner_w);
    let target_h = inner_h.min(max_inner_h);
    let outer_w = target_w.saturating_add(frame_w);
    let outer_h = target_h.saturating_add(frame_h);

    let max_x = wa_x + (wa_w as i32 - outer_w as i32).max(0);
    let max_y = wa_y + (wa_h as i32 - outer_h as i32).max(0);

    let next_pos = if center_if_no_saved {
        let cx = wa_x + ((wa_w as i32 - outer_w as i32) / 2).max(0);
        let cy = wa_y + ((wa_h as i32 - outer_h as i32) / 2).max(0);
        Some((cx, cy))
    } else if let Some((px, py)) = cur_pos {
        let clamped_x = px.clamp(wa_x, max_x);
        let clamped_y = py.clamp(wa_y, max_y);
        if (clamped_x, clamped_y) != (px, py) {
            Some((clamped_x, clamped_y))
        } else {
            None
        }
    } else {
        let cx = wa_x + ((wa_w as i32 - outer_w as i32) / 2).max(0);
        let cy = wa_y + ((wa_h as i32 - outer_h as i32) / 2).max(0);
        Some((cx, cy))
    };

    (target_w, target_h, next_pos)
}

/// Fits a Tauri window strictly inside its monitor's work area so the bottom never overflows
/// behind the Windows taskbar (e.g. on 1920x1080 @ 150% DPI or 1366x768 displays).
fn fit_window_to_work_area(window: &tauri::Window, center_if_no_saved: bool) {
    if window.is_minimized().unwrap_or(false)
        || window.is_maximized().unwrap_or(false)
        || window.is_fullscreen().unwrap_or(false)
    {
        return;
    }
    let Some(monitor) = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
    else {
        if center_if_no_saved {
            let _ = window.center();
        }
        return;
    };
    let wa = monitor.work_area();
    if wa.size.width < 320 || wa.size.height < 240 {
        return;
    }
    let Ok(inner) = window.inner_size() else {
        return;
    };
    let outer = window.outer_size().ok();
    let frame_w = outer
        .map(|o| o.width.saturating_sub(inner.width).min(64))
        .unwrap_or(0);
    let frame_h = outer
        .map(|o| o.height.saturating_sub(inner.height).min(120))
        .unwrap_or(0);
    // Guard against pre-show Windows frame metrics occasionally reporting 0 on hidden HWNDs
    let effective_frame_h = if cfg!(target_os = "windows") && frame_h == 0 {
        (38.0 * monitor.scale_factor().max(1.0)).round() as u32
    } else {
        frame_h
    };
    let cur_pos = window
        .outer_position()
        .ok()
        .filter(|p| p.x > -10000 && p.y > -10000)
        .map(|p| (p.x, p.y));

    let (target_w, target_h, next_pos) = compute_work_area_fit(
        wa.position.x,
        wa.position.y,
        wa.size.width,
        wa.size.height,
        inner.width,
        inner.height,
        frame_w,
        effective_frame_h,
        cur_pos,
        center_if_no_saved,
    );

    if target_w != inner.width || target_h != inner.height {
        let _ = window.set_size(tauri::PhysicalSize::new(target_w, target_h));
    }
    if let Some((nx, ny)) = next_pos {
        let _ = window.set_position(tauri::PhysicalPosition::new(nx, ny));
    }
}

/// Displays main window after first frame renders to eliminate startup flicker
#[tauri::command]
fn show_main_window(app: AppHandle) {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("main") {
        let has_pos = w
            .try_state::<WindowBehaviorState>()
            .map(|wb| wb.has_saved_position.load(Ordering::Relaxed))
            .unwrap_or(false);
        fit_window_to_work_area(&w.as_ref().window(), !has_pos);
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[tauri::command]
fn resize_pty(
    pty_state: State<'_, PtyManager>,
    device_state: State<'_, DeviceSessionManager>,
    serial_state: State<'_, RawSerialManager>,
    recorder_state: State<'_, recorder::SessionRecorderManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    recorder_state.record_resize(&id, cols, rows);
    if serial_state.has_session(&id) {
        return Ok(());
    }
    if device_state.has_session(&id) {
        return device_state.resize(&id, cols, rows);
    }
    pty_state.resize(&id, cols, rows)
}

#[tauri::command]
fn close_pty(
    pty_state: State<'_, PtyManager>,
    device_state: State<'_, DeviceSessionManager>,
    serial_state: State<'_, RawSerialManager>,
    id: String,
) -> Result<(), String> {
    if serial_state.has_session(&id) {
        serial_state.close(&id);
    }
    if device_state.has_session(&id) {
        device_state.close_session(&id);
    }
    pty_state.close(&id)
}

#[tauri::command]
fn check_ai_intent(input: String) -> bool {
    AiEngine::is_ai_intent(&input)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn ask_ai(
    app: AppHandle,
    toolbox: tauri::State<'_, toolbox::ToolboxManager>,
    request_id: Option<String>,
    prompt: String,
    context: String,
    api_key: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    system_prompt: Option<String>,
    environment: Option<String>,
    language: Option<String>,
    attachments: Option<Vec<AiAttachmentPayload>>,
    tools_enabled: Option<bool>,
    matched_skill: Option<String>,
    session_context: Option<remote::RemoteSessionConfig>,
    kb_sources: Option<Vec<String>>,
    kb_enabled: Option<bool>,
    mcp_servers: Option<Vec<mcp::McpServerConfig>>,
) -> Result<AiSuggestion, String> {
    AiEngine::generate_suggestion(
        Some(app),
        Some(toolbox.inner().clone()),
        request_id,
        &prompt,
        &context,
        api_key,
        base_url,
        model,
        system_prompt,
        environment,
        language,
        attachments,
        tools_enabled,
        matched_skill,
        session_context,
        kb_sources,
        kb_enabled,
        mcp_servers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn ask_ai_chat(
    app: AppHandle,
    toolbox: tauri::State<'_, toolbox::ToolboxManager>,
    request_id: Option<String>,
    approval_mode: Option<String>,
    history: Vec<AiChatMessage>,
    terminal_context: String,
    api_key: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    system_prompt: Option<String>,
    environment: Option<String>,
    language: Option<String>,
    tools_enabled: Option<bool>,
    session_context: Option<remote::RemoteSessionConfig>,
    kb_sources: Option<Vec<String>>,
    kb_enabled: Option<bool>,
    mcp_servers: Option<Vec<mcp::McpServerConfig>>,
    privacy_masking: Option<bool>,
    context_max_chars: Option<usize>,
) -> Result<AiChatResponse, String> {
    AiEngine::chat_copilot(
        Some(app),
        Some(toolbox.inner().clone()),
        request_id,
        approval_mode,
        history,
        &terminal_context,
        api_key,
        base_url,
        model,
        system_prompt,
        environment,
        language,
        tools_enabled,
        session_context,
        kb_sources,
        kb_enabled,
        mcp_servers,
        privacy_masking,
        context_max_chars,
    )
    .await
}

#[tauri::command]
fn resolve_copilot_tool_approval(step_id: String, approved: bool) -> Result<bool, String> {
    Ok(ai::resolve_tool_approval_waiter(&step_id, approved))
}

#[tauri::command]
fn resolve_copilot_cmd_approval(step_id: String, approved: bool) -> Result<bool, String> {
    Ok(ai::resolve_tool_approval_waiter(&step_id, approved))
}

#[tauri::command]
fn cancel_copilot_chat(
    app: AppHandle,
    request_id: String,
    session_id: Option<String>,
) -> Result<bool, String> {
    Ok(ai::cancel_copilot_request(
        Some(&app),
        &request_id,
        session_id.as_deref(),
    ))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn review_command_execution(
    app: AppHandle,
    request_id: Option<String>,
    goal: String,
    command: String,
    output: String,
    context: Option<String>,
    api_key: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    system_prompt: Option<String>,
    environment: Option<String>,
    language: Option<String>,
    dialect: Option<String>,
    max_output_lines: Option<usize>,
    exit_code: Option<i32>,
) -> Result<ExecutionReview, String> {
    AiEngine::review_execution(
        Some(app),
        request_id,
        &goal,
        &command,
        &output,
        context.as_deref(),
        api_key,
        base_url,
        model,
        system_prompt,
        environment,
        language,
        dialect,
        max_output_lines,
        exit_code,
    )
    .await
}

#[tauri::command]
fn assess_command_risk(command: String, dialect: Option<String>) -> (RiskLevel, Option<String>) {
    if let Some(d_str) = dialect.as_deref() {
        if let Some(d) = repl_dialect::ReplDialect::from_str(d_str) {
            if d.is_repl() {
                return repl_dialect::assess_statement_risk(d, &command);
            }
        }
    }
    AiEngine::assess_risk(&command)
}

#[tauri::command]
async fn test_ai_connection(
    api_key: String,
    base_url: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    AiEngine::test_connection(&api_key, base_url, model).await
}

#[tauri::command]
async fn fetch_ai_models(
    api_key: String,
    base_url: Option<String>,
) -> Result<Vec<String>, String> {
    AiEngine::fetch_models(&api_key, base_url).await
}

use std::collections::{HashMap, HashSet};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct SavedWindowState {
    width: u32,
    height: u32,
    x: Option<i32>,
    y: Option<i32>,
    maximized: bool,
    #[serde(default = "default_close_to_tray")]
    close_to_tray: bool,
    #[serde(default = "default_tray_language")]
    language: String,
}

fn default_close_to_tray() -> bool {
    true
}

fn is_chinese_locale_tag(raw: &str) -> bool {
    let trimmed = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .to_ascii_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    let first = trimmed.split(':').next().unwrap_or("");
    let base = first.split(['.', '@']).next().unwrap_or("");
    base == "zh" || base.starts_with("zh-") || base.starts_with("zh_")
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_apple_languages_first(output: &str) -> Option<String> {
    for line in output.lines() {
        let trimmed = line.trim().trim_end_matches(',').trim();
        if trimmed.is_empty() || trimmed == "(" || trimmed == ")" {
            continue;
        }
        let cleaned = trimmed.trim_matches(|c| c == '"' || c == '\'').trim();
        if !cleaned.is_empty() {
            return Some(cleaned.to_string());
        }
    }
    None
}

fn resolve_startup_window_theme(
    saved_theme_id: Option<&str>,
    os_lang: &str,
) -> (Option<tauri::Theme>, Option<tauri::window::Color>) {
    if let Some(raw) = saved_theme_id {
        let val = raw.trim().to_ascii_lowercase();
        if !val.is_empty() {
            return match val.as_str() {
                "system" => (None, None),
                "light" | "github-light" | "solarized-light" => (
                    Some(tauri::Theme::Light),
                    Some(tauri::window::Color(255, 255, 255, 255)),
                ),
                "dark" | "one-dark" | "tokyo-night" | "dracula" | "monokai" | "nord" => (
                    Some(tauri::Theme::Dark),
                    Some(tauri::window::Color(24, 24, 27, 255)),
                ),
                _ => (
                    Some(tauri::Theme::Dark),
                    Some(tauri::window::Color(9, 13, 22, 255)),
                ),
            };
        }
    }
    if is_chinese_locale_tag(os_lang) {
        (
            Some(tauri::Theme::Dark),
            Some(tauri::window::Color(9, 13, 22, 255)),
        )
    } else {
        (None, None)
    }
}

fn default_tray_language() -> String {
    #[cfg(target_os = "windows")]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetUserDefaultUILanguage() -> u16;
        }
        // Win32 primary language ID: LANG_CHINESE == 0x0004
        let lang_id = unsafe { GetUserDefaultUILanguage() };
        if (lang_id & 0x03FF) == 0x0004 {
            return "zh-CN".to_string();
        }
        return "en-US".to_string();
    }

    #[cfg(not(target_os = "windows"))]
    {
        for key in ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"] {
            if let Ok(val) = std::env::var(key) {
                let trimmed = val.trim();
                if !trimmed.is_empty()
                    && !trimmed.eq_ignore_ascii_case("c")
                    && !trimmed.eq_ignore_ascii_case("posix")
                    && !trimmed.to_ascii_lowercase().starts_with("c.")
                {
                    return if is_chinese_locale_tag(trimmed) {
                        "zh-CN".to_string()
                    } else {
                        "en-US".to_string()
                    };
                }
            }
        }
        #[cfg(target_os = "macos")]
        {
            if let Ok(out) = std::process::Command::new("/usr/bin/defaults")
                .args(["read", "-g", "AppleLanguages"])
                .output()
            {
                if out.status.success() {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    if let Some(first) = parse_macos_apple_languages_first(&stdout) {
                        return if is_chinese_locale_tag(&first) {
                            "zh-CN".to_string()
                        } else {
                            "en-US".to_string()
                        };
                    }
                }
            }
        }
        "en-US".to_string()
    }
}

impl Default for SavedWindowState {
    fn default() -> Self {
        Self {
            width: 1100,
            height: 720,
            x: None,
            y: None,
            maximized: false,
            close_to_tray: true,
            language: default_tray_language(),
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn build_tray_menu(app: &tauri::AppHandle, language: &str) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    let is_zh = is_chinese_locale_tag(language);
    let show_label = if is_zh { "显示主窗口" } else { "Show Atermio" };
    let quit_label = if is_zh { "退出 Atermio" } else { "Quit Atermio" };
    let show_item = MenuItemBuilder::with_id("tray_show", show_label).build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", quit_label).build(app)?;
    MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()
}

struct WindowBehaviorState {
    saved: Mutex<SavedWindowState>,
    has_saved_position: AtomicBool,
    close_to_tray: AtomicBool,
    quitting: AtomicBool,
    initial_shown: AtomicBool,
}

impl WindowBehaviorState {
    fn state_file_path(app: &tauri::AppHandle) -> std::path::PathBuf {
        use tauri::Manager;
        let dir = app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| std::env::temp_dir().join("atermio"));
        let _ = std::fs::create_dir_all(&dir);
        dir.join("window_state.json")
    }

    fn load_from_disk(app: &tauri::AppHandle) -> (SavedWindowState, bool) {
        let path = Self::state_file_path(app);
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(mut parsed) = serde_json::from_str::<SavedWindowState>(&raw) {
                parsed.width = parsed.width.clamp(800, 7680);
                parsed.height = parsed.height.clamp(500, 4320);
                return (parsed, true);
            }
        }
        (SavedWindowState::default(), false)
    }

    fn persist_to_disk(&self, app: &tauri::AppHandle) {
        let snapshot = {
            let mut guard = self.saved.lock().unwrap_or_else(|e| e.into_inner());
            guard.close_to_tray = self.close_to_tray.load(Ordering::Relaxed);
            guard.clone()
        };
        let path = Self::state_file_path(app);
        if let Ok(json) = serde_json::to_string_pretty(&snapshot) {
            let _ = std::fs::write(path, json);
        }
    }

    fn capture_from_window(&self, window: &tauri::Window) {
        if window.label() != "main" {
            return;
        }
        if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
            return;
        }
        let is_max = window.is_maximized().unwrap_or(false);
        let mut guard = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        guard.maximized = is_max;
        if !is_max {
            if let Ok(size) = window.inner_size() {
                if size.width >= 800 && size.height >= 500 {
                    guard.width = size.width;
                    guard.height = size.height;
                }
            }
            if let Ok(pos) = window.outer_position() {
                // Guard against Windows minimized off-screen sentinel coordinates (-32000)
                if pos.x > -10000 && pos.y > -10000 {
                    guard.x = Some(pos.x);
                    guard.y = Some(pos.y);
                }
            }
        }
    }
}

#[tauri::command]
fn set_close_to_tray(
    app: AppHandle,
    state: tauri::State<'_, WindowBehaviorState>,
    enabled: bool,
) -> Result<(), String> {
    state.close_to_tray.store(enabled, Ordering::Relaxed);
    state.persist_to_disk(&app);
    Ok(())
}

#[tauri::command]
fn set_window_fullscreen(window: tauri::WebviewWindow, fullscreen: bool) -> Result<bool, String> {
    window
        .set_fullscreen(fullscreen)
        .map_err(|e| format!("Failed toggling window fullscreen: {}", e))?;
    Ok(window.is_fullscreen().unwrap_or(fullscreen))
}

#[tauri::command]
fn get_close_to_tray(state: tauri::State<'_, WindowBehaviorState>) -> bool {
    state.close_to_tray.load(Ordering::Relaxed)
}

#[tauri::command]
fn set_ssh_host_key_policy(policy: String) -> String {
    remote::set_global_ssh_host_key_policy(&policy).to_string()
}

#[tauri::command]
fn get_ssh_host_key_policy() -> String {
    remote::get_global_ssh_host_key_policy().to_string()
}

#[tauri::command]
fn set_tray_language(
    app: AppHandle,
    state: tauri::State<'_, WindowBehaviorState>,
    language: String,
) -> Result<(), String> {
    {
        let mut guard = state.saved.lock().unwrap_or_else(|e| e.into_inner());
        guard.language = language.clone();
    }
    state.persist_to_disk(&app);
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if let Some(tray) = app.tray_by_id("main-tray") {
            let menu = build_tray_menu(&app, &language).map_err(|e| e.to_string())?;
            tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn cleanup_all_runtime_processes(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(tb_mgr) = app.try_state::<toolbox::ToolboxManager>() {
        tb_mgr.stop_all();
    }
    if let Some(upty_mgr) = app.try_state::<UnifiedPtyManager>() {
        upty_mgr.close_all();
    }
    if let Some(pty_mgr) = app.try_state::<PtyManager>() {
        pty_mgr.close_all();
    }
    if let Some(dev_mgr) = app.try_state::<DeviceSessionManager>() {
        dev_mgr.close_all();
    }
    if let Some(ser_mgr) = app.try_state::<RawSerialManager>() {
        ser_mgr.close_all();
    }
    if let Some(gfx_mgr) = app.try_state::<GraphicalSessionManager>() {
        gfx_mgr.close_all();
    }
    if let Some(x11_mgr) = app.try_state::<X11ServerManager>() {
        x11_mgr.stop();
    }
    if let Some(rec_mgr) = app.try_state::<recorder::SessionRecorderManager>() {
        rec_mgr.stop_all();
    }
    if let Some(mcp_mgr) = app.try_state::<mcp::InboundMcpServerManager>() {
        mcp_mgr.stop();
    }
    mcp::close_all_stdio_clients();
    remote::close_all_ssh_sessions();
    sftp_client::close_all_channels();
    remote::stop_all_session_monitors();
    proxy_bridge::shutdown_all_proxy_bridges();
    pty::cleanup_stale_auth_dirs();
}

pub(crate) fn graceful_shutdown_and_exit(app: &AppHandle) {
    use tauri::Manager;
    if let Some(state) = app.try_state::<WindowBehaviorState>() {
        if let Some(w) = app.get_webview_window("main") {
            let win = w.as_ref().window();
            state.capture_from_window(&win);
            if let Some(rdp_mgr) = app.try_state::<rdp_embed::EmbeddedRdpManager>() {
                rdp_mgr.close_all_on_window(&win);
            }
        }
        state.persist_to_disk(app);
        cleanup_all_runtime_processes(app);
        state.quitting.store(true, Ordering::SeqCst);
    } else {
        cleanup_all_runtime_processes(app);
    }
    app.exit(0);
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    graceful_shutdown_and_exit(&app);
}

#[derive(Default, Clone)]
pub struct CommandManager {
    running_pids: Arc<Mutex<HashMap<String, u32>>>,
    cancelled_ids: Arc<Mutex<HashSet<String>>>,
}

impl CommandManager {
    pub fn new() -> Self {
        Self {
            running_pids: Arc::new(Mutex::new(HashMap::new())),
            cancelled_ids: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    pub fn register(&self, id: &str, pid: u32) {
        if let Ok(mut map) = self.running_pids.lock() {
            map.insert(id.to_string(), pid);
        }
    }

    pub fn unregister(&self, id: &str) {
        if let Ok(mut map) = self.running_pids.lock() {
            map.remove(id);
        }
    }

    pub fn cancel(&self, id: &str) -> bool {
        if let Ok(mut set) = self.cancelled_ids.lock() {
            set.insert(id.to_string());
        }

        let pid_opt = if let Ok(mut map) = self.running_pids.lock() {
            map.remove(id)
        } else {
            None
        };

        if let Some(pid) = pid_opt {
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                let mut cmd = std::process::Command::new("taskkill");
                cmd.args(&["/F", "/T", "/PID", &pid.to_string()]);
                cmd.creation_flags(CREATE_NO_WINDOW);
                let _ = cmd.output();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = std::process::Command::new("pkill")
                    .args(["-KILL", "-P", &pid.to_string()])
                    .output();
                let _ = std::process::Command::new("kill")
                    .args(["-9", &pid.to_string()])
                    .output();
            }
            true
        } else {
            false
        }
    }

    pub fn is_cancelled(&self, id: &str) -> bool {
        if let Ok(set) = self.cancelled_ids.lock() {
            set.contains(id)
        } else {
            false
        }
    }

    pub fn clear_cancelled(&self, id: &str) {
        if let Ok(mut set) = self.cancelled_ids.lock() {
            set.remove(id);
        }
    }
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct CommandOutputResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub cwd: Option<String>,
    pub hostname: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CommandStreamChunk {
    pub execution_id: String,
    pub line: String,
}

#[tauri::command]
async fn execute_system_command(
    app: AppHandle,
    state: State<'_, CommandManager>,
    execution_id: Option<String>,
    command: String,
    cwd: Option<String>,
) -> Result<CommandOutputResult, String> {
    let exec_id = execution_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let exec_id_for_cleanup = exec_id.clone();
    let state_inner = state.inner().clone();
    let app_for_task = app.clone();
    let cwd_for_task = cwd.clone();

    let res = tokio::task::spawn_blocking(move || {
        let id_emit = exec_id.clone();
        let id_cancel = exec_id.clone();
        remote::run_local_command_streaming(
            &exec_id,
            &command,
            cwd_for_task.as_deref(),
            |line| {
                let _ = app_for_task.emit(
                    "command-output-chunk",
                    CommandStreamChunk {
                        execution_id: id_emit.clone(),
                        line: line.to_string(),
                    },
                );
            },
            || state_inner.is_cancelled(&id_cancel),
        )
    })
    .await
    .map_err(|e| format!("Task execution error: {}", e))??;

    state.clear_cancelled(&exec_id_for_cleanup);

    Ok(CommandOutputResult {
        stdout: res.stdout,
        stderr: res.stderr,
        exit_code: res.exit_code,
        duration_ms: res.duration_ms,
        cwd: res.cwd,
        hostname: res.hostname,
    })
}

#[derive(Serialize)]
struct LocalShellContext {
    cwd: String,
    user: String,
    hostname: String,
    home: String,
    shell_name: String,
}

#[cfg(not(target_os = "windows"))]
fn resolve_unix_local_hostname() -> String {
    use std::sync::OnceLock;
    static CACHED_HOST: OnceLock<String> = OnceLock::new();
    CACHED_HOST
        .get_or_init(|| {
            if let Ok(h) = std::env::var("HOSTNAME") {
                let t = h.trim();
                if !t.is_empty() {
                    return t.split('.').next().unwrap_or(t).to_string();
                }
            }
            if let Ok(out) = std::process::Command::new("hostname")
                .arg("-s")
                .stdin(std::process::Stdio::null())
                .output()
            {
                if out.status.success() {
                    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !s.is_empty() {
                        return s;
                    }
                }
            }
            if let Ok(raw) = std::fs::read_to_string("/etc/hostname") {
                let s = raw.trim();
                if !s.is_empty() {
                    return s.split('.').next().unwrap_or(s).to_string();
                }
            }
            String::new()
        })
        .clone()
}

#[tauri::command]
fn get_local_shell_context() -> LocalShellContext {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();

    let raw_cwd = std::env::current_dir()
        .ok()
        .and_then(|p| p.to_str().map(|s| s.to_string()))
        .map(|s| {
            // Strip Windows verbatim path prefix if present
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
        })
        .filter(|s| !s.trim().is_empty());

    // On macOS `.app` (and some Linux desktop) launches, `current_dir()` defaults to `/`;
    // prefer `$HOME` so initial prompt, CWD, and PTY startup match 1:1 from frame 1.
    let cwd = match raw_cwd {
        #[cfg(not(target_os = "windows"))]
        Some(ref d) if d == "/" && !home.is_empty() && std::path::Path::new(&home).is_dir() => {
            home.clone()
        }
        Some(d) => d,
        None => {
            if !home.is_empty() {
                home.clone()
            } else {
                "~".to_string()
            }
        }
    };

    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_default();

    #[cfg(target_os = "windows")]
    let hostname = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();

    #[cfg(not(target_os = "windows"))]
    let hostname = resolve_unix_local_hostname();

    #[cfg(target_os = "windows")]
    let shell_name = "PowerShell".to_string();

    #[cfg(not(target_os = "windows"))]
    let shell_name = {
        let default_sh = if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/bash"
        };
        let sh = std::env::var("SHELL").unwrap_or_else(|_| default_sh.to_string());
        let base = sh.rsplit('/').next().unwrap_or(&sh).to_ascii_lowercase();
        match base.as_str() {
            "zsh" => "Zsh",
            "bash" => "Bash",
            "fish" => "Fish",
            "nu" | "nushell" => "Nushell",
            "sh" | "dash" | "ash" => "Sh",
            _ if cfg!(target_os = "macos") => "Zsh",
            _ => "Bash",
        }
        .to_string()
    };

    LocalShellContext {
        cwd,
        user,
        hostname,
        home,
        shell_name,
    }
}

#[tauri::command]
fn cancel_system_command(
    state: State<'_, CommandManager>,
    execution_id: String,
) -> Result<bool, String> {
    Ok(state.cancel(&execution_id))
}

#[tauri::command]
async fn get_tab_completions(
    input: String,
    cursor_pos: usize,
    cwd: Option<String>,
    session: Option<remote::RemoteSessionConfig>,
    device_state: State<'_, DeviceSessionManager>,
) -> Result<completion::TabCompletionResult, String> {
    // 1. If connected to a live network switch, query the real hardware directly:
    if let Some(ref sess) = session {
        if device_state.has_session(&sess.id) {
            return Ok(device_state.probe_completion(&sess.id, &input, cursor_pos).await);
        }

        // 2. If connected to a live SSH network switch, query via SSH switch probe:
        if remote::is_ssh_session_switch(&sess.id) || remote::is_network_device_session(sess) {
            let sess_id = sess.id.clone();
            let input_clone = input.clone();
            return tokio::task::spawn_blocking(move || {
                let cursor = completion::utf16_offset_to_utf8_byte_index(&input_clone, cursor_pos);
                let before_cursor = &input_clone[..cursor];
                let replace_start_utf8 = before_cursor.rfind(' ').map(|idx| idx + 1).unwrap_or(0);
                let raw_token = &before_cursor[replace_start_utf8..];
                let replace_start =
                    completion::utf8_byte_index_to_utf16_offset(&input_clone, replace_start_utf8);
                let replace_end =
                    completion::utf8_byte_index_to_utf16_offset(&input_clone, before_cursor.len());

                let help_output = match remote::probe_switch_help(&sess_id, before_cursor) {
                    Ok(out) => out,
                    Err(_) => {
                        return completion::TabCompletionResult {
                            token: raw_token.to_string(),
                            replace_start,
                            replace_end,
                            candidates: Vec::new(),
                        };
                    }
                };

                let candidates = crate::device::manager::parse_switch_help_candidates(&help_output, raw_token);
                completion::TabCompletionResult {
                    token: raw_token.to_string(),
                    replace_start,
                    replace_end,
                    candidates,
                }
            })
            .await
            .map_err(|e| format!("SSH switch Tab completion failed: {}", e));
        }
    }

    // 3. Otherwise (local PowerShell/cmd, or Linux SSH host), use standard OS completions:
    tokio::task::spawn_blocking(move || {
        completion::complete_input(&input, cursor_pos, cwd, session.as_ref())
    })
    .await
    .map_err(|e| format!("Tab completion failed: {}", e))
}

#[allow(dead_code)]
#[tauri::command]
async fn probe_switch_help(
    app: AppHandle,
    state: State<'_, CommandManager>,
    device_state: State<'_, DeviceSessionManager>,
    session_id: String,
    current_input: String,
    execution_id: Option<String>,
    is_ai_triggered: Option<bool>,
) -> Result<String, String> {
    let is_ai = is_ai_triggered.unwrap_or(false);
    if device_state.has_session(&session_id) {
        let state_inner = state.inner().clone();
        let exec_id_for_cancel = execution_id.clone().unwrap_or_default();
        let out = device_state
            .probe_help(
                if is_ai { None } else { Some(&app) },
                &session_id,
                &current_input,
                if is_ai { None } else { execution_id.as_deref() },
                move || {
                    !exec_id_for_cancel.is_empty() && state_inner.is_cancelled(&exec_id_for_cancel)
                },
            )
            .await;
        if let Some(ref eid) = execution_id {
            state.clear_cancelled(eid);
        }
        return out;
    }
    let state_inner = state.inner().clone();
    let app_for_ssh = app.clone();
    let exec_id_for_cleanup = execution_id.clone();
    let exec_id_emit = execution_id.clone().unwrap_or_default();
    let exec_id_cancel = exec_id_emit.clone();
    let res = tokio::task::spawn_blocking(move || {
        remote::probe_switch_help_streaming(
            &session_id,
            &current_input,
            is_ai,
            |line| {
                if !exec_id_emit.is_empty() {
                    let _ = app_for_ssh.emit(
                        "command-output-chunk",
                        CommandStreamChunk {
                            execution_id: exec_id_emit.clone(),
                            line: line.to_string(),
                        },
                    );
                }
            },
            || !exec_id_cancel.is_empty() && state_inner.is_cancelled(&exec_id_cancel),
        )
    })
    .await
    .map_err(|e| format!("Switch help probe task failed: {}", e))?;
    if let Some(ref eid) = exec_id_for_cleanup {
        state.clear_cancelled(eid);
    }
    res
}

#[tauri::command]
fn check_telnet_alive(device_state: State<'_, DeviceSessionManager>, session_id: String) -> bool {
    if device_state.has_session(&session_id) {
        return device_state.is_alive(&session_id);
    }
    remote::check_telnet_session_alive(&session_id)
}

#[tauri::command]
fn check_ssh_alive(
    unified_pty_state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> bool {
    if unified_pty_state.has_session(&session_id) {
        return true;
    }
    remote::check_ssh_session_alive(&session_id)
}

#[tauri::command]
fn check_ssh_session_is_switch(session_id: String) -> bool {
    remote::is_ssh_session_switch(&session_id)
}

#[tauri::command]
fn check_session_alive(
    unified_pty_state: State<'_, UnifiedPtyManager>,
    device_state: State<'_, DeviceSessionManager>,
    serial_state: State<'_, RawSerialManager>,
    session_id: String,
    session_type: String,
) -> bool {
    if session_type == "telnet" {
        if device_state.has_session(&session_id) {
            return device_state.is_alive(&session_id);
        }
        remote::check_telnet_session_alive(&session_id)
    } else if session_type == "serial" {
        if device_state.has_session(&session_id) {
            return device_state.is_alive(&session_id);
        }
        if serial_state.has_session(&format!("native-pty-{}", session_id)) {
            return true;
        }
        false
    } else if session_type == "ssh" {
        if unified_pty_state.has_session(&session_id) {
            return true;
        }
        remote::check_ssh_session_alive(&session_id)
    } else {
        true
    }
}

#[tauri::command]
fn list_serial_ports() -> Result<Vec<String>, String> {
    remote::get_available_serial_ports()
}

#[tauri::command]
fn list_serial_ports_detailed() -> Result<Vec<remote::SerialPortDetail>, String> {
    remote::get_available_serial_ports_detailed()
}

#[tauri::command]
async fn connect_serial_session(
    app: AppHandle,
    device_state: State<'_, DeviceSessionManager>,
    serial_state: State<'_, RawSerialManager>,
    session: remote::RemoteSessionConfig,
    language: Option<String>,
) -> Result<remote::TelnetConnectResult, String> {
    if let Some(port_name) = session
        .serial_port
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        serial_state.close_by_port(port_name);
    }
    device_state
        .connect_serial(app, &session, language.as_deref())
        .await
}

#[tauri::command]
async fn execute_session_command(
    app: AppHandle,
    state: State<'_, CommandManager>,
    device_state: State<'_, DeviceSessionManager>,
    x11_state: State<'_, X11ServerManager>,
    session: Option<remote::RemoteSessionConfig>,
    execution_id: Option<String>,
    command: String,
    cwd: Option<String>,
    term_cols: Option<u16>,
    is_ai_triggered: Option<bool>,
) -> Result<CommandOutputResult, String> {
    if let Some(ref sess) = session {
        match sess.session_type.as_str() {
            "serial" => {
                let exec_id = execution_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let is_ai = is_ai_triggered.unwrap_or(false);

                if !device_state.has_session(&sess.id) {
                    device_state
                        .connect_serial(app.clone(), sess, None)
                        .await?;
                }
                if device_state.has_session(&sess.id) {
                    let state_inner = state.inner().clone();
                    let exec_id_clone = exec_id.clone();
                    let out = device_state
                        .execute_command(
                            &sess.id,
                            &exec_id,
                            &command,
                            is_ai,
                            move || state_inner.is_cancelled(&exec_id_clone),
                        )
                        .await;
                    state.clear_cancelled(&exec_id);
                    return out;
                }

                let port_name = sess.serial_port.clone().unwrap_or_else(|| "COM1".to_string());
                let baud = sess.baud_rate.unwrap_or(9600);
                let data_bits = sess.data_bits.unwrap_or(8);
                let stop_bits = sess.stop_bits.unwrap_or(1);
                let parity = sess.parity.clone().unwrap_or_else(|| "none".to_string());
                let flow_control = sess.flow_control.clone().unwrap_or_else(|| "none".to_string());
                let res = tokio::task::spawn_blocking(move || {
                    remote::run_serial_command(
                        &port_name,
                        baud,
                        data_bits,
                        stop_bits,
                        &parity,
                        &flow_control,
                        &command,
                        5000,
                    )
                })
                .await
                .map_err(|e| format!("Serial async task failed: {}", e))??;

                state.clear_cancelled(&exec_id);
                return Ok(CommandOutputResult {
                    stdout: res.stdout,
                    stderr: res.stderr,
                    exit_code: res.exit_code,
                    duration_ms: res.duration_ms,
                    cwd: res.cwd,
                    hostname: res.hostname,
                });
            }
            "telnet" => {
                let exec_id = execution_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let is_ai = is_ai_triggered.unwrap_or(false);

                // 1. If device session is already registered in DeviceSessionManager, execute through it
                if device_state.has_session(&sess.id) {
                    let state_inner = state.inner().clone();
                    let exec_id_clone = exec_id.clone();
                    let out = device_state
                        .execute_command(
                            &sess.id,
                            &exec_id,
                            &command,
                            is_ai,
                            move || state_inner.is_cancelled(&exec_id_clone),
                        )
                        .await;
                    state.clear_cancelled(&exec_id);
                    return out;
                }

                // 2. Otherwise auto-connect and execute through DeviceSessionManager
                let connect_res = device_state.connect_telnet(app.clone(), sess, None).await;
                if connect_res.is_ok() && device_state.has_session(&sess.id) {
                    let state_inner = state.inner().clone();
                    let exec_id_clone = exec_id.clone();
                    let out = device_state
                        .execute_command(
                            &sess.id,
                            &exec_id,
                            &command,
                            is_ai,
                            move || state_inner.is_cancelled(&exec_id_clone),
                        )
                        .await;
                    state.clear_cancelled(&exec_id);
                    return out;
                }

                // 3. Fallback to legacy runner if connection could not be established via manager
                let sess_clone = sess.clone();
                let exec_id_for_cleanup = exec_id.clone();
                let state_inner = state.inner().clone();
                let app_for_telnet = app.clone();

                let res = tokio::task::spawn_blocking(move || {
                    let id_emit = exec_id.clone();
                    let id_cancel = exec_id.clone();
                    remote::run_telnet_command_streaming(
                        &sess_clone,
                        &exec_id,
                        &command,
                        |chunk| {
                            let _ = app_for_telnet.emit(
                                "command-output-chunk",
                                CommandStreamChunk {
                                    execution_id: id_emit.clone(),
                                    line: chunk.to_string(),
                                },
                            );
                        },
                        || state_inner.is_cancelled(&id_cancel),
                        is_ai,
                    )
                })
                .await
                .map_err(|e| format!("Telnet async task failed: {}", e))??;

                state.clear_cancelled(&exec_id_for_cleanup);

                return Ok(CommandOutputResult {
                    stdout: res.stdout,
                    stderr: res.stderr,
                    exit_code: res.exit_code,
                    duration_ms: res.duration_ms,
                    cwd: res.cwd,
                    hostname: res.hostname,
                });
            }
            "ssh" => {
                if sess.x11_forwarding == Some(true) {
                    let _ = x11::ensure_x11_display_for_ssh(&app, x11_state.inner());
                }
                let sess_clone = sess.clone();
                let exec_id = execution_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let exec_id_for_cleanup = exec_id.clone();
                let state_inner = state.inner().clone();
                let app_for_ssh = app.clone();
                let cwd_for_ssh = cwd.clone();

                let is_ai = is_ai_triggered.unwrap_or(false);
                let res = tokio::task::spawn_blocking(move || {
                    let id_emit = exec_id.clone();
                    let id_cancel = exec_id.clone();
                    remote::run_ssh_command_streaming(
                        &sess_clone,
                        &exec_id,
                        &command,
                        cwd_for_ssh.as_deref(),
                        term_cols,
                        |line| {
                            let _ = app_for_ssh.emit(
                                "command-output-chunk",
                                CommandStreamChunk {
                                    execution_id: id_emit.clone(),
                                    line: line.to_string(),
                                },
                            );
                        },
                        || state_inner.is_cancelled(&id_cancel),
                        is_ai,
                    )
                })
                .await
                .map_err(|e| format!("SSH async task failed: {}", e))??;

                state.clear_cancelled(&exec_id_for_cleanup);

                return Ok(CommandOutputResult {
                    stdout: res.stdout,
                    stderr: res.stderr,
                    exit_code: res.exit_code,
                    duration_ms: res.duration_ms,
                    cwd: res.cwd,
                    hostname: res.hostname,
                });
            }
            _ => {}
        }
    }

    // Local session execution fallback
    execute_system_command(app, state, execution_id, command, cwd).await
}

#[tauri::command]
async fn get_session_system_metrics(
    app: AppHandle,
    x11_state: State<'_, X11ServerManager>,
    session: Option<remote::RemoteSessionConfig>,
) -> Result<remote::SystemMetrics, String> {
    if let Some(sess) = session {
        if sess.session_type == "ssh" {
            if sess.x11_forwarding == Some(true) {
                let _ = x11::ensure_x11_display_for_ssh(&app, x11_state.inner());
            }
            let sess_clone = sess.clone();
            return tokio::task::spawn_blocking(move || {
                remote::get_or_create_session_metrics(&sess_clone)
            })
            .await
            .map_err(|e| format!("System monitor query error: {}", e))?;
        }
    }
    tokio::task::spawn_blocking(remote::get_local_system_metrics)
        .await
        .map_err(|e| format!("Local metrics query error: {}", e))
}

#[tauri::command]
async fn stop_session_telemetry_only(session_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        remote::stop_session_telemetry_only(&session_id);
    })
    .await
    .map_err(|e| format!("Stop telemetry error: {}", e))
}

#[tauri::command]
async fn unified_pty_open_local(
    app: AppHandle,
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
    cwd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<UnifiedSessionInfo, String> {
    let mgr = state.inner().clone();
    let c = cols.unwrap_or(110);
    let r = rows.unwrap_or(32);
    tokio::task::spawn_blocking(move || mgr.open_local(app, session_id, cwd, c, r))
        .await
        .map_err(|e| format!("Unified local PTY spawn task failed: {}", e))?
}

#[tauri::command]
async fn unified_pty_open_ssh(
    app: AppHandle,
    state: State<'_, UnifiedPtyManager>,
    x11_state: State<'_, X11ServerManager>,
    session: remote::RemoteSessionConfig,
    cols: Option<u16>,
    rows: Option<u16>,
    prefer_block_stream_after_menu: Option<bool>,
) -> Result<UnifiedSessionInfo, String> {
    if session.x11_forwarding == Some(true) {
        let _ = x11::ensure_x11_display_for_ssh(&app, x11_state.inner());
    }
    let mgr = state.inner().clone();
    let c = cols.unwrap_or(110);
    let r = rows.unwrap_or(32);
    let auto_blocks = prefer_block_stream_after_menu.unwrap_or(false);
    tokio::task::spawn_blocking(move || mgr.open_ssh(app, session, c, r, auto_blocks))
        .await
        .map_err(|e| format!("Unified SSH PTY spawn task failed: {}", e))?
}

#[tauri::command]
async fn unified_pty_run_command(
    app: AppHandle,
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
    execution_id: String,
    command: String,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<pty_shell::UnifiedCommandResult, String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        mgr.run_command(app, &session_id, &execution_id, &command, cols, rows)
    })
    .await
    .map_err(|e| format!("Unified PTY command task failed: {}", e))?
}

#[tauri::command]
fn unified_pty_write_stdin(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    state.write_stdin(&session_id, &data)
}

#[tauri::command]
async fn unified_pty_exec_foreground_repl(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
    command: String,
) -> Result<pty_shell::UnifiedCommandResult, String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.execute_in_foreground_repl(&session_id, &command, None))
        .await
        .map_err(|e| format!("Unified PTY foreground REPL task failed: {}", e))?
}

/// Executes one submission inside the active Smart REPL session (statement-level block).
#[tauri::command]
async fn unified_pty_repl_execute(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
    execution_id: String,
    statement: String,
    origin: Option<String>,
) -> Result<pty_shell::ReplStatementResult, String> {
    let mgr = state.inner().clone();
    let origin = origin.unwrap_or_else(|| "user".to_string());
    tokio::task::spawn_blocking(move || {
        mgr.repl_execute(&session_id, &execution_id, &statement, &origin, None)
    })
    .await
    .map_err(|e| format!("Unified PTY REPL statement task failed: {}", e))?
}

/// Cancels the statement currently running inside the Smart REPL (sends Ctrl+C to the REPL only).
#[tauri::command]
fn unified_pty_repl_cancel(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Result<bool, String> {
    state.repl_cancel(&session_id)
}

/// Switches the active Smart REPL between `blocks` and `canvas` view.
#[tauri::command]
async fn unified_pty_repl_set_mode(
    app: AppHandle,
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
    mode: String,
) -> Result<(), String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.repl_set_mode(app, &session_id, &mode))
        .await
        .map_err(|e| format!("Unified PTY REPL mode switch task failed: {}", e))?
}

/// Updates the REPL programs (`mysql`, `psql`, ...) the user explicitly prefers to view as raw canvas.
#[tauri::command]
fn unified_pty_set_repl_prefs(
    state: State<'_, UnifiedPtyManager>,
    canvas_programs: Vec<String>,
) -> Result<(), String> {
    state.set_repl_canvas_prefs(canvas_programs);
    Ok(())
}

/// Returns a rendered live snapshot of the session (foreground screen for TUIs / REPLs) or null.
#[tauri::command]
fn unified_pty_live_snapshot(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Option<pty_shell::UnifiedLiveSnapshot> {
    state.get_live_snapshot(&session_id)
}

/// Returns the active Smart REPL status `{dialect, prompt, inContinuation, isRunning}` or null.
#[tauri::command]
fn unified_pty_repl_status(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Option<serde_json::Value> {
    state.repl_status(&session_id).map(|(dialect, prompt, in_continuation, is_running)| {
        serde_json::json!({
            "dialect": dialect,
            "prompt": prompt,
            "inContinuation": in_continuation,
            "isRunning": is_running,
        })
    })
}

#[tauri::command]
async fn unified_pty_paste_multiline(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
    text: String,
) -> Result<(), String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.paste_paced(&session_id, &text))
        .await
        .map_err(|e| format!("Unified PTY paced paste task failed: {}", e))?
}

#[tauri::command]
async fn unified_pty_interrupt(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Result<(), String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.interrupt(&session_id))
        .await
        .map_err(|e| format!("Unified PTY interrupt task failed: {}", e))?
}

#[tauri::command]
fn unified_pty_resize(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.resize(&session_id, cols, rows)
}

#[tauri::command]
fn unified_pty_get_alt_buffer(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Result<pty_shell::UnifiedAltDataChunk, String> {
    Ok(state.get_alt_buffer(&session_id))
}

#[tauri::command]
fn unified_pty_has_session(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> bool {
    state.has_session(&session_id)
}

#[tauri::command]
fn unified_pty_close(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Result<(), String> {
    state.close_session(&session_id);
    Ok(())
}

#[tauri::command]
async fn unified_pty_enter_native_canvas(
    app: AppHandle,
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Result<(), String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.enter_native_canvas(app, &session_id))
        .await
        .map_err(|e| format!("Unified PTY enter native canvas task failed: {}", e))?
}

#[tauri::command]
async fn unified_pty_leave_native_canvas(
    app: AppHandle,
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Result<(), String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.leave_native_canvas(app, &session_id))
        .await
        .map_err(|e| format!("Unified PTY leave native canvas task failed: {}", e))?
}

#[tauri::command]
async fn unified_pty_inject_hook(
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Result<(), String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.inject_hook_into_native(&session_id))
        .await
        .map_err(|e| format!("Unified PTY inject hook task failed: {}", e))?
}

#[tauri::command]
async fn unified_pty_read_host_history(
    app: AppHandle,
    state: State<'_, UnifiedPtyManager>,
    session_id: String,
) -> Result<Vec<String>, String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.read_host_history(app, &session_id))
        .await
        .map_err(|e| format!("Unified PTY history read task failed: {}", e))?
}

#[tauri::command]
async fn stop_session_monitor(
    pty_state: State<'_, PtyManager>,
    unified_pty_state: State<'_, UnifiedPtyManager>,
    device_state: State<'_, DeviceSessionManager>,
    serial_state: State<'_, RawSerialManager>,
    graphical_state: State<'_, GraphicalSessionManager>,
    session_id: String,
) -> Result<(), String> {
    remote::stop_session_monitor(&session_id);
    remote::mark_ssh_2fa_session(&session_id, false);
    unified_pty_state.close_session(&session_id);
    pty_state.close_standby(&session_id);
    let _ = pty_state.close(&format!("native-pty-{}", session_id));
    serial_state.close(&format!("native-pty-{}", session_id));
    device_state.close_session(&session_id);
    remote::close_telnet_session(&session_id);
    graphical_state.close_all_for_session(&session_id);
    sftp_client::close_session_channel(&session_id);
    session_logs::close_session_log_internal(&session_id);
    Ok(())
}

#[tauri::command]
async fn append_native_command_history(
    session: Option<remote::RemoteSessionConfig>,
    command: String,
) -> Result<(), String> {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.contains("__ATERMIO_") {
        return Ok(());
    }
    if let Some(ref sess) = session {
        if sess.session_type == "ssh" {
            let sess_clone = sess.clone();
            let cmd_clone = trimmed.to_string();
            let _ = tokio::task::spawn_blocking(move || {
                let escaped = cmd_clone.replace('\'', "'\\''");
                let probe_cmd = format!(
                    "history -s '{}' 2>/dev/null; printf '%s\\n' '{}' >> \"${{HISTFILE:-$HOME/.bash_history}}\" 2>/dev/null",
                    escaped, escaped
                );
                let _ = remote::run_ssh_quick_probe(&sess_clone, &probe_cmd, None);
            })
            .await;
            return Ok(());
        }
    }
    remote::append_local_system_history(trimmed);
    Ok(())
}

#[derive(serde::Serialize)]
struct ReapBgJobsResult {
    output: String,
    has_remaining: bool,
}

#[tauri::command]
async fn reap_ssh_background_jobs(session_id: String) -> ReapBgJobsResult {
    tokio::task::spawn_blocking(move || {
        let (output, has_remaining) = remote::reap_ssh_background_jobs(&session_id);
        ReapBgJobsResult {
            output,
            has_remaining,
        }
    })
    .await
    .unwrap_or(ReapBgJobsResult {
        output: String::new(),
        has_remaining: false,
    })
}

#[tauri::command]
async fn reconnect_ssh_session(
    app: AppHandle,
    x11_state: State<'_, X11ServerManager>,
    session: remote::RemoteSessionConfig,
    cwd: Option<String>,
) -> Result<remote::SystemMetrics, String> {
    if session.session_type == "ssh" && session.x11_forwarding == Some(true) {
        let _ = x11::ensure_x11_display_for_ssh(&app, x11_state.inner());
    }
    tokio::task::spawn_blocking(move || {
        remote::reconnect_ssh_session(&session, cwd.as_deref())
    })
    .await
    .map_err(|e| format!("Reconnect task error: {}", e))?
}

#[tauri::command]
async fn check_host_port_reachable(
    host: String,
    port: u16,
    timeout_ms: Option<u64>,
    jump_host: Option<String>,
    proxy_type: Option<String>,
    proxy_host: Option<String>,
    proxy_port: Option<u16>,
    proxy_command: Option<String>,
    language: Option<String>,
) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        remote::check_host_port_reachable(
            &host,
            port,
            timeout_ms,
            jump_host.as_deref(),
            proxy_type.as_deref(),
            proxy_host.as_deref(),
            proxy_port,
            proxy_command.as_deref(),
            language.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Reachability check execution error: {}", e))?
}

#[tauri::command]
async fn connect_telnet_session(
    app: AppHandle,
    device_state: State<'_, DeviceSessionManager>,
    session: remote::RemoteSessionConfig,
    language: Option<String>,
) -> Result<remote::TelnetConnectResult, String> {
    device_state
        .connect_telnet(app, &session, language.as_deref())
        .await
}

#[tauri::command]
async fn send_telnet_login_credential(
    device_state: State<'_, DeviceSessionManager>,
    session_id: String,
    input_text: String,
    stage: String,
    language: Option<String>,
) -> Result<remote::TelnetAuthResult, String> {
    device_state
        .send_telnet_login_credential(&session_id, &input_text, &stage, language.as_deref())
        .await
}

#[tauri::command]
fn cancel_telnet_command(
    device_state: State<'_, DeviceSessionManager>,
    session_id: String,
) -> Result<(), String> {
    if device_state.has_session(&session_id) {
        return device_state.interrupt(&session_id);
    }
    remote::cancel_telnet_command(&session_id)
}

#[tauri::command]
async fn send_telnet_input(
    device_state: State<'_, DeviceSessionManager>,
    session_id: String,
    input: String,
) -> Result<(), String> {
    if device_state.has_session(&session_id) {
        if input == "STOP_AUTO_PAGE" {
            return Ok(());
        }
        if input == "PAGER_STOP" || input == "PAGER_QUIT" {
            return device_state.quit_pager(&session_id);
        }
        if input == "\x03" {
            return device_state.interrupt(&session_id);
        }
        let active_id = device_state.get_active_cmd_id(&session_id);
        if active_id > 0 {
            let (answer_text, submit) = if input == " " || input == "AUTO_PAGE_ALL" {
                (" ".to_string(), false)
            } else if input == "\r" || input == "\r\n" || input == "\n" {
                ("\r".to_string(), false)
            } else {
                let trimmed = input.trim_end_matches(&['\r', '\n'][..]);
                (trimmed.to_string(), true)
            };
            return device_state.answer_active(&session_id, &answer_text, false, submit);
        }

        let payload = if input == " " || input == "AUTO_PAGE_ALL" {
            b" ".to_vec()
        } else if input.ends_with('\r') || input.ends_with("\r\n") {
            input.into_bytes()
        } else {
            format!("{}\r", input).into_bytes()
        };
        return device_state.send_raw(&session_id, &payload);
    }
    remote::send_telnet_input(&session_id, &input)
}

#[tauri::command]
fn close_telnet_session(
    device_state: State<'_, DeviceSessionManager>,
    session_id: String,
) -> Result<(), String> {
    device_state.close_session(&session_id);
    remote::close_telnet_session(&session_id);
    Ok(())
}

#[tauri::command]
async fn get_session_command_history(
    session: Option<remote::RemoteSessionConfig>,
) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        remote::get_session_command_history(session.as_ref())
    })
    .await
    .map_err(|e| format!("Failed to read native command history: {}", e))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
// ==========================================
pub fn run() {
    install_panic_hook();
    #[cfg(windows)]
    win_seh_logger::install(&resolve_crash_log_path());
    log_debug("[RUST RUN] Entered run()!".to_string());
    let pty_manager = PtyManager::new();
    let command_manager = CommandManager::new();
    let device_manager = DeviceSessionManager::new();
    let serial_manager = RawSerialManager::new();
    let graphical_manager = GraphicalSessionManager::new();
    let rdp_embed_manager = rdp_embed::EmbeddedRdpManager::new();
    let scheduler_manager = scheduler::SchedulerManager::new();
    let scheduler_manager_for_setup = scheduler_manager.clone();
    let remote_key_hook_manager = remote_key_hook::RemoteKeyHookManager::new();
    let x11_manager = X11ServerManager::new();

    // Sweep stale temporary SSH askpass directories & pre-warm local persistent shell + Tab completion
    std::thread::spawn(|| {
        pty::cleanup_stale_auth_dirs();
        let _ = completion::complete_input("", 0, None, None);
        remote::prewarm_persistent_local_shell(None);
    });

    let builder = tauri::Builder::default();

    // Register single-instance FIRST so secondary invocations (e.g., from external bastion launchers)
    // immediately forward argv to the primary instance and never race with other plugin initialization.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        use tauri::Manager;
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
        if let Some(bastion_state) = app.try_state::<bastion::BastionState>() {
            bastion_state.handle_incoming_argv(app, &argv, true);
        }
    }));

    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_drag::init());

    builder
        .on_window_event(|window, event| {
            use tauri::Manager;
            match event {
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                    if window.label() == "main" {
                        if let Some(wb) = window.try_state::<WindowBehaviorState>() {
                            if wb.initial_shown.load(Ordering::Relaxed) {
                                wb.capture_from_window(window);
                            }
                        }
                    }
                    if let Some(rdp_mgr) = window.try_state::<rdp_embed::EmbeddedRdpManager>() {
                        rdp_mgr.sync_owner_window_geometry(window);
                    }
                }
                tauri::WindowEvent::ScaleFactorChanged { .. }
                | tauri::WindowEvent::Focused(true) => {
                    if let Some(rdp_mgr) = window.try_state::<rdp_embed::EmbeddedRdpManager>() {
                        rdp_mgr.sync_owner_window_geometry(window);
                    }
                }
                tauri::WindowEvent::Focused(false) => {
                    if let Some(kh) = window.try_state::<remote_key_hook::RemoteKeyHookManager>() {
                        kh.release_held_keys();
                    }
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if window.label() == "main" {
                        if let Some(wb) = window.try_state::<WindowBehaviorState>() {
                            wb.capture_from_window(window);
                            wb.persist_to_disk(window.app_handle());
                            let should_hide = wb.close_to_tray.load(Ordering::Relaxed)
                                && !wb.quitting.load(Ordering::SeqCst);
                            if should_hide {
                                api.prevent_close();
                                let _ = window.hide();
                                return;
                            }
                        }
                    }
                    if let Some(rdp_mgr) = window.try_state::<rdp_embed::EmbeddedRdpManager>() {
                        rdp_mgr.close_all_on_window(window);
                    }
                    if let Some(kh) = window.try_state::<remote_key_hook::RemoteKeyHookManager>() {
                        kh.shutdown();
                    }
                    cleanup_all_runtime_processes(window.app_handle());
                }
                tauri::WindowEvent::Destroyed => {
                    if let Some(rdp_mgr) = window.try_state::<rdp_embed::EmbeddedRdpManager>() {
                        rdp_mgr.close_all_on_window(window);
                    }
                    if let Some(kh) = window.try_state::<remote_key_hook::RemoteKeyHookManager>() {
                        kh.shutdown();
                    }
                    cleanup_all_runtime_processes(window.app_handle());
                }
                _ => {}
            }
        })
        .on_page_load(|webview, payload| {
            use tauri::Manager;
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                let window = webview.window();
                let should_show = if let Some(wb) = window.try_state::<WindowBehaviorState>() {
                    !wb.initial_shown.swap(true, Ordering::SeqCst)
                } else {
                    true
                };
                if should_show {
                    let (has_pos, is_max) = window
                        .try_state::<WindowBehaviorState>()
                        .map(|wb| {
                            let max = wb.saved.lock().map(|g| g.maximized).unwrap_or(false);
                            (wb.has_saved_position.load(Ordering::Relaxed), max)
                        })
                        .unwrap_or((false, false));
                    fit_window_to_work_area(&window, !has_pos);
                    let _ = window.show();
                    if is_max {
                        let _ = window.maximize();
                    }
                    let _ = window.set_focus();
                }
            }
        })
        .setup(|app| {
            log_debug("[RUST SETUP] Entered setup hook!".to_string());
            // Pre-warm local OpenSSH version & supported algorithm capabilities asynchronously
            // so the first SSH session connect has 0ms probe overhead.
            remote::prewarm_ssh_client_capabilities();
            {
                use tauri::Manager;
                if let Some(tb) = app.try_state::<toolbox::ToolboxManager>() {
                    tb.bind_app(app.handle().clone());
                }
                if let Some(bastion_state) = app.try_state::<bastion::BastionState>() {
                    let startup_args: Vec<String> = std::env::args().collect();
                    // Both enqueue AND emit so cold-start launches succeed regardless of whether
                    // the WebView mounted before or after `.setup()`.
                    bastion_state.handle_incoming_argv(app.handle(), &startup_args, true);
                }

                // Apply initial native titlebar theme & backing color BEFORE the window is ever
                // shown (`on_page_load`) so dark themes never flash a white Win32 titlebar on launch.
                if let Some(main_win) = app.get_webview_window("main") {
                    let saved_theme_id = storage_prefs::load_portable_preferences_file(app.handle().clone())
                        .ok()
                        .flatten()
                        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                        .and_then(|v| {
                            v.get("themeId")
                                .and_then(|t| t.as_str())
                                .map(|s| s.to_string())
                        });
                    let os_lang = default_tray_language();
                    let (init_theme, init_bg) =
                        resolve_startup_window_theme(saved_theme_id.as_deref(), &os_lang);
                    if init_theme.is_some() {
                        let _ = main_win.set_theme(init_theme);
                    }
                    if let Some(bg) = init_bg {
                        let _ = main_win.set_background_color(Some(bg));
                    }
                }

                // Restore persisted main window size, position, and close-to-tray preference
                let (saved_state, has_file) = WindowBehaviorState::load_from_disk(app.handle());
                let wb_state = WindowBehaviorState {
                    saved: Mutex::new(saved_state.clone()),
                    has_saved_position: AtomicBool::new(false),
                    close_to_tray: AtomicBool::new(saved_state.close_to_tray),
                    quitting: AtomicBool::new(false),
                    initial_shown: AtomicBool::new(false),
                };

                if has_file {
                    if let Some(main_win) = app.get_webview_window("main") {
                        let _ = main_win.set_size(tauri::PhysicalSize::new(
                            saved_state.width,
                            saved_state.height,
                        ));
                        if let (Some(px), Some(py)) = (saved_state.x, saved_state.y) {
                            // Ensure saved position lands on a currently connected monitor
                            let visible_on_monitor = main_win
                                .available_monitors()
                                .ok()
                                .map(|monitors| {
                                    monitors.iter().any(|m| {
                                        let mp = m.position();
                                        let ms = m.size();
                                        let right = mp.x + ms.width as i32;
                                        let bottom = mp.y + ms.height as i32;
                                        px + 80 > mp.x && px < right - 80 && py + 60 > mp.y && py < bottom - 60
                                    })
                                })
                                .unwrap_or(false);
                            if visible_on_monitor {
                                let _ = main_win.set_position(tauri::PhysicalPosition::new(px, py));
                                wb_state.has_saved_position.store(true, Ordering::Relaxed);
                            }
                        }
                        fit_window_to_work_area(
                            &main_win.as_ref().window(),
                            !wb_state.has_saved_position.load(Ordering::Relaxed),
                        );
                    }
                }
                app.manage(wb_state);
            }
            // Explicitly set native window and taskbar icons (WM_SETICON) for release builds
            let icon_opt = app
                .default_window_icon()
                .cloned()
                .or_else(|| {
                    tauri::image::Image::from_bytes(include_bytes!("../icons/icon.ico")).ok()
                })
                .or_else(|| {
                    tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png")).ok()
                });

            if let Some(icon) = icon_opt.clone() {
                use tauri::Manager;
                for window in app.webview_windows().values() {
                    let _ = window.set_icon(icon.clone());
                }
            }

            // Disable native Windows WebView2 DevTools & browser accelerator keys immediately.
            // Because `SetAreBrowserAcceleratorKeysEnabled(false)` in WebView2 only takes effect
            // after the next navigation, we ALSO hook `ICoreWebView2Controller::add_AcceleratorKeyPressed`
            // so `Ctrl+Shift+I`, `Ctrl+Shift+J`, `F12`, `F7`, and hardware browser nav keys are
            // blocked instantaneously on initial startup (including in `tauri dev`), while still
            // letting `Ctrl+Shift+C`, `Ctrl+R`, `Ctrl+S`, `Ctrl+F`, `F3`, etc. reach JS handlers.
            #[cfg(windows)]
            {
                use tauri::Manager;
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ = main_win.with_webview(|webview| unsafe {
                        use webview2_com::AcceleratorKeyPressedEventHandler;
                        use webview2_com::Microsoft::Web::WebView2::Win32::{
                            COREWEBVIEW2_KEY_EVENT_KIND,
                            COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
                            COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
                            ICoreWebView2Settings3,
                        };
                        use windows_core::Interface;

                        unsafe extern "system" {
                            fn GetKeyState(n_virt_key: i32) -> i16;
                        }

                        let controller = webview.controller();
                        if let Ok(core) = controller.CoreWebView2() {
                            if let Ok(settings) = core.Settings() {
                                let _ = settings.SetAreDevToolsEnabled(false);
                                let _ = settings.SetIsZoomControlEnabled(false);
                                let _ = settings.SetIsStatusBarEnabled(false);
                                if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                                    let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
                                }
                            }
                        }

                        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(
                            |_sender, args| {
                                if let Some(args) = args {
                                    let mut kind = COREWEBVIEW2_KEY_EVENT_KIND(0);
                                    if args.KeyEventKind(&mut kind).is_ok()
                                        && (kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                                            || kind == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN)
                                    {
                                        let mut vk: u32 = 0;
                                        if args.VirtualKey(&mut vk).is_ok() {
                                            const VK_SHIFT: i32 = 0x10;
                                            const VK_CONTROL: i32 = 0x11;
                                            const VK_MENU: i32 = 0x12;
                                            let ctrl = (GetKeyState(VK_CONTROL) as u16 & 0x8000) != 0;
                                            let shift = (GetKeyState(VK_SHIFT) as u16 & 0x8000) != 0;
                                            let alt = (GetKeyState(VK_MENU) as u16 & 0x8000) != 0;

                                            let block_native_accel = matches!(
                                                vk,
                                                // F12 (DevTools), F7 (Caret Browsing)
                                                0x7B | 0x76
                                                // Browser Back/Forward/Refresh/Stop/Search/Favorites/Home
                                                | 0xA6..=0xAC
                                            ) || (ctrl
                                                && shift
                                                && !alt
                                                && matches!(vk, 0x49 | 0x4A)); // Ctrl+Shift+I / Ctrl+Shift+J

                                            if block_native_accel {
                                                let _ = args.SetHandled(true);
                                            }
                                        }
                                    }
                                }
                                Ok(())
                            },
                        ));
                        let mut token: i64 = 0;
                        let _ = controller.add_AcceleratorKeyPressed(&handler, &mut token);
                    });
                }
            }

            // Build system tray icon (left-click restores main window; right-click shows localized Show / Quit menu)
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
                use tauri::Manager;

                let initial_lang = app
                    .try_state::<WindowBehaviorState>()
                    .and_then(|wb| wb.saved.lock().ok().map(|g| g.language.clone()))
                    .unwrap_or_else(default_tray_language);
                let tray_menu = build_tray_menu(app.handle(), &initial_lang)?;

                let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                    .tooltip("Atermio")
                    .menu(&tray_menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app_handle, event| match event.id().as_ref() {
                        "tray_show" => {
                            if let Some(w) = app_handle.get_webview_window("main") {
                                let _ = w.unminimize();
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                        "tray_quit" => {
                            if let Some(wb) = app_handle.try_state::<WindowBehaviorState>() {
                                if let Some(w) = app_handle.get_webview_window("main") {
                                    let win = w.as_ref().window();
                                    wb.capture_from_window(&win);
                                    if let Some(rdp_mgr) =
                                        app_handle.try_state::<rdp_embed::EmbeddedRdpManager>()
                                    {
                                        rdp_mgr.close_all_on_window(&win);
                                    }
                                }
                                wb.persist_to_disk(app_handle);
                                wb.quitting.store(true, Ordering::SeqCst);
                            }
                            cleanup_all_runtime_processes(app_handle);
                            app_handle.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                        | TrayIconEvent::DoubleClick {
                            button: MouseButton::Left,
                            ..
                        } = event
                        {
                            let app_handle = tray.app_handle();
                            if let Some(w) = app_handle.get_webview_window("main") {
                                let _ = w.unminimize();
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                    });

                if let Some(icon) = icon_opt {
                    tray_builder = tray_builder.icon(icon);
                }
                let _ = tray_builder.build(app);
            }

            // Log startup info and fallback display logic
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                use tauri::Manager;
                std::thread::sleep(std::time::Duration::from_millis(500));
                if let Some(w) = handle.get_webview_window("main") {
                    if let Ok(u) = w.url() {
                        log_debug(format!("[APP STARTUP] Webview window url is: {}", u));
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(2000));
                if let Some(w) = handle.get_webview_window("main") {
                    let already_shown = handle
                        .try_state::<WindowBehaviorState>()
                        .map(|wb| wb.initial_shown.swap(true, Ordering::SeqCst))
                        .unwrap_or(false);
                    if !already_shown && !w.is_visible().unwrap_or(true) {
                        let is_max = handle
                            .try_state::<WindowBehaviorState>()
                            .map(|wb| wb.saved.lock().map(|g| g.maximized).unwrap_or(false))
                            .unwrap_or(false);
                        let _ = w.show();
                        if is_max {
                            let _ = w.maximize();
                        }
                        let _ = w.set_focus();
                    }
                }
            });
            let sched_for_setup = scheduler_manager_for_setup;
            sched_for_setup.start_background_loop(app.handle().clone());
            Ok(())
        })
        .manage(pty_manager)
        .manage(UnifiedPtyManager::new())
        .manage(command_manager)
        .manage(device_manager)
        .manage(serial_manager)
        .manage(graphical_manager)
        .manage(rdp_embed_manager)
        .manage(remote_key_hook_manager)
        .manage(x11_manager)
        .manage(mcp::InboundMcpServerManager::new())
        .manage(scheduler_manager)
        .manage(file_manager::FileManagerState::new())
        .manage(ssh_config::SshConfigWatcherState::new())
        .manage(toolbox::ToolboxManager::new())
        .manage(vault::VaultManager::new())
        .manage(recorder::SessionRecorderManager::new())
        .manage(bastion::BastionState::new())
        .invoke_handler(tauri::generate_handler![
            log_debug,
            set_close_to_tray,
            get_close_to_tray,
            storage_prefs::get_data_storage_info,
            storage_prefs::set_custom_data_directory,
            storage_prefs::save_portable_sessions_file,
            storage_prefs::load_portable_sessions_file,
            storage_prefs::save_portable_preferences_file,
            storage_prefs::load_portable_preferences_file,
            storage_prefs::save_portable_ai_config_file,
            storage_prefs::load_portable_ai_config_file,
            storage_prefs::get_portable_preferences_path,
            session_logs::pick_directory,
            set_ssh_host_key_policy,
            get_ssh_host_key_policy,
            set_tray_language,
            quit_app,
            spawn_pty,
            write_pty,
            write_pty_raw,
            set_pty_raw_mode,
            unified_pty_open_local,
            unified_pty_open_ssh,
            unified_pty_run_command,
            unified_pty_write_stdin,
            unified_pty_exec_foreground_repl,
            unified_pty_repl_execute,
            unified_pty_repl_cancel,
            unified_pty_repl_set_mode,
            unified_pty_set_repl_prefs,
            unified_pty_repl_status,
            unified_pty_live_snapshot,
            unified_pty_paste_multiline,
            unified_pty_interrupt,
            unified_pty_resize,
            unified_pty_get_alt_buffer,
            unified_pty_has_session,
            unified_pty_close,
            unified_pty_enter_native_canvas,
            unified_pty_leave_native_canvas,
            unified_pty_inject_hook,
            unified_pty_read_host_history,
            send_serial_break,
            set_serial_dtr_rts,
            resize_pty,
            close_pty,
            check_ai_intent,
            ask_ai,
            ask_ai_chat,
            resolve_copilot_tool_approval,
            resolve_copilot_cmd_approval,
            cancel_copilot_chat,
            review_command_execution,
            assess_command_risk,
            test_ai_connection,
            fetch_ai_models,
            kb::get_managed_kb_folder,
            kb::list_kb_documents,
            kb::search_kb,
            kb::pick_kb_chm_file,
            kb::import_kb_chm_file,
            kb::reindex_kb_chm,
            kb::save_managed_kb_note,
            kb::read_managed_kb_note,
            kb::delete_managed_kb_note,
            mcp::test_mcp_server,
            mcp::call_mcp_tool,
            mcp::get_inbound_mcp_status,
            mcp::configure_inbound_mcp_server,
            mcp::sync_mcp_workspace_state,
            mcp::resolve_mcp_inbound_approval,
            mcp::resolve_mcp_open_session,
            mcp::resolve_mcp_close_session,
            mcp::revoke_mcp_gui_control,
            ai::sync_global_command_allowlist,
            scheduler::sync_scheduler_state,
            scheduler::run_scheduled_task_now,
            scheduler::list_scheduled_task_runs,
            scheduler::delete_scheduled_task_runs,
            scheduler::compute_scheduled_task_auth_hash,
            scheduler::compute_scheduled_remediation_hash,
            scheduler::test_email_notification,
            scheduler::execute_proposed_remediation,
            execute_system_command,
            cancel_system_command,
            get_tab_completions,
            list_serial_ports,
            list_serial_ports_detailed,
            connect_serial_session,
            execute_session_command,
            get_session_system_metrics,
            stop_session_telemetry_only,
            stop_session_monitor,
            reconnect_ssh_session,
            reap_ssh_background_jobs,
            check_host_port_reachable,
            get_session_command_history,
            get_local_shell_context,
            spawn_interactive_command,
            prewarm_interactive_session,
            show_main_window,
            session_logs::get_default_log_dir,
            session_logs::append_session_log,
            session_logs::close_session_log,
            append_native_command_history,
            session_logs::list_session_logs,
            session_logs::list_all_session_logs,
            session_logs::read_session_log_content,
            session_logs::delete_session_log,
            session_logs::open_log_folder,
            session_logs::pick_log_directory,
            connect_telnet_session,
            send_telnet_login_credential,
            close_telnet_session,
            cancel_telnet_command,
            send_telnet_input,
            probe_switch_help,
            check_telnet_alive,
            check_ssh_alive,
            check_ssh_session_is_switch,
            check_session_alive,
            graphical::detect_graphical_protocol_clients,
            graphical::connect_vnc_session,
            graphical::vnc_pointer_event,
            graphical::vnc_key_event,
            graphical::vnc_client_cut_text,
            graphical::vnc_request_refresh,
            graphical::vnc_set_desktop_size,
            graphical::vnc_pull_frame,
            native_clipboard::read_system_clipboard_text,
            native_clipboard::write_system_clipboard_text,
            graphical::disconnect_vnc_session,
            graphical::launch_external_vnc_session,
            graphical::probe_rdp_endpoint,
            graphical::launch_rdp_session,
            graphical::generate_rdp_file_text,
            rdp_embed::connect_embedded_rdp,
            rdp_embed::update_embedded_rdp_bounds,
            rdp_embed::capture_embedded_rdp_screenshot,
            rdp_embed::send_embedded_rdp_action,
            rdp_embed::disconnect_embedded_rdp,
            rdp_embed::check_embedded_rdp_status,
            remote_key_hook::set_remote_keyboard_capture,
            set_window_fullscreen,
            graphical::probe_spice_endpoint,
            graphical::launch_spice_session,
            graphical::parse_spice_vv_content,
            graphical::generate_spice_vv_text,
            graphical::check_graphical_process_alive,
            graphical::disconnect_graphical_session,
            graphical::start_ws_tcp_bridge,
            graphical::stop_ws_tcp_bridge,
            x11::get_x11_server_status,
            x11::start_x11_server,
            x11::stop_x11_server,
            x11::x11_pointer_event,
            x11::x11_key_event,
            x11::x11_close_window,
            x11::x11_request_refresh,
            x11::x11_resize_screen,
            file_manager::list_remote_directory,
            file_manager::local_ops::list_local_directory,
            file_manager::read_remote_file,
            file_manager::write_remote_file,
            file_manager::local_ops::read_file_for_diff,
            file_manager::local_ops::apply_file_with_backup,
            file_manager::create_remote_directory,
            file_manager::create_remote_file,
            file_manager::delete_remote_item,
            file_manager::rename_remote_item,
            file_manager::local_ops::delete_local_item,
            file_manager::local_ops::rename_local_item,
            file_manager::start_file_download,
            file_manager::start_file_upload,
            file_manager::pause_file_transfer,
            file_manager::cancel_file_transfer,
            file_manager::cleanup_partial_transfer,
            file_manager::local_ops::pick_local_file_to_upload,
            file_manager::local_ops::pick_local_folder_to_upload,
            file_manager::local_ops::pick_local_save_path,
            file_manager::local_ops::save_local_text_file,
            file_manager::local_ops::save_base64_image_with_dialog,
            file_manager::local_ops::read_local_text_file,
            file_manager::local_ops::prepare_remote_file_for_drag,
            file_manager::local_ops::download_remote_file_to_temp,
            file_manager::local_ops::get_desktop_dir,
            file_manager::local_ops::open_path_in_os,
            file_manager::local_ops::read_local_file_bytes,
            file_manager::local_ops::read_local_attachment_file,
            file_manager::local_ops::extract_office_attachment_bytes,
            git_info::get_local_git_status,
            save_zmodem_file,
            ssh_config::get_default_ssh_config_path,
            ssh_config::parse_ssh_config_hosts,
            ssh_config::set_ssh_config_watch,
            ssh_config::get_ssh_config_watch_status,
            session_import::preview_third_party_import,
            session_import::resolve_third_party_import_apply,
            session_import::pick_import_paths,
            cloud_sync::cloud_sync_test_connection,
            cloud_sync::cloud_sync_fetch_metadata,
            cloud_sync::cloud_sync_upload_snapshot,
            cloud_sync::cloud_sync_download_snapshot,
            cloud_sync::cloud_sync_create_gist,
            toolbox::toolbox_get_local_ips,
            toolbox::toolbox_get_default_dir,
            toolbox::toolbox_pick_directory,
            toolbox::toolbox_list_dir_files,
            system_appearance::list_system_fonts,
            system_appearance::set_window_opacity,
            system_appearance::pick_terminal_background_image,
            system_appearance::load_terminal_background_image,
            toolbox::toolbox_get_summary,
            toolbox::toolbox_tftp_start,
            toolbox::toolbox_tftp_stop,
            toolbox::toolbox_tftp_status,
            toolbox::toolbox_http_start,
            toolbox::toolbox_http_stop,
            toolbox::toolbox_http_status,
            toolbox::toolbox_ftp_start,
            toolbox::toolbox_ftp_stop,
            toolbox::toolbox_ftp_status,
            toolbox::toolbox_syslog_start,
            toolbox::toolbox_syslog_stop,
            toolbox::toolbox_syslog_status,
            toolbox::toolbox_syslog_clear,
            toolbox::toolbox_tunnel_start,
            toolbox::toolbox_tunnel_stop,
            toolbox::toolbox_tunnel_list,
            toolbox::toolbox_probe_ports,
            toolbox::toolbox_scan_subnet,
            toolbox::toolbox_dns_lookup,
            toolbox::toolbox_http_check,
            toolbox::toolbox_inspect_ssl_cert,
            toolbox::toolbox_domain_info,
            vault::vault_get_status,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_set_master_password,
            vault::vault_disable_master_password,
            vault::vault_encrypt_secret,
            vault::vault_decrypt_secret,
            vault::vault_encrypt_batch,
            vault::vault_decrypt_batch,
            vault::vault_list_managed_keys,
            vault::vault_save_managed_key,
            vault::vault_delete_managed_key,
            vault::vault_materialize_managed_key,
            vault::vault_export_managed_keys,
            vault::vault_import_managed_keys,
            totp::totp_list_entries,
            totp::totp_save_entry,
            totp::totp_delete_entry,
            totp::totp_increment_hotp_counter,
            totp::totp_parse_uri,
            totp::totp_preview_secret,
            totp::totp_generate_codes,
            totp::totp_generate_single_code,
            totp::totp_export_portable,
            totp::totp_import_portable,
            recorder::start_session_recording,
            recorder::stop_session_recording,
            recorder::get_recording_status,
            recorder::add_recording_marker,
            recorder::suppress_recording_secret,
            recorder::record_session_chunk,
            recorder::append_recording_rrweb_events,
            recorder::read_recording_rrweb,
            recorder::list_recordings,
            recorder::read_recording_cast,
            recorder::delete_recording,
            recorder::export_recording_html,
            recorder::extract_recording_transcript,
            bastion::bastion_get_launcher_info,
            bastion::bastion_register_protocol,
            bastion::bastion_unregister_protocol,
            bastion::bastion_take_pending_launches,
            bastion::bastion_parse_external_input,
            bastion::bastion_jumpserver_test,
            bastion::bastion_jumpserver_list_assets,
            bastion::bastion_jumpserver_connect_token,
            hub::hub_check_local_runtimes,
            hub::hub_fetch_registry_sources,
            hub::hub_fetch_command_pack_urls,
            hub::hub_verify_sha256,
            hub::hub_probe_remote_host,
            updater::get_runtime_arch,
            updater::fetch_update_manifest,
            updater::download_update_installer,
            updater::get_update_download_state,
            updater::launch_update_installer
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::{
        compute_work_area_fit, is_chinese_locale_tag, parse_macos_apple_languages_first,
        resolve_startup_window_theme,
    };

    #[test]
    fn test_resolve_startup_window_theme_prevents_titlebar_flash() {
        // Fresh install: Chinese OS defaults to dark Midnight Navy; non-Chinese follows OS (None)
        assert_eq!(
            resolve_startup_window_theme(None, "zh-CN"),
            (Some(tauri::Theme::Dark), Some(tauri::window::Color(9, 13, 22, 255)))
        );
        assert_eq!(resolve_startup_window_theme(None, "en-US"), (None, None));

        // Explicit user preferences override OS default
        assert_eq!(resolve_startup_window_theme(Some("system"), "zh-CN"), (None, None));
        assert_eq!(
            resolve_startup_window_theme(Some("light"), "zh-CN"),
            (Some(tauri::Theme::Light), Some(tauri::window::Color(255, 255, 255, 255)))
        );
        assert_eq!(
            resolve_startup_window_theme(Some("dark"), "en-US"),
            (Some(tauri::Theme::Dark), Some(tauri::window::Color(24, 24, 27, 255)))
        );
        assert_eq!(
            resolve_startup_window_theme(Some("default"), "en-US"),
            (Some(tauri::Theme::Dark), Some(tauri::window::Color(9, 13, 22, 255)))
        );
    }

    #[test]
    fn test_locale_tag_detection_defaults_non_chinese_to_english() {
        for tag in ["zh", "zh-CN", "zh_CN.UTF-8", "zh-TW", "zh-HK", "zh-Hans-CN", "zh_CN:en_US"] {
            assert!(is_chinese_locale_tag(tag), "expected Chinese for {}", tag);
        }
        for tag in ["", "en", "en-US", "en_US.UTF-8", "ja_JP.UTF-8", "de-DE", "fr-FR", "C.UTF-8", "en_US:zh_CN"] {
            assert!(!is_chinese_locale_tag(tag), "expected non-Chinese for {}", tag);
        }
        assert_eq!(
            parse_macos_apple_languages_first("(\n    \"zh-Hans-CN\",\n    \"en-US\"\n)\n").as_deref(),
            Some("zh-Hans-CN")
        );
        assert_eq!(
            parse_macos_apple_languages_first("(\n    \"ja-JP\",\n    \"zh-Hans-CN\"\n)\n").as_deref(),
            Some("ja-JP")
        );
    }

    #[test]
    fn test_compute_work_area_fit_clamps_high_dpi_1080p_above_taskbar() {
        // 1920x1080 @ 150% DPI -> physical work area height = 1080 - 72 (taskbar) = 1008
        // Default 1100x720 logical -> 1650x1080 physical inner + 57px frame = 1137px outer (> 1008!)
        let (w, h, pos) = compute_work_area_fit(0, 0, 1920, 1008, 1650, 1080, 16, 57, None, true);
        assert_eq!(w, 1650);
        assert_eq!(h, 951); // 1008 - 57
        assert_eq!(pos, Some((127, 0))); // centered horizontally, y=0, outer bottom == 1008
    }

    #[test]
    fn test_compute_work_area_fit_centers_small_window_in_work_area() {
        // 1920x1080 @ 100% DPI -> work area = 1920x1032
        let (w, h, pos) = compute_work_area_fit(0, 0, 1920, 1032, 1100, 720, 16, 38, None, true);
        assert_eq!(w, 1100);
        assert_eq!(h, 720);
        assert_eq!(pos, Some((402, 137))); // outer=(1116,758) centered inside (1920,1032)
    }

    #[test]
    fn test_compute_work_area_fit_clamps_saved_position_overlapping_taskbar() {
        // Saved y=400 with outer_h=758 -> bottom=1158 > work_area height 1032
        let (w, h, pos) =
            compute_work_area_fit(0, 0, 1920, 1032, 1100, 720, 16, 38, Some((200, 400)), false);
        assert_eq!(w, 1100);
        assert_eq!(h, 720);
        assert_eq!(pos, Some((200, 274))); // 1032 - 758 = 274
    }
}

