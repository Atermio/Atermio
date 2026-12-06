use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::remote::{self, RemoteSessionConfig};
use crate::sftp_client::{self, LiveSftpChannel, SftpError};

pub mod ftp;
pub mod parsers;

pub use ftp::SimpleFtpClient;
pub(crate) use parsers::posix_single_quote;
pub use parsers::{parse_ls_output, parse_switch_dir_output};
use parsers::{
    decode_base64, is_switch_binary_extension, is_switch_text_extension, is_valid_posix_mode,
    looks_like_switch_banner, sanitize_switch_cli_path,
};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RemoteFileInfo {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub modified: u64,
    pub modified_str: Option<String>,
    pub permissions: String,
    pub owner: String,
    pub group: String,
    pub target: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RemoteDirectoryResult {
    pub current_path: String,
    pub items: Vec<RemoteFileInfo>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FtpConfig {
    pub host: String,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub password: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TransferProgressEvent {
    pub task_id: String,
    pub session_id: String,
    pub remote_path: String,
    pub local_path: String,
    pub direction: String, // "download" | "upload"
    pub protocol: String,  // "sftp" | "ftp"
    pub transferred_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub percentage: f64,
    pub status: String,    // "transferring" | "paused" | "completed" | "error" | "cancelled"
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FileContentResult {
    pub content: String,
    pub size: u64,
    pub truncated: bool,
}

pub struct TransferTaskControl {
    pub cancel_flag: Arc<AtomicBool>,
    pub pause_flag: Arc<AtomicBool>,
}

#[derive(Clone, Default)]
pub struct FileManagerState {
    tasks: Arc<Mutex<HashMap<String, TransferTaskControl>>>,
}

impl FileManagerState {
    pub fn new() -> Self {
        Self {
            tasks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn register_task(&self, task_id: &str) -> (Arc<AtomicBool>, Arc<AtomicBool>) {
        let cancel = Arc::new(AtomicBool::new(false));
        let pause = Arc::new(AtomicBool::new(false));
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.insert(
            task_id.to_string(),
            TransferTaskControl {
                cancel_flag: cancel.clone(),
                pause_flag: pause.clone(),
            },
        );
        (cancel, pause)
    }

    pub fn pause_task(&self, task_id: &str) -> bool {
        let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ctrl) = tasks.get(task_id) {
            ctrl.pause_flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    pub fn cancel_task(&self, task_id: &str) -> bool {
        let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ctrl) = tasks.get(task_id) {
            ctrl.cancel_flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    pub fn unregister_task(&self, task_id: &str) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.remove(task_id);
    }
}

/// Safely deletes only the temporary `.ait_part` companion file for an incomplete local download.
/// Never removes the final destination file itself.
fn cleanup_local_partial_file(local_path: &str) -> bool {
    let trimmed = local_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let part_path = format!("{}.ait_part", trimmed);
    std::fs::remove_file(&part_path).is_ok()
}

/// Safely removes an incomplete remote `.ait_part` upload file using the pooled binary SFTP v3
/// channel (with a safe POSIX `rm -f` fallback when SFTP subsystem is unavailable).
/// Refuses to remove any path that does not end with `.ait_part`.
fn remove_remote_partial_file(session: &RemoteSessionConfig, remote_part: &str) {
    let trimmed = remote_part.trim();
    if !trimmed.ends_with(".ait_part") {
        return;
    }
    let sftp_removed = match sftp_client::with_pooled_channel(session, |wire| {
        let resolved = sftp_client::resolve_sftp_path(&wire.home_dir, trimmed);
        wire.remove_file(&resolved)
    }) {
        Ok(()) => true,
        Err(SftpError::Status { code: 2, .. }) => true, // SSH_FX_NO_SUCH_FILE: already gone
        Err(_) => false,
    };

    if !sftp_removed {
        let quoted = posix_single_quote(trimmed);
        let cmd = format!(
            r#"p={}; case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac; rm -f -- "$p" 2>/dev/null || true"#,
            quoted
        );
        let _ = run_sftp_ssh_cmd(session, &cmd, 10);
    }
    invalidate_remote_dir_cache(&session.id);
}

// ---------------------------------------------------------------------------
// SFTP (SSH-based) implementation helpers
// ---------------------------------------------------------------------------

pub fn spawn_sftp_ssh_cmd(
    sess: &RemoteSessionConfig,
    command: &str,
    pipe_stdin: bool,
) -> Result<(std::process::Child, Option<PathBuf>), String> {
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    let username = sess.user.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let target = match username {
        Some(u) => format!("{}@{}", u, host),
        None => host.to_string(),
    };

    let mut cmd = std::process::Command::new(crate::resolve_ssh_binary());
    let mut args = vec![
        "-p".to_string(),
        port.to_string(),
    ];
    args.extend(crate::remote::get_ssh_host_key_args());
    args.extend([
        "-o".into(),
        "LogLevel=ERROR".into(),
        "-o".into(),
        "ConnectTimeout=10".into(),
        "-o".into(),
        "CanonicalizeHostname=no".into(),
        "-o".into(),
        "GSSAPIAuthentication=no".into(),
        "-o".into(),
        "NumberOfPasswordPrompts=1".into(),
        "-o".into(),
        "BatchMode=no".into(),
        "-T".into(),
    ]);
    if !pipe_stdin {
        args.push("-n".into());
    }
    cmd.args(&args);

    let algo_args = remote::get_ssh_algorithm_args(sess.ssh_algorithms.as_deref());
    for a in algo_args {
        cmd.arg(a);
    }

    if let Some(jump) = sess.jump_host.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.args(["-J", jump]);
    }
    if let Some(proxy) = sess.proxy_command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.args(["-o", &format!("ProxyCommand={}", proxy)]);
    }
    let has_pass = sess.password.as_deref().filter(|p| !p.is_empty()).is_some();
    if let Some(key) = sess.key_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let expanded_key = crate::vault::expand_portable_key_path(key);
        cmd.args(["-i", &expanded_key, "-o", "IdentitiesOnly=yes"]);
    } else if has_pass {
        // Match terminal SSH auth order so ~/.ssh keys or ssh-agent do not exhaust MaxAuthTries
        // before SSH_ASKPASS supplies the password (avoids spurious "Permission denied").
        cmd.args([
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "PreferredAuthentications=password,keyboard-interactive",
        ]);
    }

    let mut temp_askpass: Option<PathBuf> = None;
    if let Some(pass) = sess.password.as_deref().filter(|p| !p.is_empty()) {
        if let Some((script_path, auth_dir)) = remote::create_ssh_askpass_dir(pass, "sftp") {
            cmd.env("SSH_ASKPASS", &script_path);
            cmd.env("AITERMINAL_ASKPASS_DIR", &auth_dir);
            cmd.env("SSH_ASKPASS_REQUIRE", "force");
            cmd.env("DISPLAY", "1");
            temp_askpass = Some(auth_dir);
        }
    }

    cmd.arg(&target);
    cmd.arg(command);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    if pipe_stdin {
        cmd.stdin(std::process::Stdio::piped());
    } else {
        cmd.stdin(std::process::Stdio::null());
    }
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let child = cmd.spawn().map_err(|e| {
        if let Some(ref p) = temp_askpass {
            let _ = std::fs::remove_dir_all(p);
        }
        format!("Failed to spawn SSH process: {}", e)
    })?;

    Ok((child, temp_askpass))
}

fn is_transient_sftp_ssh_error(err: &str, exit_code: Option<i32>) -> bool {
    let lower = err.to_lowercase();
    if lower.contains("kex_exchange_identification")
        || lower.contains("connection reset")
        || lower.contains("connection closed by")
        || lower.contains("closed by remote host")
        || lower.contains("broken pipe")
        || lower.contains("maxstartups")
        || lower.contains("temporarily unavailable")
        || lower.contains("resource temporarily unavailable")
        || lower.contains("banner exchange")
    {
        return true;
    }
    // Exit code 255 with empty/generic stderr is often an sshd MaxStartups / burst drop
    exit_code == Some(255) && !lower.contains("permission denied") && !lower.contains("authentication failed")
}

pub fn run_sftp_ssh_cmd(sess: &RemoteSessionConfig, command: &str, timeout_secs: u64) -> Result<String, String> {
    let mut last_err = String::new();
    for attempt in 0..3 {
        let (child, temp_askpass) = spawn_sftp_ssh_cmd(sess, command, false)?;
        let child_pid = child.id();
        let (tx, rx) = std::sync::mpsc::channel();

        std::thread::spawn(move || {
            let res = child.wait_with_output();
            let _ = tx.send(res);
        });

        let timeout = Duration::from_secs(timeout_secs.max(5));
        let output = match rx.recv_timeout(timeout) {
            Ok(res) => res.map_err(|e| format!("Failed to read command output: {}", e))?,
            Err(_) => {
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    let _ = std::process::Command::new("taskkill")
                        .args(["/F", "/T", "/PID", &child_pid.to_string()])
                        .creation_flags(0x08000000)
                        .output();
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = std::process::Command::new("kill")
                        .args(["-9", &child_pid.to_string()])
                        .output();
                }
                if let Some(ref p) = temp_askpass {
                    let _ = std::fs::remove_dir_all(p);
                }
                return Err(format!("Command timed out (exceeded {}s)", timeout.as_secs()));
            }
        };

        if let Some(ref p) = temp_askpass {
            let _ = std::fs::remove_dir_all(p);
        }

        let stdout_str = String::from_utf8_lossy(&output.stdout).to_string();
        if !output.status.success() {
            let exit_code = output.status.code();
            let err_msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let effective_err = if !err_msg.is_empty() {
                err_msg
            } else {
                format!(
                    "SSH command failed (exit code {})",
                    exit_code.map(|c| c.to_string()).unwrap_or_else(|| "unknown".into())
                )
            };

            if attempt < 2 && is_transient_sftp_ssh_error(&effective_err, exit_code) {
                last_err = effective_err;
                std::thread::sleep(Duration::from_millis(if attempt == 0 { 350 } else { 800 }));
                continue;
            }
            // Only preserve partial stdout on non-zero exit when it actually carries valid
            // structured directory JSON or genuine POSIX `ls -la` entries (never swallow a
            // real `Permission denied` error just because MOTD/banner printed text to stdout).
            let has_valid_listing_payload = stdout_str.contains("__JSON_START__")
                || stdout_str.lines().any(|l| {
                    l.split_whitespace()
                        .next()
                        .map(is_valid_posix_mode)
                        .unwrap_or(false)
                });
            if exit_code != Some(255) && has_valid_listing_payload {
                return Ok(stdout_str);
            }
            return Err(effective_err);
        }

        return Ok(stdout_str);
    }

    Err(if last_err.is_empty() {
        "SFTP SSH command failed".to_string()
    } else {
        last_err
    })
}

fn is_switch_session(sess: &RemoteSessionConfig) -> bool {
    remote::is_ssh_session_switch(&sess.id) || remote::is_network_device_session(sess)
}

fn resolve_sftp_binary() -> String {
    #[cfg(target_os = "windows")]
    {
        let system_sftp = r"C:\Windows\System32\OpenSSH\sftp.exe";
        if Path::new(system_sftp).exists() {
            return system_sftp.to_string();
        }
    }
    "sftp".to_string()
}

/// Runs a batch command via the native OpenSSH `sftp` client (supports switches with `sftp server enable`).
fn run_native_sftp_batch(sess: &RemoteSessionConfig, batch_commands: &str, timeout_secs: u64) -> Result<String, String> {
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    let username = sess.user.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let target = match username {
        Some(u) => format!("{}@{}", u, host),
        None => host.to_string(),
    };

    let batch_file = std::env::temp_dir().join(format!("aiterm_sftp_batch_{}.txt", uuid::Uuid::new_v4()));
    std::fs::write(&batch_file, batch_commands.as_bytes())
        .map_err(|e| format!("Failed to write temporary SFTP batch file: {}", e))?;

    let mut cmd = std::process::Command::new(resolve_sftp_binary());
    cmd.args(["-P", &port.to_string()]);
    for arg in crate::remote::get_ssh_host_key_args() {
        cmd.arg(arg);
    }
    cmd.args([
        "-o",
        "LogLevel=ERROR",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-o",
        "BatchMode=no",
        "-b",
        &batch_file.to_string_lossy(),
    ]);

    for a in remote::get_ssh_algorithm_args(sess.ssh_algorithms.as_deref()) {
        cmd.arg(a);
    }
    if let Some(jump) = sess.jump_host.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.args(["-J", jump]);
    }
    if let Some(proxy) = sess.proxy_command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.args(["-o", &format!("ProxyCommand={}", proxy)]);
    }
    let has_pass = sess.password.as_deref().filter(|p| !p.is_empty()).is_some();
    if let Some(key) = sess.key_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let expanded_key = crate::vault::expand_portable_key_path(key);
        cmd.args(["-i", &expanded_key, "-o", "IdentitiesOnly=yes"]);
    } else if has_pass {
        cmd.args([
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "PreferredAuthentications=password,keyboard-interactive",
        ]);
    }

    let mut temp_askpass: Option<PathBuf> = None;
    if let Some(pass) = sess.password.as_deref().filter(|p| !p.is_empty()) {
        if let Some((script_path, auth_dir)) = remote::create_ssh_askpass_dir(pass, "sftp_native") {
            cmd.env("SSH_ASKPASS", &script_path);
            cmd.env("AITERMINAL_ASKPASS_DIR", &auth_dir);
            cmd.env("SSH_ASKPASS_REQUIRE", "force");
            cmd.env("DISPLAY", "1");
            temp_askpass = Some(auth_dir);
        }
    }

    cmd.arg(&target);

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
        let _ = std::fs::remove_file(&batch_file);
        if let Some(ref p) = temp_askpass {
            let _ = std::fs::remove_dir_all(p);
        }
        format!("Failed to spawn native sftp process: {}", e)
    })?;

    let child_pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });

    let timeout = Duration::from_secs(timeout_secs.max(10));
    let output_res = match rx.recv_timeout(timeout) {
        Ok(r) => r.map_err(|e| format!("Failed reading native sftp output: {}", e)),
        Err(_) => {
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("taskkill")
                    .args(["/F", "/T", "/PID", &child_pid.to_string()])
                    .creation_flags(0x08000000)
                    .output();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = std::process::Command::new("kill")
                    .args(["-9", &child_pid.to_string()])
                    .output();
            }
            Err(format!("Native SFTP operation timed out (exceeded {}s)", timeout.as_secs()))
        }
    };

    let _ = std::fs::remove_file(&batch_file);
    if let Some(ref p) = temp_askpass {
        let _ = std::fs::remove_dir_all(p);
    }

    let output = output_res?;
    if !output.status.success() {
        let err_msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err_msg.is_empty() {
            format!("Native SFTP exited with status {:?}", output.status.code())
        } else {
            err_msg
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn list_switch_directory(sess: &RemoteSessionConfig, path: &str) -> Result<RemoteDirectoryResult, String> {
    let trimmed = sanitize_switch_cli_path(path)?;
    let is_root = trimmed.is_empty() || trimmed == "~" || trimmed == "/" || trimmed == ".";
    let dir_cmd = if is_root {
        "dir".to_string()
    } else {
        format!("dir {}", trimmed)
    };
    let stdout = remote::run_ssh_switch_utility_command(sess, &dir_cmd, 15, false)?;
    let fallback = if is_root { "flash:/" } else { trimmed.as_str() };
    let (resolved_dir, items) = parse_switch_dir_output(&stdout, fallback);
    Ok(RemoteDirectoryResult {
        current_path: resolved_dir,
        items,
    })
}

const PYTHON_DIR_LIST_B64: &str = "aW1wb3J0IG9zLCBzeXMsIHN0YXQsIGpzb24KdHJ5OgogICAgaW1wb3J0IHB3ZCwgZ3JwCiAgICBoYXNfcHdkID0gVHJ1ZQpleGNlcHQgRXhjZXB0aW9uOgogICAgaGFzX3B3ZCA9IEZhbHNlCgp0cnk6CiAgICByYXdfcCA9IHN5cy5hcmd2WzFdCiAgICBwID0gb3MucGF0aC5hYnNwYXRoKG9zLnBhdGguZXhwYW5kdXNlcihyYXdfcCkpCiAgICByZXMgPSBbXQogICAgd2l0aCBvcy5zY2FuZGlyKHApIGFzIGl0OgogICAgICAgIGZvciBlIGluIGl0OgogICAgICAgICAgICB0cnk6CiAgICAgICAgICAgICAgICBzdCA9IGUuc3RhdChmb2xsb3dfc3ltbGlua3M9RmFsc2UpCiAgICAgICAgICAgICAgICBpc19kaXIgPSBzdGF0LlNfSVNESVIoc3Quc3RfbW9kZSkKICAgICAgICAgICAgICAgIGlzX3N5bSA9IHN0YXQuU19JU0xOSyhzdC5zdF9tb2RlKQogICAgICAgICAgICAgICAgdGFyZ2V0ID0gb3MucmVhZGxpbmsoZS5wYXRoKSBpZiBpc19zeW0gZWxzZSBOb25lCiAgICAgICAgICAgICAgICBvd25lciA9IHB3ZC5nZXRwd3VpZChzdC5zdF91aWQpLnB3X25hbWUgaWYgaGFzX3B3ZCBlbHNlIHN0cihzdC5zdF91aWQpCiAgICAgICAgICAgICAgICBncm91cCA9IGdycC5nZXRncmdpZChzdC5zdF9naWQpLmdyX25hbWUgaWYgaGFzX3B3ZCBlbHNlIHN0cihzdC5zdF9naWQpCiAgICAgICAgICAgICAgICByZXMuYXBwZW5kKHsKICAgICAgICAgICAgICAgICAgICAibmFtZSI6IGUubmFtZSwKICAgICAgICAgICAgICAgICAgICAicGF0aCI6IG9zLnBhdGguam9pbihwLCBlLm5hbWUpLnJlcGxhY2UoIlxcIiwgIi8iKSwKICAgICAgICAgICAgICAgICAgICAiaXNfZGlyIjogaXNfZGlyLAogICAgICAgICAgICAgICAgICAgICJpc19zeW1saW5rIjogaXNfc3ltLAogICAgICAgICAgICAgICAgICAgICJzaXplIjogMCBpZiBpc19kaXIgZWxzZSBzdC5zdF9zaXplLAogICAgICAgICAgICAgICAgICAgICJtb2RpZmllZCI6IGludChzdC5zdF9tdGltZSksCiAgICAgICAgICAgICAgICAgICAgIm1vZGlmaWVkX3N0ciI6IE5vbmUsCiAgICAgICAgICAgICAgICAgICAgInBlcm1pc3Npb25zIjogc3RhdC5maWxlbW9kZShzdC5zdF9tb2RlKSwKICAgICAgICAgICAgICAgICAgICAib3duZXIiOiBzdHIob3duZXIpLAogICAgICAgICAgICAgICAgICAgICJncm91cCI6IHN0cihncm91cCksCiAgICAgICAgICAgICAgICAgICAgInRhcmdldCI6IHRhcmdldAogICAgICAgICAgICAgICAgfSkKICAgICAgICAgICAgZXhjZXB0IEV4Y2VwdGlvbjoKICAgICAgICAgICAgICAgIHBhc3MKICAgIHByaW50KCJfX0pTT05fU1RBUlRfXyIgKyBqc29uLmR1bXBzKHsiY3VycmVudF9wYXRoIjogcCwgIml0ZW1zIjogcmVzfSkgKyAiX19KU09OX0VORF9fIikKZXhjZXB0IEV4Y2VwdGlvbjoKICAgIHN5cy5leGl0KDEpCg==";

const PYTHON_SINGLE_UPLOAD_B64: &str = "aW1wb3J0IG9zLCBzeXMKcGFydF9wYXRoID0gb3MucGF0aC5hYnNwYXRoKG9zLnBhdGguZXhwYW5kdXNlcihzeXMuYXJndlsxXSkpCnRhcmdldF9wYXRoID0gb3MucGF0aC5hYnNwYXRoKG9zLnBhdGguZXhwYW5kdXNlcihzeXMuYXJndlsyXSkpCnJlc3VtZSA9IHN5cy5hcmd2WzNdID09ICIxIgoKb3MubWFrZWRpcnMob3MucGF0aC5kaXJuYW1lKHBhcnRfcGF0aCksIGV4aXN0X29rPVRydWUpCm9zLm1ha2VkaXJzKG9zLnBhdGguZGlybmFtZSh0YXJnZXRfcGF0aCksIGV4aXN0X29rPVRydWUpCgpvZmZzZXQgPSAwCmlmIHJlc3VtZSBhbmQgb3MucGF0aC5leGlzdHMocGFydF9wYXRoKToKICAgIHRyeToKICAgICAgICBvZmZzZXQgPSBvcy5wYXRoLmdldHNpemUocGFydF9wYXRoKQogICAgZXhjZXB0IEV4Y2VwdGlvbjoKICAgICAgICBvZmZzZXQgPSAwCgpzeXMuc3Rkb3V0LndyaXRlKGYiT0ZGU0VUIHtvZmZzZXR9XG4iKQpzeXMuc3Rkb3V0LmZsdXNoKCkKCm1vZGUgPSAnYWInIGlmIG9mZnNldCA+IDAgZWxzZSAnd2InCndpdGggb3BlbihwYXJ0X3BhdGgsIG1vZGUpIGFzIGY6CiAgICB3aGlsZSBUcnVlOgogICAgICAgIGNodW5rID0gc3lzLnN0ZGluLmJ1ZmZlci5yZWFkKDY1NTM2KQogICAgICAgIGlmIG5vdCBjaHVuazoKICAgICAgICAgICAgYnJlYWsKICAgICAgICBmLndyaXRlKGNodW5rKQoKdHJ5OgogICAgb3MucmVwbGFjZShwYXJ0X3BhdGgsIHRhcmdldF9wYXRoKQogICAgZmluYWxfc3ogPSBvcy5wYXRoLmdldHNpemUodGFyZ2V0X3BhdGgpCiAgICBzeXMuc3Rkb3V0LndyaXRlKGYiT0sge2ZpbmFsX3N6fVxuIikKICAgIHN5cy5zdGRvdXQuZmx1c2goKQpleGNlcHQgRXhjZXB0aW9uIGFzIGU6CiAgICBzeXMuc3Rkb3V0LndyaXRlKGYiRVJSIHtlfVxuIikKICAgIHN5cy5zdGRvdXQuZmx1c2goKQogICAgc3lzLmV4aXQoMSkK";

const PYTHON_SINGLE_DOWNLOAD_B64: &str = "aW1wb3J0IG9zLCBzeXMKcCA9IG9zLnBhdGguYWJzcGF0aChvcy5wYXRoLmV4cGFuZHVzZXIoc3lzLmFyZ3ZbMV0pKQpvZmZzZXQgPSBpbnQoc3lzLmFyZ3ZbMl0pCnN6ID0gb3MucGF0aC5nZXRzaXplKHApIGlmIG9zLnBhdGguZXhpc3RzKHApIGVsc2UgMApzeXMuc3Rkb3V0LndyaXRlKGYiU0laRSB7c3p9XG4iKQpzeXMuc3Rkb3V0LmZsdXNoKCkKaWYgc3ogPiAwIGFuZCBvZmZzZXQgPCBzejoKICAgIHdpdGggb3BlbihwLCAncmInKSBhcyBmOgogICAgICAgIGlmIG9mZnNldCA+IDA6CiAgICAgICAgICAgIGYuc2VlayhvZmZzZXQpCiAgICAgICAgd2hpbGUgVHJ1ZToKICAgICAgICAgICAgY2h1bmsgPSBmLnJlYWQoNjU1MzYpCiAgICAgICAgICAgIGlmIG5vdCBjaHVuazoKICAgICAgICAgICAgICAgIGJyZWFrCiAgICAgICAgICAgIHN5cy5zdGRvdXQuYnVmZmVyLndyaXRlKGNodW5rKQogICAgc3lzLnN0ZG91dC5idWZmZXIuZmx1c2goKQo=";

const PYTHON_FOLDER_UPLOAD_B64: &str = "aW1wb3J0IG9zLCBzeXMKZGVzdF9yb290ID0gb3MucGF0aC5hYnNwYXRoKG9zLnBhdGguZXhwYW5kdXNlcihzeXMuYXJndlsxXSkpCm9zLm1ha2VkaXJzKGRlc3Rfcm9vdCwgZXhpc3Rfb2s9VHJ1ZSkKc3RkaW4gPSBzeXMuc3RkaW4uYnVmZmVyCgp3aGlsZSBUcnVlOgogICAgaGVhZGVyID0gc3RkaW4ucmVhZGxpbmUoKQogICAgaWYgbm90IGhlYWRlcjoKICAgICAgICBicmVhawogICAgaGVhZGVyX3N0ciA9IGhlYWRlci5kZWNvZGUoJ3V0Zi04JywgJ3JlcGxhY2UnKS5zdHJpcCgpCiAgICBpZiBub3QgaGVhZGVyX3N0ciBvciBoZWFkZXJfc3RyID09ICdET05FJzoKICAgICAgICBicmVhawogICAgaWYgaGVhZGVyX3N0ci5zdGFydHN3aXRoKCdEICcpOgogICAgICAgIHJlbF9kaXIgPSBoZWFkZXJfc3RyWzI6XS5zdHJpcCgpLnJlcGxhY2UoJ1xcJywgJy8nKQogICAgICAgIHRhcmdldF9kaXIgPSBvcy5wYXRoLmpvaW4oZGVzdF9yb290LCByZWxfZGlyKQogICAgICAgIG9zLm1ha2VkaXJzKHRhcmdldF9kaXIsIGV4aXN0X29rPVRydWUpCiAgICBlbGlmIGhlYWRlcl9zdHIuc3RhcnRzd2l0aCgnRiAnKToKICAgICAgICBwYXJ0cyA9IGhlYWRlcl9zdHJbMjpdLnNwbGl0KCcgJywgMSkKICAgICAgICBpZiBsZW4ocGFydHMpICE9IDI6CiAgICAgICAgICAgIGNvbnRpbnVlCiAgICAgICAgdHJ5OgogICAgICAgICAgICBzaXplID0gaW50KHBhcnRzWzBdKQogICAgICAgICAgICByZWxfZmlsZSA9IHBhcnRzWzFdLnN0cmlwKCkucmVwbGFjZSgnXFwnLCAnLycpCiAgICAgICAgICAgIHRhcmdldF9maWxlID0gb3MucGF0aC5qb2luKGRlc3Rfcm9vdCwgcmVsX2ZpbGUpCiAgICAgICAgICAgIG9zLm1ha2VkaXJzKG9zLnBhdGguZGlybmFtZSh0YXJnZXRfZmlsZSksIGV4aXN0X29rPVRydWUpCiAgICAgICAgICAgIHdpdGggb3Blbih0YXJnZXRfZmlsZSwgJ3diJykgYXMgZjoKICAgICAgICAgICAgICAgIHJlbWFpbmluZyA9IHNpemUKICAgICAgICAgICAgICAgIHdoaWxlIHJlbWFpbmluZyA+IDA6CiAgICAgICAgICAgICAgICAgICAgY2h1bmsgPSBzdGRpbi5yZWFkKG1pbihyZW1haW5pbmcsIDY1NTM2KSkKICAgICAgICAgICAgICAgICAgICBpZiBub3QgY2h1bms6CiAgICAgICAgICAgICAgICAgICAgICAgIGJyZWFrCiAgICAgICAgICAgICAgICAgICAgZi53cml0ZShjaHVuaykKICAgICAgICAgICAgICAgICAgICByZW1haW5pbmcgLT0gbGVuKGNodW5rKQogICAgICAgIGV4Y2VwdCBFeGNlcHRpb246CiAgICAgICAgICAgIHBhc3MK";

const PYTHON_FOLDER_DOWNLOAD_B64: &str = "aW1wb3J0IG9zLCBzeXMKc3JjX3Jvb3QgPSBvcy5wYXRoLmFic3BhdGgob3MucGF0aC5leHBhbmR1c2VyKHN5cy5hcmd2WzFdKSkKc3Rkb3V0ID0gc3lzLnN0ZG91dC5idWZmZXIKCnRvdGFsID0gMApmb3Igcm9vdCwgZGlycywgZmlsZXMgaW4gb3Mud2FsayhzcmNfcm9vdCk6CiAgICBmb3IgZiBpbiBmaWxlczoKICAgICAgICB0cnk6CiAgICAgICAgICAgIHRvdGFsICs9IG9zLnBhdGguZ2V0c2l6ZShvcy5wYXRoLmpvaW4ocm9vdCwgZikpCiAgICAgICAgZXhjZXB0IEV4Y2VwdGlvbjoKICAgICAgICAgICAgcGFzcwoKc3Rkb3V0LndyaXRlKGYiVE9UQUwge3RvdGFsfVxuIi5lbmNvZGUoJ3V0Zi04JykpCnN0ZG91dC5mbHVzaCgpCgpmb3Igcm9vdCwgZGlycywgZmlsZXMgaW4gb3Mud2FsayhzcmNfcm9vdCk6CiAgICBmb3IgZCBpbiBkaXJzOgogICAgICAgIGZ1bGxfZCA9IG9zLnBhdGguam9pbihyb290LCBkKQogICAgICAgIHJlbCA9IG9zLnBhdGgucmVscGF0aChmdWxsX2QsIHNyY19yb290KS5yZXBsYWNlKCdcXCcsICcvJykKICAgICAgICBzdGRvdXQud3JpdGUoZiJEIHtyZWx9XG4iLmVuY29kZSgndXRmLTgnKSkKICAgICAgICBzdGRvdXQuZmx1c2goKQogICAgZm9yIGYgaW4gZmlsZXM6CiAgICAgICAgZnVsbF9mID0gb3MucGF0aC5qb2luKHJvb3QsIGYpCiAgICAgICAgcmVsID0gb3MucGF0aC5yZWxwYXRoKGZ1bGxfZiwgc3JjX3Jvb3QpLnJlcGxhY2UoJ1xcJywgJy8nKQogICAgICAgIHRyeToKICAgICAgICAgICAgc3ogPSBvcy5wYXRoLmdldHNpemUoZnVsbF9mKQogICAgICAgICAgICBzdGRvdXQud3JpdGUoZiJGIHtzen0ge3JlbH1cbiIuZW5jb2RlKCd1dGYtOCcpKQogICAgICAgICAgICBzdGRvdXQuZmx1c2goKQogICAgICAgICAgICB3aXRoIG9wZW4oZnVsbF9mLCAncmInKSBhcyBmcDoKICAgICAgICAgICAgICAgIHdoaWxlIFRydWU6CiAgICAgICAgICAgICAgICAgICAgY2h1bmsgPSBmcC5yZWFkKDY1NTM2KQogICAgICAgICAgICAgICAgICAgIGlmIG5vdCBjaHVuazoKICAgICAgICAgICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgICAgICAgICBzdGRvdXQud3JpdGUoY2h1bmspCiAgICAgICAgICAgICAgICAgICAgc3Rkb3V0LmZsdXNoKCkKICAgICAgICBleGNlcHQgRXhjZXB0aW9uOgogICAgICAgICAgICBwYXNzCgpzdGRvdXQud3JpdGUoYiJET05FXG4iKQpzdGRvdXQuZmx1c2goKQo=";

static REMOTE_DIR_CACHE: std::sync::Mutex<Option<std::collections::HashMap<String, (RemoteDirectoryResult, std::time::Instant)>>> = std::sync::Mutex::new(None);

pub fn invalidate_remote_dir_cache(session_id: &str) {
    let mut guard = REMOTE_DIR_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_mut() {
        map.retain(|k, _| !k.starts_with(session_id));
    }
}

pub fn list_sftp_directory(sess: &RemoteSessionConfig, path: &str, force: bool) -> Result<RemoteDirectoryResult, String> {
    let clean_path = if path.trim().is_empty() || path.trim() == "." { "~" } else { path.trim() };
    let cache_key = format!("{}:{}", sess.id, clean_path);

    if force {
        invalidate_remote_dir_cache(&sess.id);
    } else {
        // Short 3-second deduplication cache to prevent SSH connection storms from rapid UI renders
        let guard = REMOTE_DIR_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_ref() {
            if let Some((cached_res, ts)) = map.get(&cache_key) {
                if ts.elapsed() < Duration::from_secs(3) {
                    return Ok(cached_res.clone());
                }
            }
        }
    }

    // Network switch sessions (H3C Comware, Huawei VRP, Cisco IOS, Ruijie): query via switch CLI `dir`
    if is_switch_session(sess) {
        let dir_res = list_switch_directory(sess, clean_path)?;
        {
            let mut guard = REMOTE_DIR_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(std::collections::HashMap::new);
            map.insert(cache_key, (dir_res.clone(), Instant::now()));
        }
        return Ok(dir_res);
    }

    // Prefer persistent binary SFTP v3 channel (supports `internal-sftp`/chroot hosts and avoids per-click SSH handshakes).
    // Automatically falls back to POSIX shell probing only when the remote server lacks an SFTP subsystem.
    match sftp_client::with_pooled_channel(sess, |wire| wire.list_dir(clean_path)) {
        Ok(dir_res) => {
            let mut guard = REMOTE_DIR_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(std::collections::HashMap::new);
            map.insert(cache_key, (dir_res.clone(), Instant::now()));
            return Ok(dir_res);
        }
        Err(SftpError::Status { code, message }) => {
            return Err(if message.is_empty() {
                format!("SFTP directory listing failed (status {})", code)
            } else {
                message
            });
        }
        Err(SftpError::AuthOrNetwork(msg)) => {
            return Err(msg);
        }
        Err(SftpError::SubsystemUnavailable(_)) | Err(SftpError::Transport(_)) => {
            // Fall through cleanly to POSIX shell / switch CLI probe below
        }
    }

    let quoted_path = posix_single_quote(clean_path);

    // Clean probe command using base64-encoded Python script with reliable POSIX sh fallback.
    // Strictly single-quoted path prevents `$`/`"`/`` ` `` expansion and remote shell injection.
    let probe_cmd = format!(
        r#"python3 -c "import base64; exec(base64.b64decode('{}').decode('utf-8'))" {} 2>/dev/null || (LC_ALL=C; export LC_ALL; p={} && case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac && cd -- "$p" && pwd && (ls -la --full-time 2>/dev/null || ls -la))"#,
        PYTHON_DIR_LIST_B64, quoted_path, quoted_path
    );

    for probe_attempt in 0..2 {
        let output = match run_sftp_ssh_cmd(sess, &probe_cmd, 15) {
            Ok(out) => out,
            Err(e) => {
                if is_switch_session(sess) {
                    let dir_res = list_switch_directory(sess, clean_path)?;
                    let mut guard = REMOTE_DIR_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .get_or_insert_with(std::collections::HashMap::new)
                        .insert(cache_key, (dir_res.clone(), Instant::now()));
                    return Ok(dir_res);
                }
                return Err(e);
            }
        };

        if let Some(start) = output.find("__JSON_START__") {
            if let Some(end) = output.find("__JSON_END__") {
                let json_str = &output[start + "__JSON_START__".len()..end];
                if let Ok(mut dir_res) = serde_json::from_str::<RemoteDirectoryResult>(json_str) {
                    dir_res.items.sort_by(|a, b| {
                        if a.is_dir && !b.is_dir {
                            std::cmp::Ordering::Less
                        } else if !a.is_dir && b.is_dir {
                            std::cmp::Ordering::Greater
                        } else {
                            a.name.to_lowercase().cmp(&b.name.to_lowercase())
                        }
                    });
                    {
                        let mut guard = REMOTE_DIR_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                        let map = guard.get_or_insert_with(std::collections::HashMap::new);
                        map.insert(cache_key, (dir_res.clone(), Instant::now()));
                    }
                    return Ok(dir_res);
                }
            }
        }

        let mut resolved_path = clean_path.to_string();
        let mut ls_slice = output.as_str();

        // Scan for the `pwd` line (even if remote MOTD/.bashrc printed banner lines before `pwd`)
        let mut offset = 0usize;
        for line in output.split_inclusive('\n') {
            let tr = line.trim();
            if tr.starts_with('/') && !tr.contains(' ') && !tr.starts_with("total") {
                resolved_path = tr.to_string();
                ls_slice = &output[offset + line.len()..];
                break;
            }
            offset += line.len();
        }

        let items = parse_ls_output(ls_slice, &resolved_path);
        // Distinguish a genuinely empty directory (`ls -la` still prints `total 0` and `.` / `..` mode lines)
        // from an empty/garbled/interrupted SSH stdout response.
        let has_valid_ls_output = !items.is_empty()
            || ls_slice.lines().any(|l| {
                let t = l.trim();
                t.starts_with("total ")
                    || t.split_whitespace()
                        .next()
                        .map(is_valid_posix_mode)
                        .unwrap_or(false)
            });

        // Fallback detection: if POSIX listing yielded zero valid entries and response resembles a switch banner,
        // route cleanly to switch CLI `dir` instead of rendering empty/garbage entries.
        if items.is_empty() && (is_switch_session(sess) || looks_like_switch_banner(&output)) {
            if let Ok(dir_res) = list_switch_directory(sess, clean_path) {
                let mut guard = REMOTE_DIR_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                guard
                    .get_or_insert_with(std::collections::HashMap::new)
                    .insert(cache_key, (dir_res.clone(), Instant::now()));
                return Ok(dir_res);
            }
        }

        if !has_valid_ls_output {
            if probe_attempt == 0 {
                std::thread::sleep(Duration::from_millis(450));
                continue;
            }
            return Err(
                "Failed to read remote directory listing (empty or interrupted SSH response; please retry)"
                    .to_string(),
            );
        }

        let final_res = RemoteDirectoryResult {
            current_path: resolved_path,
            items,
        };
        {
            let mut guard = REMOTE_DIR_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(std::collections::HashMap::new);
            map.insert(cache_key, (final_res.clone(), Instant::now()));
        }
        return Ok(final_res);
    }

    Err("Failed to read remote directory listing".to_string())
}

pub fn read_sftp_file(sess: &RemoteSessionConfig, path: &str, max_bytes: Option<u64>) -> Result<FileContentResult, String> {
    let limit = max_bytes.unwrap_or(2 * 1024 * 1024); // 2MB default limit
    if is_switch_session(sess) {
        let sw_path = sanitize_switch_cli_path(path)?;
        if is_switch_binary_extension(&sw_path) {
            return Err("Binary switch firmware/archive files cannot be opened in the text viewer; use Download instead.".to_string());
        }
        let content = remote::run_ssh_switch_utility_command(sess, &format!("more {}", sw_path), 25, false)?;
        let size = content.len() as u64;
        let truncated = size > limit;
        let final_content = if truncated {
            let mut end = limit as usize;
            while end > 0 && !content.is_char_boundary(end) {
                end -= 1;
            }
            content[..end].to_string()
        } else {
            content
        };
        return Ok(FileContentResult {
            content: final_content,
            size,
            truncated,
        });
    }

    match sftp_client::with_pooled_channel(sess, |wire| wire.read_file(path, limit)) {
        Ok((raw_bytes, size, truncated)) => {
            return Ok(FileContentResult {
                content: String::from_utf8_lossy(&raw_bytes).to_string(),
                size,
                truncated,
            });
        }
        Err(SftpError::Status { code, message }) => {
            return Err(if message.is_empty() {
                format!("Failed to read remote file (SFTP status {})", code)
            } else {
                message
            });
        }
        Err(SftpError::AuthOrNetwork(msg)) => return Err(msg),
        Err(SftpError::SubsystemUnavailable(_)) | Err(SftpError::Transport(_)) => {}
    }

    let quoted_path = posix_single_quote(path);

    // Check size first
    let stat_cmd = format!(
        r#"python3 -c "import os,sys; p=os.path.expanduser(sys.argv[1]); print(os.path.getsize(p) if os.path.exists(p) else 0)" {} 2>/dev/null || (p={} && case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac && wc -c < "$p" 2>/dev/null || echo 0)"#,
        quoted_path, quoted_path
    );
    let size_out = run_sftp_ssh_cmd(sess, &stat_cmd, 10).unwrap_or_else(|_| "0".into());
    let size = size_out.trim().parse::<u64>().unwrap_or(0);

    let cmd = format!(
        r#"python3 -c "import sys,os,base64; p=os.path.expanduser(sys.argv[1]); f=open(p, 'rb'); sys.stdout.buffer.write(base64.b64encode(f.read({}))); f.close()" {} 2>/dev/null || (p={} && case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac && head -c {} "$p" | base64)"#,
        limit, quoted_path, quoted_path, limit
    );

    let b64_output = run_sftp_ssh_cmd(sess, &cmd, 15)?;
    let clean_b64: String = b64_output.split_whitespace().collect();

    let bytes = match decode_base64(&clean_b64) {
        Some(raw) => String::from_utf8_lossy(&raw).to_string(),
        None => clean_b64,
    };

    Ok(FileContentResult {
        content: bytes,
        size,
        truncated: size > limit,
    })
}

pub fn read_sftp_file_bytes(sess: &RemoteSessionConfig, path: &str, max_bytes: Option<u64>) -> Result<Vec<u8>, String> {
    let limit = max_bytes.unwrap_or(50 * 1024 * 1024);
    if !is_switch_session(sess) {
        match sftp_client::with_pooled_channel(sess, |wire| wire.read_file(path, limit)) {
            Ok((raw_bytes, _, _)) => return Ok(raw_bytes),
            Err(SftpError::Status { code, message }) => {
                return Err(if message.is_empty() {
                    format!("Failed to read remote binary file (SFTP status {})", code)
                } else {
                    message
                });
            }
            Err(SftpError::AuthOrNetwork(msg)) => return Err(msg),
            Err(SftpError::SubsystemUnavailable(_)) | Err(SftpError::Transport(_)) => {}
        }
    }
    let quoted_path = posix_single_quote(path);

    let cmd = format!(
        r#"python3 -c "import sys,os,base64; p=os.path.expanduser(sys.argv[1]); f=open(p, 'rb'); sys.stdout.buffer.write(base64.b64encode(f.read({}))); f.close()" {} 2>/dev/null || (p={} && case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac && head -c {} "$p" | base64)"#,
        limit, quoted_path, quoted_path, limit
    );

    let b64_output = run_sftp_ssh_cmd(sess, &cmd, 30)?;
    let clean_b64: String = b64_output.split_whitespace().collect();

    decode_base64(&clean_b64).ok_or_else(|| "Failed to decode base64 file data".to_string())
}

pub fn write_sftp_file(sess: &RemoteSessionConfig, path: &str, content: &str) -> Result<(), String> {
    if is_switch_session(sess) {
        return Err("Direct inline saving is not supported on network switches; upload the edited file via SFTP (requires 'sftp server enable') or FTP.".to_string());
    }
    match sftp_client::with_pooled_channel(sess, |wire| wire.write_file(path, content.as_bytes())) {
        Ok(()) => {
            invalidate_remote_dir_cache(&sess.id);
            return Ok(());
        }
        Err(SftpError::Status { code, message }) => {
            return Err(if message.is_empty() {
                format!("Remote write failed (SFTP status {})", code)
            } else {
                format!("Remote write failed: {}", message)
            });
        }
        Err(SftpError::AuthOrNetwork(msg)) => return Err(msg),
        Err(SftpError::SubsystemUnavailable(_)) | Err(SftpError::Transport(_)) => {}
    }
    let quoted_path = posix_single_quote(path);
    let cmd = format!(
        r#"python3 -c "import sys,os; p=os.path.expanduser(sys.argv[1]); f=open(p, 'wb'); f.write(sys.stdin.buffer.read()); f.close()" {} 2>/dev/null || (p={} && case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac && cat > "$p")"#,
        quoted_path, quoted_path
    );

    let (mut child, temp_askpass) = spawn_sftp_ssh_cmd(sess, &cmd, true)?;
    // Drain stdout/stderr concurrently to avoid pipe deadlocks on large writes
    let stdout_drain = child.stdout.take().map(|mut s| {
        std::thread::spawn(move || {
            let mut sink = Vec::new();
            let _ = s.read_to_end(&mut sink);
        })
    });
    let stderr_drain = child.stderr.take().map(|mut s| {
        std::thread::spawn(move || {
            let mut err = String::new();
            let _ = s.read_to_string(&mut err);
            err
        })
    });

    if let Some(mut stdin) = child.stdin.take() {
        let write_res = stdin.write_all(content.as_bytes());
        drop(stdin);
        if let Err(e) = write_res {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return Err(format!("Failed to write content to remote file: {}", e));
        }
    }

    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err("Remote file write timed out after 30s".to_string());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => break Err(format!("Failed to complete remote write: {}", e)),
        }
    };

    if let Some(h) = stdout_drain {
        let _ = h.join();
    }
    let stderr_text = stderr_drain.and_then(|h| h.join().ok()).unwrap_or_default();

    if let Some(ref p) = temp_askpass {
        let _ = std::fs::remove_dir_all(p);
    }

    let exit_status = status?;
    if !exit_status.success() {
        let detail = stderr_text.trim();
        if !detail.is_empty() {
            return Err(format!("Remote write failed: {}", detail));
        }
        return Err("Remote write process returned non-zero exit code".to_string());
    }

    Ok(())
}

pub fn create_sftp_directory(sess: &RemoteSessionConfig, path: &str) -> Result<(), String> {
    if is_switch_session(sess) {
        let sw_path = sanitize_switch_cli_path(path)?;
        remote::run_ssh_switch_utility_command(sess, &format!("mkdir {}", sw_path), 15, false)?;
        invalidate_remote_dir_cache(&sess.id);
        return Ok(());
    }
    match sftp_client::with_pooled_channel(sess, |wire| wire.mkdir_p(path)) {
        Ok(()) => {
            invalidate_remote_dir_cache(&sess.id);
            return Ok(());
        }
        Err(SftpError::Status { code, message }) => {
            return Err(if message.is_empty() {
                format!("Failed to create directory (SFTP status {})", code)
            } else {
                message
            });
        }
        Err(SftpError::AuthOrNetwork(msg)) => return Err(msg),
        Err(SftpError::SubsystemUnavailable(_)) | Err(SftpError::Transport(_)) => {}
    }
    let quoted_path = posix_single_quote(path);
    let cmd = format!(r#"p={}; case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac; mkdir -p -- "$p""#, quoted_path);
    run_sftp_ssh_cmd(sess, &cmd, 10)?;
    invalidate_remote_dir_cache(&sess.id);
    Ok(())
}

pub fn create_sftp_file(sess: &RemoteSessionConfig, path: &str) -> Result<(), String> {
    if is_switch_session(sess) {
        return Err("Creating blank files directly on network switch flash is not supported via CLI; upload a file via SFTP or FTP.".to_string());
    }
    match sftp_client::with_pooled_channel(sess, |wire| wire.create_file(path)) {
        Ok(()) => {
            invalidate_remote_dir_cache(&sess.id);
            return Ok(());
        }
        Err(SftpError::Status { code, message }) => {
            return Err(if message.is_empty() {
                format!("Failed to create remote file (SFTP status {})", code)
            } else {
                message
            });
        }
        Err(SftpError::AuthOrNetwork(msg)) => return Err(msg),
        Err(SftpError::SubsystemUnavailable(_)) | Err(SftpError::Transport(_)) => {}
    }
    let quoted_path = posix_single_quote(path);
    let cmd = format!(r#"p={}; case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac; touch -- "$p""#, quoted_path);
    run_sftp_ssh_cmd(sess, &cmd, 10)?;
    invalidate_remote_dir_cache(&sess.id);
    Ok(())
}

pub fn delete_sftp_item(sess: &RemoteSessionConfig, path: &str, is_dir: bool) -> Result<(), String> {
    if is_switch_session(sess) {
        let sw_path = sanitize_switch_cli_path(path)?;
        let cmd = if is_dir {
            format!("rmdir {}", sw_path)
        } else {
            format!("delete /unreserved {}", sw_path)
        };
        remote::run_ssh_switch_utility_command(sess, &cmd, 15, true)?;
        invalidate_remote_dir_cache(&sess.id);
        return Ok(());
    }
    match sftp_client::with_pooled_channel(sess, |wire| wire.delete_item(path, is_dir)) {
        Ok(()) => {
            invalidate_remote_dir_cache(&sess.id);
            return Ok(());
        }
        Err(SftpError::Status { code, message }) => {
            return Err(if message.is_empty() {
                format!("Failed to delete remote item (SFTP status {})", code)
            } else {
                message
            });
        }
        Err(SftpError::AuthOrNetwork(msg)) => return Err(msg),
        Err(SftpError::SubsystemUnavailable(_)) | Err(SftpError::Transport(_)) => {}
    }
    let quoted_path = posix_single_quote(path);
    let cmd = format!(r#"p={}; case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac; rm -rf -- "$p""#, quoted_path);
    run_sftp_ssh_cmd(sess, &cmd, 15)?;
    invalidate_remote_dir_cache(&sess.id);
    Ok(())
}

pub fn rename_sftp_item(sess: &RemoteSessionConfig, old_path: &str, new_path: &str) -> Result<(), String> {
    if is_switch_session(sess) {
        let sw_old = sanitize_switch_cli_path(old_path)?;
        let sw_new = sanitize_switch_cli_path(new_path)?;
        remote::run_ssh_switch_utility_command(sess, &format!("rename {} {}", sw_old, sw_new), 15, false)?;
        invalidate_remote_dir_cache(&sess.id);
        return Ok(());
    }
    match sftp_client::with_pooled_channel(sess, |wire| wire.rename_item(old_path, new_path)) {
        Ok(()) => {
            invalidate_remote_dir_cache(&sess.id);
            return Ok(());
        }
        Err(SftpError::Status { code, message }) => {
            return Err(if message.is_empty() {
                format!("Failed to rename remote item (SFTP status {})", code)
            } else {
                message
            });
        }
        Err(SftpError::AuthOrNetwork(msg)) => return Err(msg),
        Err(SftpError::SubsystemUnavailable(_)) | Err(SftpError::Transport(_)) => {}
    }
    let old_q = posix_single_quote(old_path);
    let new_q = posix_single_quote(new_path);
    let cmd = format!(
        r#"o={}; n={}; case "$o" in "~"|"~/"*) o="$HOME${{o#\~}}" ;; esac; case "$n" in "~"|"~/"*) n="$HOME${{n#\~}}" ;; esac; mv -f -- "$o" "$n""#,
        old_q, new_q
    );
    run_sftp_ssh_cmd(sess, &cmd, 15)?;
    invalidate_remote_dir_cache(&sess.id);
    Ok(())
}

// ---------------------------------------------------------------------------
// Resumable Download & Upload with Breakpoint Continuation
// ---------------------------------------------------------------------------

/// Attempts a binary SFTP v3 streaming download (supporting `internal-sftp` / chroot hosts,
/// breakpoint resume via `.ait_part`, pause, cancel, and 250ms progress updates).
/// Returns `None` ONLY when the remote host has no SFTP subsystem so the caller falls back
/// seamlessly to the POSIX shell streaming path.
#[allow(clippy::too_many_arguments)]
fn try_download_via_sftp_v3(
    app: &AppHandle,
    state: &FileManagerState,
    task_id: &str,
    session: &RemoteSessionConfig,
    remote_path: &str,
    local_path: &str,
    resume: bool,
) -> Option<Result<(), String>> {
    if sftp_client::is_subsystem_marked_unavailable(&session.id) {
        return None;
    }

    let mut ch = match LiveSftpChannel::connect(session) {
        Ok(c) => c,
        Err(e) if e.should_fallback_to_shell() => {
            sftp_client::mark_subsystem_unavailable(&session.id);
            return None;
        }
        Err(e) if e.is_transport() => return None,
        Err(e) => {
            let err_msg = e.to_string();
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id: session.id.clone(),
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            return Some(Err(err_msg));
        }
    };

    let (cancel_flag, pause_flag) = state.register_task(task_id);
    let session_id = session.id.clone();
    let part_path = format!("{}.ait_part", local_path);
    let resolved_remote = sftp_client::resolve_sftp_path(&ch.wire.home_dir, remote_path);

    let emit_err = |err_msg: &str, transferred: u64, total: u64| {
        let _ = app.emit(
            "file-transfer-progress",
            TransferProgressEvent {
                task_id: task_id.to_string(),
                session_id: session_id.clone(),
                remote_path: remote_path.to_string(),
                local_path: local_path.to_string(),
                direction: "download".into(),
                protocol: "sftp".into(),
                transferred_bytes: transferred,
                total_bytes: total,
                speed_bps: 0,
                percentage: if total > 0 {
                    (transferred as f64 / total as f64) * 100.0
                } else {
                    0.0
                },
                status: "error".into(),
                error: Some(err_msg.to_string()),
            },
        );
    };

    let stat_size = ch
        .wire
        .stat(&resolved_remote, true)
        .ok()
        .and_then(|a| a.size);
    let total_bytes = stat_size.unwrap_or(0);

    let handle = match ch.wire.open_file(&resolved_remote, sftp_client::SSH_FXF_READ) {
        Ok(h) => h,
        Err(e) => {
            let msg = format!("Failed to open remote file for download: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, 0, total_bytes);
            return Some(Err(msg));
        }
    };

    let mut offset = 0u64;
    let mut local_file = match if resume && Path::new(&part_path).exists() {
        let existing_len = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
        if total_bytes == 0 || existing_len < total_bytes {
            offset = existing_len;
            std::fs::OpenOptions::new().create(true).append(true).open(&part_path)
        } else {
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&part_path)
        }
    } else {
        std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
    } {
        Ok(f) => f,
        Err(e) => {
            let _ = ch.wire.close_handle(&handle);
            let msg = format!("Failed to create/open local download destination: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, 0, total_bytes);
            return Some(Err(msg));
        }
    };

    let mut transferred_bytes = offset;
    let mut last_emit = Instant::now();
    let mut last_bytes = transferred_bytes;

    let stream_outcome = ch.wire.stream_read_pipelined(
        &handle,
        offset,
        None,
        stat_size,
        Some(&cancel_flag),
        Some(&pause_flag),
        |chunk| {
            local_file.write_all(chunk)?;
            transferred_bytes += chunk.len() as u64;

            let now = Instant::now();
            if now.duration_since(last_emit) >= Duration::from_millis(250) {
                let elapsed = now.duration_since(last_emit).as_secs_f64();
                let speed = if elapsed > 0.0 {
                    ((transferred_bytes - last_bytes) as f64 / elapsed) as u64
                } else {
                    0
                };
                last_emit = now;
                last_bytes = transferred_bytes;
                let percentage = if total_bytes > 0 {
                    ((transferred_bytes as f64 / total_bytes as f64) * 100.0).min(99.0)
                } else {
                    0.0
                };
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id: task_id.to_string(),
                        session_id: session_id.clone(),
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        direction: "download".into(),
                        protocol: "sftp".into(),
                        transferred_bytes,
                        total_bytes,
                        speed_bps: speed,
                        percentage,
                        status: "transferring".into(),
                        error: None,
                    },
                );
            }
            Ok(())
        },
    );

    match stream_outcome {
        Ok(sftp_client::SftpStreamOutcome::Completed) => {}
        Ok(sftp_client::SftpStreamOutcome::Cancelled) => {
            ch.kill_now();
            drop(local_file);
            let _ = std::fs::remove_file(&part_path);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }
        Ok(sftp_client::SftpStreamOutcome::Paused) => {
            ch.kill_now();
            drop(local_file);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 {
                        (transferred_bytes as f64 / total_bytes as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }
        Err(sftp_client::SftpStreamError::LocalIo(e)) => {
            let _ = ch.wire.close_handle(&handle);
            let msg = format!("Failed to write to local file: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, transferred_bytes, total_bytes);
            return Some(Err(msg));
        }
        Err(sftp_client::SftpStreamError::Sftp(e)) => {
            let _ = ch.wire.close_handle(&handle);
            let msg = format!("SFTP read error during download: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, transferred_bytes, total_bytes);
            return Some(Err(msg));
        }
    }

    let _ = ch.wire.close_handle(&handle);
    drop(local_file);

    if let Err(e) = std::fs::rename(&part_path, local_path) {
        let msg = format!("Failed to rename downloaded file to destination: {}", e);
        state.unregister_task(task_id);
        emit_err(&msg, transferred_bytes, total_bytes);
        return Some(Err(msg));
    }

    state.unregister_task(task_id);
    let _ = app.emit(
        "file-transfer-progress",
        TransferProgressEvent {
            task_id: task_id.to_string(),
            session_id,
            remote_path: remote_path.to_string(),
            local_path: local_path.to_string(),
            direction: "download".into(),
            protocol: "sftp".into(),
            transferred_bytes,
            total_bytes: transferred_bytes.max(total_bytes),
            speed_bps: 0,
            percentage: 100.0,
            status: "completed".into(),
            error: None,
        },
    );
    Some(Ok(()))
}

/// Attempts a binary SFTP v3 streaming upload (supporting `internal-sftp` / chroot hosts,
/// breakpoint resume via `.ait_part`, atomic rename, pause, cancel, and 250ms progress updates).
#[allow(clippy::too_many_arguments)]
fn try_upload_via_sftp_v3(
    app: &AppHandle,
    state: &FileManagerState,
    task_id: &str,
    session: &RemoteSessionConfig,
    local_path: &str,
    remote_path: &str,
    resume: bool,
) -> Option<Result<(), String>> {
    if sftp_client::is_subsystem_marked_unavailable(&session.id) {
        return None;
    }

    let mut ch = match LiveSftpChannel::connect(session) {
        Ok(c) => c,
        Err(e) if e.should_fallback_to_shell() => {
            sftp_client::mark_subsystem_unavailable(&session.id);
            return None;
        }
        Err(e) if e.is_transport() => return None,
        Err(e) => {
            let err_msg = e.to_string();
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id: session.id.clone(),
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            return Some(Err(err_msg));
        }
    };

    let (cancel_flag, pause_flag) = state.register_task(task_id);
    let session_id = session.id.clone();

    let emit_err = |err_msg: &str, transferred: u64, total: u64| {
        let _ = app.emit(
            "file-transfer-progress",
            TransferProgressEvent {
                task_id: task_id.to_string(),
                session_id: session_id.clone(),
                remote_path: remote_path.to_string(),
                local_path: local_path.to_string(),
                direction: "upload".into(),
                protocol: "sftp".into(),
                transferred_bytes: transferred,
                total_bytes: total,
                speed_bps: 0,
                percentage: if total > 0 {
                    (transferred as f64 / total as f64) * 100.0
                } else {
                    0.0
                },
                status: "error".into(),
                error: Some(err_msg.to_string()),
            },
        );
    };

    let total_bytes = match std::fs::metadata(local_path).map(|m| m.len()) {
        Ok(len) => len,
        Err(e) => {
            let msg = format!("Failed to read local file size: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, 0, 0);
            return Some(Err(msg));
        }
    };
    let mut local_file = match std::fs::File::open(local_path) {
        Ok(f) => f,
        Err(e) => {
            let msg = format!("Failed to open local file for upload: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, 0, total_bytes);
            return Some(Err(msg));
        }
    };

    let resolved_remote = sftp_client::resolve_sftp_path(&ch.wire.home_dir, remote_path);
    if let Some(slash) = resolved_remote.rfind('/') {
        let parent = &resolved_remote[..slash];
        if !parent.is_empty() && parent != "/" {
            let _ = ch.wire.mkdir_p(parent);
        }
    }
    let remote_part = format!("{}.ait_part", resolved_remote);

    let mut offset = 0u64;
    if resume {
        if let Ok(st) = ch.wire.stat(&remote_part, false) {
            let existing = st.size.unwrap_or(0);
            if existing > 0 && existing < total_bytes {
                offset = existing;
            }
        }
    }
    if offset > 0 {
        if let Err(e) = local_file.seek(SeekFrom::Start(offset)) {
            let msg = format!("Failed to seek local file to offset {}: {}", offset, e);
            state.unregister_task(task_id);
            emit_err(&msg, 0, total_bytes);
            return Some(Err(msg));
        }
    }

    let pflags = if offset > 0 {
        sftp_client::SSH_FXF_WRITE | sftp_client::SSH_FXF_CREAT
    } else {
        sftp_client::SSH_FXF_WRITE | sftp_client::SSH_FXF_CREAT | sftp_client::SSH_FXF_TRUNC
    };
    let handle = match ch.wire.open_file(&remote_part, pflags) {
        Ok(h) => h,
        Err(e) => {
            let msg = format!("Failed to open remote file for upload: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, offset, total_bytes);
            return Some(Err(msg));
        }
    };

    let mut transferred_bytes = offset;
    let mut last_emit = Instant::now();
    let mut last_bytes = transferred_bytes;

    let stream_outcome = ch.wire.stream_write_pipelined(
        &handle,
        offset,
        &mut local_file,
        Some(&cancel_flag),
        Some(&pause_flag),
        |acked| {
            transferred_bytes += acked;

            let now = Instant::now();
            if now.duration_since(last_emit) >= Duration::from_millis(250) {
                let elapsed = now.duration_since(last_emit).as_secs_f64();
                let speed = if elapsed > 0.0 {
                    ((transferred_bytes - last_bytes) as f64 / elapsed) as u64
                } else {
                    0
                };
                last_emit = now;
                last_bytes = transferred_bytes;
                let percentage = if total_bytes > 0 {
                    ((transferred_bytes as f64 / total_bytes as f64) * 100.0).min(99.0)
                } else {
                    0.0
                };
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id: task_id.to_string(),
                        session_id: session_id.clone(),
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        direction: "upload".into(),
                        protocol: "sftp".into(),
                        transferred_bytes,
                        total_bytes,
                        speed_bps: speed,
                        percentage,
                        status: "transferring".into(),
                        error: None,
                    },
                );
            }
        },
    );

    match stream_outcome {
        Ok(sftp_client::SftpStreamOutcome::Completed) => {}
        Ok(sftp_client::SftpStreamOutcome::Cancelled) => {
            ch.kill_now();
            remove_remote_partial_file(session, &remote_part);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }
        Ok(sftp_client::SftpStreamOutcome::Paused) => {
            ch.kill_now();
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 {
                        (transferred_bytes as f64 / total_bytes as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }
        Err(sftp_client::SftpStreamError::LocalIo(e)) => {
            let _ = ch.wire.close_handle(&handle);
            let msg = format!("Local read error: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, transferred_bytes, total_bytes);
            return Some(Err(msg));
        }
        Err(sftp_client::SftpStreamError::Sftp(e)) => {
            let _ = ch.wire.close_handle(&handle);
            let msg = format!("SFTP write error during upload: {}", e);
            state.unregister_task(task_id);
            emit_err(&msg, transferred_bytes, total_bytes);
            return Some(Err(msg));
        }
    }

    if let Err(e) = ch.wire.close_handle(&handle) {
        let msg = format!("Failed to flush remote SFTP file: {}", e);
        state.unregister_task(task_id);
        emit_err(&msg, transferred_bytes, total_bytes);
        return Some(Err(msg));
    }

    if let Err(e) = ch.wire.rename_item(&remote_part, &resolved_remote) {
        let msg = format!("Failed to finalize uploaded file: {}", e);
        state.unregister_task(task_id);
        emit_err(&msg, transferred_bytes, total_bytes);
        return Some(Err(msg));
    }

    invalidate_remote_dir_cache(&session_id);
    state.unregister_task(task_id);
    let _ = app.emit(
        "file-transfer-progress",
        TransferProgressEvent {
            task_id: task_id.to_string(),
            session_id,
            remote_path: remote_path.to_string(),
            local_path: local_path.to_string(),
            direction: "upload".into(),
            protocol: "sftp".into(),
            transferred_bytes: total_bytes,
            total_bytes,
            speed_bps: 0,
            percentage: 100.0,
            status: "completed".into(),
            error: None,
        },
    );
    Some(Ok(()))
}

pub fn download_sftp_file(
    app: AppHandle,
    state: FileManagerState,
    task_id: String,
    session: RemoteSessionConfig,
    remote_path: String,
    local_path: String,
    resume: bool,
) -> Result<(), String> {
    if is_switch_session(&session) {
        let session_id = session.id.clone();
        let sw_remote = sanitize_switch_cli_path(&remote_path)?;
        // 1. Try native OpenSSH `sftp` subsystem first (supports binary firmware, archives, and configs when enabled)
        let sftp_remote = sw_remote.replace('"', "\\\"");
        let sftp_local = local_path.replace('\\', "/").replace('"', "\\\"");
        let batch = format!("get \"{}\" \"{}\"\n", sftp_remote, sftp_local);
        match run_native_sftp_batch(&session, &batch, 120) {
            Ok(_) => {
                let sz = std::fs::metadata(&local_path).map(|m| m.len()).unwrap_or(0);
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id,
                        session_id,
                        remote_path,
                        local_path,
                        direction: "download".into(),
                        protocol: "sftp".into(),
                        transferred_bytes: sz,
                        total_bytes: sz,
                        speed_bps: 0,
                        percentage: 100.0,
                        status: "completed".into(),
                        error: None,
                    },
                );
                return Ok(());
            }
            Err(sftp_err) => {
                // 2. Fallback for switch text/config files: fetch via CLI `more <path>` when SFTP server is disabled
                if !is_switch_binary_extension(&sw_remote) && is_switch_text_extension(&sw_remote) {
                    if let Ok(content) = remote::run_ssh_switch_utility_command(&session, &format!("more {}", sw_remote), 30, false) {
                        std::fs::write(&local_path, content.as_bytes())
                            .map_err(|e| format!("Failed to write local switch config file: {}", e))?;
                        let sz = content.len() as u64;
                        let _ = app.emit(
                            "file-transfer-progress",
                            TransferProgressEvent {
                                task_id,
                                session_id,
                                remote_path,
                                local_path,
                                direction: "download".into(),
                                protocol: "sftp".into(),
                                transferred_bytes: sz,
                                total_bytes: sz,
                                speed_bps: 0,
                                percentage: 100.0,
                                status: "completed".into(),
                                error: None,
                            },
                        );
                        return Ok(());
                    }
                }
                let err_msg = format!(
                    "Switch SFTP download failed ({}). Enable SFTP server on the switch (e.g. 'sftp server enable') or switch to FTP.",
                    sftp_err
                );
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id,
                        session_id,
                        remote_path,
                        local_path,
                        direction: "download".into(),
                        protocol: "sftp".into(),
                        transferred_bytes: 0,
                        total_bytes: 0,
                        speed_bps: 0,
                        percentage: 0.0,
                        status: "error".into(),
                        error: Some(err_msg.clone()),
                    },
                );
                return Err(err_msg);
            }
        }
    }

    if let Some(res) = try_download_via_sftp_v3(
        &app,
        &state,
        &task_id,
        &session,
        &remote_path,
        &local_path,
        resume,
    ) {
        return res;
    }

    let (cancel_flag, pause_flag) = state.register_task(&task_id);
    let session_id = session.id.clone();
    let part_path = format!("{}.ait_part", local_path);

    // 1. Check local part file for breakpoint continuation
    let mut offset = 0u64;
    let mut file = match if resume && Path::new(&part_path).exists() {
        let existing_len = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
        offset = existing_len;
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part_path)
    } else {
        std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
    } {
        Ok(f) => f,
        Err(e) => {
            let err_msg = format!("Failed to create/open local download destination: {}", e);
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            return Err(err_msg);
        }
    };

    // 2. Build remote streaming command (Single SSH connection outputs SIZE first, then streams data)
    let escaped_remote = remote_path.replace('\'', "'\\''");
    let stream_cmd = format!(
        r#"python3 -c "import base64; exec(base64.b64decode('{}').decode('utf-8'))" "{}" {} 2>/dev/null || (p="{}" && case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac && echo "SIZE $(wc -c < "$p" 2>/dev/null || echo 0)" && if [ "{}" -gt 0 ]; then tail -c +{} "$p"; else cat "$p"; fi)"#,
        PYTHON_SINGLE_DOWNLOAD_B64,
        escaped_remote,
        offset,
        escaped_remote,
        offset,
        offset + 1
    );

    let (mut child, temp_askpass) = spawn_sftp_ssh_cmd(&session, &stream_cmd, false)?;
    if let Some(mut err_reader) = child.stderr.take() {
        std::thread::spawn(move || {
            use std::io::Read;
            let mut dev_null = [0u8; 4096];
            while let Ok(n) = err_reader.read(&mut dev_null) {
                if n == 0 { break; }
            }
        });
    }
    let mut stdout = child.stdout.take().ok_or("Failed to open child stdout")?;

    // Read first line: "SIZE <total_bytes>\n"
    let mut first_line = Vec::new();
    let mut b = [0u8; 1];
    while stdout.read_exact(&mut b).is_ok() {
        if b[0] == b'\n' {
            break;
        }
        first_line.push(b[0]);
        if first_line.len() > 256 {
            break;
        }
    }
    let line_str = String::from_utf8_lossy(&first_line);
    let mut total_bytes = 0u64;
    if line_str.starts_with("SIZE ") {
        total_bytes = line_str["SIZE ".len()..].trim().parse::<u64>().unwrap_or(0);
    }

    let mut transferred_bytes = offset;
    let mut buf = [0u8; 64 * 1024];
    let mut last_emit = Instant::now();
    let mut last_bytes = transferred_bytes;

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Ok(());
        }

        if pause_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 { (transferred_bytes as f64 / total_bytes as f64) * 100.0 } else { 0.0 },
                    status: "paused".into(),
                    error: None,
                },
            );
            return Ok(());
        }

        match stdout.read(&mut buf) {
            Ok(0) => break, // EOF reached
            Ok(n) => {
                file.write_all(&buf[..n])
                    .map_err(|e| format!("Failed to write to local file: {}", e))?;
                transferred_bytes += n as u64;

                let now = Instant::now();
                if now.duration_since(last_emit) >= Duration::from_millis(250) {
                    let elapsed = now.duration_since(last_emit).as_secs_f64();
                    let speed = if elapsed > 0.0 {
                        ((transferred_bytes - last_bytes) as f64 / elapsed) as u64
                    } else {
                        0
                    };
                    last_emit = now;
                    last_bytes = transferred_bytes;

                    let percentage = if total_bytes > 0 {
                        ((transferred_bytes as f64 / total_bytes as f64) * 100.0).min(99.0)
                    } else {
                        0.0
                    };

                    let _ = app.emit(
                        "file-transfer-progress",
                        TransferProgressEvent {
                            task_id: task_id.clone(),
                            session_id: session_id.clone(),
                            remote_path: remote_path.clone(),
                            local_path: local_path.clone(),
                            direction: "download".into(),
                            protocol: "sftp".into(),
                            transferred_bytes,
                            total_bytes,
                            speed_bps: speed,
                            percentage,
                            status: "transferring".into(),
                            error: None,
                        },
                    );
                }
            }
            Err(e) => {
                let _ = child.kill();
                if let Some(ref p) = temp_askpass {
                    let _ = std::fs::remove_dir_all(p);
                }
                state.unregister_task(&task_id);
                return Err(format!("Read error during download: {}", e));
            }
        }
    }

    drop(stdout);
    let child_status = child.wait();
    if let Some(ref p) = temp_askpass {
        let _ = std::fs::remove_dir_all(p);
    }
    drop(file);

    if let Ok(ref status) = child_status {
        if !status.success() {
            let err_msg = format!("Remote download stream failed with exit code: {:?}", status.code());
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 { (transferred_bytes as f64 / total_bytes as f64) * 100.0 } else { 0.0 },
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            return Err(err_msg);
        }
    }

    // Atomic rename from .ait_part to destination file
    if let Err(e) = std::fs::rename(&part_path, &local_path) {
        let err_msg = format!("Failed to rename downloaded file to destination: {}", e);
        state.unregister_task(&task_id);
        let _ = app.emit(
            "file-transfer-progress",
            TransferProgressEvent {
                task_id,
                session_id,
                remote_path,
                local_path,
                direction: "download".into(),
                protocol: "sftp".into(),
                transferred_bytes,
                total_bytes,
                speed_bps: 0,
                percentage: if total_bytes > 0 { (transferred_bytes as f64 / total_bytes as f64) * 100.0 } else { 0.0 },
                status: "error".into(),
                error: Some(err_msg.clone()),
            },
        );
        return Err(err_msg);
    }
    state.unregister_task(&task_id);

    let _ = app.emit(
        "file-transfer-progress",
        TransferProgressEvent {
            task_id,
            session_id,
            remote_path,
            local_path,
            direction: "download".into(),
            protocol: "sftp".into(),
            transferred_bytes,
            total_bytes: transferred_bytes.max(total_bytes),
            speed_bps: 0,
            percentage: 100.0,
            status: "completed".into(),
            error: None,
        },
    );

    Ok(())
}

pub fn upload_sftp_file(
    app: AppHandle,
    state: FileManagerState,
    task_id: String,
    session: RemoteSessionConfig,
    local_path: String,
    remote_path: String,
    resume: bool,
) -> Result<(), String> {
    if is_switch_session(&session) {
        let session_id = session.id.clone();
        let total_bytes = std::fs::metadata(&local_path).map(|m| m.len()).unwrap_or(0);
        let sw_remote = sanitize_switch_cli_path(&remote_path)?;
        let sftp_remote = sw_remote.replace('"', "\\\"");
        let sftp_local = local_path.replace('\\', "/").replace('"', "\\\"");
        let batch = format!("put \"{}\" \"{}\"\n", sftp_local, sftp_remote);
        match run_native_sftp_batch(&session, &batch, 180) {
            Ok(_) => {
                invalidate_remote_dir_cache(&session_id);
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id,
                        session_id,
                        remote_path,
                        local_path,
                        direction: "upload".into(),
                        protocol: "sftp".into(),
                        transferred_bytes: total_bytes,
                        total_bytes,
                        speed_bps: 0,
                        percentage: 100.0,
                        status: "completed".into(),
                        error: None,
                    },
                );
                return Ok(());
            }
            Err(sftp_err) => {
                let err_msg = format!(
                    "Switch SFTP upload failed ({}). Enable SFTP server on the switch (e.g. 'sftp server enable') or switch to FTP.",
                    sftp_err
                );
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id,
                        session_id,
                        remote_path,
                        local_path,
                        direction: "upload".into(),
                        protocol: "sftp".into(),
                        transferred_bytes: 0,
                        total_bytes,
                        speed_bps: 0,
                        percentage: 0.0,
                        status: "error".into(),
                        error: Some(err_msg.clone()),
                    },
                );
                return Err(err_msg);
            }
        }
    }

    if let Some(res) = try_upload_via_sftp_v3(
        &app,
        &state,
        &task_id,
        &session,
        &local_path,
        &remote_path,
        resume,
    ) {
        return res;
    }

    let (cancel_flag, pause_flag) = state.register_task(&task_id);
    let session_id = session.id.clone();
    let total_bytes = match std::fs::metadata(&local_path).map(|m| m.len()) {
        Ok(len) => len,
        Err(e) => {
            let err_msg = format!("Failed to read local file size: {}", e);
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            return Err(err_msg);
        }
    };

    let remote_part = format!("{}.ait_part", remote_path);
    let escaped_remote_part = remote_part.replace('\'', "'\\''");
    let escaped_remote = remote_path.replace('\'', "'\\''");

    // 1. Open local file
    let mut local_file = match std::fs::File::open(&local_path) {
        Ok(f) => f,
        Err(e) => {
            let err_msg = format!("Failed to open local file for upload: {}", e);
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            return Err(err_msg);
        }
    };

    // 2. Build remote upload command using Python streaming writer with POSIX sh fallback
    // Single SSH process: checks part size, outputs "OFFSET <offset>\n", streams data, renames, and outputs "OK <size>\n"
    let upload_cmd = format!(
        r#"python3 -c "import base64; exec(base64.b64decode('{}').decode('utf-8'))" "{}" "{}" "{}" 2>/dev/null || (part="{}" && target="{}" && case "$part" in "~"|"~/"*) part="$HOME${{part#\~}}" ;; esac && case "$target" in "~"|"~/"*) target="$HOME${{target#\~}}" ;; esac && mkdir -p "$(dirname "$part")" 2>/dev/null && if [ "{}" = "1" ] && [ -f "$part" ]; then off=$(wc -c < "$part" 2>/dev/null || echo 0); else off=0; fi && echo "OFFSET $off" && if [ "$off" -gt 0 ]; then cat >> "$part"; else cat > "$part"; fi && mv -f "$part" "$target" && echo "OK $(wc -c < "$target" 2>/dev/null || echo 0)")"#,
        PYTHON_SINGLE_UPLOAD_B64,
        escaped_remote_part,
        escaped_remote,
        if resume { "1" } else { "0" },
        escaped_remote_part,
        escaped_remote,
        if resume { "1" } else { "0" }
    );

    let (mut child, temp_askpass) = spawn_sftp_ssh_cmd(&session, &upload_cmd, true)?;
    if let Some(mut err_reader) = child.stderr.take() {
        std::thread::spawn(move || {
            use std::io::Read;
            let mut dev_null = [0u8; 4096];
            while let Ok(n) = err_reader.read(&mut dev_null) {
                if n == 0 { break; }
            }
        });
    }
    let mut stdin = child.stdin.take().ok_or("Failed to open child stdin for upload")?;
    let mut stdout = child.stdout.take().ok_or("Failed to open child stdout for upload")?;

    // Read first line: "OFFSET <offset>\n"
    let mut offset_line = Vec::new();
    let mut b = [0u8; 1];
    while stdout.read_exact(&mut b).is_ok() {
        if b[0] == b'\n' {
            break;
        }
        offset_line.push(b[0]);
        if offset_line.len() > 256 {
            break;
        }
    }
    let offset_str = String::from_utf8_lossy(&offset_line);
    let mut offset = 0u64;
    if offset_str.starts_with("OFFSET ") {
        offset = offset_str["OFFSET ".len()..].trim().parse::<u64>().unwrap_or(0);
    }
    if offset >= total_bytes && total_bytes > 0 {
        offset = 0;
    }

    if offset > 0 {
        local_file
            .seek(SeekFrom::Start(offset))
            .map_err(|e| format!("Failed to seek to offset {}: {}", offset, e))?;
    }

    let mut transferred_bytes = offset;
    let mut buf = [0u8; 64 * 1024];
    let mut last_emit = Instant::now();
    let mut last_bytes = transferred_bytes;

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            remove_remote_partial_file(&session, &remote_part);
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Ok(());
        }

        if pause_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 { (transferred_bytes as f64 / total_bytes as f64) * 100.0 } else { 0.0 },
                    status: "paused".into(),
                    error: None,
                },
            );
            return Ok(());
        }

        match local_file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if let Err(e) = stdin.write_all(&buf[..n]) {
                    let _ = child.kill();
                    if let Some(ref p) = temp_askpass {
                        let _ = std::fs::remove_dir_all(p);
                    }
                    state.unregister_task(&task_id);
                    let err_msg = format!("Error writing to remote upload pipe: {}", e);
                    let _ = app.emit(
                        "file-transfer-progress",
                        TransferProgressEvent {
                            task_id,
                            session_id,
                            remote_path,
                            local_path,
                            direction: "upload".into(),
                            protocol: "sftp".into(),
                            transferred_bytes,
                            total_bytes,
                            speed_bps: 0,
                            percentage: if total_bytes > 0 { (transferred_bytes as f64 / total_bytes as f64) * 100.0 } else { 0.0 },
                            status: "error".into(),
                            error: Some(err_msg.clone()),
                        },
                    );
                    return Err(err_msg);
                }
                transferred_bytes += n as u64;

                let now = Instant::now();
                if now.duration_since(last_emit) >= Duration::from_millis(250) {
                    let elapsed = now.duration_since(last_emit).as_secs_f64();
                    let speed = if elapsed > 0.0 {
                        ((transferred_bytes - last_bytes) as f64 / elapsed) as u64
                    } else {
                        0
                    };
                    last_emit = now;
                    last_bytes = transferred_bytes;

                    let percentage = if total_bytes > 0 {
                        ((transferred_bytes as f64 / total_bytes as f64) * 100.0).min(99.0)
                    } else {
                        0.0
                    };

                    let _ = app.emit(
                        "file-transfer-progress",
                        TransferProgressEvent {
                            task_id: task_id.clone(),
                            session_id: session_id.clone(),
                            remote_path: remote_path.clone(),
                            local_path: local_path.clone(),
                            direction: "upload".into(),
                            protocol: "sftp".into(),
                            transferred_bytes,
                            total_bytes,
                            speed_bps: speed,
                            percentage,
                            status: "transferring".into(),
                            error: None,
                        },
                    );
                }
            }
            Err(e) => {
                let _ = child.kill();
                if let Some(ref p) = temp_askpass {
                    let _ = std::fs::remove_dir_all(p);
                }
                state.unregister_task(&task_id);
                let err_msg = format!("Local read error: {}", e);
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id,
                        session_id,
                        remote_path,
                        local_path,
                        direction: "upload".into(),
                        protocol: "sftp".into(),
                        transferred_bytes,
                        total_bytes,
                        speed_bps: 0,
                        percentage: if total_bytes > 0 { (transferred_bytes as f64 / total_bytes as f64) * 100.0 } else { 0.0 },
                        status: "error".into(),
                        error: Some(err_msg.clone()),
                    },
                );
                return Err(err_msg);
            }
        }
    }

    drop(stdin);

    // Read result line ("OK <final_size>\n" or "ERR ...")
    let mut res_line = Vec::new();
    while stdout.read_exact(&mut b).is_ok() {
        if b[0] == b'\n' {
            break;
        }
        res_line.push(b[0]);
        if res_line.len() > 512 {
            break;
        }
    }
    let child_status = child.wait();
    if let Some(ref p) = temp_askpass {
        let _ = std::fs::remove_dir_all(p);
    }

    let res_str = String::from_utf8_lossy(&res_line);
    if res_str.starts_with("ERR ")
        || (child_status.as_ref().is_ok_and(|s| !s.success()) && !res_str.starts_with("OK"))
    {
        let err_msg = format!("Remote upload failed: {}", if res_str.trim().is_empty() { "process exited unexpectedly".to_string() } else { res_str.trim().to_string() });
        state.unregister_task(&task_id);
        let _ = app.emit(
            "file-transfer-progress",
            TransferProgressEvent {
                task_id,
                session_id,
                remote_path,
                local_path,
                direction: "upload".into(),
                protocol: "sftp".into(),
                transferred_bytes,
                total_bytes,
                speed_bps: 0,
                percentage: if total_bytes > 0 { (transferred_bytes as f64 / total_bytes as f64) * 100.0 } else { 0.0 },
                status: "error".into(),
                error: Some(err_msg.clone()),
            },
        );
        return Err(err_msg);
    }

    invalidate_remote_dir_cache(&session_id);
    state.unregister_task(&task_id);

    let _ = app.emit(
        "file-transfer-progress",
        TransferProgressEvent {
            task_id,
            session_id,
            remote_path,
            local_path,
            direction: "upload".into(),
            protocol: "sftp".into(),
            transferred_bytes: total_bytes,
            total_bytes,
            speed_bps: 0,
            percentage: 100.0,
            status: "completed".into(),
            error: None,
        },
    );

    Ok(())
}

// ---------------------------------------------------------------------------
// Tauri Command Handlers
// ---------------------------------------------------------------------------

fn resolve_sftp_session_with_vault(app: &AppHandle, sess: &RemoteSessionConfig) -> RemoteSessionConfig {
    let mut resolved = sess.clone();
    if resolved.key_path.as_deref().map(str::trim).unwrap_or("").is_empty() {
        if let Some(mk_id) = resolved
            .managed_key_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
        {
            if let Some(vm) = app.try_state::<crate::vault::VaultManager>() {
                if let Ok((key_path, key_pass)) = vm.materialize_managed_key_path(&mk_id) {
                    resolved.key_path = Some(key_path.to_string_lossy().to_string());
                    if resolved.password.as_deref().map(str::trim).unwrap_or("").is_empty() {
                        if let Some(kp) = key_pass {
                            resolved.password = Some(kp);
                        }
                    }
                }
            }
        }
    }
    resolved
}

#[tauri::command]
pub async fn list_remote_directory(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    ftp_config: Option<FtpConfig>,
    path: String,
    protocol: Option<String>,
    force: Option<bool>,
) -> Result<RemoteDirectoryResult, String> {
    let is_forced = force.unwrap_or(false);
    let proto = protocol.unwrap_or_else(|| "sftp".into());
    if proto == "ftp" {
        let cfg = ftp_config.ok_or("FTP configuration required for FTP protocol")?;
        let port = cfg.port.unwrap_or(21);
        tokio::task::spawn_blocking(move || {
            let mut client = SimpleFtpClient::connect(&cfg.host, port, cfg.user.as_deref(), cfg.password.as_deref())?;
            client.list(&path)
        })
        .await
        .map_err(|e| format!("FTP task failure: {}", e))?
    } else {
        let sess = session.ok_or("SSH Session configuration required for SFTP protocol")?;
        let resolved_sess = resolve_sftp_session_with_vault(&app, &sess);
        tokio::task::spawn_blocking(move || list_sftp_directory(&resolved_sess, &path, is_forced))
            .await
            .map_err(|e| format!("SFTP task failure: {}", e))?
    }
}

#[tauri::command]
pub async fn read_remote_file(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    path: String,
    max_bytes: Option<u64>,
) -> Result<FileContentResult, String> {
    let sess = resolve_sftp_session_with_vault(&app, &session.ok_or("Session required")?);
    tokio::task::spawn_blocking(move || read_sftp_file(&sess, &path, max_bytes))
        .await
        .map_err(|e| format!("SFTP read task failed: {}", e))?
}

#[tauri::command]
pub async fn write_remote_file(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    path: String,
    content: String,
) -> Result<(), String> {
    let sess = resolve_sftp_session_with_vault(&app, &session.ok_or("Session required")?);
    tokio::task::spawn_blocking(move || write_sftp_file(&sess, &path, &content))
        .await
        .map_err(|e| format!("SFTP write task failed: {}", e))?
}

#[tauri::command]
pub async fn create_remote_directory(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    ftp_config: Option<FtpConfig>,
    path: String,
    protocol: Option<String>,
) -> Result<(), String> {
    let proto = protocol.unwrap_or_else(|| "sftp".into());
    if proto == "ftp" {
        let cfg = ftp_config.ok_or("FTP configuration required")?;
        let port = cfg.port.unwrap_or(21);
        tokio::task::spawn_blocking(move || {
            let mut client = SimpleFtpClient::connect(&cfg.host, port, cfg.user.as_deref(), cfg.password.as_deref())?;
            client.mkdir(&path)
        })
        .await
        .map_err(|e| format!("FTP mkdir task failed: {}", e))?
    } else {
        let sess = resolve_sftp_session_with_vault(&app, &session.ok_or("Session required")?);
        tokio::task::spawn_blocking(move || create_sftp_directory(&sess, &path))
            .await
            .map_err(|e| format!("SFTP mkdir task failed: {}", e))?
    }
}

#[tauri::command]
pub async fn create_remote_file(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    path: String,
) -> Result<(), String> {
    let sess = resolve_sftp_session_with_vault(&app, &session.ok_or("Session required")?);
    tokio::task::spawn_blocking(move || create_sftp_file(&sess, &path))
        .await
        .map_err(|e| format!("SFTP touch task failed: {}", e))?
}

#[tauri::command]
pub async fn delete_remote_item(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    ftp_config: Option<FtpConfig>,
    path: String,
    is_dir: bool,
    protocol: Option<String>,
) -> Result<(), String> {
    let proto = protocol.unwrap_or_else(|| "sftp".into());
    if proto == "ftp" {
        let cfg = ftp_config.ok_or("FTP configuration required")?;
        let port = cfg.port.unwrap_or(21);
        tokio::task::spawn_blocking(move || {
            let mut client = SimpleFtpClient::connect(&cfg.host, port, cfg.user.as_deref(), cfg.password.as_deref())?;
            client.delete(&path, is_dir)
        })
        .await
        .map_err(|e| format!("FTP delete task failed: {}", e))?
    } else {
        let sess = resolve_sftp_session_with_vault(&app, &session.ok_or("Session required")?);
        tokio::task::spawn_blocking(move || delete_sftp_item(&sess, &path, is_dir))
            .await
            .map_err(|e| format!("SFTP delete task failed: {}", e))?
    }
}

#[tauri::command]
pub async fn rename_remote_item(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    ftp_config: Option<FtpConfig>,
    old_path: String,
    new_path: String,
    protocol: Option<String>,
) -> Result<(), String> {
    let proto = protocol.unwrap_or_else(|| "sftp".into());
    if proto == "ftp" {
        let cfg = ftp_config.ok_or("FTP configuration required")?;
        let port = cfg.port.unwrap_or(21);
        tokio::task::spawn_blocking(move || {
            let mut client = SimpleFtpClient::connect(&cfg.host, port, cfg.user.as_deref(), cfg.password.as_deref())?;
            client.rename(&old_path, &new_path)
        })
        .await
        .map_err(|e| format!("FTP rename task failed: {}", e))?
    } else {
        let sess = resolve_sftp_session_with_vault(&app, &session.ok_or("Session required")?);
        tokio::task::spawn_blocking(move || rename_sftp_item(&sess, &old_path, &new_path))
            .await
            .map_err(|e| format!("SFTP rename task failed: {}", e))?
    }
}

/// Attempts a binary SFTP v3 recursive folder upload over a single dedicated SFTP channel.
/// Supports `ForceCommand internal-sftp` / Python-less hosts, 8-deep pipelined file streaming,
/// resume (skipping already-completed equal-size files and resuming `.ait_part`), clean pause,
/// and safe rollback of files/directories created by this run when cancelled.
#[allow(clippy::too_many_arguments)]
fn try_upload_folder_via_sftp_v3(
    app: &AppHandle,
    state: &FileManagerState,
    task_id: &str,
    session: &RemoteSessionConfig,
    local_path: &str,
    remote_path: &str,
    resume: bool,
) -> Option<Result<(), String>> {
    if sftp_client::is_subsystem_marked_unavailable(&session.id) {
        return None;
    }

    let mut ch = match LiveSftpChannel::connect(session) {
        Ok(c) => c,
        Err(e) if e.should_fallback_to_shell() => {
            sftp_client::mark_subsystem_unavailable(&session.id);
            return None;
        }
        Err(e) if e.is_transport() => return None,
        Err(e) => {
            let err_msg = e.to_string();
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id: session.id.clone(),
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            return Some(Err(err_msg));
        }
    };

    let (cancel_flag, pause_flag) = state.register_task(task_id);
    let session_id = session.id.clone();
    let root = Path::new(local_path);

    let mut dirs_to_create: Vec<String> = Vec::new();
    let mut files_to_upload: Vec<(PathBuf, String, u64)> = Vec::new();
    let mut total_bytes: u64 = 0;

    let mut stack = vec![root.to_path_buf()];
    while let Some(current) = stack.pop() {
        if cancel_flag.load(Ordering::SeqCst) {
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }

        let entries = match std::fs::read_dir(&current) {
            Ok(e) => e,
            Err(e) => {
                let msg = format!("Failed to read local folder: {}", e);
                state.unregister_task(task_id);
                return Some(Err(msg));
            }
        };

        for entry in entries.flatten() {
            let path = entry.path();
            let rel = match path.strip_prefix(root) {
                Ok(r) => r.to_string_lossy().replace('\\', "/"),
                Err(_) => continue,
            };
            if let Ok(ft) = entry.file_type() {
                if ft.is_dir() {
                    dirs_to_create.push(rel);
                    stack.push(path);
                } else if ft.is_file() || ft.is_symlink() {
                    let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    total_bytes = total_bytes.saturating_add(sz);
                    files_to_upload.push((path, rel, sz));
                }
            }
        }
    }

    let resolved_root = sftp_client::resolve_sftp_path(&ch.wire.home_dir, remote_path);
    let root_existed = ch.wire.stat(&resolved_root, true).is_ok();
    let mut created_files: Vec<String> = Vec::new();
    let mut created_dirs: Vec<String> = Vec::new();

    if !root_existed {
        if let Err(e) = ch.wire.mkdir_p(&resolved_root) {
            let msg = format!("Failed to create remote root folder: {}", e);
            state.unregister_task(task_id);
            return Some(Err(msg));
        }
    }

    dirs_to_create.sort_by_key(|d| d.matches('/').count());
    for rel_dir in &dirs_to_create {
        let full_dir = sftp_client::join_sftp_path(&resolved_root, rel_dir);
        if ch.wire.stat(&full_dir, true).is_err() {
            let _ = ch.wire.mkdir_p(&full_dir);
            created_dirs.push(full_dir);
        }
    }

    let rollback_remote = |sess: &RemoteSessionConfig,
                           active_part: Option<&str>,
                           files: &[String],
                           dirs: &[String],
                           root_path: &str,
                           existed_before: bool| {
        if let Some(p) = active_part {
            remove_remote_partial_file(sess, p);
        }
        let _ = sftp_client::with_pooled_channel(sess, |wire| {
            for f in files.iter().rev() {
                let _ = wire.remove_file(f);
            }
            for d in dirs.iter().rev() {
                let _ = wire.rmdir(d);
            }
            if !existed_before {
                let _ = wire.rmdir(root_path);
            }
            Ok(())
        });
        invalidate_remote_dir_cache(&sess.id);
    };

    let mut transferred_bytes = 0u64;
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;

    for (local_file_path, rel_file, file_size) in files_to_upload {
        if cancel_flag.load(Ordering::SeqCst) {
            ch.kill_now();
            rollback_remote(session, None, &created_files, &created_dirs, &resolved_root, root_existed);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }

        if pause_flag.load(Ordering::SeqCst) {
            ch.kill_now();
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 {
                        (transferred_bytes as f64 / total_bytes as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }

        let remote_file = sftp_client::join_sftp_path(&resolved_root, &rel_file);
        let remote_part = format!("{}.ait_part", remote_file);

        if resume {
            if let Ok(st) = ch.wire.stat(&remote_file, true) {
                if !st.is_dir() && st.size == Some(file_size) {
                    transferred_bytes = transferred_bytes.saturating_add(file_size);
                    continue;
                }
            }
        }

        let mut local_file = match std::fs::File::open(&local_file_path) {
            Ok(f) => f,
            Err(_) => {
                transferred_bytes = transferred_bytes.saturating_add(file_size);
                continue;
            }
        };

        let mut file_offset = 0u64;
        if resume {
            if let Ok(st) = ch.wire.stat(&remote_part, false) {
                let existing = st.size.unwrap_or(0);
                if existing > 0 && existing < file_size {
                    if local_file.seek(SeekFrom::Start(existing)).is_ok() {
                        file_offset = existing;
                        transferred_bytes = transferred_bytes.saturating_add(existing);
                    }
                }
            }
        }

        let pflags = if file_offset > 0 {
            sftp_client::SSH_FXF_WRITE | sftp_client::SSH_FXF_CREAT
        } else {
            sftp_client::SSH_FXF_WRITE | sftp_client::SSH_FXF_CREAT | sftp_client::SSH_FXF_TRUNC
        };
        let handle = match ch.wire.open_file(&remote_part, pflags) {
            Ok(h) => h,
            Err(e) => {
                let msg = format!("SFTP folder upload failed opening '{}': {}", remote_part, e);
                state.unregister_task(task_id);
                return Some(Err(msg));
            }
        };

        let stream_res = ch.wire.stream_write_pipelined(
            &handle,
            file_offset,
            &mut local_file,
            Some(&cancel_flag),
            Some(&pause_flag),
            |acked| {
                transferred_bytes = transferred_bytes.saturating_add(acked);
                let now = Instant::now();
                if now.duration_since(last_emit) >= Duration::from_millis(250) {
                    let elapsed = now.duration_since(last_emit).as_secs_f64();
                    let speed = if elapsed > 0.0 {
                        ((transferred_bytes.saturating_sub(last_bytes)) as f64 / elapsed) as u64
                    } else {
                        0
                    };
                    last_emit = now;
                    last_bytes = transferred_bytes;
                    let percentage = if total_bytes > 0 {
                        ((transferred_bytes as f64 / total_bytes as f64) * 100.0).min(99.0)
                    } else {
                        0.0
                    };
                    let _ = app.emit(
                        "file-transfer-progress",
                        TransferProgressEvent {
                            task_id: task_id.to_string(),
                            session_id: session_id.clone(),
                            remote_path: remote_path.to_string(),
                            local_path: local_path.to_string(),
                            direction: "upload".into(),
                            protocol: "sftp".into(),
                            transferred_bytes,
                            total_bytes,
                            speed_bps: speed,
                            percentage,
                            status: "transferring".into(),
                            error: None,
                        },
                    );
                }
            },
        );

        match stream_res {
            Ok(sftp_client::SftpStreamOutcome::Completed) => {
                if let Err(e) = ch.wire.close_handle(&handle) {
                    let msg = format!("Failed to flush remote folder file '{}': {}", remote_file, e);
                    state.unregister_task(task_id);
                    return Some(Err(msg));
                }
                if let Err(e) = ch.wire.rename_item(&remote_part, &remote_file) {
                    let msg = format!("Failed to finalize remote folder file '{}': {}", remote_file, e);
                    state.unregister_task(task_id);
                    return Some(Err(msg));
                }
                created_files.push(remote_file);
            }
            Ok(sftp_client::SftpStreamOutcome::Cancelled) => {
                ch.kill_now();
                rollback_remote(
                    session,
                    Some(&remote_part),
                    &created_files,
                    &created_dirs,
                    &resolved_root,
                    root_existed,
                );
                state.unregister_task(task_id);
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id: task_id.to_string(),
                        session_id,
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        direction: "upload".into(),
                        protocol: "sftp".into(),
                        transferred_bytes: 0,
                        total_bytes,
                        speed_bps: 0,
                        percentage: 0.0,
                        status: "cancelled".into(),
                        error: None,
                    },
                );
                return Some(Ok(()));
            }
            Ok(sftp_client::SftpStreamOutcome::Paused) => {
                ch.kill_now();
                state.unregister_task(task_id);
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id: task_id.to_string(),
                        session_id,
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        direction: "upload".into(),
                        protocol: "sftp".into(),
                        transferred_bytes,
                        total_bytes,
                        speed_bps: 0,
                        percentage: if total_bytes > 0 {
                            (transferred_bytes as f64 / total_bytes as f64) * 100.0
                        } else {
                            0.0
                        },
                        status: "paused".into(),
                        error: None,
                    },
                );
                return Some(Ok(()));
            }
            Err(sftp_client::SftpStreamError::LocalIo(e)) => {
                let _ = ch.wire.close_handle(&handle);
                let msg = format!("Local read error during folder upload: {}", e);
                state.unregister_task(task_id);
                return Some(Err(msg));
            }
            Err(sftp_client::SftpStreamError::Sftp(e)) => {
                let _ = ch.wire.close_handle(&handle);
                let msg = format!("SFTP write error during folder upload: {}", e);
                state.unregister_task(task_id);
                return Some(Err(msg));
            }
        }
    }

    invalidate_remote_dir_cache(&session_id);
    state.unregister_task(task_id);
    let _ = app.emit(
        "file-transfer-progress",
        TransferProgressEvent {
            task_id: task_id.to_string(),
            session_id,
            remote_path: remote_path.to_string(),
            local_path: local_path.to_string(),
            direction: "upload".into(),
            protocol: "sftp".into(),
            transferred_bytes: total_bytes,
            total_bytes,
            speed_bps: 0,
            percentage: 100.0,
            status: "completed".into(),
            error: None,
        },
    );
    Some(Ok(()))
}

/// Attempts a binary SFTP v3 recursive folder download over a single dedicated SFTP channel.
/// Supports `ForceCommand internal-sftp` / Python-less hosts, symlink-cycle protection,
/// 8-deep pipelined streaming, resumable skipping, clean pause, and safe rollback on cancel.
#[allow(clippy::too_many_arguments)]
fn try_download_folder_via_sftp_v3(
    app: &AppHandle,
    state: &FileManagerState,
    task_id: &str,
    session: &RemoteSessionConfig,
    remote_path: &str,
    local_path: &str,
    resume: bool,
) -> Option<Result<(), String>> {
    if sftp_client::is_subsystem_marked_unavailable(&session.id) {
        return None;
    }

    let mut ch = match LiveSftpChannel::connect(session) {
        Ok(c) => c,
        Err(e) if e.should_fallback_to_shell() => {
            sftp_client::mark_subsystem_unavailable(&session.id);
            return None;
        }
        Err(e) if e.is_transport() => return None,
        Err(e) => {
            let err_msg = e.to_string();
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id: session.id.clone(),
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            return Some(Err(err_msg));
        }
    };

    let (cancel_flag, pause_flag) = state.register_task(task_id);
    let session_id = session.id.clone();

    let resolved_root = sftp_client::resolve_sftp_path(&ch.wire.home_dir, remote_path);
    let canonical_root = ch.wire.realpath(&resolved_root).unwrap_or(resolved_root);

    let mut visited_dirs: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut rel_dirs: Vec<String> = Vec::new();
    let mut remote_files: Vec<(String, String, u64)> = Vec::new();
    let mut total_bytes = 0u64;
    let mut dir_stack: Vec<(String, String, usize)> = vec![(canonical_root.clone(), String::new(), 0)];
    visited_dirs.insert(canonical_root);

    while let Some((cur_remote, rel_prefix, depth)) = dir_stack.pop() {
        if cancel_flag.load(Ordering::SeqCst) {
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }
        if depth > 32 {
            continue;
        }
        let listing = match ch.wire.list_dir(&cur_remote) {
            Ok(l) => l,
            Err(e) => {
                if rel_prefix.is_empty() {
                    let msg = format!("Failed to list remote folder '{}': {}", remote_path, e);
                    state.unregister_task(task_id);
                    return Some(Err(msg));
                }
                continue;
            }
        };
        for item in listing.items {
            let rel = if rel_prefix.is_empty() {
                item.name.clone()
            } else {
                format!("{}/{}", rel_prefix, item.name)
            };
            if item.is_dir {
                if item.is_symlink {
                    continue;
                }
                let canon = ch.wire.realpath(&item.path).unwrap_or_else(|_| item.path.clone());
                if visited_dirs.insert(canon) {
                    rel_dirs.push(rel.clone());
                    dir_stack.push((item.path, rel, depth + 1));
                }
            } else {
                total_bytes = total_bytes.saturating_add(item.size);
                remote_files.push((item.path, rel, item.size));
            }
        }
    }

    let local_root = Path::new(local_path);
    let root_existed = local_root.exists();
    if let Err(e) = std::fs::create_dir_all(local_root) {
        let msg = format!("Failed to create local download folder: {}", e);
        state.unregister_task(task_id);
        return Some(Err(msg));
    }

    let mut created_files: Vec<PathBuf> = Vec::new();
    let mut created_dirs: Vec<PathBuf> = Vec::new();
    rel_dirs.sort_by_key(|d| d.matches('/').count());
    for rel_dir in &rel_dirs {
        let full_local = local_root.join(rel_dir);
        if !full_local.exists() {
            let _ = std::fs::create_dir_all(&full_local);
            created_dirs.push(full_local);
        }
    }

    let rollback_local = |active_part: Option<&Path>,
                          files: &[PathBuf],
                          dirs: &[PathBuf],
                          root_dir: &Path,
                          existed_before: bool| {
        if let Some(p) = active_part {
            let _ = std::fs::remove_file(p);
        }
        for f in files.iter().rev() {
            let _ = std::fs::remove_file(f);
        }
        for d in dirs.iter().rev() {
            let _ = std::fs::remove_dir(d);
        }
        if !existed_before {
            let _ = std::fs::remove_dir(root_dir);
        }
    };

    let mut transferred_bytes = 0u64;
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;

    for (remote_file, rel_file, file_size) in remote_files {
        if cancel_flag.load(Ordering::SeqCst) {
            ch.kill_now();
            rollback_local(None, &created_files, &created_dirs, local_root, root_existed);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }
        if pause_flag.load(Ordering::SeqCst) {
            ch.kill_now();
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 {
                        (transferred_bytes as f64 / total_bytes as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            return Some(Ok(()));
        }

        let local_dest = local_root.join(&rel_file);
        if let Some(parent) = local_dest.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let part_path = PathBuf::from(format!("{}.ait_part", local_dest.to_string_lossy()));

        if resume && local_dest.is_file() {
            if let Ok(meta) = std::fs::metadata(&local_dest) {
                if meta.len() == file_size {
                    transferred_bytes = transferred_bytes.saturating_add(file_size);
                    continue;
                }
            }
        }

        let handle = match ch.wire.open_file(&remote_file, sftp_client::SSH_FXF_READ) {
            Ok(h) => h,
            Err(_) => {
                transferred_bytes = transferred_bytes.saturating_add(file_size);
                continue;
            }
        };

        let mut file_offset = 0u64;
        let mut local_file = match if resume && part_path.exists() {
            let existing = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
            if file_size == 0 || existing < file_size {
                file_offset = existing;
                transferred_bytes = transferred_bytes.saturating_add(existing);
                std::fs::OpenOptions::new().create(true).append(true).open(&part_path)
            } else {
                std::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&part_path)
            }
        } else {
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&part_path)
        } {
            Ok(f) => f,
            Err(e) => {
                let _ = ch.wire.close_handle(&handle);
                let msg = format!("Failed creating local file '{}': {}", local_dest.display(), e);
                state.unregister_task(task_id);
                return Some(Err(msg));
            }
        };

        let stream_res = ch.wire.stream_read_pipelined(
            &handle,
            file_offset,
            None,
            Some(file_size),
            Some(&cancel_flag),
            Some(&pause_flag),
            |chunk| {
                local_file.write_all(chunk)?;
                transferred_bytes = transferred_bytes.saturating_add(chunk.len() as u64);
                let now = Instant::now();
                if now.duration_since(last_emit) >= Duration::from_millis(250) {
                    let elapsed = now.duration_since(last_emit).as_secs_f64();
                    let speed = if elapsed > 0.0 {
                        ((transferred_bytes.saturating_sub(last_bytes)) as f64 / elapsed) as u64
                    } else {
                        0
                    };
                    last_emit = now;
                    last_bytes = transferred_bytes;
                    let percentage = if total_bytes > 0 {
                        ((transferred_bytes as f64 / total_bytes as f64) * 100.0).min(99.0)
                    } else {
                        0.0
                    };
                    let _ = app.emit(
                        "file-transfer-progress",
                        TransferProgressEvent {
                            task_id: task_id.to_string(),
                            session_id: session_id.clone(),
                            remote_path: remote_path.to_string(),
                            local_path: local_path.to_string(),
                            direction: "download".into(),
                            protocol: "sftp".into(),
                            transferred_bytes,
                            total_bytes,
                            speed_bps: speed,
                            percentage,
                            status: "transferring".into(),
                            error: None,
                        },
                    );
                }
                Ok(())
            },
        );

        match stream_res {
            Ok(sftp_client::SftpStreamOutcome::Completed) => {
                let _ = ch.wire.close_handle(&handle);
                drop(local_file);
                if let Err(e) = std::fs::rename(&part_path, &local_dest) {
                    let msg = format!("Failed finalizing local file '{}': {}", local_dest.display(), e);
                    state.unregister_task(task_id);
                    return Some(Err(msg));
                }
                created_files.push(local_dest);
            }
            Ok(sftp_client::SftpStreamOutcome::Cancelled) => {
                ch.kill_now();
                drop(local_file);
                rollback_local(
                    Some(&part_path),
                    &created_files,
                    &created_dirs,
                    local_root,
                    root_existed,
                );
                state.unregister_task(task_id);
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id: task_id.to_string(),
                        session_id,
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        direction: "download".into(),
                        protocol: "sftp".into(),
                        transferred_bytes: 0,
                        total_bytes,
                        speed_bps: 0,
                        percentage: 0.0,
                        status: "cancelled".into(),
                        error: None,
                    },
                );
                return Some(Ok(()));
            }
            Ok(sftp_client::SftpStreamOutcome::Paused) => {
                ch.kill_now();
                drop(local_file);
                state.unregister_task(task_id);
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id: task_id.to_string(),
                        session_id,
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        direction: "download".into(),
                        protocol: "sftp".into(),
                        transferred_bytes,
                        total_bytes,
                        speed_bps: 0,
                        percentage: if total_bytes > 0 {
                            (transferred_bytes as f64 / total_bytes as f64) * 100.0
                        } else {
                            0.0
                        },
                        status: "paused".into(),
                        error: None,
                    },
                );
                return Some(Ok(()));
            }
            Err(sftp_client::SftpStreamError::LocalIo(e)) => {
                let _ = ch.wire.close_handle(&handle);
                let msg = format!("Local write error during folder download: {}", e);
                state.unregister_task(task_id);
                return Some(Err(msg));
            }
            Err(sftp_client::SftpStreamError::Sftp(e)) => {
                let _ = ch.wire.close_handle(&handle);
                let msg = format!("SFTP read error during folder download: {}", e);
                state.unregister_task(task_id);
                return Some(Err(msg));
            }
        }
    }

    state.unregister_task(task_id);
    let _ = app.emit(
        "file-transfer-progress",
        TransferProgressEvent {
            task_id: task_id.to_string(),
            session_id,
            remote_path: remote_path.to_string(),
            local_path: local_path.to_string(),
            direction: "download".into(),
            protocol: "sftp".into(),
            transferred_bytes: total_bytes,
            total_bytes,
            speed_bps: 0,
            percentage: 100.0,
            status: "completed".into(),
            error: None,
        },
    );
    Some(Ok(()))
}

pub fn upload_sftp_folder(
    app: AppHandle,
    state: FileManagerState,
    task_id: String,
    session: RemoteSessionConfig,
    local_path: String,
    remote_path: String,
    resume: bool,
) -> Result<(), String> {
    if let Some(res) = try_upload_folder_via_sftp_v3(
        &app,
        &state,
        &task_id,
        &session,
        &local_path,
        &remote_path,
        resume,
    ) {
        return res;
    }

    let (cancel_flag, pause_flag) = state.register_task(&task_id);
    let session_id = session.id.clone();
    let root = Path::new(&local_path);

    let mut dirs_to_create: Vec<String> = Vec::new();
    let mut files_to_upload: Vec<(PathBuf, String, u64)> = Vec::new();
    let mut total_bytes: u64 = 0;

    let mut stack = vec![root.to_path_buf()];
    while let Some(current) = stack.pop() {
        if cancel_flag.load(Ordering::SeqCst) {
            state.unregister_task(&task_id);
            return Ok(());
        }

        let entries = match std::fs::read_dir(&current) {
            Ok(e) => e,
            Err(e) => {
                let err_msg = format!("Failed to read local folder: {}", e);
                state.unregister_task(&task_id);
                return Err(err_msg);
            }
        };

        for entry in entries.flatten() {
            let path = entry.path();
            let rel = match path.strip_prefix(root) {
                Ok(r) => r.to_string_lossy().replace('\\', "/"),
                Err(_) => continue,
            };
            if let Ok(ft) = entry.file_type() {
                if ft.is_dir() {
                    dirs_to_create.push(rel);
                    stack.push(path);
                } else if ft.is_file() || ft.is_symlink() {
                    let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    total_bytes += sz;
                    files_to_upload.push((path, rel, sz));
                }
            }
        }
    }

    let escaped_remote = remote_path.replace('\'', "'\\''");
    let upload_cmd = format!(
        r#"python3 -c "import base64; exec(base64.b64decode('{}').decode('utf-8'))" "{}" 2>/dev/null || (p="{}" && case "$p" in "~"|"~/"*) p="$HOME${{p#\~}}" ;; esac && mkdir -p "$p")"#,
        PYTHON_FOLDER_UPLOAD_B64, escaped_remote, escaped_remote
    );

    let (mut child, temp_askpass) = spawn_sftp_ssh_cmd(&session, &upload_cmd, true)?;
    if let Some(mut err_reader) = child.stderr.take() {
        std::thread::spawn(move || {
            use std::io::Read;
            let mut dev_null = [0u8; 4096];
            while let Ok(n) = err_reader.read(&mut dev_null) {
                if n == 0 { break; }
            }
        });
    }
    let mut stdin = match child.stdin.take() {
        Some(s) => s,
        None => {
            let _ = child.kill();
            if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
            state.unregister_task(&task_id);
            return Err("Failed to open child stdin for folder upload".into());
        }
    };

    // 1. Send all directory headers to remote
    for rel_dir in &dirs_to_create {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
            state.unregister_task(&task_id);
            return Ok(());
        }
        let _ = stdin.write_all(format!("D {}\n", rel_dir).as_bytes());
    }

    let mut transferred_bytes = 0u64;
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;
    let mut buf = [0u8; 65536];

    // 2. Stream all files over the single SSH connection
    for (local_file_path, rel_file, file_size) in files_to_upload {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Ok(());
        }

        if pause_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "upload".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 {
                        (transferred_bytes as f64 / total_bytes as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            return Ok(());
        }

        let header = format!("F {} {}\n", file_size, rel_file);
        if stdin.write_all(header.as_bytes()).is_err() {
            break;
        }

        let mut reader = match std::fs::File::open(&local_file_path) {
            Ok(f) => f,
            Err(_) => {
                // Skip file if unreadable (e.g. locked Windows system files)
                transferred_bytes += file_size;
                continue;
            }
        };

        let mut remaining = file_size;
        while remaining > 0 {
            if cancel_flag.load(Ordering::SeqCst) {
                let _ = child.kill();
                if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
                state.unregister_task(&task_id);
                return Ok(());
            }
            let to_read = (remaining as usize).min(buf.len());
            match reader.read(&mut buf[..to_read]) {
                Ok(0) => break,
                Ok(n) => {
                    if stdin.write_all(&buf[..n]).is_err() {
                        break;
                    }
                    remaining -= n as u64;
                    transferred_bytes += n as u64;

                    let now = Instant::now();
                    if now.duration_since(last_emit).as_millis() >= 250 {
                        let elapsed = now.duration_since(last_emit).as_secs_f64();
                        let speed = if elapsed > 0.0 {
                            ((transferred_bytes - last_bytes) as f64 / elapsed) as u64
                        } else {
                            0
                        };
                        last_emit = now;
                        last_bytes = transferred_bytes;

                        let percentage = if total_bytes > 0 {
                            ((transferred_bytes as f64 / total_bytes as f64) * 100.0).min(99.0)
                        } else {
                            0.0
                        };

                        let _ = app.emit(
                            "file-transfer-progress",
                            TransferProgressEvent {
                                task_id: task_id.clone(),
                                session_id: session_id.clone(),
                                remote_path: remote_path.clone(),
                                local_path: local_path.clone(),
                                direction: "upload".into(),
                                protocol: "sftp".into(),
                                transferred_bytes,
                                total_bytes,
                                speed_bps: speed,
                                percentage,
                                status: "transferring".into(),
                                error: None,
                            },
                        );
                    }
                }
                Err(_) => break,
            }
        }
    }

    let _ = stdin.write_all(b"DONE\n");
    let _ = stdin.flush();
    drop(stdin);
    let _ = child.wait();
    if let Some(ref p) = temp_askpass {
        let _ = std::fs::remove_dir_all(p);
    }

    invalidate_remote_dir_cache(&session_id);

    state.unregister_task(&task_id);
    let _ = app.emit(
        "file-transfer-progress",
        TransferProgressEvent {
            task_id,
            session_id,
            remote_path,
            local_path,
            direction: "upload".into(),
            protocol: "sftp".into(),
            transferred_bytes: total_bytes,
            total_bytes,
            speed_bps: 0,
            percentage: 100.0,
            status: "completed".into(),
            error: None,
        },
    );

    Ok(())
}

pub fn download_sftp_folder(
    app: AppHandle,
    state: FileManagerState,
    task_id: String,
    session: RemoteSessionConfig,
    remote_path: String,
    local_path: String,
    resume: bool,
) -> Result<(), String> {
    if let Some(res) = try_download_folder_via_sftp_v3(
        &app,
        &state,
        &task_id,
        &session,
        &remote_path,
        &local_path,
        resume,
    ) {
        return res;
    }

    let (cancel_flag, pause_flag) = state.register_task(&task_id);
    let session_id = session.id.clone();
    let local_dest = Path::new(&local_path);

    let _ = std::fs::create_dir_all(local_dest);

    let escaped_remote = remote_path.replace('\'', "'\\''");
    let stream_cmd = format!(
        r#"python3 -c "import base64; exec(base64.b64decode('{}').decode('utf-8'))" "{}" 2>/dev/null"#,
        PYTHON_FOLDER_DOWNLOAD_B64, escaped_remote
    );

    let (mut child, temp_askpass) = spawn_sftp_ssh_cmd(&session, &stream_cmd, false)?;
    if let Some(mut err_reader) = child.stderr.take() {
        std::thread::spawn(move || {
            use std::io::Read;
            let mut dev_null = [0u8; 4096];
            while let Ok(n) = err_reader.read(&mut dev_null) {
                if n == 0 { break; }
            }
        });
    }
    let mut stdout = match child.stdout.take() {
        Some(s) => BufReader::new(s),
        None => {
            let _ = child.kill();
            if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
            state.unregister_task(&task_id);
            return Err("Failed to open child stdout for folder download".into());
        }
    };

    let mut total_bytes = 0u64;
    let mut transferred_bytes = 0u64;
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;
    let mut buf = [0u8; 65536];

    let mut line_buf = String::new();
    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            return Ok(());
        }

        if pause_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
            state.unregister_task(&task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id,
                    session_id,
                    remote_path,
                    local_path,
                    direction: "download".into(),
                    protocol: "sftp".into(),
                    transferred_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 {
                        (transferred_bytes as f64 / total_bytes as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            return Ok(());
        }

        line_buf.clear();
        match stdout.read_line(&mut line_buf) {
            Ok(0) => break,
            Ok(_) => {
                let tr = line_buf.trim();
                if tr == "DONE" || tr.is_empty() {
                    if tr == "DONE" {
                        break;
                    }
                    continue;
                }

                if tr.starts_with("TOTAL ") {
                    total_bytes = tr["TOTAL ".len()..].parse::<u64>().unwrap_or(0);
                    continue;
                }

                if tr.starts_with("D ") {
                    let rel_dir = tr[2..].trim().replace('\\', "/");
                    let full_dir = local_dest.join(&rel_dir);
                    let _ = std::fs::create_dir_all(&full_dir);
                    continue;
                }

                if tr.starts_with("F ") {
                    let parts: Vec<&str> = tr[2..].splitn(2, ' ').collect();
                    if parts.len() != 2 {
                        continue;
                    }
                    let file_size = parts[0].parse::<u64>().unwrap_or(0);
                    let rel_file = parts[1].trim().replace('\\', "/");
                    let local_file_dest = local_dest.join(&rel_file);
                    if let Some(parent) = local_file_dest.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }

                    let mut local_file = match std::fs::File::create(&local_file_dest) {
                        Ok(f) => f,
                        Err(_) => {
                            let mut remaining = file_size;
                            while remaining > 0 {
                                let to_read = (remaining as usize).min(buf.len());
                                if stdout.read_exact(&mut buf[..to_read]).is_err() {
                                    break;
                                }
                                remaining -= to_read as u64;
                            }
                            transferred_bytes += file_size;
                            continue;
                        }
                    };

                    let mut remaining = file_size;
                    while remaining > 0 {
                        if cancel_flag.load(Ordering::SeqCst) {
                            let _ = child.kill();
                            if let Some(ref p) = temp_askpass { let _ = std::fs::remove_dir_all(p); }
                            state.unregister_task(&task_id);
                            return Ok(());
                        }
                        let to_read = (remaining as usize).min(buf.len());
                        if let Err(_) = stdout.read_exact(&mut buf[..to_read]) {
                            break;
                        }
                        let _ = local_file.write_all(&buf[..to_read]);
                        remaining -= to_read as u64;
                        transferred_bytes += to_read as u64;

                        let now = Instant::now();
                        if now.duration_since(last_emit).as_millis() >= 250 {
                            let elapsed = now.duration_since(last_emit).as_secs_f64();
                            let speed = if elapsed > 0.0 {
                                ((transferred_bytes - last_bytes) as f64 / elapsed) as u64
                            } else {
                                0
                            };
                            last_emit = now;
                            last_bytes = transferred_bytes;

                            let percentage = if total_bytes > 0 {
                                ((transferred_bytes as f64 / total_bytes as f64) * 100.0).min(99.0)
                            } else {
                                0.0
                            };

                            let _ = app.emit(
                                "file-transfer-progress",
                                TransferProgressEvent {
                                    task_id: task_id.clone(),
                                    session_id: session_id.clone(),
                                    remote_path: remote_path.clone(),
                                    local_path: local_path.clone(),
                                    direction: "download".into(),
                                    protocol: "sftp".into(),
                                    transferred_bytes,
                                    total_bytes,
                                    speed_bps: speed,
                                    percentage,
                                    status: "transferring".into(),
                                    error: None,
                                },
                            );
                        }
                    }
                }
            }
            Err(_) => break,
        }
    }

    let _ = child.wait();
    if let Some(ref p) = temp_askpass {
        let _ = std::fs::remove_dir_all(p);
    }

    state.unregister_task(&task_id);
    let _ = app.emit(
        "file-transfer-progress",
        TransferProgressEvent {
            task_id,
            session_id,
            remote_path,
            local_path,
            direction: "download".into(),
            protocol: "sftp".into(),
            transferred_bytes: total_bytes,
            total_bytes,
            speed_bps: 0,
            percentage: 100.0,
            status: "completed".into(),
            error: None,
        },
    );

    Ok(())
}

#[tauri::command]
pub async fn start_file_download(
    app: AppHandle,
    state: State<'_, FileManagerState>,
    task_id: String,
    session: Option<RemoteSessionConfig>,
    _ftp_config: Option<FtpConfig>,
    remote_path: String,
    local_path: String,
    resume: Option<bool>,
    _protocol: Option<String>,
    is_dir: Option<bool>,
) -> Result<(), String> {
    let sess = resolve_sftp_session_with_vault(&app, &session.ok_or("Session configuration required")?);
    let should_resume = resume.unwrap_or(true);
    let state_inner = state.inner().clone();
    let is_directory = is_dir.unwrap_or(false);

    tokio::task::spawn_blocking(move || {
        if is_directory {
            download_sftp_folder(
                app,
                state_inner,
                task_id,
                sess,
                remote_path,
                local_path,
                should_resume,
            )
        } else {
            download_sftp_file(
                app,
                state_inner,
                task_id,
                sess,
                remote_path,
                local_path,
                should_resume,
            )
        }
    })
    .await
    .map_err(|e| format!("Download task failure: {}", e))?
}

#[tauri::command]
pub async fn start_file_upload(
    app: AppHandle,
    state: State<'_, FileManagerState>,
    task_id: String,
    session: Option<RemoteSessionConfig>,
    _ftp_config: Option<FtpConfig>,
    local_path: String,
    remote_path: String,
    resume: Option<bool>,
    _protocol: Option<String>,
    is_dir: Option<bool>,
) -> Result<(), String> {
    let sess = resolve_sftp_session_with_vault(&app, &session.ok_or("Session configuration required")?);
    let should_resume = resume.unwrap_or(true);
    let state_inner = state.inner().clone();
    let is_directory = is_dir.unwrap_or_else(|| Path::new(&local_path).is_dir());

    tokio::task::spawn_blocking(move || {
        if is_directory {
            upload_sftp_folder(
                app,
                state_inner,
                task_id,
                sess,
                local_path,
                remote_path,
                should_resume,
            )
        } else {
            upload_sftp_file(
                app,
                state_inner,
                task_id,
                sess,
                local_path,
                remote_path,
                should_resume,
            )
        }
    })
    .await
    .map_err(|e| format!("Upload task failure: {}", e))?
}

#[tauri::command]
pub fn pause_file_transfer(state: State<'_, FileManagerState>, task_id: String) -> Result<bool, String> {
    Ok(state.pause_task(&task_id))
}

#[tauri::command]
pub fn cancel_file_transfer(state: State<'_, FileManagerState>, task_id: String) -> Result<bool, String> {
    Ok(state.cancel_task(&task_id))
}

/// Cleans up incomplete `.ait_part` temporary data left by a paused, failed, or cancelled transfer.
/// Never deletes completed destination files or pre-existing directories.
#[tauri::command]
pub async fn cleanup_partial_transfer(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    remote_path: String,
    local_path: String,
    direction: String,
    is_dir: Option<bool>,
) -> Result<(), String> {
    if is_dir.unwrap_or(false) {
        return Ok(());
    }
    let resolved_sess = session.map(|s| resolve_sftp_session_with_vault(&app, &s));
    tokio::task::spawn_blocking(move || {
        if direction == "download" {
            let _ = cleanup_local_partial_file(&local_path);
        } else if direction == "upload" {
            if let Some(sess) = resolved_sess.filter(|s| s.session_type == "ssh") {
                let remote_part = format!("{}.ait_part", remote_path);
                remove_remote_partial_file(&sess, &remote_part);
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Cleanup partial transfer task error: {}", e))?
}

#[tauri::command]
pub fn pick_local_file_to_upload() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let ps_cmd = r#"
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.OpenFileDialog
$f.Title = "Select File to Upload"
$f.Filter = "All Files (*.*)|*.*"
$f.Multiselect = $false
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $f.FileName
}
"#;
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", ps_cmd])
            .output()
            .map_err(|e| format!("Failed to open file dialog: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() && std::path::Path::new(&res).is_file() {
            return Ok(Some(res));
        }
        return Ok(None);
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub fn pick_local_folder_to_upload() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let ps_cmd = r#"
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.FolderBrowserDialog
$f.Description = "Select Folder to Upload"
$f.ShowNewFolderButton = $false
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $f.SelectedPath
}
"#;
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", ps_cmd])
            .output()
            .map_err(|e| format!("Failed to open folder dialog: {}", e))?;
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

#[tauri::command]
pub fn pick_local_save_path(
    default_name: Option<String>,
    is_dir: Option<bool>,
    title: Option<String>,
    filter: Option<String>,
) -> Result<Option<String>, String> {
    let is_directory = is_dir.unwrap_or(false);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let safe_title = title
            .unwrap_or_else(|| {
                if is_directory {
                    "Select Destination Folder".to_string()
                } else {
                    "Save File As".to_string()
                }
            })
            .replace('"', "'");

        let ps_cmd = if is_directory {
            format!(
                r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.FolderBrowserDialog
$f.Description = "{}"
$f.ShowNewFolderButton = $true
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {{
    Write-Output $f.SelectedPath
}}
"#,
                safe_title
            )
        } else {
            let default_file = default_name
                .unwrap_or_else(|| "downloaded_file".into())
                .replace('"', "'");
            let safe_filter = filter
                .unwrap_or_else(|| "All Files (*.*)|*.*".into())
                .replace('"', "'");
            format!(
                r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.SaveFileDialog
$f.Title = "{}"
$f.FileName = "{}"
$f.Filter = "{}"
$f.OverwritePrompt = $true
$f.RestoreDirectory = $true
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {{
    Write-Output $f.FileName
}}
"#,
                safe_title, default_file, safe_filter
            )
        };

        let mut cmd = std::process::Command::new("powershell");
        cmd.args(["-NoProfile", "-STA", "-Command", &ps_cmd]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to open save file dialog: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() {
            return Ok(Some(res.replace('\\', "/")));
        }
        return Ok(None);
    }

    #[cfg(target_os = "macos")]
    {
        let dialog_title = title.unwrap_or_else(|| {
            if is_directory {
                "Select Destination Folder".to_string()
            } else {
                "Save File As".to_string()
            }
        });
        let script = if is_directory {
            format!(
                r#"POSIX path of (choose folder with prompt "{}")"#,
                dialog_title.replace('"', "'")
            )
        } else {
            let default_file = default_name.unwrap_or_else(|| "downloaded_file".into());
            format!(
                r#"POSIX path of (choose file name with prompt "{}" default name "{}")"#,
                dialog_title.replace('"', "'"),
                default_file.replace('"', "'")
            )
        };
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| format!("Failed to open macOS save dialog: {}", e))?;
        if !output.status.success() {
            return Ok(None);
        }
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !stdout.is_empty() {
            return Ok(Some(stdout));
        }
        return Ok(None);
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dialog_title = title.unwrap_or_else(|| {
            if is_directory {
                "Select Destination Folder".to_string()
            } else {
                "Save File As".to_string()
            }
        });
        let mut args = vec!["--file-selection", "--title", &dialog_title];
        if is_directory {
            args.push("--directory");
        } else {
            args.push("--save");
            args.push("--confirm-overwrite");
            if let Some(ref def_name) = default_name {
                args.push("--filename");
                args.push(def_name);
            }
        }
        let output = std::process::Command::new("zenity").args(&args).output();
        if let Ok(out) = output {
            if out.status.success() {
                let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !stdout.is_empty() {
                    return Ok(Some(stdout));
                }
            }
        }
        Ok(None)
    }
}

#[tauri::command]
pub fn save_local_text_file(path: String, content: String) -> Result<String, String> {
    let p = Path::new(&path);
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
        }
    }
    std::fs::write(p, content.as_bytes())
        .map_err(|e| format!("Failed to write file {}: {}", path, e))?;
    Ok(path.replace('\\', "/"))
}

#[tauri::command]
pub async fn save_base64_image_with_dialog(
    default_name: String,
    data_url: String,
    title: Option<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        use base64::Engine;
        let dialog_title = title.unwrap_or_else(|| "Save Screenshot".to_string());
        let chosen = pick_local_save_path(
            Some(default_name),
            Some(false),
            Some(dialog_title),
            Some("PNG Image (*.png)|*.png|All Files (*.*)|*.*".to_string()),
        )?;
        let Some(mut target_path) = chosen else {
            return Ok(None);
        };
        if !target_path.to_lowercase().ends_with(".png")
            && !target_path.to_lowercase().ends_with(".jpg")
            && !target_path.to_lowercase().ends_with(".jpeg")
            && !target_path.to_lowercase().ends_with(".webp")
        {
            target_path.push_str(".png");
        }
        let b64_part = match data_url.split_once(',') {
            Some((_, tail)) => tail,
            None => data_url.as_str(),
        };
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64_part.trim())
            .map_err(|e| format!("Invalid image base64 data: {}", e))?;
        let p = Path::new(&target_path);
        if let Some(parent) = p.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
            }
        }
        std::fs::write(p, &bytes)
            .map_err(|e| format!("Failed to save screenshot {}: {}", target_path, e))?;
        Ok(Some(target_path.replace('\\', "/")))
    })
    .await
    .map_err(|e| format!("Save screenshot task failed: {}", e))?
}

#[tauri::command]
pub fn read_local_text_file(path: String) -> Result<String, String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(format!("File does not exist: {}", path));
    }
    std::fs::read_to_string(p)
        .map_err(|e| format!("Failed to read file {}: {}", path, e))
}

#[tauri::command]
pub async fn list_local_directory(path: Option<String>) -> Result<RemoteDirectoryResult, String> {
    tokio::task::spawn_blocking(move || {
        let home_dir = if let Ok(profile) = std::env::var("USERPROFILE") {
            PathBuf::from(profile)
        } else if let Ok(home) = std::env::var("HOME") {
            PathBuf::from(home)
        } else {
            std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
        };

        let target_dir = if let Some(p) = path.as_deref().filter(|s| !s.trim().is_empty()) {
            if p == "~" {
                home_dir
            } else {
                PathBuf::from(p)
            }
        } else {
            home_dir
        };

        let current_path = target_dir
            .canonicalize()
            .unwrap_or(target_dir.clone())
            .to_string_lossy()
            .replace('\\', "/");

        let mut items = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&target_dir) {
            for entry in entries.flatten() {
                if let Ok(meta) = entry.metadata() {
                    let is_dir = meta.is_dir();
                    let is_symlink = meta.file_type().is_symlink();
                    let name = entry.file_name().to_string_lossy().to_string();
                    let file_path = entry.path().to_string_lossy().replace('\\', "/");
                    let size = if is_dir { 0 } else { meta.len() };
                    let modified = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::SystemTime::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0);

                    let permissions = if is_dir {
                        if meta.permissions().readonly() { "dr-xr-xr-x" } else { "drwxr-xr-x" }
                    } else {
                        if meta.permissions().readonly() { "-r--r--r--" } else { "-rw-r--r--" }
                    }.to_string();

                    items.push(RemoteFileInfo {
                        name,
                        path: file_path,
                        is_dir,
                        is_symlink,
                        size,
                        modified,
                        modified_str: None,
                        permissions,
                        owner: "local".to_string(),
                        group: "local".to_string(),
                        target: None,
                    });
                }
            }
        }

        items.sort_by(|a, b| {
            if a.is_dir && !b.is_dir {
                std::cmp::Ordering::Less
            } else if !a.is_dir && b.is_dir {
                std::cmp::Ordering::Greater
            } else {
                a.name.to_lowercase().cmp(&b.name.to_lowercase())
            }
        });

        Ok(RemoteDirectoryResult {
            current_path,
            items,
        })
    })
    .await
    .map_err(|e| format!("Local directory error: {}", e))?
}

#[tauri::command]
pub async fn delete_local_item(path: String, is_dir: bool) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if is_dir {
            std::fs::remove_dir_all(&p).map_err(|e| format!("Failed to delete local folder: {}", e))
        } else {
            std::fs::remove_file(&p).map_err(|e| format!("Failed to delete local file: {}", e))
        }
    })
    .await
    .map_err(|e| format!("Delete local item error: {}", e))?
}

#[tauri::command]
pub async fn rename_local_item(old_path: String, new_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        std::fs::rename(PathBuf::from(&old_path), PathBuf::from(&new_path))
            .map_err(|e| format!("Failed to rename local item: {}", e))
    })
    .await
    .map_err(|e| format!("Rename local item error: {}", e))?
}

#[tauri::command]
pub async fn prepare_remote_file_for_drag(
    session: Option<RemoteSessionConfig>,
    remote_path: String,
) -> Result<String, String> {
    let sess = session.ok_or("Session required")?;
    tokio::task::spawn_blocking(move || {
        let filename = Path::new(&remote_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "downloaded_file".to_string());

        let temp_dir = std::env::temp_dir().join("AITerminal").join("drag_staging");
        std::fs::create_dir_all(&temp_dir)
            .map_err(|e| format!("Failed to create temp drag dir: {}", e))?;

        let dest = temp_dir.join(&filename);
        let bytes = read_sftp_file_bytes(&sess, &remote_path, Some(100 * 1024 * 1024))?;
        std::fs::write(&dest, &bytes)
            .map_err(|e| format!("Failed to write staged drag file: {}", e))?;

        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Prepare drag file error: {}", e))?
}

#[tauri::command]
pub async fn download_remote_file_to_temp(
    session: Option<RemoteSessionConfig>,
    remote_path: String,
) -> Result<String, String> {
    let sess = session.ok_or("Session required")?;
    tokio::task::spawn_blocking(move || {
        let filename = Path::new(&remote_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "temp_file".to_string());

        let temp_dir = std::env::temp_dir().join("AITerminal").join("remote_open");
        std::fs::create_dir_all(&temp_dir)
            .map_err(|e| format!("Failed to create local open cache dir: {}", e))?;

        let dest = temp_dir.join(&filename);
        let bytes = read_sftp_file_bytes(&sess, &remote_path, Some(100 * 1024 * 1024))?;
        std::fs::write(&dest, &bytes)
            .map_err(|e| format!("Failed to write local temp file: {}", e))?;

        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Download to temp error: {}", e))?
}

#[tauri::command]
pub fn get_desktop_dir() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    let base = std::env::var("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    #[cfg(not(target_os = "windows"))]
    let base = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let desktop = base.join("Desktop");
    if desktop.exists() {
        Ok(desktop.to_string_lossy().to_string())
    } else {
        Ok(base.to_string_lossy().to_string())
    }
}

#[tauri::command]
pub fn open_path_in_os(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer");
        if p.is_file() {
            cmd.arg(format!("/select,{}", path.replace('/', "\\")));
        } else {
            cmd.arg(path.replace('/', "\\"));
        }
        cmd.spawn()
            .map_err(|e| format!("Failed to open file in OS: {}", e))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if p.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(&path);
        cmd.spawn()
            .map_err(|e| format!("Failed to open file in OS: {}", e))?;
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        let target = if p.is_file() {
            p.parent().unwrap_or(p).to_string_lossy().to_string()
        } else {
            path
        };
        std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Failed to open file in OS: {}", e))?;
        Ok(())
    }
}

#[tauri::command]
pub fn read_local_file_bytes(path: String) -> Result<Vec<u8>, String> {
    std::fs::read(&path).map_err(|e| format!("Failed to read local file: {}", e))
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiffReadResult {
    pub exists: bool,
    pub content: String,
    pub resolved_path: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiffApplyResult {
    pub saved_path: String,
    pub backup_path: Option<String>,
}

#[tauri::command]
pub async fn read_file_for_diff(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    path: String,
) -> Result<DiffReadResult, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    if let Some(raw_sess) = session.filter(|s| s.session_type == "ssh") {
        let sess = resolve_sftp_session_with_vault(&app, &raw_sess);
        let p = trimmed.clone();
        return tokio::task::spawn_blocking(move || match read_sftp_file(&sess, &p, Some(2 * 1024 * 1024)) {
            Ok(res) => Ok(DiffReadResult {
                exists: true,
                content: res.content,
                resolved_path: p,
            }),
            Err(_) => Ok(DiffReadResult {
                exists: false,
                content: String::new(),
                resolved_path: p,
            }),
        })
        .await
        .map_err(|e| format!("Remote diff read task error: {}", e))?;
    }

    tokio::task::spawn_blocking(move || {
        let pb = PathBuf::from(&trimmed);
        if pb.is_file() {
            let bytes = std::fs::read(&pb)
                .map_err(|e| format!("Failed to read local file '{}': {}", trimmed, e))?;
            Ok(DiffReadResult {
                exists: true,
                content: String::from_utf8_lossy(&bytes).to_string(),
                resolved_path: pb.to_string_lossy().replace('\\', "/"),
            })
        } else {
            Ok(DiffReadResult {
                exists: false,
                content: String::new(),
                resolved_path: pb.to_string_lossy().replace('\\', "/"),
            })
        }
    })
    .await
    .map_err(|e| format!("Local diff read task error: {}", e))?
}

#[tauri::command]
pub async fn apply_file_with_backup(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    path: String,
    content: String,
    create_backup: Option<bool>,
) -> Result<DiffApplyResult, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("Target file path cannot be empty".to_string());
    }
    let do_backup = create_backup.unwrap_or(true);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    if let Some(raw_sess) = session.filter(|s| s.session_type == "ssh") {
        let sess = resolve_sftp_session_with_vault(&app, &raw_sess);
        let p = trimmed.clone();
        return tokio::task::spawn_blocking(move || {
            let mut backup_created = None;
            if do_backup {
                let bak = format!("{}.bak_{}", p, ts);
                let q_orig = crate::sh_single_quote(&p);
                let q_bak = crate::sh_single_quote(&bak);
                let check_and_cp = format!(
                    "if [ -f {} ]; then cp -p {} {} && echo BACKED_UP; fi",
                    q_orig, q_orig, q_bak
                );
                if let Ok(out) = run_sftp_ssh_cmd(&sess, &check_and_cp, 12) {
                    if out.contains("BACKED_UP") {
                        backup_created = Some(bak);
                    }
                }
            }
            write_sftp_file(&sess, &p, &content)?;
            Ok(DiffApplyResult {
                saved_path: p,
                backup_path: backup_created,
            })
        })
        .await
        .map_err(|e| format!("Remote diff apply task error: {}", e))?;
    }

    tokio::task::spawn_blocking(move || {
        let pb = PathBuf::from(&trimmed);
        let mut backup_created = None;
        if do_backup && pb.is_file() {
            let bak_str = format!("{}.bak_{}", trimmed, ts);
            let bak_pb = PathBuf::from(&bak_str);
            std::fs::copy(&pb, &bak_pb)
                .map_err(|e| format!("Failed creating backup '{}': {}", bak_str, e))?;
            backup_created = Some(bak_pb.to_string_lossy().replace('\\', "/"));
        }
        if let Some(parent) = pb.parent() {
            if !parent.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        std::fs::write(&pb, content.as_bytes())
            .map_err(|e| format!("Failed writing local file '{}': {}", trimmed, e))?;
        Ok(DiffApplyResult {
            saved_path: pb.to_string_lossy().replace('\\', "/"),
            backup_path: backup_created,
        })
    })
    .await
    .map_err(|e| format!("Local diff apply task error: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_ls_output_rejects_switch_banner_and_shell_echo() {
        let garbage = r#"
******************************************************************************
* Copyright (c) 2004-2020 New H3C Technologies Co., Ltd. All rights reserved.*
* Without the owner's prior written consent,                                 *
* no decompiling or reverse-engineering shall be allowed.                    *
******************************************************************************
python3 -c "import base64" && (LC_ALL=C ls -la --full-time 2>/dev/null || LC_ALL=C ls -la)
% Unrecognized command found at '^' position.
"#;
        let items = parse_ls_output(garbage, "/");
        assert!(items.is_empty(), "Expected no fake files from switch banner, got: {:?}", items);
    }

    #[test]
    fn parse_switch_dir_output_parses_h3c_comware_listing() {
        let h3c_dir = r#"
Directory of flash:
   0 -rw-      220684 Jan 01 2013 00:00:00   defaultfile.zip
   1 drw-           - Jan 01 2013 00:00:14   diagfile
   2 -rw-         735 Jan 01 2013 04:38:11   hostkey
   3 -rw-       10285 Jun 09 2024 00:02:37   iccrunning.cfg
   4 -rw-      174491 Jun 09 2024 00:02:37   iccrunning.mdb
   5 -rw-        1525 Sep 20 2014 16:39:20   ifindex.dat
   6 drw-           - Jan 02 2013 00:00:14   logfile
   7 drw-           - Jan 01 2013 00:00:43   pki
   8 -rw-     5799936 Jan 01 2013 00:00:00   s5130s_ei-cmw710-boot-r6126p20.bin
   9 -rw-    43059200 Jan 01 2013 00:00:00   s5130s_ei-cmw710-system-r6126p20.bin
  10 drw-           - Jan 01 2013 00:00:14   seclog
  11 -rw-         591 Jan 01 2013 04:38:11   serverkey
  12 -rw-        5675 Sep 20 2014 16:39:21   startup.cfg
  13 -rw-      113413 Sep 20 2014 16:39:22   startup.mdb
  14 drw-           - Jan 01 2013 00:00:45   versionInfo
251904 KB total (190304 KB free)
"#;
        let (base_dir, items) = parse_switch_dir_output(h3c_dir, "flash:/");
        assert_eq!(base_dir, "flash:/");
        assert_eq!(items.len(), 15);
        // Folders come first (5 dirs: diagfile, logfile, pki, seclog, versionInfo)
        assert!(items[0].is_dir);
        assert_eq!(items[0].name, "diagfile");
        assert_eq!(items[0].path, "flash:/diagfile");

        let startup = items.iter().find(|f| f.name == "startup.cfg").expect("startup.cfg missing");
        assert!(!startup.is_dir);
        assert_eq!(startup.size, 5675);
        assert_eq!(startup.path, "flash:/startup.cfg");
        assert_eq!(startup.modified_str.as_deref(), Some("Sep 20 2014 16:39:21"));
    }

    #[test]
    fn parse_switch_dir_output_parses_huawei_and_cisco() {
        let mixed = r#"
Directory of flash:/
    0  -rw-      1,234,567  Jan 01 2024 00:00:00   vrpcfg.zip
    1  drw-              -  2024-06-09 12:34:56    logfile
    2  -rwx           5675  Jun 09 2024 00:02:37 +00:00 config.text
"#;
        let (base_dir, items) = parse_switch_dir_output(mixed, "flash:/");
        assert_eq!(base_dir, "flash:/");
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].name, "logfile");
        assert!(items[0].is_dir);
        let cfg = items.iter().find(|f| f.name == "config.text").expect("config.text missing");
        assert_eq!(cfg.size, 5675);
        let vrp = items.iter().find(|f| f.name == "vrpcfg.zip").expect("vrpcfg.zip missing");
        assert_eq!(vrp.size, 1_234_567);
    }

    #[test]
    fn posix_single_quote_blocks_remote_shell_injection() {
        let hostile = "/tmp/foo'bar $(echo PWNED) `whoami` \"$HOME\"; rm -rf /";
        let quoted = posix_single_quote(hostile);
        assert!(quoted.starts_with('\'') && quoted.ends_with('\''));
        assert!(quoted.contains("'\\''"));

        let sh_bin = ["/bin/sh", r"C:\Program Files\Git\bin\sh.exe"]
            .into_iter()
            .find(|p| std::path::Path::new(p).exists());
        if let Some(sh_bin) = sh_bin {
            let cmd = format!("printf '%s' {}", quoted);
            let out = std::process::Command::new(sh_bin)
                .arg("-c")
                .arg(&cmd)
                .output()
                .expect("verify posix_single_quote in sh");
            assert!(out.status.success());
            assert_eq!(String::from_utf8_lossy(&out.stdout), hostile);
        }
    }

    #[test]
    fn cleanup_local_partial_file_only_removes_ait_part_and_never_destination() {
        let dir = std::env::temp_dir().join(format!(
            "aiterminal_partial_test_{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let final_file = dir.join("rocky.iso");
        let part_file = dir.join("rocky.iso.ait_part");

        std::fs::write(&final_file, b"completed-data").expect("write final");
        std::fs::write(&part_file, b"partial-data").expect("write part");

        let removed = cleanup_local_partial_file(&final_file.to_string_lossy());
        assert!(removed);
        assert!(!part_file.exists(), "partial .ait_part file must be deleted");
        assert!(final_file.exists(), "completed destination file must NEVER be deleted");

        assert!(!cleanup_local_partial_file(&final_file.to_string_lossy()));
        let _ = std::fs::remove_dir_all(&dir);
    }
}



