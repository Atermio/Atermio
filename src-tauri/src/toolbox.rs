use base64::Engine;
use chrono::Local;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::oneshot;

const MAX_LOG_ENTRIES: usize = 300;
const MAX_SYSLOG_ENTRIES: usize = 1000;

// ============================================================================
// Shared Types & Helpers
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalInterfaceInfo {
    pub ip: String,
    pub label: String,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolboxLogEntry {
    pub id: String,
    pub timestamp: String,
    pub level: String, // "info" | "success" | "warn" | "error"
    pub peer: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolboxDirFile {
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
    pub modified: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TftpConfig {
    pub bind_ip: String,
    pub port: u16,
    pub root_dir: String,
    pub allow_write: bool,
    pub allow_overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TftpStatus {
    pub running: bool,
    pub bind_ip: String,
    pub port: u16,
    pub root_dir: String,
    pub allow_write: bool,
    pub allow_overwrite: bool,
    pub files_sent: u64,
    pub files_received: u64,
    pub bytes_transferred: u64,
    pub logs: Vec<ToolboxLogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpServerConfig {
    pub bind_ip: String,
    pub port: u16,
    pub root_dir: String,
    pub allow_upload: bool,
    pub username: Option<String>,
    pub password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpServerStatus {
    pub running: bool,
    pub bind_ip: String,
    pub port: u16,
    pub root_dir: String,
    pub allow_upload: bool,
    pub auth_enabled: bool,
    pub requests_served: u64,
    pub bytes_sent: u64,
    pub bytes_received: u64,
    pub logs: Vec<ToolboxLogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FtpServerConfig {
    pub bind_ip: String,
    pub advertise_ip: Option<String>,
    pub port: u16,
    pub root_dir: String,
    pub allow_write: bool,
    pub allow_anonymous: bool,
    pub username: Option<String>,
    pub password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FtpServerStatus {
    pub running: bool,
    pub bind_ip: String,
    pub advertise_ip: String,
    pub port: u16,
    pub root_dir: String,
    pub allow_write: bool,
    pub allow_anonymous: bool,
    pub files_sent: u64,
    pub files_received: u64,
    pub bytes_transferred: u64,
    pub logs: Vec<ToolboxLogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyslogConfig {
    pub bind_ip: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyslogEntry {
    pub id: String,
    pub timestamp: String,
    pub source_ip: String,
    pub facility: String,
    pub severity: u8,
    pub severity_label: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyslogStatus {
    pub running: bool,
    pub bind_ip: String,
    pub port: u16,
    pub total_received: u64,
    pub entries: Vec<SyslogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SshTunnelSpec {
    pub id: Option<String>,
    pub name: String,
    pub mode: String, // "local" | "remote" | "dynamic"
    pub ssh_host: String,
    pub ssh_port: u16,
    pub ssh_user: String,
    pub ssh_password: Option<String>,
    pub ssh_key_path: Option<String>,
    pub jump_host: Option<String>,
    pub bind_host: String,
    pub bind_port: u16,
    pub target_host: Option<String>,
    pub target_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SshTunnelInfo {
    pub id: String,
    pub name: String,
    pub mode: String,
    pub ssh_host: String,
    pub ssh_port: u16,
    pub ssh_user: String,
    pub bind_host: String,
    pub bind_port: u16,
    pub target_host: Option<String>,
    pub target_port: Option<u16>,
    pub status: String, // "running" | "stopped" | "error"
    pub error: Option<String>,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PortProbeResult {
    pub port: u16,
    pub open: bool,
    pub latency_ms: u64,
    pub service: String,
    pub banner: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubnetHostResult {
    pub ip: String,
    pub alive: bool,
    pub latency_ms: u64,
    pub open_ports: Vec<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DnsLookupResult {
    pub host: String,
    pub ipv4: Vec<String>,
    pub ipv6: Vec<String>,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpCheckResult {
    pub url: String,
    pub final_url: String,
    pub ok: bool,
    pub status_code: Option<u16>,
    pub status_text: String,
    pub latency_ms: u64,
    pub server: Option<String>,
    pub content_type: Option<String>,
    pub content_length: Option<u64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolboxSummary {
    pub tftp_running: bool,
    pub http_running: bool,
    pub ftp_running: bool,
    pub syslog_running: bool,
    pub active_tunnels: usize,
    pub total_active: usize,
}

fn now_hms() -> String {
    Local::now().format("%H:%M:%S").to_string()
}

pub fn default_toolbox_dir() -> PathBuf {
    let base = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir());
    let dir = base.join("Documents").join("AITerminal").join("toolbox");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Resolves a client-requested relative path strictly inside `root_dir`, preventing path traversal.
fn safe_join_root(root: &Path, req_path: &str) -> Result<PathBuf, String> {
    if req_path.contains('\0') {
        return Err("Invalid null byte in path".to_string());
    }
    let cleaned = req_path.replace('\\', "/");
    let trimmed = cleaned.trim_start_matches('/');
    let mut rel = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(p) => rel.push(p),
            Component::CurDir => {}
            Component::ParentDir => {
                rel.pop();
            }
            Component::RootDir | Component::Prefix(_) => {}
        }
    }
    let root_canon = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let candidate = root_canon.join(&rel);
    if !candidate.starts_with(&root_canon) {
        return Err("Access denied: path outside root directory".to_string());
    }
    Ok(candidate)
}

pub fn list_directory_files(dir_path: &str) -> Result<Vec<ToolboxDirFile>, String> {
    let p = Path::new(dir_path);
    if !p.is_dir() {
        return Err(format!("Directory does not exist: {}", dir_path));
    }
    let mut items = Vec::new();
    let entries = std::fs::read_dir(p).map_err(|e| format!("Failed to read directory: {}", e))?;
    for entry in entries.flatten() {
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().to_string();
        let modified = meta
            .modified()
            .ok()
            .map(|st| {
                let dt: chrono::DateTime<Local> = st.into();
                dt.format("%Y-%m-%d %H:%M").to_string()
            })
            .unwrap_or_default();
        items.push(ToolboxDirFile {
            name,
            size: if meta.is_dir() { 0 } else { meta.len() },
            is_dir: meta.is_dir(),
            modified,
        });
    }
    items.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(items)
}

/// Discovers local IPv4 addresses across network adapters (prioritizing the primary default-route IP).
pub fn list_local_interfaces() -> Vec<LocalInterfaceInfo> {
    let mut result: Vec<LocalInterfaceInfo> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    // 1. Primary outbound LAN IP via non-sending UDP connect trick
    let primary_ip = std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("8.8.8.8:80")?;
            s.local_addr()
        })
        .ok()
        .map(|a| a.ip().to_string())
        .filter(|ip| ip != "0.0.0.0" && !ip.starts_with("127."));

    if let Some(ref pip) = primary_ip {
        seen.insert(pip.clone());
        result.push(LocalInterfaceInfo {
            ip: pip.clone(),
            label: format!("{} (Primary LAN)", pip),
            is_primary: true,
        });
    }

    // 2. Enumerate additional local IPv4 addresses from OS network tools
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        if let Ok(out) = std::process::Command::new("ipconfig")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if line.contains("IPv4") || line.contains("IP Address") {
                    if let Some((_, rhs)) = line.split_once(':') {
                        let ip = rhs
                            .trim()
                            .trim_end_matches("(Preferred)")
                            .trim_end_matches("(首选)")
                            .trim()
                            .to_string();
                        if ip.parse::<Ipv4Addr>().is_ok() && !ip.starts_with("127.") && seen.insert(ip.clone()) {
                            result.push(LocalInterfaceInfo {
                                ip: ip.clone(),
                                label: ip,
                                is_primary: false,
                            });
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let cmd_out = std::process::Command::new("ip")
            .args(["-4", "-o", "addr", "show"])
            .output()
            .or_else(|_| std::process::Command::new("ifconfig").output());
        if let Ok(out) = cmd_out {
            let text = String::from_utf8_lossy(&out.stdout);
            for tok in text.split_whitespace() {
                let candidate = tok.split('/').next().unwrap_or(tok);
                if let Ok(v4) = candidate.parse::<Ipv4Addr>() {
                    if !v4.is_loopback() && !v4.is_broadcast() && !v4.is_unspecified() && !candidate.ends_with(".255") {
                        let s = v4.to_string();
                        if seen.insert(s.clone()) {
                            result.push(LocalInterfaceInfo {
                                ip: s.clone(),
                                label: s,
                                is_primary: false,
                            });
                        }
                    }
                }
            }
        }
    }

    // 3. Always include All Interfaces (0.0.0.0) and Loopback (127.0.0.1)
    result.push(LocalInterfaceInfo {
        ip: "0.0.0.0".to_string(),
        label: "0.0.0.0 (All Interfaces)".to_string(),
        is_primary: primary_ip.is_none(),
    });
    if seen.insert("127.0.0.1".to_string()) {
        result.push(LocalInterfaceInfo {
            ip: "127.0.0.1".to_string(),
            label: "127.0.0.1 (Localhost)".to_string(),
            is_primary: false,
        });
    }

    result
}

pub fn pick_directory_dialog(title: &str) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let escaped = title.replace('"', "");
        let ps_cmd = format!(
            "Add-Type -AssemblyName System.Windows.Forms\n$d = New-Object System.Windows.Forms.FolderBrowserDialog\n$d.Description = \"{}\"\nif ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ Write-Output $d.SelectedPath }}\n",
            escaped
        );
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &ps_cmd])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Failed to open directory picker: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() && Path::new(&res).is_dir() {
            return Ok(Some(res));
        }
        return Ok(None);
    }
    #[cfg(target_os = "macos")]
    {
        let script = format!("POSIX path of (choose folder with prompt \"{}\")", title.replace('"', ""));
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| format!("Failed to open directory picker: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() && Path::new(&res).is_dir() {
            return Ok(Some(res));
        }
        return Ok(None);
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let output = std::process::Command::new("zenity")
            .args(["--file-selection", "--directory", "--title", title])
            .output()
            .or_else(|_| {
                std::process::Command::new("kdialog")
                    .args(["--getexistingdirectory", ".", "--title", title])
                    .output()
            })
            .map_err(|e| format!("Failed to open directory picker: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() && Path::new(&res).is_dir() {
            return Ok(Some(res));
        }
        Ok(None)
    }
}

// ============================================================================
// Internal Runtime State
// ============================================================================

struct TftpRuntime {
    config: TftpConfig,
    shutdown_tx: Option<oneshot::Sender<()>>,
    running: bool,
    files_sent: u64,
    files_received: u64,
    bytes_transferred: u64,
    logs: VecDeque<ToolboxLogEntry>,
}

struct HttpRuntime {
    config: HttpServerConfig,
    shutdown_tx: Option<oneshot::Sender<()>>,
    running: bool,
    requests_served: u64,
    bytes_sent: u64,
    bytes_received: u64,
    logs: VecDeque<ToolboxLogEntry>,
}

struct FtpRuntime {
    config: FtpServerConfig,
    advertise_ip: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
    running: bool,
    files_sent: u64,
    files_received: u64,
    bytes_transferred: u64,
    logs: VecDeque<ToolboxLogEntry>,
}

struct SyslogRuntime {
    config: SyslogConfig,
    shutdown_tx: Option<oneshot::Sender<()>>,
    running: bool,
    total_received: u64,
    entries: VecDeque<SyslogEntry>,
}

struct TunnelRuntime {
    info: SshTunnelInfo,
    child_pid: u32,
    cleanup_dir: Option<PathBuf>,
    stop_tx: Option<oneshot::Sender<()>>,
}

#[derive(Clone)]
pub struct ToolboxManager {
    tftp: Arc<Mutex<TftpRuntime>>,
    http: Arc<Mutex<HttpRuntime>>,
    ftp: Arc<Mutex<FtpRuntime>>,
    syslog: Arc<Mutex<SyslogRuntime>>,
    tunnels: Arc<Mutex<HashMap<String, TunnelRuntime>>>,
}

impl Default for ToolboxManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ToolboxManager {
    pub fn new() -> Self {
        let def_dir = default_toolbox_dir().to_string_lossy().to_string();
        let primary_ip = list_local_interfaces()
            .into_iter()
            .find(|i| i.is_primary)
            .map(|i| i.ip)
            .unwrap_or_else(|| "127.0.0.1".to_string());

        Self {
            tftp: Arc::new(Mutex::new(TftpRuntime {
                config: TftpConfig {
                    bind_ip: "0.0.0.0".to_string(),
                    port: 69,
                    root_dir: def_dir.clone(),
                    allow_write: true,
                    allow_overwrite: true,
                },
                shutdown_tx: None,
                running: false,
                files_sent: 0,
                files_received: 0,
                bytes_transferred: 0,
                logs: VecDeque::new(),
            })),
            http: Arc::new(Mutex::new(HttpRuntime {
                config: HttpServerConfig {
                    bind_ip: "0.0.0.0".to_string(),
                    port: 8080,
                    root_dir: def_dir.clone(),
                    allow_upload: true,
                    username: None,
                    password: None,
                },
                shutdown_tx: None,
                running: false,
                requests_served: 0,
                bytes_sent: 0,
                bytes_received: 0,
                logs: VecDeque::new(),
            })),
            ftp: Arc::new(Mutex::new(FtpRuntime {
                config: FtpServerConfig {
                    bind_ip: "0.0.0.0".to_string(),
                    advertise_ip: Some(primary_ip.clone()),
                    port: 2121,
                    root_dir: def_dir,
                    allow_write: true,
                    allow_anonymous: true,
                    username: Some("admin".to_string()),
                    password: Some("admin".to_string()),
                },
                advertise_ip: primary_ip,
                shutdown_tx: None,
                running: false,
                files_sent: 0,
                files_received: 0,
                bytes_transferred: 0,
                logs: VecDeque::new(),
            })),
            syslog: Arc::new(Mutex::new(SyslogRuntime {
                config: SyslogConfig {
                    bind_ip: "0.0.0.0".to_string(),
                    port: 514,
                },
                shutdown_tx: None,
                running: false,
                total_received: 0,
                entries: VecDeque::new(),
            })),
            tunnels: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn summary(&self) -> ToolboxSummary {
        let tftp_running = self.tftp.lock().unwrap_or_else(|e| e.into_inner()).running;
        let http_running = self.http.lock().unwrap_or_else(|e| e.into_inner()).running;
        let ftp_running = self.ftp.lock().unwrap_or_else(|e| e.into_inner()).running;
        let syslog_running = self.syslog.lock().unwrap_or_else(|e| e.into_inner()).running;
        let active_tunnels = self
            .tunnels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|t| t.info.status == "running")
            .count();
        let total_active = (tftp_running as usize)
            + (http_running as usize)
            + (ftp_running as usize)
            + (syslog_running as usize)
            + active_tunnels;
        ToolboxSummary {
            tftp_running,
            http_running,
            ftp_running,
            syslog_running,
            active_tunnels,
            total_active,
        }
    }

    pub fn stop_all(&self) {
        let _ = self.stop_tftp();
        let _ = self.stop_http();
        let _ = self.stop_ftp();
        let _ = self.stop_syslog();
        let ids: Vec<String> = self
            .tunnels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect();
        for id in ids {
            let _ = self.stop_tunnel(&id);
        }
    }

    // ========================================================================
    // 1. TFTP Server (RFC 1350 + RFC 2347/2348/2349 blksize/tsize/timeout)
    // ========================================================================

    pub fn tftp_status(&self) -> TftpStatus {
        let g = self.tftp.lock().unwrap_or_else(|e| e.into_inner());
        TftpStatus {
            running: g.running,
            bind_ip: g.config.bind_ip.clone(),
            port: g.config.port,
            root_dir: g.config.root_dir.clone(),
            allow_write: g.config.allow_write,
            allow_overwrite: g.config.allow_overwrite,
            files_sent: g.files_sent,
            files_received: g.files_received,
            bytes_transferred: g.bytes_transferred,
            logs: g.logs.iter().cloned().collect(),
        }
    }

    pub fn stop_tftp(&self) -> TftpStatus {
        {
            let mut g = self.tftp.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = g.shutdown_tx.take() {
                let _ = tx.send(());
            }
            if g.running {
                g.running = false;
                push_log(&mut g.logs, "info", "server", "TFTP server stopped");
            }
        }
        self.tftp_status()
    }

    pub async fn start_tftp(&self, app: AppHandle, cfg: TftpConfig) -> Result<TftpStatus, String> {
        let _ = self.stop_tftp();
        let root = PathBuf::from(&cfg.root_dir);
        std::fs::create_dir_all(&root)
            .map_err(|e| format!("Failed to prepare TFTP root directory: {}", e))?;

        let bind_addr = format!("{}:{}", cfg.bind_ip, cfg.port);
        let socket = UdpSocket::bind(&bind_addr)
            .await
            .map_err(|e| format!("Failed to bind TFTP UDP {}: {}", bind_addr, e))?;

        let (tx, mut rx) = oneshot::channel::<()>();
        {
            let mut g = self.tftp.lock().unwrap_or_else(|e| e.into_inner());
            g.config = cfg.clone();
            g.shutdown_tx = Some(tx);
            g.running = true;
            push_log(
                &mut g.logs,
                "success",
                &bind_addr,
                &format!("TFTP server listening on udp://{} (root: {})", bind_addr, cfg.root_dir),
            );
        }

        let state_arc = Arc::clone(&self.tftp);
        let app_clone = app.clone();
        let cfg_clone = cfg.clone();

        tokio::spawn(async move {
            let mut buf = vec![0u8; 2048];
            loop {
                tokio::select! {
                    _ = &mut rx => {
                        break;
                    }
                    recv_res = socket.recv_from(&mut buf) => {
                        match recv_res {
                            Ok((n, peer)) if n >= 4 => {
                                let packet = buf[..n].to_vec();
                                let st = Arc::clone(&state_arc);
                                let app_t = app_clone.clone();
                                let c = cfg_clone.clone();
                                tokio::spawn(async move {
                                    handle_tftp_request(packet, peer, c, st, app_t).await;
                                });
                            }
                            Ok(_) => {}
                            Err(_) => break,
                        }
                    }
                }
            }
            let mut g = state_arc.lock().unwrap_or_else(|e| e.into_inner());
            g.running = false;
            g.shutdown_tx = None;
        });

        Ok(self.tftp_status())
    }

    // ========================================================================
    // 2. Temporary HTTP File Server
    // ========================================================================

    pub fn http_status(&self) -> HttpServerStatus {
        let g = self.http.lock().unwrap_or_else(|e| e.into_inner());
        HttpServerStatus {
            running: g.running,
            bind_ip: g.config.bind_ip.clone(),
            port: g.config.port,
            root_dir: g.config.root_dir.clone(),
            allow_upload: g.config.allow_upload,
            auth_enabled: g.config.username.as_deref().map(|u| !u.trim().is_empty()).unwrap_or(false),
            requests_served: g.requests_served,
            bytes_sent: g.bytes_sent,
            bytes_received: g.bytes_received,
            logs: g.logs.iter().cloned().collect(),
        }
    }

    pub fn stop_http(&self) -> HttpServerStatus {
        {
            let mut g = self.http.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = g.shutdown_tx.take() {
                let _ = tx.send(());
            }
            if g.running {
                g.running = false;
                push_log(&mut g.logs, "info", "server", "HTTP file server stopped");
            }
        }
        self.http_status()
    }

    pub async fn start_http(&self, app: AppHandle, cfg: HttpServerConfig) -> Result<HttpServerStatus, String> {
        let _ = self.stop_http();
        let root = PathBuf::from(&cfg.root_dir);
        std::fs::create_dir_all(&root)
            .map_err(|e| format!("Failed to prepare HTTP root directory: {}", e))?;

        let bind_addr = format!("{}:{}", cfg.bind_ip, cfg.port);
        let listener = TcpListener::bind(&bind_addr)
            .await
            .map_err(|e| format!("Failed to bind HTTP TCP {}: {}", bind_addr, e))?;

        let (tx, mut rx) = oneshot::channel::<()>();
        {
            let mut g = self.http.lock().unwrap_or_else(|e| e.into_inner());
            g.config = cfg.clone();
            g.shutdown_tx = Some(tx);
            g.running = true;
            push_log(
                &mut g.logs,
                "success",
                &bind_addr,
                &format!("HTTP file server listening on http://{} (root: {})", bind_addr, cfg.root_dir),
            );
        }

        let state_arc = Arc::clone(&self.http);
        let app_clone = app.clone();
        let cfg_clone = cfg.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((stream, peer)) => {
                                let st = Arc::clone(&state_arc);
                                let app_c = app_clone.clone();
                                let c = cfg_clone.clone();
                                tokio::spawn(async move {
                                    handle_http_connection(stream, peer, c, st, app_c).await;
                                });
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
            let mut g = state_arc.lock().unwrap_or_else(|e| e.into_inner());
            g.running = false;
            g.shutdown_tx = None;
        });

        Ok(self.http_status())
    }

    // ========================================================================
    // 3. Lightweight FTP Server (RFC 959 PASV/EPSV)
    // ========================================================================

    pub fn ftp_status(&self) -> FtpServerStatus {
        let g = self.ftp.lock().unwrap_or_else(|e| e.into_inner());
        FtpServerStatus {
            running: g.running,
            bind_ip: g.config.bind_ip.clone(),
            advertise_ip: g.advertise_ip.clone(),
            port: g.config.port,
            root_dir: g.config.root_dir.clone(),
            allow_write: g.config.allow_write,
            allow_anonymous: g.config.allow_anonymous,
            files_sent: g.files_sent,
            files_received: g.files_received,
            bytes_transferred: g.bytes_transferred,
            logs: g.logs.iter().cloned().collect(),
        }
    }

    pub fn stop_ftp(&self) -> FtpServerStatus {
        {
            let mut g = self.ftp.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = g.shutdown_tx.take() {
                let _ = tx.send(());
            }
            if g.running {
                g.running = false;
                push_log(&mut g.logs, "info", "server", "FTP server stopped");
            }
        }
        self.ftp_status()
    }

    pub async fn start_ftp(&self, app: AppHandle, cfg: FtpServerConfig) -> Result<FtpServerStatus, String> {
        let _ = self.stop_ftp();
        let root = PathBuf::from(&cfg.root_dir);
        std::fs::create_dir_all(&root)
            .map_err(|e| format!("Failed to prepare FTP root directory: {}", e))?;

        let bind_addr = format!("{}:{}", cfg.bind_ip, cfg.port);
        let listener = TcpListener::bind(&bind_addr)
            .await
            .map_err(|e| format!("Failed to bind FTP TCP {}: {}", bind_addr, e))?;

        let adv_ip = cfg
            .advertise_ip
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "0.0.0.0")
            .map(str::to_string)
            .or_else(|| {
                if cfg.bind_ip != "0.0.0.0" {
                    Some(cfg.bind_ip.clone())
                } else {
                    list_local_interfaces()
                        .into_iter()
                        .find(|i| i.is_primary && i.ip != "0.0.0.0")
                        .map(|i| i.ip)
                }
            })
            .unwrap_or_else(|| "127.0.0.1".to_string());

        let (tx, mut rx) = oneshot::channel::<()>();
        {
            let mut g = self.ftp.lock().unwrap_or_else(|e| e.into_inner());
            g.config = cfg.clone();
            g.advertise_ip = adv_ip.clone();
            g.shutdown_tx = Some(tx);
            g.running = true;
            push_log(
                &mut g.logs,
                "success",
                &bind_addr,
                &format!("FTP server listening on ftp://{} (PASV IP: {}, root: {})", bind_addr, adv_ip, cfg.root_dir),
            );
        }

        let state_arc = Arc::clone(&self.ftp);
        let app_clone = app.clone();
        let cfg_clone = cfg.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((stream, peer)) => {
                                let st = Arc::clone(&state_arc);
                                let app_c = app_clone.clone();
                                let c = cfg_clone.clone();
                                let aip = adv_ip.clone();
                                tokio::spawn(async move {
                                    handle_ftp_session(stream, peer, c, aip, st, app_c).await;
                                });
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
            let mut g = state_arc.lock().unwrap_or_else(|e| e.into_inner());
            g.running = false;
            g.shutdown_tx = None;
        });

        Ok(self.ftp_status())
    }

    // ========================================================================
    // 4. Lightweight Syslog Receiver (UDP RFC 3164 / RFC 5424)
    // ========================================================================

    pub fn syslog_status(&self) -> SyslogStatus {
        let g = self.syslog.lock().unwrap_or_else(|e| e.into_inner());
        SyslogStatus {
            running: g.running,
            bind_ip: g.config.bind_ip.clone(),
            port: g.config.port,
            total_received: g.total_received,
            entries: g.entries.iter().cloned().collect(),
        }
    }

    pub fn clear_syslog(&self) -> SyslogStatus {
        {
            let mut g = self.syslog.lock().unwrap_or_else(|e| e.into_inner());
            g.entries.clear();
            g.total_received = 0;
        }
        self.syslog_status()
    }

    pub fn stop_syslog(&self) -> SyslogStatus {
        {
            let mut g = self.syslog.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = g.shutdown_tx.take() {
                let _ = tx.send(());
            }
            g.running = false;
        }
        self.syslog_status()
    }

    pub async fn start_syslog(&self, app: AppHandle, cfg: SyslogConfig) -> Result<SyslogStatus, String> {
        let _ = self.stop_syslog();
        let bind_addr = format!("{}:{}", cfg.bind_ip, cfg.port);
        let socket = UdpSocket::bind(&bind_addr)
            .await
            .map_err(|e| format!("Failed to bind Syslog UDP {}: {}", bind_addr, e))?;

        let (tx, mut rx) = oneshot::channel::<()>();
        {
            let mut g = self.syslog.lock().unwrap_or_else(|e| e.into_inner());
            g.config = cfg.clone();
            g.shutdown_tx = Some(tx);
            g.running = true;
        }

        let state_arc = Arc::clone(&self.syslog);
        let app_clone = app.clone();

        tokio::spawn(async move {
            let mut buf = vec![0u8; 8192];
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    recv_res = socket.recv_from(&mut buf) => {
                        match recv_res {
                            Ok((n, peer)) if n > 0 => {
                                let raw = String::from_utf8_lossy(&buf[..n]).trim().to_string();
                                let entry = parse_syslog_packet(&raw, &peer.ip().to_string());
                                {
                                    let mut g = state_arc.lock().unwrap_or_else(|e| e.into_inner());
                                    g.total_received += 1;
                                    g.entries.push_back(entry.clone());
                                    while g.entries.len() > MAX_SYSLOG_ENTRIES {
                                        g.entries.pop_front();
                                    }
                                }
                                let _ = app_clone.emit("toolbox-syslog-entry", entry);
                            }
                            Ok(_) => {}
                            Err(_) => break,
                        }
                    }
                }
            }
            let mut g = state_arc.lock().unwrap_or_else(|e| e.into_inner());
            g.running = false;
            g.shutdown_tx = None;
        });

        Ok(self.syslog_status())
    }

    // ========================================================================
    // 5. Visual SSH Port Forwarding / Tunnel Manager (-L / -R / -D)
    // ========================================================================

    pub fn list_tunnels(&self) -> Vec<SshTunnelInfo> {
        let g = self.tunnels.lock().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<SshTunnelInfo> = g.values().map(|t| t.info.clone()).collect();
        list.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        list
    }

    pub fn start_tunnel(&self, app: AppHandle, spec: SshTunnelSpec) -> Result<SshTunnelInfo, String> {
        let id = spec.id.clone().unwrap_or_else(|| format!("tun-{}", uuid::Uuid::new_v4()));
        let _ = self.stop_tunnel(&id);

        if spec.ssh_host.trim().is_empty() {
            return Err("SSH host is required".to_string());
        }

        let ssh_bin = crate::resolve_ssh_binary();
        let mut cmd = std::process::Command::new(&ssh_bin);

        #[cfg(target_os = "windows")]
        let null_host = "NUL";
        #[cfg(not(target_os = "windows"))]
        let null_host = "/dev/null";

        cmd.args([
            "-N",
            "-T",
            "-p",
            &spec.ssh_port.to_string(),
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            &format!("UserKnownHostsFile={}", null_host),
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "GSSAPIAuthentication=no",
        ]);

        let bind_host = if spec.bind_host.trim().is_empty() {
            "127.0.0.1"
        } else {
            spec.bind_host.trim()
        };

        match spec.mode.as_str() {
            "local" => {
                let th = spec.target_host.as_deref().unwrap_or("127.0.0.1").trim();
                let tp = spec.target_port.ok_or("Target port is required for Local Forward (-L)")?;
                cmd.args(["-L", &format!("{}:{}:{}:{}", bind_host, spec.bind_port, th, tp)]);
            }
            "remote" => {
                let th = spec.target_host.as_deref().unwrap_or("127.0.0.1").trim();
                let tp = spec.target_port.ok_or("Target port is required for Remote Forward (-R)")?;
                cmd.args(["-R", &format!("{}:{}:{}:{}", bind_host, spec.bind_port, th, tp)]);
            }
            "dynamic" => {
                cmd.args(["-D", &format!("{}:{}", bind_host, spec.bind_port)]);
            }
            other => return Err(format!("Unsupported tunnel mode: {}", other)),
        }

        if let Some(j) = spec.jump_host.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.args(["-J", j]);
        }

        let mut cleanup_dir: Option<PathBuf> = None;
        if let Some(k) = spec.ssh_key_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.args(["-i", k, "-o", "PreferredAuthentications=publickey"]);
        } else if let Some(pass) = spec.ssh_password.as_deref().filter(|p| !p.is_empty()) {
            cmd.args(["-o", "PreferredAuthentications=password,keyboard-interactive"]);
            if let Some((script_path, auth_dir)) = crate::remote::create_ssh_askpass_dir(pass, "tun") {
                cmd.env("SSH_ASKPASS", script_path);
                cmd.env("SSH_ASKPASS_REQUIRE", "force");
                cmd.env("DISPLAY", "1");
                cleanup_dir = Some(auth_dir);
            }
        } else {
            cmd.args(["-o", "BatchMode=yes"]);
        }

        let target = if spec.ssh_user.trim().is_empty() {
            spec.ssh_host.trim().to_string()
        } else {
            format!("{}@{}", spec.ssh_user.trim(), spec.ssh_host.trim())
        };
        cmd.arg(&target);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        cmd.stdin(std::process::Stdio::null());
        cmd.stdout(std::process::Stdio::null());
        cmd.stderr(std::process::Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start SSH tunnel process: {}", e))?;
        let pid = child.id();
        let stderr = child.stderr.take();

        let info = SshTunnelInfo {
            id: id.clone(),
            name: if spec.name.trim().is_empty() {
                format!("{} :{}", spec.mode.to_uppercase(), spec.bind_port)
            } else {
                spec.name.trim().to_string()
            },
            mode: spec.mode.clone(),
            ssh_host: spec.ssh_host.trim().to_string(),
            ssh_port: spec.ssh_port,
            ssh_user: spec.ssh_user.trim().to_string(),
            bind_host: bind_host.to_string(),
            bind_port: spec.bind_port,
            target_host: spec.target_host.clone(),
            target_port: spec.target_port,
            status: "running".to_string(),
            error: None,
            started_at: now_hms(),
        };

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        {
            let mut g = self.tunnels.lock().unwrap_or_else(|e| e.into_inner());
            g.insert(
                id.clone(),
                TunnelRuntime {
                    info: info.clone(),
                    child_pid: pid,
                    cleanup_dir: cleanup_dir.clone(),
                    stop_tx: Some(stop_tx),
                },
            );
        }

        let tunnels_arc = Arc::clone(&self.tunnels);
        let id_mon = id.clone();
        let app_mon = app.clone();

        std::thread::spawn(move || {
            let mut err_buf = String::new();
            let err_handle = stderr.map(|mut pipe| {
                std::thread::spawn(move || {
                    use std::io::Read;
                    let mut s = String::new();
                    let _ = pipe.read_to_string(&mut s);
                    s
                })
            });

            loop {
                if stop_rx.try_recv().is_ok() {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                match child.try_wait() {
                    Ok(Some(exit_st)) => {
                        if let Some(h) = err_handle {
                            if let Ok(s) = h.join() {
                                err_buf = s.trim().to_string();
                            }
                        }
                        let mut g = tunnels_arc.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(rt) = g.get_mut(&id_mon) {
                            rt.info.status = if exit_st.success() {
                                "stopped".to_string()
                            } else {
                                "error".to_string()
                            };
                            if !err_buf.is_empty() {
                                rt.info.error = Some(err_buf.clone());
                            } else if !exit_st.success() {
                                rt.info.error = Some(format!("SSH exited with code {:?}", exit_st.code()));
                            }
                            if let Some(p) = rt.cleanup_dir.take() {
                                let _ = std::fs::remove_dir_all(&p);
                            }
                            let _ = app_mon.emit("toolbox-tunnel-update", rt.info.clone());
                        }
                        return;
                    }
                    Ok(None) => std::thread::sleep(Duration::from_millis(200)),
                    Err(_) => break,
                }
            }
            if let Some(p) = cleanup_dir {
                let _ = std::fs::remove_dir_all(&p);
            }
        });

        Ok(info)
    }

    pub fn stop_tunnel(&self, id: &str) -> Result<Vec<SshTunnelInfo>, String> {
        let mut g = self.tunnels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut rt) = g.remove(id) {
            if let Some(tx) = rt.stop_tx.take() {
                let _ = tx.send(());
            }
            kill_pid_force(rt.child_pid);
            if let Some(p) = rt.cleanup_dir.take() {
                let _ = std::fs::remove_dir_all(&p);
            }
        }
        let mut list: Vec<SshTunnelInfo> = g.values().map(|t| t.info.clone()).collect();
        list.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        Ok(list)
    }
}

fn kill_pid_force(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .output();
    }
}

fn push_log(logs: &mut VecDeque<ToolboxLogEntry>, level: &str, peer: &str, msg: &str) -> ToolboxLogEntry {
    let entry = ToolboxLogEntry {
        id: uuid::Uuid::new_v4().to_string(),
        timestamp: now_hms(),
        level: level.to_string(),
        peer: peer.to_string(),
        message: msg.to_string(),
    };
    logs.push_back(entry.clone());
    while logs.len() > MAX_LOG_ENTRIES {
        logs.pop_front();
    }
    entry
}

// ============================================================================
// TFTP Protocol Handler Implementation
// ============================================================================

fn build_tftp_error(code: u16, msg: &str) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(5 + msg.len());
    pkt.extend_from_slice(&5u16.to_be_bytes());
    pkt.extend_from_slice(&code.to_be_bytes());
    pkt.extend_from_slice(msg.as_bytes());
    pkt.push(0);
    pkt
}

fn build_tftp_ack(block: u16) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(4);
    pkt.extend_from_slice(&4u16.to_be_bytes());
    pkt.extend_from_slice(&block.to_be_bytes());
    pkt
}

fn build_tftp_oack(opts: &[(String, String)]) -> Vec<u8> {
    let mut pkt = Vec::new();
    pkt.extend_from_slice(&6u16.to_be_bytes());
    for (k, v) in opts {
        pkt.extend_from_slice(k.as_bytes());
        pkt.push(0);
        pkt.extend_from_slice(v.as_bytes());
        pkt.push(0);
    }
    pkt
}

fn parse_tftp_strings(data: &[u8]) -> Vec<String> {
    data.split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).to_string())
        .collect()
}

async fn handle_tftp_request(
    packet: Vec<u8>,
    peer: SocketAddr,
    cfg: TftpConfig,
    state: Arc<Mutex<TftpRuntime>>,
    app: AppHandle,
) {
    let opcode = u16::from_be_bytes([packet[0], packet[1]]);
    let parts = parse_tftp_strings(&packet[2..]);
    if parts.len() < 2 {
        return;
    }
    let filename = parts[0].clone();
    let _mode = parts[1].to_lowercase();

    // Parse RFC 2347 options (blksize, tsize, timeout)
    let mut req_blksize: Option<usize> = None;
    let mut req_tsize: Option<u64> = None;
    let mut req_timeout: Option<u64> = None;
    let mut idx = 2;
    while idx + 1 < parts.len() {
        let k = parts[idx].to_lowercase();
        let v = &parts[idx + 1];
        match k.as_str() {
            "blksize" => {
                if let Ok(bs) = v.parse::<usize>() {
                    req_blksize = Some(bs.clamp(8, 65464));
                }
            }
            "tsize" => {
                if let Ok(ts) = v.parse::<u64>() {
                    req_tsize = Some(ts);
                }
            }
            "timeout" => {
                if let Ok(to) = v.parse::<u64>() {
                    req_timeout = Some(to.clamp(1, 30));
                }
            }
            _ => {}
        }
        idx += 2;
    }

    let transfer_bind = format!("{}:0", cfg.bind_ip);
    let sock = match UdpSocket::bind(&transfer_bind).await {
        Ok(s) => s,
        Err(_) => return,
    };
    if sock.connect(peer).await.is_err() {
        return;
    }

    let peer_str = peer.to_string();
    let emit_log = |level: &str, msg: &str| {
        let entry = {
            let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
            push_log(&mut g.logs, level, &peer_str, msg)
        };
        let _ = app.emit("toolbox-tftp-log", entry);
    };

    let target_path = match safe_join_root(Path::new(&cfg.root_dir), &filename) {
        Ok(p) => p,
        Err(e) => {
            let _ = sock.send(&build_tftp_error(2, &e)).await;
            emit_log("error", &format!("Rejected '{}': {}", filename, e));
            return;
        }
    };

    let blksize = req_blksize.unwrap_or(512);
    let timeout_secs = req_timeout.unwrap_or(3);

    if opcode == 1 {
        // RRQ: Client downloading from our TFTP server
        let mut file = match tokio::fs::File::open(&target_path).await {
            Ok(f) => f,
            Err(_) => {
                let _ = sock.send(&build_tftp_error(1, "File not found")).await;
                emit_log("warn", &format!("RRQ '{}' not found", filename));
                return;
            }
        };
        let file_size = file.metadata().await.map(|m| m.len()).unwrap_or(0);
        emit_log("info", &format!("RRQ '{}' ({} bytes, blksize={})", filename, file_size, blksize));

        // Send OACK if client negotiated options
        let mut oack_opts: Vec<(String, String)> = Vec::new();
        if let Some(bs) = req_blksize {
            oack_opts.push(("blksize".to_string(), bs.to_string()));
        }
        if req_tsize.is_some() {
            oack_opts.push(("tsize".to_string(), file_size.to_string()));
        }
        if let Some(to) = req_timeout {
            oack_opts.push(("timeout".to_string(), to.to_string()));
        }

        let mut ack_buf = [0u8; 512];
        if !oack_opts.is_empty() {
            let oack = build_tftp_oack(&oack_opts);
            let mut ok = false;
            for _ in 0..5 {
                let _ = sock.send(&oack).await;
                if let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(timeout_secs), sock.recv(&mut ack_buf)).await {
                    if n >= 4 && u16::from_be_bytes([ack_buf[0], ack_buf[1]]) == 4 && u16::from_be_bytes([ack_buf[2], ack_buf[3]]) == 0 {
                        ok = true;
                        break;
                    }
                }
            }
            if !ok {
                emit_log("error", &format!("RRQ '{}' OACK timeout", filename));
                return;
            }
        }

        let mut block: u16 = 1;
        let mut read_buf = vec![0u8; blksize];
        let mut total_sent: u64 = 0;

        loop {
            let n = match file.read(&mut read_buf).await {
                Ok(n) => n,
                Err(e) => {
                    let _ = sock.send(&build_tftp_error(0, &e.to_string())).await;
                    emit_log("error", &format!("RRQ '{}' read error: {}", filename, e));
                    return;
                }
            };
            let mut data_pkt = Vec::with_capacity(4 + n);
            data_pkt.extend_from_slice(&3u16.to_be_bytes());
            data_pkt.extend_from_slice(&block.to_be_bytes());
            data_pkt.extend_from_slice(&read_buf[..n]);

            let mut acked = false;
            for _ in 0..5 {
                let _ = sock.send(&data_pkt).await;
                if let Ok(Ok(an)) = tokio::time::timeout(Duration::from_secs(timeout_secs), sock.recv(&mut ack_buf)).await {
                    if an >= 4 {
                        let op = u16::from_be_bytes([ack_buf[0], ack_buf[1]]);
                        let blk = u16::from_be_bytes([ack_buf[2], ack_buf[3]]);
                        if op == 4 && blk == block {
                            acked = true;
                            break;
                        } else if op == 5 {
                            emit_log("error", &format!("RRQ '{}' aborted by client", filename));
                            return;
                        }
                    }
                }
            }
            if !acked {
                emit_log("error", &format!("RRQ '{}' timed out at block {}", filename, block));
                return;
            }
            total_sent += n as u64;
            if n < blksize {
                break;
            }
            block = block.wrapping_add(1);
        }

        {
            let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
            g.files_sent += 1;
            g.bytes_transferred += total_sent;
        }
        emit_log("success", &format!("Sent '{}' ({} bytes)", filename, total_sent));
    } else if opcode == 2 {
        // WRQ: Client uploading (e.g. switch pushing config backup to PC!)
        if !cfg.allow_write {
            let _ = sock.send(&build_tftp_error(2, "Write access disabled")).await;
            emit_log("warn", &format!("WRQ '{}' denied (read-only mode)", filename));
            return;
        }
        if !cfg.allow_overwrite && target_path.exists() {
            let _ = sock.send(&build_tftp_error(6, "File already exists")).await;
            emit_log("warn", &format!("WRQ '{}' denied (file exists)", filename));
            return;
        }
        if let Some(parent) = target_path.parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        let mut file = match tokio::fs::File::create(&target_path).await {
            Ok(f) => f,
            Err(e) => {
                let _ = sock.send(&build_tftp_error(2, &e.to_string())).await;
                emit_log("error", &format!("WRQ '{}' create error: {}", filename, e));
                return;
            }
        };

        emit_log("info", &format!("WRQ '{}' receiving (blksize={})...", filename, blksize));

        let mut oack_opts: Vec<(String, String)> = Vec::new();
        if let Some(bs) = req_blksize {
            oack_opts.push(("blksize".to_string(), bs.to_string()));
        }
        if let Some(ts) = req_tsize {
            oack_opts.push(("tsize".to_string(), ts.to_string()));
        }
        if let Some(to) = req_timeout {
            oack_opts.push(("timeout".to_string(), to.to_string()));
        }

        let initial_reply = if !oack_opts.is_empty() {
            build_tftp_oack(&oack_opts)
        } else {
            build_tftp_ack(0)
        };
        let _ = sock.send(&initial_reply).await;

        let mut expected_block: u16 = 1;
        let mut recv_buf = vec![0u8; blksize + 16];
        let mut total_received: u64 = 0;

        loop {
            let mut got_packet = false;
            for _ in 0..5 {
                if let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(timeout_secs), sock.recv(&mut recv_buf)).await {
                    if n >= 4 {
                        let op = u16::from_be_bytes([recv_buf[0], recv_buf[1]]);
                        let blk = u16::from_be_bytes([recv_buf[2], recv_buf[3]]);
                        if op == 3 && blk == expected_block {
                            let payload = &recv_buf[4..n];
                            if let Err(e) = file.write_all(payload).await {
                                let _ = sock.send(&build_tftp_error(3, &e.to_string())).await;
                                emit_log("error", &format!("WRQ '{}' write error: {}", filename, e));
                                return;
                            }
                            let _ = sock.send(&build_tftp_ack(blk)).await;
                            total_received += payload.len() as u64;
                            got_packet = true;
                            if payload.len() < blksize {
                                let _ = file.flush().await;
                                {
                                    let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
                                    g.files_received += 1;
                                    g.bytes_transferred += total_received;
                                }
                                emit_log("success", &format!("Received '{}' ({} bytes)", filename, total_received));
                                return;
                            }
                            expected_block = expected_block.wrapping_add(1);
                            break;
                        } else if op == 3 && blk == expected_block.wrapping_sub(1) {
                            // Duplicate block; re-ACK
                            let _ = sock.send(&build_tftp_ack(blk)).await;
                        } else if op == 5 {
                            emit_log("error", &format!("WRQ '{}' aborted by client", filename));
                            return;
                        }
                    }
                }
            }
            if !got_packet {
                emit_log("error", &format!("WRQ '{}' timed out at block {}", filename, expected_block));
                return;
            }
        }
    }
}

// ============================================================================
// Temporary HTTP File Server Implementation
// ============================================================================

fn check_basic_auth(headers: &HashMap<String, String>, cfg: &HttpServerConfig) -> bool {
    let expected_user = match cfg.username.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => u,
        None => return true,
    };
    let expected_pass = cfg.password.as_deref().unwrap_or("");
    let auth = match headers.get("authorization") {
        Some(a) => a,
        None => return false,
    };
    let encoded = match auth.strip_prefix("Basic ").or_else(|| auth.strip_prefix("basic ")) {
        Some(b) => b.trim(),
        None => return false,
    };
    let decoded = match base64::engine::general_purpose::STANDARD.decode(encoded) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).to_string(),
        Err(_) => return false,
    };
    decoded == format!("{}:{}", expected_user, expected_pass)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn guess_mime(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase().as_str() {
        "txt" | "log" | "cfg" | "conf" | "ini" | "md" => "text/plain; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "application/javascript; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "gz" | "tgz" => "application/gzip",
        _ => "application/octet-stream",
    }
}

async fn write_http_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8], extra_headers: &str) {
    let header = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n{}\r\n",
        status,
        content_type,
        body.len(),
        extra_headers
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

async fn handle_http_connection(
    stream: TcpStream,
    peer: SocketAddr,
    cfg: HttpServerConfig,
    state: Arc<Mutex<HttpRuntime>>,
    app: AppHandle,
) {
    let peer_str = peer.ip().to_string();
    let emit_log = |level: &str, msg: &str| {
        let entry = {
            let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
            push_log(&mut g.logs, level, &peer_str, msg)
        };
        let _ = app.emit("toolbox-http-log", entry);
    };

    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    match tokio::time::timeout(Duration::from_secs(15), reader.read_line(&mut req_line)).await {
        Ok(Ok(n)) if n > 0 => {}
        _ => return,
    }

    let parts: Vec<&str> = req_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let method = parts[0].to_uppercase();
    let raw_target = parts[1];
    let path_only = raw_target.split('?').next().unwrap_or("/");
    let decoded_path = percent_decode(path_only);

    let mut headers: HashMap<String, String> = HashMap::new();
    loop {
        let mut hline = String::new();
        match tokio::time::timeout(Duration::from_secs(10), reader.read_line(&mut hline)).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => break,
            Ok(Ok(_)) => {
                let t = hline.trim();
                if t.is_empty() {
                    break;
                }
                if let Some((k, v)) = t.split_once(':') {
                    headers.insert(k.trim().to_lowercase(), v.trim().to_string());
                }
            }
        }
    }

    {
        let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
        g.requests_served += 1;
    }

    if !check_basic_auth(&headers, &cfg) {
        let mut s = reader.into_inner();
        write_http_response(
            &mut s,
            "401 Unauthorized",
            "text/plain; charset=utf-8",
            b"Authentication required",
            "WWW-Authenticate: Basic realm=\"AITerminal HTTP Server\"\r\n",
        )
        .await;
        emit_log("warn", &format!("{} {} -> 401 Unauthorized", method, decoded_path));
        return;
    }

    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    if method == "PUT" {
        if !cfg.allow_upload {
            let mut s = reader.into_inner();
            write_http_response(&mut s, "403 Forbidden", "text/plain", b"Upload disabled", "").await;
            emit_log("warn", &format!("PUT {} -> 403 (upload disabled)", decoded_path));
            return;
        }
        let target_path = match safe_join_root(Path::new(&cfg.root_dir), &decoded_path) {
            Ok(p) if !p.is_dir() => p,
            _ => {
                let mut s = reader.into_inner();
                write_http_response(&mut s, "400 Bad Request", "text/plain", b"Invalid target filename", "").await;
                return;
            }
        };
        if let Some(parent) = target_path.parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        let mut file = match tokio::fs::File::create(&target_path).await {
            Ok(f) => f,
            Err(e) => {
                let mut s = reader.into_inner();
                write_http_response(&mut s, "500 Internal Server Error", "text/plain", e.to_string().as_bytes(), "").await;
                return;
            }
        };
        let mut remaining = content_length;
        let mut buf = vec![0u8; 65536];
        let mut received: u64 = 0;
        while remaining > 0 {
            let to_read = remaining.min(buf.len());
            match reader.read(&mut buf[..to_read]).await {
                Ok(0) => break,
                Ok(n) => {
                    if file.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                    remaining -= n;
                    received += n as u64;
                }
                Err(_) => break,
            }
        }
        let _ = file.flush().await;
        {
            let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
            g.bytes_received += received;
        }
        let mut s = reader.into_inner();
        write_http_response(&mut s, "201 Created", "text/plain", b"Uploaded successfully\n", "").await;
        emit_log("success", &format!("PUT {} ({} bytes)", decoded_path, received));
        return;
    }

    if method == "POST" {
        if !cfg.allow_upload {
            let mut s = reader.into_inner();
            write_http_response(&mut s, "403 Forbidden", "text/plain", b"Upload disabled", "").await;
            return;
        }
        // Cap single form POST upload at 100 MB in memory for browser upload convenience (use PUT for multi-GB streaming)
        if content_length > 100 * 1024 * 1024 {
            let mut s = reader.into_inner();
            write_http_response(&mut s, "413 Payload Too Large", "text/plain", b"Use PUT for files > 100MB", "").await;
            return;
        }
        let mut body = vec![0u8; content_length];
        if reader.read_exact(&mut body).await.is_err() {
            return;
        }
        let ct = headers.get("content-type").cloned().unwrap_or_default();
        if let Some(boundary) = ct.split("boundary=").nth(1) {
            let b_str = format!("--{}", boundary.trim().trim_matches('"'));
            let b_bytes = b_str.as_bytes();
            if let Some(start_pos) = find_subsequence(&body, b_bytes) {
                let after_first = &body[start_pos + b_bytes.len()..];
                if let Some(hdr_end) = find_subsequence(after_first, b"\r\n\r\n") {
                    let part_hdr = String::from_utf8_lossy(&after_first[..hdr_end]);
                    let fname = part_hdr
                        .split("filename=\"")
                        .nth(1)
                        .and_then(|s| s.split('"').next())
                        .unwrap_or("uploaded_file.bin");
                    let content_start = &after_first[hdr_end + 4..];
                    let end_marker = format!("\r\n{}", b_str);
                    let file_bytes = if let Some(end_pos) = find_subsequence(content_start, end_marker.as_bytes()) {
                        &content_start[..end_pos]
                    } else {
                        content_start
                    };
                    if let Ok(dest) = safe_join_root(Path::new(&cfg.root_dir), fname) {
                        if tokio::fs::write(&dest, file_bytes).await.is_ok() {
                            {
                                let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
                                g.bytes_received += file_bytes.len() as u64;
                            }
                            emit_log("success", &format!("POST upload '{}' ({} bytes)", fname, file_bytes.len()));
                            let mut s = reader.into_inner();
                            write_http_response(&mut s, "303 See Other", "text/plain", b"Uploaded", "Location: /\r\n").await;
                            return;
                        }
                    }
                }
            }
        }
        let mut s = reader.into_inner();
        write_http_response(&mut s, "400 Bad Request", "text/plain", b"Invalid upload payload", "").await;
        return;
    }

    let mut stream = reader.into_inner();
    if method != "GET" && method != "HEAD" {
        write_http_response(&mut stream, "405 Method Not Allowed", "text/plain", b"Method not allowed", "").await;
        return;
    }

    let target_path = match safe_join_root(Path::new(&cfg.root_dir), &decoded_path) {
        Ok(p) => p,
        Err(_) => {
            write_http_response(&mut stream, "403 Forbidden", "text/plain", b"Forbidden", "").await;
            return;
        }
    };

    if target_path.is_dir() {
        let mut rows = String::new();
        if decoded_path != "/" && !decoded_path.is_empty() {
            rows.push_str("<tr><td><a href=\"../\">../</a></td><td>-</td><td>DIR</td></tr>");
        }
        if let Ok(items) = list_directory_files(&target_path.to_string_lossy()) {
            for item in items {
                let slash = if item.is_dir { "/" } else { "" };
                let base_prefix = if decoded_path.ends_with('/') {
                    decoded_path.clone()
                } else {
                    format!("{}/", decoded_path)
                };
                let href = format!("{}{}{}", base_prefix, item.name, slash);
                let size_str = if item.is_dir {
                    "-".to_string()
                } else {
                    format_human_size(item.size)
                };
                rows.push_str(&format!(
                    "<tr><td><a href=\"{}\">{}{}</a></td><td>{}</td><td>{}</td></tr>",
                    href, item.name, slash, size_str, item.modified
                ));
            }
        }
        let upload_html = if cfg.allow_upload {
            "<form method=\"POST\" action=\"/upload\" enctype=\"multipart/form-data\" style=\"margin-bottom:16px;padding:12px;border:1px solid #1e293b;border-radius:10px;background:#0f172a\"><input type=\"file\" name=\"file\" required style=\"color:#cbd5e1\" /> <button type=\"submit\" style=\"background:#4f46e5;color:#fff;border:none;padding:6px 14px;border-radius:6px;cursor:pointer\">Upload</button></form>"
        } else {
            ""
        };
        let html = format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>AITerminal HTTP Server</title><style>body{{font-family:ui-monospace,Consolas,monospace;background:#090d16;color:#e2e8f0;padding:24px;max-width:960px;margin:0 auto}}a{{color:#38bdf8;text-decoration:none}}a:hover{{text-decoration:underline}}table{{width:100%;border-collapse:collapse;background:#0f172a;border-radius:10px;overflow:hidden}}th,td{{text-align:left;padding:8px 12px;border-bottom:1px solid #1e293b;font-size:13px}}th{{color:#94a3b8;background:#111827}}</style></head><body><h3 style=\"color:#38bdf8\">AITerminal HTTP Share — {}</h3>{}<table><thead><tr><th>Name</th><th>Size</th><th>Modified</th></tr></thead><tbody>{}</tbody></table></body></html>",
            decoded_path, upload_html, rows
        );
        if method == "HEAD" {
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                html.len()
            );
            let _ = stream.write_all(hdr.as_bytes()).await;
        } else {
            write_http_response(&mut stream, "200 OK", "text/html; charset=utf-8", html.as_bytes(), "").await;
        }
        emit_log("info", &format!("{} {} -> 200 (index)", method, decoded_path));
        return;
    }

    if !target_path.is_file() {
        write_http_response(&mut stream, "404 Not Found", "text/plain", b"404 Not Found", "").await;
        emit_log("warn", &format!("{} {} -> 404", method, decoded_path));
        return;
    }

    let mut file = match tokio::fs::File::open(&target_path).await {
        Ok(f) => f,
        Err(_) => {
            write_http_response(&mut stream, "404 Not Found", "text/plain", b"File not found", "").await;
            return;
        }
    };
    let size = file.metadata().await.map(|m| m.len()).unwrap_or(0);
    let mime = guess_mime(&target_path);
    let hdr = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        mime, size
    );
    if stream.write_all(hdr.as_bytes()).await.is_err() {
        return;
    }
    if method == "GET" {
        let mut buf = vec![0u8; 65536];
        let mut sent: u64 = 0;
        while let Ok(n) = file.read(&mut buf).await {
            if n == 0 {
                break;
            }
            if stream.write_all(&buf[..n]).await.is_err() {
                break;
            }
            sent += n as u64;
        }
        let _ = stream.flush().await;
        {
            let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
            g.bytes_sent += sent;
        }
        emit_log("success", &format!("GET {} -> 200 ({} bytes)", decoded_path, sent));
    }
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn format_human_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{} B", bytes)
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

// ============================================================================
// Lightweight FTP Server Implementation (RFC 959 PASV / EPSV)
// ============================================================================

async fn handle_ftp_session(
    stream: TcpStream,
    peer: SocketAddr,
    cfg: FtpServerConfig,
    advertise_ip: String,
    state: Arc<Mutex<FtpRuntime>>,
    app: AppHandle,
) {
    let peer_str = peer.ip().to_string();
    let emit_log = |level: &str, msg: &str| {
        let entry = {
            let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
            push_log(&mut g.logs, level, &peer_str, msg)
        };
        let _ = app.emit("toolbox-ftp-log", entry);
    };

    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    let _ = write_half.write_all(b"220 AITerminal Built-in FTP Server Ready\r\n").await;
    emit_log("info", "FTP client connected");

    let mut authed = false;
    let mut pending_user = String::new();
    let mut cwd_rel = String::from("/");
    let mut pasv_listener: Option<TcpListener> = None;

    let mut line = String::new();
    loop {
        line.clear();
        match tokio::time::timeout(Duration::from_secs(300), reader.read_line(&mut line)).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => break,
            Ok(Ok(_)) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (verb, arg) = match trimmed.split_once(' ') {
            Some((v, a)) => (v.to_uppercase(), a.trim().to_string()),
            None => (trimmed.to_uppercase(), String::new()),
        };

        match verb.as_str() {
            "USER" => {
                pending_user = arg;
                let _ = write_half.write_all(b"331 Password required\r\n").await;
            }
            "PASS" => {
                let is_anon = pending_user.eq_ignore_ascii_case("anonymous") || pending_user.eq_ignore_ascii_case("ftp");
                let expected_u = cfg.username.as_deref().unwrap_or("").trim();
                let expected_p = cfg.password.as_deref().unwrap_or("");
                if (cfg.allow_anonymous && is_anon) || (!expected_u.is_empty() && pending_user == expected_u && arg == expected_p) || (cfg.allow_anonymous && expected_u.is_empty()) {
                    authed = true;
                    let _ = write_half.write_all(b"230 Login successful\r\n").await;
                    emit_log("success", &format!("Logged in as '{}'", pending_user));
                } else {
                    let _ = write_half.write_all(b"530 Login incorrect\r\n").await;
                    emit_log("warn", &format!("Failed login for '{}'", pending_user));
                }
            }
            "SYST" => {
                let _ = write_half.write_all(b"215 UNIX Type: L8\r\n").await;
            }
            "FEAT" => {
                let _ = write_half.write_all(b"211-Features:\r\n PASV\r\n EPSV\r\n SIZE\r\n UTF8\r\n211 End\r\n").await;
            }
            "OPTS" => {
                let _ = write_half.write_all(b"200 OK\r\n").await;
            }
            "NOOP" => {
                let _ = write_half.write_all(b"200 NOOP ok\r\n").await;
            }
            "TYPE" => {
                let _ = write_half.write_all(b"200 Switching transfer mode\r\n").await;
            }
            "QUIT" => {
                let _ = write_half.write_all(b"221 Goodbye\r\n").await;
                break;
            }
            _ if !authed => {
                let _ = write_half.write_all(b"530 Please login with USER and PASS\r\n").await;
            }
            "PWD" | "XPWD" => {
                let _ = write_half.write_all(format!("257 \"{}\" is current directory\r\n", cwd_rel).as_bytes()).await;
            }
            "CWD" => {
                let next_rel = if arg.starts_with('/') {
                    arg.clone()
                } else if cwd_rel == "/" {
                    format!("/{}", arg)
                } else {
                    format!("{}/{}", cwd_rel.trim_end_matches('/'), arg)
                };
                match safe_join_root(Path::new(&cfg.root_dir), &next_rel) {
                    Ok(p) if p.is_dir() => {
                        let root_canon = std::fs::canonicalize(&cfg.root_dir).unwrap_or_else(|_| PathBuf::from(&cfg.root_dir));
                        let rel = p.strip_prefix(&root_canon).unwrap_or(Path::new(""));
                        let s = rel.to_string_lossy().replace('\\', "/");
                        cwd_rel = if s.is_empty() { "/".to_string() } else { format!("/{}", s) };
                        let _ = write_half.write_all(b"250 Directory changed\r\n").await;
                    }
                    _ => {
                        let _ = write_half.write_all(b"550 Failed to change directory\r\n").await;
                    }
                }
            }
            "CDUP" => {
                if let Some(idx) = cwd_rel.trim_end_matches('/').rfind('/') {
                    cwd_rel = if idx == 0 { "/".to_string() } else { cwd_rel[..idx].to_string() };
                } else {
                    cwd_rel = "/".to_string();
                }
                let _ = write_half.write_all(b"250 Directory changed\r\n").await;
            }
            "PASV" => {
                match TcpListener::bind(format!("{}:0", cfg.bind_ip)).await {
                    Ok(dl) => {
                        let port = dl.local_addr().map(|a| a.port()).unwrap_or(0);
                        let octets: Vec<&str> = advertise_ip.split('.').collect();
                        let ip_csv = if octets.len() == 4 {
                            format!("{},{},{},{}", octets[0], octets[1], octets[2], octets[3])
                        } else {
                            "127,0,0,1".to_string()
                        };
                        let p1 = port / 256;
                        let p2 = port % 256;
                        pasv_listener = Some(dl);
                        let _ = write_half
                            .write_all(format!("227 Entering Passive Mode ({},{},{}).\r\n", ip_csv, p1, p2).as_bytes())
                            .await;
                    }
                    Err(_) => {
                        let _ = write_half.write_all(b"425 Cannot open passive socket\r\n").await;
                    }
                }
            }
            "EPSV" => {
                match TcpListener::bind(format!("{}:0", cfg.bind_ip)).await {
                    Ok(dl) => {
                        let port = dl.local_addr().map(|a| a.port()).unwrap_or(0);
                        pasv_listener = Some(dl);
                        let _ = write_half
                            .write_all(format!("229 Entering Extended Passive Mode (|||{}|)\r\n", port).as_bytes())
                            .await;
                    }
                    Err(_) => {
                        let _ = write_half.write_all(b"425 Cannot open passive socket\r\n").await;
                    }
                }
            }
            "SIZE" => {
                let target_rel = resolve_ftp_rel(&cwd_rel, &arg);
                match safe_join_root(Path::new(&cfg.root_dir), &target_rel) {
                    Ok(p) if p.is_file() => {
                        let sz = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                        let _ = write_half.write_all(format!("213 {}\r\n", sz).as_bytes()).await;
                    }
                    _ => {
                        let _ = write_half.write_all(b"550 File not found\r\n").await;
                    }
                }
            }
            "LIST" | "NLST" => {
                let dl = match pasv_listener.take() {
                    Some(l) => l,
                    None => {
                        let _ = write_half.write_all(b"425 Use PASV or EPSV first\r\n").await;
                        continue;
                    }
                };
                let target_rel = if arg.is_empty() || arg.starts_with('-') {
                    cwd_rel.clone()
                } else {
                    resolve_ftp_rel(&cwd_rel, &arg)
                };
                let dir_path = match safe_join_root(Path::new(&cfg.root_dir), &target_rel) {
                    Ok(p) => p,
                    Err(_) => {
                        let _ = write_half.write_all(b"550 Invalid directory\r\n").await;
                        continue;
                    }
                };
                let _ = write_half.write_all(b"150 Opening data connection for directory list\r\n").await;
                if let Ok(Ok((mut data_stream, _))) = tokio::time::timeout(Duration::from_secs(15), dl.accept()).await {
                    if let Ok(items) = list_directory_files(&dir_path.to_string_lossy()) {
                        let mut listing = String::new();
                        for it in items {
                            if verb == "NLST" {
                                listing.push_str(&format!("{}\r\n", it.name));
                            } else {
                                let perms = if it.is_dir { "drwxr-xr-x" } else { "-rw-r--r--" };
                                listing.push_str(&format!(
                                    "{} 1 ftp ftp {:>12} Jan 01 00:00 {}\r\n",
                                    perms, it.size, it.name
                                ));
                            }
                        }
                        let _ = data_stream.write_all(listing.as_bytes()).await;
                        let _ = data_stream.shutdown().await;
                    }
                    let _ = write_half.write_all(b"226 Directory send OK\r\n").await;
                } else {
                    let _ = write_half.write_all(b"425 Data connection timed out\r\n").await;
                }
            }
            "RETR" => {
                let dl = match pasv_listener.take() {
                    Some(l) => l,
                    None => {
                        let _ = write_half.write_all(b"425 Use PASV or EPSV first\r\n").await;
                        continue;
                    }
                };
                let target_rel = resolve_ftp_rel(&cwd_rel, &arg);
                let file_path = match safe_join_root(Path::new(&cfg.root_dir), &target_rel) {
                    Ok(p) if p.is_file() => p,
                    _ => {
                        let _ = write_half.write_all(b"550 File not found\r\n").await;
                        continue;
                    }
                };
                let mut file = match tokio::fs::File::open(&file_path).await {
                    Ok(f) => f,
                    Err(_) => {
                        let _ = write_half.write_all(b"550 Cannot open file\r\n").await;
                        continue;
                    }
                };
                let _ = write_half.write_all(b"150 Opening BINARY mode data connection\r\n").await;
                if let Ok(Ok((mut data_stream, _))) = tokio::time::timeout(Duration::from_secs(15), dl.accept()).await {
                    let mut buf = vec![0u8; 65536];
                    let mut sent: u64 = 0;
                    while let Ok(n) = file.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        if data_stream.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                        sent += n as u64;
                    }
                    let _ = data_stream.shutdown().await;
                    {
                        let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
                        g.files_sent += 1;
                        g.bytes_transferred += sent;
                    }
                    emit_log("success", &format!("RETR '{}' ({} bytes)", arg, sent));
                    let _ = write_half.write_all(b"226 Transfer complete\r\n").await;
                } else {
                    let _ = write_half.write_all(b"425 Data connection timed out\r\n").await;
                }
            }
            "STOR" => {
                if !cfg.allow_write {
                    let _ = write_half.write_all(b"550 Write access disabled\r\n").await;
                    emit_log("warn", &format!("STOR '{}' denied (read-only)", arg));
                    continue;
                }
                let dl = match pasv_listener.take() {
                    Some(l) => l,
                    None => {
                        let _ = write_half.write_all(b"425 Use PASV or EPSV first\r\n").await;
                        continue;
                    }
                };
                let target_rel = resolve_ftp_rel(&cwd_rel, &arg);
                let file_path = match safe_join_root(Path::new(&cfg.root_dir), &target_rel) {
                    Ok(p) => p,
                    Err(_) => {
                        let _ = write_half.write_all(b"550 Invalid path\r\n").await;
                        continue;
                    }
                };
                if let Some(parent) = file_path.parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                let mut file = match tokio::fs::File::create(&file_path).await {
                    Ok(f) => f,
                    Err(_) => {
                        let _ = write_half.write_all(b"550 Cannot create file\r\n").await;
                        continue;
                    }
                };
                let _ = write_half.write_all(b"150 Ready to receive file\r\n").await;
                if let Ok(Ok((mut data_stream, _))) = tokio::time::timeout(Duration::from_secs(15), dl.accept()).await {
                    let mut buf = vec![0u8; 65536];
                    let mut received: u64 = 0;
                    while let Ok(n) = data_stream.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        if file.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                        received += n as u64;
                    }
                    let _ = file.flush().await;
                    {
                        let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
                        g.files_received += 1;
                        g.bytes_transferred += received;
                    }
                    emit_log("success", &format!("STOR '{}' ({} bytes)", arg, received));
                    let _ = write_half.write_all(b"226 Transfer complete\r\n").await;
                } else {
                    let _ = write_half.write_all(b"425 Data connection timed out\r\n").await;
                }
            }
            "MKD" | "XMKD" => {
                if !cfg.allow_write {
                    let _ = write_half.write_all(b"550 Write access disabled\r\n").await;
                    continue;
                }
                let target_rel = resolve_ftp_rel(&cwd_rel, &arg);
                match safe_join_root(Path::new(&cfg.root_dir), &target_rel) {
                    Ok(p) if tokio::fs::create_dir_all(&p).await.is_ok() => {
                        let _ = write_half.write_all(format!("257 \"{}\" created\r\n", target_rel).as_bytes()).await;
                    }
                    _ => {
                        let _ = write_half.write_all(b"550 Create directory failed\r\n").await;
                    }
                }
            }
            "DELE" => {
                if !cfg.allow_write {
                    let _ = write_half.write_all(b"550 Write access disabled\r\n").await;
                    continue;
                }
                let target_rel = resolve_ftp_rel(&cwd_rel, &arg);
                match safe_join_root(Path::new(&cfg.root_dir), &target_rel) {
                    Ok(p) if p.is_file() && tokio::fs::remove_file(&p).await.is_ok() => {
                        emit_log("warn", &format!("DELE '{}'", arg));
                        let _ = write_half.write_all(b"250 File deleted\r\n").await;
                    }
                    _ => {
                        let _ = write_half.write_all(b"550 Delete failed\r\n").await;
                    }
                }
            }
            _ => {
                let _ = write_half.write_all(b"502 Command not implemented\r\n").await;
            }
        }
    }
    emit_log("info", "FTP client disconnected");
}

fn resolve_ftp_rel(cwd_rel: &str, arg: &str) -> String {
    if arg.starts_with('/') {
        arg.to_string()
    } else if cwd_rel == "/" {
        format!("/{}", arg)
    } else {
        format!("{}/{}", cwd_rel.trim_end_matches('/'), arg)
    }
}

// ============================================================================
// Syslog Packet Parser (RFC 3164 / RFC 5424)
// ============================================================================

fn parse_syslog_packet(raw: &str, source_ip: &str) -> SyslogEntry {
    let mut facility_num: u8 = 1;
    let mut severity: u8 = 6;
    let mut msg = raw;

    if raw.starts_with('<') {
        if let Some(end) = raw.find('>') {
            if let Ok(pri) = raw[1..end].parse::<u16>() {
                facility_num = (pri >> 3) as u8;
                severity = (pri & 7) as u8;
                msg = raw[end + 1..].trim_start();
            }
        }
    }

    let facility = match facility_num {
        0 => "kern",
        1 => "user",
        2 => "mail",
        3 => "daemon",
        4 => "auth",
        5 => "syslog",
        6 => "lpr",
        7 => "news",
        10 => "authpriv",
        16 => "local0",
        17 => "local1",
        18 => "local2",
        19 => "local3",
        20 => "local4",
        21 => "local5",
        22 => "local6",
        23 => "local7",
        _ => "other",
    };

    let severity_label = match severity {
        0 => "EMERG",
        1 => "ALERT",
        2 => "CRIT",
        3 => "ERROR",
        4 => "WARN",
        5 => "NOTICE",
        6 => "INFO",
        _ => "DEBUG",
    };

    SyslogEntry {
        id: uuid::Uuid::new_v4().to_string(),
        timestamp: now_hms(),
        source_ip: source_ip.to_string(),
        facility: facility.to_string(),
        severity,
        severity_label: severity_label.to_string(),
        message: msg.to_string(),
    }
}

// ============================================================================
// 6. Network Diagnostics Micro-Suite (TCP Probe / Subnet Scan / DNS / HTTP)
// ============================================================================

fn known_port_service(port: u16) -> &'static str {
    match port {
        21 => "FTP",
        22 => "SSH",
        23 => "Telnet",
        25 => "SMTP",
        53 => "DNS",
        69 => "TFTP",
        80 => "HTTP",
        110 => "POP3",
        123 => "NTP",
        143 => "IMAP",
        161 => "SNMP",
        389 => "LDAP",
        443 => "HTTPS",
        445 => "SMB",
        514 => "Syslog",
        1433 => "MSSQL",
        1521 => "Oracle",
        3306 => "MySQL",
        3389 => "RDP",
        5432 => "PostgreSQL",
        5900 => "VNC/SPICE",
        6379 => "Redis",
        8080 => "HTTP-Alt",
        8443 => "HTTPS-Alt",
        9200 => "Elasticsearch",
        27017 => "MongoDB",
        _ => "TCP",
    }
}

fn parse_port_spec(spec: &str) -> Vec<u16> {
    let mut ports = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for part in spec.split([',', ' ', ';']) {
        let t = part.trim();
        if t.is_empty() {
            continue;
        }
        if let Some((a, b)) = t.split_once('-') {
            if let (Ok(start), Ok(end)) = (a.trim().parse::<u16>(), b.trim().parse::<u16>()) {
                let (lo, hi) = if start <= end { (start, end) } else { (end, start) };
                for p in lo..=hi {
                    if p > 0 && seen.insert(p) {
                        ports.push(p);
                        if ports.len() >= 256 {
                            return ports;
                        }
                    }
                }
            }
        } else if let Ok(p) = t.parse::<u16>() {
            if p > 0 && seen.insert(p) {
                ports.push(p);
                if ports.len() >= 256 {
                    return ports;
                }
            }
        }
    }
    ports
}

pub async fn probe_tcp_ports(host: String, ports_spec: String, timeout_ms: u64) -> Result<Vec<PortProbeResult>, String> {
    let h = host.trim().to_string();
    if h.is_empty() {
        return Err("Target host is required".to_string());
    }
    let ports = parse_port_spec(&ports_spec);
    if ports.is_empty() {
        return Err("No valid ports specified".to_string());
    }
    let to = Duration::from_millis(timeout_ms.clamp(200, 10_000));
    let sem = Arc::new(tokio::sync::Semaphore::new(48));
    let mut handles = Vec::new();

    for port in ports {
        let host_c = h.clone();
        let sem_c = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _permit = sem_c.acquire().await;
            let start = Instant::now();
            let addr = format!("{}:{}", host_c, port);
            match tokio::time::timeout(to, TcpStream::connect(&addr)).await {
                Ok(Ok(mut stream)) => {
                    let latency_ms = start.elapsed().as_millis() as u64;
                    let mut banner_buf = [0u8; 128];
                    let banner = match tokio::time::timeout(Duration::from_millis(180), stream.read(&mut banner_buf)).await {
                        Ok(Ok(n)) if n > 0 => {
                            let s = String::from_utf8_lossy(&banner_buf[..n])
                                .replace(['\r', '\n'], " ")
                                .trim()
                                .to_string();
                            if s.is_empty() { None } else { Some(s) }
                        }
                        _ => None,
                    };
                    PortProbeResult {
                        port,
                        open: true,
                        latency_ms,
                        service: known_port_service(port).to_string(),
                        banner,
                    }
                }
                _ => PortProbeResult {
                    port,
                    open: false,
                    latency_ms: start.elapsed().as_millis() as u64,
                    service: known_port_service(port).to_string(),
                    banner: None,
                },
            }
        }));
    }

    let mut results = Vec::new();
    for h in handles {
        if let Ok(r) = h.await {
            results.push(r);
        }
    }
    results.sort_by_key(|r| r.port);
    Ok(results)
}

pub async fn scan_subnet_hosts(cidr_or_prefix: String, timeout_ms: u64) -> Result<Vec<SubnetHostResult>, String> {
    let trimmed = cidr_or_prefix.trim();
    let ips: Vec<Ipv4Addr> = if let Some((ip_s, pfx_s)) = trimmed.split_once('/') {
        let ip: Ipv4Addr = ip_s.trim().parse().map_err(|_| "Invalid IPv4 address")?;
        let pfx: u32 = pfx_s.trim().parse().map_err(|_| "Invalid CIDR prefix")?;
        if pfx < 24 || pfx > 32 {
            return Err("Subnet scan supports /24 to /32 (max 256 hosts)".to_string());
        }
        let mask = if pfx == 0 { 0u32 } else { !0u32 << (32 - pfx) };
        let net = u32::from(ip) & mask;
        let count = 1u32 << (32 - pfx);
        let start = if pfx <= 30 { 1 } else { 0 };
        let end = if pfx <= 30 { count.saturating_sub(1) } else { count };
        (start..end).map(|offset| Ipv4Addr::from(net + offset)).collect()
    } else if let Ok(ip) = trimmed.parse::<Ipv4Addr>() {
        let octs = ip.octets();
        (1u8..=254u8)
            .map(|last| Ipv4Addr::new(octs[0], octs[1], octs[2], last))
            .collect()
    } else {
        return Err("Enter an IPv4 CIDR like 192.168.1.0/24".to_string());
    };

    let to = Duration::from_millis(timeout_ms.clamp(150, 3000));
    let probe_ports: [u16; 6] = [22, 23, 80, 443, 445, 3389];
    let sem = Arc::new(tokio::sync::Semaphore::new(64));
    let mut handles = Vec::new();

    for ip in ips {
        let sem_c = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _permit = sem_c.acquire().await;
            let start = Instant::now();
            let mut open_ports = Vec::new();
            let mut best_ms = u64::MAX;

            for &port in &probe_ports {
                let addr = SocketAddr::new(IpAddr::V4(ip), port);
                let t0 = Instant::now();
                if let Ok(Ok(_)) = tokio::time::timeout(to, TcpStream::connect(addr)).await {
                    open_ports.push(port);
                    best_ms = best_ms.min(t0.elapsed().as_millis() as u64);
                }
            }

            if !open_ports.is_empty() {
                Some(SubnetHostResult {
                    ip: ip.to_string(),
                    alive: true,
                    latency_ms: if best_ms == u64::MAX { start.elapsed().as_millis() as u64 } else { best_ms },
                    open_ports,
                })
            } else {
                None
            }
        }));
    }

    let mut alive_hosts = Vec::new();
    for h in handles {
        if let Ok(Some(item)) = h.await {
            alive_hosts.push(item);
        }
    }
    alive_hosts.sort_by_key(|r| r.ip.parse::<Ipv4Addr>().map(u32::from).unwrap_or(0));
    Ok(alive_hosts)
}

pub async fn dns_lookup(host: String) -> Result<DnsLookupResult, String> {
    let h = host.trim().to_string();
    if h.is_empty() {
        return Err("Hostname is required".to_string());
    }
    let start = Instant::now();
    let addrs = tokio::net::lookup_host(format!("{}:0", h))
        .await
        .map_err(|e| format!("DNS resolution failed for '{}': {}", h, e))?;

    let mut ipv4 = Vec::new();
    let mut ipv6 = Vec::new();
    for addr in addrs {
        match addr.ip() {
            IpAddr::V4(v4) => {
                let s = v4.to_string();
                if !ipv4.contains(&s) {
                    ipv4.push(s);
                }
            }
            IpAddr::V6(v6) => {
                let s = v6.to_string();
                if !ipv6.contains(&s) {
                    ipv6.push(s);
                }
            }
        }
    }

    Ok(DnsLookupResult {
        host: h,
        ipv4,
        ipv6,
        latency_ms: start.elapsed().as_millis() as u64,
    })
}

pub async fn http_endpoint_check(url: String, timeout_ms: u64) -> Result<HttpCheckResult, String> {
    let raw = url.trim();
    if raw.is_empty() {
        return Err("URL is required".to_string());
    }
    let normalized = if raw.starts_with("http://") || raw.starts_with("https://") {
        raw.to_string()
    } else {
        format!("https://{}", raw)
    };

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.clamp(500, 30_000)))
        .danger_accept_invalid_certs(false)
        .build()
        .map_err(|e| format!("HTTP client init failed: {}", e))?;

    let start = Instant::now();
    match client.get(&normalized).send().await {
        Ok(resp) => {
            let latency_ms = start.elapsed().as_millis() as u64;
            let status = resp.status();
            let server = resp.headers().get("server").and_then(|v| v.to_str().ok()).map(str::to_string);
            let content_type = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).map(str::to_string);
            let content_length = resp.content_length();
            let final_url = resp.url().to_string();
            Ok(HttpCheckResult {
                url: normalized,
                final_url,
                ok: status.is_success() || status.is_redirection(),
                status_code: Some(status.as_u16()),
                status_text: status.canonical_reason().unwrap_or("OK").to_string(),
                latency_ms,
                server,
                content_type,
                content_length,
                error: None,
            })
        }
        Err(e) => Ok(HttpCheckResult {
            url: normalized.clone(),
            final_url: normalized,
            ok: false,
            status_code: None,
            status_text: "Connection Failed".to_string(),
            latency_ms: start.elapsed().as_millis() as u64,
            server: None,
            content_type: None,
            content_length: None,
            error: Some(e.to_string()),
        }),
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub fn toolbox_get_local_ips() -> Vec<LocalInterfaceInfo> {
    list_local_interfaces()
}

#[tauri::command]
pub fn toolbox_get_default_dir() -> String {
    default_toolbox_dir().to_string_lossy().to_string()
}

#[tauri::command]
pub fn toolbox_pick_directory(title: Option<String>) -> Result<Option<String>, String> {
    pick_directory_dialog(title.as_deref().unwrap_or("Select Server Root Directory"))
}

#[tauri::command]
pub fn toolbox_list_dir_files(dir_path: String) -> Result<Vec<ToolboxDirFile>, String> {
    list_directory_files(&dir_path)
}

#[tauri::command]
pub fn toolbox_get_summary(state: tauri::State<'_, ToolboxManager>) -> ToolboxSummary {
    state.summary()
}

#[tauri::command]
pub async fn toolbox_tftp_start(
    app: AppHandle,
    state: tauri::State<'_, ToolboxManager>,
    config: TftpConfig,
) -> Result<TftpStatus, String> {
    state.start_tftp(app, config).await
}

#[tauri::command]
pub fn toolbox_tftp_stop(state: tauri::State<'_, ToolboxManager>) -> TftpStatus {
    state.stop_tftp()
}

#[tauri::command]
pub fn toolbox_tftp_status(state: tauri::State<'_, ToolboxManager>) -> TftpStatus {
    state.tftp_status()
}

#[tauri::command]
pub async fn toolbox_http_start(
    app: AppHandle,
    state: tauri::State<'_, ToolboxManager>,
    config: HttpServerConfig,
) -> Result<HttpServerStatus, String> {
    state.start_http(app, config).await
}

#[tauri::command]
pub fn toolbox_http_stop(state: tauri::State<'_, ToolboxManager>) -> HttpServerStatus {
    state.stop_http()
}

#[tauri::command]
pub fn toolbox_http_status(state: tauri::State<'_, ToolboxManager>) -> HttpServerStatus {
    state.http_status()
}

#[tauri::command]
pub async fn toolbox_ftp_start(
    app: AppHandle,
    state: tauri::State<'_, ToolboxManager>,
    config: FtpServerConfig,
) -> Result<FtpServerStatus, String> {
    state.start_ftp(app, config).await
}

#[tauri::command]
pub fn toolbox_ftp_stop(state: tauri::State<'_, ToolboxManager>) -> FtpServerStatus {
    state.stop_ftp()
}

#[tauri::command]
pub fn toolbox_ftp_status(state: tauri::State<'_, ToolboxManager>) -> FtpServerStatus {
    state.ftp_status()
}

#[tauri::command]
pub async fn toolbox_syslog_start(
    app: AppHandle,
    state: tauri::State<'_, ToolboxManager>,
    config: SyslogConfig,
) -> Result<SyslogStatus, String> {
    state.start_syslog(app, config).await
}

#[tauri::command]
pub fn toolbox_syslog_stop(state: tauri::State<'_, ToolboxManager>) -> SyslogStatus {
    state.stop_syslog()
}

#[tauri::command]
pub fn toolbox_syslog_status(state: tauri::State<'_, ToolboxManager>) -> SyslogStatus {
    state.syslog_status()
}

#[tauri::command]
pub fn toolbox_syslog_clear(state: tauri::State<'_, ToolboxManager>) -> SyslogStatus {
    state.clear_syslog()
}

#[tauri::command]
pub fn toolbox_tunnel_start(
    app: AppHandle,
    state: tauri::State<'_, ToolboxManager>,
    spec: SshTunnelSpec,
) -> Result<SshTunnelInfo, String> {
    state.start_tunnel(app, spec)
}

#[tauri::command]
pub fn toolbox_tunnel_stop(
    state: tauri::State<'_, ToolboxManager>,
    id: String,
) -> Result<Vec<SshTunnelInfo>, String> {
    state.stop_tunnel(&id)
}

#[tauri::command]
pub fn toolbox_tunnel_list(state: tauri::State<'_, ToolboxManager>) -> Vec<SshTunnelInfo> {
    state.list_tunnels()
}

#[tauri::command]
pub async fn toolbox_probe_ports(
    host: String,
    ports_spec: String,
    timeout_ms: Option<u64>,
) -> Result<Vec<PortProbeResult>, String> {
    probe_tcp_ports(host, ports_spec, timeout_ms.unwrap_or(1500)).await
}

#[tauri::command]
pub async fn toolbox_scan_subnet(
    cidr: String,
    timeout_ms: Option<u64>,
) -> Result<Vec<SubnetHostResult>, String> {
    scan_subnet_hosts(cidr, timeout_ms.unwrap_or(450)).await
}

#[tauri::command]
pub async fn toolbox_dns_lookup(host: String) -> Result<DnsLookupResult, String> {
    dns_lookup(host).await
}

#[tauri::command]
pub async fn toolbox_http_check(
    url: String,
    timeout_ms: Option<u64>,
) -> Result<HttpCheckResult, String> {
    http_endpoint_check(url, timeout_ms.unwrap_or(5000)).await
}
