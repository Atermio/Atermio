use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use flate2::{Decompress, FlushDecompress};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::remote;

// ============================================================================
// Pure-Rust FIPS 46-3 DES Block Cipher (for RFC 6143 §7.2.2 VNC Authentication)
// ============================================================================

const DES_IP: [u8; 64] = [
    58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4,
    62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
    57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
    61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];

const DES_FP: [u8; 64] = [
    40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31,
    38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
    36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
    34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];

const DES_E: [u8; 48] = [
    32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9,
    8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
    16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25,
    24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];

const DES_P: [u8; 32] = [
    16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10,
    2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
];

const DES_PC1: [u8; 56] = [
    57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18,
    10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
    63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22,
    14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];

const DES_PC2: [u8; 48] = [
    14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10,
    23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
    41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48,
    44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];

const DES_SHIFTS: [u8; 16] = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

const DES_SBOX: [[[u8; 16]; 4]; 8] = [
    [
        [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7],
        [0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8],
        [4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0],
        [15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
    ],
    [
        [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10],
        [3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5],
        [0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15],
        [13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
    ],
    [
        [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8],
        [13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1],
        [13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7],
        [1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
    ],
    [
        [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15],
        [13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9],
        [10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4],
        [3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
    ],
    [
        [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9],
        [14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6],
        [4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14],
        [11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
    ],
    [
        [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11],
        [10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8],
        [9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6],
        [4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
    ],
    [
        [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1],
        [13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6],
        [1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2],
        [6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
    ],
    [
        [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7],
        [1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2],
        [7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8],
        [2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
    ],
];

fn permute_bits(src: u64, src_bits: u8, table: &[u8]) -> u64 {
    let mut out = 0u64;
    for &pos in table {
        out <<= 1;
        let shift = src_bits - pos;
        out |= (src >> shift) & 1;
    }
    out
}

pub fn des_encrypt_block(key_bytes: [u8; 8], block_bytes: [u8; 8]) -> [u8; 8] {
    let key = u64::from_be_bytes(key_bytes);
    let block = u64::from_be_bytes(block_bytes);

    let key56 = permute_bits(key, 64, &DES_PC1);
    let mut c = ((key56 >> 28) & 0x0FFF_FFFF) as u32;
    let mut d = (key56 & 0x0FFF_FFFF) as u32;

    let mut subkeys = [0u64; 16];
    for i in 0..16 {
        let s = DES_SHIFTS[i] as u32;
        c = ((c << s) | (c >> (28 - s))) & 0x0FFF_FFFF;
        d = ((d << s) | (d >> (28 - s))) & 0x0FFF_FFFF;
        let cd = ((c as u64) << 28) | (d as u64);
        subkeys[i] = permute_bits(cd, 56, &DES_PC2);
    }

    let ip = permute_bits(block, 64, &DES_IP);
    let mut left = ((ip >> 32) & 0xFFFF_FFFF) as u32;
    let mut right = (ip & 0xFFFF_FFFF) as u32;

    for subkey in subkeys {
        let expanded = permute_bits(right as u64, 32, &DES_E);
        let xored = expanded ^ subkey;
        let mut s_out = 0u32;
        for box_idx in 0..8 {
            let chunk = ((xored >> (42 - box_idx * 6)) & 0x3F) as usize;
            let row = ((chunk & 0x20) >> 4) | (chunk & 0x01);
            let col = (chunk >> 1) & 0x0F;
            s_out = (s_out << 4) | (DES_SBOX[box_idx][row][col] as u32);
        }
        let f_val = permute_bits(s_out as u64, 32, &DES_P) as u32;
        let next_right = left ^ f_val;
        left = right;
        right = next_right;
    }

    let pre_output = ((right as u64) << 32) | (left as u64);
    let fp = permute_bits(pre_output, 64, &DES_FP);
    fp.to_be_bytes()
}

/// Encrypts 16-byte VNC challenge with bit-reversed 8-byte DES password per RFC 6143 §7.2.2
pub fn vnc_encrypt_challenge(password: &str, challenge: &[u8; 16]) -> [u8; 16] {
    let mut key = [0u8; 8];
    let pw_bytes = password.as_bytes();
    for i in 0..8 {
        if i < pw_bytes.len() {
            key[i] = pw_bytes[i].reverse_bits();
        }
    }
    let mut b1 = [0u8; 8];
    let mut b2 = [0u8; 8];
    b1.copy_from_slice(&challenge[0..8]);
    b2.copy_from_slice(&challenge[8..16]);

    let c1 = des_encrypt_block(key, b1);
    let c2 = des_encrypt_block(key, b2);
    let mut out = [0u8; 16];
    out[0..8].copy_from_slice(&c1);
    out[8..16].copy_from_slice(&c2);
    out
}

// ============================================================================
// Cross-Platform SSH Local Port Forwarding Tunnel (for RDP / VNC / SPICE Bastion)
// ============================================================================

pub struct SshPortTunnel {
    pub local_port: u16,
    child: Child,
    cleanup_dir: Option<PathBuf>,
}

impl SshPortTunnel {
    pub fn establish(
        jump_host: &str,
        remote_host: &str,
        remote_port: u16,
        ssh_password: Option<&str>,
        ssh_key_path: Option<&str>,
    ) -> Result<Self, String> {
        let trimmed_jump = jump_host.trim();
        if trimmed_jump.is_empty() {
            return Err("Empty jump host".to_string());
        }

        // Parse optional port in jump_host (e.g. user@bastion:2222)
        let (jump_target, jump_port) = if let Some((lhs, rhs)) = trimmed_jump.rsplit_once(':') {
            if let Ok(p) = rhs.parse::<u16>() {
                (lhs.to_string(), p)
            } else {
                (trimmed_jump.to_string(), 22)
            }
        } else {
            (trimmed_jump.to_string(), 22)
        };

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to allocate local tunnel port: {}", e))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect local tunnel port: {}", e))?
            .port();
        drop(listener);

        #[cfg(target_os = "windows")]
        let null_host = "NUL";
        #[cfg(not(target_os = "windows"))]
        let null_host = "/dev/null";

        let ssh_bin = crate::resolve_ssh_binary();
        let mut cmd = Command::new(&ssh_bin);
        cmd.args([
            "-N",
            "-p",
            &jump_port.to_string(),
            "-L",
            &format!("127.0.0.1:{}:{}:{}", local_port, remote_host, remote_port),
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            &format!("UserKnownHostsFile={}", null_host),
            "-o",
            "ConnectTimeout=8",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "GSSAPIAuthentication=no",
        ]);

        if let Some(k) = ssh_key_path.filter(|s| !s.trim().is_empty()) {
            cmd.args(["-i", k.trim()]);
        }

        let mut cleanup_dir = None;
        if let Some(pass) = ssh_password.filter(|p| !p.is_empty()) {
            if let Some((script_path, auth_dir)) = remote::create_ssh_askpass_dir(pass, "gtunnel") {
                cmd.env("SSH_ASKPASS", script_path.to_string_lossy().to_string());
                cmd.env("SSH_ASKPASS_REQUIRE", "prefer");
                cmd.env("DISPLAY", "1");
                cleanup_dir = Some(auth_dir);
            }
        }

        cmd.arg(&jump_target);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn SSH jump tunnel via {}: {}", jump_target, e))?;

        let deadline = Instant::now() + Duration::from_secs(7);
        let addr: SocketAddr = format!("127.0.0.1:{}", local_port).parse().unwrap();
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                let mut err_text = String::new();
                if let Some(mut se) = child.stderr.take() {
                    let _ = se.read_to_string(&mut err_text);
                }
                if let Some(p) = cleanup_dir.take() {
                    let _ = std::fs::remove_dir_all(p);
                }
                return Err(format!(
                    "SSH jump tunnel exited (code {:?}): {}",
                    status.code(),
                    err_text.trim()
                ));
            }
            if std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok() {
                return Ok(Self {
                    local_port,
                    child,
                    cleanup_dir,
                });
            }
            std::thread::sleep(Duration::from_millis(90));
        }

        let _ = child.kill();
        if let Some(p) = cleanup_dir.take() {
            let _ = std::fs::remove_dir_all(p);
        }
        Err(format!("Timed out establishing SSH jump tunnel through {}", jump_target))
    }
}

impl Drop for SshPortTunnel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(ref p) = self.cleanup_dir {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}

// ============================================================================
// Pure-Rust VNC (RFB 3.3 / 3.7 / 3.8) Interactive Framebuffer Engine
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VncSessionOptions {
    pub session_id: String,
    pub host: String,
    pub port: u16,
    pub password: Option<String>,
    pub view_only: Option<bool>,
    pub jump_host: Option<String>,
    pub ssh_key_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VncInitPayload {
    pub width: u16,
    pub height: u16,
    pub desktop_name: String,
    pub protocol_version: String,
    pub via_tunnel: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum VncRectOp {
    Raw {
        x: u16,
        y: u16,
        w: u16,
        h: u16,
        rgba_base64: String,
    },
    CopyRect {
        x: u16,
        y: u16,
        w: u16,
        h: u16,
        src_x: u16,
        src_y: u16,
    },
    Resize {
        w: u16,
        h: u16,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VncFramePayload {
    pub rects: Vec<VncRectOp>,
}

enum VncClientCmd {
    Pointer { button_mask: u8, x: u16, y: u16 },
    Key { down: bool, keysym: u32 },
    CutText { text: String },
    RefreshFull,
    Disconnect,
}

struct ActiveVncHandle {
    cmd_tx: mpsc::UnboundedSender<VncClientCmd>,
    alive: Arc<AtomicBool>,
    _tunnel: Option<Arc<Mutex<SshPortTunnel>>>,
}

// ============================================================================
// Cross-Platform RDP & SPICE Managed Process + Probe Structures
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedClients {
    pub rdp_clients: Vec<String>,
    pub vnc_clients: Vec<String>,
    pub spice_clients: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtocolProbeResult {
    pub reachable: bool,
    pub latency_ms: u64,
    pub protocol_detail: String,
    pub security_mode: String,
    pub server_version: Option<String>,
    pub via_tunnel: bool,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RdpLaunchOptions {
    pub session_id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: Option<String>,
    pub password: Option<String>,
    pub resolution: Option<String>, // "smart" | "1920x1080" | "1600x900" | "1366x768" | "fullscreen"
    pub clipboard: Option<bool>,
    pub audio_mode: Option<u8>, // 0 = local, 1 = remote, 2 = mute
    pub redirect_drives: Option<bool>,
    pub jump_host: Option<String>,
    pub ssh_key_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpiceLaunchOptions {
    pub session_id: String,
    pub name: String,
    pub host: String,
    pub port: Option<u16>,
    pub tls_port: Option<u16>,
    pub password: Option<String>,
    pub proxy: Option<String>,
    pub ca_cert: Option<String>,
    pub host_subject: Option<String>,
    pub usb_redirect: Option<bool>,
    pub fullscreen: Option<bool>,
    pub jump_host: Option<String>,
    pub ssh_key_path: Option<String>,
    pub raw_vv_content: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpiceVvConfig {
    pub host: String,
    pub port: Option<u16>,
    pub tls_port: Option<u16>,
    pub password: Option<String>,
    pub proxy: Option<String>,
    pub ca_cert: Option<String>,
    pub host_subject: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExternalLaunchResult {
    pub client_used: String,
    pub pid: u32,
    pub via_tunnel: bool,
    pub local_endpoint: String,
}

struct ManagedExternalSession {
    child: Child,
    client_name: String,
    temp_files: Vec<PathBuf>,
    cmdkey_target: Option<String>,
    _tunnel: Option<SshPortTunnel>,
}

impl Drop for ManagedExternalSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        for p in &self.temp_files {
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(p);
            } else {
                let _ = std::fs::remove_file(p);
            }
        }
        #[cfg(target_os = "windows")]
        if let Some(ref target) = self.cmdkey_target {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let _ = Command::new("cmdkey")
                .args(["/delete", target])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
        }
    }
}

struct ActiveWsBridge {
    alive: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
    _tunnel: Option<Arc<Mutex<SshPortTunnel>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsBridgeInfo {
    pub ws_url: String,
    pub local_port: u16,
    pub via_tunnel: bool,
}

#[derive(Clone, Default)]
pub struct GraphicalSessionManager {
    vnc_sessions: Arc<Mutex<HashMap<String, ActiveVncHandle>>>,
    external_sessions: Arc<Mutex<HashMap<String, Arc<Mutex<ManagedExternalSession>>>>>,
    ws_bridges: Arc<Mutex<HashMap<String, ActiveWsBridge>>>,
}

impl GraphicalSessionManager {
    pub fn new() -> Self {
        Self {
            vnc_sessions: Arc::new(Mutex::new(HashMap::new())),
            external_sessions: Arc::new(Mutex::new(HashMap::new())),
            ws_bridges: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn close_all_for_session(&self, session_id: &str) {
        self.disconnect_vnc(session_id);
        self.disconnect_external(session_id);
        self.stop_ws_bridge(session_id);
    }

    pub fn stop_ws_bridge(&self, session_id: &str) {
        let mut guard = self.ws_bridges.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(b) = guard.remove(session_id) {
            b.alive.store(false, Ordering::SeqCst);
            b.task.abort();
        }
    }

    pub fn disconnect_vnc(&self, session_id: &str) {
        let mut guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.remove(session_id) {
            handle.alive.store(false, Ordering::SeqCst);
            let _ = handle.cmd_tx.send(VncClientCmd::Disconnect);
        }
    }

    pub fn disconnect_external(&self, session_id: &str) -> bool {
        let mut guard = self.external_sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(session_id).is_some()
    }

    pub fn is_external_alive(&self, session_id: &str) -> Option<String> {
        let mut guard = self.external_sessions.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(session_id)?.clone();
        let mut sess = entry.lock().unwrap_or_else(|e| e.into_inner());
        match sess.child.try_wait() {
            Ok(None) => Some(sess.client_name.clone()),
            _ => {
                drop(sess);
                guard.remove(session_id);
                None
            }
        }
    }

    pub async fn connect_vnc(
        &self,
        app: AppHandle,
        opts: VncSessionOptions,
    ) -> Result<VncInitPayload, String> {
        self.disconnect_vnc(&opts.session_id);

        let host_trimmed = opts.host.trim().to_string();
        if host_trimmed.is_empty() {
            return Err("VNC target host is empty".to_string());
        }

        // Establish SSH Jump Tunnel in blocking pool if configured
        let mut tunnel_holder: Option<Arc<Mutex<SshPortTunnel>>> = None;
        let (connect_host, connect_port, via_tunnel) = if let Some(ref jh) = opts
            .jump_host
            .as_ref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            let jh_clone = jh.clone();
            let rh = host_trimmed.clone();
            let rp = opts.port;
            let kp = opts.ssh_key_path.clone();
            let pw = opts.password.clone();
            let tun = tokio::task::spawn_blocking(move || {
                SshPortTunnel::establish(&jh_clone, &rh, rp, pw.as_deref(), kp.as_deref())
            })
            .await
            .map_err(|e| format!("SSH tunnel task error: {}", e))??;
            let lp = tun.local_port;
            tunnel_holder = Some(Arc::new(Mutex::new(tun)));
            ("127.0.0.1".to_string(), lp, true)
        } else {
            (host_trimmed.clone(), opts.port, false)
        };

        let addr_str = format!("{}:{}", connect_host, connect_port);
        let mut stream = tokio::time::timeout(
            Duration::from_secs(6),
            tokio::net::TcpStream::connect(&addr_str),
        )
        .await
        .map_err(|_| format!("VNC connection timed out ({})", addr_str))?
        .map_err(|e| format!("Failed to connect to VNC server {}: {}", addr_str, e))?;
        let _ = stream.set_nodelay(true);

        // 1. ProtocolVersion handshake (12 bytes: "RFB xxx.yyy\n")
        let mut ver_buf = [0u8; 12];
        tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut ver_buf))
            .await
            .map_err(|_| "Timed out waiting for VNC RFB version banner".to_string())?
            .map_err(|e| format!("Failed reading VNC banner: {}", e))?;

        let server_ver = String::from_utf8_lossy(&ver_buf).trim().to_string();
        if !server_ver.starts_with("RFB ") {
            return Err(format!("Target is not a valid RFB/VNC server (received '{}')", server_ver));
        }

        let minor_num: u32 = server_ver
            .get(8..11)
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(8);

        let (proto_minor, client_ver_bytes): (u32, &[u8; 12]) = if minor_num >= 8 {
            (8, b"RFB 003.008\n")
        } else if minor_num == 7 {
            (7, b"RFB 003.007\n")
        } else {
            (3, b"RFB 003.003\n")
        };
        stream
            .write_all(client_ver_bytes)
            .await
            .map_err(|e| format!("Failed sending client RFB version: {}", e))?;

        // 2. Security negotiation
        let chosen_sec: u8 = if proto_minor == 3 {
            let sec_type = stream
                .read_u32()
                .await
                .map_err(|e| format!("Failed reading RFB 3.3 security type: {}", e))?;
            if sec_type == 0 {
                let reason_len = stream.read_u32().await.unwrap_or(0).min(2048) as usize;
                let mut reason = vec![0u8; reason_len];
                let _ = stream.read_exact(&mut reason).await;
                return Err(format!(
                    "VNC server rejected connection: {}",
                    String::from_utf8_lossy(&reason)
                ));
            }
            sec_type as u8
        } else {
            let count = stream
                .read_u8()
                .await
                .map_err(|e| format!("Failed reading VNC security count: {}", e))?;
            if count == 0 {
                let reason_len = stream.read_u32().await.unwrap_or(0).min(2048) as usize;
                let mut reason = vec![0u8; reason_len];
                let _ = stream.read_exact(&mut reason).await;
                return Err(format!(
                    "VNC server refused security negotiation: {}",
                    String::from_utf8_lossy(&reason)
                ));
            }
            let mut sec_types = vec![0u8; count as usize];
            stream
                .read_exact(&mut sec_types)
                .await
                .map_err(|e| format!("Failed reading VNC security list: {}", e))?;

            let has_none = sec_types.contains(&1);
            let has_vnc_auth = sec_types.contains(&2);
            let picked = if has_vnc_auth && opts.password.as_ref().map(|p| !p.is_empty()).unwrap_or(false) {
                2
            } else if has_none {
                1
            } else if has_vnc_auth {
                2
            } else {
                return Err(format!(
                    "Unsupported VNC security types {:?} (server requires TLS/VeNCrypt or proprietary auth; try external VNC client)",
                    sec_types
                ));
            };
            stream
                .write_u8(picked)
                .await
                .map_err(|e| format!("Failed selecting VNC security type: {}", e))?;
            picked
        };

        if chosen_sec == 2 {
            let pass = opts.password.as_deref().unwrap_or("");
            if pass.is_empty() {
                return Err("VNC server requires a password".to_string());
            }
            let mut challenge = [0u8; 16];
            stream
                .read_exact(&mut challenge)
                .await
                .map_err(|e| format!("Failed reading VNC auth challenge: {}", e))?;
            let response = vnc_encrypt_challenge(pass, &challenge);
            stream
                .write_all(&response)
                .await
                .map_err(|e| format!("Failed sending VNC auth response: {}", e))?;
        }

        if proto_minor == 8 || chosen_sec == 2 {
            let auth_status = stream
                .read_u32()
                .await
                .map_err(|e| format!("Failed reading VNC SecurityResult: {}", e))?;
            if auth_status != 0 {
                let mut detail = String::from("Authentication failed");
                if proto_minor >= 8 {
                    if let Ok(len) = stream.read_u32().await {
                        let bounded = (len as usize).min(1024);
                        let mut buf = vec![0u8; bounded];
                        if stream.read_exact(&mut buf).await.is_ok() {
                            let s = String::from_utf8_lossy(&buf).trim().to_string();
                            if !s.is_empty() {
                                detail = s;
                            }
                        }
                    }
                }
                return Err(format!("VNC authentication failed: {}", detail));
            }
        }

        // 3. ClientInit (shared = 1) & ServerInit
        stream
            .write_u8(1)
            .await
            .map_err(|e| format!("Failed sending VNC ClientInit: {}", e))?;

        let mut server_init_hdr = [0u8; 24];
        stream
            .read_exact(&mut server_init_hdr)
            .await
            .map_err(|e| format!("Failed reading VNC ServerInit: {}", e))?;

        let fb_width = u16::from_be_bytes([server_init_hdr[0], server_init_hdr[1]]);
        let fb_height = u16::from_be_bytes([server_init_hdr[2], server_init_hdr[3]]);
        let name_len = u32::from_be_bytes([
            server_init_hdr[20],
            server_init_hdr[21],
            server_init_hdr[22],
            server_init_hdr[23],
        ])
        .min(1024) as usize;

        let mut name_bytes = vec![0u8; name_len];
        if name_len > 0 {
            let _ = stream.read_exact(&mut name_bytes).await;
        }
        let desktop_name = String::from_utf8_lossy(&name_bytes).to_string();

        // 4. SetPixelFormat: 32bpp, 24-bit depth, little-endian, true-color, RGBA shifts (0, 8, 16)
        let set_pixel_format: [u8; 20] = [
            0, // message-type = SetPixelFormat
            0, 0, 0,  // padding
            32, // bits-per-pixel
            24, // depth
            0,  // big-endian-flag = false (little-endian)
            1,  // true-colour-flag = true
            0, 255, // red-max = 255
            0, 255, // green-max = 255
            0, 255, // blue-max = 255
            0,      // red-shift = 0   -> byte[0] = R
            8,      // green-shift = 8 -> byte[1] = G
            16,     // blue-shift = 16 -> byte[2] = B
            0, 0, 0, // padding
        ];
        stream
            .write_all(&set_pixel_format)
            .await
            .map_err(|e| format!("Failed sending VNC SetPixelFormat: {}", e))?;

        // 5. SetEncodings: Zlib (6), CopyRect (1), Raw (0), DesktopSize (-223)
        let encodings: [i32; 4] = [6, 1, 0, -223];
        let mut enc_msg = Vec::with_capacity(4 + encodings.len() * 4);
        enc_msg.push(2u8); // SetEncodings
        enc_msg.push(0u8); // padding
        enc_msg.extend_from_slice(&(encodings.len() as u16).to_be_bytes());
        for enc in encodings {
            enc_msg.extend_from_slice(&enc.to_be_bytes());
        }
        stream
            .write_all(&enc_msg)
            .await
            .map_err(|e| format!("Failed sending VNC SetEncodings: {}", e))?;

        // 6. Request initial full FramebufferUpdate (incremental = 0)
        let mut fbur = [0u8; 10];
        fbur[0] = 3; // FramebufferUpdateRequest
        fbur[1] = 0; // incremental = 0 (full)
        fbur[6..8].copy_from_slice(&fb_width.to_be_bytes());
        fbur[8..10].copy_from_slice(&fb_height.to_be_bytes());
        stream
            .write_all(&fbur)
            .await
            .map_err(|e| format!("Failed requesting initial VNC frame: {}", e))?;
        let _ = stream.flush().await;

        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<VncClientCmd>();
        let alive = Arc::new(AtomicBool::new(true));
        let alive_task = Arc::clone(&alive);
        let sessions_arc = Arc::clone(&self.vnc_sessions);
        let sid = opts.session_id.clone();
        let view_only = opts.view_only.unwrap_or(false);

        let frame_event = format!("vnc-frame-{}", sid);
        let clip_event = format!("vnc-clipboard-{}", sid);
        let closed_event = format!("vnc-closed-{}", sid);

        tokio::spawn(async move {
            let (mut rd, mut wr) = stream.into_split();
            let mut zlib_inflater = Decompress::new(true);
            let mut cur_w = fb_width;
            let mut cur_h = fb_height;
            let b64 = base64::engine::general_purpose::STANDARD;

            let alive_writer = Arc::clone(&alive_task);
            let writer_handle = tokio::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_millis(33));
                while alive_writer.load(Ordering::SeqCst) {
                    tokio::select! {
                         maybe_cmd = cmd_rx.recv() => {
                            match maybe_cmd {
                                Some(VncClientCmd::Pointer { button_mask, x, y }) => {
                                    if view_only { continue; }
                                    let mut pkt = [0u8; 6];
                                    pkt[0] = 5;
                                    pkt[1] = button_mask;
                                    pkt[2..4].copy_from_slice(&x.to_be_bytes());
                                    pkt[4..6].copy_from_slice(&y.to_be_bytes());
                                    if wr.write_all(&pkt).await.is_err() { break; }
                                }
                                Some(VncClientCmd::Key { down, keysym }) => {
                                    if view_only { continue; }
                                    let mut pkt = [0u8; 8];
                                    pkt[0] = 4;
                                    pkt[1] = if down { 1 } else { 0 };
                                    pkt[4..8].copy_from_slice(&keysym.to_be_bytes());
                                    if wr.write_all(&pkt).await.is_err() { break; }
                                }
                                Some(VncClientCmd::CutText { text }) => {
                                    if view_only { continue; }
                                    let bytes = text.as_bytes();
                                    let mut pkt = Vec::with_capacity(8 + bytes.len());
                                    pkt.extend_from_slice(&[6, 0, 0, 0]);
                                    pkt.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
                                    pkt.extend_from_slice(bytes);
                                    if wr.write_all(&pkt).await.is_err() { break; }
                                }
                                Some(VncClientCmd::RefreshFull) => {
                                    let mut req = [0u8; 10];
                                    req[0] = 3;
                                    req[1] = 0; // non-incremental full frame
                                    req[6..8].copy_from_slice(&4096u16.to_be_bytes());
                                    req[8..10].copy_from_slice(&4096u16.to_be_bytes());
                                    if wr.write_all(&req).await.is_err() { break; }
                                }
                                Some(VncClientCmd::Disconnect) | None => {
                                    break;
                                }
                            }
                            let _ = wr.flush().await;
                        }
                        _ = tick.tick() => {
                            let mut req = [0u8; 10];
                            req[0] = 3;
                            req[1] = 1; // incremental update
                            req[6..8].copy_from_slice(&4096u16.to_be_bytes());
                            req[8..10].copy_from_slice(&4096u16.to_be_bytes());
                            if wr.write_all(&req).await.is_err() { break; }
                        }
                    }
                }
            });

            let mut close_reason = String::from("VNC connection closed");

            while alive_task.load(Ordering::SeqCst) {
                let msg_type = match rd.read_u8().await {
                    Ok(t) => t,
                    Err(e) => {
                        close_reason = format!("Disconnected: {}", e);
                        break;
                    }
                };

                match msg_type {
                    0 => {
                        // FramebufferUpdate
                        let _pad = match rd.read_u8().await {
                            Ok(v) => v,
                            Err(_) => break,
                        };
                        let num_rects = match rd.read_u16().await {
                            Ok(v) => v,
                            Err(_) => break,
                        };

                        let mut ops = Vec::with_capacity(num_rects as usize);
                        let mut protocol_err = false;

                        for _ in 0..num_rects {
                            let mut rhdr = [0u8; 12];
                            if rd.read_exact(&mut rhdr).await.is_err() {
                                protocol_err = true;
                                break;
                            }
                            let rx = u16::from_be_bytes([rhdr[0], rhdr[1]]);
                            let ry = u16::from_be_bytes([rhdr[2], rhdr[3]]);
                            let rw = u16::from_be_bytes([rhdr[4], rhdr[5]]);
                            let rh = u16::from_be_bytes([rhdr[6], rhdr[7]]);
                            let encoding = i32::from_be_bytes([rhdr[8], rhdr[9], rhdr[10], rhdr[11]]);

                            match encoding {
                                0 => {
                                    // Raw RGBA
                                    let byte_len = (rw as usize) * (rh as usize) * 4;
                                    if byte_len > 64 * 1024 * 1024 {
                                        protocol_err = true;
                                        break;
                                    }
                                    let mut raw = vec![0u8; byte_len];
                                    if byte_len > 0 && rd.read_exact(&mut raw).await.is_err() {
                                        protocol_err = true;
                                        break;
                                    }
                                    for alpha in raw.iter_mut().skip(3).step_by(4) {
                                        *alpha = 255;
                                    }
                                    if rw > 0 && rh > 0 {
                                        ops.push(VncRectOp::Raw {
                                            x: rx,
                                            y: ry,
                                            w: rw,
                                            h: rh,
                                            rgba_base64: b64.encode(&raw),
                                        });
                                    }
                                }
                                1 => {
                                    // CopyRect
                                    let mut src_buf = [0u8; 4];
                                    if rd.read_exact(&mut src_buf).await.is_err() {
                                        protocol_err = true;
                                        break;
                                    }
                                    let src_x = u16::from_be_bytes([src_buf[0], src_buf[1]]);
                                    let src_y = u16::from_be_bytes([src_buf[2], src_buf[3]]);
                                    ops.push(VncRectOp::CopyRect {
                                        x: rx,
                                        y: ry,
                                        w: rw,
                                        h: rh,
                                        src_x,
                                        src_y,
                                    });
                                }
                                6 => {
                                    // Zlib compressed Raw pixels
                                    let zlen = match rd.read_u32().await {
                                        Ok(l) if (l as usize) <= 32 * 1024 * 1024 => l as usize,
                                        _ => {
                                            protocol_err = true;
                                            break;
                                        }
                                    };
                                    let mut zbuf = vec![0u8; zlen];
                                    if zlen > 0 && rd.read_exact(&mut zbuf).await.is_err() {
                                        protocol_err = true;
                                        break;
                                    }
                                    let expected = (rw as usize) * (rh as usize) * 4;
                                    let mut raw = vec![0u8; expected];
                                    let mut in_off = 0usize;
                                    let mut out_off = 0usize;
                                    while out_off < expected && in_off <= zbuf.len() {
                                        let before_in = zlib_inflater.total_in();
                                        let before_out = zlib_inflater.total_out();
                                        let status = zlib_inflater.decompress(
                                            &zbuf[in_off..],
                                            &mut raw[out_off..],
                                            FlushDecompress::Sync,
                                        );
                                        let consumed = (zlib_inflater.total_in() - before_in) as usize;
                                        let produced = (zlib_inflater.total_out() - before_out) as usize;
                                        in_off += consumed;
                                        out_off += produced;
                                        if status.is_err() || (consumed == 0 && produced == 0) {
                                            break;
                                        }
                                    }
                                    for alpha in raw.iter_mut().skip(3).step_by(4) {
                                        *alpha = 255;
                                    }
                                    if rw > 0 && rh > 0 {
                                        ops.push(VncRectOp::Raw {
                                            x: rx,
                                            y: ry,
                                            w: rw,
                                            h: rh,
                                            rgba_base64: b64.encode(&raw),
                                        });
                                    }
                                }
                                -223 => {
                                    // DesktopSize pseudo-encoding
                                    if rw > 0 && rh > 0 && (rw != cur_w || rh != cur_h) {
                                        cur_w = rw;
                                        cur_h = rh;
                                        ops.push(VncRectOp::Resize { w: rw, h: rh });
                                    }
                                }
                                _ => {
                                    close_reason = format!("Unsupported VNC rectangle encoding: {}", encoding);
                                    protocol_err = true;
                                    break;
                                }
                            }
                        }

                        if !ops.is_empty() {
                            let _ = app.emit(&frame_event, VncFramePayload { rects: ops });
                        }
                        if protocol_err {
                            break;
                        }
                    }
                    1 => {
                        // SetColourMapEntries
                        let mut hdr = [0u8; 5];
                        if rd.read_exact(&mut hdr).await.is_err() {
                            break;
                        }
                        let n_colors = u16::from_be_bytes([hdr[3], hdr[4]]) as usize;
                        let mut skip = vec![0u8; n_colors * 6];
                        if rd.read_exact(&mut skip).await.is_err() {
                            break;
                        }
                    }
                    2 => {
                        // Bell - ignore
                    }
                    3 => {
                        // ServerCutText
                        let mut pad = [0u8; 3];
                        if rd.read_exact(&mut pad).await.is_err() {
                            break;
                        }
                        let len = match rd.read_u32().await {
                            Ok(l) => (l as usize).min(256 * 1024),
                            Err(_) => break,
                        };
                        let mut text_buf = vec![0u8; len];
                        if rd.read_exact(&mut text_buf).await.is_err() {
                            break;
                        }
                        let text = String::from_utf8_lossy(&text_buf).to_string();
                        let _ = app.emit(&clip_event, text);
                    }
                    other => {
                        close_reason = format!("Unexpected VNC server message type {}", other);
                        break;
                    }
                }
            }

            alive_task.store(false, Ordering::SeqCst);
            writer_handle.abort();
            {
                let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&sid);
            }
            let _ = app.emit(&closed_event, close_reason);
        });

        let mut guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            opts.session_id,
            ActiveVncHandle {
                cmd_tx,
                alive,
                _tunnel: tunnel_holder,
            },
        );

        Ok(VncInitPayload {
            width: fb_width,
            height: fb_height,
            desktop_name,
            protocol_version: format!("RFB 3.{}", proto_minor),
            via_tunnel,
        })
    }

    pub fn send_vnc_pointer(
        &self,
        session_id: &str,
        button_mask: u8,
        x: u16,
        y: u16,
    ) -> Result<(), String> {
        let guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
        let h = guard
            .get(session_id)
            .ok_or_else(|| "VNC session is not connected".to_string())?;
        h.cmd_tx
            .send(VncClientCmd::Pointer { button_mask, x, y })
            .map_err(|e| format!("VNC pointer send failed: {}", e))
    }

    pub fn send_vnc_key(&self, session_id: &str, down: bool, keysym: u32) -> Result<(), String> {
        let guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
        let h = guard
            .get(session_id)
            .ok_or_else(|| "VNC session is not connected".to_string())?;
        h.cmd_tx
            .send(VncClientCmd::Key { down, keysym })
            .map_err(|e| format!("VNC key send failed: {}", e))
    }

    pub fn send_vnc_cut_text(&self, session_id: &str, text: String) -> Result<(), String> {
        let guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
        let h = guard
            .get(session_id)
            .ok_or_else(|| "VNC session is not connected".to_string())?;
        h.cmd_tx
            .send(VncClientCmd::CutText { text })
            .map_err(|e| format!("VNC clipboard send failed: {}", e))
    }

    pub fn request_vnc_refresh(&self, session_id: &str) -> Result<(), String> {
        let guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
        let h = guard
            .get(session_id)
            .ok_or_else(|| "VNC session is not connected".to_string())?;
        h.cmd_tx
            .send(VncClientCmd::RefreshFull)
            .map_err(|e| format!("VNC refresh request failed: {}", e))
    }

    // ========================================================================
    // Cross-Platform RDP Launch & Lifecycle Management
    // ========================================================================

    pub fn launch_rdp(&self, opts: RdpLaunchOptions) -> Result<ExternalLaunchResult, String> {
        self.disconnect_external(&opts.session_id);

        let host_trimmed = opts.host.trim().to_string();
        if host_trimmed.is_empty() {
            return Err("RDP host cannot be empty".to_string());
        }

        let mut tunnel: Option<SshPortTunnel> = None;
        let (target_host, target_port, via_tunnel) = if let Some(ref jh) = opts
            .jump_host
            .as_ref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            let tun = SshPortTunnel::establish(
                jh,
                &host_trimmed,
                opts.port,
                opts.password.as_deref(),
                opts.ssh_key_path.as_deref(),
            )?;
            let lp = tun.local_port;
            tunnel = Some(tun);
            ("127.0.0.1".to_string(), lp, true)
        } else {
            (host_trimmed.clone(), opts.port, false)
        };

        let endpoint = if target_port == 3389 {
            target_host.clone()
        } else {
            format!("{}:{}", target_host, target_port)
        };

        let mut temp_files = Vec::new();
        let mut cmdkey_target = None;

        #[cfg(target_os = "windows")]
        let (child, client_name) = {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;

            // Inject NLA credentials via Windows Credential Vault (TERMSRV/<host>) when user & password provided
            if let (Some(u), Some(p)) = (
                opts.user.as_deref().filter(|s| !s.trim().is_empty()),
                opts.password.as_deref().filter(|s| !s.is_empty()),
            ) {
                let vault_key = format!("TERMSRV/{}", target_host);
                let _ = Command::new("cmdkey")
                    .args([
                        &format!("/generic:{}", vault_key),
                        &format!("/user:{}", u.trim()),
                        &format!("/pass:{}", p),
                    ])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
                cmdkey_target = Some(vault_key);
            }

            let rdp_content = generate_rdp_profile_content(
                &endpoint,
                opts.user.as_deref(),
                opts.resolution.as_deref(),
                opts.clipboard.unwrap_or(true),
                opts.audio_mode.unwrap_or(0),
                opts.redirect_drives.unwrap_or(false),
            );
            let rdp_file = std::env::temp_dir().join(format!(
                "aiterminal_rdp_{}_{}.rdp",
                std::process::id(),
                opts.session_id.chars().filter(|c| c.is_alphanumeric()).collect::<String>()
            ));
            std::fs::write(&rdp_file, rdp_content.as_bytes())
                .map_err(|e| format!("Failed writing temporary RDP profile: {}", e))?;
            temp_files.push(rdp_file.clone());

            let child = Command::new("mstsc.exe")
                .arg(&rdp_file)
                .spawn()
                .map_err(|e| format!("Failed to start Windows Remote Desktop (mstsc.exe): {}", e))?;
            (child, "mstsc.exe (Windows Native RDP)".to_string())
        };

        #[cfg(target_os = "macos")]
        let (child, client_name) = {
            if let Some(freerdp_bin) = find_executable(&["xfreerdp3", "xfreerdp", "sdl-freerdp"]) {
                let child = spawn_freerdp_process(&freerdp_bin, &target_host, target_port, &opts)?;
                (child, freerdp_bin)
            } else {
                let rdp_content = generate_rdp_profile_content(
                    &endpoint,
                    opts.user.as_deref(),
                    opts.resolution.as_deref(),
                    opts.clipboard.unwrap_or(true),
                    opts.audio_mode.unwrap_or(0),
                    opts.redirect_drives.unwrap_or(false),
                );
                let rdp_file = std::env::temp_dir().join(format!(
                    "aiterminal_rdp_{}.rdp",
                    opts.session_id.chars().filter(|c| c.is_alphanumeric()).collect::<String>()
                ));
                std::fs::write(&rdp_file, rdp_content.as_bytes())
                    .map_err(|e| format!("Failed writing temporary RDP profile: {}", e))?;
                temp_files.push(rdp_file.clone());

                let win_app = "/Applications/Windows App.app";
                let mrd_app = "/Applications/Microsoft Remote Desktop.app";
                let app_bundle = if std::path::Path::new(win_app).exists() {
                    win_app
                } else if std::path::Path::new(mrd_app).exists() {
                    mrd_app
                } else {
                    return Err("No RDP client found on macOS. Install 'Windows App' from App Store or `brew install freerdp`.".to_string());
                };
                let child = Command::new("open")
                    .args(["-W", "-a", app_bundle])
                    .arg(&rdp_file)
                    .spawn()
                    .map_err(|e| format!("Failed launching macOS RDP client: {}", e))?;
                (child, app_bundle.to_string())
            }
        };

        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        let (child, client_name) = {
            if let Some(freerdp_bin) =
                find_executable(&["xfreerdp3", "wlfreerdp", "xfreerdp", "sdl-freerdp3", "sdl-freerdp"])
            {
                let child = spawn_freerdp_process(&freerdp_bin, &target_host, target_port, &opts)?;
                (child, freerdp_bin)
            } else if let Some(remmina_bin) = find_executable(&["remmina"]) {
                let rdp_content = generate_rdp_profile_content(
                    &endpoint,
                    opts.user.as_deref(),
                    opts.resolution.as_deref(),
                    opts.clipboard.unwrap_or(true),
                    opts.audio_mode.unwrap_or(0),
                    opts.redirect_drives.unwrap_or(false),
                );
                let rdp_file = std::env::temp_dir().join(format!(
                    "aiterminal_rdp_{}.rdp",
                    opts.session_id.chars().filter(|c| c.is_alphanumeric()).collect::<String>()
                ));
                std::fs::write(&rdp_file, rdp_content.as_bytes())
                    .map_err(|e| format!("Failed writing RDP profile: {}", e))?;
                temp_files.push(rdp_file.clone());
                let child = Command::new(&remmina_bin)
                    .arg("-c")
                    .arg(&rdp_file)
                    .spawn()
                    .map_err(|e| format!("Failed launching Remmina: {}", e))?;
                (child, remmina_bin)
            } else if let Some(rdesktop_bin) = find_executable(&["rdesktop"]) {
                let mut cmd = Command::new(&rdesktop_bin);
                if let Some(u) = opts.user.as_deref().filter(|s| !s.trim().is_empty()) {
                    cmd.args(["-u", u.trim()]);
                }
                if let Some(p) = opts.password.as_deref().filter(|s| !s.is_empty()) {
                    cmd.args(["-p", "-"]);
                    cmd.stdin(Stdio::piped());
                    let mut child = cmd
                        .arg(&endpoint)
                        .spawn()
                        .map_err(|e| format!("Failed launching rdesktop: {}", e))?;
                    if let Some(mut sin) = child.stdin.take() {
                        let _ = writeln!(sin, "{}", p);
                    }
                    (child, rdesktop_bin)
                } else {
                    let child = cmd
                        .arg(&endpoint)
                        .spawn()
                        .map_err(|e| format!("Failed launching rdesktop: {}", e))?;
                    (child, rdesktop_bin)
                }
            } else {
                return Err("No RDP client found on Linux. Please install FreeRDP (`sudo apt install freerdp3-x11` / `freerdp2-x11`) or Remmina.".to_string());
            }
        };

        let pid = child.id();
        let managed = Arc::new(Mutex::new(ManagedExternalSession {
            child,
            client_name: client_name.clone(),
            temp_files,
            cmdkey_target,
            _tunnel: tunnel,
        }));
        self.external_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(opts.session_id, managed);

        Ok(ExternalLaunchResult {
            client_used: client_name,
            pid,
            via_tunnel,
            local_endpoint: endpoint,
        })
    }

    // ========================================================================
    // Cross-Platform SPICE Launch & .vv (virt-viewer) Orchestration
    // ========================================================================

    pub fn launch_spice(&self, opts: SpiceLaunchOptions) -> Result<ExternalLaunchResult, String> {
        self.disconnect_external(&opts.session_id);

        let parsed_vv = opts
            .raw_vv_content
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .and_then(|raw| parse_spice_vv(raw).ok());

        let effective_host = parsed_vv
            .as_ref()
            .map(|v| v.host.clone())
            .unwrap_or_else(|| opts.host.trim().to_string());
        if effective_host.is_empty() {
            return Err("SPICE host cannot be empty".to_string());
        }

        let effective_port = parsed_vv.as_ref().and_then(|v| v.port).or(opts.port);
        let effective_tls_port = parsed_vv.as_ref().and_then(|v| v.tls_port).or(opts.tls_port);
        let main_port = effective_port.or(effective_tls_port).unwrap_or(5900);

        let mut tunnel: Option<SshPortTunnel> = None;
        let (connect_host, connect_port, via_tunnel) = if let Some(ref jh) = opts
            .jump_host
            .as_ref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            let tun = SshPortTunnel::establish(
                jh,
                &effective_host,
                main_port,
                opts.password.as_deref(),
                opts.ssh_key_path.as_deref(),
            )?;
            let lp = tun.local_port;
            tunnel = Some(tun);
            ("127.0.0.1".to_string(), lp, true)
        } else {
            (effective_host.clone(), main_port, false)
        };

        let vv_text = generate_spice_vv_file(&SpiceLaunchOptions {
            host: connect_host.clone(),
            port: if via_tunnel && effective_port.is_some() {
                Some(connect_port)
            } else if via_tunnel && effective_tls_port.is_none() {
                Some(connect_port)
            } else {
                effective_port
            },
            tls_port: if via_tunnel && effective_port.is_none() && effective_tls_port.is_some() {
                Some(connect_port)
            } else {
                effective_tls_port
            },
            password: parsed_vv.as_ref().and_then(|v| v.password.clone()).or(opts.password.clone()),
            proxy: if via_tunnel {
                None
            } else {
                parsed_vv.as_ref().and_then(|v| v.proxy.clone()).or(opts.proxy.clone())
            },
            ca_cert: parsed_vv.as_ref().and_then(|v| v.ca_cert.clone()).or(opts.ca_cert.clone()),
            host_subject: parsed_vv
                .as_ref()
                .and_then(|v| v.host_subject.clone())
                .or(opts.host_subject.clone()),
            ..opts.clone()
        });

        let mut temp_files = Vec::new();
        let vv_path = std::env::temp_dir().join(format!(
            "aiterminal_spice_{}_{}.vv",
            std::process::id(),
            opts.session_id.chars().filter(|c| c.is_alphanumeric()).collect::<String>()
        ));
        std::fs::write(&vv_path, vv_text.as_bytes())
            .map_err(|e| format!("Failed writing SPICE .vv connection ticket: {}", e))?;
        temp_files.push(vv_path.clone());

        let (child, client_name) = if let Some(rv_bin) = find_spice_remote_viewer() {
            let child = Command::new(&rv_bin)
                .arg(&vv_path)
                .spawn()
                .map_err(|e| format!("Failed launching remote-viewer ({}): {}", rv_bin, e))?;
            (child, rv_bin)
        } else if let Some(spicy_bin) = find_executable(&["spicy"]) {
            let mut cmd = Command::new(&spicy_bin);
            cmd.args(["-h", &connect_host, "-p", &connect_port.to_string()]);
            if let Some(tls_p) = effective_tls_port {
                cmd.args(["-s", &tls_p.to_string()]);
            }
            if let Some(pw) = parsed_vv
                .as_ref()
                .and_then(|v| v.password.as_deref())
                .or(opts.password.as_deref())
                .filter(|s| !s.is_empty())
            {
                cmd.args(["-w", pw]);
            }
            let child = cmd
                .spawn()
                .map_err(|e| format!("Failed launching spicy client: {}", e))?;
            (child, spicy_bin)
        } else {
            return Err(
                "No SPICE viewer (`remote-viewer` / `virt-viewer` or `spicy`) detected on host OS. Install VirtViewer (Windows: virt-manager.org/download, Linux: `apt install virt-viewer`, macOS: `brew install virt-viewer`) or export the generated .vv file."
                    .to_string(),
            );
        };

        let pid = child.id();
        let endpoint = format!("{}:{}", connect_host, connect_port);
        let managed = Arc::new(Mutex::new(ManagedExternalSession {
            child,
            client_name: client_name.clone(),
            temp_files,
            cmdkey_target: None,
            _tunnel: tunnel,
        }));
        self.external_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(opts.session_id, managed);

        Ok(ExternalLaunchResult {
            client_used: client_name,
            pid,
            via_tunnel,
            local_endpoint: endpoint,
        })
    }

    pub fn launch_external_vnc(
        &self,
        session_id: String,
        host: String,
        port: u16,
    ) -> Result<ExternalLaunchResult, String> {
        self.disconnect_external(&session_id);
        let endpoint = format!("{}:{}", host.trim(), port);

        #[cfg(target_os = "macos")]
        {
            let url = format!("vnc://{}:{}", host.trim(), port);
            let child = Command::new("open")
                .arg(&url)
                .spawn()
                .map_err(|e| format!("Failed opening macOS Screen Sharing: {}", e))?;
            let pid = child.id();
            return Ok(ExternalLaunchResult {
                client_used: "macOS Screen Sharing".to_string(),
                pid,
                via_tunnel: false,
                local_endpoint: endpoint,
            });
        }

        #[cfg(not(target_os = "macos"))]
        {
            let candidates = [
                "vncviewer",
                "tvnviewer",
                "remmina",
                r"C:\Program Files\TigerVNC\vncviewer.exe",
                r"C:\Program Files\TightVNC\tvnviewer.exe",
                r"C:\Program Files\RealVNC\VNC Viewer\vncviewer.exe",
            ];
            let bin = find_executable(&candidates).ok_or_else(|| {
                "No external VNC viewer found (TigerVNC / TightVNC / RealVNC / Remmina). Use the built-in AITerminal VNC Canvas instead!".to_string()
            })?;
            let mut cmd = Command::new(&bin);
            if bin.ends_with("remmina") {
                cmd.arg("-c").arg(format!("vnc://{}", endpoint));
            } else {
                cmd.arg(&endpoint);
            }
            let child = cmd
                .spawn()
                .map_err(|e| format!("Failed launching external VNC viewer ({}): {}", bin, e))?;
            let pid = child.id();
            let managed = Arc::new(Mutex::new(ManagedExternalSession {
                child,
                client_name: bin.clone(),
                temp_files: Vec::new(),
                cmdkey_target: None,
                _tunnel: None,
            }));
            self.external_sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(session_id, managed);
            Ok(ExternalLaunchResult {
                client_used: bin,
                pid,
                via_tunnel: false,
                local_endpoint: endpoint,
            })
        }
    }
}

// ============================================================================
// Pure-Rust Wire Probes & Configuration Parsers / Generators
// ============================================================================

#[allow(dead_code)]
fn spawn_freerdp_process(
    bin: &str,
    host: &str,
    port: u16,
    opts: &RdpLaunchOptions,
) -> Result<Child, String> {
    let mut cmd = Command::new(bin);
    cmd.arg(format!("/v:{}:{}", host, port));
    cmd.arg(format!("/title:AITerminal - {}", opts.name));
    cmd.arg("/cert:ignore");

    if opts.clipboard.unwrap_or(true) {
        cmd.arg("+clipboard");
    }

    match opts.resolution.as_deref() {
        Some("fullscreen") => {
            cmd.arg("/f");
        }
        Some(res) if res.contains('x') => {
            cmd.arg(format!("/size:{}", res));
        }
        _ => {
            cmd.arg("/dynamic-resolution");
            cmd.arg("/size:1440x900");
        }
    }

    match opts.audio_mode.unwrap_or(0) {
        0 => {
            cmd.arg("/sound");
        }
        1 => {
            cmd.arg("/audio-mode:1");
        }
        _ => {
            cmd.arg("/audio-mode:2");
        }
    }

    if let Some(u) = opts.user.as_deref().filter(|s| !s.trim().is_empty()) {
        cmd.arg(format!("/u:{}", u.trim()));
    }

    let has_pass = opts.password.as_deref().map(|s| !s.is_empty()).unwrap_or(false);
    if has_pass {
        cmd.arg("/from-stdin");
        cmd.stdin(Stdio::piped());
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed starting {}: {}", bin, e))?;

    if let (true, Some(mut sin), Some(pw)) = (has_pass, child.stdin.take(), opts.password.as_deref()) {
        let _ = writeln!(sin, "{}", pw);
    }

    Ok(child)
}

pub fn generate_rdp_profile_content(
    endpoint: &str,
    user: Option<&str>,
    resolution: Option<&str>,
    clipboard: bool,
    audio_mode: u8,
    redirect_drives: bool,
) -> String {
    let mut lines = vec![
        format!("full address:s:{}", endpoint),
        "prompt for credentials:i:0".to_string(),
        "administrative session:i:0".to_string(),
        "session bpp:i:32".to_string(),
        "compression:i:1".to_string(),
        "authentication level:i:2".to_string(),
        "enablecredsspsupport:i:1".to_string(),
        format!("redirectclipboard:i:{}", if clipboard { 1 } else { 0 }),
        format!("audiomode:i:{}", audio_mode.min(2)),
        format!(
            "drivestoredirect:s:{}",
            if redirect_drives { "*" } else { "" }
        ),
    ];

    if let Some(u) = user.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("username:s:{}", u));
    }

    match resolution {
        Some("fullscreen") => {
            lines.push("screen mode id:i:2".to_string());
            lines.push("dynamic resolution:i:1".to_string());
        }
        Some(res) if res.contains('x') => {
            let mut parts = res.split('x');
            let w = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(1440);
            let h = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(900);
            lines.push("screen mode id:i:1".to_string());
            lines.push(format!("desktopwidth:i:{}", w));
            lines.push(format!("desktopheight:i:{}", h));
            lines.push("smart sizing:i:1".to_string());
        }
        _ => {
            lines.push("screen mode id:i:1".to_string());
            lines.push("desktopwidth:i:1440".to_string());
            lines.push("desktopheight:i:900".to_string());
            lines.push("smart sizing:i:1".to_string());
            lines.push("dynamic resolution:i:1".to_string());
        }
    }

    lines.join("\r\n") + "\r\n"
}

pub fn parse_spice_vv(raw: &str) -> Result<SpiceVvConfig, String> {
    let mut host = String::new();
    let mut port = None;
    let mut tls_port = None;
    let mut password = None;
    let mut proxy = None;
    let mut ca_cert = None;
    let mut host_subject = None;
    let mut title = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') || trimmed.starts_with('[') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim().to_lowercase();
            let val = v.trim();
            match key.as_str() {
                "host" => host = val.to_string(),
                "port" => port = val.parse::<u16>().ok().filter(|&p| p > 0),
                "tls-port" => tls_port = val.parse::<u16>().ok().filter(|&p| p > 0),
                "password" => {
                    if !val.is_empty() {
                        password = Some(val.to_string());
                    }
                }
                "proxy" => {
                    if !val.is_empty() {
                        proxy = Some(val.to_string());
                    }
                }
                "ca" => {
                    if !val.is_empty() {
                        ca_cert = Some(val.replace("\\n", "\n"));
                    }
                }
                "host-subject" => {
                    if !val.is_empty() {
                        host_subject = Some(val.to_string());
                    }
                }
                "title" => {
                    if !val.is_empty() {
                        title = Some(val.to_string());
                    }
                }
                _ => {}
            }
        }
    }

    if host.is_empty() {
        return Err("Invalid SPICE .vv file: missing `host=` entry".to_string());
    }

    Ok(SpiceVvConfig {
        host,
        port,
        tls_port,
        password,
        proxy,
        ca_cert,
        host_subject,
        title,
    })
}

pub fn generate_spice_vv_file(opts: &SpiceLaunchOptions) -> String {
    let mut lines = vec![
        "[virt-viewer]".to_string(),
        "type=spice".to_string(),
        format!("host={}", opts.host.trim()),
        format!("title=AITerminal - {}", opts.name.trim()),
        format!("fullscreen={}", if opts.fullscreen.unwrap_or(false) { 1 } else { 0 }),
        format!(
            "enable-usb-autoshare={}",
            if opts.usb_redirect.unwrap_or(false) { 1 } else { 0 }
        ),
        "enable-smartcard=0".to_string(),
    ];

    if let Some(p) = opts.port.filter(|&p| p > 0) {
        lines.push(format!("port={}", p));
    }
    if let Some(tp) = opts.tls_port.filter(|&p| p > 0) {
        lines.push(format!("tls-port={}", tp));
    }
    if let Some(ref pw) = opts.password.as_ref().filter(|s| !s.is_empty()) {
        lines.push(format!("password={}", pw));
    }
    if let Some(ref px) = opts.proxy.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        lines.push(format!("proxy={}", px));
    }
    if let Some(ref ca) = opts.ca_cert.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let single_line_ca = ca.replace("\r\n", "\n").replace('\n', "\\n");
        lines.push(format!("ca={}", single_line_ca));
    }
    if let Some(ref subj) = opts.host_subject.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        lines.push(format!("host-subject={}", subj));
    }

    lines.join("\n") + "\n"
}

fn find_executable(candidates: &[&str]) -> Option<String> {
    for &cand in candidates {
        let p = std::path::Path::new(cand);
        if p.is_absolute() && p.is_file() {
            return Some(cand.to_string());
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            if let Ok(out) = Command::new("where.exe")
                .arg(cand)
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            {
                if out.status.success() {
                    if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                        let trimmed = first.trim();
                        if !trimmed.is_empty() {
                            return Some(trimmed.to_string());
                        }
                    }
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            if let Ok(out) = Command::new("which").arg(cand).output() {
                if out.status.success() {
                    let trimmed = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !trimmed.is_empty() {
                        return Some(trimmed);
                    }
                }
            }
        }
    }
    None
}

fn find_spice_remote_viewer() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        let mut win_paths: Vec<String> = vec![
            r"C:\Program Files\VirtViewer v11.0-256\bin\remote-viewer.exe".to_string(),
            r"C:\Program Files\VirtViewer\bin\remote-viewer.exe".to_string(),
            r"C:\Program Files (x86)\VirtViewer\bin\remote-viewer.exe".to_string(),
        ];
        if let Ok(entries) = std::fs::read_dir(r"C:\Program Files") {
            for entry in entries.flatten() {
                if let Some(name) = entry.file_name().to_str() {
                    if name.to_lowercase().starts_with("virtviewer") {
                        let candidate = entry.path().join("bin").join("remote-viewer.exe");
                        if candidate.is_file() {
                            return Some(candidate.to_string_lossy().to_string());
                        }
                    }
                }
            }
        }
        for p in &win_paths {
            if std::path::Path::new(p).is_file() {
                return Some(p.clone());
            }
        }
        win_paths.clear();
    }
    find_executable(&[
        "remote-viewer",
        "/opt/homebrew/bin/remote-viewer",
        "/usr/local/bin/remote-viewer",
        "/usr/bin/remote-viewer",
    ])
}

pub fn detect_graphical_clients() -> DetectedClients {
    let mut rdp = Vec::new();
    let mut vnc = vec!["Built-in HTML5 RFB Engine (Pure Rust)".to_string()];
    let mut spice = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if find_executable(&["mstsc.exe"]).is_some() {
            rdp.push("mstsc.exe (Windows Native RDP)".to_string());
        }
        if let Some(fr) = find_executable(&["wfreerdp.exe", "xfreerdp.exe"]) {
            rdp.push(fr);
        }
    }
    #[cfg(target_os = "macos")]
    {
        if std::path::Path::new("/Applications/Windows App.app").exists() {
            rdp.push("Windows App.app".to_string());
        }
        if std::path::Path::new("/Applications/Microsoft Remote Desktop.app").exists() {
            rdp.push("Microsoft Remote Desktop.app".to_string());
        }
        if let Some(fr) = find_executable(&["xfreerdp3", "xfreerdp"]) {
            rdp.push(fr);
        }
        vnc.push("macOS Screen Sharing".to_string());
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        for c in ["xfreerdp3", "wlfreerdp", "xfreerdp", "remmina", "rdesktop"] {
            if let Some(found) = find_executable(&[c]) {
                rdp.push(found);
            }
        }
    }

    for c in [
        "vncviewer",
        "tvnviewer",
        r"C:\Program Files\TigerVNC\vncviewer.exe",
        r"C:\Program Files\TightVNC\tvnviewer.exe",
    ] {
        if let Some(found) = find_executable(&[c]) {
            vnc.push(found);
        }
    }

    if let Some(rv) = find_spice_remote_viewer() {
        spice.push(rv);
    }
    if let Some(sp) = find_executable(&["spicy"]) {
        spice.push(sp);
    }

    DetectedClients {
        rdp_clients: rdp,
        vnc_clients: vnc,
        spice_clients: spice,
    }
}

/// Performs a pure-Rust MS-RDPBCGR X.224 Connection Request probe to inspect RDP server readiness & security mode.
pub fn probe_rdp_server(
    host: &str,
    port: u16,
    jump_host: Option<&str>,
    password: Option<&str>,
    ssh_key_path: Option<&str>,
) -> Result<ProtocolProbeResult, String> {
    let start = Instant::now();
    let mut _tunnel: Option<SshPortTunnel> = None;
    let (connect_host, connect_port, via_tunnel) =
        if let Some(jh) = jump_host.map(str::trim).filter(|s| !s.is_empty()) {
            let tun = SshPortTunnel::establish(jh, host.trim(), port, password, ssh_key_path)?;
            let lp = tun.local_port;
            _tunnel = Some(tun);
            ("127.0.0.1".to_string(), lp, true)
        } else {
            (host.trim().to_string(), port, false)
        };

    let addr_str = format!("{}:{}", connect_host, connect_port);
    let addrs: Vec<SocketAddr> = addr_str
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed for {}: {}", addr_str, e))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("Could not resolve host {}", connect_host));
    }

    let mut stream = std::net::TcpStream::connect_timeout(&addrs[0], Duration::from_millis(3500))
        .map_err(|e| format!("TCP port {} unreachable: {}", port, e))?;
    let latency_ms = start.elapsed().as_millis() as u64;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(2000)));

    // TPKT (4B) + X.224 Connection Request (7B) + RDP_NEG_REQ (8B: SSL=1 | HYBRID/NLA=2)
    let x224_req: [u8; 19] = [
        0x03, 0x00, 0x00, 0x13, // TPKT v3, len = 19
        0x0E, // X.224 length = 14
        0xE0, // X.224 CR (Connection Request)
        0x00, 0x00, // dst-ref
        0x00, 0x00, // src-ref
        0x00, // class 0
        0x01, // TYPE_RDP_NEG_REQ
        0x00, // flags
        0x08, 0x00, // length = 8
        0x03, 0x00, 0x00, 0x00, // PROTOCOL_SSL (0x01) | PROTOCOL_HYBRID (0x02)
    ];

    let mut security_mode = "Standard RDP".to_string();
    let mut detail = "RDP X.224 Endpoint Online".to_string();
    let mut warning = None;

    if stream.write_all(&x224_req).is_ok() {
        let mut resp = [0u8; 64];
        if let Ok(n) = stream.read(&mut resp) {
            if n >= 11 && resp[0] == 0x03 && (resp[5] & 0xF0) == 0xD0 {
                if n >= 19 && resp[11] == 0x02 {
                    // TYPE_RDP_NEG_RSP
                    let proto = u32::from_le_bytes([resp[15], resp[16], resp[17], resp[18]]);
                    security_mode = match proto {
                        0 => "Standard RDP Security".to_string(),
                        1 => "TLS 1.2/1.3 Transport Security".to_string(),
                        2 => "CredSSP / NLA (Network Level Auth)".to_string(),
                        8 => "RDSTLS Security".to_string(),
                        other => format!("Negotiated Protocol 0x{:X}", other),
                    };
                    detail = format!("X.224 Connection Confirm · {}", security_mode);
                } else if n >= 19 && resp[11] == 0x03 {
                    // TYPE_RDP_NEG_FAILURE
                    let code = u32::from_le_bytes([resp[15], resp[16], resp[17], resp[18]]);
                    security_mode = "Negotiation Notice".to_string();
                    warning = Some(format!("RDP Negotiation Failure Code 0x{:X}", code));
                }
            }
        }
    }

    Ok(ProtocolProbeResult {
        reachable: true,
        latency_ms,
        protocol_detail: detail,
        security_mode,
        server_version: Some("MS-RDPBCGR / X.224".to_string()),
        via_tunnel,
        warning,
    })
}

/// Performs a pure-Rust SPICE `REDQ` link handshake probe (supports optional HTTP CONNECT proxy & SSH tunnel).
pub fn probe_spice_server(
    host: &str,
    port: u16,
    proxy: Option<&str>,
    jump_host: Option<&str>,
    password: Option<&str>,
    ssh_key_path: Option<&str>,
) -> Result<ProtocolProbeResult, String> {
    let start = Instant::now();
    let mut _tunnel: Option<SshPortTunnel> = None;

    let (tcp_host, tcp_port, via_tunnel, use_http_connect) =
        if let Some(jh) = jump_host.map(str::trim).filter(|s| !s.is_empty()) {
            let tun = SshPortTunnel::establish(jh, host.trim(), port, password, ssh_key_path)?;
            let lp = tun.local_port;
            _tunnel = Some(tun);
            ("127.0.0.1".to_string(), lp, true, false)
        } else if let Some(px) = proxy.map(str::trim).filter(|s| !s.is_empty()) {
            let clean = px
                .trim_start_matches("http://")
                .trim_start_matches("https://")
                .trim_end_matches('/');
            let (ph, pp) = if let Some((h, p)) = clean.rsplit_once(':') {
                (h.to_string(), p.parse::<u16>().unwrap_or(3128))
            } else {
                (clean.to_string(), 3128)
            };
            (ph, pp, false, true)
        } else {
            (host.trim().to_string(), port, false, false)
        };

    let addr_str = format!("{}:{}", tcp_host, tcp_port);
    let addrs: Vec<SocketAddr> = addr_str
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed for {}: {}", addr_str, e))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("Could not resolve {}", tcp_host));
    }

    let mut stream = std::net::TcpStream::connect_timeout(&addrs[0], Duration::from_millis(3500))
        .map_err(|e| format!("SPICE endpoint {} unreachable: {}", addr_str, e))?;
    let latency_ms = start.elapsed().as_millis() as u64;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(2500)));

    if use_http_connect {
        let req = format!(
            "CONNECT {}:{} HTTP/1.1\r\nHost: {}:{}\r\nProxy-Connection: keep-alive\r\n\r\n",
            host.trim(),
            port,
            host.trim(),
            port
        );
        stream
            .write_all(req.as_bytes())
            .map_err(|e| format!("SPICE HTTP proxy write failed: {}", e))?;
        let mut pbuf = [0u8; 512];
        let n = stream
            .read(&mut pbuf)
            .map_err(|e| format!("SPICE HTTP proxy read failed: {}", e))?;
        let status_line = String::from_utf8_lossy(&pbuf[..n]);
        if !status_line.contains(" 200 ") {
            return Err(format!(
                "SPICE HTTP proxy rejected CONNECT: {}",
                status_line.lines().next().unwrap_or("Unknown error")
            ));
        }
    }

    // SpiceLinkHeader (16B): magic "REDQ", major=2, minor=2, size=20
    // SpiceLinkMess (20B): connection_id=0, channel_type=1 (MAIN), channel_id=0, num_common_caps=1, num_channel_caps=0, caps_offset=16, cap[0]=0x0B
    let mut pkt = Vec::with_capacity(36);
    pkt.extend_from_slice(b"REDQ");
    pkt.extend_from_slice(&2u32.to_le_bytes());
    pkt.extend_from_slice(&2u32.to_le_bytes());
    pkt.extend_from_slice(&20u32.to_le_bytes());
    pkt.extend_from_slice(&0u32.to_le_bytes()); // connection_id
    pkt.push(1u8); // SPICE_CHANNEL_MAIN
    pkt.push(0u8); // channel_id
    pkt.extend_from_slice(&1u32.to_le_bytes()); // num_common_caps
    pkt.extend_from_slice(&0u32.to_le_bytes()); // num_channel_caps
    pkt.extend_from_slice(&16u32.to_le_bytes()); // caps_offset
    pkt.extend_from_slice(&0x0Bu32.to_le_bytes()); // AUTH_SELECTION | AUTH_SPICE

    let mut server_version = None;
    let mut detail = "TCP Port Open".to_string();
    let mut security_mode = if use_http_connect {
        "SPICE via HTTP CONNECT Proxy".to_string()
    } else {
        "SPICE Ticket / RSA-OAEP".to_string()
    };
    let mut warning = None;

    if stream.write_all(&pkt).is_ok() {
        let mut reply_hdr = [0u8; 20];
        if let Ok(n) = stream.read(&mut reply_hdr) {
            if n >= 16 && &reply_hdr[0..4] == b"REDQ" {
                let maj = u32::from_le_bytes([reply_hdr[4], reply_hdr[5], reply_hdr[6], reply_hdr[7]]);
                let min = u32::from_le_bytes([reply_hdr[8], reply_hdr[9], reply_hdr[10], reply_hdr[11]]);
                let err_code = if n >= 20 {
                    u32::from_le_bytes([reply_hdr[16], reply_hdr[17], reply_hdr[18], reply_hdr[19]])
                } else {
                    0
                };
                server_version = Some(format!("SPICE {}.{}", maj, min));
                detail = format!("REDQ Link Verified · SPICE {}.{}", maj, min);
                if err_code != 0 {
                    warning = Some(format!("SPICE Link Status Code {}", err_code));
                }
            } else if n >= 2 && reply_hdr[0] == 0x16 {
                // TLS Alert / ServerHello -> port is TLS-only SPICE port
                security_mode = "SPICE TLS Channel (x509)".to_string();
                detail = "TLS-Encrypted SPICE Port Verified".to_string();
            }
        }
    }

    Ok(ProtocolProbeResult {
        reachable: true,
        latency_ms,
        protocol_detail: detail,
        security_mode,
        server_version,
        via_tunnel,
        warning,
    })
}

// ============================================================================
// Tauri Commands for Graphical Remote Desktops (VNC / RDP / SPICE)
// ============================================================================

#[tauri::command]
pub fn detect_graphical_protocol_clients() -> DetectedClients {
    detect_graphical_clients()
}

#[tauri::command]
pub async fn connect_vnc_session(
    app: AppHandle,
    state: tauri::State<'_, GraphicalSessionManager>,
    options: VncSessionOptions,
) -> Result<VncInitPayload, String> {
    state.connect_vnc(app, options).await
}

#[tauri::command]
pub fn vnc_pointer_event(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
    button_mask: u8,
    x: u16,
    y: u16,
) -> Result<(), String> {
    state.send_vnc_pointer(&session_id, button_mask, x, y)
}

#[tauri::command]
pub fn vnc_key_event(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
    down: bool,
    keysym: u32,
) -> Result<(), String> {
    state.send_vnc_key(&session_id, down, keysym)
}

#[tauri::command]
pub fn vnc_client_cut_text(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
    text: String,
) -> Result<(), String> {
    state.send_vnc_cut_text(&session_id, text)
}

#[tauri::command]
pub fn vnc_request_refresh(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
) -> Result<(), String> {
    state.request_vnc_refresh(&session_id)
}

#[tauri::command]
pub fn disconnect_vnc_session(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
) -> Result<(), String> {
    state.disconnect_vnc(&session_id);
    Ok(())
}

#[tauri::command]
pub async fn launch_external_vnc_session(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
    host: String,
    port: u16,
) -> Result<ExternalLaunchResult, String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.launch_external_vnc(session_id, host, port))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn probe_rdp_endpoint(
    host: String,
    port: u16,
    jump_host: Option<String>,
    password: Option<String>,
    ssh_key_path: Option<String>,
) -> Result<ProtocolProbeResult, String> {
    tokio::task::spawn_blocking(move || {
        probe_rdp_server(
            &host,
            port,
            jump_host.as_deref(),
            password.as_deref(),
            ssh_key_path.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("RDP probe task error: {}", e))?
}

#[tauri::command]
pub async fn launch_rdp_session(
    state: tauri::State<'_, GraphicalSessionManager>,
    options: RdpLaunchOptions,
) -> Result<ExternalLaunchResult, String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.launch_rdp(options))
        .await
        .map_err(|e| format!("RDP launch task error: {}", e))?
}

#[tauri::command]
pub fn generate_rdp_file_text(options: RdpLaunchOptions) -> String {
    let endpoint = if options.port == 3389 {
        options.host.trim().to_string()
    } else {
        format!("{}:{}", options.host.trim(), options.port)
    };
    generate_rdp_profile_content(
        &endpoint,
        options.user.as_deref(),
        options.resolution.as_deref(),
        options.clipboard.unwrap_or(true),
        options.audio_mode.unwrap_or(0),
        options.redirect_drives.unwrap_or(false),
    )
}

#[tauri::command]
pub async fn probe_spice_endpoint(
    host: String,
    port: u16,
    proxy: Option<String>,
    jump_host: Option<String>,
    password: Option<String>,
    ssh_key_path: Option<String>,
) -> Result<ProtocolProbeResult, String> {
    tokio::task::spawn_blocking(move || {
        probe_spice_server(
            &host,
            port,
            proxy.as_deref(),
            jump_host.as_deref(),
            password.as_deref(),
            ssh_key_path.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("SPICE probe task error: {}", e))?
}

#[tauri::command]
pub async fn launch_spice_session(
    state: tauri::State<'_, GraphicalSessionManager>,
    options: SpiceLaunchOptions,
) -> Result<ExternalLaunchResult, String> {
    let mgr = state.inner().clone();
    tokio::task::spawn_blocking(move || mgr.launch_spice(options))
        .await
        .map_err(|e| format!("SPICE launch task error: {}", e))?
}

#[tauri::command]
pub fn parse_spice_vv_content(content: String) -> Result<SpiceVvConfig, String> {
    parse_spice_vv(&content)
}

#[tauri::command]
pub fn generate_spice_vv_text(options: SpiceLaunchOptions) -> String {
    generate_spice_vv_file(&options)
}

#[tauri::command]
pub fn check_graphical_process_alive(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
) -> Option<String> {
    state.is_external_alive(&session_id)
}

#[tauri::command]
pub fn disconnect_graphical_session(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
) -> Result<bool, String> {
    state.disconnect_vnc(&session_id);
    state.stop_ws_bridge(&session_id);
    Ok(state.disconnect_external(&session_id))
}

// ============================================================================
// Pure-Rust RFC 6455 WebSocket <-> TCP / HTTP-CONNECT Local Proxy Bridge
// ============================================================================

fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64) * 8;
    let mut padded = data.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

pub fn compute_ws_accept_key(client_key: &str) -> String {
    let combined = format!("{}258EAFA5-E914-47DA-95CA-C5AB0DC85B11", client_key.trim());
    let digest = sha1_digest(combined.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(digest)
}

async fn relay_ws_to_tcp_client(
    mut ws_stream: tokio::net::TcpStream,
    target_host: String,
    target_port: u16,
    http_proxy: Option<String>,
) -> Result<(), String> {
    // 1. Read HTTP Upgrade headers from browser WebSocket client
    let mut req_buf = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    while req_buf.len() < 8192 {
        let n = ws_stream
            .read(&mut byte)
            .await
            .map_err(|e| format!("WS handshake read failed: {}", e))?;
        if n == 0 {
            return Err("Closed before WS handshake".to_string());
        }
        req_buf.push(byte[0]);
        if req_buf.ends_with(b"\r\n\r\n") {
            break;
        }
    }

    let headers_str = String::from_utf8_lossy(&req_buf);
    let mut ws_key = None;
    let mut subproto = None;
    for line in headers_str.lines() {
        if let Some((k, v)) = line.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            if kl == "sec-websocket-key" {
                ws_key = Some(v.trim().to_string());
            } else if kl == "sec-websocket-protocol" && v.to_ascii_lowercase().contains("binary") {
                subproto = Some("binary");
            }
        }
    }
    let key = ws_key.ok_or_else(|| "Missing Sec-WebSocket-Key header".to_string())?;
    let accept = compute_ws_accept_key(&key);

    // 2. Connect upstream TCP (direct or via HTTP CONNECT proxy)
    let upstream = if let Some(px) = http_proxy.filter(|s| !s.trim().is_empty()) {
        let clean = px
            .trim()
            .trim_start_matches("http://")
            .trim_start_matches("https://")
            .trim_end_matches('/');
        let addr = if clean.contains(':') {
            clean.to_string()
        } else {
            format!("{}:3128", clean)
        };
        let mut s = tokio::net::TcpStream::connect(&addr)
            .await
            .map_err(|e| format!("Proxy connect failed: {}", e))?;
        let connect_cmd = format!(
            "CONNECT {}:{} HTTP/1.1\r\nHost: {}:{}\r\n\r\n",
            target_host, target_port, target_host, target_port
        );
        s.write_all(connect_cmd.as_bytes())
            .await
            .map_err(|e| format!("Proxy write failed: {}", e))?;
        let mut pr = Vec::with_capacity(256);
        while pr.len() < 4096 {
            let n = s.read(&mut byte).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            pr.push(byte[0]);
            if pr.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        if !String::from_utf8_lossy(&pr).contains(" 200 ") {
            return Err("Proxy rejected CONNECT".to_string());
        }
        s
    } else {
        tokio::net::TcpStream::connect(format!("{}:{}", target_host, target_port))
            .await
            .map_err(|e| format!("Upstream connect failed: {}", e))?
    };

    let _ = upstream.set_nodelay(true);
    let _ = ws_stream.set_nodelay(true);

    // 3. Complete WebSocket 101 Switching Protocols response
    let proto_hdr = subproto
        .map(|p| format!("Sec-WebSocket-Protocol: {}\r\n", p))
        .unwrap_or_default();
    let resp = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n{}\r\n",
        accept, proto_hdr
    );
    ws_stream
        .write_all(resp.as_bytes())
        .await
        .map_err(|e| format!("WS upgrade reply failed: {}", e))?;

    // 4. Bidirectional frame relay (WS binary frames <-> raw TCP bytes)
    let (mut ws_rd, mut ws_wr) = ws_stream.into_split();
    let (mut tcp_rd, mut tcp_wr) = upstream.into_split();

    let ws_to_tcp = tokio::spawn(async move {
        let mut hdr = [0u8; 2];
        while ws_rd.read_exact(&mut hdr).await.is_ok() {
            let opcode = hdr[0] & 0x0F;
            let masked = (hdr[1] & 0x80) != 0;
            let mut payload_len = (hdr[1] & 0x7F) as usize;
            if payload_len == 126 {
                let mut ext = [0u8; 2];
                if ws_rd.read_exact(&mut ext).await.is_err() {
                    break;
                }
                payload_len = u16::from_be_bytes(ext) as usize;
            } else if payload_len == 127 {
                let mut ext = [0u8; 8];
                if ws_rd.read_exact(&mut ext).await.is_err() {
                    break;
                }
                payload_len = (u64::from_be_bytes(ext) as usize).min(16 * 1024 * 1024);
            }
            let mut mask_key = [0u8; 4];
            if masked && ws_rd.read_exact(&mut mask_key).await.is_err() {
                break;
            }
            if opcode == 8 {
                break; // Close frame
            }
            let mut data = vec![0u8; payload_len];
            if payload_len > 0 && ws_rd.read_exact(&mut data).await.is_err() {
                break;
            }
            if masked {
                for (idx, b) in data.iter_mut().enumerate() {
                    *b ^= mask_key[idx & 3];
                }
            }
            if (opcode == 1 || opcode == 2 || opcode == 0) && !data.is_empty() {
                if tcp_wr.write_all(&data).await.is_err() {
                    break;
                }
            }
        }
    });

    let tcp_to_ws = tokio::spawn(async move {
        let mut buf = [0u8; 16384];
        while let Ok(n) = tcp_rd.read(&mut buf).await {
            if n == 0 {
                break;
            }
            let mut frame = Vec::with_capacity(10 + n);
            frame.push(0x82); // FIN=1, opcode=2 (Binary)
            if n < 126 {
                frame.push(n as u8);
            } else {
                frame.push(126);
                frame.extend_from_slice(&(n as u16).to_be_bytes());
            }
            frame.extend_from_slice(&buf[..n]);
            if ws_wr.write_all(&frame).await.is_err() {
                break;
            }
        }
    });

    let _ = tokio::select! {
        _ = ws_to_tcp => {},
        _ = tcp_to_ws => {},
    };
    Ok(())
}

#[tauri::command]
pub async fn start_ws_tcp_bridge(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
    host: String,
    port: u16,
    proxy: Option<String>,
    jump_host: Option<String>,
    password: Option<String>,
    ssh_key_path: Option<String>,
) -> Result<WsBridgeInfo, String> {
    state.stop_ws_bridge(&session_id);

    let mut tunnel_holder: Option<Arc<Mutex<SshPortTunnel>>> = None;
    let (upstream_host, upstream_port, via_tunnel, effective_proxy) = if let Some(jh) =
        jump_host.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    {
        let rh = host.trim().to_string();
        let pw = password.clone();
        let kp = ssh_key_path.clone();
        let tun = tokio::task::spawn_blocking(move || {
            SshPortTunnel::establish(&jh, &rh, port, pw.as_deref(), kp.as_deref())
        })
        .await
        .map_err(|e| format!("Tunnel task error: {}", e))??;
        let lp = tun.local_port;
        tunnel_holder = Some(Arc::new(Mutex::new(tun)));
        ("127.0.0.1".to_string(), lp, true, None)
    } else {
        (host.trim().to_string(), port, false, proxy)
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed binding local WS bridge port: {}", e))?;
    let local_port = listener
        .local_addr()
        .map_err(|e| format!("Failed querying local WS bridge addr: {}", e))?
        .port();

    let ws_url = format!("ws://127.0.0.1:{}", local_port);
    let alive = Arc::new(AtomicBool::new(true));
    let alive_worker = Arc::clone(&alive);

    let task = tokio::spawn(async move {
        while alive_worker.load(Ordering::SeqCst) {
            if let Ok((sock, _)) = listener.accept().await {
                let th = upstream_host.clone();
                let prx = effective_proxy.clone();
                tokio::spawn(async move {
                    let _ = relay_ws_to_tcp_client(sock, th, upstream_port, prx).await;
                });
            } else {
                break;
            }
        }
    });

    state
        .ws_bridges
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            session_id,
            ActiveWsBridge {
                alive,
                task,
                _tunnel: tunnel_holder,
            },
        );

    Ok(WsBridgeInfo {
        ws_url,
        local_port,
        via_tunnel,
    })
}

#[tauri::command]
pub fn stop_ws_tcp_bridge(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
) -> Result<(), String> {
    state.stop_ws_bridge(&session_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rfc6455_ws_accept_vector() {
        let accept = compute_ws_accept_key("dGhlIHNhbXBsZSBub25jZQ==");
        assert_eq!(accept, "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    #[test]
    fn test_fips_des_known_answer() {
        let key = [0x13, 0x34, 0x57, 0x79, 0x9B, 0xBC, 0xDF, 0xF1];
        let plain = [0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF];
        let cipher = des_encrypt_block(key, plain);
        assert_eq!(cipher, [0x85, 0xE8, 0x13, 0x54, 0x0F, 0x0A, 0xB4, 0x05]);
    }

    #[test]
    fn test_parse_spice_vv_proxmox_format() {
        let sample = "[virt-viewer]\ntype=spice\nhost=pve-node1.internal\nport=3128\ntls-port=61000\npassword=TICKET123\nproxy=http://10.0.0.10:3128\ntitle=VM 102\n";
        let cfg = parse_spice_vv(sample).expect("parse vv");
        assert_eq!(cfg.host, "pve-node1.internal");
        assert_eq!(cfg.port, Some(3128));
        assert_eq!(cfg.tls_port, Some(61000));
        assert_eq!(cfg.password.as_deref(), Some("TICKET123"));
        assert_eq!(cfg.proxy.as_deref(), Some("http://10.0.0.10:3128"));
    }
}
