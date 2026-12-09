//! Pure-Rust legacy BSD/OpenSSH SCP wire protocol (`scp -f` / `scp -t` / `scp -r`)
//! fallback transport for SSH hosts where the SFTP v3 subsystem is unavailable
//! (e.g. OpenWrt / Dropbear, BusyBox embedded Linux, minimal containers without Python,
//! `scponly` / restricted shells, and SCP-enabled network switches).
//!
//! Runs over `file_manager::spawn_sftp_ssh_cmd`, automatically inheriting password
//! askpass, 2FA TOTP, Vault managed keys, ProxyJump (`-J`), built-in SOCKS5/HTTP
//! proxy bridges, and legacy SSH algorithms.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};

use super::{
    invalidate_remote_dir_cache, posix_single_quote, spawn_sftp_ssh_cmd, FileManagerState,
    TransferProgressEvent,
};
use crate::remote::RemoteSessionConfig;

const SCP_UNAVAILABLE_TTL: Duration = Duration::from_secs(300);

static SCP_UNAVAILABLE_SESSIONS: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

fn scp_unavailable_map() -> &'static Mutex<HashMap<String, Instant>> {
    SCP_UNAVAILABLE_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn is_scp_marked_unavailable(session_id: &str) -> bool {
    let mut guard = scp_unavailable_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(&ts) = guard.get(session_id) {
        if ts.elapsed() < SCP_UNAVAILABLE_TTL {
            return true;
        }
        guard.remove(session_id);
    }
    false
}

pub fn mark_scp_unavailable(session_id: &str) {
    let mut guard = scp_unavailable_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.insert(session_id.to_string(), Instant::now());
}

#[allow(dead_code)]
pub fn clear_scp_unavailable(session_id: &str) {
    let mut guard = scp_unavailable_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.remove(session_id);
}

#[derive(Debug, PartialEq, Eq)]
pub enum ScpWireError {
    /// Remote `scp` binary is unavailable or rejected before SCP protocol started;
    /// callers should fall back to shell/Python streaming.
    Unavailable(String),
    /// Remote SCP server returned an explicit protocol error (`0x01` or `0x02`).
    Remote(String),
    /// Local filesystem or transport I/O failure.
    Io(String),
    Cancelled,
    Paused,
}

impl std::fmt::Display for ScpWireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ScpWireError::Unavailable(m) => write!(f, "SCP unavailable: {}", m),
            ScpWireError::Remote(m) => write!(f, "SCP error: {}", m),
            ScpWireError::Io(m) => write!(f, "SCP I/O error: {}", m),
            ScpWireError::Cancelled => write!(f, "SCP transfer cancelled"),
            ScpWireError::Paused => write!(f, "SCP transfer paused"),
        }
    }
}

/// Normalizes a remote path for `scp -f` / `scp -t` and builds an injection-safe remote
/// invocation. Converts `~/foo` into relative `foo` so restricted shells (`scponly`,
/// Dropbear, OpenWrt) resolve it cleanly from the remote user's `$HOME` without needing `$HOME` expansion.
pub fn build_scp_remote_command(
    mode_flag: &str,
    recursive: bool,
    remote_path: &str,
) -> Result<String, String> {
    let trimmed = remote_path.trim();
    if trimmed.is_empty() {
        return Err("Remote SCP path cannot be empty".to_string());
    }
    if trimmed.contains('\0') || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("Remote SCP path contains invalid control characters".to_string());
    }
    let normalized = if trimmed == "~" {
        "."
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        let cleaned = rest.trim_start_matches('/');
        if cleaned.is_empty() { "." } else { cleaned }
    } else {
        trimmed
    };
    let quoted = posix_single_quote(normalized);
    let rec = if recursive { " -r" } else { "" };
    if normalized.starts_with('-') {
        Ok(format!("scp{} {} -- {}", rec, mode_flag, quoted))
    } else {
        Ok(format!("scp{} {} {}", rec, mode_flag, quoted))
    }
}

/// Sanitizes a single path entry name (filename or directory name) for SCP wire headers.
/// Rejects path traversal (`..`, `/`, `\`, NUL, newlines) on incoming directives.
pub fn validate_scp_entry_name(name: &str) -> Result<&str, ScpWireError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains('\r')
        || trimmed.contains('\n')
    {
        return Err(ScpWireError::Remote(format!(
            "Rejected unsafe SCP entry name: {:?}",
            name
        )));
    }
    Ok(trimmed)
}

fn sanitize_outgoing_entry_name(name: &str, fallback: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|&c| c != '/' && c != '\\' && c != '\0' && c != '\r' && c != '\n')
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn split_remote_parent_and_name(remote_path: &str) -> (String, String) {
    let trimmed = remote_path.trim().trim_end_matches('/');
    if let Some((parent, name)) = trimmed.rsplit_once('/') {
        let p = if parent.is_empty() {
            "/".to_string()
        } else {
            parent.to_string()
        };
        (p, name.to_string())
    } else {
        (".".to_string(), trimmed.to_string())
    }
}

fn read_line_lf<R: Read>(reader: &mut R, max_len: usize) -> Result<Option<String>, ScpWireError> {
    let mut out = Vec::with_capacity(64);
    let mut b = [0u8; 1];
    loop {
        match reader.read(&mut b) {
            Ok(0) => {
                if out.is_empty() {
                    return Ok(None);
                }
                break;
            }
            Ok(_) => {
                if b[0] == b'\n' {
                    break;
                }
                out.push(b[0]);
                if out.len() >= max_len {
                    break;
                }
            }
            Err(e) => return Err(ScpWireError::Io(e.to_string())),
        }
    }
    Ok(Some(String::from_utf8_lossy(&out).trim_end_matches('\r').to_string()))
}

fn read_scp_ack<R: Read>(reader: &mut R, is_initial_handshake: bool) -> Result<(), ScpWireError> {
    let mut b = [0u8; 1];
    match reader.read_exact(&mut b) {
        Ok(()) => match b[0] {
            0 => Ok(()),
            1 | 2 => {
                let msg = read_line_lf(reader, 1024)?.unwrap_or_default();
                let lower = msg.to_ascii_lowercase();
                if is_initial_handshake
                    && (lower.contains("not found")
                        || lower.contains("command not found")
                        || lower.contains("not recognized"))
                {
                    Err(ScpWireError::Unavailable(msg))
                } else {
                    Err(ScpWireError::Remote(if msg.is_empty() {
                        format!("Remote SCP returned error code {}", b[0])
                    } else {
                        msg
                    }))
                }
            }
            other => {
                let rest = read_line_lf(reader, 512)?.unwrap_or_default();
                let combined = format!("{}{}", other as char, rest);
                if is_initial_handshake {
                    Err(ScpWireError::Unavailable(format!(
                        "Non-SCP response from remote: {}",
                        combined.trim()
                    )))
                } else {
                    Err(ScpWireError::Remote(format!(
                        "Unexpected SCP status byte 0x{:02x}: {}",
                        other,
                        combined.trim()
                    )))
                }
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof && is_initial_handshake => {
            Err(ScpWireError::Unavailable(
                "Remote closed stream before SCP handshake".to_string(),
            ))
        }
        Err(e) => Err(ScpWireError::Io(format!("Failed reading SCP ACK: {}", e))),
    }
}

fn write_scp_ack<W: Write>(writer: &mut W) -> Result<(), ScpWireError> {
    writer
        .write_all(&[0u8])
        .and_then(|_| writer.flush())
        .map_err(|e| ScpWireError::Io(format!("Failed writing SCP ACK: {}", e)))
}

#[derive(Debug, PartialEq, Eq)]
enum ScpDirective {
    File { size: u64, name: String },
    Dir { name: String },
    EndDir,
    Time,
}

fn parse_scp_directive_line(line: &str) -> Result<ScpDirective, ScpWireError> {
    if line == "E" {
        return Ok(ScpDirective::EndDir);
    }
    if line.starts_with('T') {
        return Ok(ScpDirective::Time);
    }
    if let Some(rest) = line.strip_prefix('C') {
        let mut parts = rest.splitn(3, ' ');
        let mode = parts.next().unwrap_or("");
        let size_str = parts.next().unwrap_or("");
        let name = parts.next().unwrap_or("");
        if mode.len() >= 3
            && mode.bytes().all(|b| matches!(b, b'0'..=b'7'))
            && !size_str.is_empty()
        {
            if let Ok(size) = size_str.parse::<u64>() {
                let valid_name = validate_scp_entry_name(name)?;
                return Ok(ScpDirective::File {
                    size,
                    name: valid_name.to_string(),
                });
            }
        }
    }
    if let Some(rest) = line.strip_prefix('D') {
        let mut parts = rest.splitn(3, ' ');
        let mode = parts.next().unwrap_or("");
        let size_str = parts.next().unwrap_or("");
        let name = parts.next().unwrap_or("");
        if mode.len() >= 3
            && mode.bytes().all(|b| matches!(b, b'0'..=b'7'))
            && size_str == "0"
        {
            let valid_name = validate_scp_entry_name(name)?;
            return Ok(ScpDirective::Dir {
                name: valid_name.to_string(),
            });
        }
    }
    Err(ScpWireError::Unavailable(format!(
        "Unrecognized SCP directive: {}",
        line.trim()
    )))
}

fn read_scp_directive<R: Read>(
    reader: &mut R,
    allow_eof: bool,
    is_initial: bool,
) -> Result<Option<ScpDirective>, ScpWireError> {
    let mut b = [0u8; 1];
    match reader.read(&mut b) {
        Ok(0) => {
            if allow_eof {
                return Ok(None);
            }
            return Err(if is_initial {
                ScpWireError::Unavailable("Remote closed stream before SCP header".to_string())
            } else {
                ScpWireError::Io("Unexpected EOF waiting for SCP directive".to_string())
            });
        }
        Ok(_) => {}
        Err(e) => return Err(ScpWireError::Io(e.to_string())),
    }

    match b[0] {
        1 | 2 => {
            let msg = read_line_lf(reader, 1024)?.unwrap_or_default();
            let lower = msg.to_ascii_lowercase();
            if is_initial
                && (lower.contains("not found")
                    || lower.contains("command not found")
                    || lower.contains("not recognized"))
            {
                Err(ScpWireError::Unavailable(msg))
            } else {
                Err(ScpWireError::Remote(if msg.is_empty() {
                    format!("Remote SCP returned error code {}", b[0])
                } else {
                    msg
                }))
            }
        }
        b'C' | b'D' | b'E' | b'T' => {
            let rest = read_line_lf(reader, 2048)?.unwrap_or_default();
            let full = format!("{}{}", b[0] as char, rest);
            parse_scp_directive_line(&full).map(Some)
        }
        other => {
            let rest = read_line_lf(reader, 512)?.unwrap_or_default();
            let combined = format!("{}{}", other as char, rest);
            if is_initial {
                Err(ScpWireError::Unavailable(format!(
                    "Non-SCP header from remote: {}",
                    combined.trim()
                )))
            } else {
                Err(ScpWireError::Remote(format!(
                    "Unexpected SCP byte 0x{:02x}: {}",
                    other,
                    combined.trim()
                )))
            }
        }
    }
}

/// Core wire-level SCP sink (download single file): receives a single file stream into `dest`.
pub fn scp_receive_single_file<R, W, D, F>(
    remote_out: &mut R,
    remote_in: &mut W,
    dest: &mut D,
    cancel_flag: &AtomicBool,
    pause_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<u64, ScpWireError>
where
    R: Read,
    W: Write,
    D: Write,
    F: FnMut(u64, u64),
{
    write_scp_ack(remote_in)?;

    let file_size = loop {
        match read_scp_directive(remote_out, false, true)? {
            Some(ScpDirective::Time) => {
                write_scp_ack(remote_in)?;
            }
            Some(ScpDirective::File { size, .. }) => break size,
            Some(ScpDirective::Dir { name }) => {
                return Err(ScpWireError::Remote(format!(
                    "Remote target '{}' is a directory, not a regular file",
                    name
                )));
            }
            Some(ScpDirective::EndDir) | None => {
                return Err(ScpWireError::Unavailable(
                    "Unexpected end of SCP stream before file header".to_string(),
                ));
            }
        }
    };

    write_scp_ack(remote_in)?;

    let mut remaining = file_size;
    let mut transferred = 0u64;
    let mut buf = [0u8; 64 * 1024];

    while remaining > 0 {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(ScpWireError::Cancelled);
        }
        if pause_flag.load(Ordering::SeqCst) {
            return Err(ScpWireError::Paused);
        }
        let to_read = (remaining as usize).min(buf.len());
        match remote_out.read(&mut buf[..to_read]) {
            Ok(0) => {
                return Err(ScpWireError::Io(format!(
                    "Unexpected EOF during SCP download ({}/{} bytes)",
                    transferred, file_size
                )));
            }
            Ok(n) => {
                dest.write_all(&buf[..n])
                    .map_err(|e| ScpWireError::Io(format!("Local write failed: {}", e)))?;
                remaining -= n as u64;
                transferred += n as u64;
                on_progress(transferred, file_size);
            }
            Err(e) => return Err(ScpWireError::Io(format!("SCP read error: {}", e))),
        }
    }

    dest.flush()
        .map_err(|e| ScpWireError::Io(format!("Local flush failed: {}", e)))?;
    read_scp_ack(remote_out, false)?;
    write_scp_ack(remote_in)?;
    Ok(transferred)
}

/// Core wire-level SCP source (upload single file): sends `total_bytes` from `src` to remote.
pub fn scp_send_single_file<R, W, S, F>(
    remote_out: &mut R,
    remote_in: &mut W,
    src: &mut S,
    file_name: &str,
    total_bytes: u64,
    cancel_flag: &AtomicBool,
    pause_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<u64, ScpWireError>
where
    R: Read,
    W: Write,
    S: Read,
    F: FnMut(u64, u64),
{
    read_scp_ack(remote_out, true)?;

    let safe_name = sanitize_outgoing_entry_name(file_name, "file");
    let header = format!("C0644 {} {}\n", total_bytes, safe_name);
    remote_in
        .write_all(header.as_bytes())
        .and_then(|_| remote_in.flush())
        .map_err(|e| ScpWireError::Io(format!("Failed sending SCP header: {}", e)))?;

    read_scp_ack(remote_out, false)?;

    let mut remaining = total_bytes;
    let mut transferred = 0u64;
    let mut buf = [0u8; 64 * 1024];

    while remaining > 0 {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(ScpWireError::Cancelled);
        }
        if pause_flag.load(Ordering::SeqCst) {
            return Err(ScpWireError::Paused);
        }
        let to_read = (remaining as usize).min(buf.len());
        match src.read(&mut buf[..to_read]) {
            Ok(0) => {
                return Err(ScpWireError::Io(format!(
                    "Local file shrank during SCP upload ({}/{} bytes)",
                    transferred, total_bytes
                )));
            }
            Ok(n) => {
                remote_in
                    .write_all(&buf[..n])
                    .map_err(|e| ScpWireError::Io(format!("SCP write error: {}", e)))?;
                remaining -= n as u64;
                transferred += n as u64;
                on_progress(transferred, total_bytes);
            }
            Err(e) => return Err(ScpWireError::Io(format!("Local read failed: {}", e))),
        }
    }

    write_scp_ack(remote_in)?;
    read_scp_ack(remote_out, false)?;
    Ok(transferred)
}

/// Core wire-level recursive SCP sink (`scp -r -f`): receives a remote directory tree into `local_root`.
pub fn scp_receive_recursive_dir<R, W, F>(
    remote_out: &mut R,
    remote_in: &mut W,
    local_root: &Path,
    cancel_flag: &AtomicBool,
    pause_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<u64, ScpWireError>
where
    R: Read,
    W: Write,
    F: FnMut(u64),
{
    std::fs::create_dir_all(local_root)
        .map_err(|e| ScpWireError::Io(format!("Failed creating local folder: {}", e)))?;
    write_scp_ack(remote_in)?;

    let mut dir_stack: Vec<PathBuf> = vec![local_root.to_path_buf()];
    let mut saw_first_directive = false;
    let mut stripped_outer_dir = false;
    let mut total_transferred = 0u64;
    let mut buf = [0u8; 64 * 1024];

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(ScpWireError::Cancelled);
        }
        if pause_flag.load(Ordering::SeqCst) {
            return Err(ScpWireError::Paused);
        }

        let dir_opt = read_scp_directive(remote_out, saw_first_directive, !saw_first_directive)?;
        let Some(directive) = dir_opt else {
            break;
        };
        saw_first_directive = true;

        match directive {
            ScpDirective::Time => {
                write_scp_ack(remote_in)?;
            }
            ScpDirective::Dir { name } => {
                let target_dir = if !stripped_outer_dir && dir_stack.len() == 1 {
                    // Remote `scp -r -f /a/b/foo` opens with `D0755 0 foo`; map that outer
                    // directory directly onto `local_root` so we don't nest `local_root/foo/foo`.
                    stripped_outer_dir = true;
                    local_root.to_path_buf()
                } else {
                    let parent = dir_stack.last().cloned().unwrap_or_else(|| local_root.to_path_buf());
                    parent.join(&name)
                };
                std::fs::create_dir_all(&target_dir)
                    .map_err(|e| ScpWireError::Io(format!("Failed creating subdir '{}': {}", name, e)))?;
                dir_stack.push(target_dir);
                write_scp_ack(remote_in)?;
            }
            ScpDirective::EndDir => {
                if dir_stack.len() > 1 {
                    dir_stack.pop();
                }
                write_scp_ack(remote_in)?;
                if stripped_outer_dir && dir_stack.len() == 1 {
                    break;
                }
            }
            ScpDirective::File { size, name } => {
                let parent = dir_stack.last().cloned().unwrap_or_else(|| local_root.to_path_buf());
                let file_path = parent.join(&name);
                let mut f = std::fs::File::create(&file_path)
                    .map_err(|e| ScpWireError::Io(format!("Failed creating '{}': {}", name, e)))?;
                write_scp_ack(remote_in)?;

                let mut remaining = size;
                while remaining > 0 {
                    if cancel_flag.load(Ordering::SeqCst) {
                        return Err(ScpWireError::Cancelled);
                    }
                    if pause_flag.load(Ordering::SeqCst) {
                        return Err(ScpWireError::Paused);
                    }
                    let to_read = (remaining as usize).min(buf.len());
                    match remote_out.read(&mut buf[..to_read]) {
                        Ok(0) => {
                            return Err(ScpWireError::Io(format!(
                                "Unexpected EOF receiving '{}' over SCP",
                                name
                            )));
                        }
                        Ok(n) => {
                            f.write_all(&buf[..n])
                                .map_err(|e| ScpWireError::Io(format!("Local write failed: {}", e)))?;
                            remaining -= n as u64;
                            total_transferred += n as u64;
                            on_progress(total_transferred);
                        }
                        Err(e) => return Err(ScpWireError::Io(e.to_string())),
                    }
                }
                let _ = f.flush();
                read_scp_ack(remote_out, false)?;
                write_scp_ack(remote_in)?;
            }
        }
    }

    Ok(total_transferred)
}

/// Core wire-level recursive SCP source (`scp -r -t`): sends a local directory tree to remote.
#[allow(clippy::too_many_arguments)]
pub fn scp_send_recursive_dir<R, W, F>(
    remote_out: &mut R,
    remote_in: &mut W,
    local_root: &Path,
    remote_dir_name: &str,
    total_bytes: u64,
    cancel_flag: &AtomicBool,
    pause_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<u64, ScpWireError>
where
    R: Read,
    W: Write,
    F: FnMut(u64, u64),
{
    read_scp_ack(remote_out, true)?;
    let mut transferred = 0u64;
    let mut buf = [0u8; 64 * 1024];

    fn send_dir_inner<R: Read, W: Write, F: FnMut(u64, u64)>(
        remote_out: &mut R,
        remote_in: &mut W,
        dir_path: &Path,
        dir_name: &str,
        total_bytes: u64,
        transferred: &mut u64,
        buf: &mut [u8],
        cancel_flag: &AtomicBool,
        pause_flag: &AtomicBool,
        on_progress: &mut F,
    ) -> Result<(), ScpWireError> {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(ScpWireError::Cancelled);
        }
        if pause_flag.load(Ordering::SeqCst) {
            return Err(ScpWireError::Paused);
        }
        let safe_dir = sanitize_outgoing_entry_name(dir_name, "folder");
        let hdr = format!("D0755 0 {}\n", safe_dir);
        remote_in
            .write_all(hdr.as_bytes())
            .and_then(|_| remote_in.flush())
            .map_err(|e| ScpWireError::Io(format!("Failed sending SCP dir header: {}", e)))?;
        read_scp_ack(remote_out, false)?;

        let mut entries: Vec<std::fs::DirEntry> = std::fs::read_dir(dir_path)
            .map_err(|e| ScpWireError::Io(format!("Failed reading local dir: {}", e)))?
            .flatten()
            .collect();
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err(ScpWireError::Cancelled);
            }
            if pause_flag.load(Ordering::SeqCst) {
                return Err(ScpWireError::Paused);
            }
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                send_dir_inner(
                    remote_out,
                    remote_in,
                    &path,
                    &name,
                    total_bytes,
                    transferred,
                    buf,
                    cancel_flag,
                    pause_flag,
                    on_progress,
                )?;
            } else if ft.is_file() {
                let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                let safe_file = sanitize_outgoing_entry_name(&name, "file");
                let fhdr = format!("C0644 {} {}\n", sz, safe_file);
                remote_in
                    .write_all(fhdr.as_bytes())
                    .and_then(|_| remote_in.flush())
                    .map_err(|e| ScpWireError::Io(format!("Failed sending SCP file header: {}", e)))?;
                read_scp_ack(remote_out, false)?;

                let mut f = std::fs::File::open(&path)
                    .map_err(|e| ScpWireError::Io(format!("Failed opening '{}': {}", name, e)))?;
                let mut rem = sz;
                while rem > 0 {
                    if cancel_flag.load(Ordering::SeqCst) {
                        return Err(ScpWireError::Cancelled);
                    }
                    if pause_flag.load(Ordering::SeqCst) {
                        return Err(ScpWireError::Paused);
                    }
                    let to_read = (rem as usize).min(buf.len());
                    match f.read(&mut buf[..to_read]) {
                        Ok(0) => {
                            return Err(ScpWireError::Io(format!(
                                "Local file '{}' shrank during SCP upload",
                                name
                            )));
                        }
                        Ok(n) => {
                            remote_in
                                .write_all(&buf[..n])
                                .map_err(|e| ScpWireError::Io(format!("SCP write error: {}", e)))?;
                            rem -= n as u64;
                            *transferred += n as u64;
                            on_progress(*transferred, total_bytes);
                        }
                        Err(e) => return Err(ScpWireError::Io(e.to_string())),
                    }
                }
                write_scp_ack(remote_in)?;
                read_scp_ack(remote_out, false)?;
            }
        }

        remote_in
            .write_all(b"E\n")
            .and_then(|_| remote_in.flush())
            .map_err(|e| ScpWireError::Io(format!("Failed sending SCP dir end: {}", e)))?;
        read_scp_ack(remote_out, false)?;
        Ok(())
    }

    send_dir_inner(
        remote_out,
        remote_in,
        local_root,
        remote_dir_name,
        total_bytes,
        &mut transferred,
        &mut buf,
        cancel_flag,
        pause_flag,
        &mut on_progress,
    )?;

    Ok(transferred)
}

fn spawn_stderr_collector(stderr: Option<std::process::ChildStderr>) -> Arc<Mutex<String>> {
    let captured = Arc::new(Mutex::new(String::new()));
    if let Some(mut reader) = stderr {
        let cap = Arc::clone(&captured);
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut guard) = cap.lock() {
                    if guard.len() < 4096 {
                        guard.push_str(&String::from_utf8_lossy(&buf[..n]));
                    }
                }
            }
        });
    }
    captured
}

/// Attempts a single-file binary download via legacy SCP (`scp -f`) when SFTP v3 is unavailable.
/// Returns `None` ONLY when remote `scp` itself is unavailable so the caller can fall back
/// to the Python/POSIX shell streamer.
pub fn try_download_file_via_scp(
    app: &AppHandle,
    state: &FileManagerState,
    task_id: &str,
    session: &RemoteSessionConfig,
    remote_path: &str,
    local_path: &str,
) -> Option<Result<(), String>> {
    if is_scp_marked_unavailable(&session.id) {
        return None;
    }

    let scp_cmd = match build_scp_remote_command("-f", false, remote_path) {
        Ok(c) => c,
        Err(_) => return None,
    };

    let (mut child, temp_askpass) = match spawn_sftp_ssh_cmd(session, &scp_cmd, true) {
        Ok(pair) => pair,
        Err(_) => return None,
    };
    let stderr_cap = spawn_stderr_collector(child.stderr.take());
    let mut remote_in = match child.stdin.take() {
        Some(i) => i,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return None;
        }
    };
    let mut remote_out = match child.stdout.take() {
        Some(o) => o,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return None;
        }
    };

    let part_path = format!("{}.ait_part", local_path);
    let mut local_file = match std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&part_path)
    {
        Ok(f) => f,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            let msg = format!("Failed to create local download file: {}", e);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id: session.id.clone(),
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "scp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(msg.clone()),
                },
            );
            return Some(Err(msg));
        }
    };

    let (cancel_flag, pause_flag) = state.register_task(task_id);
    let session_id = session.id.clone();
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;
    let mut last_total = 0u64;

    let res = scp_receive_single_file(
        &mut remote_out,
        &mut remote_in,
        &mut local_file,
        &cancel_flag,
        &pause_flag,
        |transferred, total| {
            last_total = total;
            let now = Instant::now();
            if now.duration_since(last_emit) >= Duration::from_millis(250) {
                let elapsed = now.duration_since(last_emit).as_secs_f64();
                let speed = if elapsed > 0.0 {
                    ((transferred.saturating_sub(last_bytes)) as f64 / elapsed) as u64
                } else {
                    0
                };
                last_emit = now;
                last_bytes = transferred;
                let percentage = if total > 0 {
                    ((transferred as f64 / total as f64) * 100.0).min(99.0)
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
                        protocol: "scp".into(),
                        transferred_bytes: transferred,
                        total_bytes: total,
                        speed_bps: speed,
                        percentage,
                        status: "transferring".into(),
                        error: None,
                    },
                );
            }
        },
    );

    drop(remote_in);
    drop(remote_out);
    drop(local_file);

    let cleanup_child = |kill_first: bool, c: &mut std::process::Child| {
        if kill_first {
            let _ = c.kill();
        }
        let _ = c.wait();
        if let Some(ref p) = temp_askpass {
            let _ = std::fs::remove_dir_all(p);
        }
    };

    match res {
        Ok(transferred) => {
            cleanup_child(false, &mut child);
            if let Err(e) = std::fs::rename(&part_path, local_path) {
                let msg = format!("Failed to finalize SCP download: {}", e);
                state.unregister_task(task_id);
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id: task_id.to_string(),
                        session_id,
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        direction: "download".into(),
                        protocol: "scp".into(),
                        transferred_bytes: transferred,
                        total_bytes: transferred.max(last_total),
                        speed_bps: 0,
                        percentage: 0.0,
                        status: "error".into(),
                        error: Some(msg.clone()),
                    },
                );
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
                    protocol: "scp".into(),
                    transferred_bytes: transferred,
                    total_bytes: transferred.max(last_total),
                    speed_bps: 0,
                    percentage: 100.0,
                    status: "completed".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(ScpWireError::Unavailable(_)) => {
            cleanup_child(true, &mut child);
            let _ = std::fs::remove_file(&part_path);
            state.unregister_task(task_id);
            let stderr_text = stderr_cap
                .lock()
                .map(|g| g.to_ascii_lowercase())
                .unwrap_or_default();
            if stderr_text.contains("not found")
                || stderr_text.contains("command not found")
                || stderr_text.is_empty()
            {
                mark_scp_unavailable(&session.id);
            }
            None
        }
        Err(ScpWireError::Cancelled) => {
            cleanup_child(true, &mut child);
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
                    protocol: "scp".into(),
                    transferred_bytes: 0,
                    total_bytes: last_total,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(ScpWireError::Paused) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "scp".into(),
                    transferred_bytes: last_bytes,
                    total_bytes: last_total,
                    speed_bps: 0,
                    percentage: if last_total > 0 {
                        (last_bytes as f64 / last_total as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(other) => {
            cleanup_child(true, &mut child);
            let _ = std::fs::remove_file(&part_path);
            state.unregister_task(task_id);
            let stderr_text = stderr_cap
                .lock()
                .map(|g| g.trim().to_string())
                .unwrap_or_default();
            let err_msg = if stderr_text.is_empty() {
                other.to_string()
            } else {
                format!("{} ({})", other, stderr_text)
            };
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "scp".into(),
                    transferred_bytes: last_bytes,
                    total_bytes: last_total,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            Some(Err(err_msg))
        }
    }
}

/// Attempts a single-file binary upload via legacy SCP (`scp -t`) when SFTP v3 is unavailable.
/// Returns `None` ONLY when remote `scp` itself is unavailable so the caller can fall back
/// to the Python/POSIX shell streamer.
pub fn try_upload_file_via_scp(
    app: &AppHandle,
    state: &FileManagerState,
    task_id: &str,
    session: &RemoteSessionConfig,
    local_path: &str,
    remote_path: &str,
) -> Option<Result<(), String>> {
    if is_scp_marked_unavailable(&session.id) {
        return None;
    }

    let total_bytes = std::fs::metadata(local_path).ok()?.len();
    let mut local_file = std::fs::File::open(local_path).ok()?;

    let scp_cmd = match build_scp_remote_command("-t", false, remote_path) {
        Ok(c) => c,
        Err(_) => return None,
    };

    let (mut child, temp_askpass) = match spawn_sftp_ssh_cmd(session, &scp_cmd, true) {
        Ok(pair) => pair,
        Err(_) => return None,
    };
    let stderr_cap = spawn_stderr_collector(child.stderr.take());
    let mut remote_in = match child.stdin.take() {
        Some(i) => i,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return None;
        }
    };
    let mut remote_out = match child.stdout.take() {
        Some(o) => o,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return None;
        }
    };

    let (_, target_name) = split_remote_parent_and_name(remote_path);
    let fallback_name = Path::new(local_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let wire_name = if target_name.is_empty() {
        fallback_name
    } else {
        target_name.as_str()
    };

    let (cancel_flag, pause_flag) = state.register_task(task_id);
    let session_id = session.id.clone();
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;

    let res = scp_send_single_file(
        &mut remote_out,
        &mut remote_in,
        &mut local_file,
        wire_name,
        total_bytes,
        &cancel_flag,
        &pause_flag,
        |transferred, total| {
            let now = Instant::now();
            if now.duration_since(last_emit) >= Duration::from_millis(250) {
                let elapsed = now.duration_since(last_emit).as_secs_f64();
                let speed = if elapsed > 0.0 {
                    ((transferred.saturating_sub(last_bytes)) as f64 / elapsed) as u64
                } else {
                    0
                };
                last_emit = now;
                last_bytes = transferred;
                let percentage = if total > 0 {
                    ((transferred as f64 / total as f64) * 100.0).min(99.0)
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
                        protocol: "scp".into(),
                        transferred_bytes: transferred,
                        total_bytes: total,
                        speed_bps: speed,
                        percentage,
                        status: "transferring".into(),
                        error: None,
                    },
                );
            }
        },
    );

    drop(remote_in);
    drop(remote_out);
    drop(local_file);

    let cleanup_child = |kill_first: bool, c: &mut std::process::Child| {
        if kill_first {
            let _ = c.kill();
        }
        let _ = c.wait();
        if let Some(ref p) = temp_askpass {
            let _ = std::fs::remove_dir_all(p);
        }
    };

    match res {
        Ok(transferred) => {
            cleanup_child(false, &mut child);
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
                    protocol: "scp".into(),
                    transferred_bytes: transferred,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 100.0,
                    status: "completed".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(ScpWireError::Unavailable(_)) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let stderr_text = stderr_cap
                .lock()
                .map(|g| g.to_ascii_lowercase())
                .unwrap_or_default();
            if stderr_text.contains("not found")
                || stderr_text.contains("command not found")
                || stderr_text.is_empty()
            {
                mark_scp_unavailable(&session.id);
            }
            None
        }
        Err(ScpWireError::Cancelled) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "scp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(ScpWireError::Paused) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "scp".into(),
                    transferred_bytes: last_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 {
                        (last_bytes as f64 / total_bytes as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(other) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let stderr_text = stderr_cap
                .lock()
                .map(|g| g.trim().to_string())
                .unwrap_or_default();
            let err_msg = if stderr_text.is_empty() {
                other.to_string()
            } else {
                format!("{} ({})", other, stderr_text)
            };
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "scp".into(),
                    transferred_bytes: last_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            Some(Err(err_msg))
        }
    }
}

/// Attempts a recursive folder download via legacy SCP (`scp -r -f`) when SFTP v3 is unavailable.
pub fn try_download_folder_via_scp(
    app: &AppHandle,
    state: &FileManagerState,
    task_id: &str,
    session: &RemoteSessionConfig,
    remote_path: &str,
    local_path: &str,
) -> Option<Result<(), String>> {
    if is_scp_marked_unavailable(&session.id) {
        return None;
    }

    let scp_cmd = match build_scp_remote_command("-f", true, remote_path) {
        Ok(c) => c,
        Err(_) => return None,
    };

    let (mut child, temp_askpass) = match spawn_sftp_ssh_cmd(session, &scp_cmd, true) {
        Ok(pair) => pair,
        Err(_) => return None,
    };
    let stderr_cap = spawn_stderr_collector(child.stderr.take());
    let mut remote_in = match child.stdin.take() {
        Some(i) => i,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return None;
        }
    };
    let mut remote_out = match child.stdout.take() {
        Some(o) => o,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return None;
        }
    };

    let (cancel_flag, pause_flag) = state.register_task(task_id);
    let session_id = session.id.clone();
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;

    let res = scp_receive_recursive_dir(
        &mut remote_out,
        &mut remote_in,
        Path::new(local_path),
        &cancel_flag,
        &pause_flag,
        |transferred| {
            let now = Instant::now();
            if now.duration_since(last_emit) >= Duration::from_millis(250) {
                let elapsed = now.duration_since(last_emit).as_secs_f64();
                let speed = if elapsed > 0.0 {
                    ((transferred.saturating_sub(last_bytes)) as f64 / elapsed) as u64
                } else {
                    0
                };
                last_emit = now;
                last_bytes = transferred;
                let _ = app.emit(
                    "file-transfer-progress",
                    TransferProgressEvent {
                        task_id: task_id.to_string(),
                        session_id: session_id.clone(),
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        direction: "download".into(),
                        protocol: "scp".into(),
                        transferred_bytes: transferred,
                        total_bytes: transferred,
                        speed_bps: speed,
                        percentage: 50.0,
                        status: "transferring".into(),
                        error: None,
                    },
                );
            }
        },
    );

    drop(remote_in);
    drop(remote_out);

    let cleanup_child = |kill_first: bool, c: &mut std::process::Child| {
        if kill_first {
            let _ = c.kill();
        }
        let _ = c.wait();
        if let Some(ref p) = temp_askpass {
            let _ = std::fs::remove_dir_all(p);
        }
    };

    match res {
        Ok(transferred) => {
            cleanup_child(false, &mut child);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "scp".into(),
                    transferred_bytes: transferred,
                    total_bytes: transferred,
                    speed_bps: 0,
                    percentage: 100.0,
                    status: "completed".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(ScpWireError::Unavailable(_)) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let stderr_text = stderr_cap
                .lock()
                .map(|g| g.to_ascii_lowercase())
                .unwrap_or_default();
            if stderr_text.contains("not found")
                || stderr_text.contains("command not found")
                || stderr_text.is_empty()
            {
                mark_scp_unavailable(&session.id);
            }
            None
        }
        Err(ScpWireError::Cancelled) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "scp".into(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(ScpWireError::Paused) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "scp".into(),
                    transferred_bytes: last_bytes,
                    total_bytes: last_bytes,
                    speed_bps: 0,
                    percentage: 50.0,
                    status: "paused".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(other) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let stderr_text = stderr_cap
                .lock()
                .map(|g| g.trim().to_string())
                .unwrap_or_default();
            let err_msg = if stderr_text.is_empty() {
                other.to_string()
            } else {
                format!("{} ({})", other, stderr_text)
            };
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "download".into(),
                    protocol: "scp".into(),
                    transferred_bytes: last_bytes,
                    total_bytes: last_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            Some(Err(err_msg))
        }
    }
}

fn measure_local_dir_bytes(root: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                stack.push(entry.path());
            } else if ft.is_file() {
                total = total.saturating_add(entry.metadata().map(|m| m.len()).unwrap_or(0));
            }
        }
    }
    total
}

/// Attempts a recursive folder upload via legacy SCP (`scp -r -t`) when SFTP v3 is unavailable.
pub fn try_upload_folder_via_scp(
    app: &AppHandle,
    state: &FileManagerState,
    task_id: &str,
    session: &RemoteSessionConfig,
    local_path: &str,
    remote_path: &str,
) -> Option<Result<(), String>> {
    if is_scp_marked_unavailable(&session.id) {
        return None;
    }

    let local_root = Path::new(local_path);
    if !local_root.is_dir() {
        return None;
    }

    let (remote_parent, remote_dir_name) = split_remote_parent_and_name(remote_path);
    let fallback_dir = local_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("folder");
    let dir_name = if remote_dir_name.is_empty() {
        fallback_dir
    } else {
        remote_dir_name.as_str()
    };

    let scp_cmd = match build_scp_remote_command("-t", true, &remote_parent) {
        Ok(c) => c,
        Err(_) => return None,
    };

    let (mut child, temp_askpass) = match spawn_sftp_ssh_cmd(session, &scp_cmd, true) {
        Ok(pair) => pair,
        Err(_) => return None,
    };
    let stderr_cap = spawn_stderr_collector(child.stderr.take());
    let mut remote_in = match child.stdin.take() {
        Some(i) => i,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return None;
        }
    };
    let mut remote_out = match child.stdout.take() {
        Some(o) => o,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            return None;
        }
    };

    let total_bytes = measure_local_dir_bytes(local_root);
    let (cancel_flag, pause_flag) = state.register_task(task_id);
    let session_id = session.id.clone();
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;

    let res = scp_send_recursive_dir(
        &mut remote_out,
        &mut remote_in,
        local_root,
        dir_name,
        total_bytes,
        &cancel_flag,
        &pause_flag,
        |transferred, total| {
            let now = Instant::now();
            if now.duration_since(last_emit) >= Duration::from_millis(250) {
                let elapsed = now.duration_since(last_emit).as_secs_f64();
                let speed = if elapsed > 0.0 {
                    ((transferred.saturating_sub(last_bytes)) as f64 / elapsed) as u64
                } else {
                    0
                };
                last_emit = now;
                last_bytes = transferred;
                let percentage = if total > 0 {
                    ((transferred as f64 / total as f64) * 100.0).min(99.0)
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
                        protocol: "scp".into(),
                        transferred_bytes: transferred,
                        total_bytes: total,
                        speed_bps: speed,
                        percentage,
                        status: "transferring".into(),
                        error: None,
                    },
                );
            }
        },
    );

    drop(remote_in);
    drop(remote_out);

    let cleanup_child = |kill_first: bool, c: &mut std::process::Child| {
        if kill_first {
            let _ = c.kill();
        }
        let _ = c.wait();
        if let Some(ref p) = temp_askpass {
            let _ = std::fs::remove_dir_all(p);
        }
    };

    match res {
        Ok(transferred) => {
            cleanup_child(false, &mut child);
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
                    protocol: "scp".into(),
                    transferred_bytes: transferred,
                    total_bytes: total_bytes.max(transferred),
                    speed_bps: 0,
                    percentage: 100.0,
                    status: "completed".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(ScpWireError::Unavailable(_)) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let stderr_text = stderr_cap
                .lock()
                .map(|g| g.to_ascii_lowercase())
                .unwrap_or_default();
            if stderr_text.contains("not found")
                || stderr_text.contains("command not found")
                || stderr_text.is_empty()
            {
                mark_scp_unavailable(&session.id);
            }
            None
        }
        Err(ScpWireError::Cancelled) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "scp".into(),
                    transferred_bytes: 0,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "cancelled".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(ScpWireError::Paused) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "scp".into(),
                    transferred_bytes: last_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: if total_bytes > 0 {
                        (last_bytes as f64 / total_bytes as f64) * 100.0
                    } else {
                        0.0
                    },
                    status: "paused".into(),
                    error: None,
                },
            );
            Some(Ok(()))
        }
        Err(other) => {
            cleanup_child(true, &mut child);
            state.unregister_task(task_id);
            let stderr_text = stderr_cap
                .lock()
                .map(|g| g.trim().to_string())
                .unwrap_or_default();
            let err_msg = if stderr_text.is_empty() {
                other.to_string()
            } else {
                format!("{} ({})", other, stderr_text)
            };
            let _ = app.emit(
                "file-transfer-progress",
                TransferProgressEvent {
                    task_id: task_id.to_string(),
                    session_id,
                    remote_path: remote_path.to_string(),
                    local_path: local_path.to_string(),
                    direction: "upload".into(),
                    protocol: "scp".into(),
                    transferred_bytes: last_bytes,
                    total_bytes,
                    speed_bps: 0,
                    percentage: 0.0,
                    status: "error".into(),
                    error: Some(err_msg.clone()),
                },
            );
            Some(Err(err_msg))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn builds_safe_scp_commands_and_rejects_control_chars() {
        assert_eq!(
            build_scp_remote_command("-f", false, "/etc/hosts").unwrap(),
            "scp -f '/etc/hosts'"
        );
        assert_eq!(
            build_scp_remote_command("-t", true, "~/firmware/v1.bin").unwrap(),
            "scp -r -t 'firmware/v1.bin'"
        );
        assert_eq!(
            build_scp_remote_command("-f", false, "-dash-file.txt").unwrap(),
            "scp -f -- '-dash-file.txt'"
        );
        assert!(build_scp_remote_command("-f", false, "/tmp/bad\nname").is_err());
        assert!(validate_scp_entry_name("../etc/passwd").is_err());
        assert!(validate_scp_entry_name("sub/file").is_err());
        assert_eq!(validate_scp_entry_name("config.bin").unwrap(), "config.bin");
    }

    #[test]
    fn scp_single_file_download_and_upload_wire_roundtrip() {
        let payload = b"\x00\x01hello binary\xff\xfe\nsecond line";
        let mut srv_out = Vec::new();
        srv_out.extend_from_slice(b"T1700000000 0 1700000000 0\n");
        srv_out.extend_from_slice(format!("C0644 {} sample.bin\n", payload.len()).as_bytes());
        srv_out.extend_from_slice(payload);
        srv_out.push(0);

        let mut remote_out = Cursor::new(srv_out);
        let mut remote_in = Vec::new();
        let mut local_dest = Vec::new();
        let cancel = AtomicBool::new(false);
        let pause = AtomicBool::new(false);

        let n = scp_receive_single_file(
            &mut remote_out,
            &mut remote_in,
            &mut local_dest,
            &cancel,
            &pause,
            |_, _| {},
        )
        .expect("SCP download roundtrip");
        assert_eq!(n, payload.len() as u64);
        assert_eq!(local_dest, payload);
        // Client sends 4 ACK bytes: initial, after T, after C, after final status
        assert_eq!(remote_in, vec![0u8, 0, 0, 0]);

        // Upload roundtrip: server replies with 3 ACK bytes (ready, after header, after payload+NUL)
        let mut srv_acks = Cursor::new(vec![0u8, 0, 0]);
        let mut uploaded_wire = Vec::new();
        let mut src = Cursor::new(payload.to_vec());
        let sent = scp_send_single_file(
            &mut srv_acks,
            &mut uploaded_wire,
            &mut src,
            "sample.bin",
            payload.len() as u64,
            &cancel,
            &pause,
            |_, _| {},
        )
        .expect("SCP upload roundtrip");
        assert_eq!(sent, payload.len() as u64);
        let mut expected_wire = format!("C0644 {} sample.bin\n", payload.len()).into_bytes();
        expected_wire.extend_from_slice(payload);
        expected_wire.push(0);
        assert_eq!(uploaded_wire, expected_wire);
    }

    #[test]
    fn scp_unavailable_and_remote_errors_are_distinguished() {
        let cancel = AtomicBool::new(false);
        let pause = AtomicBool::new(false);

        // Empty EOF on handshake -> Unavailable (triggers shell fallback)
        let mut eof_stream = Cursor::new(Vec::<u8>::new());
        let mut sink = Vec::new();
        let mut src = Cursor::new(b"abc".to_vec());
        let err = scp_send_single_file(&mut eof_stream, &mut sink, &mut src, "a.txt", 3, &cancel, &pause, |_, _| {})
            .unwrap_err();
        assert!(matches!(err, ScpWireError::Unavailable(_)));

        // Protocol code 0x01 Permission denied -> Remote error (does NOT silently mask auth/perm failure)
        let mut perm_stream = Cursor::new(b"\x01scp: /root/locked: Permission denied\n".to_vec());
        let mut dest = Vec::new();
        let err2 = scp_receive_single_file(&mut perm_stream, &mut sink, &mut dest, &cancel, &pause, |_, _| {})
            .unwrap_err();
        assert!(matches!(err2, ScpWireError::Remote(ref m) if m.contains("Permission denied")));
    }

    #[test]
    fn scp_recursive_folder_download_and_upload_roundtrip_blocks_traversal() {
        let tmp = std::env::temp_dir().join(format!("ait_scp_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let recv_dir = tmp.join("recv");
        let cancel = AtomicBool::new(false);
        let pause = AtomicBool::new(false);

        let mut wire = Vec::new();
        wire.extend_from_slice(b"D0755 0 outer\n");
        wire.extend_from_slice(b"C0644 5 a.txt\nhello\x00");
        wire.extend_from_slice(b"D0755 0 sub\n");
        wire.extend_from_slice(b"C0644 3 b.bin\n\x00\x01\x02\x00");
        wire.extend_from_slice(b"E\n");
        wire.extend_from_slice(b"E\n");

        let mut remote_out = Cursor::new(wire);
        let mut remote_in = Vec::new();
        let bytes = scp_receive_recursive_dir(
            &mut remote_out,
            &mut remote_in,
            &recv_dir,
            &cancel,
            &pause,
            |_| {},
        )
        .expect("recursive SCP download");
        assert_eq!(bytes, 8);
        assert_eq!(std::fs::read(recv_dir.join("a.txt")).unwrap(), b"hello");
        assert_eq!(std::fs::read(recv_dir.join("sub").join("b.bin")).unwrap(), b"\x00\x01\x02");

        // Now upload that exact local directory tree over SCP wire and verify directives
        let mut acks = Cursor::new(vec![0u8; 32]);
        let mut upload_wire = Vec::new();
        let sent = scp_send_recursive_dir(
            &mut acks,
            &mut upload_wire,
            &recv_dir,
            "outer",
            8,
            &cancel,
            &pause,
            |_, _| {},
        )
        .expect("recursive SCP upload");
        assert_eq!(sent, 8);
        let wire_str = String::from_utf8_lossy(&upload_wire);
        assert!(wire_str.starts_with("D0755 0 outer\n"));
        assert!(wire_str.contains("C0644 5 a.txt\nhello\0"));
        assert!(wire_str.contains("D0755 0 sub\n"));
        assert!(wire_str.contains("C0644 3 b.bin\n"));
        assert!(wire_str.ends_with("E\nE\n"));

        // Path traversal in directive must be rejected
        let mut bad_wire = Cursor::new(b"D0755 0 ..\n".to_vec());
        let mut bad_in = Vec::new();
        let trav = scp_receive_recursive_dir(
            &mut bad_wire,
            &mut bad_in,
            &tmp.join("bad"),
            &cancel,
            &pause,
            |_| {},
        );
        assert!(matches!(trav, Err(ScpWireError::Remote(_))));

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
