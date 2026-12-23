use base64::Engine as _;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::remote::RemoteSessionConfig;

const MAX_ACTIVE_BRIDGES: usize = 64;
const PROXY_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const PROXY_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProxyKind {
    Socks5,
    Http,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ProxyConfig {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedSshEndpoint {
    pub connect_host: String,
    pub connect_port: u16,
    pub effective_jump_host: Option<String>,
    pub extra_ssh_args: Vec<String>,
    pub uses_proxy_bridge: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct BridgeKey {
    proxy: ProxyConfig,
    dest_host: String,
    dest_port: u16,
}

struct BridgeEntry {
    local_port: u16,
    shutdown: Arc<AtomicBool>,
    last_used: Instant,
}

static BRIDGE_POOL: OnceLock<Mutex<HashMap<BridgeKey, BridgeEntry>>> = OnceLock::new();

fn pool() -> &'static Mutex<HashMap<BridgeKey, BridgeEntry>> {
    BRIDGE_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

impl ProxyConfig {
    /// Extracts and validates an optional upstream proxy configuration from an SSH session.
    pub fn from_session(sess: &RemoteSessionConfig) -> Result<Option<Self>, String> {
        let raw_type = sess
            .proxy_type
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_ascii_lowercase();
        let kind = match raw_type.as_str() {
            "" | "none" => return Ok(None),
            "socks5" | "socks5h" => ProxyKind::Socks5,
            "http" | "https" | "http-connect" => ProxyKind::Http,
            other => {
                return Err(format!("Unsupported SSH proxy type '{}'", other));
            }
        };

        let host = sess
            .proxy_host
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if host.is_empty() {
            return Err("Proxy host is required when SSH proxy is enabled".to_string());
        }
        if host.chars().any(|c| c.is_whitespace() || c == '\r' || c == '\n') {
            return Err("Proxy host contains invalid whitespace or control characters".to_string());
        }

        let default_port = match kind {
            ProxyKind::Socks5 => 1080,
            ProxyKind::Http => 8080,
        };
        let port = match sess.proxy_port {
            Some(0) => return Err("Proxy port must be between 1 and 65535".to_string()),
            Some(p) => p,
            None => default_port,
        };

        let username = sess
            .proxy_user
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let password = sess
            .proxy_password
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        if let Some(ref u) = username {
            if u.contains('\r') || u.contains('\n') {
                return Err("Proxy username contains invalid line breaks".to_string());
            }
            if kind == ProxyKind::Socks5 && u.len() > 255 {
                return Err("SOCKS5 proxy username exceeds 255 bytes".to_string());
            }
        }
        if let Some(ref p) = password {
            if p.contains('\r') || p.contains('\n') {
                return Err("Proxy password contains invalid line breaks".to_string());
            }
            if kind == ProxyKind::Socks5 && p.len() > 255 {
                return Err("SOCKS5 proxy password exceeds 255 bytes".to_string());
            }
        }

        Ok(Some(Self {
            kind,
            host,
            port,
            username,
            password,
        }))
    }
}

/// Parses the first hop of an OpenSSH ProxyJump (`-J`) specification.
///
/// Examples:
/// - `bastion.example.com` -> `(None, "bastion.example.com", 22, None)`
/// - `ops@bastion.example.com:2222,hop2:2200` -> `(Some("ops"), "bastion.example.com", 2222, Some("hop2:2200"))`
/// - `ops@[::1]:2222` -> `(Some("ops"), "::1", 2222, None)`
pub fn parse_jump_first_hop(jump: &str) -> (Option<String>, String, u16, Option<String>) {
    let trimmed = jump.trim();
    let (first_raw, rest) = match trimmed.split_once(',') {
        Some((head, tail)) => {
            let tail_trim = tail.trim();
            (
                head.trim(),
                if tail_trim.is_empty() {
                    None
                } else {
                    Some(tail_trim.to_string())
                },
            )
        }
        None => (trimmed, None),
    };

    let first_no_scheme = first_raw
        .strip_prefix("ssh://")
        .unwrap_or(first_raw)
        .trim();

    let (user, host_port) = match first_no_scheme.rsplit_once('@') {
        Some((u, hp)) if !u.trim().is_empty() => (Some(u.trim().to_string()), hp.trim()),
        _ => (None, first_no_scheme),
    };

    let (host, port) = if let Some(after_open) = host_port.strip_prefix('[') {
        if let Some((v6_host, after_close)) = after_open.split_once(']') {
            let port = after_close
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(22);
            (v6_host.to_string(), port)
        } else {
            (host_port.to_string(), 22)
        }
    } else if let Some((h, p)) = host_port.rsplit_once(':') {
        if let Ok(parsed_port) = p.parse::<u16>() {
            (h.trim().to_string(), parsed_port)
        } else {
            (host_port.to_string(), 22)
        }
    } else {
        (host_port.to_string(), 22)
    };

    (user, host, port, rest)
}

/// Formats a host and port as a standard authority (`[ipv6]:port` or `host:port`).
fn format_authority(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !(trimmed.starts_with('[') && trimmed.ends_with(']')) {
        format!("[{}]:{}", trimmed, port)
    } else {
        format!("{}:{}", trimmed, port)
    }
}

/// Connects a TCP stream to the upstream proxy server with a bounded timeout.
fn dial_proxy_server(proxy: &ProxyConfig) -> Result<TcpStream, String> {
    let addr_spec = format_authority(&proxy.host, proxy.port);
    let addrs: Vec<SocketAddr> = addr_spec
        .to_socket_addrs()
        .map_err(|e| format!("Failed to resolve proxy address '{}': {}", addr_spec, e))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("Proxy host '{}' resolved to no addresses", proxy.host));
    }

    let mut last_err = String::new();
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, PROXY_CONNECT_TIMEOUT) {
            Ok(stream) => {
                let _ = stream.set_read_timeout(Some(PROXY_HANDSHAKE_TIMEOUT));
                let _ = stream.set_write_timeout(Some(PROXY_HANDSHAKE_TIMEOUT));
                let _ = stream.set_nodelay(true);
                return Ok(stream);
            }
            Err(e) => {
                last_err = e.to_string();
            }
        }
    }

    Err(format!(
        "Failed to connect to proxy {}: {}",
        addr_spec, last_err
    ))
}

fn socks5_reply_error(code: u8) -> &'static str {
    match code {
        0x01 => "general SOCKS server failure",
        0x02 => "connection not allowed by ruleset",
        0x03 => "network unreachable",
        0x04 => "host unreachable",
        0x05 => "connection refused by target host",
        0x06 => "TTL expired",
        0x07 => "command not supported",
        0x08 => "address type not supported",
        _ => "unknown SOCKS5 error",
    }
}

/// Performs an RFC 1928 SOCKS5 CONNECT handshake (with optional RFC 1929 username/password auth)
/// using remote DNS resolution (`ATYP=0x03`, `socks5h`) for domain names.
pub fn socks5_handshake(
    stream: &mut TcpStream,
    proxy: &ProxyConfig,
    dest_host: &str,
    dest_port: u16,
) -> Result<(), String> {
    let has_creds = proxy.username.is_some() || proxy.password.is_some();
    if has_creds {
        stream
            .write_all(&[0x05, 0x02, 0x00, 0x02])
            .map_err(|e| format!("SOCKS5 greeting write failed: {}", e))?;
    } else {
        stream
            .write_all(&[0x05, 0x01, 0x00])
            .map_err(|e| format!("SOCKS5 greeting write failed: {}", e))?;
    }
    stream
        .flush()
        .map_err(|e| format!("SOCKS5 greeting flush failed: {}", e))?;

    let mut method_resp = [0u8; 2];
    stream
        .read_exact(&mut method_resp)
        .map_err(|e| format!("SOCKS5 method selection read failed: {}", e))?;
    if method_resp[0] != 0x05 {
        return Err(format!(
            "Invalid SOCKS5 version in server response: 0x{:02x}",
            method_resp[0]
        ));
    }

    match method_resp[1] {
        0x00 => {}
        0x02 => {
            let user_bytes = proxy.username.as_deref().unwrap_or("").as_bytes();
            let pass_bytes = proxy.password.as_deref().unwrap_or("").as_bytes();
            if user_bytes.len() > 255 || pass_bytes.len() > 255 {
                return Err("SOCKS5 credentials exceed RFC 1929 255-byte limit".to_string());
            }
            let mut auth_req = Vec::with_capacity(3 + user_bytes.len() + pass_bytes.len());
            auth_req.push(0x01); // RFC 1929 subnegotiation version
            auth_req.push(user_bytes.len() as u8);
            auth_req.extend_from_slice(user_bytes);
            auth_req.push(pass_bytes.len() as u8);
            auth_req.extend_from_slice(pass_bytes);

            stream
                .write_all(&auth_req)
                .map_err(|e| format!("SOCKS5 auth write failed: {}", e))?;
            stream
                .flush()
                .map_err(|e| format!("SOCKS5 auth flush failed: {}", e))?;

            let mut auth_resp = [0u8; 2];
            stream
                .read_exact(&mut auth_resp)
                .map_err(|e| format!("SOCKS5 auth response read failed: {}", e))?;
            if auth_resp[1] != 0x00 {
                return Err("SOCKS5 proxy username/password authentication failed".to_string());
            }
        }
        0xFF => {
            return Err("SOCKS5 proxy rejected all offered authentication methods".to_string());
        }
        other => {
            return Err(format!(
                "SOCKS5 proxy selected unsupported auth method 0x{:02x}",
                other
            ));
        }
    }

    // Build CONNECT request
    let clean_dest = dest_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    if clean_dest.is_empty() {
        return Err("SOCKS5 destination host cannot be empty".to_string());
    }

    let mut req = Vec::with_capacity(7 + clean_dest.len());
    req.extend_from_slice(&[0x05, 0x01, 0x00]); // VER=5, CMD=CONNECT, RSV=0

    if let Ok(ip) = clean_dest.parse::<IpAddr>() {
        match ip {
            IpAddr::V4(v4) => {
                req.push(0x01);
                req.extend_from_slice(&v4.octets());
            }
            IpAddr::V6(v6) => {
                req.push(0x04);
                req.extend_from_slice(&v6.octets());
            }
        }
    } else {
        let host_bytes = clean_dest.as_bytes();
        if host_bytes.len() > 255 {
            return Err("SOCKS5 destination domain exceeds 255 bytes".to_string());
        }
        req.push(0x03); // Domain name (socks5h remote DNS resolution)
        req.push(host_bytes.len() as u8);
        req.extend_from_slice(host_bytes);
    }
    req.extend_from_slice(&dest_port.to_be_bytes());

    stream
        .write_all(&req)
        .map_err(|e| format!("SOCKS5 CONNECT write failed: {}", e))?;
    stream
        .flush()
        .map_err(|e| format!("SOCKS5 CONNECT flush failed: {}", e))?;

    let mut hdr = [0u8; 4];
    stream
        .read_exact(&mut hdr)
        .map_err(|e| format!("SOCKS5 CONNECT response header read failed: {}", e))?;
    if hdr[0] != 0x05 {
        return Err(format!(
            "Invalid SOCKS5 version in CONNECT response: 0x{:02x}",
            hdr[0]
        ));
    }
    if hdr[1] != 0x00 {
        return Err(format!(
            "SOCKS5 CONNECT to {}:{} failed (0x{:02x}: {})",
            clean_dest,
            dest_port,
            hdr[1],
            socks5_reply_error(hdr[1])
        ));
    }

    // Drain BND.ADDR + BND.PORT so zero trailing header bytes leak into the SSH stream
    let drain_len: usize = match hdr[3] {
        0x01 => 4 + 2,
        0x04 => 16 + 2,
        0x03 => {
            let mut len_buf = [0u8; 1];
            stream
                .read_exact(&mut len_buf)
                .map_err(|e| format!("SOCKS5 bound domain length read failed: {}", e))?;
            (len_buf[0] as usize) + 2
        }
        other => {
            return Err(format!(
                "SOCKS5 CONNECT response returned unknown ATYP 0x{:02x}",
                other
            ));
        }
    };
    let mut discard = vec![0u8; drain_len];
    stream
        .read_exact(&mut discard)
        .map_err(|e| format!("SOCKS5 bound address read failed: {}", e))?;

    Ok(())
}

/// Performs an RFC 9110 HTTP CONNECT proxy tunnel handshake (with optional Basic auth).
/// Reads byte-by-byte until `\r\n\r\n` so zero bytes of the subsequent SSH banner are consumed.
pub fn http_connect_handshake(
    stream: &mut TcpStream,
    proxy: &ProxyConfig,
    dest_host: &str,
    dest_port: u16,
) -> Result<(), String> {
    let clean_dest = dest_host.trim();
    if clean_dest.is_empty()
        || clean_dest
            .chars()
            .any(|c| c.is_whitespace() || c == '\r' || c == '\n')
    {
        return Err("HTTP CONNECT destination host is empty or invalid".to_string());
    }

    let authority = format_authority(clean_dest, dest_port);
    let mut req = format!(
        "CONNECT {} HTTP/1.1\r\nHost: {}\r\nProxy-Connection: Keep-Alive\r\n",
        authority, authority
    );

    if proxy.username.is_some() || proxy.password.is_some() {
        let cred = format!(
            "{}:{}",
            proxy.username.as_deref().unwrap_or(""),
            proxy.password.as_deref().unwrap_or("")
        );
        let encoded = base64::engine::general_purpose::STANDARD.encode(cred.as_bytes());
        req.push_str(&format!("Proxy-Authorization: Basic {}\r\n", encoded));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("HTTP CONNECT request write failed: {}", e))?;
    stream
        .flush()
        .map_err(|e| format!("HTTP CONNECT request flush failed: {}", e))?;

    let mut header_bytes = Vec::with_capacity(256);
    let mut single = [0u8; 1];
    loop {
        stream
            .read_exact(&mut single)
            .map_err(|e| format!("HTTP CONNECT response read failed: {}", e))?;
        header_bytes.push(single[0]);
        if header_bytes.ends_with(b"\r\n\r\n") {
            break;
        }
        if header_bytes.len() >= MAX_HTTP_HEADER_BYTES {
            return Err("HTTP CONNECT proxy response headers exceeded 16 KiB limit".to_string());
        }
    }

    let header_str = String::from_utf8_lossy(&header_bytes);
    let status_line = header_str.lines().next().unwrap_or("").trim();
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);

    if (200..300).contains(&status_code) {
        return Ok(());
    }
    if status_code == 407 {
        return Err(
            "HTTP proxy authentication required or rejected (407 Proxy Authentication Required)"
                .to_string(),
        );
    }
    Err(format!(
        "HTTP CONNECT tunnel to {} failed: {}",
        authority, status_line
    ))
}

/// Dials the upstream proxy and establishes a raw TCP tunnel to `dest_host:dest_port`.
pub fn connect_via_proxy(
    proxy: &ProxyConfig,
    dest_host: &str,
    dest_port: u16,
) -> Result<TcpStream, String> {
    let mut upstream = dial_proxy_server(proxy)?;
    match proxy.kind {
        ProxyKind::Socks5 => socks5_handshake(&mut upstream, proxy, dest_host, dest_port)?,
        ProxyKind::Http => http_connect_handshake(&mut upstream, proxy, dest_host, dest_port)?,
    }
    // Clear handshake deadlines for long-lived interactive SSH sessions
    let _ = upstream.set_read_timeout(None);
    let _ = upstream.set_write_timeout(None);
    let _ = upstream.set_nodelay(true);
    Ok(upstream)
}

fn pipe_bidirectional(client: TcpStream, upstream: TcpStream) {
    let _ = client.set_nodelay(true);
    let _ = upstream.set_nodelay(true);

    let (Ok(mut c_read), Ok(mut u_write)) = (client.try_clone(), upstream.try_clone()) else {
        return;
    };
    let mut u_read = upstream;
    let mut c_write = client;

    let t1 = std::thread::Builder::new()
        .name("proxy-c2u".to_string())
        .spawn(move || {
            let _ = std::io::copy(&mut c_read, &mut u_write);
            let _ = u_write.shutdown(Shutdown::Write);
        });

    let _ = std::io::copy(&mut u_read, &mut c_write);
    let _ = c_write.shutdown(Shutdown::Write);

    if let Ok(handle) = t1 {
        let _ = handle.join();
    }
}

/// Returns the local `127.0.0.1` port of a pooled loopback TCP bridge that forwards
/// each accepted SSH connection through `proxy` to `dest_host:dest_port`.
pub fn get_or_start_proxy_bridge(
    proxy: &ProxyConfig,
    dest_host: &str,
    dest_port: u16,
) -> Result<u16, String> {
    let key = BridgeKey {
        proxy: proxy.clone(),
        dest_host: dest_host.trim().to_string(),
        dest_port,
    };

    {
        let mut map = pool().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get_mut(&key) {
            if !entry.shutdown.load(Ordering::Relaxed) {
                entry.last_used = Instant::now();
                return Ok(entry.local_port);
            }
        }
    }

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Failed to bind local SSH proxy bridge listener: {}", e))?;
    let local_port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect local proxy bridge address: {}", e))?
        .port();
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Failed to configure nonblocking proxy bridge listener: {}", e))?;

    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_clone = Arc::clone(&shutdown);
    let proxy_clone = proxy.clone();
    let dest_host_owned = key.dest_host.clone();

    std::thread::Builder::new()
        .name(format!("ssh-proxy-bridge-{}", local_port))
        .spawn(move || {
            while !shutdown_clone.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((client_stream, _)) => {
                        let _ = client_stream.set_nonblocking(false);
                        let p = proxy_clone.clone();
                        let h = dest_host_owned.clone();
                        let _ = std::thread::Builder::new()
                            .name("ssh-proxy-tunnel".to_string())
                            .spawn(move || {
                                match connect_via_proxy(&p, &h, dest_port) {
                                    Ok(upstream) => pipe_bidirectional(client_stream, upstream),
                                    Err(err) => {
                                        crate::log_debug(format!(
                                            "[PROXY BRIDGE] Tunnel to {}:{} via {:?} {}:{} failed: {}",
                                            h, dest_port, p.kind, p.host, p.port, err
                                        ));
                                        let _ = client_stream.shutdown(Shutdown::Both);
                                    }
                                }
                            });
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    Err(_) => {
                        if shutdown_clone.load(Ordering::Relaxed) {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
            }
        })
        .map_err(|e| format!("Failed to spawn local SSH proxy bridge thread: {}", e))?;

    let mut map = pool().lock().unwrap_or_else(|e| e.into_inner());
    if map.len() >= MAX_ACTIVE_BRIDGES {
        if let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(k, _)| k.clone())
        {
            if let Some(evicted) = map.remove(&oldest_key) {
                evicted.shutdown.store(true, Ordering::Relaxed);
            }
        }
    }
    map.insert(
        key,
        BridgeEntry {
            local_port,
            shutdown,
            last_used: Instant::now(),
        },
    );

    Ok(local_port)
}

/// Resolves the effective SSH connection target, ProxyJump string, and extra OpenSSH arguments
/// for a session, transparently starting a local loopback bridge when SOCKS5 or HTTP proxy is configured.
pub fn resolve_ssh_proxy_endpoint(
    sess: &RemoteSessionConfig,
) -> Result<ResolvedSshEndpoint, String> {
    let orig_host = sess
        .host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1")
        .to_string();
    let orig_port = sess.port.unwrap_or(22);
    let jump_trimmed = sess
        .jump_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let Some(proxy_cfg) = ProxyConfig::from_session(sess)? else {
        return Ok(ResolvedSshEndpoint {
            connect_host: orig_host,
            connect_port: orig_port,
            effective_jump_host: jump_trimmed,
            extra_ssh_args: Vec::new(),
            uses_proxy_bridge: false,
        });
    };

    if let Some(ref jump_spec) = jump_trimmed {
        // Proxy -> JumpHost -> Target: bridge the first jump hop through the upstream proxy
        let (hop_user, hop_host, hop_port, rest_hops) = parse_jump_first_hop(jump_spec);
        if hop_host.is_empty() {
            return Err(format!("Invalid jump host specification '{}'", jump_spec));
        }
        let local_port = get_or_start_proxy_bridge(&proxy_cfg, &hop_host, hop_port)?;
        let rewritten_first = match hop_user {
            Some(u) => format!("{}@127.0.0.1:{}", u, local_port),
            None => format!("127.0.0.1:{}", local_port),
        };
        let effective_jump = match rest_hops {
            Some(rest) => format!("{},{}", rewritten_first, rest),
            None => rewritten_first,
        };
        Ok(ResolvedSshEndpoint {
            connect_host: orig_host,
            connect_port: orig_port,
            effective_jump_host: Some(effective_jump),
            extra_ssh_args: Vec::new(),
            uses_proxy_bridge: true,
        })
    } else {
        // Proxy -> Target directly: bridge target through the upstream proxy and preserve HostKeyAlias
        let local_port = get_or_start_proxy_bridge(&proxy_cfg, &orig_host, orig_port)?;
        Ok(ResolvedSshEndpoint {
            connect_host: "127.0.0.1".to_string(),
            connect_port: local_port,
            effective_jump_host: None,
            extra_ssh_args: vec!["-o".to_string(), format!("HostKeyAlias={}", orig_host)],
            uses_proxy_bridge: true,
        })
    }
}

/// Gracefully stops all active local proxy bridge listeners on application shutdown.
pub fn shutdown_all_proxy_bridges() {
    let mut map = pool().lock().unwrap_or_else(|e| e.into_inner());
    for (_, entry) in map.drain() {
        entry.shutdown.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spawn_echo_target() -> (u16, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind echo target");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 256];
                if let Ok(n) = sock.read(&mut buf) {
                    let _ = sock.write_all(&buf[..n]);
                    let _ = sock.flush();
                }
            }
        });
        (port, handle)
    }

    #[test]
    fn parse_jump_first_hop_handles_single_multi_and_ipv6() {
        assert_eq!(
            parse_jump_first_hop("bastion.internal"),
            (None, "bastion.internal".to_string(), 22, None)
        );
        assert_eq!(
            parse_jump_first_hop("ops@bastion.internal:2222,hop2.internal:2200"),
            (
                Some("ops".to_string()),
                "bastion.internal".to_string(),
                2222,
                Some("hop2.internal:2200".to_string())
            )
        );
        assert_eq!(
            parse_jump_first_hop("admin@[::1]:2022"),
            (Some("admin".to_string()), "::1".to_string(), 2022, None)
        );
        assert_eq!(
            parse_jump_first_hop("ssh://root@10.0.0.5:2200"),
            (Some("root".to_string()), "10.0.0.5".to_string(), 2200, None)
        );
    }

    #[test]
    fn proxy_config_rejects_crlf_injection() {
        let sess = RemoteSessionConfig {
            proxy_type: Some("http".to_string()),
            proxy_host: Some("127.0.0.1".to_string()),
            proxy_port: Some(8080),
            proxy_user: Some("alice\r\nX-Injected: 1".to_string()),
            ..Default::default()
        };
        assert!(ProxyConfig::from_session(&sess).is_err());
    }

    #[test]
    fn socks5_no_auth_domain_roundtrip_via_bridge() {
        let (target_port, target_handle) = spawn_echo_target();

        // Mock SOCKS5 server accepting no-auth + ATYP=0x03 domain and forwarding to target_port
        let proxy_listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock socks5");
        let proxy_port = proxy_listener.local_addr().unwrap().port();
        let proxy_handle = std::thread::spawn(move || {
            let (mut sock, _) = proxy_listener.accept().unwrap();
            let mut greet = [0u8; 3];
            sock.read_exact(&mut greet).unwrap();
            assert_eq!(greet, [0x05, 0x01, 0x00]);
            sock.write_all(&[0x05, 0x00]).unwrap();

            let mut hdr = [0u8; 4];
            sock.read_exact(&mut hdr).unwrap();
            assert_eq!(hdr[0], 0x05);
            assert_eq!(hdr[1], 0x01);
            assert_eq!(hdr[3], 0x03); // Domain name (socks5h)

            let mut dlen = [0u8; 1];
            sock.read_exact(&mut dlen).unwrap();
            let mut domain = vec![0u8; dlen[0] as usize];
            sock.read_exact(&mut domain).unwrap();
            assert_eq!(String::from_utf8(domain).unwrap(), "prod-ssh.internal");

            let mut port_buf = [0u8; 2];
            sock.read_exact(&mut port_buf).unwrap();
            assert_eq!(u16::from_be_bytes(port_buf), target_port);

            let upstream = TcpStream::connect(("127.0.0.1", target_port)).unwrap();
            sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
                .unwrap();
            pipe_bidirectional(sock, upstream);
        });

        let sess = RemoteSessionConfig {
            id: "test-socks5".to_string(),
            name: "prod".to_string(),
            session_type: "ssh".to_string(),
            host: Some("prod-ssh.internal".to_string()),
            port: Some(target_port),
            proxy_type: Some("socks5".to_string()),
            proxy_host: Some("127.0.0.1".to_string()),
            proxy_port: Some(proxy_port),
            ..Default::default()
        };

        let resolved = resolve_ssh_proxy_endpoint(&sess).expect("resolve socks5 bridge");
        assert!(resolved.uses_proxy_bridge);
        assert_eq!(resolved.connect_host, "127.0.0.1");
        assert!(resolved
            .extra_ssh_args
            .contains(&"HostKeyAlias=prod-ssh.internal".to_string()));

        let mut client = TcpStream::connect(("127.0.0.1", resolved.connect_port)).unwrap();
        let banner = b"SSH-2.0-AtermioTest\r\n";
        client.write_all(banner).unwrap();
        let mut echoed = [0u8; 21];
        client.read_exact(&mut echoed).unwrap();
        assert_eq!(&echoed, banner);
        drop(client);

        let _ = proxy_handle.join();
        let _ = target_handle.join();
    }

    #[test]
    fn socks5_username_password_auth_success_and_failure() {
        // Test 1: Auth success
        let proxy_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let proxy_port = proxy_listener.local_addr().unwrap().port();
        let server_ok = std::thread::spawn(move || {
            let (mut sock, _) = proxy_listener.accept().unwrap();
            let mut greet = [0u8; 4];
            sock.read_exact(&mut greet).unwrap();
            assert_eq!(greet, [0x05, 0x02, 0x00, 0x02]);
            sock.write_all(&[0x05, 0x02]).unwrap();

            let mut ver_ulen = [0u8; 2];
            sock.read_exact(&mut ver_ulen).unwrap();
            assert_eq!(ver_ulen[0], 0x01);
            let mut user = vec![0u8; ver_ulen[1] as usize];
            sock.read_exact(&mut user).unwrap();
            let mut plen = [0u8; 1];
            sock.read_exact(&mut plen).unwrap();
            let mut pass = vec![0u8; plen[0] as usize];
            sock.read_exact(&mut pass).unwrap();
            assert_eq!(user, b"alice");
            assert_eq!(pass, b"s3cr3t");

            sock.write_all(&[0x01, 0x00]).unwrap();
            let mut req_hdr = [0u8; 10]; // VER CMD RSV ATYP(v4) 4B_IP 2B_PORT
            sock.read_exact(&mut req_hdr).unwrap();
            assert_eq!(req_hdr[3], 0x01);
            sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 22])
                .unwrap();
        });

        let cfg = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".to_string(),
            port: proxy_port,
            username: Some("alice".to_string()),
            password: Some("s3cr3t".to_string()),
        };
        let stream = connect_via_proxy(&cfg, "10.0.0.9", 22).expect("socks5 auth should succeed");
        drop(stream);
        server_ok.join().unwrap();

        // Test 2: Auth failure
        let proxy_listener2 = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let proxy_port2 = proxy_listener2.local_addr().unwrap().port();
        let server_fail = std::thread::spawn(move || {
            let (mut sock, _) = proxy_listener2.accept().unwrap();
            let mut greet = [0u8; 4];
            sock.read_exact(&mut greet).unwrap();
            sock.write_all(&[0x05, 0x02]).unwrap();

            let mut ver_ulen = [0u8; 2];
            sock.read_exact(&mut ver_ulen).unwrap();
            let mut user = vec![0u8; ver_ulen[1] as usize];
            sock.read_exact(&mut user).unwrap();
            let mut plen = [0u8; 1];
            sock.read_exact(&mut plen).unwrap();
            let mut pass = vec![0u8; plen[0] as usize];
            sock.read_exact(&mut pass).unwrap();

            sock.write_all(&[0x01, 0x01]).unwrap(); // failure status
        });

        let cfg_fail = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".to_string(),
            port: proxy_port2,
            username: Some("alice".to_string()),
            password: Some("wrong".to_string()),
        };
        let err = connect_via_proxy(&cfg_fail, "10.0.0.9", 22).unwrap_err();
        assert!(err.contains("authentication failed"));
        server_fail.join().unwrap();
    }

    #[test]
    fn http_connect_basic_auth_roundtrip_preserves_banner() {
        let (target_port, target_handle) = spawn_echo_target();

        let proxy_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let proxy_port = proxy_listener.local_addr().unwrap().port();
        let proxy_handle = std::thread::spawn(move || {
            let (mut sock, _) = proxy_listener.accept().unwrap();
            let mut buf = Vec::new();
            let mut b = [0u8; 1];
            while !buf.ends_with(b"\r\n\r\n") {
                sock.read_exact(&mut b).unwrap();
                buf.push(b[0]);
            }
            let req = String::from_utf8(buf).unwrap();
            assert!(req.starts_with(&format!("CONNECT 127.0.0.1:{} HTTP/1.1\r\n", target_port)));
            let expected_auth =
                base64::engine::general_purpose::STANDARD.encode(b"corp-user:corp-pass");
            assert!(req.contains(&format!("Proxy-Authorization: Basic {}\r\n", expected_auth)));

            let upstream = TcpStream::connect(("127.0.0.1", target_port)).unwrap();
            sock.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .unwrap();
            pipe_bidirectional(sock, upstream);
        });

        let cfg = ProxyConfig {
            kind: ProxyKind::Http,
            host: "127.0.0.1".to_string(),
            port: proxy_port,
            username: Some("corp-user".to_string()),
            password: Some("corp-pass".to_string()),
        };
        let mut tunnel = connect_via_proxy(&cfg, "127.0.0.1", target_port)
            .expect("http connect tunnel should succeed");
        tunnel.write_all(b"SSH-2.0-HttpConnect\r\n").unwrap();
        let mut echoed = [0u8; 21];
        tunnel.read_exact(&mut echoed).unwrap();
        assert_eq!(&echoed, b"SSH-2.0-HttpConnect\r\n");
        drop(tunnel);

        proxy_handle.join().unwrap();
        target_handle.join().unwrap();
    }

    #[test]
    fn resolve_ssh_proxy_rewrites_first_jump_hop_and_keeps_final_target() {
        let sess = RemoteSessionConfig {
            id: "test-jump-proxy".to_string(),
            name: "inner-node".to_string(),
            session_type: "ssh".to_string(),
            host: Some("10.20.30.40".to_string()),
            port: Some(2222),
            jump_host: Some("jumpuser@bastion.corp:2200,hop2.corp".to_string()),
            proxy_type: Some("socks5".to_string()),
            proxy_host: Some("127.0.0.1".to_string()),
            proxy_port: Some(1080),
            ..Default::default()
        };
        let resolved = resolve_ssh_proxy_endpoint(&sess).expect("resolve jump + proxy");
        assert!(resolved.uses_proxy_bridge);
        assert_eq!(resolved.connect_host, "10.20.30.40");
        assert_eq!(resolved.connect_port, 2222);
        let eff_jump = resolved.effective_jump_host.expect("effective jump host");
        assert!(eff_jump.starts_with("jumpuser@127.0.0.1:"));
        assert!(eff_jump.ends_with(",hop2.corp"));
        assert!(resolved.extra_ssh_args.is_empty());
    }
}
