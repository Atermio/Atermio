pub mod ai;
pub mod bastion;
pub mod cloud_sync;
pub mod completion;
pub mod device;
pub mod file_manager;
pub mod graphical;
pub mod hub;
pub mod kb;
pub mod mcp;
pub mod privacy;
pub mod pty;
pub mod pty_shell;
pub mod rdp_embed;
pub mod recorder;
pub mod remote;
pub mod repl_dialect;
pub mod session_import;
pub mod ssh_config;
pub mod toolbox;
pub mod totp;
pub mod vault;
pub mod x11;

use ai::{
    AiAttachmentPayload, AiChatMessage, AiChatResponse, AiEngine, AiSuggestion, ExecutionReview,
    RiskLevel,
};
use device::{DeviceSessionManager, RawSerialManager, SerialOpenConfig};
use graphical::GraphicalSessionManager;
use pty::{PtyManager, SpawnPtyOptions};
use pty_shell::{UnifiedPtyManager, UnifiedSessionInfo};
use serde::{Deserialize, Serialize};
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

#[tauri::command]
fn log_debug(msg: String) {
    #[cfg(debug_assertions)]
    {
        use std::io::Write;
        let path = std::env::temp_dir().join("aiterminal_debug.log");
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "{}", msg);
        }
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = msg;
    }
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
fn save_zmodem_file(
    filename: String,
    data: Vec<u8>,
    target_dir: Option<String>,
) -> Result<String, String> {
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
            base.join("Documents").join("AITerminal").join("downloads")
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
) -> (String, Vec<String>, Vec<(String, String)>, Option<std::path::PathBuf>) {
    let host = sess.host.clone().unwrap_or_else(|| "127.0.0.1".to_string());
    let port = sess.port.unwrap_or(22);
    let target = match sess.user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => format!("{}@{}", u, host),
        None => host.clone(),
    };

    #[cfg(target_os = "windows")]
    let null_host = "NUL";
    #[cfg(not(target_os = "windows"))]
    let null_host = "/dev/null";

    let mut envs: Vec<(String, String)> = vec![
        ("TERM".to_string(), "xterm-256color".to_string()),
        ("COLORTERM".to_string(), "truecolor".to_string()),
        ("CLICOLOR".to_string(), "1".to_string()),
    ];

    let mut args: Vec<String> = vec![
        "-tt".into(),
        "-p".into(),
        port.to_string(),
        "-o".into(),
        "StrictHostKeyChecking=no".into(),
        "-o".into(),
        format!("UserKnownHostsFile={}", null_host),
        "-o".into(),
        "LogLevel=ERROR".into(),
        "-o".into(),
        "ConnectTimeout=10".into(),
        "-o".into(),
        "ServerAliveInterval=15".into(),
        "-o".into(),
        "GSSAPIAuthentication=no".into(),
        "-o".into(),
        "AddressFamily=inet".into(),
        "-o".into(),
        "NumberOfPasswordPrompts=3".into(),
        "-o".into(),
        "TCPKeepAlive=yes".into(),
        "-o".into(),
        "IPQoS=lowdelay".into(),
        "-o".into(),
        "Compression=no".into(),
        "-o".into(),
        "CanonicalizeHostname=no".into(),
        "-o".into(),
        "CheckHostIP=no".into(),
    ];
    let algo_args = remote::get_ssh_algorithm_args(sess.ssh_algorithms.as_deref());
    for arg in algo_args {
        args.push(arg);
    }
    if sess.key_path.is_some() {
        args.push("-o".into());
        args.push("PreferredAuthentications=publickey,keyboard-interactive,password".into());
    } else if sess.password.is_some() {
        args.push("-o".into());
        args.push("PreferredAuthentications=password,keyboard-interactive".into());
    }
    if let Some(j) = sess.jump_host.as_deref().map(str::trim).filter(|j| !j.is_empty()) {
        args.push("-J".into());
        args.push(j.to_string());
    } else if let Some(pc) = sess
        .proxy_command
        .as_deref()
        .map(str::trim)
        .filter(|pc| !pc.is_empty() && !pc.eq_ignore_ascii_case("none"))
    {
        args.push("-o".into());
        args.push(format!("ProxyCommand={}", pc));
    }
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
    if let Some(pass) = sess.password.as_deref().filter(|p| !p.is_empty()) {
        if let Some((script_path, auth_dir)) = remote::create_ssh_askpass_dir(pass, "pty") {
            envs.push(("SSH_ASKPASS".into(), script_path.to_string_lossy().to_string()));
            envs.push(("SSH_ASKPASS_REQUIRE".into(), "prefer".into()));
            if resolved_x11_display.is_none() {
                envs.push(("DISPLAY".into(), "1".into()));
            }
            cleanup = Some(auth_dir);
        }
    }
    if let Some(disp) = resolved_x11_display {
        envs.push(("DISPLAY".into(), disp));
    }

    args.push(target);
    if !remote_cmd.trim().is_empty() {
        args.push(remote_cmd.to_string());
    }

    (resolve_ssh_binary(), args, envs, cleanup)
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
        if session.x11_forwarding == Some(true) {
            let _ = x11::ensure_x11_display_for_ssh(&app, x11_state.inner());
        }
        let (prog, args, envs, cleanup) = build_ssh_pty_args_and_envs(
            &session,
            "export PS1='' PS2='' PROMPT_COMMAND='' LINES=24 COLUMNS=80 TERM=xterm-256color VIMINIT='set t_RV= timeoutlen=100 ttimeoutlen=10'; stty -echo 2>/dev/null; if [ -x /bin/bash ]; then exec /bin/bash --norc --noprofile -s; elif command -v bash >/dev/null 2>&1; then exec bash --norc --noprofile -s; else exec sh -s; fi",
        );
        state.prewarm_ssh_pty(app, session.id, prog, args, envs, cleanup);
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
        return state.spawn_program(app, id, cols, rows, program, args, envs, None, None);
    }

    if let Some(sess) = session.filter(|s| s.session_type == "ssh") {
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

        // Acquire warmed SSH PTY channel if available for instant startup
        // Isolation: do not reuse warmed channel for login shells or nested ssh/telnet/su sessions; create dedicated clean channel
        if !trimmed_cmd.is_empty() && !is_nested_session && state.try_claim_standby_pty(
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
                let (prog, args, envs, cleanup) = build_ssh_pty_args_and_envs(
                    &sess_prewarm,
                    "export PS1='' PS2='' PROMPT_COMMAND='' LINES=24 COLUMNS=80 TERM=xterm-256color VIMINIT='set t_RV= timeoutlen=100 ttimeoutlen=10'; stty -echo 2>/dev/null; if [ -x /bin/bash ]; then exec /bin/bash --norc --noprofile -s; elif command -v bash >/dev/null 2>&1; then exec bash --norc --noprofile -s; else exec sh -s; fi",
                );
                state_prewarm.prewarm_ssh_pty(app_prewarm, sess_prewarm.id, prog, args, envs, cleanup);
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
                if !trimmed_cmd.contains("StrictHostKeyChecking") {
                    fast_opts.push_str(" -o StrictHostKeyChecking=no");
                }
                if !trimmed_cmd.contains("UserKnownHostsFile") {
                    fast_opts.push_str(" -o UserKnownHostsFile=/dev/null");
                }
                if !trimmed_cmd.contains("LogLevel") {
                    fast_opts.push_str(" -o LogLevel=ERROR");
                }
                if !trimmed_cmd.contains("GSSAPIAuthentication") {
                    fast_opts.push_str(" -o GSSAPIAuthentication=no");
                }
                if !trimmed_cmd.contains("AddressFamily") {
                    fast_opts.push_str(" -o AddressFamily=inet");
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
        let (program, args, envs, cleanup) = build_ssh_pty_args_and_envs(&resolved_sess, &remote_cmd);
        return state.spawn_program(app, id, cols, rows, program, args, envs, None, cleanup);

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

    state.spawn_program(app, id, cols, rows, program, args, envs, local_cwd, None)
}

/// Displays main window after first frame renders to eliminate startup flicker
#[tauri::command]
fn show_main_window(app: AppHandle) {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.center();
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

fn default_tray_language() -> String {
    "zh-CN".to_string()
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
    let is_en = language.trim().to_lowercase().starts_with("en");
    let show_label = if is_en { "Show AITerminal" } else { "显示主窗口" };
    let quit_label = if is_en { "Quit AITerminal" } else { "退出 AITerminal" };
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
            .unwrap_or_else(|_| std::env::temp_dir().join("aiterminal"));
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
            let mut guard = self.saved.lock().unwrap();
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
        if window.is_minimized().unwrap_or(false) {
            return;
        }
        let is_max = window.is_maximized().unwrap_or(false);
        let mut guard = self.saved.lock().unwrap();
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
fn get_close_to_tray(state: tauri::State<'_, WindowBehaviorState>) -> bool {
    state.close_to_tray.load(Ordering::Relaxed)
}

#[tauri::command]
fn set_tray_language(
    app: AppHandle,
    state: tauri::State<'_, WindowBehaviorState>,
    language: String,
) -> Result<(), String> {
    {
        let mut guard = state.saved.lock().unwrap();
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

#[tauri::command]
fn quit_app(app: AppHandle, state: tauri::State<'_, WindowBehaviorState>) {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("main") {
        let win = w.as_ref().window();
        state.capture_from_window(&win);
        if let Some(rdp_mgr) = app.try_state::<rdp_embed::EmbeddedRdpManager>() {
            rdp_mgr.close_all_on_window(&win);
        }
    }
    state.persist_to_disk(&app);
    if let Some(tb_mgr) = app.try_state::<toolbox::ToolboxManager>() {
        tb_mgr.stop_all();
    }
    if let Some(upty_mgr) = app.try_state::<UnifiedPtyManager>() {
        upty_mgr.close_all();
    }
    state.quitting.store(true, Ordering::SeqCst);
    app.exit(0);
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
}

#[tauri::command]
fn get_local_shell_context() -> LocalShellContext {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();

    let cwd = std::env::current_dir()
        .ok()
        .and_then(|p| p.to_str().map(|s| s.to_string()))
        .map(|s| {
            // Strip Windows verbatim path prefix if present
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
        })
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if !home.is_empty() {
                home.clone()
            } else {
                "~".to_string()
            }
        });

    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_default();

    let hostname = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();

    LocalShellContext {
        cwd,
        user,
        hostname,
        home,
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
                let cursor = cursor_pos.min(input_clone.len());
                let before_cursor = &input_clone[..cursor];
                let replace_start = before_cursor.rfind(' ').map(|idx| idx + 1).unwrap_or(0);
                let raw_token = &before_cursor[replace_start..];

                let help_output = match remote::probe_switch_help(&sess_id, before_cursor) {
                    Ok(out) => out,
                    Err(_) => {
                        return completion::TabCompletionResult {
                            token: raw_token.to_string(),
                            replace_start,
                            replace_end: before_cursor.len(),
                            candidates: Vec::new(),
                        };
                    }
                };

                let candidates = crate::device::manager::parse_switch_help_candidates(&help_output, raw_token);
                completion::TabCompletionResult {
                    token: raw_token.to_string(),
                    replace_start,
                    replace_end: before_cursor.len(),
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
) -> Result<String, String> {
    if device_state.has_session(&session_id) {
        let state_inner = state.inner().clone();
        let exec_id_for_cancel = execution_id.clone().unwrap_or_default();
        let out = device_state
            .probe_help(
                Some(&app),
                &session_id,
                &current_input,
                execution_id.as_deref(),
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
    tokio::task::spawn_blocking(move || {
        remote::probe_switch_help(&session_id, &current_input)
    })
    .await
    .map_err(|e| format!("Switch help probe task failed: {}", e))?
}

#[tauri::command]
fn check_telnet_alive(device_state: State<'_, DeviceSessionManager>, session_id: String) -> bool {
    if device_state.has_session(&session_id) {
        return device_state.is_alive(&session_id);
    }
    remote::check_telnet_session_alive(&session_id)
}

#[tauri::command]
fn check_ssh_alive(session_id: String) -> bool {
    remote::check_ssh_session_alive(&session_id)
}

#[tauri::command]
fn check_ssh_session_is_switch(session_id: String) -> bool {
    remote::is_ssh_session_switch(&session_id)
}

#[tauri::command]
fn check_session_alive(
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
    Ok(remote::get_local_system_metrics())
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
    unified_pty_state.close_session(&session_id);
    pty_state.close_standby(&session_id);
    let _ = pty_state.close(&format!("native-pty-{}", session_id));
    serial_state.close(&format!("native-pty-{}", session_id));
    device_state.close_session(&session_id);
    remote::close_telnet_session(&session_id);
    graphical_state.close_all_for_session(&session_id);
    close_session_log_internal(&session_id);
    Ok(())
}

#[tauri::command]
fn close_session_log(session_id: String) -> Result<(), String> {
    close_session_log_internal(&session_id);
    Ok(())
}

fn close_session_log_internal(session_id: &str) {
    let mut guard = SESSION_LOG_FILES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_mut() {
        map.remove(session_id);
    }
}

#[tauri::command]
async fn append_native_command_history(
    session: Option<remote::RemoteSessionConfig>,
    command: String,
) -> Result<(), String> {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.contains("__AITERMINAL_") {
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
    language: Option<String>,
) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        remote::check_host_port_reachable(
            &host,
            port,
            timeout_ms,
            jump_host.as_deref(),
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
// Session log persistent storage and management
// ==========================================

#[derive(Debug, Serialize, Deserialize)]
pub struct LogFileInfo {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_ts: u64,
}

fn sanitize_log_filename(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' })
        .collect()
}

fn epoch_secs_to_datetime_str(secs: u64) -> (String, String) {
    let days = secs / 86400;
    let rem_secs = secs % 86400;
    let hours = rem_secs / 3600;
    let minutes = (rem_secs % 3600) / 60;
    let seconds = rem_secs % 60;

    let z = days as i64 + 719468;
    let era = (if z >= 0 { z } else { z - 146096 }) / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };

    let date_str = format!("{:04}-{:02}-{:02}", y, m, d);
    let time_str = format!("{:02}:{:02}:{:02}", hours, minutes, seconds);
    (date_str, time_str)
}

fn resolve_log_dir(custom_dir: Option<String>) -> Result<std::path::PathBuf, String> {
    if let Some(d) = custom_dir.filter(|s| !s.trim().is_empty()) {
        Ok(std::path::PathBuf::from(d.trim()))
    } else {
        #[cfg(target_os = "windows")]
        let base = std::env::var("USERPROFILE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        #[cfg(not(target_os = "windows"))]
        let base = std::env::var("HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        Ok(base.join("Documents").join("AITerminal").join("logs"))
    }
}

static SESSION_LOG_FILES: std::sync::Mutex<Option<std::collections::HashMap<String, String>>> =
    std::sync::Mutex::new(None);

#[tauri::command]
fn get_default_log_dir() -> Result<String, String> {
    resolve_log_dir(None).map(|p| p.to_string_lossy().to_string())
}

/// Strips ANSI escape sequences (CSI, OSC, 2-char escapes) and control characters
/// from terminal output while preserving standard whitespace, tabs, newlines and UTF-8 characters.
/// Returns true when `[` at `bracket_idx` is immediately preceded by a literal escape notation
/// in source code / Python repr / shell commands (e.g. `\x1b[`, `\033[`, `\e[`, `\u001b[`, `^[`),
/// so orphaned-CSI cleanup never corrupts printable escape-string literals.
fn is_literal_escape_notation_before(bytes: &[u8], bracket_idx: usize) -> bool {
    let prefix = &bytes[..bracket_idx];
    prefix.ends_with(b"\\x1b")
        || prefix.ends_with(b"\\x1B")
        || prefix.ends_with(b"\\033")
        || prefix.ends_with(b"\\e")
        || prefix.ends_with(b"\\u001b")
        || prefix.ends_with(b"\\u001B")
        || prefix.ends_with(b"^[")
}

pub fn strip_ansi_and_control_chars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        let b = bytes[i];

        // 1. Check for ESC (0x1b / 27) sequences
        if b == 0x1b {
            i += 1;
            if i >= len {
                break;
            }
            match bytes[i] {
                // CSI: ESC [ ... (terminates on byte 0x40..=0x7E, like 'm', 'K', 'H', 'J', etc., or '=')
                b'[' => {
                    i += 1;
                    while i < len {
                        let c = bytes[i];
                        if (0x40..=0x7E).contains(&c) || c == b'=' {
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                }
                // OSC: ESC ] ... (terminates on BEL (0x07) or ST (ESC \))
                b']' => {
                    i += 1;
                    while i < len {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < len && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                // 2-character escape sequences (e.g. ESC ( B, ESC ) 0, ESC # 8, ESC % G)
                b'(' | b')' | b'*' | b'+' | b'-' | b'.' | b'/' | b'#' | b'%' => {
                    i += 2;
                }
                // Single-character ESC codes (ESC =, ESC >, ESC M, ESC 7, ESC 8, etc.)
                _ => {
                    i += 1;
                }
            }
            continue;
        }

        // 2. Control characters: keep only '\n' (0x0A) and '\t' (0x09)
        // Skip null (0x00), bell (0x07), backspace (0x08), vertical tab (0x0B), form feed (0x0C), carriage return (0x0D), DEL (0x7F)
        if b < 0x20 {
            if b == b'\n' {
                out.push('\n');
            } else if b == b'\t' {
                out.push('\t');
            }
            i += 1;
            continue;
        } else if b == 0x7F {
            // DEL
            i += 1;
            continue;
        }

        // 2.1 Corrupted CSI sequence where ESC became '0' (e.g. 0[0m, 0[1m, 0[01;34m, 0[K, 0[H, 0[2J, 0[?25h, 0[?2004l)
        // Guard against stripping normal indexed expressions or tags like `10[MCP]` or `arr0[foo]`.
        if b == b'0' && i + 1 < len && bytes[i + 1] == b'[' && !is_literal_escape_notation_before(bytes, i + 1) {
            let mut j = i + 2;
            let has_q = j < len && bytes[j] == b'?';
            if has_q {
                j += 1;
            }
            let digit_start = j;
            while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                j += 1;
            }
            let has_digits = j > digit_start;
            let followed_by_word_or_close = j + 1 < len
                && (bytes[j + 1].is_ascii_alphanumeric() || bytes[j + 1] == b'_' || bytes[j + 1] == b']');
            if j < len
                && ((has_digits && (0x40..=0x7E).contains(&bytes[j]))
                    || (has_q && has_digits && (matches!(bytes[j], b'h' | b'l') || bytes[j] == b'='))
                    || (!has_q
                        && !has_digits
                        && matches!(bytes[j], b'm' | b'K' | b'H' | b'J')
                        && !followed_by_word_or_close))
                && !(j + 1 < len && bytes[j + 1] == b']')
            {
                i = j + 1;
                continue;
            }
        }

        // 2.2 Orphaned unescaped CSI sequences (e.g. [0m, [1m, [01;34m, [2J, bare [K/[H)
        // Preserve normal bracketed tags (`[MCP]`, `[AI PROMPT]`, `[Hello]`, `[mysql]`, `[==== 100%]`).
        if b == b'[' && !is_literal_escape_notation_before(bytes, i) {
            let mut j = i + 1;
            let has_q = j < len && bytes[j] == b'?';
            if has_q {
                j += 1;
            }
            let digit_start = j;
            while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                j += 1;
            }
            let has_digits = j > digit_start;
            let followed_by_word_or_close = j + 1 < len
                && (bytes[j + 1].is_ascii_alphanumeric() || bytes[j + 1] == b']');
            if j < len
                && ((has_digits && matches!(bytes[j], b'm' | b'K' | b'H' | b'J'))
                    || (has_q && has_digits && matches!(bytes[j], b'h' | b'l'))
                    || (!has_q
                        && !has_digits
                        && matches!(bytes[j], b'K' | b'H' | b'J')
                        && !followed_by_word_or_close))
                && !(j + 1 < len && bytes[j + 1] == b']')
            {
                i = j + 1;
                continue;
            }
        }

        // 3. Normal UTF-8 codepoint
        let ch_len = if (b & 0x80) == 0 {
            1
        } else if (b & 0xE0) == 0xC0 {
            2
        } else if (b & 0xF0) == 0xE0 {
            3
        } else if (b & 0xF8) == 0xF0 {
            4
        } else {
            1
        };

        if i + ch_len <= len {
            if let Ok(s) = std::str::from_utf8(&bytes[i..i + ch_len]) {
                out.push_str(s);
            }
            i += ch_len;
        } else {
            i += 1;
        }
    }

    // 4. Secondary pass: strip any orphaned unescaped CSI sequences (e.g. [0m, [01;34m, [1m, [K, [H, [2J, [?25h, [?2004l, [?1h=)
    // that might have lost their initial ESC byte or were generated by fragmented stream chunks.
    // IMPORTANT: Operate on raw UTF-8 byte buffer (`Vec<u8>`) rather than `out_bytes[j] as char`,
    // otherwise multi-byte UTF-8 characters (e.g. Chinese) get corrupted into Latin-1 mojibake!
    let mut cleaned_bytes: Vec<u8> = Vec::with_capacity(out.len());
    let out_bytes = out.as_bytes();
    let out_len = out_bytes.len();
    let mut j = 0;
    while j < out_len {
        if out_bytes[j] == b'[' && !is_literal_escape_notation_before(out_bytes, j) {
            let mut k = j + 1;
            let has_q = k < out_len && out_bytes[k] == b'?';
            if has_q {
                k += 1;
            }
            while k < out_len && (out_bytes[k].is_ascii_digit() || out_bytes[k] == b';') {
                k += 1;
            }
            let followed_by_close_bracket = k + 1 < out_len && out_bytes[k + 1] == b']';
            if k < out_len && !followed_by_close_bracket && (
                (out_bytes[k] == b'm' && (k > j + 1 || k + 1 == out_len || !out_bytes[k + 1].is_ascii_alphanumeric()))
                || ((out_bytes[k] == b'K' || out_bytes[k] == b'H' || out_bytes[k] == b'J')
                    && (k > j + 1 || k + 1 == out_len || !out_bytes[k + 1].is_ascii_alphanumeric()))
                || (has_q && (out_bytes[k] == b'h' || out_bytes[k] == b'l' || out_bytes[k] == b'=') && k > j + 2)
            ) {
                // Consume the terminating sequence byte (`m`/`K`/`H`/`J`/`h`/`l`/`=`)
                j = k + 1;
                continue;
            }
        }
        cleaned_bytes.push(out_bytes[j]);
        j += 1;
    }
    let cleaned_orphans = String::from_utf8_lossy(&cleaned_bytes);

    // Collapse excessive consecutive blank lines produced by full screen redraws (e.g. top/htop/clear)
    let mut cleaned_lines = Vec::new();
    let mut consecutive_empty = 0;
    for line in cleaned_orphans.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            consecutive_empty += 1;
            if consecutive_empty <= 1 {
                cleaned_lines.push("");
            }
        } else {
            consecutive_empty = 0;
            cleaned_lines.push(line);
        }
    }
    cleaned_lines.join("\n")
}

#[tauri::command]
fn append_session_log(
    session_id: String,
    session_name: String,
    host: Option<String>,
    custom_dir: Option<String>,
    content: String,
) -> Result<(), String> {
    if content.is_empty() {
        return Ok(());
    }

    let cleaned_content = strip_ansi_and_control_chars(&content);
    if cleaned_content.trim().is_empty() {
        return Ok(());
    }

    let log_dir = resolve_log_dir(custom_dir)?;
    std::fs::create_dir_all(&log_dir).map_err(|e| format!("Failed to create log directory: {}", e))?;

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let (date_str, time_str) = epoch_secs_to_datetime_str(now_secs);

    // Each session has its own independent log file based on session_id
    // Commands within session lifetime append to dedicated file; new sessions create new log files
    let filename = {
        let mut guard = SESSION_LOG_FILES.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(std::collections::HashMap::new);
        if let Some(existing) = map.get(&session_id) {
            existing.clone()
        } else {
            let time_file_str = time_str.replace(':', "-");
            let clean_target = host.as_deref().unwrap_or(&session_name);
            let clean_name = sanitize_log_filename(clean_target);
            let candidate = format!("{}_{}_{}.log", clean_name, date_str, time_file_str);
            let final_name = if log_dir.join(&candidate).exists() {
                let short_id: String = session_id
                    .chars()
                    .filter(|c| c.is_alphanumeric())
                    .take(6)
                    .collect();
                format!("{}_{}_{}_{}.log", clean_name, date_str, time_file_str, short_id)
            } else {
                candidate
            };
            map.insert(session_id.clone(), final_name.clone());
            final_name
        }
    };
    let file_path = log_dir.join(&filename);

    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path)
        .map_err(|e| format!("Failed to open log file: {}", e))?;

    use std::io::Write;
    let trimmed = cleaned_content.trim_start();
    let has_timestamp = trimmed.starts_with('[') && trimmed.len() > 9 && trimmed[1..9].chars().all(|c| c.is_ascii_digit() || c == ':');
    let formatted_chunk = if has_timestamp {
        format!("{}\n", cleaned_content.trim_end())
    } else {
        format!("[{}] {}\n", time_str, cleaned_content.trim_end())
    };

    file.write_all(formatted_chunk.as_bytes())
        .map_err(|e| format!("Failed to write log file: {}", e))?;
    Ok(())
}

#[tauri::command]
fn list_session_logs(
    session_id: String,
    session_name: String,
    host: Option<String>,
    custom_dir: Option<String>,
) -> Result<Vec<LogFileInfo>, String> {
    let log_dir = resolve_log_dir(custom_dir)?;
    if !log_dir.is_dir() {
        return Ok(Vec::new());
    }
    let clean_target = host.as_deref().unwrap_or(&session_name);
    let target_prefix = sanitize_log_filename(clean_target).to_lowercase();
    let name_prefix = sanitize_log_filename(&session_name).to_lowercase();
    let id_clean = sanitize_log_filename(&session_id).to_lowercase();

    // Check if session is local terminal
    let is_local_session = host.as_deref().map(|h| h.trim().is_empty()).unwrap_or(true)
        && (name_prefix.contains("local")
            || name_prefix.contains("本地")
            || name_prefix.contains("powershell")
            || id_clean.contains("local"));

    let mut logs = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&log_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let fname = path.file_name().unwrap_or_default().to_string_lossy().to_string();
                let lower_name = fname.to_lowercase();
                if lower_name.ends_with(".log") {
                    let is_match = lower_name.starts_with(&target_prefix)
                        || lower_name.starts_with(&name_prefix)
                        || lower_name.contains(&id_clean)
                        || (is_local_session && (lower_name.contains("本地") || lower_name.contains("local") || lower_name.contains("powershell")));
                    if is_match {
                        let metadata = entry.metadata().ok();
                        let size_bytes = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
                        let modified_ts = metadata
                            .and_then(|m| m.modified().ok())
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        logs.push(LogFileInfo {
                            name: fname,
                            path: path.to_string_lossy().to_string(),
                            size_bytes,
                            modified_ts,
                        });
                    }
                }
            }
        }
    }
    logs.sort_by(|a, b| b.modified_ts.cmp(&a.modified_ts));
    Ok(logs)
}

#[tauri::command]
fn list_all_session_logs(custom_dir: Option<String>) -> Result<Vec<LogFileInfo>, String> {
    let log_dir = resolve_log_dir(custom_dir)?;
    if !log_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut logs = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&log_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let fname = path.file_name().unwrap_or_default().to_string_lossy().to_string();
                let lower_name = fname.to_lowercase();
                if lower_name.ends_with(".log") {
                    let metadata = entry.metadata().ok();
                    let size_bytes = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
                    let modified_ts = metadata
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    logs.push(LogFileInfo {
                        name: fname,
                        path: path.to_string_lossy().to_string(),
                        size_bytes,
                        modified_ts,
                    });
                }
            }
        }
    }
    logs.sort_by(|a, b| b.modified_ts.cmp(&a.modified_ts));
    Ok(logs)
}

#[tauri::command]
fn read_session_log_content(path: String, max_bytes: Option<usize>) -> Result<String, String> {
    let p = std::path::Path::new(&path);
    if !p.is_file() {
        return Err("Log file does not exist".to_string());
    }
    let mut file = std::fs::File::open(p).map_err(|e| format!("Failed to open log file: {}", e))?;
    use std::io::Read;
    let limit = max_bytes.unwrap_or(2 * 1024 * 1024);
    let mut buf = Vec::new();
    let _ = (&mut file).take(limit as u64).read_to_end(&mut buf);
    let raw_text = String::from_utf8_lossy(&buf).to_string();
    Ok(strip_ansi_and_control_chars(&raw_text))
}

#[tauri::command]
fn delete_session_log(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if p.is_file() {
        std::fs::remove_file(p).map_err(|e| format!("Failed to delete log file: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
fn open_log_folder(path: Option<String>) -> Result<(), String> {
    let target_dir = resolve_log_dir(path)?;
    std::fs::create_dir_all(&target_dir).map_err(|e| format!("Failed to create log directory: {}", e))?;
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer.exe")
            .arg(&target_dir)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(&target_dir).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(&target_dir).spawn();
    }
    Ok(())
}

#[tauri::command]
fn pick_log_directory() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let ps_cmd = r#"
Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = "Select AITerminal Session Log Directory"
if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $d.SelectedPath
}
"#;
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", ps_cmd])
            .output()
            .map_err(|e| format!("Failed to open directory picker: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() && std::path::Path::new(&res).is_dir() {
            return Ok(Some(res));
        }
        return Ok(None);
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

pub fn run() {
    log_debug("[RUST RUN] Entered run()!".to_string());
    let pty_manager = PtyManager::new();
    let command_manager = CommandManager::new();
    let device_manager = DeviceSessionManager::new();
    let serial_manager = RawSerialManager::new();
    let graphical_manager = GraphicalSessionManager::new();
    let rdp_embed_manager = rdp_embed::EmbeddedRdpManager::new();
    let x11_manager = X11ServerManager::new();

    // Sweep stale temporary SSH askpass directories & pre-warm local persistent shell + Tab completion
    std::thread::spawn(|| {
        pty::cleanup_stale_auth_dirs();
        let _ = completion::complete_input("", 0, None, None);
        remote::prewarm_persistent_local_shell(None);
    });

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_drag::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        use tauri::Manager;
        if let Some(bastion_state) = app.try_state::<bastion::BastionState>() {
            bastion_state.handle_incoming_argv(app, &argv, true);
        }
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }));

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
                    if let Some(tb_mgr) = window.try_state::<toolbox::ToolboxManager>() {
                        tb_mgr.stop_all();
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    if let Some(rdp_mgr) = window.try_state::<rdp_embed::EmbeddedRdpManager>() {
                        rdp_mgr.close_all_on_window(window);
                    }
                    if let Some(tb_mgr) = window.try_state::<toolbox::ToolboxManager>() {
                        tb_mgr.stop_all();
                    }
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
                    if !has_pos {
                        let _ = window.center();
                    }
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
            {
                use tauri::Manager;
                if let Some(tb) = app.try_state::<toolbox::ToolboxManager>() {
                    tb.bind_app(app.handle().clone());
                }
                if let Some(bastion_state) = app.try_state::<bastion::BastionState>() {
                    let startup_args: Vec<String> = std::env::args().collect();
                    bastion_state.handle_incoming_argv(app.handle(), &startup_args, false);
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
                    .tooltip("AITerminal")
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
                            if let Some(tb_mgr) =
                                app_handle.try_state::<toolbox::ToolboxManager>()
                            {
                                tb_mgr.stop_all();
                            }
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
            Ok(())
        })
        .manage(pty_manager)
        .manage(UnifiedPtyManager::new())
        .manage(command_manager)
        .manage(device_manager)
        .manage(serial_manager)
        .manage(graphical_manager)
        .manage(rdp_embed_manager)
        .manage(x11_manager)
        .manage(mcp::InboundMcpServerManager::new())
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
            set_tray_language,
            quit_app,
            spawn_pty,
            write_pty,
            write_pty_raw,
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
            execute_system_command,
            cancel_system_command,
            get_tab_completions,
            list_serial_ports,
            list_serial_ports_detailed,
            connect_serial_session,
            execute_session_command,
            get_session_system_metrics,
            stop_session_monitor,
            reconnect_ssh_session,
            reap_ssh_background_jobs,
            check_host_port_reachable,
            get_session_command_history,
            get_local_shell_context,
            spawn_interactive_command,
            prewarm_interactive_session,
            show_main_window,
            get_default_log_dir,
            append_session_log,
            close_session_log,
            append_native_command_history,
            list_session_logs,
            list_all_session_logs,
            read_session_log_content,
            delete_session_log,
            open_log_folder,
            pick_log_directory,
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
            graphical::disconnect_vnc_session,
            graphical::launch_external_vnc_session,
            graphical::probe_rdp_endpoint,
            graphical::launch_rdp_session,
            graphical::generate_rdp_file_text,
            rdp_embed::connect_embedded_rdp,
            rdp_embed::update_embedded_rdp_bounds,
            rdp_embed::capture_embedded_rdp_screenshot,
            rdp_embed::disconnect_embedded_rdp,
            rdp_embed::check_embedded_rdp_status,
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
            file_manager::list_local_directory,
            file_manager::read_remote_file,
            file_manager::write_remote_file,
            file_manager::read_file_for_diff,
            file_manager::apply_file_with_backup,
            file_manager::create_remote_directory,
            file_manager::create_remote_file,
            file_manager::delete_remote_item,
            file_manager::rename_remote_item,
            file_manager::delete_local_item,
            file_manager::rename_local_item,
            file_manager::start_file_download,
            file_manager::start_file_upload,
            file_manager::pause_file_transfer,
            file_manager::cancel_file_transfer,
            file_manager::pick_local_file_to_upload,
            file_manager::pick_local_folder_to_upload,
            file_manager::pick_local_save_path,
            file_manager::save_local_text_file,
            file_manager::save_base64_image_with_dialog,
            file_manager::read_local_text_file,
            file_manager::prepare_remote_file_for_drag,
            file_manager::download_remote_file_to_temp,
            file_manager::get_desktop_dir,
            file_manager::open_path_in_os,
            file_manager::read_local_file_bytes,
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
            hub::hub_probe_remote_host
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod lib_tests {
    use super::*;

    #[test]
    fn test_strip_ansi_preserves_utf8_chinese_idempotently() {
        let sample = "[08:21:19] $ grep -Ec '(vmx|svm)' /proc/cpuinfo # 大于 0 才行\n\x1b[32m测试通过\x1b[0m\n[01;34morphaned_csi[0m";
        let once = strip_ansi_and_control_chars(sample);
        assert!(once.contains("# 大于 0 才行"), "once={}", once);
        assert!(once.contains("测试通过"), "once={}", once);
        assert!(once.contains("orphaned_csi"), "once={}", once);
        assert!(!once.contains("[0m"), "once={}", once);
        // Repeated pass (append_session_log + read_session_log_content) must stay identical
        let twice = strip_ansi_and_control_chars(&once);
        assert_eq!(once, twice);
    }

    #[test]
    fn test_strip_ansi_preserves_literal_escape_text_and_brackets() {
        let sample = r"HEAD= b'\x1b[?1h\x1b=\x1b[?25l\x1b[H\x1b[2J\x1b[0m'
printf '\033[38;5;82m%s\033[0m\n' 'OK'
[10m] task completed in [5h] with [2l] retries";
        let out = strip_ansi_and_control_chars(sample);
        assert!(out.contains(r"\x1b[?1h\x1b=\x1b[?25l\x1b[H\x1b[2J\x1b[0m"), "out={}", out);
        assert!(out.contains(r"\033[38;5;82m%s\033[0m"), "out={}", out);
        assert!(out.contains("[10m] task completed in [5h] with [2l] retries"), "out={}", out);
    }

    #[test]
    fn test_strip_ansi_preserves_mcp_tags_and_brackets() {
        let sample = "[21:43:20] [MCP] $ Write-Output \"test\" (Exit: 0, 24ms)\nPython 3.10.11 (Apr  5 2023, 00:38:17) [MSC v.1929 64 bit (AMD64)] on win32\n10[MCP] arr0[foo] [AAA] [zzz] [==== 100%] [AI PROMPT]\n0[0mhello0[1;32m world0[?25h[01;34mtext[0m0[K [H";
        let out = strip_ansi_and_control_chars(sample);
        assert!(out.contains("[21:43:20] [MCP] $ Write-Output \"test\""), "out={}", out);
        assert!(out.contains("[MSC v.1929 64 bit (AMD64)] on win32"), "out={}", out);
        assert!(out.contains("10[MCP] arr0[foo] [AAA] [zzz] [==== 100%] [AI PROMPT]"), "out={}", out);
        assert!(out.contains("hello worldtext"), "out={}", out);
        assert!(!out.contains("0[0m") && !out.contains("0[?25h") && !out.contains("[01;34m"), "out={}", out);
    }
}



