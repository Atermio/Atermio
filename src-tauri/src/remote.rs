mod local_shell;
mod metrics;
mod net_diag;
mod serial;
mod ssh_auth;
mod switch_cli;
mod telnet;
pub use local_shell::*;
pub use metrics::*;
pub use net_diag::*;
pub use serial::*;
pub use ssh_auth::*;
pub use switch_cli::*;
pub use telnet::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, Read, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct RemoteSessionConfig {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub session_type: String, // "local", "ssh", "telnet", "serial", "rdp", "vnc", "spice"
    pub host: Option<String>,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub jump_host: Option<String>,
    pub serial_port: Option<String>,
    pub baud_rate: Option<u32>,
    pub data_bits: Option<u8>,
    pub stop_bits: Option<u8>,
    pub parity: Option<String>,
    #[serde(default)]
    pub flow_control: Option<String>,
    #[serde(default)]
    pub ssh_algorithms: Option<String>,
    #[serde(default)]
    pub device_type: Option<String>,
    #[serde(default)]
    pub x11_forwarding: Option<bool>,
    #[serde(default)]
    pub x11_display: Option<String>,
    #[serde(default)]
    pub remote_command: Option<String>,
    #[serde(default)]
    pub proxy_command: Option<String>,
    #[serde(default)]
    pub managed_key_id: Option<String>,
    #[serde(default)]
    pub totp_entry_id: Option<String>,
    #[serde(default)]
    pub encoding: Option<String>,
}

/// Helper to determine if a session targets a network switch/router appliance rather than standard Linux server.
pub fn is_network_device_session(sess: &RemoteSessionConfig) -> bool {
    if let Some(ref dt) = sess.device_type {
        let dt_lower = dt.to_lowercase();
        if dt_lower.contains("switch") || dt_lower.contains("router") || dt_lower.contains("network") {
            return true;
        }
        if dt_lower.contains("server") || dt_lower.contains("linux") {
            return false;
        }
    }
    let name_lower = sess.name.to_lowercase();
    if name_lower.contains("switch") || name_lower.contains("交换机") || name_lower.contains("router") || name_lower.contains("路由器") {
        return true;
    }
    false
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CommandOutputResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub cwd: Option<String>,
    pub hostname: Option<String>,
}


pub fn spawn_ssh_child(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    command: &str,
    ssh_algorithms: Option<&str>,
) -> Result<(std::process::Child, Option<std::path::PathBuf>), String> {
    let username = user.unwrap_or("root");
    let target = format!("{}@{}", username, host);

    let mut cmd = std::process::Command::new(crate::resolve_ssh_binary());
    cmd.args(["-p", &port.to_string()]);
    for arg in get_ssh_host_key_args() {
        cmd.arg(arg);
    }
    cmd.args([
        "-o",
        "LogLevel=ERROR",
        "-o",
        "ConnectTimeout=6",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-o",
        "BatchMode=no",
        "-T", // Disable pseudo-terminal allocation to prevent hang
        "-n", // Redirect stdin from /dev/null to prevent hanging
    ]);

    let algo_args = get_ssh_algorithm_args(ssh_algorithms);
    for arg in algo_args {
        cmd.arg(arg);
    }

    // Bastion proxy jump host support (ProxyJump)
    if let Some(jump) = jump_host {
        let trimmed_jump = jump.trim();
        if !trimmed_jump.is_empty() {
            cmd.args(&["-J", trimmed_jump]);
        }
    }

    if let Some(key) = key_path {
        if !key.is_empty() {
            cmd.args(&["-i", key]);
        }
    }

    // Configure askpass script for automated credential injection
    let mut temp_askpass_file: Option<std::path::PathBuf> = None;
    if let Some(pass) = password.filter(|p| !p.is_empty()) {
        if let Some((script_path, auth_dir)) = create_ssh_askpass_dir(pass, "mon") {
            cmd.env("SSH_ASKPASS", &script_path);
            cmd.env("AITERMINAL_ASKPASS_DIR", &auth_dir);
            cmd.env("SSH_ASKPASS_REQUIRE", "force");
            cmd.env("DISPLAY", "1");
            temp_askpass_file = Some(auth_dir);
        }
    }

    // Enable shell alias expansion and environment configuration loading
    // Define functions alongside aliases to prevent ll: command not found issues
    let wrapped_command = if command.starts_with("bash -c") || command.starts_with("sh -c") || command.starts_with("export TERM=") {
        command.to_string()
    } else {
        format!(
            "shopt -s expand_aliases 2>/dev/null; [ -f /etc/profile ] && . /etc/profile 2>/dev/null; [ -f /etc/bashrc ] && . /etc/bashrc 2>/dev/null; [ -f ~/.bash_profile ] && . ~/.bash_profile 2>/dev/null; [ -f ~/.bashrc ] && . ~/.bashrc 2>/dev/null; export TERM=xterm-256color COLORTERM=truecolor CLICOLOR=1 CLICOLOR_FORCE=1 FORCE_COLOR=1 CARGO_TERM_COLOR=always PY_COLORS=1; [ -z \"$LS_COLORS\" ] && command -v dircolors >/dev/null 2>&1 && eval \"$(dircolors -b 2>/dev/null)\"; unalias ll la 2>/dev/null; ll() {{ ls -l --color=always \"$@\"; }}; la() {{ ls -A --color=always \"$@\"; }};\n{}",
            command
        )
    };

    cmd.arg(&target);
    cmd.arg(&wrapped_command);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let child = cmd.spawn().map_err(|e| {
        if let Some(ref p) = temp_askpass_file {
            let _ = std::fs::remove_file(p);
        }
        format!("Failed to launch SSH client (target: {}): {}", target, e)
    })?;

    Ok((child, temp_askpass_file))
}

/// Executes remote SSH command via OpenSSH client with non-blocking timeout
pub fn run_ssh_command(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    command: &str,
    timeout_ms: u64,
) -> Result<CommandOutputResult, String> {
    let start = Instant::now();
    let (child, temp_askpass_file) = spawn_ssh_child(host, port, user, password, key_path, jump_host, command, None)?;
    let child_pid = child.id();

    let timeout = Duration::from_millis(timeout_ms.max(1500));
    let (tx, rx) = std::sync::mpsc::channel();

    // Use dedicated worker thread for wait_with_output to prevent pipe buffer deadlock
    std::thread::spawn(move || {
        let res = child.wait_with_output();
        let _ = tx.send(res);
    });

    let output_res = match rx.recv_timeout(timeout) {
        Ok(res) => res.map_err(|e| format!("Failed to read SSH output: {}", e)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("taskkill")
                    .args(&["/F", "/T", "/PID", &child_pid.to_string()])
                    .creation_flags(0x08000000)
                    .output();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = std::process::Command::new("kill")
                    .args(&["-9", &child_pid.to_string()])
                    .output();
            }
            Err(format!("SSH execution timed out (exceeded {}s without response)", timeout.as_secs()))
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err("SSH process terminated abnormally".to_string())
        }
    };

    if let Some(ref p) = temp_askpass_file {
        if p.is_dir() {
            let _ = std::fs::remove_dir_all(p);
        } else {
            let _ = std::fs::remove_file(p);
        }
    }

    let output = output_res?;
    let duration_ms = start.elapsed().as_millis() as u64;

    let raw_stderr = decode_local_output(&output.stderr);
    let filtered_lines: Vec<&str> = raw_stderr
        .lines()
        .filter(|line| {
            let t = line.trim();
            !t.starts_with("Warning: Permanently added")
                && !t.contains("to the list of known hosts")
        })
        .collect();
    let clean_stderr = filtered_lines.join("\n");

    Ok(CommandOutputResult {
        stdout: decode_local_output(&output.stdout),
        stderr: clean_stderr,
        exit_code: output.status.code().unwrap_or(0),
        duration_ms,
        cwd: None,
        hostname: None,
    })
}

/// Persistent SSH interactive command channel for low latency (<30ms) execution
struct PersistentSshShell {
    child: std::process::Child,
    child_pid: u32,
    stdin: std::process::ChildStdin,
    line_rx: std::sync::mpsc::Receiver<String>,
    askpass_file: Option<std::path::PathBuf>,
    hostname: Option<String>,
    os_name: Option<String>,
    os_kernel: Option<String>,
    welcome_banner: Option<String>,
    alive: bool,
    is_switch: bool,
    x11_forwarding: bool,
    x11_display: Option<String>,
    last_prompt: String,
    last_cwd: Option<String>,
    last_cols: Option<u16>,
}

fn resolve_effective_x11_display(x11_forwarding: bool, x11_display: Option<&str>) -> Option<String> {
    if !x11_forwarding {
        return None;
    }
    Some(
        x11_display
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .or_else(crate::x11::get_active_x11_display_env)
            .unwrap_or_else(|| "127.0.0.1:0.0".to_string()),
    )
}

/// Returns whether the persistent SSH session is connected to a network switch CLI (non-blocking)
static SSH_SWITCH_SESSION_IDS: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);
static RECONNECTING_SSH_SESSIONS: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

fn mark_ssh_switch_session(session_id: &str, is_switch: bool) {
    let mut guard = SSH_SWITCH_SESSION_IDS.lock().unwrap_or_else(|e| e.into_inner());
    let set = guard.get_or_insert_with(std::collections::HashSet::new);
    if is_switch {
        set.insert(session_id.to_string());
    } else {
        set.remove(session_id);
    }
}

fn mark_ssh_reconnecting(session_id: &str, active: bool) {
    let mut guard = RECONNECTING_SSH_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    let set = guard.get_or_insert_with(std::collections::HashSet::new);
    if active {
        set.insert(session_id.to_string());
    } else {
        set.remove(session_id);
    }
}

fn is_ssh_reconnecting(session_id: &str) -> bool {
    let guard = RECONNECTING_SSH_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().map(|s| s.contains(session_id)).unwrap_or(false)
}

pub fn is_ssh_session_switch(session_id: &str) -> bool {
    {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(arc) = guard.as_ref().and_then(|map| map.get(session_id)) {
            if let Ok(shell) = arc.try_lock() {
                return shell.is_switch;
            }
        }
    }
    let guard = SSH_SWITCH_SESSION_IDS.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().map(|s| s.contains(session_id)).unwrap_or(false)
}

static PERSISTENT_SSH_SHELLS: Mutex<Option<HashMap<String, Arc<Mutex<PersistentSshShell>>>>> = Mutex::new(None);

fn kill_pid_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(&["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x08000000)
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = std::process::Command::new("kill")
            .args(&["-9", &pid.to_string()])
            .output();
    }
}

fn spawn_ssh_child_process(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    ssh_algorithms: Option<&str>,
    x11_forwarding: bool,
    x11_display: Option<&str>,
    use_pty: bool,
    remote_cmd: Option<&str>,
) -> Result<(std::process::Child, Option<std::path::PathBuf>), String> {
    let username = user.unwrap_or("root");
    let target = format!("{}@{}", username, host);

    let mut cmd = std::process::Command::new(crate::resolve_ssh_binary());
    cmd.args(["-p", &port.to_string()]);
    for arg in get_ssh_host_key_args() {
        cmd.arg(arg);
    }
    cmd.args([
        "-o",
        "LogLevel=ERROR",
        "-o",
        "ConnectTimeout=5",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "GSSAPIAuthentication=no",
        "-o",
        "TCPKeepAlive=yes",
        "-o",
        "IPQoS=lowdelay",
        "-o",
        "CheckHostIP=no",
        "-o",
        "CanonicalizeHostname=no",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-o",
        "BatchMode=no",
    ]);

    if use_pty {
        cmd.arg("-tt");
    } else {
        cmd.arg("-T");
    }

    let algo_args = get_ssh_algorithm_args(ssh_algorithms);
    for arg in algo_args {
        cmd.arg(arg);
    }

    if key_path.is_none() || key_path.map(|k| k.is_empty()).unwrap_or(true) {
        if password.is_some() {
            cmd.args(&[
                "-o",
                "PubkeyAuthentication=no",
                "-o",
                "PreferredAuthentications=password,keyboard-interactive",
            ]);
        }
    }

    if let Some(jump) = jump_host {
        let trimmed_jump = jump.trim();
        if !trimmed_jump.is_empty() {
            cmd.args(&["-J", trimmed_jump]);
        }
    }

    if let Some(key) = key_path {
        if !key.is_empty() {
            cmd.args(&["-i", key]);
        }
    }

    if x11_forwarding {
        cmd.args(&[
            "-Y",
            "-C",
            "-o",
            "ForwardX11=yes",
            "-o",
            "ForwardX11Trusted=yes",
            "-o",
            "Compression=yes",
        ]);
    }

    let resolved_x11_display = if x11_forwarding {
        Some(
            x11_display
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(crate::x11::get_active_x11_display_env)
                .unwrap_or_else(|| "127.0.0.1:0.0".to_string()),
        )
    } else {
        None
    };

    let mut temp_askpass_file: Option<std::path::PathBuf> = None;
    if let Some(pass) = password.filter(|p| !p.is_empty()) {
        if let Some((script_path, auth_dir)) = create_ssh_askpass_dir(pass, "shell") {
            cmd.env("SSH_ASKPASS", &script_path);
            cmd.env("AITERMINAL_ASKPASS_DIR", &auth_dir);
            cmd.env("SSH_ASKPASS_REQUIRE", "force");
            if resolved_x11_display.is_none() {
                cmd.env("DISPLAY", "1");
            }
            temp_askpass_file = Some(auth_dir);
        }
    }
    if let Some(ref disp) = resolved_x11_display {
        cmd.env("DISPLAY", disp);
    }

    cmd.arg(&target);
    if let Some(rcmd) = remote_cmd {
        cmd.arg(rcmd);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("CLICOLOR", "1");
    cmd.env("CLICOLOR_FORCE", "1");
    cmd.env("FORCE_COLOR", "1");
    cmd.env("CARGO_TERM_COLOR", "always");
    cmd.env("PY_COLORS", "1");
    cmd.stdin(std::process::Stdio::piped());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let child = cmd.spawn().map_err(|e| {
        if let Some(ref p) = temp_askpass_file {
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(p);
            } else {
                let _ = std::fs::remove_file(p);
            }
        }
        format!("Failed to start persistent SSH channel (target: {}): {}", target, e)
    })?;

    Ok((child, temp_askpass_file))
}

/// Creates and handshakes a persistent SSH interactive shell pipe (supports Linux bash and Network Switch CLI)
#[allow(clippy::too_many_arguments)]
fn spawn_persistent_ssh_shell(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    initial_cwd: Option<&str>,
    ssh_algorithms: Option<&str>,
    x11_forwarding: bool,
    x11_display: Option<&str>,
    is_switch_hint: bool,
    encoding: Option<&str>,
) -> Result<PersistentSshShell, String> {
    let encoding_owned = encoding.map(|s| s.to_string());
    if !is_switch_hint {
        // =========================================================================
        // Phase 1: Standard Linux / Unix Server connection (uses -T and bootstrap exec bash)
        // =========================================================================
        let bootstrap_cmd = "export TERM=xterm-256color COLORTERM=truecolor CLICOLOR=1 CLICOLOR_FORCE=1 FORCE_COLOR=1 CARGO_TERM_COLOR=always PY_COLORS=1 ANSIBLE_FORCE_COLOR=1; export PYTHONUNBUFFERED=1; (exec bash --norc --noprofile -s 2>&1 || exec sh -s 2>&1)";
        let (mut child, temp_askpass_file) = spawn_ssh_child_process(
            host,
            port,
            user,
            password,
            key_path,
            jump_host,
            ssh_algorithms,
            x11_forwarding,
            x11_display,
            false, // use -T: disables PTY echo completely for Linux AST execution
            Some(bootstrap_cmd),
        )?;

        let child_pid = child.id();
        let mut stdin = child.stdin.take().ok_or("Failed to open SSH stdin pipe")?;
        let stdout = child.stdout.take().ok_or("Failed to open SSH stdout pipe")?;
        let (line_tx, line_rx) = std::sync::mpsc::channel::<String>();
        let line_tx_out = line_tx.clone();

        let (raw_tx, raw_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            use std::io::Read;
            let mut reader = stdout;
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if raw_tx.send(chunk[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let phase1_encoding = encoding_owned.clone();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut pending_cr = false;
            let mut just_flushed_prompt = false;
            loop {
                match raw_rx.recv_timeout(Duration::from_millis(120)) {
                    Ok(bytes) => {
                        for b in bytes {
                            if just_flushed_prompt {
                                just_flushed_prompt = false;
                                if b == b' ' {
                                    continue;
                                }
                            }
                            if b == b'\n' {
                                if pending_cr && buf.is_empty() {
                                    pending_cr = false;
                                    // Commit preceding CR line as a finalized CRLF line
                                    if line_tx_out.send("\n".to_string()).is_err() {
                                        return;
                                    }
                                } else {
                                    pending_cr = false;
                                    if !buf.is_empty() {
                                        let l = crate::pty::decode_bytes_with_encoding(&buf, phase1_encoding.as_deref());
                                        buf.clear();
                                        if line_tx_out.send(l).is_err() {
                                            return;
                                        }
                                    }
                                }
                            } else if b == b'\r' {
                                if !buf.is_empty() {
                                    let l = crate::pty::decode_bytes_with_encoding(&buf, phase1_encoding.as_deref());
                                    buf.clear();
                                    pending_cr = true;
                                    // Prefix standalone carriage-return updates with "\r" so UI overwrites in-place
                                    if line_tx_out.send(format!("\r{}", l)).is_err() {
                                        return;
                                    }
                                } else {
                                    pending_cr = true;
                                }
                            } else {
                                if pending_cr {
                                    pending_cr = false;
                                }
                                buf.push(b);
                                // Instant 0ms flush for well-known interactive prompts without trailing '\n'
                                let ends_cjk_punct =
                                    buf.ends_with("：".as_bytes()) || buf.ends_with("？".as_bytes());
                                if (b == b':' || b == b'?' || b == b' ' || ends_cjk_punct) && buf.len() >= 5 {
                                    let lower = String::from_utf8_lossy(&buf).to_ascii_lowercase();
                                    let trimmed_l = lower.trim_end();
                                    let is_prompt = trimmed_l.ends_with("[y/n]:")
                                        || trimmed_l.ends_with("[y/n]?")
                                        || trimmed_l.ends_with("[y/d/n]:")
                                        || trimmed_l.ends_with("(y/n):")
                                        || trimmed_l.ends_with("(y/n)?")
                                        || trimmed_l.ends_with("[yes/no]:")
                                        || trimmed_l.ends_with("(yes/no)?")
                                        || trimmed_l.ends_with("(yes/no/[fingerprint])?")
                                        || trimmed_l.ends_with("password:")
                                        || trimmed_l.ends_with("password：")
                                        || trimmed_l.ends_with("passphrase:")
                                        || trimmed_l.ends_with("passphrase：")
                                        || trimmed_l.ends_with("passcode:")
                                        || trimmed_l.ends_with("verify:")
                                        || trimmed_l.ends_with("username:")
                                        || trimmed_l.ends_with("login:")
                                        || trimmed_l.ends_with("密码:")
                                        || trimmed_l.ends_with("密码：")
                                        || trimmed_l.ends_with("口令:")
                                        || trimmed_l.ends_with("口令：")
                                        || trimmed_l.ends_with("continue?")
                                        || trimmed_l.ends_with("overwrite?")
                                        || trimmed_l.ends_with("proceed?")
                                        || trimmed_l.ends_with("again:")
                                        || trimmed_l.ends_with("again：")
                                        || ((trimmed_l.ends_with(':') || trimmed_l.ends_with('：'))
                                            && trimmed_l.len() <= 120
                                            && (trimmed_l.contains("password")
                                                || trimmed_l.contains("passphrase")
                                                || trimmed_l.contains("api key")
                                                || trimmed_l.contains("secret")
                                                || trimmed_l.contains("token")
                                                || trimmed_l.contains("密码")
                                                || trimmed_l.contains("密钥")
                                                || trimmed_l.contains("enter file")
                                                || trimmed_l.contains("save the key")
                                                || trimmed_l.contains("type 'yes'")
                                                || trimmed_l.ends_with("[]:")))
                                        || (trimmed_l.ends_with('?')
                                            && (trimmed_l.starts_with("rm:")
                                                || trimmed_l.starts_with("cp:")
                                                || trimmed_l.starts_with("mv:")))
                                        || (b == b' '
                                            && (lower.ends_with("[y/n] ")
                                                || lower.ends_with("[y/d/n] ")
                                                || lower.ends_with("(y/n) ")
                                                || lower.ends_with("[yes/no] ")));
                                    if is_prompt {
                                        let l = crate::pty::decode_bytes_with_encoding(&buf, phase1_encoding.as_deref());
                                        buf.clear();
                                        just_flushed_prompt = b != b' ';
                                        if line_tx_out.send(format!("\x1e{}", l)).is_err() {
                                            return;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        // Universal idle-prompt flush: if remote process paused >= 120ms on an unterminated
                        // short line ending in prompt punctuation (e.g. `请输入端口号：` or `Enter token> `),
                        // flush it immediately with the \x1e live-prompt sentinel so arbitrary unlisted scripts work inline!
                        if !buf.is_empty() && buf.len() <= 240 {
                            let s = crate::pty::decode_bytes_with_encoding(&buf, phase1_encoding.as_deref());
                            let trimmed = s.trim_end();
                            let looks_like_prompt = !trimmed.is_empty()
                                && !trimmed.contains("__AITERMINAL_")
                                && (trimmed.ends_with(':')
                                    || trimmed.ends_with('：')
                                    || trimmed.ends_with('?')
                                    || trimmed.ends_with('？')
                                    || trimmed.ends_with('>')
                                    || trimmed.ends_with(']')
                                    || trimmed.ends_with(')'));
                            if looks_like_prompt {
                                let last_was_space = s.ends_with(' ');
                                buf.clear();
                                just_flushed_prompt = !last_was_space;
                                if line_tx_out.send(format!("\x1e{}", s)).is_err() {
                                    return;
                                }
                            }
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            if !buf.is_empty() {
                let _ = line_tx_out.send(crate::pty::decode_bytes_with_encoding(&buf, phase1_encoding.as_deref()));
            }
        });

        if let Some(err_pipe) = child.stderr.take() {
            let line_tx_err = line_tx.clone();
            std::thread::spawn(move || {
                let reader = std::io::BufReader::new(err_pipe);
                for line_res in reader.lines() {
                    match line_res {
                        Ok(err_line) => {
                            let t = err_line.trim();
                            if !t.is_empty()
                                && !t.starts_with("Warning: Permanently added")
                                && !t.contains("to the list of known hosts")
                            {
                                if line_tx_err.send(format!("__AITERMINAL_SSH_ERR__\t{}", t)).is_err() {
                                    break;
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        // Send Linux environment initialization and ready handshake probe
        let cd_init = match initial_cwd {
            Some(dir) if !dir.trim().is_empty() && dir.trim() != "~" => {
                let escaped = dir.trim().replace('\'', "'\\''");
                format!("cd '{}' 2>/dev/null;\n", escaped)
            }
            _ => String::new(),
        };
        let bg_job_helpers = concat!(
            "__aiterm_bg_seq=0\n",
            "__aiterm_bg_jobs=\"\"\n",
            "__aiterm_reap_jobs() {\n",
            "  [ -z \"$__aiterm_bg_jobs\" ] && return 0\n",
            "  __aiterm_keep=\"\"\n",
            "  __aiterm_noglob=0; case \"$-\" in *f*) __aiterm_noglob=1 ;; esac; set -f\n",
            "  __aiterm_old_ifs=\"$IFS\"\n",
            "  IFS='\n'\n",
            "  for __aiterm_entry in $__aiterm_bg_jobs; do\n",
            "    [ -z \"$__aiterm_entry\" ] && continue\n",
            "    __aiterm_jid=\"${__aiterm_entry%%|*}\"; __aiterm_rest=\"${__aiterm_entry#*|}\"\n",
            "    __aiterm_jpid=\"${__aiterm_rest%%|*}\"; __aiterm_rest=\"${__aiterm_rest#*|}\"\n",
            "    __aiterm_jrcf=\"${__aiterm_rest%%|*}\"; __aiterm_rest=\"${__aiterm_rest#*|}\"\n",
            "    __aiterm_jerrf=\"${__aiterm_rest%%|*}\"; __aiterm_jcmd=\"${__aiterm_rest#*|}\"\n",
            "    if [ -f \"$__aiterm_jrcf\" ]; then\n",
            "      __aiterm_jrc=\"$(cat \"$__aiterm_jrcf\" 2>/dev/null)\"\n",
            "      [ -z \"$__aiterm_jrc\" ] && __aiterm_jrc=0\n",
            "      if [ \"$__aiterm_jrc\" = \"0\" ]; then\n",
            "        printf \"[%s]+  Done                    %s\\n\" \"$__aiterm_jid\" \"$__aiterm_jcmd\"\n",
            "      else\n",
            "        printf \"[%s]+  Exit %-18s %s\\n\" \"$__aiterm_jid\" \"$__aiterm_jrc\" \"$__aiterm_jcmd\"\n",
            "        if [ -s \"$__aiterm_jerrf\" ]; then head -n 5 \"$__aiterm_jerrf\" 2>/dev/null; fi\n",
            "      fi\n",
            "      rm -f \"$__aiterm_jrcf\" \"$__aiterm_jerrf\" 2>/dev/null\n",
            "    elif ! kill -0 \"$__aiterm_jpid\" 2>/dev/null; then\n",
            "      printf \"[%s]+  Done                    %s\\n\" \"$__aiterm_jid\" \"$__aiterm_jcmd\"\n",
            "      rm -f \"$__aiterm_jrcf\" \"$__aiterm_jerrf\" 2>/dev/null\n",
            "    else\n",
            "      if [ -z \"$__aiterm_keep\" ]; then __aiterm_keep=\"$__aiterm_entry\"; else __aiterm_keep=\"${__aiterm_keep}\n${__aiterm_entry}\"; fi\n",
            "    fi\n",
            "  done\n",
            "  IFS=\"$__aiterm_old_ifs\"\n",
            "  [ \"$__aiterm_noglob\" = \"0\" ] && set +f\n",
            "  __aiterm_bg_jobs=\"$__aiterm_keep\"\n",
            "  [ -z \"$__aiterm_bg_jobs\" ] && __aiterm_bg_seq=0\n",
            "}\n",
            "__aiterm_list_jobs() {\n",
            "  __aiterm_reap_jobs\n",
            "  [ -z \"$__aiterm_bg_jobs\" ] && return 0\n",
            "  __aiterm_noglob=0; case \"$-\" in *f*) __aiterm_noglob=1 ;; esac; set -f\n",
            "  __aiterm_old_ifs=\"$IFS\"\n",
            "  IFS='\n'\n",
            "  for __aiterm_entry in $__aiterm_bg_jobs; do\n",
            "    [ -z \"$__aiterm_entry\" ] && continue\n",
            "    __aiterm_jid=\"${__aiterm_entry%%|*}\"; __aiterm_rest=\"${__aiterm_entry#*|}\"\n",
            "    __aiterm_jpid=\"${__aiterm_rest%%|*}\"; __aiterm_rest=\"${__aiterm_rest#*|}\"\n",
            "    __aiterm_jrcf=\"${__aiterm_rest%%|*}\"; __aiterm_rest=\"${__aiterm_rest#*|}\"\n",
            "    __aiterm_jerrf=\"${__aiterm_rest%%|*}\"; __aiterm_jcmd=\"${__aiterm_rest#*|}\"\n",
            "    if [ \"$1\" = \"-l\" ]; then\n",
            "      printf \"[%s]+ %s Running                 %s &\\n\" \"$__aiterm_jid\" \"$__aiterm_jpid\" \"$__aiterm_jcmd\"\n",
            "    else\n",
            "      printf \"[%s]+  Running                 %s &\\n\" \"$__aiterm_jid\" \"$__aiterm_jcmd\"\n",
            "    fi\n",
            "  done\n",
            "  IFS=\"$__aiterm_old_ifs\"\n",
            "  [ \"$__aiterm_noglob\" = \"0\" ] && set +f\n",
            "}\n",
        );
        let init_script = format!(
            "exec 2>&1\nshopt -s expand_aliases 2>/dev/null\n[ -f /etc/profile ] && . /etc/profile >/dev/null 2>&1\n[ -f /etc/bashrc ] && . /etc/bashrc >/dev/null 2>&1\n[ -f ~/.bash_profile ] && . ~/.bash_profile >/dev/null 2>&1\n[ -f ~/.bashrc ] && . ~/.bashrc >/dev/null 2>&1\nexport TERM=xterm-256color COLORTERM=truecolor CLICOLOR=1 CLICOLOR_FORCE=1 FORCE_COLOR=1 CARGO_TERM_COLOR=always PY_COLORS=1 ANSIBLE_FORCE_COLOR=1\n[ -z \"$LS_COLORS\" ] && command -v dircolors >/dev/null 2>&1 && eval \"$(dircolors -b 2>/dev/null)\"\nexport HISTFILE=\"${{HISTFILE:-$HOME/.bash_history}}\"\nhistory -r 2>/dev/null\nunalias ll la 2>/dev/null\nll() {{ ls -l --color=always \"$@\"; }}\nla() {{ ls -A --color=always \"$@\"; }}\n{}{}([ -s /run/motd.dynamic ] && cat /run/motd.dynamic 2>/dev/null || ([ -s /var/run/motd.dynamic ] && cat /var/run/motd.dynamic 2>/dev/null) || ([ -s /etc/motd ] && cat /etc/motd 2>/dev/null)); if [ -d /etc/motd.d ]; then for f in /etc/motd.d/*; do [ -f \"$f\" ] && [ -s \"$f\" ] && cat \"$f\" 2>/dev/null; done; fi;\nprintf \"__AITERMINAL_SHELL_READY__\\t%s\\t%s\\t%s\\n\" \"$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\" \"$(. /etc/os-release 2>/dev/null && echo \"$PRETTY_NAME\" || uname -s 2>/dev/null)\" \"$(uname -srm 2>/dev/null)\"\n",
            bg_job_helpers, cd_init
        );
        let _ = stdin.write_all(init_script.as_bytes()).and_then(|_| stdin.flush());

        let wait_start = Instant::now();
        let mut ssh_errors: Vec<String> = Vec::new();
        let mut banner_lines: Vec<String> = Vec::new();
        let mut ready = false;
        let mut init_hostname: Option<String> = None;
        let mut init_os_name: Option<String> = None;
        let mut init_os_kernel: Option<String> = None;

        while wait_start.elapsed() < Duration::from_millis(8000) {
            match line_rx.recv_timeout(Duration::from_millis(25)) {
                Ok(line) => {
                    let trimmed = line.trim();
                    if trimmed == "__AITERMINAL_SHELL_READY__" || trimmed.starts_with("__AITERMINAL_SHELL_READY__\t") {
                        if let Some(rest) = trimmed.strip_prefix("__AITERMINAL_SHELL_READY__\t") {
                            let parts: Vec<&str> = rest.split('\t').collect();
                            if let Some(hn) = parts.first().map(|s| s.trim()).filter(|s| !s.is_empty()) {
                                init_hostname = Some(hn.to_string());
                            }
                            if let Some(os) = parts.get(1).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                                init_os_name = Some(os.to_string());
                            }
                            if let Some(kern) = parts.get(2).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                                init_os_kernel = Some(kern.to_string());
                            }
                        }
                        ready = true;
                        break;
                    } else if let Some(err_msg) = line.strip_prefix("__AITERMINAL_SSH_ERR__\t") {
                        let is_auth_failure = err_msg.to_lowercase().contains("permission denied")
                            || err_msg.to_lowercase().contains("authentication failed");
                        ssh_errors.push(err_msg.to_string());
                        if is_auth_failure {
                            break;
                        }
                    } else {
                        let t = line.trim();
                        if !t.is_empty() {
                            banner_lines.push(line);
                        }
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if let Ok(Some(_status)) = child.try_wait() {
                        // Process exited immediately (e.g. switch rejected exec command)
                        break;
                    }
                    continue;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        if ready {
            let welcome_banner = if banner_lines.is_empty() {
                None
            } else {
                Some(banner_lines.join("\n").trim().to_string())
            };

            return Ok(PersistentSshShell {
                child,
                child_pid,
                stdin,
                line_rx,
                askpass_file: temp_askpass_file,
                hostname: init_hostname,
                os_name: init_os_name,
                os_kernel: init_os_kernel,
                welcome_banner,
                alive: true,
                is_switch: false,
                x11_forwarding,
                x11_display: resolve_effective_x11_display(x11_forwarding, x11_display),
                last_prompt: String::new(),
                last_cwd: Some(
                    initial_cwd
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("~")
                        .to_string(),
                ),
                last_cols: None,
            });
        }

        // Clean up Phase 1 resources
        let _ = child.kill();
        std::thread::spawn(move || {
            kill_pid_tree(child_pid);
        });
        if let Some(ref p) = temp_askpass_file {
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(p);
            } else {
                let _ = std::fs::remove_file(p);
            }
        }

        // If authentication failed on Phase 1, return error immediately
        if ssh_errors.iter().any(|e| {
            let el = e.to_lowercase();
            el.contains("permission denied") || el.contains("authentication failed")
        }) {
            return Err(format!("SSH connection failed: {}", ssh_errors.join("; ")));
        }
    }

    // =========================================================================
    // Phase 2: Network Switch / Router Appliance mode (uses -tt, NO bootstrap exec, NO bash init)
    // =========================================================================
    let (mut switch_child, switch_askpass) = spawn_ssh_child_process(
        host,
        port,
        user,
        password,
        key_path,
        jump_host,
        ssh_algorithms,
        x11_forwarding,
        x11_display,
        true, // use_pty = true (-tt)
        None, // interactive shell, no exec command
    )?;

    let switch_pid = switch_child.id();
    let mut switch_stdin = switch_child.stdin.take().ok_or("Failed to open SSH switch stdin pipe")?;
    let switch_stdout = switch_child.stdout.take().ok_or("Failed to open SSH switch stdout pipe")?;
    let (sw_tx, sw_rx) = std::sync::mpsc::channel::<String>();
    let sw_tx_out = sw_tx.clone();

    let phase2_encoding = encoding_owned.clone();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut reader = std::io::BufReader::new(switch_stdout);
        let mut buf = Vec::new();
        let mut byte = [0u8; 1];
        let mut just_flushed_prompt = false;
        while let Ok(1) = reader.read(&mut byte) {
            let b = byte[0];
            if just_flushed_prompt {
                just_flushed_prompt = false;
                if b == b' ' {
                    continue;
                }
            }
            if b == b'\n' || b == b'\r' {
                if !buf.is_empty() {
                    let l = crate::pty::decode_bytes_with_encoding(&buf, phase2_encoding.as_deref());
                    buf.clear();
                    // H3C/Huawei/Cisco switches erase `---- More ----` with `\r                \r`
                    // (or backspace-space-backspace runs). Never emit pure-erasure CR chunks as blank lines.
                    if b == b'\r' && apply_backspaces(&l).trim().is_empty() {
                        continue;
                    }
                    if sw_tx_out.send(l).is_err() {
                        break;
                    }
                }
            } else {
                buf.push(b);
                let curr_str = crate::pty::decode_bytes_with_encoding(&buf, phase2_encoding.as_deref());
                let trimmed = curr_str.trim();
                let is_pager = b == b'-' && (trimmed == "---- More ----" || trimmed == "--More--" || (trimmed.starts_with("---- More") && trimmed.ends_with("----")));
                let is_prompt = (b == b'>' || b == b']' || b == b'#') && is_telnet_prompt(trimmed);
                let is_delimiter = b == b':' || b == b')' || b == b']' || b == b'?';
                let is_interactive = is_delimiter && is_interactive_prompt_text(trimmed);

                if is_pager || is_prompt || is_interactive {
                    let l = curr_str;
                    buf.clear();
                    just_flushed_prompt = is_interactive;
                    if sw_tx_out.send(l).is_err() {
                        break;
                    }
                }
            }
        }
        if !buf.is_empty() {
            let _ = sw_tx_out.send(crate::pty::decode_bytes_with_encoding(&buf, phase2_encoding.as_deref()));
        }
    });

    if let Some(err_pipe) = switch_child.stderr.take() {
        let sw_tx_err = sw_tx.clone();
        std::thread::spawn(move || {
            let reader = std::io::BufReader::new(err_pipe);
            for line_res in reader.lines() {
                match line_res {
                    Ok(err_line) => {
                        let t = err_line.trim();
                        if !t.is_empty()
                            && !t.starts_with("Warning: Permanently added")
                            && !t.contains("to the list of known hosts")
                        {
                            if sw_tx_err.send(format!("__AITERMINAL_SSH_ERR__\t{}", t)).is_err() {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    }

    // Send probe newline to trigger switch prompt if device is idle
    let _ = switch_stdin.write_all(b"\r\n").and_then(|_| switch_stdin.flush());

    let sw_wait_start = Instant::now();
    let mut sw_errors: Vec<String> = Vec::new();
    let mut sw_banner_lines: Vec<String> = Vec::new();
    let mut sw_ready = false;
    let mut sw_last_prompt = String::new();

    while sw_wait_start.elapsed() < Duration::from_millis(4500) {
        match sw_rx.recv_timeout(Duration::from_millis(25)) {
            Ok(line) => {
                if let Some(err_msg) = line.strip_prefix("__AITERMINAL_SSH_ERR__\t") {
                    let is_auth_failure = err_msg.to_lowercase().contains("permission denied")
                        || err_msg.to_lowercase().contains("authentication failed");
                    sw_errors.push(err_msg.to_string());
                    if is_auth_failure {
                        break;
                    }
                } else {
                    let clean = apply_backspaces(&line);
                    let t = clean.trim();
                    if !t.is_empty() {
                        if is_telnet_prompt(t) {
                            sw_last_prompt = t.to_string();
                            sw_ready = true;
                            break;
                        }
                        sw_banner_lines.push(clean);
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    if sw_ready {
        let welcome_banner = if sw_banner_lines.is_empty() {
            None
        } else {
            Some(sw_banner_lines.join("\n").trim().to_string())
        };

        let is_real_switch = is_switch_hint
            || (((sw_last_prompt.starts_with('<') && sw_last_prompt.ends_with('>'))
                || (sw_last_prompt.starts_with('[') && sw_last_prompt.ends_with(']') && !sw_last_prompt.contains('@'))
                || (!sw_last_prompt.contains('@') && (sw_last_prompt.ends_with('#') || sw_last_prompt.ends_with('>'))))
                && !sw_last_prompt.contains("shopt")
                && !sw_last_prompt.contains(" 2>")
                && !sw_last_prompt.contains("2>/")
                && !sw_last_prompt.contains("2>&")
                && !sw_last_prompt.contains("expand_aliases"));

        let (os_name, detected_hostname) = if is_real_switch {
            ("Network Switch CLI".to_string(), sw_last_prompt.clone())
        } else {
            // Extract clean hostname from Linux prompt: e.g. [root@ks ~]# -> ks, or user@ks:~$ -> ks
            let clean_hn = if let Some(at_idx) = sw_last_prompt.find('@') {
                let after_at = &sw_last_prompt[at_idx + 1..];
                let host_part = after_at
                    .split(&[' ', ':', '~', ']', '#', '$', '/'][..])
                    .next()
                    .unwrap_or("")
                    .trim();
                if !host_part.is_empty() {
                    host_part.to_string()
                } else {
                    host.to_string()
                }
            } else {
                host.to_string()
            };
            ("Linux".to_string(), clean_hn)
        };

        // When connected to a Linux/Unix server under PTY mode, disable echo to avoid leaking commands or scripts
        if !is_real_switch {
            let _ = switch_stdin.write_all(b"stty -echo 2>/dev/null\n").and_then(|_| switch_stdin.flush());
            let drain_start = Instant::now();
            while drain_start.elapsed() < Duration::from_millis(300) {
                if sw_rx.recv_timeout(Duration::from_millis(30)).is_err() {
                    break;
                }
            }
        }

        return Ok(PersistentSshShell {
            child: switch_child,
            child_pid: switch_pid,
            stdin: switch_stdin,
            line_rx: sw_rx,
            askpass_file: switch_askpass,
            hostname: Some(detected_hostname),
            os_name: Some(os_name),
            os_kernel: None,
            welcome_banner,
            alive: true,
            is_switch: is_real_switch,
            x11_forwarding,
            x11_display: resolve_effective_x11_display(x11_forwarding, x11_display),
            last_prompt: sw_last_prompt,
            last_cwd: None,
            last_cols: None,
        });
    }

    // Clean up Phase 2 resources on failure
    let _ = switch_child.kill();
    std::thread::spawn(move || {
        kill_pid_tree(switch_pid);
    });
    if let Some(ref p) = switch_askpass {
        if p.is_dir() {
            let _ = std::fs::remove_dir_all(p);
        } else {
            let _ = std::fs::remove_file(p);
        }
    }

    if !sw_errors.is_empty() {
        return Err(format!("SSH connection failed: {}", sw_errors.join("; ")));
    }
    Err("SSH handshake timed out, please verify network and credentials.".to_string())
}

/// Detects foreground package-manager, image-pull, or file-transfer commands whose native animated
/// progress bars require a real TTY (`isatty(1) == 1`). Wrapping them with `script -qefc` inside
/// the existing inline SSH channel keeps them smoothly in-place with zero full-screen jump.
fn is_inline_progress_command(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') {
        return false;
    }
    // Never wrap backgrounded, redirected, or piped commands
    if raw.ends_with('&') || raw.contains('|') || raw.contains('>') || raw.contains('<') {
        return false;
    }
    for seg in raw.split("&&").flat_map(|s| s.split(';')) {
        let s = seg.trim();
        if s.is_empty() {
            continue;
        }
        let mut parts = s.split_whitespace();
        let mut prog = match parts.next() {
            Some(p) => p,
            None => continue,
        };
        // Skip sudo / env / time wrappers
        while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
            prog = match parts.next() {
                Some(p) => p,
                None => break,
            };
        }
        let rest_tokens: Vec<&str> = parts.collect();
        if rest_tokens.iter().any(|&t| matches!(t, "-q" | "--quiet" | "-s" | "--silent" | "-h" | "--help" | "-V" | "--version")) {
            continue;
        }
        let pos: Vec<&str> = rest_tokens.iter().copied().filter(|t| !t.starts_with('-')).collect();
        let sub = pos.first().copied().unwrap_or("").to_ascii_lowercase();
        let sub2 = pos.get(1).copied().unwrap_or("").to_ascii_lowercase();
        let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();

        let matched = match lower.as_str() {
            "dnf" | "yum" | "apt" | "apt-get" | "zypper" | "apk" | "brew" => matches!(
                sub.as_str(),
                "install"
                    | "reinstall"
                    | "update"
                    | "upgrade"
                    | "dist-upgrade"
                    | "full-upgrade"
                    | "remove"
                    | "erase"
                    | "autoremove"
                    | "makecache"
                    | "download"
                    | "groupinstall"
                    | "add"
                    | "sync"
                    | "fetch"
            ),
            "pacman" => rest_tokens.iter().any(|t| t.starts_with('-') && (t.contains('S') || t.contains('U'))),
            "pip" | "pip3" | "uv" => matches!(sub.as_str(), "install" | "download" | "sync" | "pip"),
            "conda" | "mamba" => matches!(sub.as_str(), "install" | "create" | "update" | "upgrade"),
            "npm" | "pnpm" | "yarn" | "bun" => matches!(sub.as_str(), "i" | "install" | "add" | "up" | "update" | "upgrade" | "ci"),
            "cargo" => matches!(sub.as_str(), "build" | "install" | "update" | "fetch" | "check" | "test" | "run"),
            "docker" | "podman" | "nerdctl" | "crictl" | "ctr" => {
                matches!(sub.as_str(), "pull" | "push" | "build" | "buildx")
                    || (sub == "compose" && matches!(sub2.as_str(), "up" | "pull" | "build"))
                    || (sub == "image" && matches!(sub2.as_str(), "pull" | "push" | "build"))
            }
            "ollama" => matches!(sub.as_str(), "pull" | "push"),
            "wget" | "scp" | "rsync" | "pv" | "aria2c" | "axel" => !rest_tokens.is_empty(),
            "curl" => rest_tokens.iter().any(|&t| matches!(t, "-#" | "--progress-bar" | "-o" | "-O" | "--output")),
            "git" => matches!(sub.as_str(), "clone" | "fetch" | "pull" | "push"),
            "dd" => rest_tokens.iter().any(|t| t.eq_ignore_ascii_case("status=progress")),
            _ => false,
        };
        if matched {
            return true;
        }
    }
    false
}

/// Runtime self-learning cache of unlisted commands discovered to require `/dev/tty` (via `script -qefc`)
static DYNAMIC_INLINE_PTY_COMMANDS: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

fn extract_base_binary_name(cmd: &str) -> Option<String> {
    let mut parts = cmd.trim().split_whitespace();
    let mut prog = parts.next()?;
    while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
        prog = parts.next()?;
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    if lower.is_empty() {
        None
    } else {
        Some(lower)
    }
}

fn is_dynamically_learned_inline_pty(cmd: &str) -> bool {
    if let Some(bin) = extract_base_binary_name(cmd) {
        if let Ok(guard) = DYNAMIC_INLINE_PTY_COMMANDS.lock() {
            if let Some(ref set) = *guard {
                return set.contains(&bin);
            }
        }
    }
    false
}

fn remember_dynamic_inline_pty(cmd: &str) {
    if let Some(bin) = extract_base_binary_name(cmd) {
        if !is_trivial_no_stdin_command(&bin) {
            if let Ok(mut guard) = DYNAMIC_INLINE_PTY_COMMANDS.lock() {
                guard
                    .get_or_insert_with(std::collections::HashSet::new)
                    .insert(bin);
            }
        }
    }
}

/// Pure query / builtin utilities that never read interactive stdin, so we skip `mkfifo` overhead for them.
fn is_trivial_no_stdin_command(lower_bin: &str) -> bool {
    matches!(
        lower_bin,
        "cd" | "pwd"
            | "echo"
            | "printf"
            | "true"
            | "false"
            | "export"
            | "unset"
            | "alias"
            | "unalias"
            | "history"
            | "type"
            | "which"
            | "whereis"
            | "ls"
            | "ll"
            | "la"
            | "dir"
            | "df"
            | "du"
            | "free"
            | "ps"
            | "uname"
            | "uptime"
            | "whoami"
            | "id"
            | "groups"
            | "w"
            | "who"
            | "last"
            | "hostname"
            | "date"
            | "cal"
            | "env"
            | "printenv"
            | "dmesg"
            | "lsblk"
            | "lscpu"
            | "ip"
            | "ifconfig"
            | "ss"
            | "netstat"
            | "route"
            | "ping"
            | "traceroute"
            | "dig"
            | "nslookup"
            | "mkdir"
            | "rmdir"
            | "touch"
            | "chmod"
            | "chown"
            | "ln"
            | "stat"
            | "file"
            | "wc"
            | "head"
            | "tail"
            | "cat"
            | "grep"
            | "egrep"
            | "fgrep"
            | "find"
            | "locate"
            | "systemctl"
            | "journalctl"
            | "kill"
            | "pkill"
            | "killall"
            | "sleep"
    )
}

/// Inspects a short-lived non-PTY command's output to detect whether an unlisted binary aborted
/// immediately because it tried to read `/dev/tty` or hit EOF on an interactive prompt.
fn should_auto_retry_inline_pty(cmd: &str, lines: &[String], exit_code: i32, elapsed: Duration) -> bool {
    let raw = cmd.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.contains('|')
        || raw.contains('>')
        || raw.contains('<')
        || raw.contains("&&")
        || raw.contains(';')
        || raw.ends_with('&')
    {
        return false;
    }
    if elapsed > Duration::from_millis(2500) || lines.is_empty() || lines.len() > 8 {
        return false;
    }
    if let Some(bin) = extract_base_binary_name(raw) {
        if is_trivial_no_stdin_command(&bin) {
            return false;
        }
    }
    let joined = lines.join("\n");
    let lower = joined.to_ascii_lowercase();
    let explicit_tty_err = lower.contains("cannot open /dev/tty")
        || lower.contains("no tty present")
        || lower.contains("a terminal is required to read the password")
        || lower.contains("inappropriate ioctl for device")
        || lower.contains("stdin is not a tty")
        || lower.contains("the input device is not a tty")
        || lower.contains("must be run from a terminal")
        || lower.contains("must be run in a terminal")
        || lower.contains("tcgetattr");
    if explicit_tty_err {
        return true;
    }
    if let Some(last) = lines.iter().rev().find(|l| !l.trim().is_empty()) {
        let lt = last.trim().to_ascii_lowercase();
        let is_unanswered_prompt = lt == "password:"
            || lt == "verify:"
            || lt == "passphrase:"
            || lt == "密码:"
            || lt == "密码："
            || lt.ends_with("[y/n]:")
            || lt.ends_with("[y/n]?")
            || lt.ends_with("(y/n)?")
            || lt.ends_with("[yes/no]:")
            || lt.ends_with("(yes/no)?")
            || lt.ends_with("username:")
            || lt.ends_with("login:")
            || ((lt.ends_with(':') || lt.ends_with('：'))
                && lt.len() <= 80
                && (lt.ends_with("password:")
                    || lt.ends_with("password：")
                    || lt.ends_with("passphrase:")
                    || lt.ends_with("passphrase：")
                    || lt.ends_with("密码:")
                    || lt.ends_with("密码：")
                    || lt.ends_with("口令:")
                    || lt.ends_with("口令：")))
            || (exit_code != 0
                && lt.len() <= 80
                && !lt.starts_with("error")
                && !lt.contains("no such file")
                && !lt.contains("not found")
                && !lt.contains("permission denied")
                && (lt.ends_with("continue?") || lt.ends_with("overwrite?") || lt.ends_with("proceed?")));
        if is_unanswered_prompt {
            return true;
        }
    }
    false
}

/// Detects line-oriented interactive password / setup / confirmation tools that read from
/// `/dev/tty` or `getpass()` (e.g. `vncpasswd`, `passwd`, `smbpasswd`, `htpasswd`, `ssh-keygen`,
/// `ssh-copy-id`, `adduser`, `docker login`) so they run inside an inline PTY (`script -qefc`)
/// with a live stdin FIFO right in place — zero screen jump!
fn needs_inline_tty_prompt(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.ends_with('&')
        || raw.contains('|')
        || raw.contains('<')
    {
        return false;
    }
    if is_dynamically_learned_inline_pty(raw) {
        return true;
    }
    let mut parts = raw.split_whitespace();
    let mut prog = match parts.next() {
        Some(p) => p,
        None => return false,
    };
    while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
        prog = match parts.next() {
            Some(p) => p,
            None => return false,
        };
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    let rest: Vec<&str> = parts.collect();
    if rest
        .iter()
        .any(|&t| matches!(t, "-h" | "--help" | "-V" | "--version"))
    {
        return false;
    }
    let sub = rest
        .iter()
        .copied()
        .find(|t| !t.starts_with('-'))
        .unwrap_or("")
        .to_ascii_lowercase();

    // Password utilities (*passwd except batch-only chpasswd/mkpasswd/makepasswd)
    if lower.ends_with("passwd") && !matches!(lower.as_str(), "chpasswd" | "mkpasswd" | "makepasswd") {
        if lower == "vncpasswd" || lower.ends_with("vncpasswd") {
            return !rest.iter().any(|&t| matches!(t, "-f" | "--filter"));
        }
        if matches!(lower.as_str(), "htpasswd" | "mosquitto_passwd") {
            return !rest
                .iter()
                .any(|t| *t == "--batch" || (t.starts_with('-') && !t.starts_with("--") && (t.contains('b') || t.contains('i') || t.contains('D'))));
        }
        if lower == "smbpasswd" {
            return !rest
                .iter()
                .any(|t| *t == "--stdin" || (t.starts_with('-') && !t.starts_with("--") && (t.contains('s') || t.contains('d') || t.contains('e'))));
        }
        if lower == "passwd" {
            return !rest.iter().any(|&t| {
                matches!(
                    t,
                    "--stdin" | "-S" | "--status" | "-d" | "--delete" | "-l" | "--lock" | "-u" | "--unlock" | "-e" | "--expire"
                )
            });
        }
        return !rest
            .iter()
            .any(|&t| matches!(t, "--stdin" | "--batch" | "--non-interactive" | "-f"));
    }

    // Local executable scripts (`./install.sh`, `./setup`) frequently prompt via `read` or `getpass`
    if prog.starts_with("./") {
        return true;
    }

    match lower.as_str() {
        "vncserver" => !rest
            .iter()
            .any(|&t| matches!(t, "-list" | "-kill" | "-version" | "--version")),
        "sh" | "bash" | "zsh" | "python" | "python3" => {
            !sub.is_empty()
                && !rest
                    .iter()
                    .any(|&t| matches!(t, "-c" | "-m" | "-e" | "-n"))
        }
        "x11vnc" => {
            if let Some(pos) = rest.iter().position(|t| t.eq_ignore_ascii_case("-storepasswd")) {
                let after = rest[pos + 1..]
                    .iter()
                    .take_while(|t| !t.starts_with('-'))
                    .count();
                after < 2
            } else {
                false
            }
        }
        "ssh-copy-id" | "kinit" | "keytool" => true,
        "ssh-keygen" => !rest.iter().any(|t| {
            t.starts_with('-')
                && !t.starts_with("--")
                && t[1..]
                    .chars()
                    .any(|c| matches!(c, 'R' | 'F' | 'H' | 'B' | 'l' | 'i' | 'e' | 'y' | 'Q' | 'M' | 'T' | 'N'))
        }),
        "mysql_secure_installation" | "mariadb-secure-installation" => {
            !rest.iter().any(|&t| matches!(t, "--non-interactive" | "--noninteractive"))
        }
        "adduser" => !rest
            .iter()
            .any(|&t| matches!(t, "--disabled-password" | "--disabled-login" | "--gecos")),
        "chsh" | "chfn" => !rest
            .iter()
            .any(|t| matches!(*t, "--shell" | "--list-shells") || (t.starts_with('-') && !t.starts_with("--") && t[1..].chars().any(|c| matches!(c, 's' | 'l' | 'f' | 'r' | 'w' | 'h' | 'o')))),
        "certbot" => !rest
            .iter()
            .any(|&t| matches!(t, "-n" | "--non-interactive" | "--noninteractive")),
        "gpg" | "gpg2" => rest.iter().any(|&t| {
            matches!(
                t,
                "--gen-key" | "--full-generate-key" | "--quick-generate-key" | "--edit-key" | "--passwd" | "-c" | "--symmetric" | "-d" | "--decrypt"
            )
        }) && !rest.iter().any(|&t| matches!(t, "--batch" | "--passphrase" | "--passphrase-fd" | "--passphrase-file")),
        "cryptsetup" => {
            matches!(
                sub.as_str(),
                "luksformat" | "open" | "luksopen" | "luksaddkey" | "lukschangekey" | "luksremovekey"
            ) && !rest
                .iter()
                .any(|t| *t == "-d" || *t == "-q" || *t == "--batch-mode" || t.starts_with("--key-file"))
        }
        "docker" | "podman" | "nerdctl" => {
            sub == "login"
                && !rest
                    .iter()
                    .any(|t| *t == "-p" || *t == "--password" || *t == "--password-stdin" || t.starts_with("--password="))
        }
        "npm" | "pnpm" | "yarn" => matches!(sub.as_str(), "login" | "adduser"),
        _ => false,
    }
}

/// Detects interactive file confirmation flags (`rm -i`, `cp -i`, `mv -i`).
fn is_interactive_file_op(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') || raw.ends_with('&') || raw.contains('|') {
        return false;
    }
    let mut parts = raw.split_whitespace();
    let mut prog = match parts.next() {
        Some(p) => p,
        None => return false,
    };
    while matches!(prog, "sudo" | "env" | "time") || prog.contains('=') {
        prog = match parts.next() {
            Some(p) => p,
            None => return false,
        };
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    let rest: Vec<&str> = parts.collect();
    matches!(lower.as_str(), "rm" | "cp" | "mv") && rest.iter().any(|t| t.starts_with('-') && t.contains('i'))
}

/// Detects interactive shell `read` prompts (e.g. `read -rsp 'API Key: ' KEY; echo` or
/// a multi-line script containing `read -p ... VAR`) while excluding non-interactive
/// `echo x | read`, `read x <<< y`, and `while read ... done < file` idioms.
fn has_interactive_shell_read(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() {
        return false;
    }
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // Split top-level segments by `;`, `&&`, `||` outside quotes
        let mut segs: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut in_s = false;
        let mut in_d = false;
        let mut esc = false;
        let chars: Vec<char> = trimmed.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if esc {
                cur.push(c);
                esc = false;
                i += 1;
                continue;
            }
            if c == '\\' && !in_s {
                cur.push(c);
                esc = true;
                i += 1;
                continue;
            }
            if c == '\'' && !in_d {
                in_s = !in_s;
                cur.push(c);
                i += 1;
                continue;
            }
            if c == '"' && !in_s {
                in_d = !in_d;
                cur.push(c);
                i += 1;
                continue;
            }
            if !in_s && !in_d {
                if c == '#' && (i == 0 || chars[i - 1].is_whitespace()) {
                    break;
                }
                if c == ';' {
                    segs.push(std::mem::take(&mut cur));
                    i += 1;
                    continue;
                }
                if (c == '&' || c == '|') && i + 1 < chars.len() && chars[i + 1] == c {
                    segs.push(std::mem::take(&mut cur));
                    i += 2;
                    continue;
                }
            }
            cur.push(c);
            i += 1;
        }
        if !cur.trim().is_empty() {
            segs.push(cur);
        }

        for seg in segs {
            let s = seg.trim();
            if s.is_empty() || s.contains("<<<") || s.contains('|') {
                continue;
            }
            // Skip file-redirected read (`read x < file`)
            if s.contains(" < ") || s.contains(" <") {
                continue;
            }
            let mut parts = s.split_whitespace();
            let mut tok = match parts.next() {
                Some(t) => t,
                None => continue,
            };
            while matches!(tok, "builtin" | "command") || (tok.contains('=') && !tok.starts_with('-')) {
                tok = match parts.next() {
                    Some(t) => t,
                    None => break,
                };
            }
            if tok == "read" {
                return true;
            }
        }
    }
    false
}

/// Returns true if a shell `read` invocation requires a real PTY (`script -qefc`) — specifically
/// when `-p` (bash suppresses `-p` prompt unless `[ -t 0 ]`), `-s` (no-echo secret), or `-n`/`-N` is used.
/// Plain `read` / `read var` / `read -r a b` reads directly from FIFO fd 3 via `bash` with zero PTY overhead.
fn shell_read_needs_tty(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() {
        return false;
    }
    for seg in raw.split(&[';', '\n'][..]) {
        let s = seg.trim();
        let mut parts = s.split_whitespace().peekable();
        while let Some(tok) = parts.next() {
            if matches!(tok, "&&" | "||" | "builtin" | "command") || (tok.contains('=') && !tok.starts_with('-')) {
                continue;
            }
            if tok == "read" {
                for opt in parts {
                    if opt == "--" {
                        break;
                    }
                    if !opt.starts_with('-') || opt.len() < 2 {
                        break;
                    }
                    if opt[1..].chars().any(|c| matches!(c, 'p' | 's' | 'n' | 'N')) {
                        return true;
                    }
                }
            }
            break;
        }
    }
    false
}

/// Extracts target shell variable names from a single-line `read` command
/// (e.g. `read -rsp 'API Key: ' KEY; echo` -> `["KEY"]`) so values read inside an
/// inline PTY subshell can be synced back into the parent persistent SSH shell.
fn extract_read_var_names(cmd: &str) -> Vec<String> {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') {
        return Vec::new();
    }
    // Extract first `;`-separated segment that invokes `read`
    let mut in_s = false;
    let mut in_d = false;
    let mut esc = false;
    let mut read_seg = String::new();
    for ch in raw.chars() {
        if esc {
            read_seg.push(ch);
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            read_seg.push(ch);
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d {
            in_s = !in_s;
            read_seg.push(ch);
            continue;
        }
        if ch == '"' && !in_s {
            in_d = !in_d;
            read_seg.push(ch);
            continue;
        }
        if !in_s && !in_d && ch == ';' {
            if read_seg.trim_start().starts_with("read") {
                break;
            }
            read_seg.clear();
            continue;
        }
        read_seg.push(ch);
    }

    // Tokenize respecting quotes
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    in_s = false;
    in_d = false;
    esc = false;
    for ch in read_seg.chars() {
        if esc {
            cur.push(ch);
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d {
            in_s = !in_s;
            continue;
        }
        if ch == '"' && !in_s {
            in_d = !in_d;
            continue;
        }
        if !in_s && !in_d && ch.is_whitespace() {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
            continue;
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }

    let Some(read_pos) = tokens.iter().position(|t| t == "read") else {
        return Vec::new();
    };
    let mut vars = Vec::new();
    let mut idx = read_pos + 1;
    let mut after_double_dash = false;
    while idx < tokens.len() {
        let tok = &tokens[idx];
        if !after_double_dash && tok == "--" {
            after_double_dash = true;
            idx += 1;
            continue;
        }
        if !after_double_dash && tok.starts_with('-') && tok.len() > 1 {
            // Options taking a separate argument when they appear at the end of a flag cluster (e.g. -rsp 'API Key: ', -t 5, -n 1, -d :, -a arr, -i init, -u 3)
            let last_flag = tok.chars().last().unwrap_or(' ');
            if matches!(last_flag, 'p' | 'a' | 'd' | 'i' | 'n' | 'N' | 't' | 'u') {
                idx += 2;
            } else {
                idx += 1;
            }
            continue;
        }
        let is_valid_ident = !tok.is_empty()
            && tok
                .chars()
                .next()
                .map(|c| c.is_ascii_alphabetic() || c == '_')
                .unwrap_or(false)
            && tok.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if is_valid_ident {
            vars.push(tok.clone());
        }
        idx += 1;
    }
    if vars.is_empty() {
        vars.push("REPLY".to_string());
    }
    vars
}

/// Detects single-line shell state-mutating commands (`VAR=...`, `BODY=$(...)`, `export ...`, `unset ...`)
/// that must run in the parent persistent SSH shell so variables persist across sequential commands.
fn is_parent_shell_state_command(trimmed_cmd: &str) -> bool {
    if trimmed_cmd.is_empty()
        || trimmed_cmd.contains('\n')
        || trimmed_cmd.ends_with('&')
        || trimmed_cmd.contains("<<<")
    {
        return false;
    }
    let first_word = trimmed_cmd.split_whitespace().next().unwrap_or("");
    if matches!(first_word, "export" | "unset" | "declare" | "typeset" | "readonly" | "alias" | "unalias")
        && !trimmed_cmd.contains(';')
        && !trimmed_cmd.contains("&&")
        && !trimmed_cmd.contains("||")
        && !trimmed_cmd.contains('|')
    {
        return true;
    }
    // Pure variable assignment: `IDENT=VALUE` with no trailing unquoted command token
    // (properly respects quotes and `$(...)` command substitutions like `BODY=$(python3 -c '...')`)
    let Some(eq_idx) = trimmed_cmd.find('=') else {
        return false;
    };
    let lhs = &trimmed_cmd[..eq_idx];
    if lhs.is_empty()
        || !lhs
            .chars()
            .next()
            .map(|c| c.is_ascii_alphabetic() || c == '_')
            .unwrap_or(false)
        || !lhs.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return false;
    }
    let rhs = &trimmed_cmd[eq_idx + 1..];
    let mut in_s = false;
    let mut in_d = false;
    let mut esc = false;
    let mut paren_depth = 0i32;
    let mut backtick = false;
    for ch in rhs.chars() {
        if esc {
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d && !backtick {
            in_s = !in_s;
            continue;
        }
        if ch == '"' && !in_s && !backtick {
            in_d = !in_d;
            continue;
        }
        if !in_s && !in_d {
            if ch == '`' {
                backtick = !backtick;
                continue;
            }
            if !backtick {
                if ch == '(' {
                    paren_depth += 1;
                    continue;
                }
                if ch == ')' && paren_depth > 0 {
                    paren_depth -= 1;
                    continue;
                }
                if paren_depth == 0 && (ch.is_whitespace() || matches!(ch, ';' | '|' | '&')) {
                    return false;
                }
            }
        }
    }
    !in_s && !in_d && !backtick && paren_depth == 0
}

/// Inline stdin FIFO + PTY pairing guard:
/// Always pair an open stdin FIFO (`<&3 3>&-`) with an inline PTY (`script -qefc`) so `isatty(1) == 1`
/// and libc stdout never 4KB-block-buffers a prompt into a silent deadlock!
/// Unlisted binaries run first with `</dev/null`, fail fast on EOF, and get auto-upgraded to inline PTY + FIFO.
fn needs_inline_stdin_fifo(cmd: &str) -> bool {
    is_inline_progress_command(cmd)
        || needs_inline_tty_prompt(cmd)
        || is_interactive_file_op(cmd)
        || has_interactive_shell_read(cmd)
}

/// Extracts the inner command when a single-line shell command ends with a standalone background `&`
/// (e.g. `firefox &` -> `Some("firefox")`), ignoring `&&`, `>&`, `<&`, `|&`, and `\&`.
fn extract_trailing_background_command(cmd: &str) -> Option<&str> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || !trimmed.ends_with('&') {
        return None;
    }
    let before = &trimmed[..trimmed.len() - 1];
    if before.ends_with('&')
        || before.ends_with('>')
        || before.ends_with('<')
        || before.ends_with('|')
        || before.ends_with('\\')
    {
        return None;
    }
    let inner = before.trim_end();
    if inner.is_empty() {
        None
    } else {
        Some(inner)
    }
}

/// Non-blocking reap of finished background jobs on a persistent Linux SSH shell.
/// Returns `(reaped_output, has_remaining_jobs)`.
pub fn reap_ssh_background_jobs(session_id: &str) -> (String, bool) {
    let shell_arc = {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref().and_then(|map| map.get(session_id)) {
            Some(arc) => Arc::clone(arc),
            None => return (String::new(), false),
        }
    };

    // Never block an actively executing command
    let mut shell = match shell_arc.try_lock() {
        Ok(s) => s,
        Err(_) => return (String::new(), true),
    };
    if !shell.alive || shell.is_switch {
        return (String::new(), false);
    }

    while shell.line_rx.try_recv().is_ok() {}
    let marker = "__AITERM_REAP_DONE__";
    let payload = format!(
        "{{\n__aiterm_reap_jobs 2>/dev/null\nprintf \"{}\\t%s\\n\" \"${{__aiterm_bg_jobs:+1}}\"\n}}\n",
        marker
    );
    if shell
        .stdin
        .write_all(payload.as_bytes())
        .and_then(|_| shell.stdin.flush())
        .is_err()
    {
        return (String::new(), false);
    }

    let deadline = Instant::now() + Duration::from_millis(600);
    let mut lines: Vec<String> = Vec::new();
    let mut has_remaining = false;
    let marker_prefix = format!("{}\t", marker);
    while Instant::now() < deadline {
        match shell.line_rx.recv_timeout(Duration::from_millis(30)) {
            Ok(line) => {
                if let Some(rest) = line.strip_prefix(&marker_prefix) {
                    has_remaining = rest.trim() == "1";
                    break;
                } else if !line.starts_with("__AITERMINAL_SSH_ERR__\t") {
                    lines.push(line);
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    (lines.join("\n").trim_end().to_string(), has_remaining)
}

/// Fast liveliness check for an established persistent SSH shell
pub fn check_ssh_session_alive(session_id: &str) -> bool {
    if is_ssh_reconnecting(session_id) {
        return true;
    }
    let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(map) = guard.as_mut() else { return false; };
    let Some(shell_arc) = map.get(session_id).cloned() else { return false; };
    // Non-blocking lock: if a command is currently holding the shell mutex (e.g. ping / long command),
    // the persistent SSH session is actively in use and alive.
    let mut shell = match shell_arc.try_lock() {
        Ok(s) => s,
        Err(std::sync::TryLockError::WouldBlock) => return true,
        Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner(),
    };
    if !shell.alive {
        map.remove(session_id);
        mark_ssh_switch_session(session_id, false);
        return false;
    }
    let is_dead = match shell.child.try_wait() {
        Ok(Some(_status)) => true,
        Ok(None) => false,
        Err(_) => true,
    };
    if is_dead {
        shell.alive = false;
        kill_pid_tree(shell.child_pid);
        let _ = shell.child.kill();
        map.remove(session_id);
        mark_ssh_switch_session(session_id, false);
        false
    } else {
        true
    }
}

/// Pre-warms persistent SSH command channel in background
pub fn prewarm_persistent_ssh_shell(sess: &RemoteSessionConfig) {
    let session_id = sess.id.clone();
    {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_ref() {
            if let Some(shell_arc) = map.get(&session_id) {
                if let Ok(shell) = shell_arc.try_lock() {
                    if shell.alive {
                        // Never tear down or overwrite an already-alive command channel from background prewarm
                        return;
                    }
                } else {
                    return;
                }
            }
        }
    }

    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    let is_switch_hint = is_network_device_session(sess);
    if let Ok(shell) = spawn_persistent_ssh_shell(
        host,
        port,
        sess.user.as_deref(),
        sess.password.as_deref(),
        sess.key_path.as_deref(),
        sess.jump_host.as_deref(),
        None,
        sess.ssh_algorithms.as_deref(),
        sess.x11_forwarding.unwrap_or(false),
        sess.x11_display.as_deref(),
        is_switch_hint,
        sess.encoding.as_deref(),
    ) {
        let is_sw = shell.is_switch;
        {
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            map.insert(session_id.clone(), Arc::new(Mutex::new(shell)));
        }
        mark_ssh_switch_session(&session_id, is_sw);
        crate::completion::prewarm_remote_host_commands(sess);
    }
}

/// Manually reconnects SSH session and re-establishes command channel and monitoring stream
pub fn reconnect_ssh_session(sess: &RemoteSessionConfig, cwd: Option<&str>) -> Result<SystemMetrics, String> {
    stop_session_monitor(&sess.id);

    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    let is_switch_hint = is_network_device_session(sess);
    let new_shell = spawn_persistent_ssh_shell(
        host,
        port,
        sess.user.as_deref(),
        sess.password.as_deref(),
        sess.key_path.as_deref(),
        sess.jump_host.as_deref(),
        cwd,
        sess.ssh_algorithms.as_deref(),
        sess.x11_forwarding.unwrap_or(false),
        sess.x11_display.as_deref(),
        is_switch_hint,
        sess.encoding.as_deref(),
    )?;

    let detected_hn = new_shell.hostname.clone();
    let detected_os = new_shell.os_name.clone().unwrap_or_else(|| "Linux".to_string());
    let detected_kernel = new_shell.os_kernel.clone();
    let welcome_banner = new_shell.welcome_banner.clone();
    let is_sw = new_shell.is_switch;

    {
        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(sess.id.clone(), Arc::new(Mutex::new(new_shell)));
    }
    mark_ssh_switch_session(&sess.id, is_sw);

    // Asynchronously start status bar monitoring and tab completion cache warmup
    let sess_bg = sess.clone();
    std::thread::spawn(move || {
        crate::completion::prewarm_remote_host_commands(&sess_bg);
        let _ = get_or_create_session_metrics(&sess_bg);
    });

    Ok(SystemMetrics {
        os_name: detected_os,
        os_kernel: detected_kernel,
        hostname: detected_hn,
        cpu_usage: 0.0,
        cpu_cores: 1,
        memory_used_mb: 0,
        memory_total_mb: 0,
        memory_percent: 0.0,
        disk_used_gb: 0.0,
        disk_total_gb: 0.0,
        disk_percent: 0.0,
        disks: Vec::new(),
        uptime: "Ready".to_string(),
        ip: host.to_string(),
        net_upload_speed: "0.0 KB/s".to_string(),
        net_download_speed: "0.0 KB/s".to_string(),
        welcome_banner,
    })
}

/// Identifies non-blocking, single-statement user commands (`ls`, `cd`, `pwd`, `ip addr`, `df -h`, etc.)
/// that can execute directly in the persistent shell without forking a job-controlled background subshell
/// or entering the `read -t` polling loop — cutting LAN execution latency to ~2ms in a single TCP packet!
fn is_fast_direct_ssh_command(trimmed_cmd: &str) -> bool {
    if trimmed_cmd.is_empty()
        || trimmed_cmd.contains('\n')
        || trimmed_cmd.contains('|')
        || trimmed_cmd.contains(';')
        || trimmed_cmd.contains("&&")
        || trimmed_cmd.contains("||")
        || trimmed_cmd.contains('<')
        || trimmed_cmd.contains('$')
        || trimmed_cmd.contains('`')
        || trimmed_cmd.ends_with('&')
    {
        return false;
    }
    let mut parts = trimmed_cmd.split_whitespace();
    let Some(prog) = parts.next() else {
        return false;
    };
    if prog.contains('/') || prog.contains('=') {
        return false;
    }
    let rest: Vec<&str> = parts.collect();
    if rest.iter().any(|&t| {
        matches!(
            t,
            "-f" | "-F" | "--follow" | "-w" | "--watch" | "-i" | "--interactive" | "monitor" | "mon"
        )
    }) {
        return false;
    }
    let lower = prog.to_ascii_lowercase();
    let sub = rest
        .iter()
        .copied()
        .find(|t| !t.starts_with('-'))
        .unwrap_or("")
        .to_ascii_lowercase();
    match lower.as_str() {
        "cd" | "pwd" | "echo" | "printf" | "true" | "false" | "export" | "unset" | "alias"
        | "unalias" | "history" | "type" | "which" | "whereis" | "umask" | "ls" | "ll" | "la"
        | "dir" | "df" | "free" | "uname" | "uptime" | "whoami" | "id" | "groups" | "w"
        | "who" | "last" | "hostname" | "hostnamectl" | "timedatectl" | "localectl" | "date"
        | "cal" | "env" | "printenv" | "lsblk" | "lscpu" | "lsmod" | "lspci" | "lsusb" | "arch"
        | "nproc" | "ps" | "ip" | "ifconfig" | "ss" | "netstat" | "route" | "arp" | "mkdir"
        | "rmdir" | "touch" | "chmod" | "chown" | "ln" | "stat" | "file" | "wc" | "mount"
        | "findmnt" | "blkid" | "swapon" | "sysctl" | "ulimit" | "getent" | "realpath"
        | "readlink" | "basename" | "dirname" | "md5sum" | "sha256sum" | "dmesg" => true,
        "cat" | "head" | "tail" => rest.iter().any(|t| !t.starts_with('-')),
        "systemctl" => matches!(
            sub.as_str(),
            "status" | "is-active" | "is-enabled" | "is-failed" | "list-units" | "list-unit-files" | "list-timers" | "list-sockets" | "show" | "cat"
        ),
        "docker" | "podman" => matches!(
            sub.as_str(),
            "ps" | "images" | "info" | "version" | "network" | "volume" | "inspect" | "stats"
        ) && (sub != "stats" || rest.iter().any(|t| *t == "--no-stream")),
        "git" => matches!(
            sub.as_str(),
            "status" | "branch" | "log" | "diff" | "show" | "remote" | "rev-parse" | "tag" | "config"
        ),
        _ => false,
    }
}

/// Helper to detect and filter out leaked internal bash compound execution AST statements
/// when an interactive PTY shell unexpectedly echoes commands.
fn is_leaked_bash_wrapper_line(s: &str) -> bool {
    let t = s.trim();
    if t == ">" || t == "{" || t == "}" || t == "} </dev/null" || t == "(" || t == ")" {
        return true;
    }
    t.starts_with("> ")
        || t.starts_with("export COLUMNS=")
        || t.starts_with("unset COLUMNS")
        || t.starts_with("export PYTHONUNBUFFERED=")
        || t.starts_with("set -m")
        || t.starts_with("set +m")
        || t.starts_with("trap ':' INT QUIT")
        || t.starts_with("trap ':' CHLD")
        || t.starts_with("trap - CHLD")
        || t.starts_with("history -s ")
        || t.starts_with("__aiterm_")
        || t.starts_with("while kill -0")
        || t.starts_with("if LC_NUMERIC=C read")
        || t.starts_with("if IFS= LC_NUMERIC=C read")
        || t.starts_with("if [ \"$__aiterm_")
        || t.starts_with("if [ \"$PWD\" != \"$__aiterm_")
        || t.starts_with("wait $__aiterm_")
        || (t.starts_with("cd '") && t.ends_with("2>/dev/null;"))
        || t == "cd ~ 2>/dev/null;"
}

/// Executes command through persistent SSH interactive channel with streaming output
pub fn run_ssh_command_streaming<F, C>(
    sess: &RemoteSessionConfig,
    execution_id: &str,
    command: &str,
    cwd: Option<&str>,
    term_cols: Option<u16>,
    mut on_chunk: F,
    is_cancelled: C,
) -> Result<CommandOutputResult, String>
where
    F: FnMut(&str),
    C: Fn() -> bool,
{
    let start = Instant::now();
    let session_id = &sess.id;
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);

    'attempt: for attempt in 0..2 {
        // 1. Get or create persistent SSH shell for session
        let shell_arc = {
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            if let Some(existing) = map.get(session_id) {
                Arc::clone(existing)
            } else {
                drop(guard);
                let is_switch_hint = is_network_device_session(sess);
                let new_shell = spawn_persistent_ssh_shell(
                    host,
                    port,
                    sess.user.as_deref(),
                    sess.password.as_deref(),
                    sess.key_path.as_deref(),
                    sess.jump_host.as_deref(),
                    cwd,
                    sess.ssh_algorithms.as_deref(),
                    sess.x11_forwarding.unwrap_or(false),
                    sess.x11_display.as_deref(),
                    is_switch_hint,
                    sess.encoding.as_deref(),
                )?;
                let is_sw = new_shell.is_switch;
                let arc = Arc::new(Mutex::new(new_shell));
                let mut guard2 = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                guard2.get_or_insert_with(HashMap::new).insert(session_id.clone(), Arc::clone(&arc));
                mark_ssh_switch_session(session_id, is_sw);
                arc
            }
        };

        let desired_x11 = sess.x11_forwarding.unwrap_or(false);
        let desired_x11_display = resolve_effective_x11_display(desired_x11, sess.x11_display.as_deref());
        let mut shell = shell_arc.lock().unwrap_or_else(|e| e.into_inner());
        if !shell.alive
            || shell.x11_forwarding != desired_x11
            || shell.x11_display != desired_x11_display
        {
            drop(shell);
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = guard.as_mut() {
                map.remove(session_id);
            }
            continue;
        }

        // Flush any stale data from pipe
        while shell.line_rx.try_recv().is_ok() {}

        if shell.is_switch {
            let trimmed_cmd = command.trim();

            // 1. Help query check (ends with '?' or '？') - probe switch help without CRLF
            let is_help_query = trimmed_cmd.ends_with('?') || trimmed_cmd.ends_with('？');
            if is_help_query {
                let sess_id = session_id.to_string();
                drop(shell);
                match probe_switch_help(&sess_id, trimmed_cmd) {
                    Ok(help_text) => {
                        for line in help_text.lines() {
                            on_chunk(line);
                        }
                        return Ok(CommandOutputResult {
                            stdout: help_text,
                            stderr: String::new(),
                            exit_code: 0,
                            duration_ms: start.elapsed().as_millis() as u64,
                            cwd: None,
                            hostname: None,
                        });
                    }
                    Err(e) => {
                        return Err(e);
                    }
                }
            }

            // 2. Register active input channel for interactive switch input ([Y/N], pager, etc.)
            let (input_tx, input_rx) = std::sync::mpsc::channel::<String>();
            {
                let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
                let map = senders_guard.get_or_insert_with(HashMap::new);
                map.insert(session_id.to_string(), input_tx);
            }

            struct SshInputCleanup<'a>(&'a str);
            impl<'a> Drop for SshInputCleanup<'a> {
                fn drop(&mut self) {
                    let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(map) = senders_guard.as_mut() {
                        map.remove(self.0);
                    }
                }
            }
            let _cleanup = SshInputCleanup(session_id);

            // Flush any stale data from pipe before sending command
            let drain_start = Instant::now();
            while drain_start.elapsed() < Duration::from_millis(60) {
                if shell.line_rx.recv_timeout(Duration::from_millis(15)).is_err() {
                    break;
                }
            }
            while shell.line_rx.try_recv().is_ok() {}

            let mut full_output = String::new();
            let cmd_payload = format!("{}\r", trimmed_cmd);
            if shell.stdin.write_all(cmd_payload.as_bytes()).and_then(|_| shell.stdin.flush()).is_err() {
                shell.alive = false;
                kill_pid_tree(shell.child_pid);
                if let Some(p) = shell.askpass_file.take() {
                    if p.is_dir() {
                        let _ = std::fs::remove_dir_all(&p);
                    } else {
                        let _ = std::fs::remove_file(&p);
                    }
                }
                drop(shell);
                let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(map) = guard.as_mut() {
                    map.remove(session_id);
                }
                if attempt == 0 {
                    continue;
                }
                return Err("SSH switch session disconnected".to_string());
            }

            let start_time = Instant::now();
            let mut last_activity = Instant::now();
            let max_idle = Duration::from_secs(60);
            let mut has_seen_command_echo = false;
            let mut has_seen_any_output = false;
            let mut auto_page = false;
            let mut after_pager_erase = false;
            let mut disconnected_eof = false;
            let mut pending_inline_prompt = false;
            let mut pending_echo_answer: Option<String> = None;
            let mut deferred_same_prompt: Option<String> = None;

            loop {
                if is_cancelled() {
                    // Send pure Ctrl+C (\x03) without trailing \r\n to avoid accidental blank-line/command execution
                    let _ = shell.stdin.write_all(b"\x03").and_then(|_| shell.stdin.flush());
                    let drain_cancel = Instant::now();
                    while drain_cancel.elapsed() < Duration::from_millis(200) {
                        match shell.line_rx.recv_timeout(Duration::from_millis(25)) {
                            Ok(line) => {
                                let clean_l = apply_backspaces(&line);
                                let tr = clean_l.trim();
                                if is_telnet_prompt(tr) {
                                    shell.last_prompt = tr.to_string();
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    return Ok(CommandOutputResult {
                        stdout: clean_switch_final_output(&full_output, trimmed_cmd),
                        stderr: "^C".to_string(),
                        exit_code: 130,
                        duration_ms: start_time.elapsed().as_millis() as u64,
                        cwd: None,
                        hostname: Some(shell.last_prompt.clone()),
                    });
                }

                // Process interactive input (Space, Enter, Q, [Y/N], AUTO_PAGE_ALL, etc.)
                let mut pager_stopped = false;
                while let Ok(user_input) = input_rx.try_recv() {
                    last_activity = Instant::now();
                    let is_stop = user_input == "\x03"
                        || user_input == "q"
                        || user_input == "Q"
                        || user_input == "c"
                        || user_input == "C"
                        || user_input == "PAGER_STOP"
                        || user_input == "PAGER_QUIT";

                    if is_stop {
                        // Send single 'q' ONLY to exit switch pager cleanly; never append \x03\r\n (which on H3C/Huawei runs 'quit')
                        let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                        let drain_stop = Instant::now();
                        while drain_stop.elapsed() < Duration::from_millis(250) {
                            match shell.line_rx.recv_timeout(Duration::from_millis(25)) {
                                Ok(line) => {
                                    let clean_l = apply_backspaces(&line);
                                    let tr = clean_l.trim();
                                    if is_telnet_prompt(tr) {
                                        shell.last_prompt = tr.to_string();
                                        break;
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        pager_stopped = true;
                        break;
                    } else if user_input == "AUTO_PAGE_ALL" {
                        auto_page = true;
                        let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                    } else if user_input == "STOP_AUTO_PAGE" {
                        auto_page = false;
                    } else {
                        let to_write = user_input;
                        if pending_inline_prompt {
                            let ans_trim = to_write.trim_end_matches(&['\r', '\n'][..]).trim();
                            if !ans_trim.is_empty() {
                                pending_echo_answer = Some(ans_trim.to_string());
                            }
                        }
                        let _ = shell.stdin.write_all(to_write.as_bytes()).and_then(|_| shell.stdin.flush());
                    }
                }
                if pager_stopped {
                    break;
                }

                match shell.line_rx.recv_timeout(Duration::from_millis(40)) {
                    Ok(line) => {
                        last_activity = Instant::now();
                        let clean_line = apply_backspaces(&line);
                        let trimmed = clean_line.trim();

                        // Paging for switch
                        if trimmed == "---- More ----" || trimmed == "--More--" || (trimmed.starts_with("---- More") && trimmed.ends_with("----")) {
                            after_pager_erase = true;
                            if auto_page {
                                let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                                continue;
                            } else {
                                on_chunk(trimmed);
                                continue;
                            }
                        }

                        // Filter out command echo (including switches that strip/alter non-ASCII CJK characters)
                        let is_echo = !has_seen_any_output && is_switch_command_echo(trimmed, trimmed_cmd);
                        if is_echo {
                            has_seen_command_echo = true;
                            deferred_same_prompt = None;
                            continue;
                        }

                        // Check if command is finished by matching prompt
                        if is_telnet_prompt(trimmed) {
                            let prompt_changed = !shell.last_prompt.is_empty() && trimmed != shell.last_prompt;
                            // Accept immediately whenever:
                            // - prompt changed (view transition e.g. `<SW>` <-> `[SW]` <-> `[SW-vlan303]`), OR
                            // - we already saw command echo (`has_seen_command_echo`, e.g. silent `description ...`!), OR
                            // - we already saw output lines (`has_seen_any_output`, e.g. `% Error` or altered echo), OR
                            // - command itself was empty (Enter).
                            // Only defer an identical prompt if NO echo AND NO output arrived yet within 250ms,
                            // and confirm it automatically on the 300ms idle timeout so a suppressed-echo silent
                            // command NEVER hangs for 60 seconds!
                            if !prompt_changed
                                && !trimmed_cmd.is_empty()
                                && !has_seen_command_echo
                                && !has_seen_any_output
                                && start_time.elapsed() < Duration::from_millis(250)
                            {
                                deferred_same_prompt = Some(trimmed.to_string());
                                continue;
                            }
                            shell.last_prompt = trimmed.to_string();
                            break;
                        }

                        deferred_same_prompt = None;
                        has_seen_any_output = true;
                        let line_final = clean_telnet_pager_markers(&clean_line);
                        let line_final_trim = line_final.trim();
                        if after_pager_erase {
                            if line_final_trim.is_empty() {
                                continue;
                            }
                            after_pager_erase = false;
                        }

                        // If the previous line was an inline interactive prompt (`login:`, `Username:`, `[Y/N]:`)
                        // and the switch just echoed back the user's answer (e.g. `admin` or `y`),
                        // merge it onto the same prompt line (`login: admin`) instead of starting a new line!
                        if pending_inline_prompt && !line_final_trim.is_empty() {
                            pending_inline_prompt = false;
                            if let Some(expected) = pending_echo_answer.take() {
                                let matches_echo = line_final_trim == expected
                                    || line_final_trim.ends_with(&format!(": {}", expected))
                                    || line_final_trim.ends_with(&format!(":{}", expected));
                                if matches_echo {
                                    if full_output.ends_with('\n') {
                                        full_output.pop();
                                    }
                                    if !full_output.ends_with(' ') {
                                        full_output.push(' ');
                                    }
                                    full_output.push_str(&expected);
                                    full_output.push('\n');
                                    continue;
                                }
                            }
                        } else if !line_final_trim.is_empty() {
                            pending_echo_answer = None;
                        }

                        if is_interactive_prompt_text(line_final_trim) {
                            pending_inline_prompt = true;
                        }
                        // Store `clean_line` (not `line_final`) so `clean_switch_final_output` runs
                        // `clean_telnet_pager_markers` exactly once and never double-strips indentation.
                        full_output.push_str(&clean_line);
                        full_output.push('\n');
                        on_chunk(&line_final);
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if let Some(ref p) = deferred_same_prompt {
                            if last_activity.elapsed() > Duration::from_millis(300) {
                                shell.last_prompt = p.clone();
                                break;
                            }
                        }
                        if last_activity.elapsed() > Duration::from_millis(500) && !full_output.is_empty() {
                            let trimmed_out = full_output.trim_end();
                            if let Some(last_l) = trimmed_out.lines().last() {
                                if is_telnet_prompt(last_l.trim()) {
                                    shell.last_prompt = last_l.trim().to_string();
                                    break;
                                }
                            }
                        }
                        if last_activity.elapsed() > max_idle {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                        shell.alive = false;
                        disconnected_eof = true;
                        break;
                    }
                }
            }

            if disconnected_eof {
                let last_hn = if shell.last_prompt != "<cr>" && !shell.last_prompt.is_empty() {
                    Some(shell.last_prompt.clone())
                } else {
                    None
                };
                kill_pid_tree(shell.child_pid);
                if let Some(p) = shell.askpass_file.take() {
                    if p.is_dir() {
                        let _ = std::fs::remove_dir_all(&p);
                    } else {
                        let _ = std::fs::remove_file(&p);
                    }
                }
                drop(shell);
                {
                    let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(map) = guard.as_mut() {
                        map.remove(session_id);
                    }
                }
                mark_ssh_switch_session(session_id, false);

                // If user executed quit/exit/logout at top-level view and switch gracefully closed SSH,
                // report clean session exit so frontend closes tab without showing a disconnect error banner.
                if is_switch_exit_command(trimmed_cmd) {
                    return Ok(CommandOutputResult {
                        stdout: clean_switch_final_output(&full_output, trimmed_cmd),
                        stderr: "__AITERMINAL_SESSION_EXITED__".to_string(),
                        exit_code: 0,
                        duration_ms: start_time.elapsed().as_millis() as u64,
                        cwd: None,
                        hostname: last_hn,
                    });
                }
                return Err("SSH switch session disconnected".to_string());
            }

            let safe_hn = if shell.last_prompt != "<cr>" && !shell.last_prompt.is_empty() {
                Some(shell.last_prompt.clone())
            } else {
                None
            };
            return Ok(CommandOutputResult {
                stdout: clean_switch_final_output(&full_output, trimmed_cmd),
                stderr: String::new(),
                exit_code: 0,
                duration_ms: start_time.elapsed().as_millis() as u64,
                cwd: None,
                hostname: safe_hn,
            });
        }

        let is_user_cmd = execution_id.starts_with("output-");
        let target_cwd_opt: Option<&str> = match cwd.map(str::trim).filter(|s| !s.is_empty()) {
            Some(dir) => Some(dir),
            None if is_user_cmd => Some("~"),
            None => None,
        };
        let cd_stmt = match target_cwd_opt {
            Some(target_dir) if shell.last_cwd.as_deref() != Some(target_dir) => {
                if target_dir == "~" {
                    "cd ~ 2>/dev/null;\n".to_string()
                } else {
                    let escaped = target_dir.replace('\'', "'\\''");
                    format!("cd '{}' 2>/dev/null;\n", escaped)
                }
            }
            _ => String::new(),
        };
        // Sync visual column width only when changed since the previous command on this shell
        let cols_stmt = if shell.last_cols != term_cols {
            match term_cols {
                Some(c) if c >= 20 => format!("export COLUMNS={} 2>/dev/null;\n", c),
                _ => "unset COLUMNS 2>/dev/null;\n".to_string(),
            }
        } else {
            String::new()
        };
        let cd_prefix = format!("{}{}", cols_stmt, cd_stmt);

        // Normalize Windows CRLF / stray CR to Unix LF so pasted multiline scripts & heredocs
        // never create ^M filenames or break heredoc terminators on remote Linux shells.
        let normalized_command = command.replace("\r\n", "\n").replace('\r', "\n");
        let command = normalized_command.as_str();
        let mut force_inline_pty_retry = false;

        let safe_exec_tag = execution_id.replace('-', "_");
        let trimmed_cmd = command.trim();
        let history_record_stmt = if is_user_cmd {
            let escaped_hist = trimmed_cmd.replace('\'', "'\\''");
            if !escaped_hist.is_empty() && !escaped_hist.contains('\n') {
                format!(
                    "history -s '{}' 2>/dev/null; printf '%s\\n' '{}' >> \"${{HISTFILE:-$HOME/.bash_history}}\" 2>/dev/null;\n",
                    escaped_hist, escaped_hist
                )
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        for pty_pass in 0..2 {
        let pass_tag = if pty_pass == 0 {
            safe_exec_tag.clone()
        } else {
            format!("{}_pty", safe_exec_tag)
        };
        let meta_prefix = format!("__AITERMINAL_META_{}__", pass_tag);
        let subdone_prefix = format!("__AITERMINAL_SUBDONE_{}__", pass_tag);

        let use_inline_fifo = is_user_cmd
            && trimmed_cmd != "jobs"
            && trimmed_cmd != "jobs -l"
            && extract_trailing_background_command(trimmed_cmd).is_none()
            && (force_inline_pty_retry || needs_inline_stdin_fifo(trimmed_cmd));

        let payload = if !is_user_cmd && execution_id.starts_with("probe_") {
            // Fast-path for lightweight internal probes (Tab completion, metrics, history):
            // Execute directly without background subshell or read-timeout polling loop (~2ms latency).
            format!(
                "{{\n{}{}\n__aiterm_ec=$?\nprintf \"{}\\t%d\\t%s\\t%s\\t%s\\n\" \"$__aiterm_ec\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n}}\n",
                cd_prefix, command, meta_prefix
            )
        } else if is_user_cmd && (trimmed_cmd == "jobs" || trimmed_cmd == "jobs -l") {
            let list_arg = if trimmed_cmd == "jobs -l" { " -l" } else { "" };
            format!(
                "{{\n{}__aiterm_list_jobs{} 2>/dev/null\nprintf \"{}\\t0\\t%s\\t%s\\t%s\\n\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n{}}}\n",
                cd_prefix, list_arg, meta_prefix, history_record_stmt
            )
        } else if is_user_cmd
            && !force_inline_pty_retry
            && !use_inline_fifo
            && (is_fast_direct_ssh_command(trimmed_cmd) || is_parent_shell_state_command(trimmed_cmd))
        {
            // Ultra-low-latency direct execution path for non-blocking commands (`ls`, `cd`, `pwd`, `ip addr`, `df -h`, etc.):
            // Runs directly in the persistent shell with stdin redirected from `/dev/null` (so builtins like `cd`/`export`
            // update shell state directly without forking a subshell), and flushes output + META in a single TCP burst
            // (eliminating both `read -t` polling sleep and Windows 200ms TCP Delayed-ACK + Nagle stall!).
            format!(
                "{{\n{}__aiterm_reap_jobs 2>/dev/null\n{{\n{}\n}} </dev/null\n__aiterm_ec=$?\nprintf \"{}\\t%d\\t%s\\t%s\\t%s\\n\" \"$__aiterm_ec\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n{}}}\n",
                cd_prefix,
                command,
                meta_prefix,
                if pty_pass == 0 { history_record_stmt.as_str() } else { "" }
            )
        } else if let Some(bg_inner) = if is_user_cmd {
            extract_trailing_background_command(trimmed_cmd)
        } else {
            None
        } {
            let safe_label = bg_inner.replace('|', "/").replace('\'', "'\\''");
            format!(
                "{{\n{}__aiterm_reap_jobs 2>/dev/null\n__aiterm_bg_seq=$(( ${{__aiterm_bg_seq:-0}} + 1 ))\n__aiterm_jid=$__aiterm_bg_seq\n__aiterm_rcf=\"/tmp/.aiterm_bg_${{$}}_${{__aiterm_jid}}.rc\"\n__aiterm_errf=\"/tmp/.aiterm_bg_${{$}}_${{__aiterm_jid}}.err\"\nrm -f \"$__aiterm_rcf\" \"$__aiterm_errf\" 2>/dev/null\n(\n  export PYTHONUNBUFFERED=1 2>/dev/null\n  {{\n{}\n  }}\n  __aiterm_bg_rc=$?\n  printf \"%d\" \"$__aiterm_bg_rc\" > \"$__aiterm_rcf\"\n) </dev/null >/dev/null 2>\"$__aiterm_errf\" &\n__aiterm_jpid=$!\nprintf \"[%d] %d\\n\" \"$__aiterm_jid\" \"$__aiterm_jpid\"\nsleep 0.2 2>/dev/null\nif [ -f \"$__aiterm_rcf\" ]; then\n  __aiterm_jrc=\"$(cat \"$__aiterm_rcf\" 2>/dev/null)\"\n  [ -z \"$__aiterm_jrc\" ] && __aiterm_jrc=0\n  if [ \"$__aiterm_jrc\" = \"0\" ]; then\n    printf \"[%d]+  Done                    %s\\n\" \"$__aiterm_jid\" '{}'\n  else\n    printf \"[%d]+  Exit %-18s %s\\n\" \"$__aiterm_jid\" \"$__aiterm_jrc\" '{}'\n    if [ -s \"$__aiterm_errf\" ]; then head -n 5 \"$__aiterm_errf\" 2>/dev/null; fi\n  fi\n  rm -f \"$__aiterm_rcf\" \"$__aiterm_errf\" 2>/dev/null\n  [ -z \"$__aiterm_bg_jobs\" ] && __aiterm_bg_seq=0\nelse\n  __aiterm_entry=\"${{__aiterm_jid}}|${{__aiterm_jpid}}|${{__aiterm_rcf}}|${{__aiterm_errf}}|\"\n  __aiterm_entry=\"${{__aiterm_entry}}\"'{}'\n  if [ -z \"$__aiterm_bg_jobs\" ]; then __aiterm_bg_jobs=\"$__aiterm_entry\"; else __aiterm_bg_jobs=\"${{__aiterm_bg_jobs}}\n${{__aiterm_entry}}\"; fi\nfi\nprintf \"{}\\t0\\t%s\\t%s\\t%s\\n\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n{}}}\n",
                cd_prefix, bg_inner, safe_label, safe_label, safe_label, meta_prefix, history_record_stmt
            )
        } else {
            let reap_stmt = if is_user_cmd {
                "__aiterm_reap_jobs 2>/dev/null\n"
            } else {
                ""
            };
            let has_shell_read = has_interactive_shell_read(trimmed_cmd);
            let read_requires_pty = has_shell_read && shell_read_needs_tty(trimmed_cmd);
            let read_sync_vars = if has_shell_read && !trimmed_cmd.contains('\n') {
                extract_read_var_names(trimmed_cmd)
            } else {
                Vec::new()
            };
            let read_vars_file = format!("/tmp/.aiterm_rv_${{$}}_{}.sh", pass_tag);
            let parent_read_vars_import = if !read_sync_vars.is_empty() {
                format!(
                    "if [ -f \"{0}\" ]; then . \"{0}\" 2>/dev/null; rm -f \"{0}\" 2>/dev/null; fi\n",
                    read_vars_file
                )
            } else {
                String::new()
            };
            let use_inline_pty = is_user_cmd
                && (force_inline_pty_retry
                    || is_inline_progress_command(trimmed_cmd)
                    || needs_inline_tty_prompt(trimmed_cmd)
                    || is_interactive_file_op(trimmed_cmd)
                    || read_requires_pty);
            let exec_body = if use_inline_pty || has_shell_read {
                if trimmed_cmd.contains('\n') || has_shell_read {
                    // Use a Base64-decoded temp bash script so multi-line scripts, nested quotes,
                    // CJK literals, `read`, background jobs (`&`), and `wait` execute cleanly.
                    // Only wrap inside `script -qefc` when a real TTY is actually required (e.g. `read -p` / `read -s`
                    // or interactive progress/TTY tools); bare `read` / `read var` runs directly on FIFO fd 3 via `bash`.
                    // For single-line `read ... VAR`, persist read variables back into the parent SSH shell via a 0600 file.
                    use base64::Engine as _;
                    let script_src = if !read_sync_vars.is_empty() {
                        let var_list = read_sync_vars.join(" ");
                        format!(
                            "{}\n__ait_rrc=$?\nif [ $__ait_rrc -eq 0 ]; then (umask 077; declare -p {} > \"$__AITERM_RV_FILE\" 2>/dev/null); fi\nexit $__ait_rrc\n",
                            command, var_list
                        )
                    } else {
                        command.to_string()
                    };
                    let b64 = base64::engine::general_purpose::STANDARD.encode(script_src.as_bytes());
                    let rv_env = if !read_sync_vars.is_empty() {
                        format!("export __AITERM_RV_FILE=\"{}\"\n  rm -f \"$__AITERM_RV_FILE\" 2>/dev/null\n  ", read_vars_file)
                    } else {
                        String::new()
                    };
                    if use_inline_pty {
                        format!(
                            "{}__aiterm_sf=\"/tmp/.aiterm_sc_${{$}}_{}.sh\"\n  (umask 077; printf '%s' '{}' | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > \"$__aiterm_sf\")\n  if command -v script >/dev/null 2>&1 && script --version 2>&1 | grep -qi util-linux; then\n    script -qefc 'stty -echo cols '\"${{COLUMNS:-100}}\"' 2>/dev/null; bash \"'\"$__aiterm_sf\"'\"' /dev/null\n  else\n    bash \"$__aiterm_sf\"\n  fi\n  __aiterm_sc_ec=$?\n  rm -f \"$__aiterm_sf\" 2>/dev/null\n  (exit $__aiterm_sc_ec)",
                            rv_env, pass_tag, b64
                        )
                    } else {
                        format!(
                            "{}__aiterm_sf=\"/tmp/.aiterm_sc_${{$}}_{}.sh\"\n  (umask 077; printf '%s' '{}' | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > \"$__aiterm_sf\")\n  bash \"$__aiterm_sf\"\n  __aiterm_sc_ec=$?\n  rm -f \"$__aiterm_sf\" 2>/dev/null\n  (exit $__aiterm_sc_ec)",
                            rv_env, pass_tag, b64
                        )
                    }
                } else {
                    let escaped_script_cmd = trimmed_cmd.replace('\'', "'\\''");
                    format!(
                        "if command -v script >/dev/null 2>&1 && script --version 2>&1 | grep -qi util-linux; then\n    script -qefc 'stty -echo cols '\"${{COLUMNS:-100}}\"' 2>/dev/null; {}' /dev/null\n  else\n    {{\n{}\n    }}\n  fi",
                        escaped_script_cmd, command
                    )
                }
            } else {
                format!("{{\n{}\n}}", command)
            };
            let (fifo_open, subshell_stdin, fifo_stdin_case, fifo_sigint_ctrl_c, fifo_cleanup) = if use_inline_fifo {
                (
                    format!(
                        "__aiterm_fifo=\"/tmp/.aiterm_in_${{$}}_{}\"\nrm -f \"$__aiterm_fifo\" 2>/dev/null\nmkfifo \"$__aiterm_fifo\" 2>/dev/null\nexec 3<>\"$__aiterm_fifo\"\n",
                        pass_tag
                    ),
                    "<&3 3>&-",
                    "      *__AITERM_STDIN__:*)\n        printf '%s\\n' \"${__aiterm_ctrl#*__AITERM_STDIN__:}\" >&3 2>/dev/null\n        ;;\n",
                    "        printf '\\003' >&3 2>/dev/null\n",
                    "exec 3>&- 2>/dev/null\nrm -f \"$__aiterm_fifo\" 2>/dev/null\n",
                )
            } else {
                (String::new(), "</dev/null", "", "", "")
            };
            // Key architectural design:
            // 1. Wrap in compound block { ... } so bash -s parses the entire script into AST before execution,
            //    preventing read inside while loop from consuming remaining script commands.
            // 2. Isolate subshell stdin (either /dev/null or dedicated FIFO fd 3 for interactive [y/N] / password commands)
            //    so child commands cannot steal __AITERM_SIGINT__ from the parent control loop.
            // 3. Enable set -m + `trap ':' CHLD` so `SIGCHLD` interrupts `read -t` immediately when the subshell exits,
            //    and emit SUBDONE only if `$PWD` actually changed inside the subshell to avoid 2-packet Nagle stalls!
            format!(
                "{{\n{}{}{}__aiterm_orig_pwd=\"$PWD\"\nexport PYTHONUNBUFFERED=1 2>/dev/null\ntrap ':' CHLD 2>/dev/null\nset -m 2>/dev/null\n(\n  trap - CHLD 2>/dev/null\n  trap ':' INT QUIT 2>/dev/null\n  export PYTHONUNBUFFERED=1 2>/dev/null\n  {}\n  __aiterm_sub_ec=$?\n  if [ \"$PWD\" != \"$__aiterm_orig_pwd\" ]; then printf \"{}\\t%d\\t%s\\n\" \"$__aiterm_sub_ec\" \"$PWD\"; fi\n  exit $__aiterm_sub_ec\n) {} &\n__aiterm_subpid=$!\nset +m 2>/dev/null\n__aiterm_cancelled=0\n__aiterm_w=0\nwhile kill -0 $__aiterm_subpid 2>/dev/null; do\n  __aiterm_t=0.025; if [ $__aiterm_w -lt 4 ]; then __aiterm_t=0.005; __aiterm_w=$((__aiterm_w + 1)); fi\n  if IFS= LC_NUMERIC=C read -r -t $__aiterm_t __aiterm_ctrl 2>/dev/null; then\n    case \"$__aiterm_ctrl\" in\n{}      *__AITERM_SIGINT__*)\n        __aiterm_cancelled=1\n        printf \"^C\"\n{}        pkill -INT -P $__aiterm_subpid 2>/dev/null; kill -INT -$__aiterm_subpid $__aiterm_subpid 2>/dev/null\n        ;;\n      *__AITERM_SIGKILL__*)\n        __aiterm_cancelled=1\n        exec 3>&- 2>/dev/null; pkill -KILL -P $__aiterm_subpid 2>/dev/null; kill -KILL -$__aiterm_subpid $__aiterm_subpid 2>/dev/null\n        break\n        ;;\n    esac\n  fi\ndone\ntrap - CHLD 2>/dev/null\nwait $__aiterm_subpid 2>/dev/null\n__aiterm_ec=$?\n{}{}if [ \"$__aiterm_cancelled\" = \"1\" ]; then __aiterm_ec=130; fi\nprintf \"{}\\t%d\\t%s\\t%s\\t%s\\n\" \"$__aiterm_ec\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n{}}}\n",
                cd_prefix,
                reap_stmt,
                fifo_open,
                exec_body,
                subdone_prefix,
                subshell_stdin,
                fifo_stdin_case,
                fifo_sigint_ctrl_c,
                fifo_cleanup,
                parent_read_vars_import,
                meta_prefix,
                if pty_pass == 0 { history_record_stmt.as_str() } else { "" }
            )
        };
        let used_inline_pty_this_pass = is_user_cmd
            && (force_inline_pty_retry
                || is_inline_progress_command(trimmed_cmd)
                || needs_inline_tty_prompt(trimmed_cmd)
                || is_interactive_file_op(trimmed_cmd)
                || has_interactive_shell_read(trimmed_cmd));
        let pass_start = Instant::now();

        // Register interactive stdin channel for inline [y/N] confirmation / password forwarding
        struct LinuxSshInputCleanup<'a>(&'a str, bool);
        impl<'a> Drop for LinuxSshInputCleanup<'a> {
            fn drop(&mut self) {
                if self.1 {
                    let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(map) = senders_guard.as_mut() {
                        map.remove(self.0);
                    }
                }
            }
        }
        let linux_input_rx = if use_inline_fifo {
            let (tx, rx) = std::sync::mpsc::channel::<String>();
            let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
            senders_guard
                .get_or_insert_with(HashMap::new)
                .insert(session_id.to_string(), tx);
            Some(rx)
        } else {
            None
        };
        let _linux_input_cleanup = LinuxSshInputCleanup(session_id, use_inline_fifo);

        if shell.stdin.write_all(payload.as_bytes()).and_then(|_| shell.stdin.flush()).is_err() {
            shell.alive = false;
            kill_pid_tree(shell.child_pid);
            drop(shell);
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = guard.as_mut() {
                map.remove(session_id);
            }
            if attempt == 0 {
                continue 'attempt;
            }
            return Err("SSH session timed out or disconnected, please click Reconnect".to_string());
        }

        let mut clean_lines: Vec<String> = Vec::new();
        let mut last_clean_was_cr = false;
        let mut detected_cwd: Option<String> = None;
        let mut subshell_pwd: Option<String> = None;
        let mut detected_hostname: Option<String> = None;
        let mut exit_code: i32 = 0;
        let mut disconnected_unexpectedly = false;
        let mut cancel_sent = false;
        let mut sigkill_sent = false;
        let mut cancel_time: Option<Instant> = None;
        let subdone_marker = format!("{}\t", subdone_prefix);
        let meta_marker = format!("{}\t", meta_prefix);

        loop {
            // Forward inline user confirmation / password responses (e.g. `y` for `dnf install`) into the remote FIFO
            if let Some(ref rx) = linux_input_rx {
                while let Ok(user_in) = rx.try_recv() {
                    let clean_in = user_in.trim_end_matches(&['\r', '\n'][..]);
                    let msg = format!("__AITERM_STDIN__:{}\n", clean_in);
                    let _ = shell.stdin.write_all(msg.as_bytes()).and_then(|_| shell.stdin.flush());
                }
            }

            // On Ctrl+C: send clean __AITERM_SIGINT__\n (never prepend \x18/\x08 control bytes under -T raw pipes!)
            if is_cancelled() && !cancel_sent {
                cancel_sent = true;
                cancel_time = Some(Instant::now());
                let _ = shell.stdin.write_all(b"__AITERM_SIGINT__\n").and_then(|_| shell.stdin.flush());
            }

            if let Some(t) = cancel_time {
                // Stage 2 (1.5s): escalate to SIGKILL inside the remote subshell while keeping the SSH channel alive
                if !sigkill_sent && t.elapsed() > Duration::from_millis(1500) {
                    sigkill_sent = true;
                    let _ = shell.stdin.write_all(b"__AITERM_SIGKILL__\n").and_then(|_| shell.stdin.flush());
                }

                // Stage 3 (3.5s): last-resort channel reset only if the remote transport itself is completely unresponsive
                if t.elapsed() > Duration::from_millis(3500) {
                    mark_ssh_reconnecting(session_id, true);
                    shell.alive = false;
                    kill_pid_tree(shell.child_pid);
                    if let Some(p) = shell.askpass_file.take() {
                        if p.is_dir() {
                            let _ = std::fs::remove_dir_all(&p);
                        } else {
                            let _ = std::fs::remove_file(&p);
                        }
                    }
                    drop(shell);
                    {
                        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(map) = guard.as_mut() {
                            map.remove(session_id);
                        }
                    }
                    let sess_bg = sess.clone();
                    let sid_bg = session_id.to_string();
                    std::thread::spawn(move || {
                        prewarm_persistent_ssh_shell(&sess_bg);
                        mark_ssh_reconnecting(&sid_bg, false);
                    });

                    return Ok(CommandOutputResult {
                        stdout: clean_lines.join("\n"),
                        stderr: "^C".to_string(),
                        exit_code: 130,
                        duration_ms: start.elapsed().as_millis() as u64,
                        cwd: detected_cwd,
                        hostname: detected_hostname,
                    });
                }
            }

            match shell.line_rx.recv_timeout(Duration::from_millis(15)) {
                Ok(line) => {
                    if let Some((before, rest)) = line.split_once(&subdone_marker) {
                        if !before.is_empty() {
                            clean_lines.push(before.to_string());
                            on_chunk(before);
                        }
                        let parts: Vec<&str> = rest.split('\t').collect();
                        if let Some(pwd) = parts.get(1) {
                            let pwd_trim = pwd.trim();
                            if !pwd_trim.is_empty() {
                                subshell_pwd = Some(pwd_trim.to_string());
                            }
                        }
                        continue;
                    }
                    if let Some((before, rest)) = line.split_once(&meta_marker) {
                        if !before.is_empty() {
                            clean_lines.push(before.to_string());
                            on_chunk(before);
                        }
                        let parts: Vec<&str> = rest.split('\t').collect();
                        if let Some(ec_str) = parts.first() {
                            exit_code = ec_str.trim().parse::<i32>().unwrap_or(0);
                        }
                        let home_trim = parts.get(2).map(|s| s.trim()).unwrap_or("");
                        let final_pwd = subshell_pwd
                            .as_deref()
                            .or_else(|| parts.get(1).map(|s| s.trim()))
                            .unwrap_or("");
                        if !final_pwd.is_empty() {
                            if !home_trim.is_empty() && final_pwd == home_trim {
                                detected_cwd = Some("~".to_string());
                            } else {
                                detected_cwd = Some(final_pwd.to_string());
                            }
                        }
                        if let Some(hn) = parts.get(3) {
                            let hn_trim = hn.trim();
                            if !hn_trim.is_empty() {
                                detected_hostname = Some(hn_trim.to_string());
                            }
                        }
                        break;
                    } else if let Some(err_msg) = line.strip_prefix("__AITERMINAL_SSH_ERR__\t") {
                        clean_lines.push(err_msg.to_string());
                        on_chunk(err_msg);
                    } else if let Some(prompt_body) = line.strip_prefix('\x1e') {
                        // Live unterminated interactive prompt flushed from stdout reader
                        last_clean_was_cr = false;
                        clean_lines.push(prompt_body.to_string());
                        on_chunk(&line);
                    } else {
                        if line == "\n" {
                            last_clean_was_cr = false;
                            on_chunk("\n");
                            continue;
                        }
                        let is_cr = line.starts_with('\r');
                        let body = if is_cr { &line[1..] } else { line.as_str() };
                        let trimmed = body.trim();
                        // Defense-in-depth: if remote shell had PTY echo enabled, filter out leaked bash compound AST script
                        if is_leaked_bash_wrapper_line(trimmed) {
                            continue;
                        }
                        if clean_lines.is_empty() && trimmed.is_empty() {
                            continue;
                        }
                        if last_clean_was_cr {
                            if let Some(last) = clean_lines.last_mut() {
                                *last = body.to_string();
                            } else {
                                clean_lines.push(body.to_string());
                            }
                        } else {
                            clean_lines.push(body.to_string());
                        }
                        last_clean_was_cr = is_cr;
                        on_chunk(&line);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    // Await streaming output until completion or user interrupt (Ctrl+C)
                    continue;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    disconnected_unexpectedly = true;
                    break;
                }
            }
        }

        if disconnected_unexpectedly {
            shell.alive = false;
            kill_pid_tree(shell.child_pid);
            if let Some(p) = shell.askpass_file.take() {
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(&p);
                } else {
                    let _ = std::fs::remove_file(&p);
                }
            }
            drop(shell);
            {
                let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(map) = guard.as_mut() {
                    map.remove(session_id);
                }
            }
            // Transparently retry once on dead connection before initial output
            if attempt == 0 && clean_lines.is_empty() && command.trim() != "exit" {
                continue 'attempt;
            }
            if command.trim() != "exit" {
                return Err("SSH session timed out or disconnected, please click Reconnect".to_string());
            }
            if clean_lines.last().map(|s| s.is_empty()).unwrap_or(false) {
                clean_lines.pop();
            }
            return Ok(CommandOutputResult {
                stdout: clean_lines.join("\n"),
                stderr: if cancel_sent { "^C".to_string() } else { String::new() },
                exit_code: if cancel_sent { 130 } else { exit_code },
                duration_ms: start.elapsed().as_millis() as u64,
                cwd: detected_cwd,
                hostname: detected_hostname,
            });
        }

        // Trim trailing newline from prompt delimiter
        if clean_lines.last().map(|s| s.is_empty()).unwrap_or(false) {
            clean_lines.pop();
        }

        // Dynamic self-learning & seamless in-place inline-PTY retry for unlisted `/dev/tty`-only binaries:
        // If a single user command ran without `script -qefc`, exited immediately with an unanswered
        // password prompt or missing-TTY error, learn it and transparently retry in-place with inline PTY!
        if pty_pass == 0
            && is_user_cmd
            && !used_inline_pty_this_pass
            && !cancel_sent
            && !disconnected_unexpectedly
            && should_auto_retry_inline_pty(trimmed_cmd, &clean_lines, exit_code, pass_start.elapsed())
        {
            remember_dynamic_inline_pty(trimmed_cmd);
            force_inline_pty_retry = true;
            drop(_linux_input_cleanup);
            on_chunk("\x1f__AITERM_RESET__");
            continue;
        }

        shell.last_cols = term_cols;
        if let Some(ref cwd_now) = detected_cwd {
            // Note: if a subshell changed `$PWD` (`subshell_pwd`), the parent persistent shell is still
            // at the prior directory until the next `cd`, so only mark `last_cwd` synchronized when
            // `$PWD` of the persistent shell itself matches `cwd_now`!
            if subshell_pwd.is_none() {
                shell.last_cwd = Some(cwd_now.clone());
            } else {
                shell.last_cwd = None;
            }
        } else {
            shell.last_cwd = None;
        }

        return Ok(CommandOutputResult {
            stdout: clean_lines.join("\n"),
            stderr: if cancel_sent { "^C".to_string() } else { String::new() },
            exit_code: if cancel_sent { 130 } else { exit_code },
            duration_ms: start.elapsed().as_millis() as u64,
            cwd: detected_cwd,
            hostname: detected_hostname,
        });
        } // end for pty_pass in 0..2
    }

    Err("Failed to establish persistent SSH command channel".to_string())
}

/// Executes a silent utility command (e.g., `dir`, `more`, `mkdir`, `rename`, `delete`)
/// over an established SSH switch CLI session with automatic paging enabled.
pub fn run_ssh_switch_utility_command(
    sess: &RemoteSessionConfig,
    command: &str,
    timeout_secs: u64,
    auto_confirm: bool,
) -> Result<String, String> {
    let session_id = &sess.id;
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);

    let shell_arc = {
        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if let Some(existing) = map.get(session_id) {
            Arc::clone(existing)
        } else {
            drop(guard);
            let new_shell = spawn_persistent_ssh_shell(
                host,
                port,
                sess.user.as_deref(),
                sess.password.as_deref(),
                sess.key_path.as_deref(),
                sess.jump_host.as_deref(),
                None,
                sess.ssh_algorithms.as_deref(),
                sess.x11_forwarding.unwrap_or(false),
                sess.x11_display.as_deref(),
                true,
                sess.encoding.as_deref(),
            )?;
            let is_sw = new_shell.is_switch;
            let arc = Arc::new(Mutex::new(new_shell));
            let mut guard2 = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            guard2.get_or_insert_with(HashMap::new).insert(session_id.clone(), Arc::clone(&arc));
            mark_ssh_switch_session(session_id, is_sw);
            arc
        }
    };

    let mut shell = shell_arc.lock().unwrap_or_else(|e| e.into_inner());
    if !shell.alive {
        return Err("SSH switch session is not connected".to_string());
    }
    if !shell.is_switch {
        return Err("SSH session is not a network switch".to_string());
    }

    // Drain any residual data
    while shell.line_rx.try_recv().is_ok() {}

    // On Cisco IOS config views (`Switch(config)#`), prefix `do ` for exec-level file commands
    let trimmed_cmd = command.trim();
    let effective_cmd = if shell.last_prompt.contains("(config") && !trimmed_cmd.to_ascii_lowercase().starts_with("do ") {
        format!("do {}", trimmed_cmd)
    } else {
        trimmed_cmd.to_string()
    };

    let payload = format!("{}\r", effective_cmd);
    shell
        .stdin
        .write_all(payload.as_bytes())
        .and_then(|_| shell.stdin.flush())
        .map_err(|e| format!("Failed to send switch utility command: {}", e))?;

    let start_time = Instant::now();
    let mut last_activity = Instant::now();
    let max_wait = Duration::from_secs(timeout_secs.max(5));
    let mut full_output = String::new();
    let mut has_seen_echo = false;
    let mut has_seen_output = false;
    let mut confirmed = false;
    let mut deferred_same_prompt: Option<String> = None;

    loop {
        if start_time.elapsed() > max_wait || last_activity.elapsed() > Duration::from_secs(8) {
            break;
        }
        match shell.line_rx.recv_timeout(Duration::from_millis(40)) {
            Ok(line) => {
                last_activity = Instant::now();
                let clean_line = apply_backspaces(&line);
                let trimmed = clean_line.trim();

                if trimmed == "---- More ----"
                    || trimmed == "--More--"
                    || (trimmed.starts_with("---- More") && trimmed.ends_with("----"))
                {
                    let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                    continue;
                }

                if auto_confirm && !confirmed && is_interactive_prompt_text(trimmed) {
                    confirmed = true;
                    let _ = shell.stdin.write_all(b"Y\r").and_then(|_| shell.stdin.flush());
                    continue;
                }

                let is_echo = !has_seen_output && is_switch_command_echo(trimmed, &effective_cmd);
                if is_echo {
                    has_seen_echo = true;
                    deferred_same_prompt = None;
                    continue;
                }

                if is_telnet_prompt(trimmed) {
                    let prompt_changed = !shell.last_prompt.is_empty() && trimmed != shell.last_prompt;
                    if !prompt_changed
                        && !effective_cmd.is_empty()
                        && !has_seen_echo
                        && !has_seen_output
                        && start_time.elapsed() < Duration::from_millis(250)
                    {
                        deferred_same_prompt = Some(trimmed.to_string());
                        continue;
                    }
                    shell.last_prompt = trimmed.to_string();
                    break;
                }

                deferred_same_prompt = None;
                has_seen_output = true;
                // Store `clean_line` so `clean_switch_final_output` cleans pager markers once.
                full_output.push_str(&clean_line);
                full_output.push('\n');
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if let Some(ref p) = deferred_same_prompt {
                    if last_activity.elapsed() > Duration::from_millis(300) {
                        shell.last_prompt = p.clone();
                        break;
                    }
                }
                if last_activity.elapsed() > Duration::from_millis(800) && has_seen_output {
                    if let Some(last_l) = full_output.trim_end().lines().last() {
                        if is_telnet_prompt(last_l.trim()) {
                            shell.last_prompt = last_l.trim().to_string();
                            break;
                        }
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                shell.alive = false;
                return Err("SSH switch session disconnected".to_string());
            }
        }
    }

    Ok(clean_switch_final_output(&full_output, &effective_cmd))
}

/// Executes lightweight probe over persistent SSH channel
pub fn run_ssh_quick_probe(
    sess: &RemoteSessionConfig,
    probe_cmd: &str,
    cwd: Option<&str>,
) -> Result<String, String> {
    if is_ssh_session_switch(&sess.id) {
        return Err("Session is a network switch; quick Linux probes are prohibited".to_string());
    }
    let probe_id = format!(
        "probe_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let res = run_ssh_command_streaming(sess, &probe_id, probe_cmd, cwd, None, |_| {}, || false)?;
    Ok(res.stdout)
}

/// Retrieves native command history for session
pub fn get_session_command_history(sess: Option<&RemoteSessionConfig>) -> Vec<String> {
    if let Some(s) = sess {
        if s.session_type == "ssh" {
            // Network switch CLI appliances do not have bash/zsh history files; skip probe to avoid hanging switch shell
            let is_switch = {
                let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                guard.as_ref()
                    .and_then(|map| map.get(&s.id))
                    .map(|arc| arc.lock().unwrap_or_else(|e| e.into_inner()).is_switch)
                    .unwrap_or(false)
            };
            if is_switch {
                return Vec::new();
            }
            let hist_cmd = "cat \"${HISTFILE:-$HOME/.bash_history}\" ~/.zsh_history 2>/dev/null | sed 's/^: [0-9]*:[0-9]*;//' | grep -v '^#[0-9]\\{9,\\}$' | tail -n 500";
            if let Ok(out) = run_ssh_quick_probe(s, hist_cmd, None) {
                let mut list: Vec<String> = Vec::new();
                for line in out.lines() {
                    let t = line.trim();
                    if t.is_empty()
                        || t.contains("__AITERMINAL_")
                        || t.starts_with("shopt -s expand_aliases")
                        || t.starts_with("export HISTFILE=")
                    {
                        continue;
                    }
                    if list.last().map(|last| last != t).unwrap_or(true) {
                        list.push(t.to_string());
                    }
                }
                return list;
            }
            return Vec::new();
        }
    }

    get_local_system_history()
}

/// Executes remote SSH command with working directory and hostname tracking
pub fn run_ssh_command_with_cwd(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    command: &str,
    cwd: Option<&str>,
    timeout_ms: u64,
) -> Result<CommandOutputResult, String> {
    let cd_prefix = match cwd {
        Some(dir) if !dir.trim().is_empty() && dir.trim() != "~" => {
            let escaped = dir.trim().replace('\'', "'\\''");
            format!("cd '{}' 2>/dev/null;\n", escaped)
        }
        _ => String::new(),
    };

    let wrapped_cmd = format!(
        "{}{}\n__aiterm_ec=$?\nprintf \"\\n__AITERMINAL_META__\\t%s\\t%s\\t%s\\n\" \"$(pwd 2>/dev/null)\" \"$HOME\" \"$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"\nexit $__aiterm_ec",
        cd_prefix, command
    );

    let mut res = run_ssh_command(host, port, user, password, key_path, jump_host, &wrapped_cmd, timeout_ms)?;

    let mut clean_lines: Vec<&str> = Vec::new();
    let mut detected_cwd: Option<String> = None;
    let mut detected_hostname: Option<String> = None;

    for line in res.stdout.lines() {
        if let Some(rest) = line.strip_prefix("__AITERMINAL_META__\t") {
            let parts: Vec<&str> = rest.split('\t').collect();
            if let Some(pwd) = parts.first() {
                let pwd_trim = pwd.trim();
                let home_trim = parts.get(1).map(|s| s.trim()).unwrap_or("");
                if !pwd_trim.is_empty() {
                    if !home_trim.is_empty() && pwd_trim == home_trim {
                        detected_cwd = Some("~".to_string());
                    } else {
                        detected_cwd = Some(pwd_trim.to_string());
                    }
                }
            }
            if let Some(hn) = parts.get(2) {
                let hn_trim = hn.trim();
                if !hn_trim.is_empty() {
                    detected_hostname = Some(hn_trim.to_string());
                }
            }
        } else {
            clean_lines.push(line);
        }
    }

    res.stdout = clean_lines.join("\n");
    res.cwd = detected_cwd;
    res.hostname = detected_hostname;
    Ok(res)
}


/// Probes remote network appliance (switch/router) via Telnet or SSH Switch for native completions (<10ms latency)
pub fn probe_telnet_completion(session_id: &str, current_input: &str) -> Option<Vec<String>> {
    let clean_input = current_input.trim_end_matches(['?', '？']);
    let probe_payload = format!("{}?", clean_input);

    let raw_text = {
        let telnet_arc = {
            let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            map.get(session_id).cloned()
        };

        if let Some(sess_arc) = telnet_arc {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !sess.is_logged_in {
                return None;
            }

            // 1. Drain any residual bytes in TCP socket buffer before querying
            let _ = sess.stream.set_nonblocking(true);
            let mut drain_buf = [0u8; 4096];
            while let Ok(n) = sess.stream.read(&mut drain_buf) {
                if n == 0 { break; }
            }
            let _ = sess.stream.set_nonblocking(false);

            // 2. Send input followed by '?' WITHOUT \r\n to query switch CLI
            let _ = sess.stream.write_all(probe_payload.as_bytes()).and_then(|_| sess.stream.flush());

            // 3. Fast read loop with candidate and prompt detection
            let _ = sess.stream.set_read_timeout(Some(Duration::from_millis(50)));
            let mut resp_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut received_candidates = false;

            while start.elapsed() < Duration::from_millis(1500) {
                match sess.stream.read(&mut buf) {
                    Ok(n) if n > 0 => {
                        last_activity = Instant::now();
                        let clean = process_telnet_iac(&mut sess.stream, &buf[..n]);
                        resp_bytes.extend_from_slice(&clean);
                        let text = apply_backspaces(&String::from_utf8_lossy(&resp_bytes));
                        if text.contains("---- More") || text.contains("--More--") {
                            break;
                        }
                        if text.contains("(No commands or parameters available)")
                            || text.contains("% Unrecognized command")
                            || text.contains("% Incomplete command")
                        {
                            break;
                        }
                        for line in text.lines() {
                            let t = line.trim();
                            if (line.starts_with("  ") || line.starts_with('\t')) && !t.starts_with('<') && !t.starts_with('[') {
                                received_candidates = true;
                                break;
                            }
                        }
                        let last_line = text.lines().last().unwrap_or("").trim();
                        let is_genuine_prompt = last_line != "<cr>" && is_telnet_prompt(last_line);
                        if is_genuine_prompt && received_candidates {
                            break;
                        }
                    }
                    Ok(_) => break,
                    Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => {
                        if received_candidates && last_activity.elapsed() >= Duration::from_millis(60) {
                            break;
                        }
                        if !received_candidates && last_activity.elapsed() >= Duration::from_millis(350) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(1200) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }

            // 4. Abort query line on switch using Backspace/Ctrl+U and drain until clean prompt returns
            drain_and_reset_switch_prompt(&mut sess.stream);
            String::from_utf8_lossy(&resp_bytes).to_string()
        } else {
            let ssh_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let ssh_arc = ssh_guard.as_ref()?.get(session_id).cloned()?;
            let mut shell = ssh_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !shell.alive || !shell.is_switch {
                return None;
            }

            while shell.line_rx.try_recv().is_ok() {}

            let _ = shell.stdin.write_all(probe_payload.as_bytes()).and_then(|_| shell.stdin.flush());

            let mut resp_lines = Vec::new();
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut received_candidates = false;

            while start.elapsed() < Duration::from_millis(1500) {
                match shell.line_rx.recv_timeout(Duration::from_millis(40)) {
                    Ok(line) => {
                        last_activity = Instant::now();
                        let clean = apply_backspaces(&line);
                        let t = clean.trim().to_string();
                        if t.contains("---- More") || t.contains("--More--") {
                            break;
                        }
                        if t.contains("(No commands or parameters available)")
                            || t.contains("% Unrecognized command")
                            || t.contains("% Incomplete command")
                        {
                            break;
                        }
                        if (clean.starts_with("  ") || clean.starts_with('\t')) && !t.starts_with('<') && !t.starts_with('[') {
                            received_candidates = true;
                        }
                        let is_genuine_prompt = t != "<cr>" && is_telnet_prompt(&t);
                        resp_lines.push(clean);
                        if is_genuine_prompt && received_candidates && t != "<cr>" {
                            shell.last_prompt = t;
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if received_candidates && last_activity.elapsed() >= Duration::from_millis(60) {
                            break;
                        }
                        if !received_candidates && last_activity.elapsed() >= Duration::from_millis(350) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(1200) {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }

            let raw_joined = resp_lines.join("\n");
            if raw_joined.contains("---- More") || raw_joined.contains("--More--") {
                let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                std::thread::sleep(Duration::from_millis(30));
            }
            let backspaces = vec![0x08u8; 80];
            let _ = shell.stdin.write_all(&backspaces).and_then(|_| shell.stdin.flush());
            let drain_start = Instant::now();
            while drain_start.elapsed() < Duration::from_millis(250) {
                if shell.line_rx.recv_timeout(Duration::from_millis(30)).is_err() {
                    break;
                }
            }
            while shell.line_rx.try_recv().is_ok() {}

            raw_joined
        }
    };

    // 5. Parse candidate words from switch response
    let cleaned = apply_backspaces(&raw_text).replace("\r\r\n", "\n").replace("\r\n", "\n");
    let mut candidates = Vec::new();

    // Partial token currently being typed
    let last_token = if clean_input.ends_with(' ') {
        ""
    } else {
        clean_input.split_whitespace().last().unwrap_or("")
    };
    let token_lower = last_token.to_lowercase();

    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || is_telnet_prompt(trimmed)
            || trimmed.starts_with('%')
            || trimmed.contains("---- More")
            || trimmed.contains("--More--")
            || trimmed.starts_with('^')
        {
            continue;
        }
        if trimmed == probe_payload || trimmed == clean_input {
            continue;
        }
        // Only inspect indented CLI help entries or entries with column spacing
        if !line.starts_with(' ') && !line.starts_with('\t') && !trimmed.contains("  ") {
            continue;
        }
        if let Some(first_word) = trimmed.split_whitespace().next() {
            if first_word == "<cr>" {
                continue;
            }
            let cand_clean = first_word.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_' && c != '/');
            if !cand_clean.is_empty() {
                if token_lower.is_empty() || cand_clean.to_lowercase().starts_with(&token_lower) {
                    if !candidates.contains(&cand_clean.to_string()) {
                        candidates.push(cand_clean.to_string());
                    }
                }
            }
        }
    }

    if !candidates.is_empty() {
        Some(candidates)
    } else {
        None
    }
}

/// Probes remote network switch/router for CLI command help (triggered on '?' key or command)
pub fn probe_switch_help(session_id: &str, current_input: &str) -> Result<String, String> {
    // Transmit exactly the user's input with '?' directly to the switch without any arbitrary guessing or rewriting
    let raw_trimmed = current_input.trim_end_matches('？');
    let cmd_to_send = if raw_trimmed.ends_with('?') {
        raw_trimmed.to_string()
    } else {
        format!("{}?", raw_trimmed)
    };
    let base_input = cmd_to_send.trim_end_matches('?');

    let raw_text = {
        let telnet_arc = {
            let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            map.get(session_id).cloned()
        };

        if let Some(sess_arc) = telnet_arc {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !sess.is_logged_in {
                return Err("Telnet session is not logged in".to_string());
            }

            // 1. Liveliness probe: check if switch closed connection before querying
            let _ = sess.stream.set_nonblocking(true);
            let mut check_buf = [0u8; 1];
            let is_closed = match sess.stream.peek(&mut check_buf) {
                Ok(0) => true,
                Err(ref e) if e.kind() == std::io::ErrorKind::ConnectionReset
                    || e.kind() == std::io::ErrorKind::ConnectionAborted
                    || e.kind() == std::io::ErrorKind::BrokenPipe
                    || e.kind() == std::io::ErrorKind::NotConnected => true,
                _ => false,
            };
            if is_closed {
                drop(sess);
                close_telnet_session(session_id);
                return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
            }

            let mut drain_buf = [0u8; 4096];
            while let Ok(n) = sess.stream.read(&mut drain_buf) {
                if n == 0 {
                    drop(sess);
                    close_telnet_session(session_id);
                    return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
                }
            }
            let _ = sess.stream.set_nonblocking(false);

            // 2. Prepare probe command: send `<input>?` WITHOUT \r\n to query switch CLI help
            if let Err(e) = sess.stream.write_all(cmd_to_send.as_bytes()).and_then(|_| sess.stream.flush()) {
                drop(sess);
                close_telnet_session(session_id);
                return Err(format!("Telnet session write failed: {}", e));
            }

            // 3. Read switch response (50ms chunk read timeout, max 3000ms with pagination support)
            let _ = sess.stream.set_read_timeout(Some(Duration::from_millis(50)));
            let mut resp_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut pages = 0;
            let mut received_help_content = false;

            while start.elapsed() < Duration::from_millis(3000) && pages < 25 {
                match sess.stream.read(&mut buf) {
                    Ok(0) => {
                        drop(sess);
                        close_telnet_session(session_id);
                        return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
                    }
                    Ok(n) if n > 0 => {
                        last_activity = Instant::now();
                        let clean = process_telnet_iac(&mut sess.stream, &buf[..n]);
                        resp_bytes.extend_from_slice(&clean);

                        let chunk_str = String::from_utf8_lossy(&clean);
                        if chunk_str.contains("---- More") || chunk_str.contains("--More--") {
                            pages += 1;
                            received_help_content = true;
                            let _ = sess.stream.write_all(b" ");
                            let _ = sess.stream.flush();
                        } else {
                            let text = apply_backspaces(&String::from_utf8_lossy(&resp_bytes));
                            for line in text.lines() {
                                let t = line.trim();
                                if line.starts_with(' ')
                                    || line.starts_with('\t')
                                    || t.contains("  ")
                                    || t.starts_with('%')
                                    || t.starts_with('(')
                                    || t.starts_with('^')
                                    || t == "<cr>"
                                {
                                    received_help_content = true;
                                    break;
                                }
                            }

                            if let Some(last_line) = text.lines().last() {
                                let trimmed_last = last_line.trim();
                                let is_prompt = trimmed_last != "<cr>" && is_telnet_prompt(trimmed_last);
                                if is_prompt && received_help_content {
                                    break;
                                }
                            }
                        }
                    }
                    Ok(_) => break,
                    Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => {
                        if received_help_content && last_activity.elapsed() >= Duration::from_millis(150) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(2500) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }

            // Exit pager if still active
            let raw_text = String::from_utf8_lossy(&resp_bytes).to_string();
            if raw_text.contains("---- More") || raw_text.contains("--More--") {
                let _ = sess.stream.write_all(b"q");
                let _ = sess.stream.flush();
                std::thread::sleep(Duration::from_millis(25));
            }

            // 4. Safely erase query line on switch using \x15 (Ctrl+U) + \x03 + \r, and drain until clean prompt returns
            drain_and_reset_switch_prompt(&mut sess.stream);
            raw_text
        } else {
            let ssh_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let ssh_arc = ssh_guard.as_ref()
                .and_then(|map| map.get(session_id))
                .cloned()
                .ok_or_else(|| "Switch session disconnected".to_string())?;

            let mut shell = ssh_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !shell.alive {
                return Err("Switch session disconnected".to_string());
            }
            shell.is_switch = true;

            // Drain any pending lines from channel
            while shell.line_rx.try_recv().is_ok() {}

            // Send `<input>?` WITHOUT \r\n to trigger switch CLI help
            if let Err(e) = shell.stdin.write_all(cmd_to_send.as_bytes()).and_then(|_| shell.stdin.flush()) {
                return Err(format!("SSH switch write failed: {}", e));
            }

            let mut resp_lines = Vec::new();
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut pages = 0;
            let mut received_help_content = false;

            while start.elapsed() < Duration::from_millis(3000) && pages < 25 {
                match shell.line_rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(line) => {
                        last_activity = Instant::now();
                        let clean = apply_backspaces(&line);
                        let chunk_str = clean.trim().to_string();
                        if chunk_str.contains("---- More") || chunk_str.contains("--More--") {
                            pages += 1;
                            received_help_content = true;
                            let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                        } else {
                            if clean.starts_with(' ')
                                || clean.starts_with('\t')
                                || chunk_str.contains("  ")
                                || chunk_str.starts_with('%')
                                || chunk_str.starts_with('(')
                                || chunk_str.starts_with('^')
                                || chunk_str == "<cr>"
                            {
                                received_help_content = true;
                            }

                            let is_prompt = chunk_str != "<cr>" && is_telnet_prompt(&chunk_str);

                            resp_lines.push(clean);

                            if is_prompt && received_help_content && chunk_str != "<cr>" {
                                shell.last_prompt = chunk_str;
                                break;
                            }
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if received_help_content && last_activity.elapsed() >= Duration::from_millis(150) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(2500) {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }

            let raw_joined = resp_lines.join("\n");
            if raw_joined.contains("---- More") || raw_joined.contains("--More--") {
                let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                std::thread::sleep(Duration::from_millis(30));
            }

            // Safely clear the probe line on switch using exact backspaces (\x08)
            let backspaces = vec![0x08u8; cmd_to_send.chars().count() + 2];
            let _ = shell.stdin.write_all(&backspaces).and_then(|_| shell.stdin.flush());
            std::thread::sleep(Duration::from_millis(50));
            while shell.line_rx.try_recv().is_ok() {}

            raw_joined
        }
    };

    let cleaned = apply_backspaces(&raw_text).replace("\r\r\n", "\n").replace("\r\n", "\n").replace("\r\0", "");

    let mut lines = Vec::new();
    let trimmed_cmd_to_send = cmd_to_send.trim();
    let trimmed_base = base_input.trim();

    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Filter out pagination indicators
        if trimmed.contains("---- More") || trimmed.contains("--More--") {
            continue;
        }
        // Filter out device prompts with or without command echoes (e.g. <BL3F-JG10-10.0.0.27>, <BL3F-JG10-10.0.0.27>displ, [BL3F-JG10-10.0.0.27])
        // Never allow device prompts to leak into help output, while preserving special CLI token <cr>
        let is_prompt_line = trimmed != "<cr>" && (
            (trimmed.starts_with('<') && trimmed.contains('>'))
            || (trimmed.starts_with('[') && trimmed.contains(']'))
            || is_telnet_prompt(trimmed)
        );
        if is_prompt_line {
            continue;
        }
        // Filter out echoed input command lines or fragments of the command (e.g. "dis cu ?", "dis?", "ispl?", "i?")
        let trimmed_lower = trimmed.to_lowercase();
        let cmd_lower = trimmed_cmd_to_send.to_lowercase();
        let base_lower = trimmed_base.to_lowercase();
        if trimmed_lower.ends_with('?')
            || trimmed_lower.ends_with('？')
            || trimmed_lower == cmd_lower
            || trimmed_lower == base_lower
            || trimmed_lower == format!("{}?", base_lower)
            || trimmed_lower == format!("{}? ", base_lower)
            || trimmed_lower == format!("{} ?", base_lower)
            || (cmd_lower.ends_with(&trimmed_lower) && trimmed_lower.len() >= 2)
            || (trimmed_lower.ends_with('?') && base_lower.ends_with(trimmed_lower.trim_end_matches('?')))
            || (trimmed_lower.starts_with(&base_lower) && (trimmed_lower.contains('?') || trimmed_lower.contains('？')))
        {
            continue;
        }

        // Include valid help entries, subcommands, <cr>, and syntax indicators (^ or %)
        lines.push(line.trim_end().to_string());
    }

    // Strip leading and trailing empty lines
    while let Some(first) = lines.first() {
        if first.trim().is_empty() {
            lines.remove(0);
        } else {
            break;
        }
    }
    while let Some(last) = lines.last() {
        if last.trim().is_empty() {
            lines.pop();
        } else {
            break;
        }
    }

    if lines.is_empty() {
        for line in cleaned.lines() {
            let t = line.trim();
            if t.starts_with('%') || t.starts_with('^') {
                return Ok(t.to_string());
            }
        }
        Ok(String::new())
    } else {
        Ok(lines.join("\n"))
    }
}

#[cfg(test)]

mod tests {
    use super::*;

    #[test]
    fn test_get_local_primary_ip() {
        let ip = get_local_primary_ip();
        assert!(!ip.is_empty(), "Local IP should not be empty");
        let parts: Vec<&str> = ip.split('.').collect();
        assert_eq!(parts.len(), 4, "Local IP should be valid IPv4");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_get_windows_net_bytes() {
        let (rx, tx) = get_windows_net_bytes();
        if let (Some(r), Some(t)) = (rx, tx) {
            assert!(r > 0 || t > 0, "Network RX/TX should be positive");
        }
    }

    #[test]
    fn test_decode_local_output_gbk_and_utf8() {
        // UTF-8 string: "以太网"
        let utf8_bytes = "以太网".as_bytes();
        assert_eq!(decode_local_output(utf8_bytes), "以太网");

        // GBK bytes for "以太网"
        let (gbk_bytes, _, _) = encoding_rs::GBK.encode("以太网");
        assert_eq!(decode_local_output(&gbk_bytes), "以太网");

        // ASCII string
        let ascii_bytes = b"Ethernet adapter";
        assert_eq!(decode_local_output(ascii_bytes), "Ethernet adapter");
    }

    #[test]
    fn test_ssh_host_key_policy_args_all_modes() {
        let tofu = get_ssh_host_key_args_for_policy("accept-new");
        assert_eq!(tofu, vec!["-o", "StrictHostKeyChecking=accept-new"]);

        let strict = get_ssh_host_key_args_for_policy("yes");
        assert_eq!(strict, vec!["-o", "StrictHostKeyChecking=yes"]);

        let compat = get_ssh_host_key_args_for_policy("no");
        assert_eq!(compat.len(), 4);
        assert_eq!(compat[0], "-o");
        assert_eq!(compat[1], "StrictHostKeyChecking=no");
        assert_eq!(compat[2], "-o");
        assert!(compat[3].starts_with("UserKnownHostsFile="));

        // Unknown values fall back safely to TOFU accept-new
        let fallback = get_ssh_host_key_args_for_policy("unknown-value");
        assert_eq!(fallback, vec!["-o", "StrictHostKeyChecking=accept-new"]);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_local_powershell_unicode_no_mojibake() {
        let res = run_local_command_streaming(
            "test-utf8-hdr",
            "Write-Output '总内存(GB) 可用(GB) 已用(GB) 使用率(%)'",
            None,
            |_| {},
            || false,
        )
        .expect("local PowerShell command should succeed");
        assert_eq!(res.exit_code, 0);
        assert!(
            res.stdout.contains("总内存(GB) 可用(GB) 已用(GB) 使用率(%)"),
            "Unexpected PowerShell output (possible mojibake): {}",
            res.stdout
        );
    }

    #[test]
    fn test_has_interactive_shell_read() {
        assert!(has_interactive_shell_read("read -rsp 'API Key: ' KEY; echo"));
        let multi = r#"read -rsp 'API Key: ' KEY; echo
BODY=$(python3 -c 'import json;print(json.dumps({"inputs":["显卡负载测试 "*200]*8}))')
( for i in $(seq 100); do curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8081/embed -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d "$BODY"; done | sort | uniq -c ) &
while kill -0 $! 2>/dev/null; do
  grep . /sys/class/drm/card1/device/gpu_busy_percent
  sleep 0.2
done
wait; unset KEY"#;
        assert!(has_interactive_shell_read(multi));
        assert!(needs_inline_stdin_fifo(multi));
        assert!(!has_interactive_shell_read("echo hi | read x"));
        assert!(!has_interactive_shell_read("read x <<< 'hello'"));
        assert!(!has_interactive_shell_read("while IFS= read -r line; do echo $line; done < /etc/hosts"));
        assert!(!has_interactive_shell_read("readlink -f /bin/sh"));

        assert_eq!(
            extract_read_var_names("read -rsp 'API Key: ' KEY; echo"),
            vec!["KEY".to_string()]
        );
        assert_eq!(
            extract_read_var_names("read -p \"Host & Port: \" HOST PORT"),
            vec!["HOST".to_string(), "PORT".to_string()]
        );
        assert!(is_parent_shell_state_command("C=bge-m3-fp16-4096-trial"));
        assert!(is_parent_shell_state_command(
            r#"BODY=$(python3 -c 'import json;print(json.dumps({"inputs":["显卡负载测试 "*200]*8}))')"#
        ));
        assert!(is_parent_shell_state_command("export FOO=bar"));
        assert!(is_parent_shell_state_command("unset KEY"));
        assert!(!is_parent_shell_state_command("FOO=bar docker ps"));
    }

    #[test]
    fn test_apply_backspaces_ansi_and_erasure() {
        // Plain string
        assert_eq!(apply_backspaces("display current-configuration"), "display current-configuration");

        // Backspaces
        assert_eq!(apply_backspaces("displ\x08\x08ay"), "disay");

        // ANSI CSI sequences (color, cursor, line clear)
        assert_eq!(apply_backspaces("\x1b[32mhello\x1b[0m"), "hello");
        assert_eq!(apply_backspaces("\x1b[K  display  Display current system information"), "  display  Display current system information");
        assert_eq!(apply_backspaces("\x1b[?25h\x1b[24;1H<BL3F-JG10-10.0.0.27>"), "<BL3F-JG10-10.0.0.27>");

        // Comware help with ANSI line-clear prefix
        let raw = "\x1b[K  current-configuration   Current configuration\r\n\x1b[K  cwmp                    CWMP information";
        let cleaned = apply_backspaces(raw);
        assert!(cleaned.lines().any(|l| l.starts_with("  current-configuration")));

        // Comware line erase with CSI D + CSI J (cursor back 1 + erase to end of line) and BEL chars
        let comware_erase = "dis cu \x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x07\x07\x07display current-configuration";
        assert_eq!(apply_backspaces(comware_erase), "display current-configuration");
    }

    #[test]
    fn test_is_telnet_prompt_distinction() {
        // Genuine network switch prompts
        assert!(is_telnet_prompt("<BL3F-JG10-10.0.0.27>"));
        assert!(is_telnet_prompt("[BL3F-JG10-10.0.0.27]"));
        assert!(is_telnet_prompt("[BL3F-JG10-10.0.0.27-Vlan-interface300]"));
        assert!(is_telnet_prompt("Router#"));
        assert!(is_telnet_prompt("Switch(config)#"));
        assert!(is_telnet_prompt("Switch>"));
        assert!(is_telnet_prompt("admin@host:~$"));

        // Configuration comments and delimiters must NEVER be detected as prompts
        assert!(!is_telnet_prompt("#"));
        assert!(!is_telnet_prompt("#\r\n#"));
        assert!(!is_telnet_prompt("##"));
        assert!(!is_telnet_prompt("# description VM"));
        assert!(!is_telnet_prompt("vlan 5"));

        // Pagination and help indicators must NEVER be detected as prompts
        assert!(!is_telnet_prompt("---- More ----"));
        assert!(!is_telnet_prompt("--More--"));
        assert!(!is_telnet_prompt("<cr>"));
        assert!(!is_telnet_prompt("% Unrecognized command"));
    }

    #[test]
    fn test_pager_carriage_return_overwrite_and_cleaning() {
        // H3C Comware 7 pager erase sequence: ---- More ----\r                \r name RD5G\r\n
        let s = "---- More ----\r                \r name RD5G\r\n";
        let cleaned = apply_backspaces(s);
        assert_eq!(cleaned, " name RD5G\r\n");

        // Hash delimiter after pager erasure
        let s_hash = "---- More ----\r                \r#\r\n";
        assert_eq!(apply_backspaces(s_hash), "#\r\n");

        // Vlan line after pager erasure
        let s_vlan = "---- More ----\r                \rvlan 236\r\n";
        assert_eq!(apply_backspaces(s_vlan), "vlan 236\r\n");

        // Defensive marker cleaner for concatenated lines
        assert_eq!(clean_telnet_pager_markers("---- More ----                name RD5G"), " name RD5G");
        assert_eq!(clean_telnet_pager_markers("---- More ----               #"), "#");
        assert_eq!(clean_telnet_pager_markers("---- More ----               vlan 236"), "vlan 236");
        assert_eq!(clean_telnet_pager_markers("---- More ----                port access vlan 20"), " port access vlan 20");
        assert_eq!(clean_telnet_pager_markers("---- More ----"), "---- More ----");
        assert_eq!(clean_telnet_pager_markers("interface GigabitEthernet1/0/2"), "interface GigabitEthernet1/0/2");

        // Standalone lines with Comware 15/16 erasure spaces (when ---- More ---- was cleared earlier)
        assert_eq!(clean_telnet_pager_markers("               #"), "#");
        assert_eq!(clean_telnet_pager_markers("                name RD5G"), " name RD5G");
        assert_eq!(clean_telnet_pager_markers("               vlan 236"), "vlan 236");
        assert_eq!(clean_telnet_pager_markers("                vlan 6 to 7"), "vlan 6 to 7");
        assert_eq!(clean_telnet_pager_markers("                interface GigabitEthernet1/0/10"), "interface GigabitEthernet1/0/10");
        assert_eq!(clean_telnet_pager_markers("                port access vlan 20"), " port access vlan 20");
    }

    #[test]
    fn test_clean_switch_final_output() {
        // Output interrupted during pager or Ctrl+C: must strip ---- More ----, ^C, echoed command, and trailing switch prompt
        let raw = "<BL3F-JG10-10.0.0.27>dir\r\nDirectory of flash:/\r\n   0 -rw- 1024 config.cfg\r\n---- More ----\r\n^C\r\n<BL3F-JG10-10.0.0.27>";
        let cleaned = clean_switch_final_output(raw, "dir");
        assert_eq!(cleaned, "Directory of flash:/\n   0 -rw- 1024 config.cfg");

        // Cisco style --More-- and ^C
        let raw_cisco = "Switch#show running-config\r\nBuilding configuration...\r\nhostname Switch\r\n--More--\r\n^C\r\nSwitch#";
        let cleaned_cisco = clean_switch_final_output(raw_cisco, "show running-config");
        assert_eq!(cleaned_cisco, "Building configuration...\nhostname Switch");

        // Switch help/output containing <cr> must be stripped
        let raw_cr = "<BL3F-JG10-10.0.0.27>dis cu\r\n#\r\n stp global enable\r\n#\r\n interface NULL0\r\n\r\n<cr>\r\n<BL3F-JG10-10.0.0.27>";
        let cleaned_cr = clean_switch_final_output(raw_cr, "dis cu");
        assert!(!cleaned_cr.contains("<cr>"));

        // H3C unrecognized command: preserves authentic device error caret output without tampering
        let raw_h3c_err = "<BL3F-JG10-10.0.0.27>dsi int br\r\n                     ^\r\n % Unrecognized command found at '^' position.\r\n<BL3F-JG10-10.0.0.27>";
        let cleaned_h3c_err = clean_switch_final_output(raw_h3c_err, "dsi int br");
        assert_eq!(
            cleaned_h3c_err,
            "                     ^\n % Unrecognized command found at '^' position."
        );

        // Ruijie unrecognized command caret alignment: unbracketed prompt JXXF_Jifang_sw9> naturally includes space in hardware calculation
        // Caret line spaces must NOT be shifted
        let raw_ruijie_err = "JXXF_Jifang_sw9> show running-config\r\n               ^\r\n% Invalid input detected at '^' marker.\r\nJXXF_Jifang_sw9>";
        let cleaned_ruijie_err = clean_switch_final_output(raw_ruijie_err, "show running-config");
        assert_eq!(
            cleaned_ruijie_err,
            "               ^\n% Invalid input detected at '^' marker."
        );

        // H3C SSH `dis vlan brief` 43-space port continuation lines and Huawei 16-space port continuation
        // lines MUST retain exact column alignment (never stripped by 15-space Comware pager-erasure cleanup)
        let raw_h3c_vlan = "<BL3F-JG10-10.0.0.27>dis vlan brief\r\nVLAN ID   Name                             Port\r\n20        VLAN 0020                        GE1/0/1   GE1/0/2\r\n                                           GE1/0/5   GE1/0/6\r\n                                           XGE1/0/49\r\n<BL3F-JG10-10.0.0.27>";
        let cleaned_vlan = clean_switch_final_output(raw_h3c_vlan, "dis vlan brief");
        let vlan_lines: Vec<&str> = cleaned_vlan.lines().collect();
        assert_eq!(vlan_lines.len(), 4);
        assert_eq!(
            vlan_lines[2].chars().take_while(|c| *c == ' ').count(),
            43,
            "43-space VLAN port continuation must preserve exact column alignment"
        );
        assert_eq!(
            vlan_lines[3].chars().take_while(|c| *c == ' ').count(),
            43,
            "43-space XGE1/0/49 continuation must preserve exact column alignment"
        );
        // Huawei VRP 16-space port continuation must also stay intact
        let huawei_cont = "                GE0/0/4(D)      GE0/0/5(D)";
        assert_eq!(clean_telnet_pager_markers(huawei_cont), huawei_cont);
    }

    #[test]
    fn test_is_telnet_prompt_handles_hash_inside_angle_or_square_sysname() {
        // Unclosed `<SZNS_10D#` must NEVER match mid-prompt while streaming `<SZNS_10D#1-10.0.0.1>`
        assert!(!is_telnet_prompt("<SZNS_10D#"));
        assert!(!is_telnet_prompt("[SZNS_10D#"));
        assert!(!is_telnet_prompt("[SZNS_10D#1-Vlan10"));
        assert!(is_telnet_prompt("<SZNS_10D#1-10.0.0.1>"));
        assert!(is_telnet_prompt("<CORE-10.0.0.2>"));
        assert!(is_telnet_prompt("<SW1>"));
        assert!(is_telnet_prompt("Switch2>"));
        assert!(is_telnet_prompt("[SZNS_10D#1-10.0.0.1]"));
        assert!(is_telnet_prompt("[SZNS_10D#1-Vlan-interface10]"));
        assert!(is_telnet_prompt("Switch#"));
        assert!(is_telnet_prompt("Switch(config-if)#"));
        assert!(is_telnet_prompt("[root@ks ~]#"));
        // Real shell redirects must still be rejected
        assert!(!is_telnet_prompt("echo hi 2>/dev/null"));
        assert!(!is_telnet_prompt("cmd 1>&2"));
    }

    #[test]
    fn internal_askpass_dir_and_prompt_matching_are_injection_safe() {
        let (_script, auth_dir) =
            create_ssh_askpass_dir_with_otp("S3cr3t&Pass!", Some("654321"), "ut")
                .expect("create askpass dir");
        assert!(auth_dir.join("pwd.txt").is_file());
        assert!(auth_dir.join("otp.txt").is_file());
        // Hostile prompt text with cmd/sh metacharacters must never execute anything and returns 0
        let hostile_args = vec![
            "Password\" & calc.exe | whoami > pwn.txt".to_string(),
        ];
        assert_eq!(run_internal_askpass(&auth_dir, &hostile_args), 0);
        let otp_args = vec!["Verification code (MFA): $(id)".to_string()];
        assert_eq!(run_internal_askpass(&auth_dir, &otp_args), 0);
        let _ = std::fs::remove_dir_all(&auth_dir);
    }

    #[test]
    fn test_is_switch_command_echo_handles_cjk_and_stripped_echo() {
        assert!(is_switch_command_echo("description 废弃", "description 废弃"));
        assert!(is_switch_command_echo(
            "[BL3F-JG10-10.0.0.27-vlan303]description 废弃",
            "description 废弃"
        ));
        // H3C/Huawei switches stripping or replacing non-ASCII bytes in echo
        assert!(is_switch_command_echo("description", "description 废弃"));
        assert!(is_switch_command_echo("description ??", "description 废弃"));
        assert!(is_switch_command_echo(
            "[BL3F-JG10-10.0.0.27-vlan303] description \x07\x07",
            "description 废弃"
        ));
        // Real switch error output or unrelated lines must NOT be treated as echo
        assert!(!is_switch_command_echo(
            "% Unrecognized command found at '^' position.",
            "description 废弃"
        ));
        assert!(!is_switch_command_echo(
            "[BL3F-JG10-10.0.0.27-vlan303]",
            "description 废弃"
        ));
    }
}

