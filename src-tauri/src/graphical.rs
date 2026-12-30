use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use flate2::write::ZlibEncoder;
use flate2::{Compression, Decompress, FlushDecompress};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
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

pub fn extract_jump_hostname(jump_host: &str) -> String {
    let trimmed = jump_host.trim();
    let without_user = trimmed.rsplit_once('@').map(|(_, h)| h).unwrap_or(trimmed);
    if let Some(rest) = without_user.strip_prefix('[') {
        rest.split_once(']')
            .map(|(h, _)| h)
            .unwrap_or(without_user)
            .to_string()
    } else if let Some((h, p)) = without_user.rsplit_once(':') {
        if p.parse::<u16>().is_ok() {
            h.to_string()
        } else {
            without_user.to_string()
        }
    } else {
        without_user.to_string()
    }
}

pub struct SshPortTunnel {
    pub local_port: u16,
    pub forward_host: String,
    child: Child,
    cleanup_dir: Option<PathBuf>,
}

pub(crate) fn resolve_jump_host_otp(app: &AppHandle, entry_id: Option<&str>) -> Option<String> {
    let tid = entry_id.map(str::trim).filter(|s| !s.is_empty())?;
    let vm = app.try_state::<crate::vault::VaultManager>()?;
    match crate::totp::generate_code_for_entry(&vm, tid, 4) {
        Ok(live) if !live.code.trim().is_empty() => Some(live.code),
        _ => None,
    }
}

impl SshPortTunnel {
    pub fn establish(
        jump_host: &str,
        remote_host: &str,
        remote_port: u16,
        ssh_password: Option<&str>,
        ssh_key_path: Option<&str>,
    ) -> Result<Self, String> {
        Self::establish_with_options(
            jump_host,
            remote_host,
            remote_port,
            ssh_password,
            ssh_key_path,
            None,
            true,
        )
    }

    pub fn establish_with_otp(
        jump_host: &str,
        remote_host: &str,
        remote_port: u16,
        ssh_password: Option<&str>,
        ssh_key_path: Option<&str>,
        ssh_otp_code: Option<&str>,
    ) -> Result<Self, String> {
        Self::establish_with_options(
            jump_host,
            remote_host,
            remote_port,
            ssh_password,
            ssh_key_path,
            ssh_otp_code,
            true,
        )
    }

    pub fn establish_exact(
        jump_host: &str,
        remote_host: &str,
        remote_port: u16,
        ssh_password: Option<&str>,
        ssh_key_path: Option<&str>,
    ) -> Result<Self, String> {
        Self::establish_with_options(
            jump_host,
            remote_host,
            remote_port,
            ssh_password,
            ssh_key_path,
            None,
            false,
        )
    }

    pub fn establish_exact_with_otp(
        jump_host: &str,
        remote_host: &str,
        remote_port: u16,
        ssh_password: Option<&str>,
        ssh_key_path: Option<&str>,
        ssh_otp_code: Option<&str>,
    ) -> Result<Self, String> {
        Self::establish_with_options(
            jump_host,
            remote_host,
            remote_port,
            ssh_password,
            ssh_key_path,
            ssh_otp_code,
            false,
        )
    }

    fn establish_with_options(
        jump_host: &str,
        remote_host: &str,
        remote_port: u16,
        ssh_password: Option<&str>,
        ssh_key_path: Option<&str>,
        ssh_otp_code: Option<&str>,
        prefer_loopback_on_same_host: bool,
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

        // When tunneling directly to a service running on the same host as the SSH jump server
        // (e.g. target=10.0.2.200 and jump=root@10.0.2.200:22), prefer 127.0.0.1 on the remote
        // host so services bound with `-localhost yes` (VNC/SPICE/xrdp) as well as 0.0.0.0 work
        // without requiring users to manually rewrite the target host to 127.0.0.1.
        let jump_hostname = extract_jump_hostname(trimmed_jump);
        let remote_trimmed = remote_host.trim();
        let forward_host = if prefer_loopback_on_same_host
            && !jump_hostname.is_empty()
            && remote_trimmed.eq_ignore_ascii_case(&jump_hostname)
        {
            "127.0.0.1".to_string()
        } else {
            remote_trimmed.to_string()
        };

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to allocate local tunnel port: {}", e))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect local tunnel port: {}", e))?
            .port();
        drop(listener);

        let ssh_bin = crate::resolve_ssh_binary();
        let mut cmd = Command::new(&ssh_bin);
        cmd.args([
            "-v",
            "-N",
            "-p",
            &jump_port.to_string(),
            "-L",
            &format!("127.0.0.1:{}:{}:{}", local_port, forward_host, remote_port),
            "-o",
            "ExitOnForwardFailure=yes",
        ]);
        for arg in remote::build_common_ssh_transport_args(&remote::SshTransportOptions {
            connect_timeout_secs: 8,
            server_alive_interval_secs: 15,
            server_alive_count_max: Some(3),
            num_password_prompts: 1,
            log_level_error: false,
            batch_mode_no: false,
            low_delay_qos: true,
            disable_compression: true,
            canonicalize_hostname_no: false,
            check_host_ip_no: false,
            tcp_keepalive: true,
            algorithms: Some("legacy"),
        }) {
            cmd.arg(arg);
        }

        let has_key = ssh_key_path.map(|s| !s.trim().is_empty()).unwrap_or(false);
        let has_pass = ssh_password.map(|p| !p.is_empty()).unwrap_or(false);
        let otp_trimmed = ssh_otp_code.map(str::trim).filter(|s| !s.is_empty());
        let has_otp = otp_trimmed.is_some();

        if let Some(k) = ssh_key_path.filter(|s| !s.trim().is_empty()) {
            cmd.args(["-i", k.trim()]);
        }

        let mut cleanup_dir = None;
        if has_pass || has_otp {
            cmd.args(["-o", "BatchMode=no"]);
            if !has_key {
                cmd.args([
                    "-o",
                    "PubkeyAuthentication=no",
                    "-o",
                    "PreferredAuthentications=keyboard-interactive,password",
                ]);
            }
            if let Some((script_path, auth_dir)) = remote::create_ssh_askpass_dir_with_otp(
                ssh_password.unwrap_or(""),
                otp_trimmed,
                "gtunnel",
            ) {
                cmd.env("SSH_ASKPASS", script_path.to_string_lossy().to_string());
                cmd.env("ATERMIO_ASKPASS_DIR", auth_dir.to_string_lossy().to_string());
                cmd.env("SSH_ASKPASS_REQUIRE", "force");
                cmd.env("DISPLAY", "1");
                cleanup_dir = Some(auth_dir);
            }
        } else {
            // No tunnel password or OTP provided: try SSH keys / ssh-agent non-interactively
            // and fail fast with SSH_TUNNEL_AUTH_REQUIRED / SSH_TUNNEL_2FA_REQUIRED if needed.
            cmd.args(["-o", "BatchMode=yes"]);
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

        // Monitor OpenSSH `-v` stderr in a dedicated drain thread so we detect local port
        // forwarding readiness WITHOUT opening a spurious probe TCP connection to the remote
        // VNC/RDP/SPICE service (which triggers TigerVNC's "Too many security failures" blacklist)
        // and continuously drain stderr so the pipe never fills on long-lived tunnels.
        enum TunnelSignal {
            Listening,
            Ready,
            Closed(String),
        }
        let (sig_tx, sig_rx) = std::sync::mpsc::channel::<TunnelSignal>();
        if let Some(se) = child.stderr.take() {
            std::thread::spawn(move || {
                use std::io::BufRead;
                let reader = std::io::BufReader::new(se);
                let mut non_debug_lines: Vec<String> = Vec::new();
                let mut all_tail: Vec<String> = Vec::new();
                let mut signaled_ready = false;
                let mut signaled_listening = false;
                for line_res in reader.lines() {
                    let Ok(line) = line_res else {
                        break;
                    };
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let lower = trimmed.to_lowercase();
                    if !lower.starts_with("debug1:")
                        && !lower.starts_with("debug2:")
                        && !lower.starts_with("debug3:")
                        && !lower.starts_with("warning: permanently added")
                    {
                        if non_debug_lines.len() < 16 {
                            non_debug_lines.push(trimmed.to_string());
                        }
                    }
                    if all_tail.len() >= 20 {
                        all_tail.remove(0);
                    }
                    all_tail.push(trimmed.to_string());

                    if !signaled_ready {
                        if lower.contains("entering interactive session")
                            || lower.contains("pledge: network")
                        {
                            signaled_ready = true;
                            let _ = sig_tx.send(TunnelSignal::Ready);
                        } else if !signaled_listening
                            && lower.contains("local forwarding listening on")
                        {
                            signaled_listening = true;
                            let _ = sig_tx.send(TunnelSignal::Listening);
                        }
                    }
                }
                if !signaled_ready {
                    let summary = if !non_debug_lines.is_empty() {
                        non_debug_lines.join(" | ")
                    } else {
                        all_tail.join(" | ")
                    };
                    let _ = sig_tx.send(TunnelSignal::Closed(summary));
                }
            });
        }

        let deadline = Instant::now() + Duration::from_secs(8);
        let mut listening_since: Option<Instant> = None;
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let wait_slice = if listening_since.is_some() {
                remaining.min(Duration::from_millis(40))
            } else {
                remaining.min(Duration::from_millis(120))
            };
            match sig_rx.recv_timeout(wait_slice) {
                Ok(TunnelSignal::Ready) => {
                    if let Some(p) = cleanup_dir.take() {
                        let _ = std::fs::remove_dir_all(p);
                    }
                    return Ok(Self {
                        local_port,
                        forward_host,
                        child,
                        cleanup_dir: None,
                    });
                }
                Ok(TunnelSignal::Listening) => {
                    if listening_since.is_none() {
                        listening_since = Some(Instant::now());
                    }
                }
                Ok(TunnelSignal::Closed(err_summary)) => {
                    let status_code = child.wait().ok().and_then(|s| s.code());
                    let otp_requested_prompt = cleanup_dir
                        .as_deref()
                        .and_then(remote::read_askpass_otp_requested_prompt);
                    if let Some(p) = cleanup_dir.take() {
                        let _ = std::fs::remove_dir_all(p);
                    }
                    if let Some(otp_prompt) = otp_requested_prompt {
                        return Err(format!(
                            "SSH_TUNNEL_2FA_REQUIRED: SSH jump host {} requires a 2FA code ({}). Bind a 2FA token in Tunnel & Proxy settings.",
                            jump_target, otp_prompt
                        ));
                    }
                    let trimmed_err = err_summary.trim();
                    let lower_err = trimmed_err.to_lowercase();
                    if !has_otp && lower_err.contains("permission denied (keyboard-interactive)") {
                        return Err(format!(
                            "SSH_TUNNEL_2FA_REQUIRED: SSH jump host {} requires keyboard-interactive 2FA ({}). Bind a 2FA token in Tunnel & Proxy settings.",
                            jump_target, trimmed_err
                        ));
                    }
                    let is_auth_err = lower_err.contains("permission denied")
                        || lower_err.contains("authentication failed")
                        || lower_err.contains("publickey,password")
                        || lower_err.contains("keyboard-interactive");
                    if is_auth_err {
                        let prefix = if has_pass {
                            "SSH_TUNNEL_AUTH_FAILED"
                        } else {
                            "SSH_TUNNEL_AUTH_REQUIRED"
                        };
                        return Err(format!(
                            "{}: SSH tunnel authentication via {} failed ({})",
                            prefix, jump_target, trimmed_err
                        ));
                    }
                    return Err(format!(
                        "SSH jump tunnel exited (code {:?}): {}",
                        status_code, trimmed_err
                    ));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if let Some(since) = listening_since {
                        if since.elapsed() >= Duration::from_millis(120)
                            && child.try_wait().ok().flatten().is_none()
                        {
                            if let Some(p) = cleanup_dir.take() {
                                let _ = std::fs::remove_dir_all(p);
                            }
                            return Ok(Self {
                                local_port,
                                forward_host,
                                child,
                                cleanup_dir: None,
                            });
                        }
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    let status_code = child.wait().ok().and_then(|s| s.code());
                    if let Some(p) = cleanup_dir.take() {
                        let _ = std::fs::remove_dir_all(p);
                    }
                    return Err(format!(
                        "SSH jump tunnel closed unexpectedly (code {:?})",
                        status_code
                    ));
                }
            }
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
    pub jump_host_password: Option<String>,
    #[serde(default)]
    pub jump_host_totp_entry_id: Option<String>,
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
pub struct VncCursorPayload {
    pub data_url: Option<String>,
    pub hot_x: u16,
    pub hot_y: u16,
}

struct VncFramebufferState {
    width: u16,
    height: u16,
    rgba: Vec<u8>,
    dirty_rects: Vec<(u16, u16, u16, u16)>,
    notify_pending: bool,
    resized: bool,
    supports_resize: bool,
}

impl VncFramebufferState {
    fn new(width: u16, height: u16) -> Self {
        let w = width.max(1);
        let h = height.max(1);
        let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 12;
            px[1] = 18;
            px[2] = 32;
            px[3] = 255;
        }
        Self {
            width: w,
            height: h,
            rgba,
            dirty_rects: Vec::with_capacity(16),
            notify_pending: false,
            resized: false,
            supports_resize: false,
        }
    }

    fn mark_dirty(&mut self, x: u16, y: u16, w: u16, h: u16) {
        let mut x0 = x.min(self.width);
        let mut y0 = y.min(self.height);
        let mut x1 = x.saturating_add(w).min(self.width);
        let mut y1 = y.saturating_add(h).min(self.height);
        if x1 <= x0 || y1 <= y0 {
            return;
        }

        // Coalesce overlapping or nearby (within 16px) rectangles to keep IPC overhead tiny
        // without merging distant opposite-corner updates into a full-screen 5.5MB copy.
        let margin: u16 = 16;
        let mut i = 0;
        while i < self.dirty_rects.len() {
            let (ox0, oy0, ox1, oy1) = self.dirty_rects[i];
            if x0 <= ox1.saturating_add(margin)
                && ox0 <= x1.saturating_add(margin)
                && y0 <= oy1.saturating_add(margin)
                && oy0 <= y1.saturating_add(margin)
            {
                x0 = x0.min(ox0);
                y0 = y0.min(oy0);
                x1 = x1.max(ox1);
                y1 = y1.max(oy1);
                self.dirty_rects.swap_remove(i);
            } else {
                i += 1;
            }
        }
        self.dirty_rects.push((x0, y0, x1, y1));

        // Safety cap: if too many disjoint fragments accumulate, merge into one bounding box
        if self.dirty_rects.len() > 16 {
            let mut bx0 = self.width;
            let mut by0 = self.height;
            let mut bx1 = 0u16;
            let mut by1 = 0u16;
            for &(rx0, ry0, rx1, ry1) in &self.dirty_rects {
                bx0 = bx0.min(rx0);
                by0 = by0.min(ry0);
                bx1 = bx1.max(rx1);
                by1 = by1.max(ry1);
            }
            self.dirty_rects.clear();
            self.dirty_rects.push((bx0, by0, bx1, by1));
        }
    }

    fn fill_solid_rgb(&mut self, rx: u16, ry: u16, rw: u16, rh: u16, rgb: [u8; 3]) {
        if rx >= self.width || ry >= self.height || rw == 0 || rh == 0 {
            return;
        }
        let copy_w = rw.min(self.width - rx) as usize;
        let copy_h = rh.min(self.height - ry) as usize;
        let dst_stride = (self.width as usize) * 4;
        let px_bytes = [rgb[0], rgb[1], rgb[2], 255];
        for row in 0..copy_h {
            let d_off = ((ry as usize) + row) * dst_stride + (rx as usize) * 4;
            let end = d_off + copy_w * 4;
            if end <= self.rgba.len() {
                for dst in self.rgba[d_off..end].chunks_exact_mut(4) {
                    dst.copy_from_slice(&px_bytes);
                }
            }
        }
        self.mark_dirty(rx, ry, copy_w as u16, copy_h as u16);
    }

    fn blit_rgb24(&mut self, rx: u16, ry: u16, rw: u16, rh: u16, src_rgb: &[u8]) {
        if rx >= self.width || ry >= self.height || rw == 0 || rh == 0 {
            return;
        }
        let copy_w = rw.min(self.width - rx) as usize;
        let copy_h = rh.min(self.height - ry) as usize;
        let src_stride = (rw as usize) * 3;
        let dst_stride = (self.width as usize) * 4;
        for row in 0..copy_h {
            let s_off = row * src_stride;
            let d_off = ((ry as usize) + row) * dst_stride + (rx as usize) * 4;
            if s_off + copy_w * 3 <= src_rgb.len() && d_off + copy_w * 4 <= self.rgba.len() {
                let s_row = &src_rgb[s_off..s_off + copy_w * 3];
                let d_row = &mut self.rgba[d_off..d_off + copy_w * 4];
                for col in 0..copy_w {
                    let si = col * 3;
                    let di = col * 4;
                    d_row[di] = s_row[si];
                    d_row[di + 1] = s_row[si + 1];
                    d_row[di + 2] = s_row[si + 2];
                    d_row[di + 3] = 255;
                }
            }
        }
        self.mark_dirty(rx, ry, copy_w as u16, copy_h as u16);
    }

    fn blit_rgba(&mut self, rx: u16, ry: u16, rw: u16, rh: u16, src: &[u8]) {
        if rx >= self.width || ry >= self.height || rw == 0 || rh == 0 {
            return;
        }
        let copy_w = rw.min(self.width - rx) as usize;
        let copy_h = rh.min(self.height - ry) as usize;
        let src_stride = (rw as usize) * 4;
        let dst_stride = (self.width as usize) * 4;
        let row_bytes = copy_w * 4;
        for row in 0..copy_h {
            let s_off = row * src_stride;
            let d_off = ((ry as usize) + row) * dst_stride + (rx as usize) * 4;
            if s_off + row_bytes <= src.len() && d_off + row_bytes <= self.rgba.len() {
                self.rgba[d_off..d_off + row_bytes].copy_from_slice(&src[s_off..s_off + row_bytes]);
            }
        }
        self.mark_dirty(rx, ry, copy_w as u16, copy_h as u16);
    }

    fn copy_rect(&mut self, dx: u16, dy: u16, rw: u16, rh: u16, sx: u16, sy: u16) {
        if dx >= self.width || dy >= self.height || sx >= self.width || sy >= self.height || rw == 0 || rh == 0 {
            return;
        }
        let copy_w = rw.min(self.width - dx).min(self.width - sx) as usize;
        let copy_h = rh.min(self.height - dy).min(self.height - sy) as usize;
        if copy_w == 0 || copy_h == 0 || (dx == sx && dy == sy) {
            return;
        }
        let stride = (self.width as usize) * 4;
        let row_bytes = copy_w * 4;
        if dy > sy {
            for row in (0..copy_h).rev() {
                let s_off = ((sy as usize) + row) * stride + (sx as usize) * 4;
                let d_off = ((dy as usize) + row) * stride + (dx as usize) * 4;
                self.rgba.copy_within(s_off..s_off + row_bytes, d_off);
            }
        } else {
            for row in 0..copy_h {
                let s_off = ((sy as usize) + row) * stride + (sx as usize) * 4;
                let d_off = ((dy as usize) + row) * stride + (dx as usize) * 4;
                self.rgba.copy_within(s_off..s_off + row_bytes, d_off);
            }
        }
        self.mark_dirty(dx, dy, copy_w as u16, copy_h as u16);
    }

    fn resize(&mut self, nw: u16, nh: u16, supports_resize: bool) {
        if supports_resize {
            self.supports_resize = true;
        }
        let nw = nw.max(1);
        let nh = nh.max(1);
        if nw == self.width && nh == self.height {
            return;
        }
        let mut next = vec![0u8; (nw as usize) * (nh as usize) * 4];
        for px in next.chunks_exact_mut(4) {
            px[0] = 12;
            px[1] = 18;
            px[2] = 32;
            px[3] = 255;
        }
        let copy_w = self.width.min(nw) as usize;
        let copy_h = self.height.min(nh) as usize;
        let old_stride = (self.width as usize) * 4;
        let new_stride = (nw as usize) * 4;
        let row_bytes = copy_w * 4;
        for row in 0..copy_h {
            let s_off = row * old_stride;
            let d_off = row * new_stride;
            next[d_off..d_off + row_bytes].copy_from_slice(&self.rgba[s_off..s_off + row_bytes]);
        }
        self.width = nw;
        self.height = nh;
        self.rgba = next;
        self.resized = true;
        self.dirty_rects.clear();
        self.dirty_rects.push((0, 0, nw, nh));
    }
}

/// Inflates a complete zlib-compressed RFB block from a persistent stream (ZRLE / Tight).
fn inflate_zlib_stream_all(
    inflater: &mut Decompress,
    input: &[u8],
    max_out: usize,
) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((input.len().saturating_mul(4)).min(max_out).max(4096));
    let mut in_off = 0usize;
    let mut scratch = [0u8; 32768];
    loop {
        let before_in = inflater.total_in();
        let before_out = inflater.total_out();
        let status = inflater
            .decompress(&input[in_off..], &mut scratch, FlushDecompress::Sync)
            .map_err(|e| format!("zlib inflate error: {}", e))?;
        let consumed = (inflater.total_in() - before_in) as usize;
        let produced = (inflater.total_out() - before_out) as usize;
        in_off += consumed;
        if produced > 0 {
            if out.len().saturating_add(produced) > max_out {
                return Err("zlib inflated payload exceeded safety cap".to_string());
            }
            out.extend_from_slice(&scratch[..produced]);
        }
        if status == flate2::Status::StreamEnd {
            break;
        }
        if in_off >= input.len() && produced < scratch.len() {
            break;
        }
        if consumed == 0 && produced == 0 {
            break;
        }
    }
    Ok(out)
}

/// Inflates a zlib-compressed RFB block with a known exact uncompressed byte length (Tight / Zlib).
fn inflate_zlib_stream_exact(
    inflater: &mut Decompress,
    input: &[u8],
    expected_len: usize,
) -> Result<Vec<u8>, String> {
    let mut out = vec![0u8; expected_len];
    let mut in_off = 0usize;
    let mut out_off = 0usize;
    while out_off < expected_len && in_off <= input.len() {
        let before_in = inflater.total_in();
        let before_out = inflater.total_out();
        let status = inflater
            .decompress(&input[in_off..], &mut out[out_off..], FlushDecompress::Sync)
            .map_err(|e| format!("zlib inflate exact error: {}", e))?;
        let consumed = (inflater.total_in() - before_in) as usize;
        let produced = (inflater.total_out() - before_out) as usize;
        in_off += consumed;
        out_off += produced;
        if status == flate2::Status::StreamEnd || (consumed == 0 && produced == 0) {
            break;
        }
    }
    Ok(out)
}

/// Reads Tight compact 1..3-byte variable-length integer.
async fn read_tight_compact_len<R: AsyncReadExt + Unpin>(rd: &mut R) -> Result<usize, std::io::Error> {
    let b0 = rd.read_u8().await?;
    let mut len = (b0 & 0x7F) as usize;
    if (b0 & 0x80) != 0 {
        let b1 = rd.read_u8().await?;
        len |= ((b1 & 0x7F) as usize) << 7;
        if (b1 & 0x80) != 0 {
            let b2 = rd.read_u8().await?;
            len |= (b2 as usize) << 14;
        }
    }
    Ok(len)
}

/// Decodes an inflated RFC 6143 §7.7.6 ZRLE rectangle (3-byte RGB CPIXEL for 32bpp/depth-24 RGBA)
/// directly into the framebuffer RGBA buffer.
fn decode_zrle_rect_into_fb(
    fb: &mut VncFramebufferState,
    rx: u16,
    ry: u16,
    rw: u16,
    rh: u16,
    data: &[u8],
) -> Result<(), String> {
    let mut pos = 0usize;
    let w_total = rw as usize;
    let h_total = rh as usize;
    let mut tile_rgba = vec![0u8; 64 * 64 * 4];

    let mut ty = 0usize;
    while ty < h_total {
        let th = (h_total - ty).min(64);
        let mut tx = 0usize;
        while tx < w_total {
            let tw = (w_total - tx).min(64);
            let tile_pixels = tw * th;
            if pos >= data.len() {
                return Err("ZRLE stream truncated at tile header".to_string());
            }
            let sub = data[pos];
            pos += 1;

            let dst_x = rx.saturating_add(tx as u16);
            let dst_y = ry.saturating_add(ty as u16);

            match sub {
                0 => {
                    // Raw CPIXEL tile (3 bytes RGB per pixel)
                    let needed = tile_pixels * 3;
                    if pos + needed > data.len() {
                        return Err("ZRLE raw tile truncated".to_string());
                    }
                    fb.blit_rgb24(dst_x, dst_y, tw as u16, th as u16, &data[pos..pos + needed]);
                    pos += needed;
                }
                1 => {
                    // Solid tile (1 CPIXEL = 3 bytes)
                    if pos + 3 > data.len() {
                        return Err("ZRLE solid tile truncated".to_string());
                    }
                    let rgb = [data[pos], data[pos + 1], data[pos + 2]];
                    pos += 3;
                    fb.fill_solid_rgb(dst_x, dst_y, tw as u16, th as u16, rgb);
                }
                2..=16 => {
                    // Packed palette tile
                    let pal_size = sub as usize;
                    if pos + pal_size * 3 > data.len() {
                        return Err("ZRLE packed palette truncated".to_string());
                    }
                    let mut pal = [[0u8; 4]; 16];
                    for c in 0..pal_size {
                        pal[c] = [data[pos], data[pos + 1], data[pos + 2], 255];
                        pos += 3;
                    }
                    let bits: usize = if pal_size <= 2 {
                        1
                    } else if pal_size <= 4 {
                        2
                    } else {
                        4
                    };
                    let mask = (1u8 << bits) - 1;
                    let row_bytes = (tw * bits + 7) / 8;
                    if pos + row_bytes * th > data.len() {
                        return Err("ZRLE packed palette indices truncated".to_string());
                    }
                    for row in 0..th {
                        let rslice = &data[pos..pos + row_bytes];
                        pos += row_bytes;
                        let mut bit_off = 0usize;
                        for col in 0..tw {
                            let byte_val = rslice[bit_off >> 3];
                            let shift = 8 - bits - (bit_off & 7);
                            let idx = ((byte_val >> shift) & mask) as usize;
                            let px = pal[idx.min(pal_size - 1)];
                            let d = (row * tw + col) * 4;
                            tile_rgba[d..d + 4].copy_from_slice(&px);
                            bit_off += bits;
                        }
                    }
                    fb.blit_rgba(dst_x, dst_y, tw as u16, th as u16, &tile_rgba[..tile_pixels * 4]);
                }
                128 => {
                    // Plain RLE tile
                    let mut written = 0usize;
                    while written < tile_pixels {
                        if pos + 4 > data.len() {
                            return Err("ZRLE plain RLE truncated".to_string());
                        }
                        let px = [data[pos], data[pos + 1], data[pos + 2], 255];
                        pos += 3;
                        let mut run_len = 1usize;
                        loop {
                            if pos >= data.len() {
                                return Err("ZRLE plain RLE length truncated".to_string());
                            }
                            let b = data[pos];
                            pos += 1;
                            run_len += b as usize;
                            if b != 255 {
                                break;
                            }
                        }
                        let count = run_len.min(tile_pixels - written);
                        for k in 0..count {
                            let d = (written + k) * 4;
                            tile_rgba[d..d + 4].copy_from_slice(&px);
                        }
                        written += count;
                    }
                    fb.blit_rgba(dst_x, dst_y, tw as u16, th as u16, &tile_rgba[..tile_pixels * 4]);
                }
                130..=255 => {
                    // Palette RLE tile
                    let pal_size = (sub - 128) as usize;
                    if pos + pal_size * 3 > data.len() {
                        return Err("ZRLE palette RLE table truncated".to_string());
                    }
                    let mut pal = [[0u8; 4]; 128];
                    for c in 0..pal_size {
                        pal[c] = [data[pos], data[pos + 1], data[pos + 2], 255];
                        pos += 3;
                    }
                    let mut written = 0usize;
                    while written < tile_pixels {
                        if pos >= data.len() {
                            return Err("ZRLE palette RLE index truncated".to_string());
                        }
                        let b = data[pos];
                        pos += 1;
                        let idx = (b & 0x7F) as usize;
                        let px = pal[idx.min(pal_size - 1)];
                        let mut run_len = 1usize;
                        if (b & 0x80) != 0 {
                            loop {
                                if pos >= data.len() {
                                    return Err("ZRLE palette RLE length truncated".to_string());
                                }
                                let lb = data[pos];
                                pos += 1;
                                run_len += lb as usize;
                                if lb != 255 {
                                    break;
                                }
                            }
                        }
                        let count = run_len.min(tile_pixels - written);
                        for k in 0..count {
                            let d = (written + k) * 4;
                            tile_rgba[d..d + 4].copy_from_slice(&px);
                        }
                        written += count;
                    }
                    fb.blit_rgba(dst_x, dst_y, tw as u16, th as u16, &tile_rgba[..tile_pixels * 4]);
                }
                other => {
                    return Err(format!("Unsupported ZRLE tile subencoding {}", other));
                }
            }
            tx += 64;
        }
        ty += 64;
    }
    Ok(())
}

/// Decodes a Tight (encoding 7) GradientFilter (filter_id = 2) RGB24 buffer into RGBA32.
fn decode_tight_gradient_to_rgba(rw: usize, rh: usize, diff_rgb: &[u8]) -> Vec<u8> {
    let mut prev_row = vec![0u8; rw * 3];
    let mut cur_row = vec![0u8; rw * 3];
    let mut out = vec![0u8; rw * rh * 4];
    for y in 0..rh {
        let row_src = y * rw * 3;
        let row_dst = y * rw * 4;
        for x in 0..rw {
            let s = row_src + x * 3;
            let d = row_dst + x * 4;
            if s + 3 > diff_rgb.len() {
                break;
            }
            for c in 0..3 {
                let left = if x > 0 { cur_row[(x - 1) * 3 + c] as i32 } else { 0 };
                let above = prev_row[x * 3 + c] as i32;
                let above_left = if x > 0 { prev_row[(x - 1) * 3 + c] as i32 } else { 0 };
                let est = (left + above - above_left).clamp(0, 255);
                let val = ((est + diff_rgb[s + c] as i32) & 0xFF) as u8;
                cur_row[x * 3 + c] = val;
                out[d + c] = val;
            }
            out[d + 3] = 255;
        }
        std::mem::swap(&mut prev_row, &mut cur_row);
    }
    out
}

#[inline]
fn fill_opaque_alpha_fast(raw: &mut [u8]) {
    let mut chunks = raw.chunks_exact_mut(64);
    for c in &mut chunks {
        c[3] = 255;
        c[7] = 255;
        c[11] = 255;
        c[15] = 255;
        c[19] = 255;
        c[23] = 255;
        c[27] = 255;
        c[31] = 255;
        c[35] = 255;
        c[39] = 255;
        c[43] = 255;
        c[47] = 255;
        c[51] = 255;
        c[55] = 255;
        c[59] = 255;
        c[63] = 255;
    }
    for px in chunks.into_remainder().chunks_exact_mut(4) {
        px[3] = 255;
    }
}

// ============================================================================
// RFB Extended Clipboard (Pseudo-Encoding -1063131698 / 0xC0A1E5CE)
// ============================================================================

const RFB_EXT_CLIP_PSEUDO_ENCODING: i32 = -1063131698; // 0xC0A1E5CE
const RFB_EXT_CLIP_FORMAT_TEXT: u32 = 1 << 0;
const RFB_EXT_CLIP_FORMAT_MASK: u32 = 0x0000_FFFF;
const RFB_EXT_CLIP_ACTION_CAPS: u32 = 1 << 24;
const RFB_EXT_CLIP_ACTION_REQUEST: u32 = 1 << 25;
const RFB_EXT_CLIP_ACTION_PEEK: u32 = 1 << 26;
const RFB_EXT_CLIP_ACTION_NOTIFY: u32 = 1 << 27;
const RFB_EXT_CLIP_ACTION_PROVIDE: u32 = 1 << 28;
const RFB_EXT_CLIP_ACTION_MASK: u32 = 0xFF00_0000;
const RFB_EXT_CLIP_MAX_UNSOLICITED_TEXT: u32 = 1024 * 1024; // 1 MiB
const RFB_EXT_CLIP_MAX_INFLATE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB cap

#[derive(Debug, Clone, Default)]
struct VncExtClipState {
    enabled: bool,
    server_actions: u32,
    server_formats: u32,
    server_max_unsolicited_text: u32,
    last_client_text: String,
}

fn build_vnc_ext_clip_packet(flags: u32, body: &[u8]) -> Vec<u8> {
    let payload_len = 4usize.saturating_add(body.len());
    let neg_len = -(payload_len as i32);
    let mut pkt = Vec::with_capacity(8 + payload_len);
    pkt.extend_from_slice(&[6, 0, 0, 0]);
    pkt.extend_from_slice(&neg_len.to_be_bytes());
    pkt.extend_from_slice(&flags.to_be_bytes());
    pkt.extend_from_slice(body);
    pkt
}

fn build_vnc_ext_clip_caps_packet() -> Vec<u8> {
    let flags = RFB_EXT_CLIP_ACTION_CAPS
        | RFB_EXT_CLIP_ACTION_REQUEST
        | RFB_EXT_CLIP_ACTION_PEEK
        | RFB_EXT_CLIP_ACTION_NOTIFY
        | RFB_EXT_CLIP_ACTION_PROVIDE
        | RFB_EXT_CLIP_FORMAT_TEXT;
    build_vnc_ext_clip_packet(flags, &RFB_EXT_CLIP_MAX_UNSOLICITED_TEXT.to_be_bytes())
}

fn build_vnc_ext_clip_provide_text_packet(text: &str) -> Result<Vec<u8>, String> {
    let normalized = crate::native_clipboard::normalize_line_endings_lf(text);
    let utf8 = normalized.as_bytes();
    let item_len = utf8
        .len()
        .checked_add(1)
        .filter(|&n| n <= RFB_EXT_CLIP_MAX_INFLATE_BYTES)
        .ok_or_else(|| "VNC clipboard text exceeds safety limit".to_string())?;

    let mut raw = Vec::with_capacity(4 + item_len);
    raw.extend_from_slice(&(item_len as u32).to_be_bytes());
    raw.extend_from_slice(utf8);
    raw.push(0u8); // RFB Extended Clipboard FORMAT_TEXT is NUL-terminated UTF-8

    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(&raw)
        .map_err(|e| format!("Failed compressing VNC clipboard payload: {}", e))?;
    let zbytes = enc
        .finish()
        .map_err(|e| format!("Failed finalizing VNC clipboard zlib stream: {}", e))?;

    Ok(build_vnc_ext_clip_packet(
        RFB_EXT_CLIP_ACTION_PROVIDE | RFB_EXT_CLIP_FORMAT_TEXT,
        &zbytes,
    ))
}

fn parse_vnc_ext_clip_caps(flags: u32, body: &[u8]) -> (u32, u32, u32) {
    let server_actions = flags & RFB_EXT_CLIP_ACTION_MASK;
    let server_formats = flags & RFB_EXT_CLIP_FORMAT_MASK;
    let max_text = if (server_formats & RFB_EXT_CLIP_FORMAT_TEXT) != 0 && body.len() >= 4 {
        // FORMAT_TEXT is bit 0, so its unsolicited size word always appears first in `body`.
        u32::from_be_bytes([body[0], body[1], body[2], body[3]])
    } else {
        0
    };
    (server_actions, server_formats, max_text)
}

fn parse_vnc_ext_clip_provide_text(flags: u32, body: &[u8]) -> Option<String> {
    if (flags & RFB_EXT_CLIP_FORMAT_TEXT) == 0 || body.is_empty() {
        return None;
    }
    // Use `FlushDecompress::Sync` via `inflate_zlib_stream_all` rather than `ZlibDecoder::read_to_end`,
    // because TigerVNC `SMsgWriter::writeClipboardProvide` flushes `rdr::ZlibOutStream` with
    // `Z_SYNC_FLUSH` (no `Z_FINISH` trailer), which makes `read_to_end` fail with `UnexpectedEof`.
    let mut inflater = Decompress::new(true);
    let inflated = inflate_zlib_stream_all(&mut inflater, body, RFB_EXT_CLIP_MAX_INFLATE_BYTES).ok()?;
    if inflated.len() < 4 {
        return None;
    }
    let item_len = u32::from_be_bytes([inflated[0], inflated[1], inflated[2], inflated[3]]) as usize;
    // Strict bounds check against remaining bytes after the 4-byte length field
    if item_len > inflated.len() - 4 {
        return None;
    }
    let mut slice = &inflated[4..4 + item_len];
    while let Some(&0) = slice.last() {
        slice = &slice[..slice.len() - 1];
    }
    let text = String::from_utf8_lossy(slice);
    Some(crate::native_clipboard::normalize_line_endings_lf(&text))
}

fn encode_legacy_vnc_cut_text(text: &str) -> Vec<u8> {
    let normalized = crate::native_clipboard::normalize_line_endings_lf(text);
    // RFC 6143 §7.5.6 specifies ISO-8859-1 (Latin-1) with LF line endings for legacy ClientCutText.
    // Encode exact 1-byte Latin-1 when all codepoints fit; fall back to UTF-8 for Unicode-tolerant servers.
    let bytes: Vec<u8> = if normalized.chars().all(|c| (c as u32) <= 0xFF) {
        normalized.chars().map(|c| c as u8).collect()
    } else {
        normalized.into_bytes()
    };
    let mut pkt = Vec::with_capacity(8 + bytes.len());
    pkt.extend_from_slice(&[6, 0, 0, 0]);
    pkt.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    pkt.extend_from_slice(&bytes);
    pkt
}

fn decode_legacy_vnc_cut_text(bytes: &[u8]) -> String {
    let decoded = match std::str::from_utf8(bytes) {
        Ok(valid_utf8) => valid_utf8.to_string(),
        Err(_) => bytes.iter().map(|&b| b as char).collect(),
    };
    crate::native_clipboard::normalize_line_endings_lf(&decoded)
}

enum VncClientCmd {
    Pointer { button_mask: u8, x: u16, y: u16 },
    Key { down: bool, keysym: u32 },
    CutText { text: String },
    ExtClipPacket(Vec<u8>),
    SetDesktopSize { width: u16, height: u16 },
    EnableContinuousUpdates { enable: bool, width: u16, height: u16 },
    FenceReply { flags: u32, payload: Vec<u8> },
    RefreshFull,
    Disconnect,
}

struct ActiveVncHandle {
    cmd_tx: mpsc::UnboundedSender<VncClientCmd>,
    alive: Arc<AtomicBool>,
    fb_state: Arc<Mutex<VncFramebufferState>>,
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
    pub jump_host_password: Option<String>,
    #[serde(default)]
    pub jump_host_totp_entry_id: Option<String>,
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
    pub jump_host_password: Option<String>,
    #[serde(default)]
    pub jump_host_totp_entry_id: Option<String>,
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
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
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
    shutdown_tx: tokio::sync::watch::Sender<bool>,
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

    /// Closes every active VNC client, external RDP/SPICE launcher (including its SSH jump tunnel,
    /// temporary `.rdp`/`.vv` files, and Windows `cmdkey` entry), and WebSocket TCP bridge on exit.
    pub fn close_all(&self) {
        {
            let mut vnc = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
            for (_, handle) in vnc.drain() {
                handle.alive.store(false, Ordering::SeqCst);
                let _ = handle.cmd_tx.send(VncClientCmd::Disconnect);
            }
        }
        {
            let mut ext = self.external_sessions.lock().unwrap_or_else(|e| e.into_inner());
            ext.clear();
        }
        {
            let mut ws = self.ws_bridges.lock().unwrap_or_else(|e| e.into_inner());
            for (_, bridge) in ws.drain() {
                bridge.alive.store(false, Ordering::SeqCst);
                let _ = bridge.shutdown_tx.send(true);
                bridge.task.abort();
            }
        }
    }

    pub fn stop_ws_bridge(&self, session_id: &str) {
        let mut guard = self.ws_bridges.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(b) = guard.remove(session_id) {
            b.alive.store(false, Ordering::SeqCst);
            let _ = b.shutdown_tx.send(true);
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
        let jump_host_opt = opts
            .jump_host
            .as_ref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let jump_otp = resolve_jump_host_otp(&app, opts.jump_host_totp_entry_id.as_deref());
        let mut tunnel_holder: Option<Arc<Mutex<SshPortTunnel>>> = None;
        let mut active_forward_host = host_trimmed.clone();
        let (mut connect_host, mut connect_port, via_tunnel) = if let Some(ref jh) = jump_host_opt {
            let jh_clone = jh.clone();
            let rh = host_trimmed.clone();
            let rp = opts.port;
            let kp = opts.ssh_key_path.clone();
            let pw = opts.jump_host_password.clone();
            let otp_clone = jump_otp.clone();
            let tun = tokio::task::spawn_blocking(move || {
                SshPortTunnel::establish_with_otp(
                    &jh_clone,
                    &rh,
                    rp,
                    pw.as_deref(),
                    kp.as_deref(),
                    otp_clone.as_deref(),
                )
            })
            .await
            .map_err(|e| format!("SSH tunnel task error: {}", e))??;
            let lp = tun.local_port;
            active_forward_host = tun.forward_host.clone();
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
        let banner_res = tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut ver_buf))
            .await
            .map_err(|_| "Timed out waiting for VNC RFB version banner".to_string())?;
        if let Err(first_err) = banner_res {
            // If we auto-rewrote same-host tunneling to 127.0.0.1 and the remote VNC server only
            // listens on its external NIC IP (not loopback), transparently retry with the exact host.
            if via_tunnel
                && first_err.kind() == std::io::ErrorKind::UnexpectedEof
                && !active_forward_host.eq_ignore_ascii_case(&host_trimmed)
            {
                if let Some(ref jh) = jump_host_opt {
                    drop(stream);
                    drop(tunnel_holder.take());
                    let jh_clone = jh.clone();
                    let rh = host_trimmed.clone();
                    let rp = opts.port;
                    let kp = opts.ssh_key_path.clone();
                    let pw = opts.jump_host_password.clone();
                    let otp_retry = resolve_jump_host_otp(&app, opts.jump_host_totp_entry_id.as_deref())
                        .or_else(|| jump_otp.clone());
                    let tun = tokio::task::spawn_blocking(move || {
                        SshPortTunnel::establish_exact_with_otp(
                            &jh_clone,
                            &rh,
                            rp,
                            pw.as_deref(),
                            kp.as_deref(),
                            otp_retry.as_deref(),
                        )
                    })
                    .await
                    .map_err(|e| format!("SSH tunnel task error: {}", e))??;
                    connect_host = "127.0.0.1".to_string();
                    connect_port = tun.local_port;
                    active_forward_host = tun.forward_host.clone();
                    tunnel_holder = Some(Arc::new(Mutex::new(tun)));

                    let retry_addr = format!("{}:{}", connect_host, connect_port);
                    stream = tokio::time::timeout(
                        Duration::from_secs(6),
                        tokio::net::TcpStream::connect(&retry_addr),
                    )
                    .await
                    .map_err(|_| format!("VNC connection timed out ({})", retry_addr))?
                    .map_err(|e| format!("Failed to connect to VNC server {}: {}", retry_addr, e))?;
                    let _ = stream.set_nodelay(true);

                    tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut ver_buf))
                        .await
                        .map_err(|_| "Timed out waiting for VNC RFB version banner".to_string())?
                        .map_err(|e| {
                            if e.kind() == std::io::ErrorKind::UnexpectedEof {
                                format!(
                                    "SSH tunnel via {} connected, but remote VNC target {}:{} closed the connection immediately (early eof). Please verify VNC is listening on that host/port.",
                                    jh, active_forward_host, opts.port
                                )
                            } else {
                                format!("Failed reading VNC banner: {}", e)
                            }
                        })?;
                } else {
                    return Err(format!("Failed reading VNC banner: {}", first_err));
                }
            } else if via_tunnel && first_err.kind() == std::io::ErrorKind::UnexpectedEof {
                return Err(format!(
                    "SSH tunnel via {} connected, but remote VNC target {}:{} closed the connection immediately (early eof). Please verify VNC is listening on that host/port.",
                    jump_host_opt.as_deref().unwrap_or("bastion"),
                    active_forward_host,
                    opts.port
                ));
            } else {
                return Err(format!("Failed reading VNC banner: {}", first_err));
            }
        }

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
            let has_pass = opts.password.as_ref().map(|p| !p.is_empty()).unwrap_or(false);
            let picked = if has_vnc_auth && has_pass {
                2
            } else if has_none {
                1
            } else if has_vnc_auth {
                // Return BEFORE writing security type 2 so TigerVNC / Xvnc does not start a
                // VncAuth challenge and count the missing-password disconnect toward its
                // "Too many security failures" IP blacklist!
                return Err("VNC server requires a password".to_string());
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

        // 5. SetEncodings (priority order):
        //    1    = CopyRect (instant 16-byte hardware block copy when dragging windows or scrolling)
        //    7    = Tight (TigerVNC native: lossless Fill/Palette for razor-sharp text + fast JPEG for wallpaper!)
        //   16    = ZRLE (RFC 6143 §7.7.6 universal lossless fallback for non-Tight servers: QEMU/RealVNC/WayVNC)
        //    6    = Zlib (legacy lossless fallback)
        //    0    = Raw (universal lossless fallback)
        //   -239  = Cursor / RichCursor (zero-latency OS hardware cursor; stops Xvnc repainting cursor on mouse move!)
        //   -223  = DesktopSize pseudo-encoding
        //   -224  = LastRect pseudo-encoding (required by TigerVNC Tight + ContinuousUpdates so dynamic rect splits never desync!)
        //   -308  = ExtendedDesktopSize pseudo-encoding (enables SetDesktopSize for 1:1 viewport resolution)
        //   -313  = ContinuousUpdates pseudo-encoding (eliminates per-frame RTT stall during smooth window drags)
        //   -312  = Fence pseudo-encoding (congestion control & frame pacing sync with TigerVNC)
        //   -254  = CompressionLevel 2 (optimal bandwidth vs CPU balance for Tight/ZRLE)
        //   -26   = JPEG Quality 6 (high visual fidelity for wallpaper while keeping text 100% lossless via Tight Palette/Fill)
        //   -1063131698 = Extended Clipboard (0xC0A1E5CE: native UTF-8 bidirectional clipboard for TigerVNC/QEMU/RealVNC/WayVNC)
        let encodings: [i32; 14] = [
            1,
            7,
            16,
            6,
            0,
            -239,
            -223,
            -224,
            -308,
            -313,
            -312,
            -254,
            -26,
            RFB_EXT_CLIP_PSEUDO_ENCODING,
        ];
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
        let cmd_tx_reader = cmd_tx.clone();
        let alive = Arc::new(AtomicBool::new(true));
        let alive_task = Arc::clone(&alive);
        let fb_state = Arc::new(Mutex::new(VncFramebufferState::new(fb_width, fb_height)));
        let fb_state_task = Arc::clone(&fb_state);
        let sessions_arc = Arc::clone(&self.vnc_sessions);
        let sid = opts.session_id.clone();
        let view_only = opts.view_only.unwrap_or(false);

        let dirty_event = format!("vnc-dirty-{}", sid);
        let cursor_event = format!("vnc-cursor-{}", sid);
        let clip_event = format!("vnc-clipboard-{}", sid);
        let closed_event = format!("vnc-closed-{}", sid);

        tokio::spawn(async move {
            let (rd_raw, mut wr) = stream.into_split();
            let mut rd = tokio::io::BufReader::with_capacity(256 * 1024, rd_raw);
            let mut zlib_inflater = Decompress::new(true);
            let mut zrle_inflater = Decompress::new(true);
            let mut tight_inflaters = [
                Decompress::new(true),
                Decompress::new(true),
                Decompress::new(true),
                Decompress::new(true),
            ];
            let mut cur_w = fb_width;
            let mut cur_h = fb_height;
            let cur_size_shared = Arc::new(Mutex::new((fb_width, fb_height)));
            let ext_screen_shared = Arc::new(Mutex::new((false, 0u32, 0u32)));
            let ext_clip_shared = Arc::new(Mutex::new(VncExtClipState::default()));
            let continuous_active = Arc::new(AtomicBool::new(false));
            let next_frame_notify = Arc::new(tokio::sync::Notify::new());
            let b64 = base64::engine::general_purpose::STANDARD;

            let alive_writer = Arc::clone(&alive_task);
            let cur_size_writer = Arc::clone(&cur_size_shared);
            let ext_screen_writer = Arc::clone(&ext_screen_shared);
            let ext_clip_writer = Arc::clone(&ext_clip_shared);
            let continuous_writer = Arc::clone(&continuous_active);
            let next_frame_writer = Arc::clone(&next_frame_notify);
            let writer_handle = tokio::spawn(async move {
                // Demand-driven frame pacing when ContinuousUpdates is inactive, plus 300ms keepalive fallback.
                let mut fallback_tick = tokio::time::interval(Duration::from_millis(300));
                fallback_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                fallback_tick.tick().await; // consume immediate 0ms tick

                let mut queued_cmd: Option<VncClientCmd> = None;

                while alive_writer.load(Ordering::SeqCst) {
                    let cmd_opt = if let Some(c) = queued_cmd.take() {
                        Some(c)
                    } else {
                        tokio::select! {
                            biased;
                            maybe_cmd = cmd_rx.recv() => maybe_cmd,
                            _ = next_frame_writer.notified() => {
                                if continuous_writer.load(Ordering::Relaxed) {
                                    continue;
                                }
                                let (w, h) = *cur_size_writer.lock().unwrap_or_else(|e| e.into_inner());
                                let mut req = [0u8; 10];
                                req[0] = 3;
                                req[1] = 1; // incremental update
                                req[6..8].copy_from_slice(&w.to_be_bytes());
                                req[8..10].copy_from_slice(&h.to_be_bytes());
                                if wr.write_all(&req).await.is_err() { break; }
                                let _ = wr.flush().await;
                                continue;
                            }
                            _ = fallback_tick.tick() => {
                                if continuous_writer.load(Ordering::Relaxed) {
                                    continue;
                                }
                                let (w, h) = *cur_size_writer.lock().unwrap_or_else(|e| e.into_inner());
                                let mut req = [0u8; 10];
                                req[0] = 3;
                                req[1] = 1; // incremental keepalive update
                                req[6..8].copy_from_slice(&w.to_be_bytes());
                                req[8..10].copy_from_slice(&h.to_be_bytes());
                                if wr.write_all(&req).await.is_err() { break; }
                                let _ = wr.flush().await;
                                continue;
                            }
                        }
                    };

                    match cmd_opt {
                        Some(VncClientCmd::Pointer { button_mask, mut x, mut y }) => {
                            if view_only { continue; }
                            // Coalesce bursty drag/move pointer events with identical button_mask so the
                            // remote Xvnc server never backlogs stale intermediate window-drag positions.
                            while let Ok(next) = cmd_rx.try_recv() {
                                match next {
                                    VncClientCmd::Pointer {
                                        button_mask: next_mask,
                                        x: next_x,
                                        y: next_y,
                                    } if next_mask == button_mask => {
                                        x = next_x;
                                        y = next_y;
                                    }
                                    other => {
                                        queued_cmd = Some(other);
                                        break;
                                    }
                                }
                            }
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
                            let normalized = crate::native_clipboard::normalize_line_endings_lf(&text);
                            let (ext_enabled, srv_actions, srv_formats, srv_max_unsolicited) = {
                                let mut clip = ext_clip_writer.lock().unwrap_or_else(|e| e.into_inner());
                                clip.last_client_text = normalized.clone();
                                (
                                    clip.enabled,
                                    clip.server_actions,
                                    clip.server_formats,
                                    clip.server_max_unsolicited_text,
                                )
                            };
                            let pkt = if ext_enabled && (srv_formats & RFB_EXT_CLIP_FORMAT_TEXT) != 0 {
                                let len_with_nul = normalized.len().saturating_add(1);
                                if (srv_actions & RFB_EXT_CLIP_ACTION_PROVIDE) != 0
                                    && srv_max_unsolicited > 0
                                    && len_with_nul <= srv_max_unsolicited as usize
                                {
                                    match build_vnc_ext_clip_provide_text_packet(&normalized) {
                                        Ok(p) => p,
                                        Err(_) => continue,
                                    }
                                } else if (srv_actions & RFB_EXT_CLIP_ACTION_NOTIFY) != 0 {
                                    build_vnc_ext_clip_packet(
                                        RFB_EXT_CLIP_ACTION_NOTIFY | RFB_EXT_CLIP_FORMAT_TEXT,
                                        &[],
                                    )
                                } else {
                                    encode_legacy_vnc_cut_text(&normalized)
                                }
                            } else {
                                encode_legacy_vnc_cut_text(&normalized)
                            };
                            if wr.write_all(&pkt).await.is_err() { break; }
                        }
                        Some(VncClientCmd::ExtClipPacket(pkt)) => {
                            if wr.write_all(&pkt).await.is_err() { break; }
                        }
                        Some(VncClientCmd::SetDesktopSize { width, height }) => {
                            let (supported, screen_id, screen_flags) =
                                *ext_screen_writer.lock().unwrap_or_else(|e| e.into_inner());
                            if !supported {
                                continue;
                            }
                            let w = width.clamp(320, 3840);
                            let h = height.clamp(240, 2160);
                            // RFB SetDesktopSize (message type 251)
                            let mut pkt = [0u8; 24];
                            pkt[0] = 251;
                            pkt[1] = 0; // padding
                            pkt[2..4].copy_from_slice(&w.to_be_bytes());
                            pkt[4..6].copy_from_slice(&h.to_be_bytes());
                            pkt[6] = 1; // number-of-screens
                            pkt[7] = 0; // padding
                            pkt[8..12].copy_from_slice(&screen_id.to_be_bytes());
                            pkt[12..14].copy_from_slice(&0u16.to_be_bytes()); // x = 0
                            pkt[14..16].copy_from_slice(&0u16.to_be_bytes()); // y = 0
                            pkt[16..18].copy_from_slice(&w.to_be_bytes());
                            pkt[18..20].copy_from_slice(&h.to_be_bytes());
                            pkt[20..24].copy_from_slice(&screen_flags.to_be_bytes());
                            if wr.write_all(&pkt).await.is_err() { break; }
                        }
                        Some(VncClientCmd::EnableContinuousUpdates { enable, width, height }) => {
                            // RFB EnableContinuousUpdates (client message type 150)
                            let mut pkt = [0u8; 10];
                            pkt[0] = 150;
                            pkt[1] = if enable { 1 } else { 0 };
                            pkt[2..4].copy_from_slice(&0u16.to_be_bytes());
                            pkt[4..6].copy_from_slice(&0u16.to_be_bytes());
                            pkt[6..8].copy_from_slice(&width.to_be_bytes());
                            pkt[8..10].copy_from_slice(&height.to_be_bytes());
                            if wr.write_all(&pkt).await.is_err() { break; }
                        }
                        Some(VncClientCmd::FenceReply { flags, payload }) => {
                            // RFB Fence (client message type 248)
                            let plen = payload.len().min(64);
                            let mut pkt = Vec::with_capacity(9 + plen);
                            pkt.extend_from_slice(&[248, 0, 0, 0]);
                            pkt.extend_from_slice(&flags.to_be_bytes());
                            pkt.push(plen as u8);
                            pkt.extend_from_slice(&payload[..plen]);
                            if wr.write_all(&pkt).await.is_err() { break; }
                        }
                        Some(VncClientCmd::RefreshFull) => {
                            let (w, h) = *cur_size_writer.lock().unwrap_or_else(|e| e.into_inner());
                            let mut req = [0u8; 10];
                            req[0] = 3;
                            req[1] = 0; // non-incremental full frame
                            req[6..8].copy_from_slice(&w.to_be_bytes());
                            req[8..10].copy_from_slice(&h.to_be_bytes());
                            if wr.write_all(&req).await.is_err() { break; }
                        }
                        Some(VncClientCmd::Disconnect) | None => {
                            break;
                        }
                    }
                    let _ = wr.flush().await;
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

                        let mut protocol_err = false;
                        let mut rect_idx = 0usize;

                        loop {
                            if num_rects != 0xFFFF && rect_idx >= num_rects as usize {
                                break;
                            }
                            rect_idx += 1;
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
                                    if rw > 0 && rh > 0 {
                                        fill_opaque_alpha_fast(&mut raw);
                                        let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                        st.blit_rgba(rx, ry, rw, rh, &raw);
                                    }
                                }
                                1 => {
                                    // CopyRect (in-memory SIMD memmove inside Rust framebuffer)
                                    let mut src_buf = [0u8; 4];
                                    if rd.read_exact(&mut src_buf).await.is_err() {
                                        protocol_err = true;
                                        break;
                                    }
                                    let src_x = u16::from_be_bytes([src_buf[0], src_buf[1]]);
                                    let src_y = u16::from_be_bytes([src_buf[2], src_buf[3]]);
                                    let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                    st.copy_rect(rx, ry, rw, rh, src_x, src_y);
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
                                    let mut raw = match inflate_zlib_stream_exact(&mut zlib_inflater, &zbuf, expected) {
                                        Ok(v) => v,
                                        Err(e) => {
                                            close_reason = e;
                                            protocol_err = true;
                                            break;
                                        }
                                    };
                                    if rw > 0 && rh > 0 {
                                        fill_opaque_alpha_fast(&mut raw);
                                        let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                        st.blit_rgba(rx, ry, rw, rh, &raw);
                                    }
                                }
                                7 => {
                                    // Tight encoding (TigerVNC / TightVNC: Fill, JPEG, Copy/Palette/Gradient + 4 zlib streams)
                                    let cc = match rd.read_u8().await {
                                        Ok(v) => v,
                                        Err(_) => {
                                            protocol_err = true;
                                            break;
                                        }
                                    };
                                    for i in 0..4 {
                                        if (cc & (1 << i)) != 0 {
                                            tight_inflaters[i] = Decompress::new(true);
                                        }
                                    }
                                    let comp_type = (cc >> 4) & 0x0F;
                                    match comp_type {
                                        8 => {
                                            // FillCompression: single 3-byte TPIXEL RGB
                                            let mut rgb = [0u8; 3];
                                            if rd.read_exact(&mut rgb).await.is_err() {
                                                protocol_err = true;
                                                break;
                                            }
                                            if rw > 0 && rh > 0 {
                                                let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                                st.fill_solid_rgb(rx, ry, rw, rh, rgb);
                                            }
                                        }
                                        9 => {
                                            // JpegCompression: compact length + JPEG bitstream decoded directly to RGBA
                                            let jlen = match read_tight_compact_len(&mut rd).await {
                                                Ok(l) if l <= 16 * 1024 * 1024 => l,
                                                _ => {
                                                    protocol_err = true;
                                                    break;
                                                }
                                            };
                                            let mut jbuf = vec![0u8; jlen];
                                            if jlen > 0 && rd.read_exact(&mut jbuf).await.is_err() {
                                                protocol_err = true;
                                                break;
                                            }
                                            if rw > 0 && rh > 0 && !jbuf.is_empty() {
                                                let opts = zune_jpeg::zune_core::options::DecoderOptions::default()
                                                    .jpeg_set_out_colorspace(
                                                        zune_jpeg::zune_core::colorspace::ColorSpace::RGBA,
                                                    );
                                                let mut dec = zune_jpeg::JpegDecoder::new_with_options(
                                                    jbuf.as_slice(),
                                                    opts,
                                                );
                                                match dec.decode() {
                                                    Ok(rgba) => {
                                                        let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                                        st.blit_rgba(rx, ry, rw, rh, &rgba);
                                                    }
                                                    Err(e) => {
                                                        close_reason = format!("Tight JPEG decode error: {:?}", e);
                                                        protocol_err = true;
                                                        break;
                                                    }
                                                }
                                            }
                                        }
                                        0..=7 => {
                                            // BasicCompression: optional filter (0=Copy, 1=Palette, 2=Gradient) + zlib stream
                                            let stream_id = (comp_type & 0x03) as usize;
                                            let read_filter = (comp_type & 0x04) != 0;
                                            let filter_id = if read_filter {
                                                match rd.read_u8().await {
                                                    Ok(f) => f,
                                                    Err(_) => {
                                                        protocol_err = true;
                                                        break;
                                                    }
                                                }
                                            } else {
                                                0u8
                                            };

                                            let w_us = rw as usize;
                                            let h_us = rh as usize;
                                            let mut palette: Vec<[u8; 4]> = Vec::new();
                                            let uncomp_len = match filter_id {
                                                1 => {
                                                    let n_colors = match rd.read_u8().await {
                                                        Ok(c) => (c as usize) + 1,
                                                        Err(_) => {
                                                            protocol_err = true;
                                                            break;
                                                        }
                                                    };
                                                    let mut pal_raw = vec![0u8; n_colors * 3];
                                                    if rd.read_exact(&mut pal_raw).await.is_err() {
                                                        protocol_err = true;
                                                        break;
                                                    }
                                                    palette.reserve(n_colors);
                                                    for c in 0..n_colors {
                                                        palette.push([
                                                            pal_raw[c * 3],
                                                            pal_raw[c * 3 + 1],
                                                            pal_raw[c * 3 + 2],
                                                            255,
                                                        ]);
                                                    }
                                                    if n_colors <= 2 {
                                                        ((w_us + 7) / 8) * h_us
                                                    } else {
                                                        w_us * h_us
                                                    }
                                                }
                                                0 | 2 => w_us * h_us * 3,
                                                other => {
                                                    close_reason = format!("Unsupported Tight filter id {}", other);
                                                    protocol_err = true;
                                                    break;
                                                }
                                            };

                                            let payload = if uncomp_len < 12 {
                                                let mut raw_small = vec![0u8; uncomp_len];
                                                if uncomp_len > 0 && rd.read_exact(&mut raw_small).await.is_err() {
                                                    protocol_err = true;
                                                    break;
                                                }
                                                raw_small
                                            } else {
                                                let zlen = match read_tight_compact_len(&mut rd).await {
                                                    Ok(l) if l <= 32 * 1024 * 1024 => l,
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
                                                match inflate_zlib_stream_exact(
                                                    &mut tight_inflaters[stream_id],
                                                    &zbuf,
                                                    uncomp_len,
                                                ) {
                                                    Ok(v) => v,
                                                    Err(e) => {
                                                        close_reason = e;
                                                        protocol_err = true;
                                                        break;
                                                    }
                                                }
                                            };

                                            if rw > 0 && rh > 0 {
                                                match filter_id {
                                                    0 => {
                                                        let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                                        st.blit_rgb24(rx, ry, rw, rh, &payload);
                                                    }
                                                    1 => {
                                                        let mut rgba = vec![0u8; w_us * h_us * 4];
                                                        let pal_len = palette.len().max(1);
                                                        if pal_len <= 2 {
                                                            let row_bytes = (w_us + 7) / 8;
                                                            for row in 0..h_us {
                                                                let r_off = row * row_bytes;
                                                                for col in 0..w_us {
                                                                    let b = payload.get(r_off + (col >> 3)).copied().unwrap_or(0);
                                                                    let idx = ((b >> (7 - (col & 7))) & 1) as usize;
                                                                    let px = palette[idx.min(pal_len - 1)];
                                                                    let d = (row * w_us + col) * 4;
                                                                    rgba[d..d + 4].copy_from_slice(&px);
                                                                }
                                                            }
                                                        } else {
                                                            for (i, &idx) in payload.iter().take(w_us * h_us).enumerate() {
                                                                let px = palette[(idx as usize).min(pal_len - 1)];
                                                                let d = i * 4;
                                                                rgba[d..d + 4].copy_from_slice(&px);
                                                            }
                                                        }
                                                        let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                                        st.blit_rgba(rx, ry, rw, rh, &rgba);
                                                    }
                                                    2 => {
                                                        let rgba = decode_tight_gradient_to_rgba(w_us, h_us, &payload);
                                                        let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                                        st.blit_rgba(rx, ry, rw, rh, &rgba);
                                                    }
                                                    _ => {}
                                                }
                                            }
                                        }
                                        other => {
                                            close_reason = format!("Unsupported Tight compression type {}", other);
                                            protocol_err = true;
                                            break;
                                        }
                                    }
                                }
                                16 => {
                                    // ZRLE (RFC 6143 §7.7.6: 64x64 tiled RLE/Palette/Solid/Raw over persistent zlib stream)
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
                                    let max_uncomp = (rw as usize)
                                        .saturating_mul(rh as usize)
                                        .saturating_mul(4)
                                        .saturating_add(65536);
                                    let decoded = match inflate_zlib_stream_all(&mut zrle_inflater, &zbuf, max_uncomp) {
                                        Ok(v) => v,
                                        Err(e) => {
                                            close_reason = e;
                                            protocol_err = true;
                                            break;
                                        }
                                    };
                                    if rw > 0 && rh > 0 {
                                        let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                        if let Err(e) = decode_zrle_rect_into_fb(&mut st, rx, ry, rw, rh, &decoded) {
                                            close_reason = e;
                                            protocol_err = true;
                                            break;
                                        }
                                    }
                                }
                                -239 => {
                                    // RichCursor pseudo-encoding (RFC 6143 §7.8.1): local OS hardware cursor!
                                    if rw == 0 || rh == 0 {
                                        let _ = app.emit(
                                            &cursor_event,
                                            VncCursorPayload {
                                                data_url: None,
                                                hot_x: 0,
                                                hot_y: 0,
                                            },
                                        );
                                    } else {
                                        let w = rw as usize;
                                        let h = rh as usize;
                                        let pix_len = w.saturating_mul(h).saturating_mul(4);
                                        let mask_stride = (w + 7) / 8;
                                        let mask_len = mask_stride.saturating_mul(h);
                                        if pix_len > 4 * 1024 * 1024 {
                                            protocol_err = true;
                                            break;
                                        }
                                        let mut pix_buf = vec![0u8; pix_len];
                                        let mut mask_buf = vec![0u8; mask_len];
                                        if rd.read_exact(&mut pix_buf).await.is_err()
                                            || rd.read_exact(&mut mask_buf).await.is_err()
                                        {
                                            protocol_err = true;
                                            break;
                                        }
                                        for y in 0..h {
                                            let m_row = y * mask_stride;
                                            let p_row = y * w * 4;
                                            for x in 0..w {
                                                let opaque = (mask_buf[m_row + (x >> 3)] & (0x80 >> (x & 7))) != 0;
                                                pix_buf[p_row + x * 4 + 3] = if opaque { 255 } else { 0 };
                                            }
                                        }
                                        let png = crate::x11::encode_rgba_png_fast(rw as u32, rh as u32, &pix_buf);
                                        let data_url = format!("data:image/png;base64,{}", b64.encode(&png));
                                        let _ = app.emit(
                                            &cursor_event,
                                            VncCursorPayload {
                                                data_url: Some(data_url),
                                                hot_x: rx.min(rw.saturating_sub(1)),
                                                hot_y: ry.min(rh.saturating_sub(1)),
                                            },
                                        );
                                    }
                                }
                                -223 => {
                                    // DesktopSize pseudo-encoding
                                    if rw > 0 && rh > 0 && (rw != cur_w || rh != cur_h) {
                                        cur_w = rw;
                                        cur_h = rh;
                                        *cur_size_shared.lock().unwrap_or_else(|e| e.into_inner()) = (rw, rh);
                                        {
                                            let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                            st.resize(rw, rh, false);
                                        }
                                        if continuous_active.load(Ordering::Relaxed) {
                                            let _ = cmd_tx_reader.send(VncClientCmd::EnableContinuousUpdates {
                                                enable: true,
                                                width: rw,
                                                height: rh,
                                            });
                                        }
                                    }
                                }
                                -308 => {
                                    // ExtendedDesktopSize pseudo-encoding
                                    let mut ext_hdr = [0u8; 4];
                                    if rd.read_exact(&mut ext_hdr).await.is_err() {
                                        protocol_err = true;
                                        break;
                                    }
                                    let num_screens = ext_hdr[0] as usize;
                                    let mut screen_id = 0u32;
                                    let mut screen_flags = 0u32;
                                    for s_idx in 0..num_screens {
                                        let mut sbuf = [0u8; 16];
                                        if rd.read_exact(&mut sbuf).await.is_err() {
                                            protocol_err = true;
                                            break;
                                        }
                                        if s_idx == 0 {
                                            screen_id = u32::from_be_bytes([sbuf[0], sbuf[1], sbuf[2], sbuf[3]]);
                                            screen_flags = u32::from_be_bytes([sbuf[12], sbuf[13], sbuf[14], sbuf[15]]);
                                        }
                                    }
                                    if protocol_err {
                                        break;
                                    }
                                    *ext_screen_shared.lock().unwrap_or_else(|e| e.into_inner()) =
                                        (true, screen_id, screen_flags);
                                    if rw > 0 && rh > 0 {
                                        let size_changed = rw != cur_w || rh != cur_h;
                                        cur_w = rw;
                                        cur_h = rh;
                                        *cur_size_shared.lock().unwrap_or_else(|e| e.into_inner()) = (rw, rh);
                                        {
                                            let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                                            if !st.supports_resize {
                                                st.supports_resize = true;
                                                st.resized = true;
                                            }
                                            st.resize(rw, rh, true);
                                        }
                                        if size_changed && continuous_active.load(Ordering::Relaxed) {
                                            let _ = cmd_tx_reader.send(VncClientCmd::EnableContinuousUpdates {
                                                enable: true,
                                                width: rw,
                                                height: rh,
                                            });
                                        }
                                    }
                                }
                                -224 => {
                                    // LastRect pseudo-encoding (RFC 6143 §7.8.2): terminates current FramebufferUpdate
                                    break;
                                }
                                -313 | -312 => {
                                    // ContinuousUpdates / Fence pseudo-encoding ack (0 payload bytes)
                                }
                                _ => {
                                    close_reason = format!("Unsupported VNC rectangle encoding: {}", encoding);
                                    protocol_err = true;
                                    break;
                                }
                            }
                        }

                        if protocol_err {
                            break;
                        }
                        let should_notify_frontend = {
                            let mut st = fb_state_task.lock().unwrap_or_else(|e| e.into_inner());
                            if (!st.dirty_rects.is_empty() || st.resized) && !st.notify_pending {
                                st.notify_pending = true;
                                true
                            } else {
                                false
                            }
                        };
                        if should_notify_frontend {
                            let _ = app.emit(&dirty_event, ());
                        }
                        // Pipeline next incremental update when ContinuousUpdates is inactive
                        if !continuous_active.load(Ordering::Relaxed) {
                            next_frame_notify.notify_one();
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
                        // ServerCutText: negative length => RFB Extended Clipboard (UTF-8), positive => legacy RFC 6143.
                        // Always drain the exact wire payload length so large clipboards never desync the TCP stream.
                        let mut pad = [0u8; 3];
                        if rd.read_exact(&mut pad).await.is_err() {
                            break;
                        }
                        let raw_len = match rd.read_i32().await {
                            Ok(l) => l,
                            Err(_) => break,
                        };
                        if raw_len < 0 {
                            let payload_len = (raw_len as i64).unsigned_abs() as usize;
                            let keep_len = payload_len.min(RFB_EXT_CLIP_MAX_INFLATE_BYTES);
                            let mut payload = vec![0u8; keep_len];
                            if keep_len > 0 && rd.read_exact(&mut payload).await.is_err() {
                                break;
                            }
                            let mut remaining = payload_len.saturating_sub(keep_len);
                            let mut discard = [0u8; 8192];
                            let mut drain_err = false;
                            while remaining > 0 {
                                let step = remaining.min(discard.len());
                                if rd.read_exact(&mut discard[..step]).await.is_err() {
                                    drain_err = true;
                                    break;
                                }
                                remaining -= step;
                            }
                            if drain_err {
                                break;
                            }
                            if payload_len == keep_len && payload.len() >= 4 {
                                let flags = u32::from_be_bytes([
                                    payload[0],
                                    payload[1],
                                    payload[2],
                                    payload[3],
                                ]);
                                let body = &payload[4..];
                                let action = flags & RFB_EXT_CLIP_ACTION_MASK;

                                if (action & RFB_EXT_CLIP_ACTION_CAPS) != 0 {
                                    let (srv_actions, srv_formats, max_text) =
                                        parse_vnc_ext_clip_caps(flags, body);
                                    {
                                        let mut clip =
                                            ext_clip_shared.lock().unwrap_or_else(|e| e.into_inner());
                                        clip.enabled = true;
                                        clip.server_actions = srv_actions;
                                        clip.server_formats = srv_formats;
                                        clip.server_max_unsolicited_text = max_text;
                                    }
                                    let _ = cmd_tx_reader.send(VncClientCmd::ExtClipPacket(
                                        build_vnc_ext_clip_caps_packet(),
                                    ));
                                } else if (action & RFB_EXT_CLIP_ACTION_PROVIDE) != 0 {
                                    if let Some(text) = parse_vnc_ext_clip_provide_text(flags, body) {
                                        if !text.is_empty() {
                                            let _ = app.emit(&clip_event, text);
                                        }
                                    }
                                } else if (action & RFB_EXT_CLIP_ACTION_NOTIFY) != 0 {
                                    if (flags & RFB_EXT_CLIP_FORMAT_TEXT) != 0 {
                                        let _ = cmd_tx_reader.send(VncClientCmd::ExtClipPacket(
                                            build_vnc_ext_clip_packet(
                                                RFB_EXT_CLIP_ACTION_REQUEST | RFB_EXT_CLIP_FORMAT_TEXT,
                                                &[],
                                            ),
                                        ));
                                    }
                                } else if (action & RFB_EXT_CLIP_ACTION_REQUEST) != 0 {
                                    if !view_only {
                                        let cached = {
                                            let clip = ext_clip_shared
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner());
                                            clip.last_client_text.clone()
                                        };
                                        if (flags & RFB_EXT_CLIP_FORMAT_TEXT) != 0 && !cached.is_empty()
                                        {
                                            if let Ok(pkt) =
                                                build_vnc_ext_clip_provide_text_packet(&cached)
                                            {
                                                let _ = cmd_tx_reader
                                                    .send(VncClientCmd::ExtClipPacket(pkt));
                                            }
                                        } else {
                                            let _ = cmd_tx_reader.send(VncClientCmd::ExtClipPacket(
                                                build_vnc_ext_clip_packet(
                                                    RFB_EXT_CLIP_ACTION_PROVIDE,
                                                    &[],
                                                ),
                                            ));
                                        }
                                    }
                                } else if (action & RFB_EXT_CLIP_ACTION_PEEK) != 0 {
                                    if !view_only {
                                        let has_text = {
                                            let clip = ext_clip_shared
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner());
                                            !clip.last_client_text.is_empty()
                                        };
                                        let reply_flags = if has_text {
                                            RFB_EXT_CLIP_ACTION_NOTIFY | RFB_EXT_CLIP_FORMAT_TEXT
                                        } else {
                                            RFB_EXT_CLIP_ACTION_NOTIFY
                                        };
                                        let _ = cmd_tx_reader.send(VncClientCmd::ExtClipPacket(
                                            build_vnc_ext_clip_packet(reply_flags, &[]),
                                        ));
                                    }
                                }
                            }
                        } else {
                            let total_len = raw_len as usize;
                            let keep_len = total_len.min(512 * 1024);
                            let mut text_buf = vec![0u8; keep_len];
                            if keep_len > 0 && rd.read_exact(&mut text_buf).await.is_err() {
                                break;
                            }
                            let mut remaining = total_len.saturating_sub(keep_len);
                            let mut discard = [0u8; 8192];
                            let mut drain_err = false;
                            while remaining > 0 {
                                let step = remaining.min(discard.len());
                                if rd.read_exact(&mut discard[..step]).await.is_err() {
                                    drain_err = true;
                                    break;
                                }
                                remaining -= step;
                            }
                            if drain_err {
                                break;
                            }
                            let text = decode_legacy_vnc_cut_text(&text_buf);
                            if !text.is_empty() {
                                let _ = app.emit(&clip_event, text);
                            }
                        }
                    }
                    150 => {
                        // EndOfContinuousUpdates: server advertises ContinuousUpdates support; enable immediately!
                        if !continuous_active.swap(true, Ordering::SeqCst) {
                            let _ = cmd_tx_reader.send(VncClientCmd::EnableContinuousUpdates {
                                enable: true,
                                width: cur_w,
                                height: cur_h,
                            });
                        }
                    }
                    248 => {
                        // Fence: TigerVNC congestion control / frame sync handshake (always read exact wire `plen`)
                        let mut fhdr = [0u8; 8];
                        if rd.read_exact(&mut fhdr).await.is_err() {
                            break;
                        }
                        let flags = u32::from_be_bytes([fhdr[3], fhdr[4], fhdr[5], fhdr[6]]);
                        let plen = fhdr[7] as usize;
                        let mut payload = vec![0u8; plen];
                        if plen > 0 && rd.read_exact(&mut payload).await.is_err() {
                            break;
                        }
                        if (flags & 0x8000_0000) != 0 {
                            let reply_flags = flags & !0x8000_0000;
                            let _ = cmd_tx_reader.send(VncClientCmd::FenceReply {
                                flags: reply_flags,
                                payload,
                            });
                        }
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
                fb_state,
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

    pub fn has_vnc_session(&self, session_id: &str) -> bool {
        self.vnc_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(session_id)
    }

    pub fn get_vnc_dimensions(&self, session_id: &str) -> Option<(u32, u32)> {
        let fb_arc = {
            let guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(&guard.get(session_id)?.fb_state)
        };
        let st = fb_arc.lock().unwrap_or_else(|e| e.into_inner());
        if st.width > 0 && st.height > 0 {
            Some((st.width as u32, st.height as u32))
        } else {
            None
        }
    }

    pub fn capture_vnc_rgba(&self, session_id: &str) -> Result<(u32, u32, Vec<u8>), String> {
        let fb_arc = {
            let guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
            let h = guard
                .get(session_id)
                .ok_or_else(|| "VNC session is not connected".to_string())?;
            Arc::clone(&h.fb_state)
        };
        let st = fb_arc.lock().unwrap_or_else(|e| e.into_inner());
        if st.width == 0 || st.height == 0 || st.rgba.is_empty() {
            return Err("VNC framebuffer is not ready yet".to_string());
        }
        let expected = (st.width as usize) * (st.height as usize) * 4;
        if st.rgba.len() < expected {
            return Err("VNC framebuffer is incomplete".to_string());
        }
        Ok((st.width as u32, st.height as u32, st.rgba[..expected].to_vec()))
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

    pub fn set_vnc_desktop_size(&self, session_id: &str, width: u16, height: u16) -> Result<(), String> {
        let guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
        let h = guard
            .get(session_id)
            .ok_or_else(|| "VNC session is not connected".to_string())?;
        h.cmd_tx
            .send(VncClientCmd::SetDesktopSize { width, height })
            .map_err(|e| format!("VNC resize request failed: {}", e))
    }

    pub fn pull_vnc_frame(&self, session_id: &str) -> Result<Vec<u8>, String> {
        let fb_arc = {
            let guard = self.vnc_sessions.lock().unwrap_or_else(|e| e.into_inner());
            let h = guard
                .get(session_id)
                .ok_or_else(|| "VNC session is not connected".to_string())?;
            Arc::clone(&h.fb_state)
        };
        let mut st = fb_arc.lock().unwrap_or_else(|e| e.into_inner());
        st.notify_pending = false;
        let rects = std::mem::take(&mut st.dirty_rects);
        let resized = std::mem::replace(&mut st.resized, false);
        if rects.is_empty() && !resized {
            return Ok(Vec::new());
        }
        let flags: u8 = (if st.supports_resize { 1 } else { 0 }) | (if resized { 2 } else { 0 });
        let mut total_payload = 8usize;
        for &(x0, y0, x1, y1) in &rects {
            let dw = x1.saturating_sub(x0) as usize;
            let dh = y1.saturating_sub(y0) as usize;
            total_payload += 8 + dw * dh * 4;
        }
        let mut out = Vec::with_capacity(total_payload);
        // V2 multi-rect binary frame header (8 bytes): fbW, fbH, flags, rect_count, magic(0x5632)
        out.extend_from_slice(&st.width.to_le_bytes());
        out.extend_from_slice(&st.height.to_le_bytes());
        out.push(flags);
        out.push(rects.len().min(255) as u8);
        out.extend_from_slice(&0x5632u16.to_le_bytes());
        let src_stride = (st.width as usize) * 4;
        for &(x0, y0, x1, y1) in rects.iter().take(255) {
            let dw = x1.saturating_sub(x0);
            let dh = y1.saturating_sub(y0);
            out.extend_from_slice(&x0.to_le_bytes());
            out.extend_from_slice(&y0.to_le_bytes());
            out.extend_from_slice(&dw.to_le_bytes());
            out.extend_from_slice(&dh.to_le_bytes());
            if dw > 0 && dh > 0 {
                let row_bytes = (dw as usize) * 4;
                for row in 0..(dh as usize) {
                    let s_off = ((y0 as usize) + row) * src_stride + (x0 as usize) * 4;
                    if s_off + row_bytes <= st.rgba.len() {
                        out.extend_from_slice(&st.rgba[s_off..s_off + row_bytes]);
                    }
                }
            }
        }
        Ok(out)
    }

    // ========================================================================
    // Cross-Platform RDP Launch & Lifecycle Management
    // ========================================================================

    pub fn launch_rdp(
        &self,
        opts: RdpLaunchOptions,
        jump_otp: Option<&str>,
    ) -> Result<ExternalLaunchResult, String> {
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
            let tun = SshPortTunnel::establish_with_otp(
                jh,
                &host_trimmed,
                opts.port,
                opts.jump_host_password.as_deref(),
                opts.ssh_key_path.as_deref(),
                jump_otp,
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
        #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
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
                "atermio_rdp_{}_{}.rdp",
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
                    "atermio_rdp_{}.rdp",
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
                    "atermio_rdp_{}.rdp",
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

    pub fn launch_spice(
        &self,
        opts: SpiceLaunchOptions,
        jump_otp: Option<&str>,
    ) -> Result<ExternalLaunchResult, String> {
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
            let tun = SshPortTunnel::establish_with_otp(
                jh,
                &effective_host,
                main_port,
                opts.jump_host_password.as_deref(),
                opts.ssh_key_path.as_deref(),
                jump_otp,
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
            "atermio_spice_{}_{}.vv",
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
                "No external VNC viewer found (TigerVNC / TightVNC / RealVNC / Remmina). Use the built-in Atermio VNC Canvas instead!".to_string()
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
    cmd.arg(format!("/title:Atermio - {}", opts.name));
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
        // Apply Windows key combinations (Win, Win+R, Win+E, etc.) on the remote computer even in windowed mode
        "keyboardhook:i:1".to_string(),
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
        format!("title=Atermio - {}", opts.name.trim()),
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

pub fn encode_rgba_to_png_bytes(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow".to_string())?;
    if width == 0 || height == 0 || rgba.len() < expected {
        return Err("Invalid RGBA buffer for PNG encoding".to_string());
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xFFFF_FFFF;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    fn push_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        let start = out.len();
        out.extend_from_slice(tag);
        out.extend_from_slice(payload);
        let c = crc32(&out[start..]);
        out.extend_from_slice(&c.to_be_bytes());
    }

    let row_bytes = (width as usize) * 4;
    let mut raw = Vec::with_capacity((row_bytes + 1) * (height as usize));
    for y in 0..(height as usize) {
        raw.push(0); // Filter type 0 (None)
        let start = y * row_bytes;
        raw.extend_from_slice(&rgba[start..start + row_bytes]);
    }

    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(&raw)
        .map_err(|e| format!("PNG deflate write failed: {}", e))?;
    let compressed = enc
        .finish()
        .map_err(|e| format!("PNG deflate finish failed: {}", e))?;

    let mut png = Vec::with_capacity(64 + compressed.len());
    png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // Bit depth
    ihdr[9] = 6; // Color type: RGBA
    ihdr[10] = 0; // Compression
    ihdr[11] = 0; // Filter
    ihdr[12] = 0; // Interlace
    push_chunk(&mut png, b"IHDR", &ihdr);
    push_chunk(&mut png, b"IDAT", &compressed);
    push_chunk(&mut png, b"IEND", &[]);
    Ok(png)
}

pub fn crop_rgba_region(
    width: u32,
    height: u32,
    rgba: &[u8],
    x: u32,
    y: u32,
    crop_w: u32,
    crop_h: u32,
) -> Result<(u32, u32, Vec<u8>), String> {
    if width == 0 || height == 0 || crop_w == 0 || crop_h == 0 {
        return Err("Crop dimensions must be positive".to_string());
    }
    let rx = x.min(width.saturating_sub(1));
    let ry = y.min(height.saturating_sub(1));
    let rw = crop_w.min(width.saturating_sub(rx)).max(1);
    let rh = crop_h.min(height.saturating_sub(ry)).max(1);
    let mut out = Vec::with_capacity((rw as usize) * (rh as usize) * 4);
    let stride = (width as usize) * 4;
    let copy_len = (rw as usize) * 4;
    for row in 0..(rh as usize) {
        let src_off = ((ry as usize) + row) * stride + (rx as usize) * 4;
        if src_off + copy_len <= rgba.len() {
            out.extend_from_slice(&rgba[src_off..src_off + copy_len]);
        }
    }
    Ok((rw, rh, out))
}

pub fn downscale_rgba_if_needed(
    width: u32,
    height: u32,
    rgba: &[u8],
    max_width: u32,
) -> (u32, u32, Vec<u8>) {
    if width == 0 || height == 0 || max_width == 0 || width <= max_width {
        return (width, height, rgba.to_vec());
    }
    let dst_w = max_width.max(1);
    let dst_h = (((height as u64) * (dst_w as u64)) / (width as u64)).max(1) as u32;
    let mut out = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    let src_stride = (width as usize) * 4;
    for dy in 0..(dst_h as usize) {
        let sy = ((dy as u64) * (height as u64) / (dst_h as u64)).min((height - 1) as u64) as usize;
        for dx in 0..(dst_w as usize) {
            let sx = ((dx as u64) * (width as u64) / (dst_w as u64)).min((width - 1) as u64) as usize;
            let s_idx = sy * src_stride + sx * 4;
            let d_idx = (dy * (dst_w as usize) + dx) * 4;
            if s_idx + 4 <= rgba.len() {
                out[d_idx..d_idx + 4].copy_from_slice(&rgba[s_idx..s_idx + 4]);
            }
        }
    }
    (dst_w, dst_h, out)
}

/// Maps human-readable key names (e.g. "Enter", "Ctrl", "Win", "F5", "a") to X11 RFB keysyms.
pub fn map_key_name_to_x11_keysym(key: &str) -> Option<u32> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() == 1 {
        let ch = trimmed.chars().next()?;
        let code = ch as u32;
        if (0x20..=0x7E).contains(&code) {
            return Some(code);
        }
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "ctrl" | "control" | "lctrl" | "controlleft" => Some(0xFFE3),
        "rctrl" | "controlright" => Some(0xFFE4),
        "shift" | "lshift" | "shiftleft" => Some(0xFFE1),
        "rshift" | "shiftright" => Some(0xFFE2),
        "alt" | "lalt" | "altleft" | "option" => Some(0xFFE9),
        "ralt" | "altright" => Some(0xFFEA),
        "win" | "super" | "meta" | "cmd" | "command" | "lwin" | "metaleft" => Some(0xFFEB),
        "rwin" | "metaright" => Some(0xFFEC),
        "enter" | "return" => Some(0xFF0D),
        "tab" => Some(0xFF09),
        "esc" | "escape" => Some(0xFF1B),
        "backspace" | "bs" => Some(0xFF08),
        "delete" | "del" => Some(0xFFFF),
        "insert" | "ins" => Some(0xFF63),
        "space" => Some(0x0020),
        "home" => Some(0xFF50),
        "end" => Some(0xFF57),
        "pageup" | "pgup" => Some(0xFF55),
        "pagedown" | "pgdn" => Some(0xFF56),
        "left" | "arrowleft" => Some(0xFF51),
        "up" | "arrowup" => Some(0xFF52),
        "right" | "arrowright" => Some(0xFF53),
        "down" | "arrowdown" => Some(0xFF54),
        "printscreen" | "prtsc" => Some(0xFF61),
        "capslock" => Some(0xFFE5),
        "f1" => Some(0xFFBE),
        "f2" => Some(0xFFBF),
        "f3" => Some(0xFFC0),
        "f4" => Some(0xFFC1),
        "f5" => Some(0xFFC2),
        "f6" => Some(0xFFC3),
        "f7" => Some(0xFFC4),
        "f8" => Some(0xFFC5),
        "f9" => Some(0xFFC6),
        "f10" => Some(0xFFC7),
        "f11" => Some(0xFFC8),
        "f12" => Some(0xFFC9),
        _ => None,
    }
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
    jump_otp: Option<&str>,
) -> Result<ProtocolProbeResult, String> {
    let start = Instant::now();
    let mut _tunnel: Option<SshPortTunnel> = None;
    let (connect_host, connect_port, via_tunnel) =
        if let Some(jh) = jump_host.map(str::trim).filter(|s| !s.is_empty()) {
            let tun = SshPortTunnel::establish_with_otp(
                jh,
                host.trim(),
                port,
                password,
                ssh_key_path,
                jump_otp,
            )?;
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
    jump_otp: Option<&str>,
) -> Result<ProtocolProbeResult, String> {
    let start = Instant::now();
    let mut _tunnel: Option<SshPortTunnel> = None;

    let (tcp_host, tcp_port, via_tunnel, use_http_connect) =
        if let Some(jh) = jump_host.map(str::trim).filter(|s| !s.is_empty()) {
            let tun = SshPortTunnel::establish_with_otp(
                jh,
                host.trim(),
                port,
                password,
                ssh_key_path,
                jump_otp,
            )?;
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
pub fn vnc_set_desktop_size(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
    width: u16,
    height: u16,
) -> Result<(), String> {
    state.set_vnc_desktop_size(&session_id, width, height)
}

#[tauri::command]
pub fn vnc_pull_frame(
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
) -> Result<tauri::ipc::Response, String> {
    let bytes = state.pull_vnc_frame(&session_id)?;
    Ok(tauri::ipc::Response::new(bytes))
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
    app: AppHandle,
    host: String,
    port: u16,
    jump_host: Option<String>,
    jump_host_password: Option<String>,
    jump_host_totp_entry_id: Option<String>,
    password: Option<String>,
    ssh_key_path: Option<String>,
) -> Result<ProtocolProbeResult, String> {
    let tunnel_pw = jump_host_password.or(password);
    let jump_otp = resolve_jump_host_otp(&app, jump_host_totp_entry_id.as_deref());
    tokio::task::spawn_blocking(move || {
        probe_rdp_server(
            &host,
            port,
            jump_host.as_deref(),
            tunnel_pw.as_deref(),
            ssh_key_path.as_deref(),
            jump_otp.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("RDP probe task error: {}", e))?
}

#[tauri::command]
pub async fn launch_rdp_session(
    app: AppHandle,
    state: tauri::State<'_, GraphicalSessionManager>,
    options: RdpLaunchOptions,
) -> Result<ExternalLaunchResult, String> {
    let mgr = state.inner().clone();
    let jump_otp = resolve_jump_host_otp(&app, options.jump_host_totp_entry_id.as_deref());
    tokio::task::spawn_blocking(move || mgr.launch_rdp(options, jump_otp.as_deref()))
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
    app: AppHandle,
    host: String,
    port: u16,
    proxy: Option<String>,
    jump_host: Option<String>,
    jump_host_password: Option<String>,
    jump_host_totp_entry_id: Option<String>,
    password: Option<String>,
    ssh_key_path: Option<String>,
) -> Result<ProtocolProbeResult, String> {
    let tunnel_pw = jump_host_password.or(password);
    let jump_otp = resolve_jump_host_otp(&app, jump_host_totp_entry_id.as_deref());
    tokio::task::spawn_blocking(move || {
        probe_spice_server(
            &host,
            port,
            proxy.as_deref(),
            jump_host.as_deref(),
            tunnel_pw.as_deref(),
            ssh_key_path.as_deref(),
            jump_otp.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("SPICE probe task error: {}", e))?
}

#[tauri::command]
pub async fn launch_spice_session(
    app: AppHandle,
    state: tauri::State<'_, GraphicalSessionManager>,
    options: SpiceLaunchOptions,
) -> Result<ExternalLaunchResult, String> {
    let mgr = state.inner().clone();
    let jump_otp = resolve_jump_host_otp(&app, options.jump_host_totp_entry_id.as_deref());
    tokio::task::spawn_blocking(move || mgr.launch_spice(options, jump_otp.as_deref()))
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
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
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

    // 2. Connect upstream TCP (direct or via HTTP CONNECT proxy) with bounded timeout
    let upstream_res: Result<tokio::net::TcpStream, String> = async {
        if let Some(px) = http_proxy.filter(|s| !s.trim().is_empty()) {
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
            let mut s = tokio::time::timeout(
                Duration::from_secs(8),
                tokio::net::TcpStream::connect(&addr),
            )
            .await
            .map_err(|_| format!("Proxy connect timed out: {}", addr))?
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
            Ok(s)
        } else {
            tokio::time::timeout(
                Duration::from_secs(8),
                tokio::net::TcpStream::connect(format!("{}:{}", target_host, target_port)),
            )
            .await
            .map_err(|_| format!("Upstream connect timed out: {}:{}", target_host, target_port))?
            .map_err(|e| format!("Upstream connect failed: {}", e))
        }
    }
    .await;

    let upstream = match upstream_res {
        Ok(s) => s,
        Err(err) => {
            let _ = ws_stream
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                .await;
            return Err(err);
        }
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

    let mut ws_to_tcp = tokio::spawn(async move {
        let mut hdr = [0u8; 2];
        let mut data = Vec::with_capacity(4096);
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
            data.resize(payload_len, 0);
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
            if data.capacity() > 262_144 && payload_len <= 4096 {
                data.clear();
                data.shrink_to(4096);
            }
        }
    });

    let mut tcp_to_ws = tokio::spawn(async move {
        // 256 KB read chunk with full RFC 6455 7/16/64-bit binary frame encoding cuts
        // WebSocket framing overhead and JS wakeups up to 16x on large SPICE display frames.
        let mut buf = vec![0u8; 262_144];
        let mut frame = Vec::with_capacity(262_154);
        while let Ok(n) = tcp_rd.read(&mut buf).await {
            if n == 0 {
                break;
            }
            frame.clear();
            frame.push(0x82); // FIN=1, opcode=2 (Binary)
            if n < 126 {
                frame.push(n as u8);
            } else if n <= 65_535 {
                frame.push(126);
                frame.extend_from_slice(&(n as u16).to_be_bytes());
            } else {
                frame.push(127);
                frame.extend_from_slice(&(n as u64).to_be_bytes());
            }
            frame.extend_from_slice(&buf[..n]);
            if ws_wr.write_all(&frame).await.is_err() {
                break;
            }
        }
    });

    let _ = tokio::select! {
        _ = &mut ws_to_tcp => { tcp_to_ws.abort(); },
        _ = &mut tcp_to_ws => { ws_to_tcp.abort(); },
        _ = shutdown_rx.changed() => {
            ws_to_tcp.abort();
            tcp_to_ws.abort();
        },
    };
    Ok(())
}

#[tauri::command]
pub async fn start_ws_tcp_bridge(
    app: AppHandle,
    state: tauri::State<'_, GraphicalSessionManager>,
    session_id: String,
    host: String,
    port: u16,
    proxy: Option<String>,
    jump_host: Option<String>,
    jump_host_password: Option<String>,
    jump_host_totp_entry_id: Option<String>,
    password: Option<String>,
    ssh_key_path: Option<String>,
) -> Result<WsBridgeInfo, String> {
    state.stop_ws_bridge(&session_id);

    let jump_otp = resolve_jump_host_otp(&app, jump_host_totp_entry_id.as_deref());
    let mut tunnel_holder: Option<Arc<Mutex<SshPortTunnel>>> = None;
    let (upstream_host, upstream_port, via_tunnel, effective_proxy) = if let Some(jh) =
        jump_host.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    {
        let rh = host.trim().to_string();
        let pw = jump_host_password.or(password);
        let kp = ssh_key_path.clone();
        let otp_clone = jump_otp.clone();
        let tun = tokio::task::spawn_blocking(move || {
            SshPortTunnel::establish_with_otp(
                &jh,
                &rh,
                port,
                pw.as_deref(),
                kp.as_deref(),
                otp_clone.as_deref(),
            )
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
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

    let task = tokio::spawn(async move {
        while alive_worker.load(Ordering::SeqCst) {
            if let Ok((sock, _)) = listener.accept().await {
                let th = upstream_host.clone();
                let prx = effective_proxy.clone();
                let rx = shutdown_rx.clone();
                tokio::spawn(async move {
                    let _ = relay_ws_to_tcp_client(sock, th, upstream_port, prx, rx).await;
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
                shutdown_tx,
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

    #[test]
    fn test_zrle_solid_packed_and_rle_decode() {
        let mut fb = VncFramebufferState::new(4, 2);
        // Subencoding 1 (solid RGB [10, 20, 30])
        decode_zrle_rect_into_fb(&mut fb, 0, 0, 4, 2, &[1, 10, 20, 30]).unwrap();
        assert_eq!(&fb.rgba[0..4], &[10, 20, 30, 255]);
        assert_eq!(&fb.rgba[7 * 4..8 * 4], &[10, 20, 30, 255]);

        // Subencoding 2 (2-color 1bpp packed palette: [255,0,0] and [0,255,0], row0=0b1010_0000, row1=0b0101_0000)
        let packed = [2u8, 255, 0, 0, 0, 255, 0, 0b1010_0000, 0b0101_0000];
        decode_zrle_rect_into_fb(&mut fb, 0, 0, 4, 2, &packed).unwrap();
        assert_eq!(&fb.rgba[0..4], &[0, 255, 0, 255]);
        assert_eq!(&fb.rgba[4..8], &[255, 0, 0, 255]);
        assert_eq!(&fb.rgba[4 * 4..5 * 4], &[255, 0, 0, 255]);
        assert_eq!(&fb.rgba[5 * 4..6 * 4], &[0, 255, 0, 255]);

        // Subencoding 128 (plain RLE: 5 pixels of [1,2,3], 3 pixels of [4,5,6])
        let rle = [128u8, 1, 2, 3, 4, 4, 5, 6, 2];
        decode_zrle_rect_into_fb(&mut fb, 0, 0, 4, 2, &rle).unwrap();
        assert_eq!(&fb.rgba[4 * 4..5 * 4], &[1, 2, 3, 255]);
        assert_eq!(&fb.rgba[5 * 4..6 * 4], &[4, 5, 6, 255]);
    }

    #[test]
    fn test_tight_gradient_filter_decode() {
        // 2x2 rect: pixel (0,0)=[10,20,30], (1,0)=diff[5,5,5]=>[15,25,35], (0,1)=diff[2,2,2]=>[12,22,32],
        // (1,1): est=12+15-10=17, diff[3,3,3]=>[20,30,40]
        let diff = [10u8, 20, 30, 5, 5, 5, 2, 2, 2, 3, 3, 3];
        let rgba = decode_tight_gradient_to_rgba(2, 2, &diff);
        assert_eq!(&rgba[0..4], &[10, 20, 30, 255]);
        assert_eq!(&rgba[4..8], &[15, 25, 35, 255]);
        assert_eq!(&rgba[8..12], &[12, 22, 32, 255]);
        assert_eq!(&rgba[12..16], &[20, 30, 40, 255]);
    }

    #[test]
    fn test_extract_jump_hostname() {
        assert_eq!(extract_jump_hostname("root@10.0.2.200:22"), "10.0.2.200");
        assert_eq!(extract_jump_hostname("root@10.0.2.200"), "10.0.2.200");
        assert_eq!(extract_jump_hostname("10.0.2.200:2222"), "10.0.2.200");
        assert_eq!(extract_jump_hostname("10.0.2.200"), "10.0.2.200");
        assert_eq!(extract_jump_hostname("admin@[::1]:22"), "::1");
    }

    #[tokio::test]
    async fn test_ws_tcp_bridge_relays_spice_binary_and_shuts_down_cleanly() {
        // 1. Mock SPICE upstream TCP server that verifies incoming "REDQ" magic and replies "REDQ\x02\x00\x00\x00"
        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = upstream_listener.accept().await {
                let mut hdr = [0u8; 4];
                if sock.read_exact(&mut hdr).await.is_ok() && &hdr == b"REDQ" {
                    let _ = sock.write_all(b"REDQ\x02\x00\x00\x00").await;
                    // Hold connection open until bridge shuts it down
                    let mut sink = [0u8; 16];
                    let _ = sock.read(&mut sink).await;
                }
            }
        });

        // 2. Local WS listener running relay_ws_to_tcp_client with a watch shutdown channel
        let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let relay_handle = tokio::spawn(async move {
            let (sock, _) = ws_listener.accept().await.unwrap();
            relay_ws_to_tcp_client(sock, "127.0.0.1".to_string(), upstream_port, None, shutdown_rx)
                .await
        });

        // 3. Perform RFC 6455 WebSocket upgrade with `binary` subprotocol
        let mut client = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", ws_port))
            .await
            .unwrap();
        let req = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: binary\r\nSec-WebSocket-Version: 13\r\n\r\n";
        client.write_all(req.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        let mut b = [0u8; 1];
        while !resp.ends_with(b"\r\n\r\n") {
            client.read_exact(&mut b).await.unwrap();
            resp.push(b[0]);
        }
        let resp_str = String::from_utf8_lossy(&resp);
        assert!(resp_str.contains("101 Switching Protocols"), "resp={}", resp_str);
        assert!(resp_str.contains("Sec-WebSocket-Protocol: binary"), "resp={}", resp_str);

        // 4. Send masked binary frame carrying SPICE magic "REDQ"
        let mask = [0x11u8, 0x22, 0x33, 0x44];
        let payload = b"REDQ";
        let mut frame = vec![0x82u8, 0x80 | (payload.len() as u8)];
        frame.extend_from_slice(&mask);
        for (idx, byte) in payload.iter().enumerate() {
            frame.push(byte ^ mask[idx & 3]);
        }
        client.write_all(&frame).await.unwrap();

        // 5. Read server binary frame and verify exact SPICE reply bytes
        let mut srv_hdr = [0u8; 2];
        client.read_exact(&mut srv_hdr).await.unwrap();
        assert_eq!(srv_hdr[0], 0x82);
        let len = (srv_hdr[1] & 0x7F) as usize;
        let mut srv_payload = vec![0u8; len];
        client.read_exact(&mut srv_payload).await.unwrap();
        assert_eq!(&srv_payload, b"REDQ\x02\x00\x00\x00");

        // 6. Trigger watch shutdown and confirm relay exits promptly
        shutdown_tx.send(true).unwrap();
        let relay_res = tokio::time::timeout(Duration::from_secs(2), relay_handle)
            .await
            .expect("relay must exit promptly on shutdown signal")
            .unwrap();
        assert!(relay_res.is_ok());
    }

    #[tokio::test]
    async fn test_ws_tcp_bridge_relays_large_64bit_binary_frames() {
        // Verify >65535-byte SPICE display bursts are framed cleanly (including RFC 6455 64-bit length 127)
        const TOTAL_BYTES: usize = 100_000;
        let expected: Vec<u8> = (0..TOTAL_BYTES).map(|i| ((i * 31 + 7) & 0xFF) as u8).collect();
        let expected_srv = expected.clone();

        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = upstream_listener.accept().await {
                let _ = sock.write_all(&expected_srv).await;
                let mut sink = [0u8; 16];
                let _ = sock.read(&mut sink).await;
            }
        });

        let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let relay_handle = tokio::spawn(async move {
            let (sock, _) = ws_listener.accept().await.unwrap();
            relay_ws_to_tcp_client(sock, "127.0.0.1".to_string(), upstream_port, None, shutdown_rx)
                .await
        });

        let mut client = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", ws_port))
            .await
            .unwrap();
        let req = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: binary\r\nSec-WebSocket-Version: 13\r\n\r\n";
        client.write_all(req.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        let mut b = [0u8; 1];
        while !resp.ends_with(b"\r\n\r\n") {
            client.read_exact(&mut b).await.unwrap();
            resp.push(b[0]);
        }
        assert!(String::from_utf8_lossy(&resp).contains("101 Switching Protocols"));

        // Read RFC 6455 binary frames (supporting 7-bit, 16-bit 126, and 64-bit 127 lengths)
        let mut received = Vec::with_capacity(TOTAL_BYTES);
        while received.len() < TOTAL_BYTES {
            let mut hdr = [0u8; 2];
            client.read_exact(&mut hdr).await.unwrap();
            assert_eq!(hdr[0], 0x82);
            let len_code = hdr[1] & 0x7F;
            let frame_len = if len_code < 126 {
                len_code as usize
            } else if len_code == 126 {
                let mut ext = [0u8; 2];
                client.read_exact(&mut ext).await.unwrap();
                u16::from_be_bytes(ext) as usize
            } else {
                let mut ext = [0u8; 8];
                client.read_exact(&mut ext).await.unwrap();
                u64::from_be_bytes(ext) as usize
            };
            let start = received.len();
            received.resize(start + frame_len, 0);
            client.read_exact(&mut received[start..]).await.unwrap();
        }
        assert_eq!(received.len(), expected.len());
        assert_eq!(received, expected);

        shutdown_tx.send(true).unwrap();
        let relay_res = tokio::time::timeout(Duration::from_secs(2), relay_handle)
            .await
            .expect("relay must exit promptly on shutdown signal")
            .unwrap();
        assert!(relay_res.is_ok());
    }

    #[test]
    fn test_vnc_extended_clipboard_utf8_cjk_roundtrip_and_bounds_safety() {
        let caps_pkt = build_vnc_ext_clip_caps_packet();
        assert_eq!(caps_pkt[0], 6);
        let caps_len = i32::from_be_bytes([caps_pkt[4], caps_pkt[5], caps_pkt[6], caps_pkt[7]]);
        assert_eq!(caps_len, -8);
        let caps_flags = u32::from_be_bytes([caps_pkt[8], caps_pkt[9], caps_pkt[10], caps_pkt[11]]);
        let (actions, formats, max_text) = parse_vnc_ext_clip_caps(caps_flags, &caps_pkt[12..]);
        assert_ne!(actions & RFB_EXT_CLIP_ACTION_PROVIDE, 0);
        assert_ne!(formats & RFB_EXT_CLIP_FORMAT_TEXT, 0);
        assert_eq!(max_text, RFB_EXT_CLIP_MAX_UNSOLICITED_TEXT);

        // Full UTF-8 CJK + emoji + CRLF normalization roundtrip
        let sample = "中文剪贴板测试 🚀\r\n第二行 12345 — \"quoted\"";
        let provide_pkt = build_vnc_ext_clip_provide_text_packet(sample).unwrap();
        assert_eq!(provide_pkt[0], 6);
        let neg_len = i32::from_be_bytes([
            provide_pkt[4],
            provide_pkt[5],
            provide_pkt[6],
            provide_pkt[7],
        ]);
        assert!(neg_len < 0);
        assert_eq!(neg_len.unsigned_abs() as usize, provide_pkt.len() - 8);
        let provide_flags = u32::from_be_bytes([
            provide_pkt[8],
            provide_pkt[9],
            provide_pkt[10],
            provide_pkt[11],
        ]);
        let decoded = parse_vnc_ext_clip_provide_text(provide_flags, &provide_pkt[12..]).unwrap();
        assert_eq!(decoded, "中文剪贴板测试 🚀\n第二行 12345 — \"quoted\"");

        // Malformed inflated item_len exceeding remaining payload must be rejected safely (CVE-2026-8343)
        let mut bad_raw = Vec::new();
        bad_raw.extend_from_slice(&9999u32.to_be_bytes());
        bad_raw.extend_from_slice(b"hi\0");
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(&bad_raw).unwrap();
        let bad_z = enc.finish().unwrap();
        assert_eq!(
            parse_vnc_ext_clip_provide_text(
                RFB_EXT_CLIP_ACTION_PROVIDE | RFB_EXT_CLIP_FORMAT_TEXT,
                &bad_z,
            ),
            None
        );

        // TigerVNC `SMsgWriter::writeClipboardProvide` flushes with Z_SYNC_FLUSH (no Z_FINISH trailer)
        let tiger_text = "TigerVNC 远端复制中文 123\n第二行\0";
        let mut tiger_raw = Vec::with_capacity(4 + tiger_text.len());
        tiger_raw.extend_from_slice(&(tiger_text.len() as u32).to_be_bytes());
        tiger_raw.extend_from_slice(tiger_text.as_bytes());
        let mut comp = flate2::Compress::new(Compression::fast(), true);
        let mut sync_z = vec![0u8; tiger_raw.len() + 64];
        let status = comp
            .compress(&tiger_raw, &mut sync_z, flate2::FlushCompress::Sync)
            .unwrap();
        assert_eq!(status, flate2::Status::Ok);
        sync_z.truncate(comp.total_out() as usize);
        let tiger_decoded = parse_vnc_ext_clip_provide_text(
            RFB_EXT_CLIP_ACTION_PROVIDE | RFB_EXT_CLIP_FORMAT_TEXT,
            &sync_z,
        )
        .expect("must decode TigerVNC Z_SYNC_FLUSH clipboard payload");
        assert_eq!(tiger_decoded, "TigerVNC 远端复制中文 123\n第二行");

        // Legacy Latin-1 decoding never produces U+FFFD replacement glyphs for 0x80..0xFF bytes
        let latin1_bytes = [0x63u8, 0x61, 0x66, 0xE9, b'\r', b'\n']; // "café\r\n" in ISO-8859-1
        assert_eq!(decode_legacy_vnc_cut_text(&latin1_bytes), "café\n");
        let legacy_pkt = encode_legacy_vnc_cut_text("café\r\n");
        assert_eq!(&legacy_pkt[8..], &[0x63, 0x61, 0x66, 0xE9, b'\n']);
    }
}
