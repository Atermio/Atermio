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
    app_handle: Arc<Mutex<Option<AppHandle>>>,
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
            app_handle: Arc::new(Mutex::new(None)),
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

    pub fn bind_app(&self, app: AppHandle) {
        *self.app_handle.lock().unwrap_or_else(|e| e.into_inner()) = Some(app);
    }

    pub fn emit_summary_changed(&self) {
        let app_opt = self.app_handle.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(app) = app_opt {
            let _ = app.emit("toolbox-summary-changed", self.summary());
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
        self.emit_summary_changed();
        self.tftp_status()
    }

    pub async fn start_tftp(&self, app: AppHandle, cfg: TftpConfig) -> Result<TftpStatus, String> {
        self.bind_app(app.clone());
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
        self.emit_summary_changed();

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
        self.emit_summary_changed();
        self.http_status()
    }

    pub async fn start_http(&self, app: AppHandle, cfg: HttpServerConfig) -> Result<HttpServerStatus, String> {
        self.bind_app(app.clone());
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
        self.emit_summary_changed();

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
        self.emit_summary_changed();
        self.ftp_status()
    }

    pub async fn start_ftp(&self, app: AppHandle, cfg: FtpServerConfig) -> Result<FtpServerStatus, String> {
        self.bind_app(app.clone());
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
        self.emit_summary_changed();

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
        self.emit_summary_changed();
        self.syslog_status()
    }

    pub async fn start_syslog(&self, app: AppHandle, cfg: SyslogConfig) -> Result<SyslogStatus, String> {
        self.bind_app(app.clone());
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
        self.emit_summary_changed();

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

    let peer_str = peer.to_string();
    let emit_log = |level: &str, msg: &str| {
        let entry = {
            let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
            push_log(&mut g.logs, level, &peer_str, msg)
        };
        let _ = app.emit("toolbox-tftp-log", entry);
    };

    let transfer_bind = format!("{}:0", cfg.bind_ip);
    let sock = match UdpSocket::bind(&transfer_bind).await {
        Ok(s) => s,
        Err(e) => {
            emit_log("error", &format!("Failed to bind transfer UDP socket '{}': {}", transfer_bind, e));
            return;
        }
    };
    if let Err(e) = sock.connect(peer).await {
        emit_log("error", &format!("Failed to connect transfer UDP socket to {}: {}", peer, e));
        return;
    }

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

        let mut last_ack = if !oack_opts.is_empty() {
            build_tftp_oack(&oack_opts)
        } else {
            build_tftp_ack(0)
        };
        let _ = sock.send(&last_ack).await;

        let mut expected_block: u16 = 1;
        let mut recv_buf = vec![0u8; blksize + 16];
        let mut total_received: u64 = 0;

        loop {
            let mut got_packet = false;
            for attempt in 0..5 {
                if attempt > 0 {
                    // RFC 1350: retransmit last ACK/OACK on timeout in case the reply was dropped
                    let _ = sock.send(&last_ack).await;
                }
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
                            last_ack = build_tftp_ack(blk);
                            let _ = sock.send(&last_ack).await;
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

    if method == "POST" && decoded_path == "/__aiterm_batch_download" {
        if content_length == 0 || content_length > 2 * 1024 * 1024 {
            let mut s = reader.into_inner();
            write_http_response(
                &mut s,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                b"Invalid batch download request",
                "",
            )
            .await;
            return;
        }
        let mut body = vec![0u8; content_length];
        if reader.read_exact(&mut body).await.is_err() {
            return;
        }
        let rel_paths = parse_batch_download_paths(&body);
        if rel_paths.is_empty() {
            let mut s = reader.into_inner();
            write_http_response(
                &mut s,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                b"No files selected",
                "",
            )
            .await;
            return;
        }
        let root_dir = PathBuf::from(&cfg.root_dir);
        let zip_res = tokio::task::spawn_blocking(move || build_batch_zip(&root_dir, &rel_paths)).await;
        let mut s = reader.into_inner();
        match zip_res {
            Ok(Ok((zip_bytes, file_count))) => {
                let archive_name = format!(
                    "aiterminal_batch_{}.zip",
                    Local::now().format("%Y%m%d_%H%M%S")
                );
                let extra = format!(
                    "Content-Disposition: attachment; filename=\"{}\"\r\nCache-Control: no-store\r\n",
                    archive_name
                );
                write_http_response(&mut s, "200 OK", "application/zip", &zip_bytes, &extra).await;
                {
                    let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
                    g.bytes_sent += zip_bytes.len() as u64;
                }
                emit_log(
                    "success",
                    &format!(
                        "POST /__aiterm_batch_download -> 200 ({} file(s), {} bytes)",
                        file_count,
                        zip_bytes.len()
                    ),
                );
            }
            Ok(Err(err)) => {
                write_http_response(
                    &mut s,
                    "400 Bad Request",
                    "text/plain; charset=utf-8",
                    err.as_bytes(),
                    "",
                )
                .await;
                emit_log("warn", &format!("Batch download failed: {}", err));
            }
            Err(err) => {
                write_http_response(
                    &mut s,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    format!("ZIP task error: {}", err).as_bytes(),
                    "",
                )
                .await;
            }
        }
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
            rows.push_str(
                "<tr><td class=\"cb-col\"></td><td><a href=\"../\">../</a></td><td>-</td><td>DIR</td><td></td></tr>",
            );
        }
        let mut selectable_count: usize = 0;
        if let Ok(items) = list_directory_files(&target_path.to_string_lossy()) {
            let base_prefix = if decoded_path.ends_with('/') {
                decoded_path.clone()
            } else {
                format!("{}/", decoded_path)
            };
            let encoded_base = percent_encode_path(&base_prefix);
            let rel_prefix = base_prefix.trim_start_matches('/');
            for item in items {
                selectable_count += 1;
                let slash = if item.is_dir { "/" } else { "" };
                let href = format!("{}{}{}", encoded_base, percent_encode_segment(&item.name), slash);
                let rel_path = format!("{}{}", rel_prefix, item.name);
                let escaped_name = html_escape(&item.name);
                let escaped_rel = html_escape(&rel_path);
                let size_str = if item.is_dir {
                    "DIR".to_string()
                } else {
                    format_human_size(item.size)
                };
                let action_cell = if item.is_dir {
                    format!("<a class=\"row-action\" href=\"{}\">Open</a>", href)
                } else {
                    format!("<a class=\"row-action\" href=\"{}\" download>Download</a>", href)
                };
                rows.push_str(&format!(
                    "<tr><td class=\"cb-col\"><input type=\"checkbox\" class=\"row-cb\" name=\"files\" value=\"{}\" /></td><td><a href=\"{}\">{}{}</a></td><td>{}</td><td>{}</td><td>{}</td></tr>",
                    escaped_rel, href, escaped_name, slash, size_str, html_escape(&item.modified), action_cell
                ));
            }
        }
        let upload_html = if cfg.allow_upload {
            "<form method=\"POST\" action=\"/upload\" enctype=\"multipart/form-data\" class=\"toolbar-card\"><input type=\"file\" name=\"file\" required style=\"color:#cbd5e1;font-size:12px\" /> <button type=\"submit\" class=\"btn btn-primary\">Upload</button></form>"
        } else {
            ""
        };
        let batch_toolbar = if selectable_count > 0 {
            "<div class=\"toolbar-card batch-bar\"><div class=\"batch-left\"><button type=\"button\" id=\"btnSelectAll\" class=\"btn btn-ghost\">Select All</button><button type=\"button\" id=\"btnClearAll\" class=\"btn btn-ghost\">Clear</button><span id=\"selectedCount\" class=\"sel-badge\">0 selected</span></div><button type=\"submit\" id=\"btnBatchDownload\" class=\"btn btn-primary\" disabled>Download Selected (.zip)</button></div>"
        } else {
            ""
        };
        let escaped_title_path = html_escape(&decoded_path);
        let html = format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>AITerminal HTTP Server</title><style>body{{font-family:ui-monospace,Consolas,monospace;background:#090d16;color:#e2e8f0;padding:24px;max-width:1040px;margin:0 auto}}a{{color:#38bdf8;text-decoration:none}}a:hover{{text-decoration:underline}}.toolbar-card{{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:14px;padding:11px 14px;border:1px solid #1e293b;border-radius:10px;background:#0f172a}}.batch-left{{display:flex;align-items:center;gap:8px;flex-wrap:wrap}}.btn{{border:none;padding:6px 13px;border-radius:7px;font-size:12px;font-family:inherit;cursor:pointer;transition:opacity .15s,background .15s}}.btn:disabled{{opacity:.45;cursor:not-allowed}}.btn-primary{{background:#4f46e5;color:#fff}}.btn-primary:hover:not(:disabled){{background:#4338ca}}.btn-ghost{{background:#1e293b;color:#cbd5e1;border:1px solid #334155}}.btn-ghost:hover{{background:#334155}}.sel-badge{{font-size:12px;color:#38bdf8;padding:2px 8px;border-radius:999px;background:rgba(56,189,248,.12);border:1px solid rgba(56,189,248,.3)}}table{{width:100%;border-collapse:collapse;background:#0f172a;border:1px solid #1e293b;border-radius:10px;overflow:hidden}}th,td{{text-align:left;padding:8px 12px;border-bottom:1px solid #1e293b;font-size:13px}}th{{color:#94a3b8;background:#111827}}tr:hover td{{background:rgba(30,41,59,.45)}}.cb-col{{width:34px;text-align:center}}input[type=\"checkbox\"]{{width:15px;height:15px;accent-color:#4f46e5;cursor:pointer}}.row-action{{font-size:12px;color:#818cf8}}</style></head><body><h3 style=\"color:#38bdf8;margin-top:0\">AITerminal HTTP Share — {}</h3>{}<form id=\"batchForm\" method=\"POST\" action=\"/__aiterm_batch_download\">{}<table><thead><tr><th class=\"cb-col\"><input type=\"checkbox\" id=\"cbHeader\" title=\"Select all\" /></th><th>Name</th><th>Size</th><th>Modified</th><th>Action</th></tr></thead><tbody>{}</tbody></table></form><script>(function(){{var header=document.getElementById('cbHeader');var boxes=Array.prototype.slice.call(document.querySelectorAll('.row-cb'));var countEl=document.getElementById('selectedCount');var dlBtn=document.getElementById('btnBatchDownload');var selAll=document.getElementById('btnSelectAll');var clearAll=document.getElementById('btnClearAll');function sync(){{var n=boxes.filter(function(b){{return b.checked;}}).length;if(countEl)countEl.textContent=n+' selected';if(dlBtn)dlBtn.disabled=(n===0);if(header){{header.checked=(boxes.length>0&&n===boxes.length);header.indeterminate=(n>0&&n<boxes.length);}}}}if(header){{header.addEventListener('change',function(){{boxes.forEach(function(b){{b.checked=header.checked;}});sync();}});}}boxes.forEach(function(b){{b.addEventListener('change',sync);}});if(selAll){{selAll.addEventListener('click',function(){{boxes.forEach(function(b){{b.checked=true;}});sync();}});}}if(clearAll){{clearAll.addEventListener('click',function(){{boxes.forEach(function(b){{b.checked=false;}});sync();}});}}sync();}})();</script></body></html>",
            escaped_title_path, upload_html, batch_toolbar, rows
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

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for &b in segment.as_bytes() {
        let safe = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn percent_encode_path(path: &str) -> String {
    path.split('/')
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn percent_decode_form(input: &str) -> String {
    let plus_replaced = input.replace('+', " ");
    percent_decode(&plus_replaced)
}

fn parse_batch_download_paths(body: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(body);
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for pair in text.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "files" {
                let decoded = percent_decode_form(v);
                let normalized = decoded.trim().trim_start_matches('/').to_string();
                if !normalized.is_empty() && seen.insert(normalized.clone()) {
                    out.push(normalized);
                }
            }
        }
    }
    out
}

fn is_already_compressed_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "zip" | "gz" | "tgz" | "7z" | "rar" | "xz" | "bz2" | "jpg" | "jpeg" | "png" | "webp" | "mp4" | "mkv" | "pdf"
    )
}

fn collect_batch_zip_entries(
    canonical_root: &Path,
    current_path: &Path,
    out: &mut Vec<(String, PathBuf)>,
    seen: &mut std::collections::HashSet<String>,
    total_bytes: &mut u64,
    max_files: usize,
    max_bytes: u64,
) -> Result<(), String> {
    if current_path.is_file() {
        if out.len() >= max_files {
            return Err(format!("Batch download exceeds {} file limit", max_files));
        }
        let meta = std::fs::metadata(current_path)
            .map_err(|e| format!("Failed to inspect file: {}", e))?;
        *total_bytes = total_bytes.saturating_add(meta.len());
        if *total_bytes > max_bytes {
            return Err("Batch download exceeds 256 MB total size limit".to_string());
        }
        let rel = current_path
            .strip_prefix(canonical_root)
            .map_err(|_| "Path escapes root directory".to_string())?;
        let zip_name = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/");
        if !zip_name.is_empty() && seen.insert(zip_name.clone()) {
            out.push((zip_name, current_path.to_path_buf()));
        }
        return Ok(());
    }

    if current_path.is_dir() {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(current_path)
            .map_err(|e| format!("Failed to read directory: {}", e))?
            .filter_map(|e| e.ok().map(|de| de.path()))
            .collect();
        entries.sort();
        for child in entries {
            let Ok(canon_child) = child.canonicalize() else {
                continue;
            };
            if !canon_child.starts_with(canonical_root) {
                continue;
            }
            collect_batch_zip_entries(
                canonical_root,
                &canon_child,
                out,
                seen,
                total_bytes,
                max_files,
                max_bytes,
            )?;
        }
    }
    Ok(())
}

fn build_batch_zip(root_dir: &Path, rel_paths: &[String]) -> Result<(Vec<u8>, usize), String> {
    use std::io::Write as _;

    const MAX_FILES: usize = 2000;
    const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

    let canonical_root = root_dir
        .canonicalize()
        .map_err(|e| format!("Invalid HTTP root directory: {}", e))?;

    let mut entries: Vec<(String, PathBuf)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut total_bytes: u64 = 0;

    for rel in rel_paths {
        let target = safe_join_root(root_dir, rel)?;
        let Ok(canon_target) = target.canonicalize() else {
            continue;
        };
        if !canon_target.starts_with(&canonical_root) {
            return Err("Requested path escapes root directory".to_string());
        }
        collect_batch_zip_entries(
            &canonical_root,
            &canon_target,
            &mut entries,
            &mut seen,
            &mut total_bytes,
            MAX_FILES,
            MAX_TOTAL_BYTES,
        )?;
    }

    if entries.is_empty() {
        return Err("No downloadable files found in selection".to_string());
    }

    let cursor = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(cursor);
    let mut buf = vec![0u8; 65536];

    for (zip_name, full_path) in &entries {
        let method = if is_already_compressed_ext(full_path) {
            zip::CompressionMethod::Stored
        } else {
            zip::CompressionMethod::Deflated
        };
        let options = zip::write::SimpleFileOptions::default().compression_method(method);
        zip.start_file(zip_name, options)
            .map_err(|e| format!("Failed to add '{}' to ZIP: {}", zip_name, e))?;
        let mut f = std::fs::File::open(full_path)
            .map_err(|e| format!("Failed to open '{}': {}", zip_name, e))?;
        loop {
            let n = std::io::Read::read(&mut f, &mut buf)
                .map_err(|e| format!("Failed to read '{}': {}", zip_name, e))?;
            if n == 0 {
                break;
            }
            zip.write_all(&buf[..n])
                .map_err(|e| format!("Failed to write '{}' to ZIP: {}", zip_name, e))?;
        }
    }

    let finished = zip
        .finish()
        .map_err(|e| format!("Failed to finalize ZIP archive: {}", e))?;
    Ok((finished.into_inner(), entries.len()))
}

#[cfg(test)]
mod http_batch_download_tests {
    use super::*;

    #[test]
    fn parses_batch_form_paths_with_spaces_and_dedup() {
        let body = b"files=foo+bar.cfg&files=sub%2Fswitch%20backup.txt&files=foo+bar.cfg&other=ignored";
        let paths = parse_batch_download_paths(body);
        assert_eq!(
            paths,
            vec!["foo bar.cfg".to_string(), "sub/switch backup.txt".to_string()]
        );
    }

    #[test]
    fn builds_valid_zip_from_files_and_folders_and_blocks_traversal() {
        let tmp = std::env::temp_dir().join(format!(
            "aiterminal_http_batch_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("configs")).unwrap();
        std::fs::write(tmp.join("a.txt"), b"hello-a").unwrap();
        std::fs::write(tmp.join("configs").join("sw1.cfg"), b"hostname SW1\n").unwrap();

        let (zip_bytes, count) =
            build_batch_zip(&tmp, &["a.txt".to_string(), "configs".to_string()]).unwrap();
        assert_eq!(count, 2);
        assert!(zip_bytes.starts_with(b"PK\x03\x04"));

        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).unwrap();
        assert_eq!(archive.len(), 2);
        let mut s = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("configs/sw1.cfg").unwrap(), &mut s)
            .unwrap();
        assert_eq!(s, "hostname SW1\n");

        // Ensure path traversal is rejected
        let err = build_batch_zip(&tmp, &["../outside.txt".to_string()]);
        assert!(err.is_err());

        let _ = std::fs::remove_dir_all(&tmp);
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

// ============================================================================
// SSL/TLS Certificate Inspector & Domain WHOIS / Extended DNS
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SslCertInfo {
    pub host: String,
    pub port: u16,
    pub valid: bool,
    pub expired: bool,
    pub expiring_soon: bool,
    pub days_remaining: i64,
    pub subject: String,
    pub common_name: String,
    pub issuer: String,
    pub not_before: String,
    pub not_after: String,
    pub serial_number: String,
    pub sha256_fingerprint: String,
    pub sha1_fingerprint: String,
    pub signature_algorithm: String,
    pub tls_protocol: String,
    pub cipher_suite: String,
    pub san_list: Vec<String>,
    pub chain_subjects: Vec<String>,
    pub validation_error: Option<String>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DnsRecordEntry {
    pub record_type: String,
    pub value: String,
    pub ttl: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DomainInfoResult {
    pub domain: String,
    pub root_domain: String,
    pub latency_ms: u64,
    pub source: String,
    pub registrar: Option<String>,
    pub created_date: Option<String>,
    pub updated_date: Option<String>,
    pub expiry_date: Option<String>,
    pub days_until_expiry: Option<i64>,
    pub statuses: Vec<String>,
    pub nameservers: Vec<String>,
    pub dnssec: Option<String>,
    pub dns_records: Vec<DnsRecordEntry>,
    pub raw_whois: Option<String>,
    pub whois_error: Option<String>,
}

fn parse_host_and_port(input: &str, default_port: u16) -> Result<(String, u16), String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Host or URL is required".to_string());
    }
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("tls://"))
        .unwrap_or(trimmed);
    let authority = without_scheme.split('/').next().unwrap_or(without_scheme).trim();
    let authority = authority.split('?').next().unwrap_or(authority).trim();
    if authority.is_empty() {
        return Err("Invalid host".to_string());
    }
    // IPv6 bracket notation [::1]:443
    if let Some(rest) = authority.strip_prefix('[') {
        if let Some((ip, tail)) = rest.split_once(']') {
            if let Some(p_str) = tail.strip_prefix(':') {
                let port = p_str.parse::<u16>().unwrap_or(default_port);
                return Ok((ip.to_string(), port));
            }
            return Ok((ip.to_string(), default_port));
        }
    }
    if let Some((h, p_str)) = authority.rsplit_once(':') {
        if let Ok(p) = p_str.parse::<u16>() {
            if !h.is_empty() {
                return Ok((h.trim_end_matches('.').to_string(), p));
            }
        }
    }
    Ok((authority.trim_end_matches('.').to_string(), default_port))
}

fn extract_root_domain(host: &str) -> String {
    let clean = host.trim().trim_end_matches('.').to_lowercase();
    if clean.parse::<IpAddr>().is_ok() {
        return clean;
    }
    let parts: Vec<&str> = clean.split('.').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 2 {
        return clean;
    }
    let last2 = format!("{}.{}", parts[parts.len() - 2], parts[parts.len() - 1]);
    const MULTI_PART_TLDS: &[&str] = &[
        "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
        "co.uk", "org.uk", "ac.uk", "gov.uk",
        "co.jp", "ne.jp", "or.jp", "go.jp",
        "com.au", "net.au", "org.au",
        "com.hk", "org.hk", "edu.hk",
        "com.tw", "org.tw", "edu.tw",
        "com.sg", "com.my", "co.kr", "com.br", "co.in", "co.nz",
    ];
    if MULTI_PART_TLDS.contains(&last2.as_str()) && parts.len() >= 3 {
        format!("{}.{}", parts[parts.len() - 3], last2)
    } else {
        last2
    }
}

fn format_colon_hex(raw: &str) -> String {
    let clean: String = raw
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    clean
        .as_bytes()
        .chunks(2)
        .map(|c| std::str::from_utf8(c).unwrap_or(""))
        .collect::<Vec<_>>()
        .join(":")
}

pub async fn inspect_ssl_certificate(
    host_input: String,
    port_override: Option<u16>,
    timeout_ms: u64,
) -> Result<SslCertInfo, String> {
    let (host, parsed_port) = parse_host_and_port(&host_input, 443)?;
    let port = port_override.unwrap_or(parsed_port);
    let timeout_clamped = timeout_ms.clamp(1000, 20_000);
    let start = Instant::now();

    #[cfg(target_os = "windows")]
    {
        let host_clone = host.clone();
        let output = tokio::task::spawn_blocking(move || {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let ps_script = r#"
$ErrorActionPreference = 'Stop'
$targetHost = $env:AITERMINAL_SSL_HOST
$targetPort = [int]$env:AITERMINAL_SSL_PORT
$timeoutMs  = [int]$env:AITERMINAL_SSL_TIMEOUT
$script:policyErr = ''
$tcp = New-Object System.Net.Sockets.TcpClient
$iar = $tcp.BeginConnect($targetHost, $targetPort, $null, $null)
if (-not $iar.AsyncWaitHandle.WaitOne($timeoutMs, $false)) {
  $tcp.Close()
  throw "TCP connection timed out after ${timeoutMs}ms"
}
$tcp.EndConnect($iar)
$tcp.ReceiveTimeout = $timeoutMs
$tcp.SendTimeout = $timeoutMs
$callback = [System.Net.Security.RemoteCertificateValidationCallback]{
  param($sender, $cert, $chain, $sslPolicyErrors)
  if ($sslPolicyErrors -ne [System.Net.Security.SslPolicyErrors]::None) {
    $script:policyErr = $sslPolicyErrors.ToString()
  }
  return $true
}
$ssl = New-Object System.Net.Security.SslStream($tcp.GetStream(), $false, $callback)
try {
  $ssl.AuthenticateAsClient($targetHost)
  $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($ssl.RemoteCertificate)
  $notBeforeUtc = $cert.NotBefore.ToUniversalTime()
  $notAfterUtc  = $cert.NotAfter.ToUniversalTime()
  $daysRem = [int][Math]::Floor(($notAfterUtc - [DateTime]::UtcNow).TotalDays)

  $sha256Alg = [System.Security.Cryptography.SHA256]::Create()
  $sha256Hex = [BitConverter]::ToString($sha256Alg.ComputeHash($cert.RawData)).Replace('-', ':')
  $sha256Alg.Dispose()

  $sanList = @()
  foreach ($ext in $cert.Extensions) {
    if ($ext.Oid.Value -eq '2.5.29.17') {
      $formatted = $ext.Format($false)
      foreach ($part in ($formatted -split ',\s*')) {
        $cleaned = $part -replace '^(DNS Name|IP Address|DNS 名称|IP 地址)\s*=\s*', ''
        if ($cleaned -and ($sanList -notcontains $cleaned)) {
          $sanList += $cleaned.Trim()
        }
      }
    }
  }

  $chainSubjects = @()
  try {
    $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain
    $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
    $null = $chain.Build($cert)
    foreach ($el in $chain.ChainElements) {
      $chainSubjects += $el.Certificate.Subject
    }
  } catch {}

  $cn = $cert.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
  $cipher = "$($ssl.CipherAlgorithm) ($($ssl.CipherStrength)-bit)"
  $res = [ordered]@{
    valid               = ($script:policyErr -eq '' -and $daysRem -ge 0)
    expired             = ($daysRem -lt 0)
    expiring_soon       = ($daysRem -ge 0 -and $daysRem -le 30)
    days_remaining      = $daysRem
    subject             = $cert.Subject
    common_name         = $cn
    issuer              = $cert.Issuer
    not_before          = $notBeforeUtc.ToString('yyyy-MM-dd HH:mm:ss UTC')
    not_after           = $notAfterUtc.ToString('yyyy-MM-dd HH:mm:ss UTC')
    serial_number       = $cert.SerialNumber
    sha256_fingerprint  = $sha256Hex
    sha1_fingerprint    = $cert.Thumbprint
    signature_algorithm = $cert.SignatureAlgorithm.FriendlyName
    tls_protocol        = $ssl.SslProtocol.ToString()
    cipher_suite        = $cipher
    san_list            = $sanList
    chain_subjects      = $chainSubjects
    validation_error    = if ($script:policyErr) { $script:policyErr } else { $null }
  }
  $res | ConvertTo-Json -Compress -Depth 4
} finally {
  $ssl.Dispose()
  $tcp.Close()
}
"#;
            std::process::Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    ps_script,
                ])
                .env("AITERMINAL_SSL_HOST", &host_clone)
                .env("AITERMINAL_SSL_PORT", port.to_string())
                .env("AITERMINAL_SSL_TIMEOUT", timeout_clamped.to_string())
                .creation_flags(CREATE_NO_WINDOW)
                .output()
        })
        .await
        .map_err(|e| format!("SSL inspection task failed: {}", e))?
        .map_err(|e| format!("Failed launching PowerShell TLS inspector: {}", e))?;

        let latency_ms = start.elapsed().as_millis() as u64;
        if !output.status.success() {
            let err_txt = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Ok(SslCertInfo {
                host,
                port,
                valid: false,
                expired: false,
                expiring_soon: false,
                days_remaining: 0,
                subject: String::new(),
                common_name: String::new(),
                issuer: String::new(),
                not_before: String::new(),
                not_after: String::new(),
                serial_number: String::new(),
                sha256_fingerprint: String::new(),
                sha1_fingerprint: String::new(),
                signature_algorithm: String::new(),
                tls_protocol: String::new(),
                cipher_suite: String::new(),
                san_list: Vec::new(),
                chain_subjects: Vec::new(),
                validation_error: None,
                latency_ms,
                error: Some(if err_txt.is_empty() {
                    "TLS handshake failed".to_string()
                } else {
                    err_txt.lines().next().unwrap_or(&err_txt).to_string()
                }),
            });
        }

        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let json_start = stdout.find('{').unwrap_or(0);
        let v: serde_json::Value = serde_json::from_str(&stdout[json_start..])
            .map_err(|e| format!("Failed parsing TLS certificate output: {}", e))?;

        let str_arr = |k: &str| -> Vec<String> {
            match v.get(k) {
                Some(serde_json::Value::Array(arr)) => arr
                    .iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect(),
                Some(serde_json::Value::String(s)) if !s.is_empty() => vec![s.clone()],
                _ => Vec::new(),
            }
        };

        Ok(SslCertInfo {
            host,
            port,
            valid: v.get("valid").and_then(|x| x.as_bool()).unwrap_or(false),
            expired: v.get("expired").and_then(|x| x.as_bool()).unwrap_or(false),
            expiring_soon: v.get("expiring_soon").and_then(|x| x.as_bool()).unwrap_or(false),
            days_remaining: v.get("days_remaining").and_then(|x| x.as_i64()).unwrap_or(0),
            subject: v.get("subject").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            common_name: v.get("common_name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            issuer: v.get("issuer").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            not_before: v.get("not_before").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            not_after: v.get("not_after").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            serial_number: v.get("serial_number").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            sha256_fingerprint: v
                .get("sha256_fingerprint")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            sha1_fingerprint: format_colon_hex(
                v.get("sha1_fingerprint").and_then(|x| x.as_str()).unwrap_or(""),
            ),
            signature_algorithm: v
                .get("signature_algorithm")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            tls_protocol: v.get("tls_protocol").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            cipher_suite: v.get("cipher_suite").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            san_list: str_arr("san_list"),
            chain_subjects: str_arr("chain_subjects"),
            validation_error: v
                .get("validation_error")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            latency_ms,
            error: None,
        })
    }

    #[cfg(not(target_os = "windows"))]
    {
        let host_clone = host.clone();
        let output = tokio::task::spawn_blocking(move || {
            use std::io::Write;
            use std::process::{Command, Stdio};

            let mut s_client = Command::new("openssl")
                .args([
                    "s_client",
                    "-servername",
                    &host_clone,
                    "-connect",
                    &format!("{}:{}", host_clone, port),
                    "-showcerts",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()?;
            if let Some(mut stdin) = s_client.stdin.take() {
                let _ = stdin.write_all(b"Q\n");
            }
            let out = s_client.wait_with_output()?;
            let stdout_str = String::from_utf8_lossy(&out.stdout).to_string();
            let pem_start = stdout_str.find("-----BEGIN CERTIFICATE-----");
            let pem_end = stdout_str.find("-----END CERTIFICATE-----");
            let pem = match (pem_start, pem_end) {
                (Some(s), Some(e)) if e > s => stdout_str[s..e + "-----END CERTIFICATE-----".len()].to_string(),
                _ => return Ok((stdout_str, String::new(), String::from_utf8_lossy(&out.stderr).to_string())),
            };

            let mut x509 = Command::new("openssl")
                .args([
                    "x509",
                    "-noout",
                    "-subject",
                    "-issuer",
                    "-dates",
                    "-serial",
                    "-fingerprint",
                    "-sha256",
                    "-ext",
                    "subjectAltName",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()?;
            if let Some(mut stdin) = x509.stdin.take() {
                let _ = stdin.write_all(pem.as_bytes());
            }
            let x509_out = x509.wait_with_output()?;
            Ok::<_, std::io::Error>((
                stdout_str,
                String::from_utf8_lossy(&x509_out.stdout).to_string(),
                String::from_utf8_lossy(&out.stderr).to_string(),
            ))
        })
        .await
        .map_err(|e| format!("SSL inspection task failed: {}", e))?
        .map_err(|e| format!("Failed invoking openssl: {}", e))?;

        let latency_ms = start.elapsed().as_millis() as u64;
        let (sclient_out, x509_out, err_out) = output;
        if x509_out.trim().is_empty() {
            return Ok(SslCertInfo {
                host,
                port,
                valid: false,
                expired: false,
                expiring_soon: false,
                days_remaining: 0,
                subject: String::new(),
                common_name: String::new(),
                issuer: String::new(),
                not_before: String::new(),
                not_after: String::new(),
                serial_number: String::new(),
                sha256_fingerprint: String::new(),
                sha1_fingerprint: String::new(),
                signature_algorithm: String::new(),
                tls_protocol: String::new(),
                cipher_suite: String::new(),
                san_list: Vec::new(),
                chain_subjects: Vec::new(),
                validation_error: None,
                latency_ms,
                error: Some(err_out.lines().next().unwrap_or("TLS handshake failed").to_string()),
            });
        }

        let mut subject = String::new();
        let mut issuer = String::new();
        let mut not_before = String::new();
        let mut not_after = String::new();
        let mut serial_number = String::new();
        let mut sha256_fp = String::new();
        let mut san_list = Vec::new();
        for line in x509_out.lines() {
            let l = line.trim();
            if let Some(v) = l.strip_prefix("subject=") {
                subject = v.trim().to_string();
            } else if let Some(v) = l.strip_prefix("issuer=") {
                issuer = v.trim().to_string();
            } else if let Some(v) = l.strip_prefix("notBefore=") {
                not_before = v.trim().to_string();
            } else if let Some(v) = l.strip_prefix("notAfter=") {
                not_after = v.trim().to_string();
            } else if let Some(v) = l.strip_prefix("serial=") {
                serial_number = v.trim().to_string();
            } else if let Some(v) = l.strip_prefix("sha256 Fingerprint=").or_else(|| l.strip_prefix("SHA256 Fingerprint=")) {
                sha256_fp = v.trim().to_string();
            } else if l.contains("DNS:") || l.contains("IP Address:") {
                for tok in l.split(',') {
                    let clean = tok.trim().trim_start_matches("DNS:").trim_start_matches("IP Address:").trim();
                    if !clean.is_empty() {
                        san_list.push(clean.to_string());
                    }
                }
            }
        }
        let mut tls_protocol = String::new();
        let mut cipher_suite = String::new();
        let mut verify_ok = false;
        for line in sclient_out.lines() {
            let l = line.trim();
            if let Some(v) = l.strip_prefix("Protocol  :") {
                tls_protocol = v.trim().to_string();
            } else if let Some(v) = l.strip_prefix("Cipher    :") {
                cipher_suite = v.trim().to_string();
            } else if l.starts_with("Verify return code: 0 ") {
                verify_ok = true;
            }
        }
        let common_name = subject
            .split(',')
            .find_map(|p| p.trim().strip_prefix("CN =").or_else(|| p.trim().strip_prefix("CN=")))
            .unwrap_or("")
            .trim()
            .to_string();

        let days_remaining = chrono::NaiveDateTime::parse_from_str(
            not_after.trim_end_matches(" GMT").trim(),
            "%b %e %H:%M:%S %Y",
        )
        .map(|dt| (dt.and_utc() - chrono::Utc::now()).num_days())
        .unwrap_or(0);

        Ok(SslCertInfo {
            host,
            port,
            valid: verify_ok && days_remaining >= 0,
            expired: days_remaining < 0,
            expiring_soon: (0..=30).contains(&days_remaining),
            days_remaining,
            subject,
            common_name,
            issuer,
            not_before,
            not_after,
            serial_number,
            sha256_fingerprint: sha256_fp,
            sha1_fingerprint: String::new(),
            signature_algorithm: String::new(),
            tls_protocol,
            cipher_suite,
            san_list,
            chain_subjects: Vec::new(),
            validation_error: if verify_ok { None } else { Some("Certificate chain verification failed".to_string()) },
            latency_ms,
            error: None,
        })
    }
}

fn parse_iso_days_remaining(date_str: &str) -> Option<i64> {
    let trimmed = date_str.trim();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return Some((dt.with_timezone(&chrono::Utc) - chrono::Utc::now()).num_days());
    }
    let normalized = trimmed.replace(' ', "T");
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&normalized) {
        return Some((dt.with_timezone(&chrono::Utc) - chrono::Utc::now()).num_days());
    }
    for fmt in ["%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d"] {
        if let Ok(ndt) = chrono::NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Some((ndt.and_utc() - chrono::Utc::now()).num_days());
        }
        if let Ok(nd) = chrono::NaiveDate::parse_from_str(trimmed, fmt) {
            if let Some(ndt) = nd.and_hms_opt(0, 0, 0) {
                return Some((ndt.and_utc() - chrono::Utc::now()).num_days());
            }
        }
    }
    None
}

async fn query_doh_records(client: &reqwest::Client, domain: &str) -> Vec<DnsRecordEntry> {
    const RECORD_TYPES: &[(&str, u16)] = &[
        ("A", 1),
        ("AAAA", 28),
        ("CNAME", 5),
        ("MX", 15),
        ("TXT", 16),
        ("NS", 2),
        ("SOA", 6),
    ];

    let mut handles = Vec::new();
    for &(rtype, rcode) in RECORD_TYPES {
        let cli = client.clone();
        let dom = domain.to_string();
        handles.push(tokio::spawn(async move {
            let endpoints = [
                format!("https://dns.alidns.com/resolve?name={}&type={}", dom, rtype),
                format!("https://cloudflare-dns.com/dns-query?name={}&type={}", dom, rtype),
                format!("https://dns.google/resolve?name={}&type={}", dom, rtype),
            ];
            for url in endpoints {
                let req = cli.get(&url).header("Accept", "application/dns-json");
                if let Ok(resp) = req.send().await {
                    if resp.status().is_success() {
                        if let Ok(json) = resp.json::<serde_json::Value>().await {
                            let mut out = Vec::new();
                            if let Some(answers) = json.get("Answer").and_then(|a| a.as_array()) {
                                for ans in answers {
                                    let ans_type = ans.get("type").and_then(|t| t.as_u64()).unwrap_or(0) as u16;
                                    let data = ans.get("data").and_then(|d| d.as_str()).unwrap_or("").trim();
                                    let ttl = ans.get("TTL").and_then(|t| t.as_u64()).map(|t| t as u32);
                                    if ans_type == rcode && !data.is_empty() {
                                        out.push(DnsRecordEntry {
                                            record_type: rtype.to_string(),
                                            value: data.trim_end_matches('.').to_string(),
                                            ttl,
                                        });
                                    }
                                }
                            }
                            return out;
                        }
                    }
                }
            }
            Vec::new()
        }));
    }

    let mut records = Vec::new();
    for h in handles {
        if let Ok(mut part) = h.await {
            records.append(&mut part);
        }
    }

    // Fallback to local OS DNS resolver if DoH did not return A/AAAA (e.g., intranet domains)
    if !records.iter().any(|r| r.record_type == "A" || r.record_type == "AAAA") {
        if let Ok(addrs) = tokio::net::lookup_host(format!("{}:0", domain)).await {
            for addr in addrs {
                let (rtype, val) = match addr.ip() {
                    IpAddr::V4(v4) => ("A", v4.to_string()),
                    IpAddr::V6(v6) => ("AAAA", v6.to_string()),
                };
                if !records.iter().any(|r| r.record_type == rtype && r.value == val) {
                    records.push(DnsRecordEntry {
                        record_type: rtype.to_string(),
                        value: val,
                        ttl: None,
                    });
                }
            }
        }
    }
    records
}

async fn tcp_whois_query(server: &str, query: &str) -> Result<String, String> {
    let addr_str = if server.contains(':') {
        server.to_string()
    } else {
        format!("{}:43", server)
    };
    let mut stream = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(&addr_str))
        .await
        .map_err(|_| format!("WHOIS server {} timed out", server))?
        .map_err(|e| format!("WHOIS connect {} failed: {}", server, e))?;
    let payload = format!("{}\r\n", query);
    stream
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("WHOIS write failed: {}", e))?;
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut buf)).await;
    Ok(String::from_utf8_lossy(&buf).to_string())
}

fn default_whois_server_for_tld(tld: &str) -> Option<&'static str> {
    match tld {
        "com" | "net" => Some("whois.verisign-grs.com"),
        "org" => Some("whois.pir.org"),
        "cn" => Some("whois.cnnic.cn"),
        "io" => Some("whois.nic.io"),
        "ai" => Some("whois.nic.ai"),
        "dev" | "app" | "page" => Some("whois.nic.google"),
        "me" => Some("whois.nic.me"),
        "co" => Some("whois.nic.co"),
        "xyz" => Some("whois.nic.xyz"),
        "top" => Some("whois.nic.top"),
        "cc" => Some("ccwhois.verisign-grs.com"),
        "tv" => Some("tvwhois.verisign-grs.com"),
        "uk" => Some("whois.nic.uk"),
        "jp" => Some("whois.jprs.jp"),
        "de" => Some("whois.denic.de"),
        "hk" => Some("whois.hkirc.hk"),
        "tw" => Some("whois.twnic.net.tw"),
        _ => None,
    }
}

pub async fn query_domain_info(domain_input: String) -> Result<DomainInfoResult, String> {
    let (host, _) = parse_host_and_port(&domain_input, 443)?;
    let domain = host.to_lowercase();
    let root_domain = extract_root_domain(&domain);
    let start = Instant::now();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .user_agent("AITerminal-NetOps/1.0")
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let dns_fut = query_doh_records(&client, &domain);

    let rdap_client = client.clone();
    let root_for_whois = root_domain.clone();
    let whois_fut = async move {
        // Attempt 1: Modern RDAP (JSON WHOIS via IANA bootstrap)
        let rdap_url = format!("https://rdap.org/domain/{}", root_for_whois);
        if let Ok(resp) = rdap_client
            .get(&rdap_url)
            .header("Accept", "application/rdap+json, application/json")
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    let mut registrar: Option<String> = None;
                    if let Some(entities) = json.get("entities").and_then(|e| e.as_array()) {
                        for ent in entities {
                            let is_reg = ent
                                .get("roles")
                                .and_then(|r| r.as_array())
                                .map(|arr| arr.iter().any(|x| x.as_str() == Some("registrar")))
                                .unwrap_or(false);
                            if is_reg {
                                if let Some(vcard) = ent.get("vcardArray").and_then(|v| v.as_array()) {
                                    if let Some(props) = vcard.get(1).and_then(|p| p.as_array()) {
                                        for p in props {
                                            if p.get(0).and_then(|k| k.as_str()) == Some("fn") {
                                                if let Some(name) = p.get(3).and_then(|n| n.as_str()) {
                                                    if !name.trim().is_empty() {
                                                        registrar = Some(name.trim().to_string());
                                                        break;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                if registrar.is_none() {
                                    registrar = ent
                                        .get("handle")
                                        .and_then(|h| h.as_str())
                                        .map(str::to_string);
                                }
                            }
                        }
                    }

                    let mut created_date = None;
                    let mut updated_date = None;
                    let mut expiry_date = None;
                    if let Some(events) = json.get("events").and_then(|e| e.as_array()) {
                        for ev in events {
                            let action = ev.get("eventAction").and_then(|a| a.as_str()).unwrap_or("");
                            let date = ev.get("eventDate").and_then(|d| d.as_str()).map(str::to_string);
                            match action {
                                "registration" => created_date = date,
                                "last changed" | "last update of RDAP database" if updated_date.is_none() => {
                                    updated_date = date
                                }
                                "expiration" => expiry_date = date,
                                _ => {}
                            }
                        }
                    }

                    let statuses: Vec<String> = json
                        .get("status")
                        .and_then(|s| s.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|x| x.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default();

                    let nameservers: Vec<String> = json
                        .get("nameservers")
                        .and_then(|ns| ns.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|x| x.get("ldhName").and_then(|n| n.as_str()).map(|s| s.to_lowercase()))
                                .collect()
                        })
                        .unwrap_or_default();

                    let dnssec = json
                        .get("secureDNS")
                        .and_then(|s| s.get("delegationSigned"))
                        .and_then(|b| b.as_bool())
                        .map(|signed| if signed { "signedDelegation".to_string() } else { "unsigned".to_string() });

                    let days_until_expiry = expiry_date.as_deref().and_then(parse_iso_days_remaining);

                    return (
                        "RDAP".to_string(),
                        registrar,
                        created_date,
                        updated_date,
                        expiry_date,
                        days_until_expiry,
                        statuses,
                        nameservers,
                        dnssec,
                        None,
                        None,
                    );
                }
            }
        }

        // Attempt 2: Classic TCP Port 43 WHOIS fallback
        let tld = root_for_whois.rsplit('.').next().unwrap_or("");
        let mut whois_server = default_whois_server_for_tld(tld).map(str::to_string);
        if whois_server.is_none() {
            if let Ok(iana) = tcp_whois_query("whois.iana.org", &root_for_whois).await {
                for line in iana.lines() {
                    let lower = line.to_lowercase();
                    if lower.starts_with("refer:") || lower.starts_with("whois:") {
                        if let Some((_, val)) = line.split_once(':') {
                            let srv = val.trim();
                            if !srv.is_empty() {
                                whois_server = Some(srv.to_string());
                                break;
                            }
                        }
                    }
                }
            }
        }

        let Some(srv) = whois_server else {
            return (
                "DNS".to_string(),
                None,
                None,
                None,
                None,
                None,
                Vec::new(),
                Vec::new(),
                None,
                None,
                Some("RDAP/WHOIS server unavailable for this domain".to_string()),
            );
        };

        match tcp_whois_query(&srv, &root_for_whois).await {
            Ok(raw) => {
                let mut registrar = None;
                let mut created_date = None;
                let mut updated_date = None;
                let mut expiry_date = None;
                let mut statuses = Vec::new();
                let mut nameservers = Vec::new();
                let mut dnssec = None;

                for line in raw.lines() {
                    let trimmed = line.trim();
                    if trimmed.is_empty() || trimmed.starts_with('%') || trimmed.starts_with('#') {
                        continue;
                    }
                    let Some((k, v)) = trimmed.split_once(':') else {
                        continue;
                    };
                    let kl = k.trim().to_lowercase();
                    let val = v.trim();
                    if val.is_empty() {
                        continue;
                    }
                    if (kl == "registrar" || kl == "sponsoring registrar") && registrar.is_none() {
                        registrar = Some(val.to_string());
                    } else if (kl.contains("creation date") || kl.contains("registration time") || kl == "created")
                        && created_date.is_none()
                    {
                        created_date = Some(val.to_string());
                    } else if (kl.contains("updated date") || kl.contains("last modified")) && updated_date.is_none() {
                        updated_date = Some(val.to_string());
                    } else if (kl.contains("expiry date") || kl.contains("expiration time") || kl.contains("expiration date"))
                        && expiry_date.is_none()
                    {
                        expiry_date = Some(val.to_string());
                    } else if kl == "domain status" || kl == "status" {
                        let clean_status = val.split_whitespace().next().unwrap_or(val).to_string();
                        if !statuses.contains(&clean_status) {
                            statuses.push(clean_status);
                        }
                    } else if kl == "name server" || kl == "nserver" {
                        let ns = val.split_whitespace().next().unwrap_or(val).to_lowercase();
                        if !nameservers.contains(&ns) {
                            nameservers.push(ns);
                        }
                    } else if kl == "dnssec" && dnssec.is_none() {
                        dnssec = Some(val.to_string());
                    }
                }
                let days_until_expiry = expiry_date.as_deref().and_then(parse_iso_days_remaining);
                let trimmed_raw = if raw.len() > 4096 {
                    format!("{}...", &raw[..4096])
                } else {
                    raw
                };
                (
                    format!("WHOIS ({})", srv),
                    registrar,
                    created_date,
                    updated_date,
                    expiry_date,
                    days_until_expiry,
                    statuses,
                    nameservers,
                    dnssec,
                    Some(trimmed_raw),
                    None,
                )
            }
            Err(e) => (
                "DNS".to_string(),
                None,
                None,
                None,
                None,
                None,
                Vec::new(),
                Vec::new(),
                None,
                None,
                Some(e),
            ),
        }
    };

    let (dns_records, whois_tuple) = tokio::join!(dns_fut, whois_fut);
    let (
        source,
        registrar,
        created_date,
        updated_date,
        expiry_date,
        days_until_expiry,
        statuses,
        mut nameservers,
        dnssec,
        raw_whois,
        whois_error,
    ) = whois_tuple;

    // Backfill nameservers from NS DNS records if WHOIS omitted them
    if nameservers.is_empty() {
        for r in &dns_records {
            if r.record_type == "NS" && !nameservers.contains(&r.value) {
                nameservers.push(r.value.clone());
            }
        }
    }

    Ok(DomainInfoResult {
        domain,
        root_domain,
        latency_ms: start.elapsed().as_millis() as u64,
        source,
        registrar,
        created_date,
        updated_date,
        expiry_date,
        days_until_expiry,
        statuses,
        nameservers,
        dnssec,
        dns_records,
        raw_whois,
        whois_error,
    })
}

#[tauri::command]
pub async fn toolbox_http_check(
    url: String,
    timeout_ms: Option<u64>,
) -> Result<HttpCheckResult, String> {
    http_endpoint_check(url, timeout_ms.unwrap_or(5000)).await
}

#[tauri::command]
pub async fn toolbox_inspect_ssl_cert(
    host: String,
    port: Option<u16>,
    timeout_ms: Option<u64>,
) -> Result<SslCertInfo, String> {
    inspect_ssl_certificate(host, port, timeout_ms.unwrap_or(6000)).await
}

#[tauri::command]
pub async fn toolbox_domain_info(domain: String) -> Result<DomainInfoResult, String> {
    query_domain_info(domain).await
}
