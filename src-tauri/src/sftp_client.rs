//! Pure-Rust SFTP v3 (`draft-ietf-secsh-filexfer-02`) binary protocol client and
//! persistent channel pool tunneled over the system OpenSSH `ssh -T -s <target> sftp` subsystem.
//!
//! Design highlights:
//! - True SFTP binary framing (zero shell-command parsing, zero MOTD/.bashrc pollution,
//!   zero shell-injection surface, full support for `ForceCommand internal-sftp` chroot servers).
//! - Inherits 100% of AITerminal's SSH transport features (`SSH_ASKPASS`, Vault managed keys,
//!   `JumpHost`, `ProxyCommand`, custom algorithms, IPv6, Windows `CREATE_NO_WINDOW`).
//! - Persistent connection pool (`SFTP_POOL`) eliminates per-click SSH handshakes and
//!   `MaxStartups` rate-limit failures across Windows, macOS, and Linux.
//! - Immediately purges temporary `SSH_ASKPASS` directories once `SSH_FXP_VERSION` succeeds.
//! - Gracefully classifies hosts without an SFTP subsystem (`SubsystemUnavailable`) so
//!   `file_manager.rs` falls back seamlessly to its existing POSIX shell / switch CLI engine.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::file_manager::{RemoteDirectoryResult, RemoteFileInfo};
use crate::remote::{self, RemoteSessionConfig};

// ---------------------------------------------------------------------------
// SFTP v3 Wire Constants (`draft-ietf-secsh-filexfer-02`)
// ---------------------------------------------------------------------------

const SSH_FXP_INIT: u8 = 1;
const SSH_FXP_VERSION: u8 = 2;
const SSH_FXP_OPEN: u8 = 3;
const SSH_FXP_CLOSE: u8 = 4;
const SSH_FXP_READ: u8 = 5;
const SSH_FXP_WRITE: u8 = 6;
const SSH_FXP_LSTAT: u8 = 7;
const SSH_FXP_OPENDIR: u8 = 11;
const SSH_FXP_READDIR: u8 = 12;
const SSH_FXP_REMOVE: u8 = 13;
const SSH_FXP_MKDIR: u8 = 14;
const SSH_FXP_RMDIR: u8 = 15;
const SSH_FXP_REALPATH: u8 = 16;
const SSH_FXP_STAT: u8 = 17;
const SSH_FXP_RENAME: u8 = 18;
const SSH_FXP_READLINK: u8 = 19;
const SSH_FXP_STATUS: u8 = 101;
const SSH_FXP_HANDLE: u8 = 102;
const SSH_FXP_DATA: u8 = 103;
const SSH_FXP_NAME: u8 = 104;
const SSH_FXP_ATTRS: u8 = 105;
const SSH_FXP_EXTENDED: u8 = 200;

pub const SSH_FXF_READ: u32 = 0x0000_0001;
pub const SSH_FXF_WRITE: u32 = 0x0000_0002;
pub const SSH_FXF_APPEND: u32 = 0x0000_0004;
pub const SSH_FXF_CREAT: u32 = 0x0000_0008;
pub const SSH_FXF_TRUNC: u32 = 0x0000_0010;

const SSH_FILEXFER_ATTR_SIZE: u32 = 0x0000_0001;
const SSH_FILEXFER_ATTR_UIDGID: u32 = 0x0000_0002;
const SSH_FILEXFER_ATTR_PERMISSIONS: u32 = 0x0000_0004;
const SSH_FILEXFER_ATTR_ACMODTIME: u32 = 0x0000_0008;
const SSH_FILEXFER_ATTR_EXTENDED: u32 = 0x8000_0000;

const SSH_FX_OK: u32 = 0;
const SSH_FX_EOF: u32 = 1;
const SSH_FX_NO_SUCH_FILE: u32 = 2;
const SSH_FX_PERMISSION_DENIED: u32 = 3;
const SSH_FX_OP_UNSUPPORTED: u32 = 8;

/// Maximum accepted SFTP packet payload (16 MiB). Immediately rejects rogue ASCII banners
/// printed onto stdout (e.g. `"Welc"` = 1.46 GiB) without allocating memory.
const MAX_SFTP_PACKET_LEN: usize = 16 * 1024 * 1024;
const SFTP_CHUNK_SIZE: usize = 32 * 1024;
/// Sliding-window pipeline depth for streaming transfers (8 x 32 KiB = 256 KiB in flight).
const SFTP_PIPELINE_DEPTH: usize = 8;
const SFTP_POOL_IDLE_TTL: Duration = Duration::from_secs(300);

/// Terminal state of a pipelined streaming transfer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SftpStreamOutcome {
    Completed,
    Cancelled,
    Paused,
}

/// Distinguishes SFTP protocol/transport failures from local filesystem I/O failures
/// during pipelined streaming transfers.
#[derive(Debug)]
pub enum SftpStreamError {
    Sftp(SftpError),
    LocalIo(std::io::Error),
}

// ---------------------------------------------------------------------------
// Error Classification
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum SftpError {
    /// Server does not expose the SFTP subsystem (e.g. minimal Dropbear/BusyBox or switch CLI).
    /// Callers should remember this host and fall back cleanly to POSIX shell / switch CLI.
    SubsystemUnavailable(String),
    /// Transport / broken pipe error — safe to evict pooled channel and reconnect once.
    Transport(String),
    /// Remote SFTP protocol status error (e.g. No such file, Permission denied).
    Status { code: u32, message: String },
    /// Authentication or network error that should be surfaced directly.
    AuthOrNetwork(String),
}

impl std::fmt::Display for SftpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SftpError::SubsystemUnavailable(m) => write!(f, "SFTP subsystem unavailable: {}", m),
            SftpError::Transport(m) => write!(f, "SFTP transport error: {}", m),
            SftpError::Status { code, message } => {
                if message.is_empty() {
                    write!(f, "SFTP status error (code {})", code)
                } else {
                    write!(f, "{}", message)
                }
            }
            SftpError::AuthOrNetwork(m) => write!(f, "{}", m),
        }
    }
}

impl SftpError {
    pub fn should_fallback_to_shell(&self) -> bool {
        matches!(self, SftpError::SubsystemUnavailable(_))
    }

    pub fn is_transport(&self) -> bool {
        matches!(self, SftpError::Transport(_))
    }
}

// ---------------------------------------------------------------------------
// Binary Wire Encoder / Decoder
// ---------------------------------------------------------------------------

#[derive(Default)]
struct PacketBuf {
    data: Vec<u8>,
}

impl PacketBuf {
    fn new(pkt_type: u8) -> Self {
        let mut data = Vec::with_capacity(64);
        data.push(pkt_type);
        Self { data }
    }

    fn put_u32(&mut self, v: u32) {
        self.data.extend_from_slice(&v.to_be_bytes());
    }

    fn put_u64(&mut self, v: u64) {
        self.data.extend_from_slice(&v.to_be_bytes());
    }

    fn put_bytes(&mut self, b: &[u8]) {
        self.put_u32(b.len() as u32);
        self.data.extend_from_slice(b);
    }

    fn put_str(&mut self, s: &str) {
        self.put_bytes(s.as_bytes());
    }
}

struct PacketReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> PacketReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    fn get_u8(&mut self) -> Result<u8, SftpError> {
        if self.pos >= self.buf.len() {
            return Err(SftpError::Transport("Truncated SFTP packet (u8)".into()));
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    fn get_u32(&mut self) -> Result<u32, SftpError> {
        if self.pos + 4 > self.buf.len() {
            return Err(SftpError::Transport("Truncated SFTP packet (u32)".into()));
        }
        let v = u32::from_be_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
        ]);
        self.pos += 4;
        Ok(v)
    }

    fn get_u64(&mut self) -> Result<u64, SftpError> {
        if self.pos + 8 > self.buf.len() {
            return Err(SftpError::Transport("Truncated SFTP packet (u64)".into()));
        }
        let mut arr = [0u8; 8];
        arr.copy_from_slice(&self.buf[self.pos..self.pos + 8]);
        self.pos += 8;
        Ok(u64::from_be_bytes(arr))
    }

    fn get_bytes(&mut self) -> Result<&'a [u8], SftpError> {
        let len = self.get_u32()? as usize;
        if self.pos + len > self.buf.len() {
            return Err(SftpError::Transport("Truncated SFTP byte string".into()));
        }
        let slice = &self.buf[self.pos..self.pos + len];
        self.pos += len;
        Ok(slice)
    }

    fn get_string(&mut self) -> Result<String, SftpError> {
        let bytes = self.get_bytes()?;
        Ok(String::from_utf8_lossy(bytes).to_string())
    }
}

#[derive(Debug, Clone, Default)]
pub struct SftpAttrs {
    pub size: Option<u64>,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    pub permissions: Option<u32>,
    pub atime: Option<u32>,
    pub mtime: Option<u32>,
}

impl SftpAttrs {
    fn decode(r: &mut PacketReader<'_>) -> Result<Self, SftpError> {
        let flags = r.get_u32()?;
        let mut a = SftpAttrs::default();
        if flags & SSH_FILEXFER_ATTR_SIZE != 0 {
            a.size = Some(r.get_u64()?);
        }
        if flags & SSH_FILEXFER_ATTR_UIDGID != 0 {
            a.uid = Some(r.get_u32()?);
            a.gid = Some(r.get_u32()?);
        }
        if flags & SSH_FILEXFER_ATTR_PERMISSIONS != 0 {
            a.permissions = Some(r.get_u32()?);
        }
        if flags & SSH_FILEXFER_ATTR_ACMODTIME != 0 {
            a.atime = Some(r.get_u32()?);
            a.mtime = Some(r.get_u32()?);
        }
        if flags & SSH_FILEXFER_ATTR_EXTENDED != 0 {
            let count = r.get_u32()?;
            for _ in 0..count {
                let _ = r.get_bytes()?;
                let _ = r.get_bytes()?;
            }
        }
        Ok(a)
    }

    pub fn is_dir(&self) -> bool {
        self.permissions
            .map(|m| (m & 0o170000) == 0o040000)
            .unwrap_or(false)
    }

    pub fn is_symlink(&self) -> bool {
        self.permissions
            .map(|m| (m & 0o170000) == 0o120000)
            .unwrap_or(false)
    }
}

/// Formats a POSIX `st_mode` bitmask into a standard 10-character permission string (e.g. `drwxr-xr-x`).
pub fn format_posix_mode(mode: u32) -> String {
    let ftype = match mode & 0o170000 {
        0o040000 => 'd',
        0o120000 => 'l',
        0o020000 => 'c',
        0o060000 => 'b',
        0o010000 => 'p',
        0o140000 => 's',
        _ => '-',
    };
    let mut s = String::with_capacity(10);
    s.push(ftype);
    s.push(if mode & 0o400 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o200 != 0 { 'w' } else { '-' });
    s.push(match (mode & 0o100 != 0, mode & 0o4000 != 0) {
        (true, true) => 's',
        (false, true) => 'S',
        (true, false) => 'x',
        (false, false) => '-',
    });
    s.push(if mode & 0o040 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o020 != 0 { 'w' } else { '-' });
    s.push(match (mode & 0o010 != 0, mode & 0o2000 != 0) {
        (true, true) => 's',
        (false, true) => 'S',
        (true, false) => 'x',
        (false, false) => '-',
    });
    s.push(if mode & 0o004 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o002 != 0 { 'w' } else { '-' });
    s.push(match (mode & 0o001 != 0, mode & 0o1000 != 0) {
        (true, true) => 't',
        (false, true) => 'T',
        (true, false) => 'x',
        (false, false) => '-',
    });
    s
}

/// Extracts `(permissions, owner, group, modified_str)` from an SFTP `longname` (`ls -l` style)
/// when available, falling back cleanly to numeric `attrs` metadata.
pub fn parse_longname_metadata(
    longname: &str,
    attrs: &SftpAttrs,
) -> (String, String, String, Option<String>) {
    let parts: Vec<&str> = longname.split_whitespace().collect();
    let mode_from_long = parts.first().copied().filter(|m| m.len() >= 10);
    let permissions = attrs
        .permissions
        .map(format_posix_mode)
        .or_else(|| mode_from_long.map(|s| s.to_string()))
        .unwrap_or_else(|| "----------".to_string());

    let (owner, group) = if parts.len() >= 4 && mode_from_long.is_some() {
        (parts[2].to_string(), parts[3].to_string())
    } else {
        (
            attrs.uid.map(|u| u.to_string()).unwrap_or_default(),
            attrs.gid.map(|g| g.to_string()).unwrap_or_default(),
        )
    };

    let modified_str = if parts.len() >= 8 && mode_from_long.is_some() {
        Some(format!("{} {} {}", parts[5], parts[6], parts[7]))
    } else {
        None
    };

    (permissions, owner, group, modified_str)
}

/// Resolves `~`, `~/...`, `.`, and empty paths against the SFTP session's canonical `home_dir`.
pub fn resolve_sftp_path(home_dir: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "~" || trimmed == "." {
        return if home_dir.is_empty() {
            "/".to_string()
        } else {
            home_dir.to_string()
        };
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        let base = home_dir.trim_end_matches('/');
        if base.is_empty() {
            return format!("/{}", rest);
        }
        return format!("{}/{}", base, rest);
    }
    trimmed.to_string()
}

/// Joins a remote directory path and child name cleanly without duplicate slashes.
pub fn join_sftp_path(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{}", name)
    } else {
        format!("{}/{}", dir.trim_end_matches('/'), name)
    }
}

// ---------------------------------------------------------------------------
// Generic Binary SFTP v3 Engine (Testable Over Any Read/Write Stream)
// ---------------------------------------------------------------------------

struct RawNameEntry {
    filename: String,
    longname: String,
    attrs: SftpAttrs,
}

pub struct SftpWire<R: Read, W: Write> {
    reader: BufReader<R>,
    writer: BufWriter<W>,
    next_id: u32,
    pub server_version: u32,
    pub has_posix_rename: bool,
    pub home_dir: String,
}

impl<R: Read, W: Write> SftpWire<R, W> {
    pub fn handshake(reader: R, writer: W) -> Result<Self, SftpError> {
        let mut wire = Self {
            reader: BufReader::with_capacity(64 * 1024, reader),
            writer: BufWriter::with_capacity(64 * 1024, writer),
            next_id: 1,
            server_version: 0,
            has_posix_rename: false,
            home_dir: "/".to_string(),
        };

        // Send SSH_FXP_INIT (version 3)
        let mut pkt = PacketBuf::new(SSH_FXP_INIT);
        pkt.put_u32(3);
        wire.send_packet(&pkt)?;

        // Read SSH_FXP_VERSION
        let raw = wire.recv_packet()?;
        let mut pr = PacketReader::new(&raw);
        let ptype = pr.get_u8()?;
        if ptype != SSH_FXP_VERSION {
            return Err(SftpError::SubsystemUnavailable(format!(
                "Unexpected SFTP handshake packet type {}",
                ptype
            )));
        }
        wire.server_version = pr.get_u32()?;
        while pr.remaining() >= 8 {
            if let (Ok(ext_name), Ok(_ext_data)) = (pr.get_string(), pr.get_bytes()) {
                if ext_name == "posix-rename@openssh.com" {
                    wire.has_posix_rename = true;
                }
            } else {
                break;
            }
        }

        // Resolve canonical starting directory (`.` -> user home or chroot `/`)
        if let Ok(home) = wire.realpath(".") {
            if !home.is_empty() {
                wire.home_dir = home;
            }
        }

        Ok(wire)
    }

    fn alloc_id(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        id
    }

    fn send_packet(&mut self, pkt: &PacketBuf) -> Result<(), SftpError> {
        let len = pkt.data.len() as u32;
        self.writer
            .write_all(&len.to_be_bytes())
            .and_then(|_| self.writer.write_all(&pkt.data))
            .and_then(|_| self.writer.flush())
            .map_err(|e| SftpError::Transport(format!("Failed writing SFTP packet: {}", e)))
    }

    fn send_packet_no_flush(&mut self, pkt: &PacketBuf) -> Result<(), SftpError> {
        let len = pkt.data.len() as u32;
        self.writer
            .write_all(&len.to_be_bytes())
            .and_then(|_| self.writer.write_all(&pkt.data))
            .map_err(|e| SftpError::Transport(format!("Failed buffering SFTP packet: {}", e)))
    }

    fn flush_writer(&mut self) -> Result<(), SftpError> {
        self.writer
            .flush()
            .map_err(|e| SftpError::Transport(format!("Failed flushing SFTP packets: {}", e)))
    }

    fn recv_packet(&mut self) -> Result<Vec<u8>, SftpError> {
        let mut len_bytes = [0u8; 4];
        self.reader
            .read_exact(&mut len_bytes)
            .map_err(|e| SftpError::Transport(format!("Failed reading SFTP packet length: {}", e)))?;
        let len = u32::from_be_bytes(len_bytes) as usize;
        if len == 0 || len > MAX_SFTP_PACKET_LEN {
            return Err(SftpError::SubsystemUnavailable(format!(
                "Invalid SFTP packet length ({} bytes — remote may have printed non-SFTP output)",
                len
            )));
        }
        let mut body = vec![0u8; len];
        self.reader
            .read_exact(&mut body)
            .map_err(|e| SftpError::Transport(format!("Failed reading SFTP packet body: {}", e)))?;
        Ok(body)
    }

    fn parse_status(pr: &mut PacketReader<'_>) -> Result<(u32, String), SftpError> {
        let code = pr.get_u32()?;
        let msg = if pr.remaining() >= 4 {
            pr.get_string().unwrap_or_default()
        } else {
            String::new()
        };
        Ok((code, msg))
    }

    fn expect_ok_status(&mut self, expected_id: u32) -> Result<(), SftpError> {
        let raw = self.recv_packet()?;
        let mut pr = PacketReader::new(&raw);
        let ptype = pr.get_u8()?;
        let rid = pr.get_u32()?;
        if rid != expected_id {
            return Err(SftpError::Transport(format!(
                "Mismatched SFTP response id {} (expected {})",
                rid, expected_id
            )));
        }
        if ptype != SSH_FXP_STATUS {
            return Err(SftpError::Transport(format!(
                "Expected SSH_FXP_STATUS, got {}",
                ptype
            )));
        }
        let (code, message) = Self::parse_status(&mut pr)?;
        if code == SSH_FX_OK {
            Ok(())
        } else {
            Err(SftpError::Status { code, message })
        }
    }

    pub fn realpath(&mut self, path: &str) -> Result<String, SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_REALPATH);
        pkt.put_u32(id);
        pkt.put_str(path);
        self.send_packet(&pkt)?;

        let raw = self.recv_packet()?;
        let mut pr = PacketReader::new(&raw);
        let ptype = pr.get_u8()?;
        let rid = pr.get_u32()?;
        if rid != id {
            return Err(SftpError::Transport("Mismatched SFTP REALPATH id".into()));
        }
        match ptype {
            SSH_FXP_NAME => {
                let count = pr.get_u32()?;
                if count == 0 {
                    return Ok(path.to_string());
                }
                let name = pr.get_string()?;
                Ok(name)
            }
            SSH_FXP_STATUS => {
                let (code, message) = Self::parse_status(&mut pr)?;
                Err(SftpError::Status { code, message })
            }
            _ => Err(SftpError::Transport(format!(
                "Unexpected packet {} for REALPATH",
                ptype
            ))),
        }
    }

    pub fn stat(&mut self, path: &str, follow_symlinks: bool) -> Result<SftpAttrs, SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(if follow_symlinks {
            SSH_FXP_STAT
        } else {
            SSH_FXP_LSTAT
        });
        pkt.put_u32(id);
        pkt.put_str(path);
        self.send_packet(&pkt)?;

        let raw = self.recv_packet()?;
        let mut pr = PacketReader::new(&raw);
        let ptype = pr.get_u8()?;
        let rid = pr.get_u32()?;
        if rid != id {
            return Err(SftpError::Transport("Mismatched SFTP STAT id".into()));
        }
        match ptype {
            SSH_FXP_ATTRS => SftpAttrs::decode(&mut pr),
            SSH_FXP_STATUS => {
                let (code, message) = Self::parse_status(&mut pr)?;
                Err(SftpError::Status { code, message })
            }
            _ => Err(SftpError::Transport(format!(
                "Unexpected packet {} for STAT",
                ptype
            ))),
        }
    }

    pub fn readlink(&mut self, path: &str) -> Result<String, SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_READLINK);
        pkt.put_u32(id);
        pkt.put_str(path);
        self.send_packet(&pkt)?;

        let raw = self.recv_packet()?;
        let mut pr = PacketReader::new(&raw);
        let ptype = pr.get_u8()?;
        let rid = pr.get_u32()?;
        if rid != id {
            return Err(SftpError::Transport("Mismatched SFTP READLINK id".into()));
        }
        match ptype {
            SSH_FXP_NAME => {
                let count = pr.get_u32()?;
                if count == 0 {
                    return Err(SftpError::Status {
                        code: SSH_FX_NO_SUCH_FILE,
                        message: "Empty readlink response".into(),
                    });
                }
                pr.get_string()
            }
            SSH_FXP_STATUS => {
                let (code, message) = Self::parse_status(&mut pr)?;
                Err(SftpError::Status { code, message })
            }
            _ => Err(SftpError::Transport(format!(
                "Unexpected packet {} for READLINK",
                ptype
            ))),
        }
    }

    pub fn open_file(&mut self, path: &str, pflags: u32) -> Result<Vec<u8>, SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_OPEN);
        pkt.put_u32(id);
        pkt.put_str(path);
        pkt.put_u32(pflags);
        pkt.put_u32(0); // empty ATTRS flags
        self.send_packet(&pkt)?;
        self.recv_handle(id)
    }

    fn open_dir(&mut self, path: &str) -> Result<Vec<u8>, SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_OPENDIR);
        pkt.put_u32(id);
        pkt.put_str(path);
        self.send_packet(&pkt)?;
        self.recv_handle(id)
    }

    fn recv_handle(&mut self, expected_id: u32) -> Result<Vec<u8>, SftpError> {
        let raw = self.recv_packet()?;
        let mut pr = PacketReader::new(&raw);
        let ptype = pr.get_u8()?;
        let rid = pr.get_u32()?;
        if rid != expected_id {
            return Err(SftpError::Transport("Mismatched SFTP HANDLE id".into()));
        }
        match ptype {
            SSH_FXP_HANDLE => Ok(pr.get_bytes()?.to_vec()),
            SSH_FXP_STATUS => {
                let (code, message) = Self::parse_status(&mut pr)?;
                Err(SftpError::Status { code, message })
            }
            _ => Err(SftpError::Transport(format!(
                "Unexpected packet {} for HANDLE",
                ptype
            ))),
        }
    }

    pub fn close_handle(&mut self, handle: &[u8]) -> Result<(), SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_CLOSE);
        pkt.put_u32(id);
        pkt.put_bytes(handle);
        self.send_packet(&pkt)?;
        self.expect_ok_status(id)
    }

    fn read_dir_entries(&mut self, path: &str) -> Result<Vec<RawNameEntry>, SftpError> {
        let handle = self.open_dir(path)?;
        let mut all = Vec::new();
        let mut read_err: Option<SftpError> = None;

        loop {
            let id = self.alloc_id();
            let mut pkt = PacketBuf::new(SSH_FXP_READDIR);
            pkt.put_u32(id);
            pkt.put_bytes(&handle);
            if let Err(e) = self.send_packet(&pkt) {
                read_err = Some(e);
                break;
            }
            let raw = match self.recv_packet() {
                Ok(r) => r,
                Err(e) => {
                    read_err = Some(e);
                    break;
                }
            };
            let mut pr = PacketReader::new(&raw);
            let ptype = match pr.get_u8() {
                Ok(t) => t,
                Err(e) => {
                    read_err = Some(e);
                    break;
                }
            };
            let rid = match pr.get_u32() {
                Ok(r) => r,
                Err(e) => {
                    read_err = Some(e);
                    break;
                }
            };
            if rid != id {
                read_err = Some(SftpError::Transport("Mismatched READDIR id".into()));
                break;
            }
            match ptype {
                SSH_FXP_NAME => {
                    let count = match pr.get_u32() {
                        Ok(c) => c,
                        Err(e) => {
                            read_err = Some(e);
                            break;
                        }
                    };
                    for _ in 0..count {
                        let filename = match pr.get_string() {
                            Ok(s) => s,
                            Err(e) => {
                                read_err = Some(e);
                                break;
                            }
                        };
                        let longname = match pr.get_string() {
                            Ok(s) => s,
                            Err(e) => {
                                read_err = Some(e);
                                break;
                            }
                        };
                        let attrs = match SftpAttrs::decode(&mut pr) {
                            Ok(a) => a,
                            Err(e) => {
                                read_err = Some(e);
                                break;
                            }
                        };
                        all.push(RawNameEntry {
                            filename,
                            longname,
                            attrs,
                        });
                    }
                    if read_err.is_some() {
                        break;
                    }
                }
                SSH_FXP_STATUS => {
                    match Self::parse_status(&mut pr) {
                        Ok((SSH_FX_EOF, _)) => break,
                        Ok((code, message)) => {
                            read_err = Some(SftpError::Status { code, message });
                            break;
                        }
                        Err(e) => {
                            read_err = Some(e);
                            break;
                        }
                    }
                }
                other => {
                    read_err = Some(SftpError::Transport(format!(
                        "Unexpected packet {} in READDIR",
                        other
                    )));
                    break;
                }
            }
        }

        let _ = self.close_handle(&handle);
        if let Some(e) = read_err {
            return Err(e);
        }
        Ok(all)
    }

    pub fn list_dir(&mut self, raw_path: &str) -> Result<RemoteDirectoryResult, SftpError> {
        let target = resolve_sftp_path(&self.home_dir, raw_path);
        let canonical = self.realpath(&target).unwrap_or(target);
        let entries = self.read_dir_entries(&canonical)?;

        let mut items: Vec<RemoteFileInfo> = Vec::with_capacity(entries.len());
        let mut symlink_probes = 0usize;

        for entry in entries {
            if entry.filename == "." || entry.filename == ".." {
                continue;
            }
            let full_path = join_sftp_path(&canonical, &entry.filename);
            let is_symlink = entry.attrs.is_symlink() || entry.longname.starts_with('l');
            let mut is_dir = entry.attrs.is_dir() || entry.longname.starts_with('d');
            let mut target_link: Option<String> = None;

            if is_symlink && symlink_probes < 64 {
                symlink_probes += 1;
                if let Ok(st) = self.stat(&full_path, true) {
                    if st.is_dir() {
                        is_dir = true;
                    }
                }
                if let Ok(lnk) = self.readlink(&full_path) {
                    target_link = Some(lnk);
                }
            }

            let (permissions, owner, group, modified_str) =
                parse_longname_metadata(&entry.longname, &entry.attrs);
            items.push(RemoteFileInfo {
                name: entry.filename,
                path: full_path,
                is_dir,
                is_symlink,
                size: entry.attrs.size.unwrap_or(0),
                modified: entry.attrs.mtime.unwrap_or(0) as u64,
                modified_str,
                permissions,
                owner,
                group,
                target: target_link,
            });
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
            current_path: canonical,
            items,
        })
    }

    pub fn read_chunk(
        &mut self,
        handle: &[u8],
        offset: u64,
        len: u32,
    ) -> Result<Option<Vec<u8>>, SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_READ);
        pkt.put_u32(id);
        pkt.put_bytes(handle);
        pkt.put_u64(offset);
        pkt.put_u32(len);
        self.send_packet(&pkt)?;

        let raw = self.recv_packet()?;
        let mut pr = PacketReader::new(&raw);
        let ptype = pr.get_u8()?;
        let rid = pr.get_u32()?;
        if rid != id {
            return Err(SftpError::Transport("Mismatched SFTP READ id".into()));
        }
        match ptype {
            SSH_FXP_DATA => Ok(Some(pr.get_bytes()?.to_vec())),
            SSH_FXP_STATUS => {
                let (code, message) = Self::parse_status(&mut pr)?;
                if code == SSH_FX_EOF {
                    Ok(None)
                } else {
                    Err(SftpError::Status { code, message })
                }
            }
            other => Err(SftpError::Transport(format!(
                "Unexpected packet {} in READ",
                other
            ))),
        }
    }

    pub fn read_file(&mut self, raw_path: &str, max_bytes: u64) -> Result<(Vec<u8>, u64, bool), SftpError> {
        let target = resolve_sftp_path(&self.home_dir, raw_path);
        let stat_size = self.stat(&target, true).ok().and_then(|a| a.size);
        let total_size = stat_size.unwrap_or(0);
        let handle = self.open_file(&target, SSH_FXF_READ)?;

        let mut out = Vec::with_capacity((total_size.min(max_bytes) as usize).min(2 * 1024 * 1024));
        let stream_res = self.stream_read_pipelined(
            &handle,
            0,
            Some(max_bytes),
            stat_size,
            None,
            None,
            |chunk| {
                out.extend_from_slice(chunk);
                Ok(())
            },
        );

        let _ = self.close_handle(&handle);
        match stream_res {
            Ok(_) => {
                let effective_size = total_size.max(out.len() as u64);
                let truncated = effective_size > max_bytes;
                Ok((out, effective_size, truncated))
            }
            Err(SftpStreamError::Sftp(e)) => Err(e),
            Err(SftpStreamError::LocalIo(e)) => Err(SftpError::Transport(e.to_string())),
        }
    }

    fn recv_read_response(
        &mut self,
        expected_id: u32,
        remaining_in_flight: &VecDeque<(u32, u64, u32)>,
        out_of_order: &mut HashMap<u32, Result<Option<Vec<u8>>, SftpError>>,
    ) -> Result<Result<Option<Vec<u8>>, SftpError>, SftpError> {
        if let Some(cached) = out_of_order.remove(&expected_id) {
            return Ok(cached);
        }
        loop {
            let raw = self.recv_packet()?;
            let mut pr = PacketReader::new(&raw);
            let ptype = pr.get_u8()?;
            let rid = pr.get_u32()?;
            let parsed = match ptype {
                SSH_FXP_DATA => Ok(Some(pr.get_bytes()?.to_vec())),
                SSH_FXP_STATUS => {
                    let (code, message) = Self::parse_status(&mut pr)?;
                    if code == SSH_FX_EOF {
                        Ok(None)
                    } else {
                        Err(SftpError::Status { code, message })
                    }
                }
                other => {
                    return Err(SftpError::Transport(format!(
                        "Unexpected packet {} in pipelined READ",
                        other
                    )));
                }
            };
            if rid == expected_id {
                return Ok(parsed);
            }
            if remaining_in_flight.iter().any(|(id, _, _)| *id == rid) {
                out_of_order.insert(rid, parsed);
            } else {
                return Err(SftpError::Transport(format!(
                    "Unexpected SFTP READ response id {} (expected {})",
                    rid, expected_id
                )));
            }
        }
    }

    fn recv_write_status(
        &mut self,
        expected_id: u32,
        remaining_in_flight: &VecDeque<(u32, u64)>,
        out_of_order: &mut HashMap<u32, Result<(), SftpError>>,
    ) -> Result<Result<(), SftpError>, SftpError> {
        if let Some(cached) = out_of_order.remove(&expected_id) {
            return Ok(cached);
        }
        loop {
            let raw = self.recv_packet()?;
            let mut pr = PacketReader::new(&raw);
            let ptype = pr.get_u8()?;
            let rid = pr.get_u32()?;
            if ptype != SSH_FXP_STATUS {
                return Err(SftpError::Transport(format!(
                    "Unexpected packet {} in pipelined WRITE",
                    ptype
                )));
            }
            let (code, message) = Self::parse_status(&mut pr)?;
            let parsed = if code == SSH_FX_OK {
                Ok(())
            } else {
                Err(SftpError::Status { code, message })
            };
            if rid == expected_id {
                return Ok(parsed);
            }
            if remaining_in_flight.iter().any(|(id, _)| *id == rid) {
                out_of_order.insert(rid, parsed);
            } else {
                return Err(SftpError::Transport(format!(
                    "Unexpected SFTP WRITE response id {} (expected {})",
                    rid, expected_id
                )));
            }
        }
    }

    /// Streams bytes from an open SFTP file handle using an adaptive 8-deep sliding window
    /// (`256 KiB` in flight).
    ///
    /// Guarantees byte-for-byte in-order delivery even when:
    /// - the server replies to pipelined `SSH_FXP_READ` requests out of order,
    /// - the server caps individual reads below 32 KiB (RFC short-read gap recovery),
    /// - the file grows while being read, or is 0 bytes long.
    #[allow(clippy::too_many_arguments)]
    pub fn stream_read_pipelined<F>(
        &mut self,
        handle: &[u8],
        start_offset: u64,
        max_bytes: Option<u64>,
        known_size: Option<u64>,
        cancel_flag: Option<&AtomicBool>,
        pause_flag: Option<&AtomicBool>,
        mut on_chunk: F,
    ) -> Result<SftpStreamOutcome, SftpStreamError>
    where
        F: FnMut(&[u8]) -> std::io::Result<()>,
    {
        let hard_end = max_bytes.map(|m| start_offset.saturating_add(m));
        if hard_end == Some(start_offset) {
            return Ok(SftpStreamOutcome::Completed);
        }

        let mut chunk_size: usize = SFTP_CHUNK_SIZE;
        let mut last_short_len: Option<usize> = None;
        let mut next_deliver_offset = start_offset;
        let mut next_req_offset = start_offset;
        let mut effective_known_size = known_size;
        let mut in_flight: VecDeque<(u32, u64, u32)> = VecDeque::with_capacity(SFTP_PIPELINE_DEPTH);
        let mut out_of_order: HashMap<u32, Result<Option<Vec<u8>>, SftpError>> = HashMap::new();
        let mut buffered: BTreeMap<u64, Vec<u8>> = BTreeMap::new();
        let mut eof_confirmed = false;
        let mut draining_for_short_read = false;
        let mut draining_for_eof = false;
        let mut deferred_err: Option<SftpError> = None;

        loop {
            if cancel_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                return Ok(SftpStreamOutcome::Cancelled);
            }
            if pause_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                return Ok(SftpStreamOutcome::Paused);
            }

            // Deliver any contiguous buffered chunks already starting at `next_deliver_offset`.
            while let Some(chunk) = buffered.remove(&next_deliver_offset) {
                if !chunk.is_empty() {
                    let allowed = hard_end
                        .map(|end| end.saturating_sub(next_deliver_offset) as usize)
                        .unwrap_or(chunk.len())
                        .min(chunk.len());
                    if allowed > 0 {
                        on_chunk(&chunk[..allowed]).map_err(SftpStreamError::LocalIo)?;
                        next_deliver_offset = next_deliver_offset.saturating_add(allowed as u64);
                    }
                }
            }

            if let Some(end) = hard_end {
                if next_deliver_offset >= end && in_flight.is_empty() {
                    break;
                }
            }

            // Once all in-flight packets after a short read have been drained, either fill gaps
            // before buffered higher-offset chunks or probe once at `next_deliver_offset` to
            // distinguish true EOF from a server-enforced read size limit (< 32 KiB).
            if draining_for_short_read && in_flight.is_empty() {
                draining_for_short_read = false;
                if let Some(e) = deferred_err.take() {
                    return Err(SftpStreamError::Sftp(e));
                }
                if hard_end.is_some_and(|end| next_deliver_offset >= end) {
                    break;
                }

                let next_buf_offset = buffered.keys().next().copied();
                if next_buf_offset.is_some() {
                    if let Some(short_len) = last_short_len.take() {
                        chunk_size = chunk_size.min(short_len.max(4096));
                    }
                }

                let mut hit_eof_on_probe = false;
                loop {
                    if cancel_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                        return Ok(SftpStreamOutcome::Cancelled);
                    }
                    if pause_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                        return Ok(SftpStreamOutcome::Paused);
                    }
                    let limit_end = match (next_buf_offset, hard_end) {
                        (Some(b), Some(h)) => Some(b.min(h)),
                        (Some(b), None) => Some(b),
                        (None, Some(h)) => Some(h),
                        (None, None) => None,
                    };
                    if let Some(end) = limit_end {
                        if next_deliver_offset >= end {
                            break;
                        }
                    }
                    let req_len = limit_end
                        .map(|end| {
                            end.saturating_sub(next_deliver_offset)
                                .min(chunk_size as u64) as u32
                        })
                        .unwrap_or(chunk_size as u32);
                    if req_len == 0 {
                        break;
                    }
                    match self.read_chunk(handle, next_deliver_offset, req_len) {
                        Ok(Some(data)) if !data.is_empty() => {
                            if let Some(short_len) = last_short_len.take() {
                                chunk_size = chunk_size.min(short_len.max(4096));
                            }
                            if data.len() < req_len as usize {
                                chunk_size = chunk_size.min(data.len().max(4096));
                            }
                            let allowed = hard_end
                                .map(|end| end.saturating_sub(next_deliver_offset) as usize)
                                .unwrap_or(data.len())
                                .min(data.len());
                            if allowed > 0 {
                                on_chunk(&data[..allowed]).map_err(SftpStreamError::LocalIo)?;
                                next_deliver_offset =
                                    next_deliver_offset.saturating_add(allowed as u64);
                            }
                            if next_buf_offset.is_none() {
                                // Probe succeeded past a short read -> resume pipelining at adapted size.
                                if effective_known_size.is_some_and(|sz| next_deliver_offset > sz) {
                                    effective_known_size = None;
                                }
                                break;
                            }
                        }
                        Ok(_) => {
                            hit_eof_on_probe = true;
                            break;
                        }
                        Err(e) => return Err(SftpStreamError::Sftp(e)),
                    }
                }

                // Flush newly contiguous buffered chunks after gap fill.
                while let Some(chunk) = buffered.remove(&next_deliver_offset) {
                    if !chunk.is_empty() {
                        let allowed = hard_end
                            .map(|end| end.saturating_sub(next_deliver_offset) as usize)
                            .unwrap_or(chunk.len())
                            .min(chunk.len());
                        if allowed > 0 {
                            on_chunk(&chunk[..allowed]).map_err(SftpStreamError::LocalIo)?;
                            next_deliver_offset =
                                next_deliver_offset.saturating_add(allowed as u64);
                        }
                    }
                }

                if hit_eof_on_probe {
                    break;
                }
                if !buffered.is_empty() {
                    // Additional gaps remain before higher buffered chunks; resolve them first.
                    draining_for_short_read = true;
                    continue;
                }
                last_short_len = None;
                next_req_offset = next_deliver_offset;
                draining_for_eof = false;
            }

            if eof_confirmed {
                break;
            }

            // Fill sliding window up to SFTP_PIPELINE_DEPTH.
            if !draining_for_short_read && !draining_for_eof && deferred_err.is_none() {
                let mut sent_any = false;
                while in_flight.len() < SFTP_PIPELINE_DEPTH {
                    if let Some(end) = hard_end {
                        if next_req_offset >= end {
                            break;
                        }
                    }
                    if let Some(sz) = effective_known_size {
                        if !in_flight.is_empty() && next_req_offset >= sz {
                            break;
                        }
                    }
                    let req_len = hard_end
                        .map(|end| {
                            end.saturating_sub(next_req_offset)
                                .min(chunk_size as u64) as u32
                        })
                        .unwrap_or(chunk_size as u32);
                    if req_len == 0 {
                        break;
                    }
                    let id = self.alloc_id();
                    let mut pkt = PacketBuf::new(SSH_FXP_READ);
                    pkt.put_u32(id);
                    pkt.put_bytes(handle);
                    pkt.put_u64(next_req_offset);
                    pkt.put_u32(req_len);
                    self.send_packet_no_flush(&pkt)
                        .map_err(SftpStreamError::Sftp)?;
                    in_flight.push_back((id, next_req_offset, req_len));
                    next_req_offset = next_req_offset.saturating_add(req_len as u64);
                    sent_any = true;
                }
                if sent_any {
                    self.flush_writer().map_err(SftpStreamError::Sftp)?;
                }
            }

            let Some((expected_id, expected_offset, expected_len)) = in_flight.pop_front() else {
                if let Some(e) = deferred_err.take() {
                    return Err(SftpStreamError::Sftp(e));
                }
                break;
            };

            let resp = self
                .recv_read_response(expected_id, &in_flight, &mut out_of_order)
                .map_err(SftpStreamError::Sftp)?;

            match resp {
                Ok(Some(chunk)) if !chunk.is_empty() => {
                    let received_len = chunk.len();
                    let is_short = received_len < expected_len as usize;
                    if deferred_err.is_none() {
                        if expected_offset == next_deliver_offset && buffered.is_empty() {
                            let allowed = hard_end
                                .map(|end| end.saturating_sub(next_deliver_offset) as usize)
                                .unwrap_or(received_len)
                                .min(received_len);
                            if allowed > 0 {
                                on_chunk(&chunk[..allowed]).map_err(SftpStreamError::LocalIo)?;
                                next_deliver_offset =
                                    next_deliver_offset.saturating_add(allowed as u64);
                            }
                            if effective_known_size.is_some_and(|sz| next_deliver_offset > sz) {
                                effective_known_size = None;
                            }
                        } else if expected_offset >= next_deliver_offset {
                            buffered.insert(expected_offset, chunk);
                        }
                    }
                    if is_short {
                        last_short_len = Some(match last_short_len {
                            Some(prev) => prev.min(received_len),
                            None => received_len,
                        });
                        if !in_flight.is_empty()
                            || hard_end.is_none_or(|end| next_deliver_offset < end)
                        {
                            draining_for_short_read = true;
                        }
                    }
                }
                Ok(_) => {
                    if !draining_for_short_read {
                        draining_for_eof = true;
                        if in_flight.is_empty() {
                            eof_confirmed = true;
                        }
                    }
                }
                Err(e) => {
                    if deferred_err.is_none() {
                        deferred_err = Some(e);
                    }
                    draining_for_eof = true;
                }
            }
        }

        if let Some(e) = deferred_err {
            return Err(SftpStreamError::Sftp(e));
        }
        Ok(SftpStreamOutcome::Completed)
    }

    /// Streams bytes from a local `Read` source into an open remote SFTP handle using a
    /// continuous 8-deep sliding window (`256 KiB` in flight).
    ///
    /// Invokes `on_acked(chunk_len)` only once the server acknowledges each chunk with
    /// `SSH_FX_OK`, keeping progress counters accurate even on pause or cancellation.
    pub fn stream_write_pipelined<S, F>(
        &mut self,
        handle: &[u8],
        start_offset: u64,
        mut source: S,
        cancel_flag: Option<&AtomicBool>,
        pause_flag: Option<&AtomicBool>,
        mut on_acked: F,
    ) -> Result<SftpStreamOutcome, SftpStreamError>
    where
        S: Read,
        F: FnMut(u64),
    {
        let mut offset = start_offset;
        let mut in_flight: VecDeque<(u32, u64)> = VecDeque::with_capacity(SFTP_PIPELINE_DEPTH);
        let mut out_of_order: HashMap<u32, Result<(), SftpError>> = HashMap::new();
        let mut local_eof = false;
        let mut deferred_err: Option<SftpError> = None;
        let mut buf = vec![0u8; SFTP_CHUNK_SIZE];

        loop {
            if cancel_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                return Ok(SftpStreamOutcome::Cancelled);
            }
            if pause_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                return Ok(SftpStreamOutcome::Paused);
            }

            // Fill sliding window up to SFTP_PIPELINE_DEPTH.
            if !local_eof && deferred_err.is_none() {
                let mut sent_any = false;
                while in_flight.len() < SFTP_PIPELINE_DEPTH {
                    if cancel_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                        return Ok(SftpStreamOutcome::Cancelled);
                    }
                    if pause_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                        return Ok(SftpStreamOutcome::Paused);
                    }
                    match source.read(&mut buf) {
                        Ok(0) => {
                            local_eof = true;
                            break;
                        }
                        Ok(n) => {
                            let id = self.alloc_id();
                            let mut pkt = PacketBuf::new(SSH_FXP_WRITE);
                            pkt.put_u32(id);
                            pkt.put_bytes(handle);
                            pkt.put_u64(offset);
                            pkt.put_bytes(&buf[..n]);
                            self.send_packet_no_flush(&pkt)
                                .map_err(SftpStreamError::Sftp)?;
                            offset = offset.saturating_add(n as u64);
                            in_flight.push_back((id, n as u64));
                            sent_any = true;
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(e) => return Err(SftpStreamError::LocalIo(e)),
                    }
                }
                if sent_any {
                    self.flush_writer().map_err(SftpStreamError::Sftp)?;
                }
            }

            let Some((expected_id, chunk_len)) = in_flight.pop_front() else {
                if let Some(e) = deferred_err.take() {
                    return Err(SftpStreamError::Sftp(e));
                }
                break;
            };

            match self
                .recv_write_status(expected_id, &in_flight, &mut out_of_order)
                .map_err(SftpStreamError::Sftp)?
            {
                Ok(()) => {
                    if deferred_err.is_none() {
                        on_acked(chunk_len);
                    }
                }
                Err(e) => {
                    if deferred_err.is_none() {
                        deferred_err = Some(e);
                    }
                }
            }
        }

        if let Some(e) = deferred_err {
            return Err(SftpStreamError::Sftp(e));
        }
        Ok(SftpStreamOutcome::Completed)
    }

    pub fn write_file(&mut self, raw_path: &str, content: &[u8]) -> Result<(), SftpError> {
        let target = resolve_sftp_path(&self.home_dir, raw_path);
        let handle = self.open_file(&target, SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_TRUNC)?;

        let mut offset = 0u64;
        let mut write_err: Option<SftpError> = None;
        let mut in_flight: Vec<u32> = Vec::with_capacity(8);

        for chunk in content.chunks(SFTP_CHUNK_SIZE) {
            let id = self.alloc_id();
            let mut pkt = PacketBuf::new(SSH_FXP_WRITE);
            pkt.put_u32(id);
            pkt.put_bytes(&handle);
            pkt.put_u64(offset);
            pkt.put_bytes(chunk);
            if let Err(e) = self.send_packet_no_flush(&pkt) {
                write_err = Some(e);
                break;
            }
            offset += chunk.len() as u64;
            in_flight.push(id);

            if in_flight.len() >= 8 {
                if let Err(e) = self.flush_writer() {
                    write_err = Some(e);
                    break;
                }
                for req_id in in_flight.drain(..) {
                    if let Err(e) = self.expect_ok_status(req_id) {
                        write_err = Some(e);
                        break;
                    }
                }
                if write_err.is_some() {
                    break;
                }
            }
        }

        if write_err.is_none() && !in_flight.is_empty() {
            if let Err(e) = self.flush_writer() {
                write_err = Some(e);
            } else {
                for req_id in in_flight.drain(..) {
                    if let Err(e) = self.expect_ok_status(req_id) {
                        write_err = Some(e);
                        break;
                    }
                }
            }
        }

        let close_res = self.close_handle(&handle);
        if let Some(e) = write_err {
            return Err(e);
        }
        close_res
    }

    #[allow(dead_code)]
    pub fn write_chunk(&mut self, handle: &[u8], offset: u64, data: &[u8]) -> Result<(), SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_WRITE);
        pkt.put_u32(id);
        pkt.put_bytes(handle);
        pkt.put_u64(offset);
        pkt.put_bytes(data);
        self.send_packet(&pkt)?;
        self.expect_ok_status(id)
    }

    pub fn mkdir_once(&mut self, path: &str) -> Result<(), SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_MKDIR);
        pkt.put_u32(id);
        pkt.put_str(path);
        pkt.put_u32(0); // empty ATTRS flags
        self.send_packet(&pkt)?;
        self.expect_ok_status(id)
    }

    pub fn mkdir_p(&mut self, raw_path: &str) -> Result<(), SftpError> {
        let target = resolve_sftp_path(&self.home_dir, raw_path);
        match self.mkdir_once(&target) {
            Ok(()) => return Ok(()),
            Err(SftpError::Status { code: SSH_FX_NO_SUCH_FILE, .. }) => {}
            Err(SftpError::Status { .. }) => {
                // Check if directory already exists (matching `mkdir -p` semantics)
                if self.stat(&target, true).map(|a| a.is_dir()).unwrap_or(false) {
                    return Ok(());
                }
            }
            Err(e) => return Err(e),
        }

        // Create missing intermediate ancestors from root down
        let is_abs = target.starts_with('/');
        let mut cur = if is_abs {
            String::from("/")
        } else {
            String::new()
        };
        for seg in target.split('/').filter(|s| !s.is_empty()) {
            cur = if cur.is_empty() {
                seg.to_string()
            } else {
                join_sftp_path(&cur, seg)
            };
            if let Err(e) = self.mkdir_once(&cur) {
                if !self.stat(&cur, true).map(|a| a.is_dir()).unwrap_or(false) {
                    return Err(e);
                }
            }
        }
        Ok(())
    }

    pub fn create_file(&mut self, raw_path: &str) -> Result<(), SftpError> {
        let target = resolve_sftp_path(&self.home_dir, raw_path);
        let handle = self.open_file(&target, SSH_FXF_WRITE | SSH_FXF_CREAT)?;
        self.close_handle(&handle)
    }

    pub fn remove_file(&mut self, path: &str) -> Result<(), SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_REMOVE);
        pkt.put_u32(id);
        pkt.put_str(path);
        self.send_packet(&pkt)?;
        self.expect_ok_status(id)
    }

    pub fn rmdir(&mut self, path: &str) -> Result<(), SftpError> {
        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_RMDIR);
        pkt.put_u32(id);
        pkt.put_str(path);
        self.send_packet(&pkt)?;
        self.expect_ok_status(id)
    }

    /// Recursively deletes a file, symlink, or directory tree without ever following symlinks.
    pub fn delete_item(&mut self, raw_path: &str, is_dir: bool) -> Result<(), SftpError> {
        let target = resolve_sftp_path(&self.home_dir, raw_path);
        let attrs = self.stat(&target, false).ok();
        let actual_symlink = attrs.as_ref().map(|a| a.is_symlink()).unwrap_or(false);
        let actual_dir = !actual_symlink && attrs.as_ref().map(|a| a.is_dir()).unwrap_or(is_dir);

        if !actual_dir {
            return self.remove_file(&target);
        }

        self.delete_dir_recursive(&target, 0)
    }

    fn delete_dir_recursive(&mut self, dir: &str, depth: usize) -> Result<(), SftpError> {
        if depth > 64 {
            return Err(SftpError::Status {
                code: SSH_FX_OP_UNSUPPORTED,
                message: "Directory nesting depth exceeded safety limit (64)".into(),
            });
        }
        let entries = self.read_dir_entries(dir)?;
        for entry in entries {
            if entry.filename == "." || entry.filename == ".." {
                continue;
            }
            let child_path = join_sftp_path(dir, &entry.filename);
            let child_symlink = entry.attrs.is_symlink() || entry.longname.starts_with('l');
            let child_dir = !child_symlink && (entry.attrs.is_dir() || entry.longname.starts_with('d'));
            if child_dir {
                self.delete_dir_recursive(&child_path, depth + 1)?;
            } else {
                self.remove_file(&child_path)?;
            }
        }
        self.rmdir(dir)
    }

    pub fn rename_item(&mut self, raw_old: &str, raw_new: &str) -> Result<(), SftpError> {
        let old_path = resolve_sftp_path(&self.home_dir, raw_old);
        let new_path = resolve_sftp_path(&self.home_dir, raw_new);

        // Prefer OpenSSH `posix-rename@openssh.com` for atomic overwrite semantics when supported
        if self.has_posix_rename {
            let id = self.alloc_id();
            let mut pkt = PacketBuf::new(SSH_FXP_EXTENDED);
            pkt.put_u32(id);
            pkt.put_str("posix-rename@openssh.com");
            pkt.put_str(&old_path);
            pkt.put_str(&new_path);
            self.send_packet(&pkt)?;
            match self.expect_ok_status(id) {
                Ok(()) => return Ok(()),
                Err(SftpError::Status {
                    code: SSH_FX_OP_UNSUPPORTED,
                    ..
                }) => {}
                Err(e) => return Err(e),
            }
        }

        let id = self.alloc_id();
        let mut pkt = PacketBuf::new(SSH_FXP_RENAME);
        pkt.put_u32(id);
        pkt.put_str(&old_path);
        pkt.put_str(&new_path);
        self.send_packet(&pkt)?;
        match self.expect_ok_status(id) {
            Ok(()) => Ok(()),
            Err(SftpError::Status { code, message })
                if code != SSH_FX_NO_SUCH_FILE && code != SSH_FX_PERMISSION_DENIED =>
            {
                // Standard SFTP v3 RENAME rejects overwriting an existing destination file;
                // retry cleanly after removing an existing non-directory destination.
                if let Ok(dst_attrs) = self.stat(&new_path, false) {
                    if !dst_attrs.is_dir() {
                        let _ = self.remove_file(&new_path);
                        let id2 = self.alloc_id();
                        let mut pkt2 = PacketBuf::new(SSH_FXP_RENAME);
                        pkt2.put_u32(id2);
                        pkt2.put_str(&old_path);
                        pkt2.put_str(&new_path);
                        self.send_packet(&pkt2)?;
                        return self.expect_ok_status(id2);
                    }
                }
                Err(SftpError::Status { code, message })
            }
            Err(e) => Err(e),
        }
    }
}

// ---------------------------------------------------------------------------
// Live OpenSSH `ssh -T -s <target> sftp` Child Wrapper + Persistent Pool
// ---------------------------------------------------------------------------

pub struct LiveSftpChannel {
    pub wire: SftpWire<ChildStdout, ChildStdin>,
    child: Child,
    stderr_buf: Arc<Mutex<String>>,
    last_used: Instant,
}

impl LiveSftpChannel {
    pub fn connect(sess: &RemoteSessionConfig) -> Result<Self, SftpError> {
        let endpoint = crate::proxy_bridge::resolve_ssh_proxy_endpoint(sess)
            .map_err(SftpError::AuthOrNetwork)?;
        let host = endpoint.connect_host.as_str();
        let port = endpoint.connect_port;
        let username = sess.user.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let target = match username {
            Some(u) => format!("{}@{}", u, host),
            None => host.to_string(),
        };

        let has_hop_gateway = endpoint.effective_jump_host.is_some()
            || sess.proxy_command.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false);
        let connect_timeout_secs = if has_hop_gateway { 30 } else { 10 };

        let mut cmd = Command::new(crate::resolve_ssh_binary());
        cmd.args(["-p", &port.to_string()]);
        for arg in remote::build_common_ssh_transport_args(&remote::SshTransportOptions {
            connect_timeout_secs,
            server_alive_interval_secs: 30,
            server_alive_count_max: Some(3),
            num_password_prompts: 1,
            log_level_error: true,
            batch_mode_no: true,
            low_delay_qos: false,
            disable_compression: false,
            canonicalize_hostname_no: true,
            check_host_ip_no: true,
            tcp_keepalive: false,
            algorithms: sess.ssh_algorithms.as_deref(),
        }) {
            cmd.arg(arg);
        }
        cmd.args(["-T", "-s"]);
        for extra in &endpoint.extra_ssh_args {
            cmd.arg(extra);
        }
        for pj_arg in remote::build_proxy_jump_or_command_args(
            sess,
            endpoint.effective_jump_host.as_deref(),
            endpoint.uses_proxy_bridge,
        ) {
            cmd.arg(pj_arg);
        }

        let has_pass = sess.password.as_deref().filter(|p| !p.is_empty()).is_some();
        if let Some(key) = sess.key_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let expanded_key = crate::vault::expand_portable_key_path(key);
            cmd.args([
                "-i",
                &expanded_key,
                "-o",
                "IdentitiesOnly=yes",
                "-o",
                "PreferredAuthentications=publickey,keyboard-interactive,password",
            ]);
        } else if has_pass && endpoint.effective_jump_host.is_none() {
            cmd.args([
                "-o",
                "PubkeyAuthentication=no",
                "-o",
                "PreferredAuthentications=keyboard-interactive,password",
            ]);
        }

        let mut temp_askpass: Option<PathBuf> = None;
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
                "sftp_v3",
            ) {
                cmd.env("SSH_ASKPASS", &script_path);
                cmd.env("AITERMINAL_ASKPASS_DIR", &auth_dir);
                cmd.env("SSH_ASKPASS_REQUIRE", "force");
                cmd.env("DISPLAY", "1");
                temp_askpass = Some(auth_dir);
            }
        }

        cmd.arg(&target);
        cmd.arg("sftp");

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        cmd.stdin(Stdio::piped());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| {
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            SftpError::Transport(format!("Failed to spawn SSH SFTP subsystem: {}", e))
        })?;

        let stdin = child.stdin.take().ok_or_else(|| {
            let _ = child.kill();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            SftpError::Transport("Failed to open SFTP stdin pipe".into())
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            let _ = child.kill();
            if let Some(ref p) = temp_askpass {
                let _ = std::fs::remove_dir_all(p);
            }
            SftpError::Transport("Failed to open SFTP stdout pipe".into())
        })?;
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let stderr_handle = child.stderr.take().map(|mut err_pipe| {
            let buf_clone = Arc::clone(&stderr_buf);
            std::thread::spawn(move || {
                let mut tmp = [0u8; 2048];
                while let Ok(n) = err_pipe.read(&mut tmp) {
                    if n == 0 {
                        break;
                    }
                    let chunk = String::from_utf8_lossy(&tmp[..n]);
                    let mut g = buf_clone.lock().unwrap_or_else(|e| e.into_inner());
                    if g.len() < 8192 {
                        g.push_str(&chunk);
                    }
                }
            })
        });

        // Guard handshake with a bounded watchdog so stalled TCP/firewall hosts never block forever
        // (15s for direct hosts, 35s for ProxyJump / ProxyCommand multi-hop hosts).
        let child_pid = child.id();
        let handshake_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done_clone = Arc::clone(&handshake_done);
        let watchdog_ticks = if has_hop_gateway { 350 } else { 150 };
        std::thread::spawn(move || {
            for _ in 0..watchdog_ticks {
                if done_clone.load(std::sync::atomic::Ordering::SeqCst) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            if !done_clone.load(std::sync::atomic::Ordering::SeqCst) {
                kill_pid_force(child_pid);
            }
        });

        let wire_res = SftpWire::handshake(stdout, stdin);
        handshake_done.store(true, std::sync::atomic::Ordering::SeqCst);

        // Immediately delete temporary askpass credentials now that SSH auth has completed
        if let Some(ref p) = temp_askpass {
            let _ = std::fs::remove_dir_all(p);
        }

        match wire_res {
            Ok(wire) => Ok(Self {
                wire,
                child,
                stderr_buf,
                last_used: Instant::now(),
            }),
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                // Deterministically flush OpenSSH stderr before classifying (eliminates 30ms race)
                if let Some(h) = stderr_handle {
                    let _ = h.join();
                }
                let stderr_text = stderr_buf
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .trim()
                    .to_string();
                Err(classify_connect_error(&stderr_text, err))
            }
        }
    }

    pub fn kill_now(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    pub fn stderr_snapshot(&self) -> String {
        self.stderr_buf
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .trim()
            .to_string()
    }
}

impl Drop for LiveSftpChannel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn kill_pid_force(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000)
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .output();
    }
}

/// Classifies an SFTP connection failure into `SubsystemUnavailable` (safe to fall back to
/// `ssh -T` shell), `AuthOrNetwork` (do not waste time retrying shell auth), or retryable `Transport`.
pub fn classify_connect_error(stderr: &str, wire_err: SftpError) -> SftpError {
    let lower = stderr.to_ascii_lowercase();
    // Transient sshd MaxStartups / TCP reset / banner-exchange bursts MUST be classified as
    // retryable Transport so `with_pooled_channel` retries cleanly instead of failing or
    // permanently blacklisting SFTP for the session.
    if lower.contains("kex_exchange_identification")
        || lower.contains("connection reset")
        || lower.contains("connection closed by remote host")
        || lower.contains("connection closed by")
        || lower.contains("banner exchange")
        || lower.contains("broken pipe")
        || lower.contains("read from socket failed")
        || lower.contains("connection timed out")
        || lower.contains("operation timed out")
    {
        return SftpError::Transport(stderr.to_string());
    }
    if lower.contains("permission denied")
        || lower.contains("authentication failed")
        || lower.contains("too many authentication failures")
        || lower.contains("no more authentication methods")
        || lower.contains("connection refused")
        || lower.contains("could not resolve hostname")
        || lower.contains("host key verification failed")
    {
        return SftpError::AuthOrNetwork(stderr.to_string());
    }
    if lower.contains("subsystem request failed")
        || lower.contains("sftp-server")
        || lower.contains("no such file or directory")
        || lower.contains("not allowed")
        || lower.contains("exec request failed")
        || matches!(wire_err, SftpError::SubsystemUnavailable(_))
    {
        return SftpError::SubsystemUnavailable(if stderr.is_empty() {
            wire_err.to_string()
        } else {
            stderr.to_string()
        });
    }
    // Empty stderr EOF during concurrent SSH startup is typically a transient MaxStartups drop;
    // keep it retryable as Transport rather than permanently blacklisting SFTP.
    SftpError::Transport(if stderr.is_empty() {
        wire_err.to_string()
    } else {
        stderr.to_string()
    })
}

// ---------------------------------------------------------------------------
// Global Persistent Channel Pool (`SFTP_POOL`)
// ---------------------------------------------------------------------------

struct PooledChannelSlot {
    fingerprint: String,
    channel: Arc<Mutex<Option<LiveSftpChannel>>>,
}

static SFTP_POOL: Mutex<Option<HashMap<String, PooledChannelSlot>>> = Mutex::new(None);
static SFTP_SUBSYSTEM_UNAVAILABLE: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// Lightweight non-cryptographic hash used strictly to detect credential/config changes in
/// `session_fingerprint` without storing plaintext secrets in memory.
fn fnv1a_64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn session_fingerprint(sess: &RemoteSessionConfig) -> String {
    let pass_tag = sess
        .password
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(|p| format!("{:016x}", fnv1a_64(p)))
        .unwrap_or_default();
    let proxy_pass_tag = sess
        .proxy_password
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(|p| format!("{:016x}", fnv1a_64(p)))
        .unwrap_or_default();
    let jump_pass_tag = sess
        .jump_host_password
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(|p| format!("{:016x}", fnv1a_64(p)))
        .unwrap_or_default();
    format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        sess.host.as_deref().unwrap_or(""),
        sess.port.unwrap_or(22),
        sess.user.as_deref().unwrap_or(""),
        sess.key_path.as_deref().unwrap_or(""),
        sess.managed_key_id.as_deref().unwrap_or(""),
        sess.jump_host.as_deref().unwrap_or(""),
        sess.jump_host_key_path.as_deref().unwrap_or(""),
        jump_pass_tag,
        sess.proxy_command.as_deref().unwrap_or(""),
        sess.proxy_type.as_deref().unwrap_or(""),
        sess.proxy_host.as_deref().unwrap_or(""),
        sess.proxy_port.unwrap_or(0),
        sess.proxy_user.as_deref().unwrap_or(""),
        proxy_pass_tag,
        pass_tag,
    )
}

pub fn clear_subsystem_unavailable(session_id: &str) {
    let mut guard = SFTP_SUBSYSTEM_UNAVAILABLE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(set) = guard.as_mut() {
        set.remove(session_id);
    }
}

pub fn is_subsystem_marked_unavailable(session_id: &str) -> bool {
    let guard = SFTP_SUBSYSTEM_UNAVAILABLE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard
        .as_ref()
        .map(|set| set.contains(session_id))
        .unwrap_or(false)
}

pub fn mark_subsystem_unavailable(session_id: &str) {
    let mut guard = SFTP_SUBSYSTEM_UNAVAILABLE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard
        .get_or_insert_with(HashSet::new)
        .insert(session_id.to_string());
}

/// Returns `true` when `SFTP_POOL` already holds a live, matching channel for `sess`.
/// Callers use this to avoid waiting for a fresh TOTP time-step when an authenticated persistent
/// SFTP channel is already open and reusable.
pub fn has_alive_pooled_channel(sess: &RemoteSessionConfig) -> bool {
    let fp = session_fingerprint(sess);
    let slot_arc = {
        let guard = SFTP_POOL.lock().unwrap_or_else(|e| e.into_inner());
        let Some(slot) = guard.as_ref().and_then(|map| map.get(&sess.id)) else {
            return false;
        };
        if slot.fingerprint != fp {
            return false;
        }
        Arc::clone(&slot.channel)
    };
    match slot_arc.try_lock() {
        Ok(mut ch_guard) => {
            if let Some(ref mut ch) = *ch_guard {
                ch.last_used.elapsed() <= SFTP_POOL_IDLE_TTL
                    && ch.child.try_wait().ok().flatten().is_none()
            } else {
                false
            }
        }
        Err(std::sync::TryLockError::WouldBlock) => true,
        Err(std::sync::TryLockError::Poisoned(_)) => false,
    }
}

pub fn close_session_channel(session_id: &str) {
    {
        let mut guard = SFTP_POOL.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_mut() {
            if let Some(slot) = map.remove(session_id) {
                let mut ch = slot.channel.lock().unwrap_or_else(|e| e.into_inner());
                let _ = ch.take();
            }
        }
    }
    {
        let mut guard = SFTP_SUBSYSTEM_UNAVAILABLE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(set) = guard.as_mut() {
            set.remove(session_id);
        }
    }
}

pub fn close_all_channels() {
    let slots: Vec<PooledChannelSlot> = {
        let mut guard = SFTP_POOL.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_mut()
            .map(|m| m.drain().map(|(_, v)| v).collect())
            .unwrap_or_default()
    };
    for slot in slots {
        let mut ch = slot.channel.lock().unwrap_or_else(|e| e.into_inner());
        let _ = ch.take();
    }
    let mut guard = SFTP_SUBSYSTEM_UNAVAILABLE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(set) = guard.as_mut() {
        set.clear();
    }
}

/// Runs an SFTP v3 operation against the session's persistent pooled channel, automatically
/// reconnecting once if the cached TCP/SSH pipe expired or dropped.
pub fn with_pooled_channel<T, F>(sess: &RemoteSessionConfig, mut op: F) -> Result<T, SftpError>
where
    F: FnMut(&mut SftpWire<ChildStdout, ChildStdin>) -> Result<T, SftpError>,
{
    let fp = session_fingerprint(sess);
    let (slot_arc, fingerprint_changed): (Arc<Mutex<Option<LiveSftpChannel>>>, bool) = {
        let mut pool_guard = SFTP_POOL.lock().unwrap_or_else(|e| e.into_inner());
        let map = pool_guard.get_or_insert_with(HashMap::new);
        let replace = map
            .get(&sess.id)
            .map(|s| s.fingerprint != fp)
            .unwrap_or(true);
        if replace {
            if let Some(old) = map.remove(&sess.id) {
                let mut ch = old.channel.lock().unwrap_or_else(|e| e.into_inner());
                let _ = ch.take();
            }
            let arc = Arc::new(Mutex::new(None));
            map.insert(
                sess.id.clone(),
                PooledChannelSlot {
                    fingerprint: fp,
                    channel: Arc::clone(&arc),
                },
            );
            (arc, true)
        } else {
            (Arc::clone(&map[&sess.id].channel), false)
        }
    };

    if fingerprint_changed {
        // Credentials or connection config changed (e.g. interactive password arrived):
        // never let an earlier pre-auth failure permanently block SFTP for this session.
        clear_subsystem_unavailable(&sess.id);
    } else if is_subsystem_marked_unavailable(&sess.id) {
        return Err(SftpError::SubsystemUnavailable(
            "Cached SFTP subsystem unavailable for session".into(),
        ));
    }

    let mut ch_guard = slot_arc.lock().unwrap_or_else(|e| e.into_inner());
    for attempt in 0..3 {
        // Evict stale idle channels or already-exited SSH child processes before use
        if let Some(ref mut ch) = *ch_guard {
            if ch.last_used.elapsed() > SFTP_POOL_IDLE_TTL
                || ch.child.try_wait().ok().flatten().is_some()
            {
                let _ = ch_guard.take();
            }
        }
        if ch_guard.is_none() {
            match LiveSftpChannel::connect(sess) {
                Ok(ch) => {
                    *ch_guard = Some(ch);
                }
                Err(e) if e.is_transport() && attempt < 2 && !remote::session_config_uses_2fa(sess) => {
                    // Transient sshd MaxStartups / TCP reset burst right after SSH login:
                    // back off briefly and retry connect cleanly before surfacing an error.
                    // Never blindly retry on 2FA hosts with the same consumed TOTP code.
                    std::thread::sleep(Duration::from_millis(if attempt == 0 { 300 } else { 700 }));
                    continue;
                }
                Err(e) => {
                    if e.should_fallback_to_shell() {
                        mark_subsystem_unavailable(&sess.id);
                    }
                    return Err(e);
                }
            }
        }
        let Some(ch) = ch_guard.as_mut() else {
            continue;
        };
        match op(&mut ch.wire) {
            Ok(val) => {
                ch.last_used = Instant::now();
                return Ok(val);
            }
            Err(err) if err.is_transport() && attempt < 2 => {
                // Broken pipe / server idle timeout: discard dead channel and reconnect cleanly
                let _ = ch_guard.take();
                if attempt > 0 {
                    std::thread::sleep(Duration::from_millis(300));
                }
                continue;
            }
            Err(err) => {
                if err.is_transport() {
                    let _ = ch_guard.take();
                }
                return Err(err);
            }
        }
    }

    Err(SftpError::Transport(
        "SFTP channel reconnect attempts exhausted".into(),
    ))
}

// ---------------------------------------------------------------------------
// Unit Tests (Wire Protocol, Path Resolution, Mode Formatting, Full Loopback)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    struct SharedPipe {
        buf: Arc<Mutex<VecDeque<u8>>>,
    }

    impl Read for SharedPipe {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            let mut g = self.buf.lock().unwrap();
            let n = out.len().min(g.len());
            for slot in out.iter_mut().take(n) {
                *slot = g.pop_front().unwrap();
            }
            Ok(n)
        }
    }

    impl Write for SharedPipe {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            let mut g = self.buf.lock().unwrap();
            g.extend(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn push_raw_packet(q: &Arc<Mutex<VecDeque<u8>>>, pkt: &PacketBuf) {
        let mut g = q.lock().unwrap();
        g.extend((pkt.data.len() as u32).to_be_bytes());
        g.extend(&pkt.data);
    }

    #[test]
    fn posix_mode_and_longname_metadata_formatting() {
        assert_eq!(format_posix_mode(0o040755), "drwxr-xr-x");
        assert_eq!(format_posix_mode(0o100644), "-rw-r--r--");
        assert_eq!(format_posix_mode(0o120777), "lrwxrwxrwx");
        assert_eq!(format_posix_mode(0o104755), "-rwsr-xr-x");
        assert_eq!(format_posix_mode(0o041777), "drwxrwxrwt");

        let attrs = SftpAttrs {
            size: Some(4096),
            uid: Some(0),
            gid: Some(0),
            permissions: Some(0o040755),
            atime: Some(1_700_000_000),
            mtime: Some(1_700_000_000),
        };
        let (perm, owner, group, mstr) = parse_longname_metadata(
            "drwxr-xr-x    4 root     wheel        4096 Dec  6 09:00 etc",
            &attrs,
        );
        assert_eq!(perm, "drwxr-xr-x");
        assert_eq!(owner, "root");
        assert_eq!(group, "wheel");
        assert_eq!(mstr.as_deref(), Some("Dec 6 09:00"));
    }

    #[test]
    fn path_resolution_and_join_handles_home_and_chroot_root() {
        assert_eq!(resolve_sftp_path("/home/ops", "~"), "/home/ops");
        assert_eq!(resolve_sftp_path("/home/ops", "~/logs/app.log"), "/home/ops/logs/app.log");
        assert_eq!(resolve_sftp_path("/", "~"), "/");
        assert_eq!(resolve_sftp_path("/", "~/upload"), "/upload");
        assert_eq!(resolve_sftp_path("/home/ops", "/etc/nginx"), "/etc/nginx");
        assert_eq!(join_sftp_path("/", "var"), "/var");
        assert_eq!(join_sftp_path("/var/", "log"), "/var/log");
    }

    #[test]
    fn classify_connect_error_distinguishes_auth_from_missing_subsystem() {
        assert!(matches!(
            classify_connect_error(
                "Permission denied (publickey,password).",
                SftpError::Transport("eof".into())
            ),
            SftpError::AuthOrNetwork(_)
        ));
        assert!(
            classify_connect_error(
                "subsystem request failed on channel 0",
                SftpError::Transport("eof".into())
            )
            .should_fallback_to_shell()
        );
        assert!(
            classify_connect_error("", SftpError::SubsystemUnavailable("bad len".into()))
                .should_fallback_to_shell()
        );
        // Transient sshd MaxStartups / TCP reset / empty-stderr EOF MUST be retryable Transport,
        // NEVER permanent SubsystemUnavailable or non-retryable AuthOrNetwork.
        assert!(classify_connect_error(
            "kex_exchange_identification: Connection closed by remote host",
            SftpError::Transport("eof".into())
        )
        .is_transport());
        assert!(classify_connect_error(
            "ssh: connect to host 10.0.2.200 port 22: Connection timed out",
            SftpError::Transport("eof".into())
        )
        .is_transport());
        assert!(classify_connect_error("", SftpError::Transport("eof".into())).is_transport());
    }

    #[test]
    fn sftp_wire_handshake_list_and_read_file_roundtrip() {
        let s2c = Arc::new(Mutex::new(VecDeque::new()));
        let c2s = Arc::new(Mutex::new(VecDeque::new()));

        // 1. Preload SSH_FXP_VERSION (v3 + posix-rename@openssh.com)
        let mut p_ver = PacketBuf::new(SSH_FXP_VERSION);
        p_ver.put_u32(3);
        p_ver.put_str("posix-rename@openssh.com");
        p_ver.put_str("1");
        push_raw_packet(&s2c, &p_ver);

        // 2. Preload REALPATH(".") -> "/srv/chroot" (req id 1)
        let mut p_rp1 = PacketBuf::new(SSH_FXP_NAME);
        p_rp1.put_u32(1);
        p_rp1.put_u32(1);
        p_rp1.put_str("/srv/chroot");
        p_rp1.put_str("/srv/chroot");
        p_rp1.put_u32(0);
        push_raw_packet(&s2c, &p_rp1);

        let mut wire = SftpWire::handshake(
            SharedPipe { buf: Arc::clone(&s2c) },
            SharedPipe { buf: Arc::clone(&c2s) },
        )
        .expect("handshake ok");
        assert_eq!(wire.server_version, 3);
        assert!(wire.has_posix_rename);
        assert_eq!(wire.home_dir, "/srv/chroot");

        // 3. Preload list_dir("~"): REALPATH (id 2), OPENDIR (id 3), READDIR (id 4), READDIR EOF (id 5), CLOSE (id 6)
        let mut p_rp2 = PacketBuf::new(SSH_FXP_NAME);
        p_rp2.put_u32(2);
        p_rp2.put_u32(1);
        p_rp2.put_str("/srv/chroot");
        p_rp2.put_str("/srv/chroot");
        p_rp2.put_u32(0);
        push_raw_packet(&s2c, &p_rp2);

        let mut p_h = PacketBuf::new(SSH_FXP_HANDLE);
        p_h.put_u32(3);
        p_h.put_bytes(b"dir0");
        push_raw_packet(&s2c, &p_h);

        let mut p_rd = PacketBuf::new(SSH_FXP_NAME);
        p_rd.put_u32(4);
        p_rd.put_u32(2);
        // Entry 1: file
        p_rd.put_str("nginx.conf");
        p_rd.put_str("-rw-r--r-- 1 www-data www-data 128 Dec 6 10:00 nginx.conf");
        p_rd.put_u32(SSH_FILEXFER_ATTR_SIZE | SSH_FILEXFER_ATTR_PERMISSIONS | SSH_FILEXFER_ATTR_ACMODTIME);
        p_rd.put_u64(128);
        p_rd.put_u32(0o100644);
        p_rd.put_u32(1_700_000_000);
        p_rd.put_u32(1_700_000_100);
        // Entry 2: subdir
        p_rd.put_str("conf.d");
        p_rd.put_str("drwxr-xr-x 2 root root 4096 Dec 6 10:00 conf.d");
        p_rd.put_u32(SSH_FILEXFER_ATTR_SIZE | SSH_FILEXFER_ATTR_PERMISSIONS);
        p_rd.put_u64(4096);
        p_rd.put_u32(0o040755);
        push_raw_packet(&s2c, &p_rd);

        let mut p_eof = PacketBuf::new(SSH_FXP_STATUS);
        p_eof.put_u32(5);
        p_eof.put_u32(SSH_FX_EOF);
        p_eof.put_str("EOF");
        push_raw_packet(&s2c, &p_eof);

        let mut p_close = PacketBuf::new(SSH_FXP_STATUS);
        p_close.put_u32(6);
        p_close.put_u32(SSH_FX_OK);
        p_close.put_str("OK");
        push_raw_packet(&s2c, &p_close);

        let dir_res = wire.list_dir("~").expect("list_dir ok");
        assert_eq!(dir_res.current_path, "/srv/chroot");
        assert_eq!(dir_res.items.len(), 2);
        // Directories must sort first
        assert_eq!(dir_res.items[0].name, "conf.d");
        assert!(dir_res.items[0].is_dir);
        assert_eq!(dir_res.items[0].owner, "root");
        assert_eq!(dir_res.items[1].name, "nginx.conf");
        assert!(!dir_res.items[1].is_dir);
        assert_eq!(dir_res.items[1].size, 128);
        assert_eq!(dir_res.items[1].owner, "www-data");
    }

    #[test]
    fn sftp_wire_rejects_ascii_banner_without_oom() {
        let s2c = Arc::new(Mutex::new(VecDeque::from(b"Welcome to Bastion\r\n".to_vec())));
        let c2s = Arc::new(Mutex::new(VecDeque::new()));
        let res = SftpWire::handshake(
            SharedPipe { buf: s2c },
            SharedPipe { buf: c2s },
        );
        assert!(res.is_err());
        assert!(res.err().unwrap().should_fallback_to_shell());
    }

    struct MockSftpServerState {
        file_data: Vec<u8>,
        written: BTreeMap<u64, Vec<u8>>,
        max_read_len: usize,
        reverse_batches: bool,
        max_batch_in_flight: usize,
        c2s: Vec<u8>,
        s2c: VecDeque<u8>,
    }

    impl MockSftpServerState {
        fn process_flushed_requests(&mut self) {
            let mut responses: Vec<PacketBuf> = Vec::new();
            let mut batch_count = 0usize;

            while self.c2s.len() >= 4 {
                let len = u32::from_be_bytes([
                    self.c2s[0],
                    self.c2s[1],
                    self.c2s[2],
                    self.c2s[3],
                ]) as usize;
                if self.c2s.len() < 4 + len {
                    break;
                }
                let payload = self.c2s[4..4 + len].to_vec();
                self.c2s.drain(..4 + len);

                let mut pr = PacketReader::new(&payload);
                let ptype = pr.get_u8().unwrap();
                match ptype {
                    SSH_FXP_INIT => {
                        let mut p = PacketBuf::new(SSH_FXP_VERSION);
                        p.put_u32(3);
                        responses.push(p);
                    }
                    SSH_FXP_REALPATH => {
                        let rid = pr.get_u32().unwrap();
                        let mut p = PacketBuf::new(SSH_FXP_NAME);
                        p.put_u32(rid);
                        p.put_u32(1);
                        p.put_str("/srv");
                        p.put_str("/srv");
                        p.put_u32(0);
                        responses.push(p);
                    }
                    SSH_FXP_READ => {
                        batch_count += 1;
                        let rid = pr.get_u32().unwrap();
                        let _handle = pr.get_bytes().unwrap();
                        let offset = pr.get_u64().unwrap() as usize;
                        let req_len = pr.get_u32().unwrap() as usize;
                        if offset >= self.file_data.len() {
                            let mut p = PacketBuf::new(SSH_FXP_STATUS);
                            p.put_u32(rid);
                            p.put_u32(SSH_FX_EOF);
                            p.put_str("EOF");
                            responses.push(p);
                        } else {
                            let cap = req_len.min(self.max_read_len);
                            let end = (offset + cap).min(self.file_data.len());
                            let mut p = PacketBuf::new(SSH_FXP_DATA);
                            p.put_u32(rid);
                            p.put_bytes(&self.file_data[offset..end]);
                            responses.push(p);
                        }
                    }
                    SSH_FXP_WRITE => {
                        batch_count += 1;
                        let rid = pr.get_u32().unwrap();
                        let _handle = pr.get_bytes().unwrap();
                        let offset = pr.get_u64().unwrap();
                        let data = pr.get_bytes().unwrap().to_vec();
                        self.written.insert(offset, data);
                        let mut p = PacketBuf::new(SSH_FXP_STATUS);
                        p.put_u32(rid);
                        p.put_u32(SSH_FX_OK);
                        p.put_str("OK");
                        responses.push(p);
                    }
                    SSH_FXP_CLOSE => {
                        let rid = pr.get_u32().unwrap();
                        let mut p = PacketBuf::new(SSH_FXP_STATUS);
                        p.put_u32(rid);
                        p.put_u32(SSH_FX_OK);
                        p.put_str("OK");
                        responses.push(p);
                    }
                    other => panic!("Unexpected mock SFTP packet type {}", other),
                }
            }

            self.max_batch_in_flight = self.max_batch_in_flight.max(batch_count);
            if self.reverse_batches && responses.len() > 1 {
                responses.reverse();
            }
            for pkt in responses {
                self.s2c.extend((pkt.data.len() as u32).to_be_bytes());
                self.s2c.extend(&pkt.data);
            }
        }
    }

    #[derive(Clone)]
    struct MockSftpPipe {
        state: Arc<Mutex<MockSftpServerState>>,
    }

    impl Read for MockSftpPipe {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            let mut st = self.state.lock().unwrap();
            let n = out.len().min(st.s2c.len());
            for slot in out.iter_mut().take(n) {
                *slot = st.s2c.pop_front().unwrap();
            }
            Ok(n)
        }
    }

    impl Write for MockSftpPipe {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            let mut st = self.state.lock().unwrap();
            st.c2s.extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            let mut st = self.state.lock().unwrap();
            st.process_flushed_requests();
            Ok(())
        }
    }

    fn make_mock_wire(
        file_data: Vec<u8>,
        max_read_len: usize,
        reverse_batches: bool,
    ) -> (SftpWire<MockSftpPipe, MockSftpPipe>, Arc<Mutex<MockSftpServerState>>) {
        let state = Arc::new(Mutex::new(MockSftpServerState {
            file_data,
            written: BTreeMap::new(),
            max_read_len,
            reverse_batches,
            max_batch_in_flight: 0,
            c2s: Vec::new(),
            s2c: VecDeque::new(),
        }));
        let r = MockSftpPipe { state: Arc::clone(&state) };
        let w = MockSftpPipe { state: Arc::clone(&state) };
        let wire = SftpWire::handshake(r, w).expect("mock handshake ok");
        (wire, state)
    }

    #[test]
    fn pipelined_read_handles_8_deep_window_and_out_of_order_replies() {
        // 330 KiB + 777 bytes (~11 full 32 KiB chunks)
        let payload: Vec<u8> = (0..(330 * 1024 + 777)).map(|i| (i * 31 % 251) as u8).collect();
        let (mut wire, state) = make_mock_wire(payload.clone(), SFTP_CHUNK_SIZE, true);

        let mut received = Vec::new();
        let outcome = wire
            .stream_read_pipelined(
                b"fh1",
                0,
                None,
                Some(payload.len() as u64),
                None,
                None,
                |chunk| {
                    received.extend_from_slice(chunk);
                    Ok(())
                },
            )
            .expect("pipelined read ok");

        assert_eq!(outcome, SftpStreamOutcome::Completed);
        assert_eq!(received, payload);
        assert_eq!(state.lock().unwrap().max_batch_in_flight, SFTP_PIPELINE_DEPTH);
        // Wire must remain 100% synchronized so subsequent CLOSE succeeds cleanly.
        wire.close_handle(b"fh1").expect("close after pipelined read");
    }

    #[test]
    fn pipelined_read_recovers_gaps_when_server_caps_reads_below_32k() {
        // Server caps every SSH_FXP_READ reply to 16 KiB while client initially requests 32 KiB.
        let payload: Vec<u8> = (0..(100 * 1024 + 513)).map(|i| (i * 17 % 239) as u8).collect();
        let (mut wire, _state) = make_mock_wire(payload.clone(), 16 * 1024, true);

        let mut received = Vec::new();
        let outcome = wire
            .stream_read_pipelined(
                b"fh_short",
                0,
                None,
                Some(payload.len() as u64),
                None,
                None,
                |chunk| {
                    received.extend_from_slice(chunk);
                    Ok(())
                },
            )
            .expect("short-read recovery ok");

        assert_eq!(outcome, SftpStreamOutcome::Completed);
        assert_eq!(received.len(), payload.len());
        assert_eq!(received, payload);
        wire.close_handle(b"fh_short").expect("close after short-read recovery");
    }

    #[test]
    fn pipelined_write_handles_8_deep_window_out_of_order_and_zero_byte_files() {
        let payload: Vec<u8> = (0..(310 * 1024 + 123)).map(|i| (i * 13 % 251) as u8).collect();
        let (mut wire, state) = make_mock_wire(Vec::new(), SFTP_CHUNK_SIZE, true);

        let mut acked_total = 0u64;
        let outcome = wire
            .stream_write_pipelined(
                b"wh1",
                0,
                std::io::Cursor::new(&payload),
                None,
                None,
                |n| acked_total += n,
            )
            .expect("pipelined write ok");

        assert_eq!(outcome, SftpStreamOutcome::Completed);
        assert_eq!(acked_total, payload.len() as u64);
        assert_eq!(state.lock().unwrap().max_batch_in_flight, SFTP_PIPELINE_DEPTH);

        // Reassemble written chunks in offset order and verify byte-for-byte equality.
        let mut reassembled = Vec::new();
        for (off, bytes) in &state.lock().unwrap().written {
            assert_eq!(*off as usize, reassembled.len());
            reassembled.extend_from_slice(bytes);
        }
        assert_eq!(reassembled, payload);
        wire.close_handle(b"wh1").expect("close after pipelined write");

        // Zero-byte file write must complete cleanly without error.
        let mut zero_acked = 0u64;
        let zero_outcome = wire
            .stream_write_pipelined(
                b"wh_zero",
                0,
                std::io::Cursor::new(&[] as &[u8]),
                None,
                None,
                |n| zero_acked += n,
            )
            .expect("zero-byte write ok");
        assert_eq!(zero_outcome, SftpStreamOutcome::Completed);
        assert_eq!(zero_acked, 0);
    }

    #[test]
    fn pipelined_transfers_honor_cancellation_flag_promptly() {
        let payload: Vec<u8> = vec![0xAB; 512 * 1024];
        let (mut wire, _state) = make_mock_wire(payload, SFTP_CHUNK_SIZE, false);
        let cancel = AtomicBool::new(false);
        let mut chunks_seen = 0usize;

        let outcome = wire
            .stream_read_pipelined(
                b"fh_cancel",
                0,
                None,
                None,
                Some(&cancel),
                None,
                |_chunk| {
                    chunks_seen += 1;
                    if chunks_seen >= 2 {
                        cancel.store(true, Ordering::SeqCst);
                    }
                    Ok(())
                },
            )
            .expect("cancel returns Ok(Cancelled)");

        assert_eq!(outcome, SftpStreamOutcome::Cancelled);
        assert!(chunks_seen >= 2 && chunks_seen < 16);
    }

    #[test]
    fn session_fingerprint_tracks_credentials_without_leaking_plaintext() {
        let mut sess = RemoteSessionConfig {
            id: "sftp-fp-test".to_string(),
            name: "test-host".to_string(),
            session_type: "ssh".to_string(),
            host: Some("10.0.2.200".to_string()),
            port: Some(22),
            user: Some("root".to_string()),
            ..Default::default()
        };
        let fp_no_creds = session_fingerprint(&sess);

        sess.password = Some("UltraSecretPass!99".to_string());
        let fp_with_pass = session_fingerprint(&sess);
        assert_ne!(fp_no_creds, fp_with_pass);
        assert!(
            !fp_with_pass.contains("UltraSecretPass!99"),
            "fingerprint must never contain plaintext passwords"
        );

        sess.managed_key_id = Some("vault-key-01".to_string());
        let fp_with_key = session_fingerprint(&sess);
        assert_ne!(fp_with_pass, fp_with_key);

        sess.proxy_type = Some("socks5".to_string());
        sess.proxy_host = Some("127.0.0.1".to_string());
        sess.proxy_port = Some(7890);
        sess.proxy_password = Some("ProxySecret#42".to_string());
        let fp_with_proxy = session_fingerprint(&sess);
        assert_ne!(fp_with_key, fp_with_proxy);
        assert!(
            !fp_with_proxy.contains("ProxySecret#42"),
            "fingerprint must never contain plaintext proxy passwords"
        );
    }
}
