use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub transport: String, // "stdio" | "http"
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolInfo {
    pub server_id: String,
    pub server_name: String,
    pub name: String,
    pub qualified_name: String,
    pub description: String,
    pub input_schema: serde_json::Value,
}

pub fn sanitize_mcp_slug(s: &str) -> String {
    let slug: String = s
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
        .collect();
    let trimmed = slug.trim_matches('_');
    if trimmed.is_empty() {
        "srv".to_string()
    } else {
        trimmed.chars().take(20).collect()
    }
}

// ============================================================================
// Part 1: Persistent Outbound `stdio` MCP Client Pool + Streamable HTTP Client
// ============================================================================

struct PersistentStdioClient {
    child: Child,
    stdin: ChildStdin,
    rx: mpsc::Receiver<serde_json::Value>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    next_id: u64,
}

fn format_stderr_tail(stderr_tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    let guard = stderr_tail.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_empty() {
        return String::new();
    }
    let joined: String = guard.iter().cloned().collect::<Vec<_>>().join("\n");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let max_chars = 1600;
    if trimmed.chars().count() > max_chars {
        let tail: String = trimmed
            .chars()
            .rev()
            .take(max_chars)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        format!("\n[stderr] ...{}", tail)
    } else {
        format!("\n[stderr] {}", trimmed)
    }
}

fn append_stderr_line(stderr_tail: &Arc<Mutex<VecDeque<String>>>, line: String) {
    let mut guard = stderr_tail.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= 30 {
        guard.pop_front();
    }
    guard.push_back(line);
}

impl Drop for PersistentStdioClient {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn stdio_pool() -> &'static Mutex<HashMap<String, Arc<Mutex<PersistentStdioClient>>>> {
    static POOL: OnceLock<Mutex<HashMap<String, Arc<Mutex<PersistentStdioClient>>>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Terminates and reaps all pooled external `stdio` MCP server child processes on application exit.
pub fn close_all_stdio_clients() {
    let mut pool = stdio_pool().lock().unwrap_or_else(|e| e.into_inner());
    pool.clear();
}

fn build_server_pool_key(server: &McpServerConfig) -> String {
    let mut env_pairs: Vec<String> = server
        .env
        .iter()
        .map(|(k, v)| format!("{}={}", k, v))
        .collect();
    env_pairs.sort();
    format!(
        "{}|{}|{}|{}",
        server.id,
        server.command.as_deref().unwrap_or(""),
        server.args.join("\u{1f}"),
        env_pairs.join("\u{1f}")
    )
}

fn spawn_stdio_mcp_client(server: &McpServerConfig) -> Result<PersistentStdioClient, String> {
    let bin = server
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("MCP server '{}' is missing `command`", server.name))?;

    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        if bin.eq_ignore_ascii_case("npx")
            || bin.eq_ignore_ascii_case("npm")
            || bin.eq_ignore_ascii_case("pnpm")
            || bin.eq_ignore_ascii_case("uvx")
            || bin.ends_with(".cmd")
            || bin.ends_with(".bat")
        {
            let mut c = Command::new("cmd.exe");
            c.arg("/c").arg(bin);
            for a in &server.args {
                c.arg(a);
            }
            c.creation_flags(CREATE_NO_WINDOW);
            c
        } else {
            let mut c = Command::new(bin);
            for a in &server.args {
                c.arg(a);
            }
            c.creation_flags(CREATE_NO_WINDOW);
            c
        }
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new(bin);
        for a in &server.args {
            c.arg(a);
        }
        c
    };

    for (k, v) in &server.env {
        if !k.trim().is_empty() {
            cmd.env(k.trim(), v);
        }
    }

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed spawning MCP server '{}' ({}): {}", server.name, bin, e))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed opening MCP stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed opening MCP stdout".to_string())?;
    let stderr = child.stderr.take();

    let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::with_capacity(32)));
    if let Some(err_stream) = stderr {
        let tail_ref = Arc::clone(&stderr_tail);
        std::thread::spawn(move || {
            let reader = BufReader::new(err_stream);
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    append_stderr_line(&tail_ref, trimmed.chars().take(400).collect());
                }
            }
        });
    }

    let (tx, rx) = mpsc::channel::<serde_json::Value>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() || !trimmed.starts_with('{') {
                continue;
            }
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) {
                if tx.send(json).is_err() {
                    break;
                }
            }
        }
    });

    let (init_req, initialized_notif) = init_handshake_messages();
    let init_line = serde_json::to_string(&init_req).unwrap_or_default();
    if let Err(e) = writeln!(stdin, "{}", init_line).and_then(|_| stdin.flush()) {
        std::thread::sleep(Duration::from_millis(120));
        let _ = child.kill();
        let _ = child.wait();
        let err_tail = format_stderr_tail(&stderr_tail);
        return Err(format!(
            "Failed writing initialize to MCP server '{}': {}{}",
            server.name, e, err_tail
        ));
    }

    // Allow up to 30 seconds for first-time npx / uvx cold package downloads
    let deadline = std::time::Instant::now() + Duration::from_millis(30_000);
    let mut initialized = false;
    let mut disconnected = false;
    while std::time::Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(std::time::Instant::now());
        match rx.recv_timeout(rem.min(Duration::from_millis(250))) {
            Ok(msg) if msg.get("id").and_then(|v| v.as_u64()) == Some(1) => {
                initialized = true;
                break;
            }
            Ok(_) => continue,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if child.try_wait().ok().flatten().is_some() {
                    disconnected = true;
                    break;
                }
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                disconnected = true;
                break;
            }
        }
    }

    if !initialized {
        std::thread::sleep(Duration::from_millis(120));
        let exit_info = child
            .try_wait()
            .ok()
            .flatten()
            .map(|s| format!(" (exit: {})", s))
            .unwrap_or_default();
        let _ = child.kill();
        let _ = child.wait();
        let err_tail = format_stderr_tail(&stderr_tail);
        if disconnected {
            return Err(format!(
                "MCP server '{}' exited before initialize handshake completed{}{}",
                server.name, exit_info, err_tail
            ));
        }
        return Err(format!(
            "MCP server '{}' timed out waiting for initialize handshake (30s){}{}",
            server.name, exit_info, err_tail
        ));
    }

    let notif_line = serde_json::to_string(&initialized_notif).unwrap_or_default();
    let _ = writeln!(stdin, "{}", notif_line).and_then(|_| stdin.flush());

    Ok(PersistentStdioClient {
        child,
        stdin,
        rx,
        stderr_tail,
        next_id: 2,
    })
}

/// Sends a JSON-RPC 2.0 request to a pooled persistent `stdio` MCP process,
/// automatically respawning once if the child process exited or broke its pipe.
fn call_pooled_stdio_mcp(
    server: &McpServerConfig,
    method: &str,
    params: serde_json::Value,
    timeout_ms: u64,
) -> Result<serde_json::Value, String> {
    let pool_key = build_server_pool_key(server);

    for attempt in 0..2 {
        let client_arc = {
            let mut guard = stdio_pool().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(&pool_key).cloned() {
                existing
            } else {
                let spawned = spawn_stdio_mcp_client(server)?;
                let arc = Arc::new(Mutex::new(spawned));
                guard.insert(pool_key.clone(), Arc::clone(&arc));
                arc
            }
        };

        let call_result = {
            let mut proc = client_arc.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(status) = proc.child.try_wait().ok().flatten() {
                let err_tail = format_stderr_tail(&proc.stderr_tail);
                Err(format!(
                    "MCP stdio child process exited ({}){}",
                    status, err_tail
                ))
            } else {
                let req_id = proc.next_id;
                proc.next_id += 1;
                while proc.rx.try_recv().is_ok() {}
                let req = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": method,
                    "params": params
                });
                let serialized = serde_json::to_string(&req).unwrap_or_default();
                if let Err(e) = writeln!(proc.stdin, "{}", serialized).and_then(|_| proc.stdin.flush()) {
                    let err_tail = format_stderr_tail(&proc.stderr_tail);
                    Err(format!(
                        "Failed writing to MCP server '{}': {}{}",
                        server.name, e, err_tail
                    ))
                } else {
                    let deadline =
                        std::time::Instant::now() + Duration::from_millis(timeout_ms.max(2000));
                    let mut found: Option<serde_json::Value> = None;
                    let mut disconnected = false;
                    while std::time::Instant::now() < deadline {
                        let rem = deadline.saturating_duration_since(std::time::Instant::now());
                        match proc.rx.recv_timeout(rem.min(Duration::from_millis(250))) {
                            Ok(msg) if msg.get("id").and_then(|v| v.as_u64()) == Some(req_id) => {
                                found = Some(msg);
                                break;
                            }
                            Ok(_) => continue,
                            Err(mpsc::RecvTimeoutError::Timeout) => {
                                if proc.child.try_wait().ok().flatten().is_some() {
                                    disconnected = true;
                                    break;
                                }
                                continue;
                            }
                            Err(mpsc::RecvTimeoutError::Disconnected) => {
                                disconnected = true;
                                break;
                            }
                        }
                    }
                    found.ok_or_else(|| {
                        std::thread::sleep(Duration::from_millis(80));
                        let err_tail = format_stderr_tail(&proc.stderr_tail);
                        if disconnected {
                            format!(
                                "MCP server '{}' exited unexpectedly during '{}'{}",
                                server.name, method, err_tail
                            )
                        } else {
                            format!(
                                "MCP server '{}' timed out ({} ms){}",
                                server.name, timeout_ms, err_tail
                            )
                        }
                    })
                }
            }
        };

        match call_result {
            Ok(resp) => return Ok(resp),
            Err(err) => {
                // Evict dead/broken instance from pool before retry
                if let Ok(mut guard) = stdio_pool().lock() {
                    guard.remove(&pool_key);
                }
                if attempt == 1 {
                    return Err(err);
                }
            }
        }
    }

    Err(format!("MCP stdio call to '{}' failed", server.name))
}

/// Executes a JSON-RPC 2.0 request against an HTTP Streamable MCP endpoint,
/// returning the parsed JSON response and any `Mcp-Session-Id` header issued by the server.
async fn run_http_mcp_request(
    server: &McpServerConfig,
    payload: serde_json::Value,
    timeout_ms: u64,
    session_id: Option<&str>,
) -> Result<(serde_json::Value, Option<String>), String> {
    let url = server
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("MCP server '{}' is missing `url`", server.name))?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.max(2000)))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let mut req = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream");

    if let Some(sid) = session_id {
        if !sid.trim().is_empty() {
            req = req.header("Mcp-Session-Id", sid.trim());
        }
    }

    for (k, v) in &server.headers {
        if !k.trim().is_empty() {
            req = req.header(k.trim(), v.trim());
        }
    }

    let resp = req
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("MCP HTTP request to {} failed: {}", url, e))?;

    let status = resp.status();
    let returned_session_id = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading MCP HTTP response: {}", e))?;

    if !status.is_success() {
        let snippet: String = body.trim().chars().take(400).collect();
        return Err(format!("MCP HTTP {} returned {}: {}", url, status, snippet));
    }

    if status == reqwest::StatusCode::ACCEPTED || body.trim().is_empty() {
        return Ok((
            serde_json::json!({ "jsonrpc": "2.0", "result": {} }),
            returned_session_id,
        ));
    }

    // Handle both application/json and SSE `data: {...}` responses per MCP Streamable HTTP spec
    let trimmed = body.trim();
    if trimmed.starts_with('{') {
        let parsed = serde_json::from_str(trimmed)
            .map_err(|e| format!("Invalid MCP JSON response: {}", e))?;
        return Ok((parsed, returned_session_id));
    }
    for line in trimmed.lines().rev() {
        if let Some(data) = line.trim().strip_prefix("data:") {
            let d = data.trim();
            if d.starts_with('{') {
                if let Ok(j) = serde_json::from_str::<serde_json::Value>(d) {
                    return Ok((j, returned_session_id));
                }
            }
        }
    }
    let snippet: String = trimmed.chars().take(240).collect();
    Err(format!(
        "Unrecognized MCP response payload from {}: {}",
        url, snippet
    ))
}

async fn init_http_mcp_session(server: &McpServerConfig) -> Result<Option<String>, String> {
    let (init_req, initialized_notif) = init_handshake_messages();
    let (init_resp, session_id) = run_http_mcp_request(server, init_req, 8000, None).await?;
    if let Some(err_obj) = init_resp.get("error") {
        return Err(format!("MCP initialize error: {}", err_obj));
    }
    // Best-effort initialized notification per Streamable HTTP spec
    let _ = run_http_mcp_request(server, initialized_notif, 4000, session_id.as_deref()).await;
    Ok(session_id)
}

fn init_handshake_messages() -> (serde_json::Value, serde_json::Value) {
    let init_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {
                "name": "Atermio",
                "version": env!("CARGO_PKG_VERSION")
            }
        }
    });
    let initialized_notif = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    });
    (init_req, initialized_notif)
}

/// Discovers tools exposed by a single MCP server (`tools/list`).
pub async fn discover_server_tools(server: &McpServerConfig) -> Result<Vec<McpToolInfo>, String> {
    let resp_json = if server.transport == "http" {
        let session_id = init_http_mcp_session(server).await?;
        let list_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        });
        let (resp, _) =
            run_http_mcp_request(server, list_req, 10_000, session_id.as_deref()).await?;
        resp
    } else {
        let srv_clone = server.clone();
        tokio::task::spawn_blocking(move || {
            call_pooled_stdio_mcp(&srv_clone, "tools/list", serde_json::json!({}), 12_000)
        })
        .await
        .map_err(|e| format!("MCP discovery join error: {}", e))??
    };

    if let Some(err_obj) = resp_json.get("error") {
        return Err(format!("MCP tools/list error: {}", err_obj));
    }

    let slug = sanitize_mcp_slug(&server.name);
    let mut out = Vec::new();
    if let Some(arr) = resp_json["result"]["tools"].as_array() {
        for item in arr {
            let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
            if name.is_empty() {
                continue;
            }
            let desc = item
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("External MCP tool")
                .to_string();
            let schema = item
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));
            out.push(McpToolInfo {
                server_id: server.id.clone(),
                server_name: server.name.clone(),
                name: name.to_string(),
                qualified_name: format!("mcp__{}__{}", slug, name),
                description: format!("[MCP: {}] {}", server.name, desc),
                input_schema: schema,
            });
        }
    }
    Ok(out)
}

/// Invokes a tool (`tools/call`) on the specified MCP server.
pub async fn invoke_server_tool(
    server: &McpServerConfig,
    tool_name: &str,
    arguments: serde_json::Value,
) -> Result<String, String> {
    let params = serde_json::json!({
        "name": tool_name,
        "arguments": arguments
    });

    let resp_json = if server.transport == "http" {
        let session_id = init_http_mcp_session(server).await?;
        let call_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": params
        });
        let (resp, _) =
            run_http_mcp_request(server, call_req, 15_000, session_id.as_deref()).await?;
        resp
    } else {
        let srv_clone = server.clone();
        tokio::task::spawn_blocking(move || {
            call_pooled_stdio_mcp(&srv_clone, "tools/call", params, 15_000)
        })
        .await
        .map_err(|e| format!("MCP tool call join error: {}", e))??
    };

    if let Some(err_obj) = resp_json.get("error") {
        return Err(format!("MCP tool error: {}", err_obj));
    }

    if let Some(content_arr) = resp_json["result"]["content"].as_array() {
        let mut texts = Vec::new();
        for c in content_arr {
            if let Some(t) = c.get("text").and_then(|v| v.as_str()) {
                texts.push(t.to_string());
            } else {
                texts.push(c.to_string());
            }
        }
        return Ok(texts.join("\n"));
    }

    Ok(resp_json["result"].to_string())
}

// ============================================================================
// Part 2: Security-Gated Atermio Built-In Inbound MCP Server
// Exposes Atermio sessions, switch CLI help, and Ops Knowledge Base over
// loopback Streamable HTTP (`http://127.0.0.1:<port>/mcp`) to external AI agents
// (Claude Code, Cursor, Windsurf, OpenAI Agents) with Bearer Token auth,
// credential isolation, privacy masking, and 3-tier operator command approval.
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboundMcpConfig {
    pub enabled: bool,
    pub port: u16,
    pub bearer_token: String,
    #[serde(default = "default_true")]
    pub require_auth: bool,
    #[serde(default)]
    pub skip_approval: bool,
    #[serde(default)]
    pub allow_gui_observe: bool,
    #[serde(default)]
    pub allow_gui_control: bool,
    #[serde(default = "default_gui_lease_minutes")]
    pub gui_lease_minutes: i32,
}

fn default_true() -> bool {
    true
}

fn default_gui_lease_minutes() -> i32 {
    5
}

impl Default for InboundMcpConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: 17380,
            bearer_token: String::new(),
            require_auth: true,
            skip_approval: false,
            allow_gui_observe: false,
            allow_gui_control: false,
            gui_lease_minutes: 5,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboundMcpStatus {
    pub running: bool,
    pub endpoint_url: String,
    pub port: u16,
    pub require_auth: bool,
    pub skip_approval: bool,
    pub allow_gui_observe: bool,
    pub allow_gui_control: bool,
    pub gui_lease_minutes: i32,
    pub total_requests: u64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McpWorkspaceSyncPayload {
    #[serde(default)]
    pub sessions: Vec<crate::remote::RemoteSessionConfig>,
    #[serde(default)]
    pub open_session_ids: Vec<String>,
    #[serde(default)]
    pub active_session_id: Option<String>,
    #[serde(default)]
    pub pane_snapshots: HashMap<String, String>,
    #[serde(default)]
    pub approval_mode: Option<String>,
    #[serde(default = "default_true")]
    pub privacy_masking: bool,
    #[serde(default)]
    pub kb_sources: Vec<String>,
    #[serde(default = "default_true")]
    pub kb_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpInboundApprovalRequest {
    pub request_id: String,
    pub session_id: String,
    pub session_name: String,
    pub command: String,
    pub explanation: String,
    pub risk_level: crate::ai::RiskLevel,
    pub risk_reason: Option<String>,
    pub client_hint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpOpenSessionRequest {
    pub request_id: String,
    pub target: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub force_new_tab: bool,
    #[serde(default = "default_true")]
    pub focus: bool,
    #[serde(default)]
    pub allow_graphical: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpGuiControlStateEvent {
    pub session_id: String,
    pub active: bool,
    pub expires_at_ms: u64,
    pub client_hint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpOpenSessionResponse {
    pub session_id: String,
    #[serde(default)]
    pub saved_id: Option<String>,
    pub name: String,
    pub session_type: String,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub already_open: bool,
    #[serde(default = "default_true")]
    pub focused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpCloseSessionRequest {
    pub request_id: String,
    pub target: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpCloseSessionResponse {
    pub session_id: String,
    #[serde(default)]
    pub saved_id: Option<String>,
    pub name: String,
    pub session_type: String,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default = "default_true")]
    pub closed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpOperationRecord {
    pub operation_id: String,
    pub tool: String,
    pub session_id: String,
    pub session_name: String,
    pub target_summary: String,
    pub status: String,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

const MAX_TRACKED_MCP_OPERATIONS: usize = 200;

type OpenSessionWaiterMap = HashMap<String, tokio::sync::oneshot::Sender<Result<McpOpenSessionResponse, String>>>;
type CloseSessionWaiterMap = HashMap<String, tokio::sync::oneshot::Sender<Result<McpCloseSessionResponse, String>>>;

struct InboundServerRuntime {
    config: InboundMcpConfig,
    running: bool,
    shutdown_tx: Option<tokio::sync::watch::Sender<bool>>,
    total_requests: Arc<std::sync::atomic::AtomicU64>,
    last_error: Option<String>,
}

#[derive(Clone)]
pub struct InboundMcpServerManager {
    runtime: Arc<Mutex<InboundServerRuntime>>,
    workspace: Arc<Mutex<McpWorkspaceSyncPayload>>,
    approval_waiters: Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>>,
    open_session_waiters: Arc<Mutex<OpenSessionWaiterMap>>,
    close_session_waiters: Arc<Mutex<CloseSessionWaiterMap>>,
    operations: Arc<Mutex<VecDeque<McpOperationRecord>>>,
    gui_control_leases: Arc<Mutex<HashMap<String, u64>>>,
}

impl Default for InboundMcpServerManager {
    fn default() -> Self {
        Self::new()
    }
}

/// Scrubs credentials, bearer tokens, API keys, and inline password flags before returning
/// terminal context or command output to external MCP clients.
pub fn mask_sensitive_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for line in input.lines() {
        let mut masked_line = line.to_string();
        for key in [
            "password=",
            "passwd=",
            "pwd=",
            "token=",
            "api_key=",
            "apikey=",
            "secret=",
            "authorization: bearer ",
            "bearer ",
        ] {
            let mut k_scan = 0usize;
            loop {
                let lower = masked_line.to_lowercase();
                if k_scan >= lower.len() {
                    break;
                }
                let Some(rel) = lower[k_scan..].find(key) else {
                    break;
                };
                let val_start = k_scan + rel + key.len();
                let tail = &masked_line[val_start..];
                let val_len = tail
                    .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ';' | ',' | '&'))
                    .unwrap_or(tail.len());
                if val_len > 0 && !tail.starts_with("***MASKED***") {
                    masked_line.replace_range(val_start..val_start + val_len, "***MASKED***");
                    k_scan = val_start + "***MASKED***".len();
                } else {
                    k_scan = val_start + val_len.max(1);
                }
            }
        }
        // Mask URL embedded credentials (`scheme://user:pass@`)
        let mut url_scan = 0usize;
        while let Some(rel) = masked_line[url_scan..].find("://") {
            let scheme_end = url_scan + rel;
            let auth_start = scheme_end + 3;
            let auth_end = masked_line[auth_start..]
                .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '\'' | '"' | ';'))
                .map(|p| auth_start + p)
                .unwrap_or(masked_line.len());
            if let Some(at_rel) = masked_line[auth_start..auth_end].find('@') {
                if let Some(colon_rel) = masked_line[auth_start..auth_start + at_rel].find(':') {
                    let pass_start = auth_start + colon_rel + 1;
                    let pass_end = auth_start + at_rel;
                    if pass_start < pass_end && &masked_line[pass_start..pass_end] != "***MASKED***" {
                        masked_line.replace_range(pass_start..pass_end, "***MASKED***");
                        url_scan = pass_start + "***MASKED***".len() + 1;
                        continue;
                    }
                }
            }
            url_scan = auth_start;
        }
        // Mask short MySQL-style `-pSecret` flags (3+ chars)
        let mut p_scan = 0usize;
        while let Some(rel) = masked_line[p_scan..].find("-p") {
            let pos = p_scan + rel;
            let ok_before = pos == 0
                || masked_line[..pos]
                    .chars()
                    .next_back()
                    .map(|c| c.is_whitespace() || matches!(c, ';' | '&' | '|'))
                    .unwrap_or(true);
            let val_start = pos + 2;
            if ok_before && val_start < masked_line.len() {
                let tail = &masked_line[val_start..];
                let val_len = tail
                    .find(|c: char| c.is_whitespace() || matches!(c, ';' | '&' | '|' | '\'' | '"'))
                    .unwrap_or(tail.len());
                if val_len >= 3 && !tail.starts_with("***MASKED***") && !tail.starts_with('-') {
                    masked_line.replace_range(val_start..val_start + val_len, "***MASKED***");
                    p_scan = val_start + "***MASKED***".len();
                    continue;
                }
            }
            p_scan = val_start;
        }
        // Mask sk-..., ghp_..., xoxb-... tokens even when attached after `=` or `:` (e.g. OPENAI=sk-...)
        let tokens: Vec<String> = masked_line
            .split(|c: char| c.is_whitespace() || matches!(c, '=' | ':' | '"' | '\'' | ',' | ';'))
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect();
        for tok in tokens {
            if (tok.starts_with("sk-") || tok.starts_with("ghp_") || tok.starts_with("xoxb-"))
                && tok.len() >= 16
            {
                masked_line = masked_line.replace(&tok, "sk-***MASKED***");
            }
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&masked_line);
    }
    out
}

impl InboundMcpServerManager {
    pub fn new() -> Self {
        Self {
            runtime: Arc::new(Mutex::new(InboundServerRuntime {
                config: InboundMcpConfig::default(),
                running: false,
                shutdown_tx: None,
                total_requests: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                last_error: None,
            })),
            workspace: Arc::new(Mutex::new(McpWorkspaceSyncPayload::default())),
            approval_waiters: Arc::new(Mutex::new(HashMap::new())),
            open_session_waiters: Arc::new(Mutex::new(HashMap::new())),
            close_session_waiters: Arc::new(Mutex::new(HashMap::new())),
            operations: Arc::new(Mutex::new(VecDeque::new())),
            gui_control_leases: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn sync_workspace(&self, payload: McpWorkspaceSyncPayload) {
        let mut ws = self.workspace.lock().unwrap_or_else(|e| e.into_inner());
        *ws = payload;
    }

    pub fn resolve_approval(&self, request_id: &str, approved: bool) -> bool {
        let mut map = self.approval_waiters.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = map.remove(request_id) {
            let _ = tx.send(approved);
            true
        } else {
            false
        }
    }

    pub fn resolve_open_session(
        &self,
        request_id: &str,
        result: Result<McpOpenSessionResponse, String>,
    ) -> bool {
        let mut map = self
            .open_session_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = map.remove(request_id) {
            let _ = tx.send(result);
            true
        } else {
            false
        }
    }

    pub fn resolve_close_session(
        &self,
        request_id: &str,
        result: Result<McpCloseSessionResponse, String>,
    ) -> bool {
        let mut map = self
            .close_session_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = map.remove(request_id) {
            let _ = tx.send(result);
            true
        } else {
            false
        }
    }

    pub fn get_operation(&self, op_id: &str) -> Option<McpOperationRecord> {
        let ops = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        ops.iter().rev().find(|r| r.operation_id == op_id).cloned()
    }

    pub fn upsert_operation(&self, record: McpOperationRecord) {
        let mut ops = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = ops.iter_mut().find(|r| r.operation_id == record.operation_id) {
            *existing = record;
            return;
        }
        ops.push_back(record);
        while ops.len() > MAX_TRACKED_MCP_OPERATIONS {
            ops.pop_front();
        }
    }

    pub fn list_recent_operations(&self, limit: usize) -> Vec<McpOperationRecord> {
        let ops = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        ops.iter().rev().take(limit).cloned().collect()
    }

    pub fn operations_count(&self) -> usize {
        self.operations.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn grant_gui_lease(&self, session_id: &str, minutes: i32) -> u64 {
        let (stored_exp, event_exp) = if minutes < 0 {
            // Unlimited lease until Emergency Stop or tab close; emit 0 so JS avoids setTimeout overflow.
            (u64::MAX, 0u64)
        } else {
            let now = now_epoch_ms();
            let expires = now.saturating_add((minutes as u64).saturating_mul(60_000));
            (expires, expires)
        };
        let mut leases = self
            .gui_control_leases
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        leases.insert(session_id.to_string(), stored_exp);
        event_exp
    }

    pub fn has_active_gui_lease(&self, session_id: &str) -> Option<u64> {
        let now = now_epoch_ms();
        let mut leases = self
            .gui_control_leases
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(&exp) = leases.get(session_id) {
            if exp > now {
                return Some(exp);
            }
            leases.remove(session_id);
        }
        None
    }

    pub fn revoke_gui_lease(&self, session_id: &str) -> bool {
        let mut leases = self
            .gui_control_leases
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        leases.remove(session_id).is_some()
    }

    pub fn revoke_all_gui_leases(&self) -> Vec<String> {
        let mut leases = self
            .gui_control_leases
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        leases.drain().map(|(k, _)| k).collect()
    }

    pub fn active_gui_leases_count(&self) -> usize {
        let now = now_epoch_ms();
        let mut leases = self
            .gui_control_leases
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        leases.retain(|_, exp| *exp > now);
        leases.len()
    }

    /// Signals the local Inbound MCP HTTP server to shut down and unblocks any pending approval waiters.
    pub fn stop(&self) {
        {
            let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = rt.shutdown_tx.take() {
                let _ = tx.send(true);
            }
            rt.running = false;
        }
        let mut waiters = self.approval_waiters.lock().unwrap_or_else(|e| e.into_inner());
        for (_, tx) in waiters.drain() {
            let _ = tx.send(false);
        }
        let mut open_waiters = self
            .open_session_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (_, tx) in open_waiters.drain() {
            let _ = tx.send(Err("Inbound MCP server stopped".to_string()));
        }
        let mut close_waiters = self
            .close_session_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (_, tx) in close_waiters.drain() {
            let _ = tx.send(Err("Inbound MCP server stopped".to_string()));
        }
        let mut leases = self
            .gui_control_leases
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        leases.clear();
    }

    pub fn status(&self) -> InboundMcpStatus {
        let rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        let port = rt.config.port.max(1024);
        InboundMcpStatus {
            running: rt.running,
            endpoint_url: format!("http://127.0.0.1:{}/mcp", port),
            port,
            require_auth: rt.config.require_auth && !rt.config.bearer_token.trim().is_empty(),
            skip_approval: rt.config.skip_approval,
            allow_gui_observe: rt.config.allow_gui_observe,
            allow_gui_control: rt.config.allow_gui_control,
            gui_lease_minutes: rt.config.gui_lease_minutes,
            total_requests: rt
                .total_requests
                .load(std::sync::atomic::Ordering::Relaxed),
            last_error: rt.last_error.clone(),
        }
    }

    pub async fn configure(&self, app: AppHandle, config: InboundMcpConfig) -> Result<InboundMcpStatus, String> {
        // Stop existing listener if running
        {
            let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = rt.shutdown_tx.take() {
                let _ = tx.send(true);
            }
            rt.running = false;
            rt.last_error = None;
            rt.config = config.clone();
        }

        if !config.enabled {
            return Ok(self.status());
        }

        let port = if config.port < 1024 { 17380 } else { config.port };
        let bind_addr = format!("127.0.0.1:{}", port);

        // Give previous listener socket a brief moment to drop if rebinding same port
        tokio::time::sleep(Duration::from_millis(40)).await;

        let listener = match tokio::net::TcpListener::bind(&bind_addr).await {
            Ok(l) => l,
            Err(e) => {
                let err_msg = format!("Failed binding Inbound MCP on {}: {}", bind_addr, e);
                let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
                rt.last_error = Some(err_msg.clone());
                return Err(err_msg);
            }
        };

        let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
        let req_counter = {
            let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.config.port = port;
            rt.running = true;
            rt.shutdown_tx = Some(shutdown_tx);
            Arc::clone(&rt.total_requests)
        };

        let mgr = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accept_res = listener.accept() => {
                        if let Ok((stream, _peer)) = accept_res {
                            let mgr_conn = mgr.clone();
                            let app_conn = app.clone();
                            let counter_conn = Arc::clone(&req_counter);
                            let cfg_snapshot = {
                                mgr.runtime.lock().unwrap_or_else(|e| e.into_inner()).config.clone()
                            };
                            tauri::async_runtime::spawn(async move {
                                let _ = handle_inbound_http_connection(
                                    stream,
                                    mgr_conn,
                                    app_conn,
                                    cfg_snapshot,
                                    counter_conn,
                                ).await;
                            });
                        }
                    }
                }
            }
        });

        Ok(self.status())
    }
}

fn inbound_tools_catalog() -> serde_json::Value {
    serde_json::json!([
        {
            "name": "list_terminal_sessions",
            "description": "List all configured and active SSH, Local Shell, Serial Console, and Telnet Switch sessions in Atermio (zero credentials exposed).",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "open_terminal_session",
            "description": "Open (or focus an already-open) CLI terminal session tab in Atermio by saved host IP/hostname, session name, session_id, or 'local', establish a persistent stateful Unified Real PTY / device connection, and wait until ready so subsequent stateful commands, interactive REPLs/TUIs, and file transfers work seamlessly.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target saved or open session ID, host IP/hostname, session name, or 'local'."
                    },
                    "host": {
                        "type": "string",
                        "description": "Optional host IP or hostname alias (used if session_id is omitted)."
                    },
                    "name": {
                        "type": "string",
                        "description": "Optional saved session name alias (used if session_id and host are omitted)."
                    },
                    "user": {
                        "type": "string",
                        "description": "Optional username to disambiguate when multiple saved sessions share the same host."
                    },
                    "port": {
                        "type": "integer",
                        "description": "Optional port to disambiguate when multiple saved sessions share the same host."
                    },
                    "force_new_tab": {
                        "type": "boolean",
                        "description": "If true, always open a brand new tab instead of reusing an already-open tab for the same host (default false)."
                    },
                    "focus": {
                        "type": "boolean",
                        "description": "If true (default), bring the opened or reused tab to the foreground in Atermio."
                    },
                    "wait_ready_ms": {
                        "type": "integer",
                        "description": "Maximum milliseconds to wait for the live PTY/device session to finish connecting (default 15000 for remote, 5000 for local; range 500-45000)."
                    }
                }
            }
        },
        {
            "name": "close_terminal_session",
            "description": "Close an open CLI terminal session tab in Atermio and release its backend PTY/SSH/SFTP/device resources (completing the open -> operate -> close lifecycle).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target open session ID, host IP/hostname, or session name. Omit to close the currently active session tab."
                    },
                    "host": {
                        "type": "string",
                        "description": "Optional host IP or hostname alias (used if session_id is omitted)."
                    },
                    "name": {
                        "type": "string",
                        "description": "Optional open session name alias (used if session_id and host are omitted)."
                    },
                    "user": {
                        "type": "string",
                        "description": "Optional username to disambiguate when multiple open tabs share the same host or name."
                    },
                    "port": {
                        "type": "integer",
                        "description": "Optional port to disambiguate when multiple open tabs share the same host or name."
                    }
                }
            }
        },
        {
            "name": "get_mcp_server_policy",
            "description": "Read-only introspection of Atermio Inbound MCP Server security and execution policies: current approval_mode, skip_approval flag, risk approval matrix, privacy_masking_enabled, approval timeout bounds, and session counts.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "get_mcp_operation_status",
            "description": "Inspect the status and cached outcome of a tracked mutating/command operation by `operation_id`, or list recent tracked operations (bounded to last 200) to safely recover after client disconnect or timeout without duplicate execution.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "operation_id": {
                        "type": "string",
                        "description": "Specific operation_id passed to or returned by execute_session_command / write_remote_file / upload_file_to_session / download_file_from_session."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "When operation_id is omitted, maximum number of recent operations to return (default 20, range 1-50)."
                    }
                }
            }
        },
        {
            "name": "read_terminal_context",
            "description": "Read the live terminal screen/stream output snapshot for a specific session_id (or the currently active session tab if omitted), with ANSI stripping and privacy masking.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID from list_terminal_sessions. Omit to read the active foreground session."
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": "Maximum characters to return (default 8000, max 24000)."
                    }
                }
            }
        },
        {
            "name": "execute_session_command",
            "description": "Execute a shell command (Linux/Windows/Container/SQL REPL) or single/multi-line network switch CLI command (Cisco IOS, H3C Comware, Huawei VRP, Ruijie) on an Atermio session. Governed by Atermio's 3-Tier Manual/Safe/Full Command Approval Engine.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name from list_terminal_sessions (works for both open tabs and unopened saved CLI sessions). Omit to target the active session."
                    },
                    "command": {
                        "type": "string",
                        "description": "Command(s) to execute. Multi-line switch configuration blocks execute step-by-step with automatic error stop."
                    },
                    "explanation": {
                        "type": "string",
                        "description": "Concise operational purpose shown to the human operator in the approval & audit card."
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "description": "Maximum milliseconds to wait before returning live terminal state if the command blocks on an interactive prompt (default 30000, range 2000-180000)."
                    },
                    "approval_timeout_ms": {
                        "type": "integer",
                        "description": "Optional shorter operator approval wait timeout in milliseconds (default 180000, range 1000-180000; fails closed as rejected on timeout)."
                    },
                    "operation_id": {
                        "type": "string",
                        "description": "Optional caller-provided idempotency key. Re-submitting a completed operation_id returns the cached outcome instead of re-executing."
                    }
                },
                "required": ["command"]
            }
        },
        {
            "name": "get_terminal_state",
            "description": "Inspect the live Unified Real PTY engine state for a session: active phase (idle/running/native_canvas/alt_screen), nested shell stack (user@host, cwd, os_name, shell_kind), password prompt hint, and live output.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name from list_terminal_sessions. Omit for active session."
                    }
                }
            }
        },
        {
            "name": "start_interactive_command",
            "description": "Start a command on an open Unified Real PTY session and wait up to `wait_ms` (default 2500ms). If it finishes early, returns the completed result; if it enters an interactive prompt, REPL (mysql/psql/redis-cli/python), Alt-Screen (vim/less/htop), NativeCanvas (telnet), or streaming output (ping), returns live state immediately so you can drive it via `write_session_stdin` and `interrupt_session`. Governed by the 3-Tier Command Approval Engine.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name. Omit for active session."
                    },
                    "command": {
                        "type": "string",
                        "description": "Command to start on the live Unified Real PTY."
                    },
                    "wait_ms": {
                        "type": "integer",
                        "description": "Milliseconds to wait for completion before returning live interactive state (default 2500, range 200-30000)."
                    },
                    "explanation": {
                        "type": "string",
                        "description": "Concise operational purpose shown in the approval & audit card."
                    },
                    "approval_timeout_ms": {
                        "type": "integer",
                        "description": "Optional shorter operator approval wait timeout in milliseconds (default 180000, range 1000-180000; fails closed as rejected on timeout)."
                    }
                },
                "required": ["command"]
            }
        },
        {
            "name": "write_session_stdin",
            "description": "Write raw interactive input or keystrokes (e.g. prompt answers, REPL queries, Vim `:q!`, Ctrl+D `\\u0004`, ESC `\\u001b`) to a currently running interactive command on a Unified Real PTY session, wait briefly for output, and return the updated live state. Only permitted while a command/TUI/REPL is actively running.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name. Omit for active session."
                    },
                    "data": {
                        "type": "string",
                        "description": "Raw text or control sequence to send to stdin."
                    },
                    "append_newline": {
                        "type": "boolean",
                        "description": "If true, appends `\\r` after `data` (convenient for line prompts and REPL queries)."
                    },
                    "wait_ms": {
                        "type": "integer",
                        "description": "Milliseconds to wait for output or command completion before returning snapshot (default 600, max 10000)."
                    },
                    "approval_timeout_ms": {
                        "type": "integer",
                        "description": "Optional shorter operator approval wait timeout in milliseconds when risky stdin requires approval (default 180000, range 1000-180000; fails closed)."
                    }
                },
                "required": ["data"]
            }
        },
        {
            "name": "interrupt_session",
            "description": "Send Ctrl+C (SIGINT / `\\x03`) to abort a running command on an active Unified Real PTY session and return the updated live terminal state.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name. Omit for active session."
                    },
                    "wait_ms": {
                        "type": "integer",
                        "description": "Milliseconds to wait for the command to stop (default 800, max 5000)."
                    }
                }
            }
        },
        {
            "name": "list_remote_directory",
            "description": "List files and directories on an SSH (via SFTP/SCP) or Local session (works for both open tabs and unopened saved SSH hosts).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name from list_terminal_sessions. Omit for active session."
                    },
                    "path": {
                        "type": "string",
                        "description": "Directory path to list (default '~')."
                    },
                    "max_entries": {
                        "type": "integer",
                        "description": "Maximum entries to return (default 200, range 1-1000)."
                    }
                }
            }
        },
        {
            "name": "read_remote_file",
            "description": "Read a text/config/log file from an SSH (via SFTP/SCP) or Local session with automatic credential masking when Privacy Masking is enabled.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name. Omit for active session."
                    },
                    "path": {
                        "type": "string",
                        "description": "Path to the file to read (e.g. '/etc/nginx/nginx.conf' or '~/app.log')."
                    },
                    "max_bytes": {
                        "type": "integer",
                        "description": "Maximum bytes to read (default 131072 = 128KB, max 1048576 = 1MB)."
                    }
                },
                "required": ["path"]
            }
        },
        {
            "name": "write_remote_file",
            "description": "Write UTF-8 text content directly to a file on an SSH (via SFTP) or Local session without shell quoting/heredoc issues (up to 2MB). Governed by Atermio's 3-Tier Approval Engine.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name. Omit for active session."
                    },
                    "path": {
                        "type": "string",
                        "description": "Destination file path on the target host."
                    },
                    "content": {
                        "type": "string",
                        "description": "UTF-8 file content to write (max 2MB; for larger or binary files use upload_file_to_session)."
                    },
                    "explanation": {
                        "type": "string",
                        "description": "Concise operational purpose shown in the approval & audit card."
                    },
                    "approval_timeout_ms": {
                        "type": "integer",
                        "description": "Optional shorter operator approval wait timeout in milliseconds (default 180000, range 1000-180000; fails closed)."
                    },
                    "operation_id": {
                        "type": "string",
                        "description": "Optional caller-provided idempotency key. Re-submitting a completed operation_id returns the cached outcome without re-writing."
                    }
                },
                "required": ["path", "content"]
            }
        },
        {
            "name": "upload_file_to_session",
            "description": "Upload a local file (binary, archive, script, config) to an SSH host (via pooled SFTP v3 with automatic SCP fallback) or copy within a Local session. Governed by Atermio's 3-Tier Approval Engine.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name (works for both open tabs and unopened saved SSH hosts). Omit for active session."
                    },
                    "local_path": {
                        "type": "string",
                        "description": "Absolute path of the local file to upload."
                    },
                    "remote_path": {
                        "type": "string",
                        "description": "Destination path on the remote host (if ending with '/', the local filename is appended automatically)."
                    },
                    "explanation": {
                        "type": "string",
                        "description": "Concise operational purpose shown in the approval & audit card."
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "description": "Maximum transfer timeout in milliseconds (default 180000, range 5000-600000)."
                    },
                    "approval_timeout_ms": {
                        "type": "integer",
                        "description": "Optional shorter operator approval wait timeout in milliseconds (default 180000, range 1000-180000; fails closed)."
                    },
                    "operation_id": {
                        "type": "string",
                        "description": "Optional caller-provided idempotency key. Re-submitting a completed operation_id returns the cached outcome without re-uploading."
                    }
                },
                "required": ["local_path", "remote_path"]
            }
        },
        {
            "name": "download_file_from_session",
            "description": "Download a remote file (logs, dumps, configs, archives) from an SSH host (via pooled SFTP v3 with automatic SCP fallback) or copy from a Local session to a local path. Governed by Atermio's 3-Tier Approval Engine.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target session ID, host IP/hostname, or session name (works for both open tabs and unopened saved SSH hosts). Omit for active session."
                    },
                    "remote_path": {
                        "type": "string",
                        "description": "Source file path on the remote host."
                    },
                    "local_path": {
                        "type": "string",
                        "description": "Destination local file path or existing local directory (parent directories are created automatically)."
                    },
                    "explanation": {
                        "type": "string",
                        "description": "Concise operational purpose shown in the approval & audit card."
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "description": "Maximum transfer timeout in milliseconds (default 180000, range 5000-600000)."
                    },
                    "approval_timeout_ms": {
                        "type": "integer",
                        "description": "Optional shorter operator approval wait timeout in milliseconds (default 180000, range 1000-180000; fails closed)."
                    },
                    "operation_id": {
                        "type": "string",
                        "description": "Optional caller-provided idempotency key. Re-submitting a completed operation_id returns the cached outcome without re-downloading."
                    }
                },
                "required": ["remote_path", "local_path"]
            }
        },
        {
            "name": "probe_switch_cli_help",
            "description": "Query real-time context-sensitive '?' CLI help on an active Serial or Telnet network switch/router without submitting a newline.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target Serial or Telnet switch session ID."
                    },
                    "prefix": {
                        "type": "string",
                        "description": "Command prefix before '?' (e.g. '', 'display ', 'show ip ', 'interface ')."
                    }
                },
                "required": ["session_id"]
            }
        },
        {
            "name": "search_ops_knowledge_base",
            "description": "Search Atermio's local DevOps Knowledge Base (Markdown runbooks, network topologies, VLAN plans, SOPs) using BM25 keyword retrieval.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search keywords (hostname, IP subnet, VLAN, service name, error code, SOP topic)."
                    },
                    "top_k": {
                        "type": "integer",
                        "description": "Number of matching sections to return (1-8, default 4)."
                    }
                },
                "required": ["query"]
            }
        },
        {
            "name": "read_ops_knowledge_doc",
            "description": "Read lines from a specific document inside Atermio's local DevOps Knowledge Base.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Document path returned by search_ops_knowledge_base."
                    },
                    "start_line": {
                        "type": "integer",
                        "description": "1-based starting line number (default 1)."
                    },
                    "max_lines": {
                        "type": "integer",
                        "description": "Maximum lines to read (default 120)."
                    }
                },
                "required": ["path"]
            }
        },
        {
            "name": "open_remote_desktop",
            "description": "Open (or focus an already-open) graphical remote desktop session tab (RDP or VNC) in Atermio and wait until connected so subsequent Computer Use screen captures and GUI actions can operate on it. Requires `allow_gui_observe` or `allow_gui_control` enabled in Atermio Inbound MCP settings.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target saved or open RDP/VNC session ID, host IP/hostname, or session name."
                    },
                    "host": {
                        "type": "string",
                        "description": "Optional host IP or hostname alias (used if session_id is omitted)."
                    },
                    "name": {
                        "type": "string",
                        "description": "Optional saved session name alias (used if session_id and host are omitted)."
                    },
                    "user": {
                        "type": "string",
                        "description": "Optional username to disambiguate when multiple sessions share the same host."
                    },
                    "port": {
                        "type": "integer",
                        "description": "Optional port to disambiguate when multiple sessions share the same host."
                    },
                    "force_new_tab": {
                        "type": "boolean",
                        "description": "If true, open a brand new tab instead of reusing an open tab for the same host (default false)."
                    },
                    "focus": {
                        "type": "boolean",
                        "description": "If true (default), bring the opened or reused remote desktop tab to the foreground."
                    },
                    "wait_ready_ms": {
                        "type": "integer",
                        "description": "Maximum milliseconds to wait for RDP/VNC connection readiness (default 20000, range 1000-45000)."
                    }
                }
            }
        },
        {
            "name": "capture_remote_screen",
            "description": "Capture a live screenshot (PNG image content block + coordinate metadata) of an open RDP or VNC session in Atermio. Requires `allow_gui_observe` or `allow_gui_control` enabled.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target open RDP or VNC session ID, host IP, or name. Omit to capture the active session."
                    },
                    "max_width": {
                        "type": "integer",
                        "description": "Optional max image width in pixels to downscale high-DPI desktops (default 1280, range 320-3840)."
                    },
                    "region": {
                        "type": "object",
                        "description": "Optional crop rectangle in remote desktop pixels.",
                        "properties": {
                            "x": { "type": "integer" },
                            "y": { "type": "integer" },
                            "width": { "type": "integer" },
                            "height": { "type": "integer" }
                        },
                        "required": ["x", "y", "width", "height"]
                    }
                }
            }
        },
        {
            "name": "send_remote_gui_action",
            "description": "Inject mouse and keyboard actions into an open RDP or VNC session for Computer Use automation. Requires `allow_gui_control` enabled and operator approval (or an active GUI control lease). Supports single action fields or an ordered `actions` batch, plus optional `capture_after_ms` to return a fresh screenshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Target open RDP or VNC session ID, host IP, or name. Omit for active session."
                    },
                    "coordinate_space": {
                        "type": "string",
                        "enum": ["remote_pixels", "normalized_1000"],
                        "description": "Coordinate system for x/y coordinates: `remote_pixels` (default, matches remote_width x remote_height) or `normalized_1000` (0..1000 scale)."
                    },
                    "action": {
                        "type": "string",
                        "enum": ["move", "click", "double_click", "right_click", "middle_click", "drag", "scroll", "type_text", "key_combo", "wait"],
                        "description": "Single GUI action type (alternative to `actions` array)."
                    },
                    "x": { "type": "number", "description": "Target X coordinate." },
                    "y": { "type": "number", "description": "Target Y coordinate." },
                    "to_x": { "type": "number", "description": "End X coordinate for `drag`." },
                    "to_y": { "type": "number", "description": "End Y coordinate for `drag`." },
                    "delta_y": { "type": "integer", "description": "Scroll wheel ticks for `scroll` (positive=up, negative=down)." },
                    "text": { "type": "string", "description": "Text to type for `type_text`." },
                    "keys": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Key combination for `key_combo` (e.g. [\"Win\",\"R\"], [\"Ctrl\",\"Alt\",\"Del\"], [\"Enter\"])."
                    },
                    "ms": { "type": "integer", "description": "Milliseconds for `wait` action (50-5000)." },
                    "actions": {
                        "type": "array",
                        "description": "Optional ordered list of up to 20 GUI action objects (each with `action` and its parameters).",
                        "items": { "type": "object" }
                    },
                    "capture_after_ms": {
                        "type": "integer",
                        "description": "If set (0-5000), wait this many ms after executing actions and attach a fresh PNG screenshot in the response."
                    },
                    "max_width": {
                        "type": "integer",
                        "description": "Max image width when `capture_after_ms` is set (default 1280)."
                    },
                    "explanation": {
                        "type": "string",
                        "description": "Concise operational purpose shown in the approval & audit card."
                    },
                    "approval_timeout_ms": {
                        "type": "integer",
                        "description": "Optional shorter operator approval wait timeout in ms (default 180000, range 1000-180000; fails closed)."
                    },
                    "operation_id": {
                        "type": "string",
                        "description": "Optional idempotency key to prevent duplicate GUI actions on retry."
                    }
                }
            }
        },
        {
            "name": "list_scheduled_tasks",
            "description": "List Atermio built-in scheduled tasks, their schedule, risk level, mcp_triggerable flag, and last run status (read-only; external MCP clients cannot create or modify scheduled tasks).",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "trigger_scheduled_task",
            "description": "Trigger an existing Atermio scheduled task by `task_id` or exact `name`. Only tasks explicitly marked `mcp_triggerable: true` by the local operator may be triggered via MCP.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "Task ID or exact task name from list_scheduled_tasks."
                    }
                },
                "required": ["task_id"]
            }
        }
    ])
}

fn session_has_auth(s: &crate::remote::RemoteSessionConfig) -> bool {
    s.password
        .as_deref()
        .map(|p| !p.is_empty())
        .unwrap_or(false)
        || s.key_path
            .as_deref()
            .map(|k| !k.trim().is_empty())
            .unwrap_or(false)
        || s.managed_key_id
            .as_deref()
            .map(|m| !m.trim().is_empty())
            .unwrap_or(false)
}

fn session_endpoint_key(
    s: &crate::remote::RemoteSessionConfig,
) -> (String, String, u16, String, String) {
    let default_port = match s.session_type.as_str() {
        "ssh" => 22,
        "telnet" => 23,
        _ => 0,
    };
    (
        s.session_type.trim().to_ascii_lowercase(),
        s.host
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase(),
        s.port.unwrap_or(default_port),
        s.user
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase(),
        s.serial_port
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase(),
    )
}

fn format_mcp_approval_session_label(
    resolved_sid: &str,
    sess: Option<&crate::remote::RemoteSessionConfig>,
) -> String {
    let Some(s) = sess else {
        return format!("Local Host Shell [id:{}]", resolved_sid);
    };
    let name = if s.name.trim().is_empty() {
        s.host.as_deref().unwrap_or(resolved_sid).trim()
    } else {
        s.name.trim()
    };
    match s.session_type.as_str() {
        "ssh" | "telnet" => {
            if let Some(host) = s.host.as_deref().map(str::trim).filter(|h| !h.is_empty()) {
                let user_prefix = s
                    .user
                    .as_deref()
                    .map(str::trim)
                    .filter(|u| !u.is_empty())
                    .map(|u| format!("{}@", u))
                    .unwrap_or_default();
                let port_suffix = s
                    .port
                    .filter(|p| *p > 0)
                    .map(|p| format!(":{}", p))
                    .unwrap_or_default();
                return format!("{} ({}{}{}) [id:{}]", name, user_prefix, host, port_suffix, s.id);
            }
        }
        "serial" => {
            if let Some(sp) = s
                .serial_port
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
            {
                return format!("{} ({}) [id:{}]", name, sp, s.id);
            }
        }
        _ => {}
    }
    format!("{} [id:{}]", name, s.id)
}

fn find_best_mcp_session<'a>(
    ws: &'a McpWorkspaceSyncPayload,
    target: &str,
) -> Result<Option<&'a crate::remote::RemoteSessionConfig>, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if let Some(exact_id) = ws.sessions.iter().find(|s| s.id == trimmed) {
        return Ok(Some(exact_id));
    }

    let target_lower = trimmed.to_lowercase();
    let mut best_score: Option<i32> = None;
    let mut top_candidates: Vec<&crate::remote::RemoteSessionConfig> = Vec::new();

    for s in &ws.sessions {
        let host_match = s
            .host
            .as_deref()
            .map(|h| h.trim().eq_ignore_ascii_case(&target_lower))
            .unwrap_or(false);
        let name_match = s.name.trim().eq_ignore_ascii_case(&target_lower);
        let serial_match = s
            .serial_port
            .as_deref()
            .map(|p| p.trim().eq_ignore_ascii_case(&target_lower))
            .unwrap_or(false);
        if !host_match && !name_match && !serial_match {
            continue;
        }
        let mut score: i32 = if name_match {
            810
        } else if host_match {
            805
        } else {
            800
        };
        if ws.open_session_ids.iter().any(|id| id == &s.id) {
            score += 100;
        }
        if matches!(s.session_type.as_str(), "ssh" | "telnet") {
            if s.user
                .as_deref()
                .map(|u| !u.trim().is_empty())
                .unwrap_or(false)
            {
                score += 20;
            }
            if session_has_auth(s) {
                score += 40;
            }
        }
        match best_score {
            None => {
                best_score = Some(score);
                top_candidates.push(s);
            }
            Some(cur) if score > cur => {
                best_score = Some(score);
                top_candidates.clear();
                top_candidates.push(s);
            }
            Some(cur) if score == cur => {
                top_candidates.push(s);
            }
            _ => {}
        }
    }

    if top_candidates.len() > 1 {
        let first_key = session_endpoint_key(top_candidates[0]);
        let has_distinct_endpoints = top_candidates
            .iter()
            .skip(1)
            .any(|c| session_endpoint_key(c) != first_key);
        if has_distinct_endpoints {
            let desc = top_candidates
                .iter()
                .take(5)
                .map(|c| format_mcp_approval_session_label(&c.id, Some(c)))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(format!(
                "Ambiguous session target '{}' matched multiple distinct hosts with equal priority: {}. Specify an exact `session_id` from list_terminal_sessions to avoid targeting the wrong host.",
                trimmed, desc
            ));
        }
    }

    Ok(top_candidates.into_iter().next())
}

fn resolve_mcp_session_id(
    ws: &McpWorkspaceSyncPayload,
    args: &serde_json::Value,
) -> Result<(String, Option<crate::remote::RemoteSessionConfig>), String> {
    let target_id = args
        .get("session_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| ws.active_session_id.clone());

    let sess_cfg = match target_id.as_deref() {
        Some(sid) => find_best_mcp_session(ws, sid)?.cloned(),
        None => None,
    };

    if target_id.is_some() && sess_cfg.is_none() {
        return Err(format!(
            "Session '{}' not found in Atermio workspace. Call list_terminal_sessions first.",
            target_id.unwrap_or_default()
        ));
    }
    let resolved_sid = sess_cfg
        .as_ref()
        .map(|s| s.id.clone())
        .or(target_id)
        .unwrap_or_else(|| "local".to_string());
    Ok((resolved_sid, sess_cfg))
}

fn sanitize_live_snapshot_json(
    mut snap: crate::pty_shell::UnifiedLiveSnapshot,
    privacy_masking: bool,
) -> serde_json::Value {
    if privacy_masking {
        snap.active_command = mask_sensitive_text(&snap.active_command);
        snap.live_output = mask_sensitive_text(&snap.live_output);
        snap.active_line = mask_sensitive_text(&snap.active_line);
        snap.recent_screen = mask_sensitive_text(&snap.recent_screen);
    }
    serde_json::json!({
        "unified_pty_active": true,
        "privacy_masked": privacy_masking,
        "phase": snap.state.phase,
        "is_busy": snap.is_busy,
        "active_depth": snap.state.active_depth,
        "session_chain": snap.state.session_chain,
        "stack": snap.state.stack,
        "active_command": snap.active_command,
        "is_password_hint": snap.is_password_hint,
        "in_alt_screen": snap.in_alt_screen,
        "in_native_canvas": snap.in_native_canvas,
        "pending_native_canvas": snap.pending_native_canvas,
        "active_line": snap.active_line,
        "live_output": snap.live_output,
        "recent_screen": snap.recent_screen,
        "repl_active": snap.repl_active,
        "repl_dialect": snap.repl_dialect,
        "repl_prompt": snap.repl_prompt,
        "repl_view_mode": snap.repl_view_mode,
        "repl_in_continuation": snap.repl_in_continuation,
    })
}

/// Evaluates risk for an interactive stdin payload before forwarding to a busy session.
/// Only payloads that submit a line (`\r` or `\n`) are assessed; plain answers
/// (empty Enter, password prompts, `y`/`n`/`yes`/`no`) remain `Safe`.
fn assess_stdin_payload_risk(
    payload: &str,
    snap: Option<&crate::pty_shell::UnifiedLiveSnapshot>,
) -> (crate::ai::RiskLevel, Option<String>) {
    if !payload.contains('\r') && !payload.contains('\n') {
        return (crate::ai::RiskLevel::Safe, None);
    }
    let stripped = payload.trim_end_matches(['\r', '\n']);
    let trimmed = stripped.trim();
    if trimmed.is_empty()
        || snap.map(|s| s.is_password_hint).unwrap_or(false)
        || matches!(trimmed.to_ascii_lowercase().as_str(), "y" | "n" | "yes" | "no")
    {
        return (crate::ai::RiskLevel::Safe, None);
    }
    if let Some(s) = snap {
        if !s.in_alt_screen {
            let dialect = crate::repl_dialect::infer_dialect(&s.active_command, &s.active_line, "");
            if dialect.is_repl() {
                return crate::repl_dialect::assess_statement_risk(dialect, stripped);
            }
        }
    }
    crate::ai::AiEngine::assess_risk(stripped)
}

fn should_require_mcp_approval(
    approval_mode: &str,
    risk_level: &crate::ai::RiskLevel,
    mcp_skip_approval: bool,
) -> bool {
    !mcp_skip_approval
        && (approval_mode == "manual"
            || (approval_mode == "safe" && *risk_level != crate::ai::RiskLevel::Safe)
            || *risk_level == crate::ai::RiskLevel::Critical)
}

fn assess_remote_file_write_risk(remote_path: &str) -> (crate::ai::RiskLevel, Option<String>) {
    let norm = remote_path.trim().replace('\\', "/").to_ascii_lowercase();
    let critical_prefixes = [
        "/etc/",
        "/boot/",
        "/bin/",
        "/sbin/",
        "/usr/bin/",
        "/usr/sbin/",
        "/lib/",
        "/lib64/",
        "/root/.ssh/",
        "/var/spool/cron/",
        "c:/windows/",
        "c:/program files/",
    ];
    let critical_fragments = [
        "/.ssh/authorized_keys",
        "/.ssh/id_",
        "/etc/sudoers",
        "/etc/passwd",
        "/etc/shadow",
        "/etc/crontab",
    ];
    if critical_prefixes.iter().any(|p| norm.starts_with(p))
        || critical_fragments.iter().any(|f| norm.contains(f))
    {
        return (
            crate::ai::RiskLevel::Critical,
            Some("Writing or overwriting a sensitive system or authentication file path".to_string()),
        );
    }
    (
        crate::ai::RiskLevel::Warning,
        Some("Writing or uploading a file to the target host".to_string()),
    )
}

fn assess_local_file_write_risk(
    local_path: &str,
    already_exists: bool,
) -> (crate::ai::RiskLevel, Option<String>) {
    let norm = local_path.trim().replace('\\', "/").to_ascii_lowercase();
    let critical_prefixes = [
        "/etc/",
        "/boot/",
        "/bin/",
        "/sbin/",
        "/usr/bin/",
        "/usr/sbin/",
        "/system/",
        "c:/windows/",
        "c:/program files/",
    ];
    if critical_prefixes.iter().any(|p| norm.starts_with(p)) || norm.contains("/.ssh/") {
        return (
            crate::ai::RiskLevel::Critical,
            Some("Writing downloaded file into a sensitive local system or SSH directory".to_string()),
        );
    }
    if already_exists {
        return (
            crate::ai::RiskLevel::Warning,
            Some("Destination local file already exists and will be overwritten".to_string()),
        );
    }
    (crate::ai::RiskLevel::Safe, None)
}

fn resolve_home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
}

fn expand_local_path(raw: &str) -> std::path::PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return resolve_home_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = resolve_home_dir() {
            return home.join(rest);
        }
    }
    std::path::PathBuf::from(trimmed)
}

fn resolve_upload_remote_dest(remote_path: &str, local_path: &std::path::Path) -> String {
    let trimmed = remote_path.trim();
    if trimmed.ends_with('/') || trimmed.ends_with('\\') {
        let base_name = local_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("upload.bin");
        format!("{}{}", trimmed, base_name)
    } else {
        trimmed.to_string()
    }
}

fn resolve_download_local_dest(
    raw_local_path: &str,
    remote_path: &str,
) -> Result<std::path::PathBuf, String> {
    let trimmed = raw_local_path.trim();
    if trimmed.is_empty() {
        return Err("Parameter `local_path` is required".to_string());
    }
    let expanded = expand_local_path(trimmed);
    let wants_dir = trimmed.ends_with('/') || trimmed.ends_with('\\') || expanded.is_dir();
    if wants_dir {
        let remote_norm = remote_path.trim().replace('\\', "/");
        let base_name = remote_norm
            .rsplit('/')
            .find(|s| !s.is_empty())
            .ok_or_else(|| format!("Cannot infer filename from remote_path '{}'", remote_path))?;
        Ok(expanded.join(base_name))
    } else {
        Ok(expanded)
    }
}

fn list_local_dir_for_mcp(
    raw_path: &str,
    max_entries: usize,
) -> Result<(String, Vec<crate::file_manager::RemoteFileInfo>, usize, bool), String> {
    let target_dir = if raw_path.trim().is_empty() || raw_path.trim() == "~" {
        resolve_home_dir().unwrap_or_else(|| std::path::PathBuf::from("."))
    } else {
        expand_local_path(raw_path)
    };
    let canonical = target_dir.canonicalize().unwrap_or_else(|_| target_dir.clone());
    let read_dir = std::fs::read_dir(&canonical)
        .map_err(|e| format!("Failed to read local directory '{}': {}", canonical.display(), e))?;

    let mut all_items: Vec<crate::file_manager::RemoteFileInfo> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let meta = std::fs::symlink_metadata(&path).ok();
        let is_symlink = meta.as_ref().map(|m| m.file_type().is_symlink()).unwrap_or(false);
        let effective_meta = if is_symlink {
            std::fs::metadata(&path).ok().or(meta)
        } else {
            meta
        };
        let is_dir = effective_meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        let size = if is_dir {
            0
        } else {
            effective_meta.as_ref().map(|m| m.len()).unwrap_or(0)
        };
        let modified = effective_meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        all_items.push(crate::file_manager::RemoteFileInfo {
            name,
            path: path.to_string_lossy().replace('\\', "/"),
            is_dir,
            is_symlink,
            size,
            modified,
            modified_str: None,
            permissions: if is_dir { "drwxr-xr-x" } else { "-rw-r--r--" }.to_string(),
            owner: String::new(),
            group: String::new(),
            target: None,
        });
    }
    all_items.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    let total = all_items.len();
    let truncated = total > max_entries;
    all_items.truncate(max_entries);
    Ok((
        canonical.to_string_lossy().replace('\\', "/"),
        all_items,
        total,
        truncated,
    ))
}

fn register_opened_session_in_workspace(
    mgr: &InboundMcpServerManager,
    opened: &McpOpenSessionResponse,
) {
    let mut ws = mgr.workspace.lock().unwrap_or_else(|e| e.into_inner());
    if !ws.open_session_ids.iter().any(|id| id == &opened.session_id) {
        ws.open_session_ids.push(opened.session_id.clone());
    }
    if opened.focused {
        ws.active_session_id = Some(opened.session_id.clone());
    }
    if !ws.sessions.iter().any(|s| s.id == opened.session_id) {
        if let Some(ref sid) = opened.saved_id {
            if let Some(mut cloned) = ws.sessions.iter().find(|s| &s.id == sid).cloned() {
                cloned.id = opened.session_id.clone();
                ws.sessions.insert(0, cloned);
                return;
            }
        }
        if opened.session_type == "local" {
            ws.sessions.insert(
                0,
                crate::remote::RemoteSessionConfig {
                    id: opened.session_id.clone(),
                    name: opened.name.clone(),
                    session_type: "local".to_string(),
                    ..Default::default()
                },
            );
        }
    }
}

async fn await_inbound_mcp_open_session(
    mgr: &InboundMcpServerManager,
    app: &AppHandle,
    req: McpOpenSessionRequest,
) -> Result<McpOpenSessionResponse, String> {
    let req_id = req.request_id.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<McpOpenSessionResponse, String>>();
    {
        let mut map = mgr
            .open_session_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(req_id.clone(), tx);
    }
    if let Err(e) = app.emit("mcp-inbound-open-session-req", req) {
        let mut map = mgr
            .open_session_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.remove(&req_id);
        return Err(format!("Failed emitting open-session event to Atermio UI: {}", e));
    }
    match tokio::time::timeout(Duration::from_secs(8), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("Atermio UI closed open-session channel unexpectedly".to_string()),
        Err(_) => {
            let mut map = mgr
                .open_session_waiters
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&req_id);
            Err("Timed out waiting for Atermio UI to open the terminal session tab".to_string())
        }
    }
}

fn unregister_closed_session_in_workspace(
    mgr: &InboundMcpServerManager,
    closed: &McpCloseSessionResponse,
) {
    let mut ws = mgr.workspace.lock().unwrap_or_else(|e| e.into_inner());
    ws.open_session_ids.retain(|id| id != &closed.session_id);
    ws.pane_snapshots.remove(&closed.session_id);
    if ws.active_session_id.as_deref() == Some(closed.session_id.as_str()) {
        ws.active_session_id = ws.open_session_ids.first().cloned();
    }
    if closed.saved_id.is_some() || closed.session_id.starts_with("active-") || closed.session_id.starts_with("local-") {
        ws.sessions.retain(|s| s.id != closed.session_id);
    }
}

async fn await_inbound_mcp_close_session(
    mgr: &InboundMcpServerManager,
    app: &AppHandle,
    req: McpCloseSessionRequest,
) -> Result<McpCloseSessionResponse, String> {
    let req_id = req.request_id.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<McpCloseSessionResponse, String>>();
    {
        let mut map = mgr
            .close_session_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(req_id.clone(), tx);
    }
    if let Err(e) = app.emit("mcp-inbound-close-session-req", req) {
        let mut map = mgr
            .close_session_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.remove(&req_id);
        return Err(format!("Failed emitting close-session event to Atermio UI: {}", e));
    }
    match tokio::time::timeout(Duration::from_secs(8), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("Atermio UI closed close-session channel unexpectedly".to_string()),
        Err(_) => {
            let mut map = mgr
                .close_session_waiters
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&req_id);
            Err("Timed out waiting for Atermio UI to close the terminal session tab".to_string())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum McpApprovalOutcome {
    Approved,
    Rejected,
    TimedOut,
}

fn clamp_mcp_approval_timeout_ms(raw: Option<u64>) -> u64 {
    raw.unwrap_or(180_000).clamp(1_000, 180_000)
}

fn check_open_tab_still_alive(
    live_ws: &McpWorkspaceSyncPayload,
    resolved_sid: &str,
    approval_label: &str,
    was_open_tab: bool,
) -> Result<(), String> {
    if was_open_tab && !live_ws.open_session_ids.iter().any(|id| id == resolved_sid) {
        return Err(format!(
            "Aborted after approval: target session '{}' was closed while waiting for operator approval. Refusing to reconnect in background or target another tab.",
            approval_label
        ));
    }
    Ok(())
}

fn verify_session_still_open_after_approval(
    mgr: &InboundMcpServerManager,
    app: &AppHandle,
    resolved_sid: &str,
    approval_label: &str,
    was_open_tab: bool,
    require_upty: bool,
) -> Result<(), String> {
    let live_ws = mgr.workspace.lock().unwrap_or_else(|e| e.into_inner()).clone();
    check_open_tab_still_alive(&live_ws, resolved_sid, approval_label, was_open_tab)?;
    if require_upty {
        let upty_alive = app
            .try_state::<crate::pty_shell::UnifiedPtyManager>()
            .map(|m| m.has_session(resolved_sid))
            .unwrap_or(false);
        if !upty_alive {
            return Err(format!(
                "Aborted after approval: Unified Real PTY for '{}' is no longer active.",
                approval_label
            ));
        }
    }
    Ok(())
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

enum McpOperationStart {
    Replay(String),
    Proceed(String),
}

fn format_replayed_operation_result(existing: &McpOperationRecord) -> String {
    if existing.status == "completed" {
        if let Some(ref cached) = existing.result_text {
            if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(cached) {
                if let Some(obj) = parsed.as_object_mut() {
                    obj.insert(
                        "replayed_from_operation_id".to_string(),
                        serde_json::Value::Bool(true),
                    );
                    obj.insert(
                        "operation_id".to_string(),
                        serde_json::Value::String(existing.operation_id.clone()),
                    );
                    if let Ok(pretty) = serde_json::to_string_pretty(&parsed) {
                        return pretty;
                    }
                }
            }
            return format!(
                "[Replayed from completed operation_id: {}]\n{}",
                existing.operation_id, cached
            );
        }
    }
    serde_json::to_string_pretty(&serde_json::json!({
        "status": existing.status,
        "operation_id": existing.operation_id,
        "tool": existing.tool,
        "session_id": existing.session_id,
        "session_name": existing.session_name,
        "replayed_from_operation_id": true,
        "note": "Operation with this operation_id is already in progress. Call get_mcp_operation_status to check completion."
    }))
    .unwrap_or_else(|_| format!("Operation '{}' is already {}", existing.operation_id, existing.status))
}

#[allow(clippy::too_many_arguments)]
fn begin_tracked_mcp_operation(
    mgr: &InboundMcpServerManager,
    explicit_op_id: Option<&str>,
    prefix: &str,
    tool: &str,
    session_id: &str,
    session_name: &str,
    target_summary: &str,
    initial_status: &str,
) -> McpOperationStart {
    let cleaned = explicit_op_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(id) = cleaned {
        if let Some(existing) = mgr.get_operation(id) {
            if matches!(
                existing.status.as_str(),
                "completed" | "running" | "pending_approval"
            ) {
                return McpOperationStart::Replay(format_replayed_operation_result(&existing));
            }
        }
    }
    let op_id = cleaned
        .map(str::to_string)
        .unwrap_or_else(|| format!("{}-{}", prefix, uuid::Uuid::new_v4()));
    let now = now_epoch_ms();
    mgr.upsert_operation(McpOperationRecord {
        operation_id: op_id.clone(),
        tool: tool.to_string(),
        session_id: session_id.to_string(),
        session_name: session_name.to_string(),
        target_summary: target_summary.to_string(),
        status: initial_status.to_string(),
        created_at_ms: now,
        updated_at_ms: now,
        result_text: None,
        error: None,
    });
    McpOperationStart::Proceed(op_id)
}

fn update_tracked_mcp_operation(
    mgr: &InboundMcpServerManager,
    op_id: &str,
    status: &str,
    result_text: Option<String>,
    error: Option<String>,
) {
    if let Some(mut rec) = mgr.get_operation(op_id) {
        rec.status = status.to_string();
        rec.updated_at_ms = now_epoch_ms();
        if result_text.is_some() {
            rec.result_text = result_text;
        }
        rec.error = error;
        mgr.upsert_operation(rec);
    }
}

#[allow(clippy::too_many_arguments)]
async fn await_inbound_mcp_approval(
    mgr: &InboundMcpServerManager,
    app: &AppHandle,
    req_id: &str,
    session_id: &str,
    session_name: &str,
    command: &str,
    explanation: &str,
    risk_level: &crate::ai::RiskLevel,
    risk_reason: Option<&str>,
    client_hint: &str,
    timeout_ms: u64,
) -> McpApprovalOutcome {
    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
    {
        let mut map = mgr.approval_waiters.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(req_id.to_string(), tx);
    }
    let _ = app.emit(
        "mcp-inbound-approval-req",
        McpInboundApprovalRequest {
            request_id: req_id.to_string(),
            session_id: session_id.to_string(),
            session_name: session_name.to_string(),
            command: command.to_string(),
            explanation: explanation.to_string(),
            risk_level: risk_level.clone(),
            risk_reason: risk_reason.map(str::to_string),
            client_hint: client_hint.to_string(),
        },
    );
    match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(true)) => McpApprovalOutcome::Approved,
        Ok(Ok(false)) | Ok(Err(_)) => McpApprovalOutcome::Rejected,
        Err(_) => {
            let mut map = mgr.approval_waiters.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(req_id);
            McpApprovalOutcome::TimedOut
        }
    }
}

async fn execute_inbound_mcp_tool(
    mgr: &InboundMcpServerManager,
    app: &AppHandle,
    client_hint: &str,
    tool_name: &str,
    args: &serde_json::Value,
) -> Result<String, String> {
    let ws_snapshot = mgr.workspace.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mcp_skip_approval = mgr
        .runtime
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .config
        .skip_approval;

    match tool_name {
        "list_terminal_sessions" => {
            let active_id = ws_snapshot.active_session_id.as_deref().unwrap_or("");
            let upty_mgr = app.try_state::<crate::pty_shell::UnifiedPtyManager>();
            let sanitized: Vec<serde_json::Value> = ws_snapshot
                .sessions
                .iter()
                .map(|s| {
                    let is_open = ws_snapshot.open_session_ids.is_empty()
                        || ws_snapshot.open_session_ids.iter().any(|id| id == &s.id);
                    let upty_snap = upty_mgr
                        .as_ref()
                        .and_then(|m| m.get_live_snapshot(&s.id));
                    let upty_active = upty_snap.is_some();
                    let top_frame = upty_snap.as_ref().and_then(|sn| sn.state.stack.last());
                    let live_cwd = top_frame
                        .map(|f| f.cwd.as_str())
                        .filter(|c| !c.is_empty())
                        .map(|c| {
                            if ws_snapshot.privacy_masking {
                                mask_sensitive_text(c)
                            } else {
                                c.to_string()
                            }
                        });
                    let live_os = top_frame
                        .map(|f| f.os_name.as_str())
                        .filter(|o| !o.is_empty())
                        .map(str::to_string);
                    let live_chain = upty_snap
                        .as_ref()
                        .map(|sn| sn.state.session_chain.as_str())
                        .filter(|c| !c.is_empty())
                        .map(|c| {
                            if ws_snapshot.privacy_masking {
                                mask_sensitive_text(c)
                            } else {
                                c.to_string()
                            }
                        });
                    let has_auth = session_has_auth(s);
                    let is_graphical = matches!(s.session_type.as_str(), "rdp" | "vnc" | "spice");
                    let mcp_gui_supported = matches!(s.session_type.as_str(), "rdp" | "vnc");
                    serde_json::json!({
                        "id": s.id,
                        "name": s.name,
                        "session_type": s.session_type,
                        "protocol_category": if is_graphical { "graphical" } else { "cli" },
                        "mcp_gui_supported": mcp_gui_supported,
                        "host": s.host,
                        "port": s.port,
                        "user": s.user,
                        "has_auth": has_auth,
                        "serial_port": s.serial_port,
                        "baud_rate": s.baud_rate,
                        "device_type": s.device_type,
                        "is_open_tab": is_open,
                        "is_active_tab": s.id == active_id,
                        "unified_pty_active": upty_active,
                        "has_live_snapshot": ws_snapshot.pane_snapshots.contains_key(&s.id),
                        "cwd": live_cwd,
                        "os_name": live_os,
                        "phase": upty_snap.as_ref().map(|sn| sn.state.phase.as_str()),
                        "is_busy": upty_snap.as_ref().map(|sn| sn.is_busy).unwrap_or(false),
                        "repl_dialect": upty_snap.as_ref().and_then(|sn| sn.repl_dialect.as_deref()),
                        "session_chain": live_chain,
                    })
                })
                .collect();
            serde_json::to_string_pretty(&sanitized).map_err(|e| e.to_string())
        }
        "open_terminal_session" => {
            let target = args
                .get("session_id")
                .and_then(|v| v.as_str())
                .or_else(|| args.get("host").and_then(|v| v.as_str()))
                .or_else(|| args.get("name").and_then(|v| v.as_str()))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "One of `session_id`, `host`, or `name` is required (use 'local' for a local shell or call list_terminal_sessions first)."
                        .to_string()
                })?
                .to_string();
            let user = args
                .get("user")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let port = args
                .get("port")
                .and_then(|v| v.as_u64())
                .and_then(|p| u16::try_from(p).ok());
            let force_new_tab = args
                .get("force_new_tab")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let focus = args
                .get("focus")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);

            let req = McpOpenSessionRequest {
                request_id: format!("mcp-open-{}", uuid::Uuid::new_v4()),
                target,
                user,
                port,
                force_new_tab,
                focus,
                allow_graphical: false,
            };
            let opened = await_inbound_mcp_open_session(mgr, app, req).await?;
            register_opened_session_in_workspace(mgr, &opened);

            let default_wait = if opened.session_type == "local" {
                5_000u64
            } else {
                15_000u64
            };
            let wait_ready_ms = args
                .get("wait_ready_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(default_wait)
                .clamp(500, 45_000);

            let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ready_ms);
            let upty_mgr = app.try_state::<crate::pty_shell::UnifiedPtyManager>();
            let native_pty_mgr = app.try_state::<crate::pty::PtyManager>();
            let device_mgr = crate::device::DeviceSessionManager::new();

            let mut ready = false;
            let mut needs_interactive_auth = false;
            let mut latest_upty_snap: Option<crate::pty_shell::UnifiedLiveSnapshot> = None;

            loop {
                match opened.session_type.as_str() {
                    "ssh" | "local" | "" => {
                        if let Some(ref um) = upty_mgr {
                            if let Some(snap) = um.get_live_snapshot(&opened.session_id) {
                                let is_pwd = snap.is_password_hint;
                                let is_ready_now = !snap.is_busy
                                    || snap.in_native_canvas
                                    || snap.in_alt_screen
                                    || snap.repl_active;
                                latest_upty_snap = Some(snap);
                                if is_pwd {
                                    needs_interactive_auth = true;
                                    break;
                                }
                                if is_ready_now {
                                    ready = true;
                                    break;
                                }
                            }
                        }
                        if let Some(ref pm) = native_pty_mgr {
                            if pm.resolve_foreground_pty_id(&opened.session_id).is_some() {
                                ready = true;
                                break;
                            }
                        }
                    }
                    "telnet" | "serial" => {
                        if device_mgr.has_session(&opened.session_id) {
                            ready = true;
                            break;
                        }
                    }
                    _ => {
                        ready = true;
                        break;
                    }
                }
                if tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }

            let state_json = latest_upty_snap
                .map(|s| sanitize_live_snapshot_json(s, ws_snapshot.privacy_masking));
            let status_str = if needs_interactive_auth {
                "needs_interactive_auth"
            } else if ready {
                "ready"
            } else {
                "connecting"
            };

            serde_json::to_string_pretty(&serde_json::json!({
                "status": status_str,
                "session_id": opened.session_id,
                "saved_id": opened.saved_id,
                "name": opened.name,
                "session_type": opened.session_type,
                "host": opened.host,
                "port": opened.port,
                "already_open": opened.already_open,
                "focused": opened.focused,
                "unified_pty_active": state_json.is_some(),
                "state": state_json,
            }))
            .map_err(|e| e.to_string())
        }
        "close_terminal_session" => {
            let target = args
                .get("session_id")
                .and_then(|v| v.as_str())
                .or_else(|| args.get("host").and_then(|v| v.as_str()))
                .or_else(|| args.get("name").and_then(|v| v.as_str()))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| ws_snapshot.active_session_id.clone())
                .ok_or_else(|| {
                    "No target specified and no active session tab is open. Pass `session_id`, `host`, or `name`."
                        .to_string()
                })?;
            let user = args
                .get("user")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let port = args
                .get("port")
                .and_then(|v| v.as_u64())
                .and_then(|p| u16::try_from(p).ok());

            let req = McpCloseSessionRequest {
                request_id: format!("mcp-close-{}", uuid::Uuid::new_v4()),
                target,
                user,
                port,
            };
            let closed = await_inbound_mcp_close_session(mgr, app, req).await?;
            unregister_closed_session_in_workspace(mgr, &closed);

            // Proactively release backend session resources synchronously so follow-up calls
            // observe immediate closure without waiting on async frontend cleanup IPC.
            crate::remote::stop_session_monitor(&closed.session_id);
            crate::remote::mark_ssh_2fa_session(&closed.session_id, false);
            if let Some(upty_mgr) = app.try_state::<crate::pty_shell::UnifiedPtyManager>() {
                upty_mgr.close_session(&closed.session_id);
            }
            if let Some(pty_mgr) = app.try_state::<crate::pty::PtyManager>() {
                pty_mgr.close_standby(&closed.session_id);
                let _ = pty_mgr.close(&format!("native-pty-{}", closed.session_id));
            }
            if let Some(serial_mgr) = app.try_state::<crate::RawSerialManager>() {
                serial_mgr.close(&format!("native-pty-{}", closed.session_id));
            }
            if let Some(dev_mgr) = app.try_state::<crate::device::DeviceSessionManager>() {
                dev_mgr.close_session(&closed.session_id);
            }
            if let Some(gfx_mgr) = app.try_state::<crate::graphical::GraphicalSessionManager>() {
                gfx_mgr.close_all_for_session(&closed.session_id);
            }
            if let Some(rdp_mgr) = app.try_state::<crate::rdp_embed::EmbeddedRdpManager>() {
                if let Some(win) = app.get_webview_window("main") {
                    rdp_mgr.close_session_on_window(&win, &closed.session_id);
                }
            }
            if mgr.revoke_gui_lease(&closed.session_id) {
                let _ = app.emit(
                    "mcp-gui-control-state",
                    McpGuiControlStateEvent {
                        session_id: closed.session_id.clone(),
                        active: false,
                        expires_at_ms: 0,
                        client_hint: client_hint.to_string(),
                    },
                );
            }
            crate::remote::close_telnet_session(&closed.session_id);
            crate::sftp_client::close_session_channel(&closed.session_id);
            crate::session_logs::close_session_log_internal(&closed.session_id);

            serde_json::to_string_pretty(&serde_json::json!({
                "status": "closed",
                "session_id": closed.session_id,
                "saved_id": closed.saved_id,
                "name": closed.name,
                "session_type": closed.session_type,
                "host": closed.host,
                "port": closed.port,
                "closed": closed.closed,
            }))
            .map_err(|e| e.to_string())
        }
        "get_mcp_server_policy" => {
            let approval_mode = ws_snapshot
                .approval_mode
                .as_deref()
                .unwrap_or("manual")
                .to_string();
            let (require_auth, allow_gui_observe, allow_gui_control, gui_lease_minutes) = {
                let rt = mgr.runtime.lock().unwrap_or_else(|e| e.into_inner());
                (
                    rt.config.require_auth && !rt.config.bearer_token.trim().is_empty(),
                    rt.config.allow_gui_observe,
                    rt.config.allow_gui_control,
                    rt.config.gui_lease_minutes,
                )
            };
            serde_json::to_string_pretty(&serde_json::json!({
                "approval_mode": approval_mode,
                "skip_approval": mcp_skip_approval,
                "require_auth": require_auth,
                "allow_gui_observe": allow_gui_observe,
                "allow_gui_control": allow_gui_control,
                "gui_lease_minutes": gui_lease_minutes,
                "active_gui_leases_count": mgr.active_gui_leases_count(),
                "privacy_masking_enabled": ws_snapshot.privacy_masking,
                "default_approval_timeout_ms": 180_000,
                "min_approval_timeout_ms": 1_000,
                "max_approval_timeout_ms": 180_000,
                "approval_timeout_action": "reject",
                "risk_approval_matrix": {
                    "safe_requires_approval": should_require_mcp_approval(&approval_mode, &crate::ai::RiskLevel::Safe, mcp_skip_approval),
                    "warning_requires_approval": should_require_mcp_approval(&approval_mode, &crate::ai::RiskLevel::Warning, mcp_skip_approval),
                    "critical_requires_approval": should_require_mcp_approval(&approval_mode, &crate::ai::RiskLevel::Critical, mcp_skip_approval),
                },
                "open_sessions_count": ws_snapshot.open_session_ids.len(),
                "configured_sessions_count": ws_snapshot.sessions.len(),
                "active_session_id": ws_snapshot.active_session_id,
                "kb_enabled": ws_snapshot.kb_enabled,
                "operation_history_limit": MAX_TRACKED_MCP_OPERATIONS,
                "tracked_operations_count": mgr.operations_count(),
            }))
            .map_err(|e| e.to_string())
        }
        "get_mcp_operation_status" => {
            let op_id = args
                .get("operation_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(id) = op_id {
                let rec = mgr.get_operation(id).ok_or_else(|| {
                    format!(
                        "Operation '{}' not found in recent Inbound MCP operation history (last {} operations retained).",
                        id, MAX_TRACKED_MCP_OPERATIONS
                    )
                })?;
                serde_json::to_string_pretty(&rec).map_err(|e| e.to_string())
            } else {
                let limit = args
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(20)
                    .clamp(1, 50) as usize;
                let items: Vec<serde_json::Value> = mgr
                    .list_recent_operations(limit)
                    .into_iter()
                    .map(|r| {
                        let preview = r.result_text.map(|t| {
                            let chars: String = t.chars().take(512).collect();
                            if t.chars().count() > 512 {
                                format!("{}...", chars)
                            } else {
                                chars
                            }
                        });
                        serde_json::json!({
                            "operation_id": r.operation_id,
                            "tool": r.tool,
                            "session_id": r.session_id,
                            "session_name": r.session_name,
                            "target_summary": r.target_summary,
                            "status": r.status,
                            "created_at_ms": r.created_at_ms,
                            "updated_at_ms": r.updated_at_ms,
                            "result_preview": preview,
                            "error": r.error,
                        })
                    })
                    .collect();
                serde_json::to_string_pretty(&serde_json::json!({
                    "count": items.len(),
                    "limit": limit,
                    "total_tracked": mgr.operations_count(),
                    "operations": items,
                }))
                .map_err(|e| e.to_string())
            }
        }
        "read_terminal_context" => {
            let (target_id, _) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let max_chars = args
                .get("max_chars")
                .and_then(|v| v.as_u64())
                .unwrap_or(8000)
                .min(24_000) as usize;

            let mut raw_ctx = ws_snapshot
                .pane_snapshots
                .get(&target_id)
                .cloned()
                .unwrap_or_default();
            if let Some(upty_mgr) = app.try_state::<crate::pty_shell::UnifiedPtyManager>() {
                if let Some(snap) = upty_mgr.get_live_snapshot(&target_id) {
                    if raw_ctx.trim().is_empty() || snap.is_busy {
                        let live_part = if !snap.live_output.trim().is_empty() {
                            snap.live_output
                        } else {
                            snap.recent_screen
                        };
                        if !live_part.trim().is_empty() {
                            if !raw_ctx.is_empty() {
                                raw_ctx.push_str("\n--- [Live PTY] ---\n");
                            }
                            raw_ctx.push_str(&live_part);
                        }
                    }
                }
            }
            if raw_ctx.trim().is_empty() {
                raw_ctx = "(No terminal output captured yet on this session)".to_string();
            }
            let clean = crate::strip_ansi_and_control_chars(&raw_ctx);
            let final_text = if ws_snapshot.privacy_masking {
                mask_sensitive_text(&clean)
            } else {
                clean
            };
            let total_chars = final_text.chars().count();
            let tail: String = if total_chars > max_chars {
                final_text.chars().skip(total_chars - max_chars).collect()
            } else {
                final_text
            };
            Ok(format!(
                "[Atermio Context | session_id: {} | privacy_masked: {}]\n{}",
                target_id, ws_snapshot.privacy_masking, tail
            ))
        }
        "get_terminal_state" => {
            let (resolved_sid, _) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let upty_mgr = app
                .try_state::<crate::pty_shell::UnifiedPtyManager>()
                .ok_or_else(|| "Unified PTY manager unavailable".to_string())?;
            if let Some(snap) = upty_mgr.get_live_snapshot(&resolved_sid) {
                let json_val = sanitize_live_snapshot_json(snap, ws_snapshot.privacy_masking);
                serde_json::to_string_pretty(&json_val).map_err(|e| e.to_string())
            } else {
                serde_json::to_string_pretty(&serde_json::json!({
                    "session_id": resolved_sid,
                    "unified_pty_active": false,
                    "privacy_masked": ws_snapshot.privacy_masking,
                    "phase": "closed_or_device_engine",
                }))
                .map_err(|e| e.to_string())
            }
        }
        "start_interactive_command" => {
            let command = args
                .get("command")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `command` is required".to_string())?
                .to_string();
            let wait_ms = args
                .get("wait_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(2500)
                .clamp(200, 30_000);
            let approval_timeout_ms = clamp_mcp_approval_timeout_ms(
                args.get("approval_timeout_ms").and_then(|v| v.as_u64()),
            );
            let explanation = args
                .get("explanation")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("External MCP interactive command")
                .to_string();

            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host Shell".to_string());
            let approval_label = format_mcp_approval_session_label(&resolved_sid, sess_cfg.as_ref());
            let was_open_tab = ws_snapshot.open_session_ids.iter().any(|id| id == &resolved_sid);

            let upty_mgr = app
                .try_state::<crate::pty_shell::UnifiedPtyManager>()
                .ok_or_else(|| "Unified PTY manager unavailable".to_string())?
                .inner()
                .clone();
            if !upty_mgr.has_session(&resolved_sid) {
                return Err(format!(
                    "Session '{}' does not have an open Unified Real PTY. Call `open_terminal_session` first to open this host tab in Atermio.",
                    session_label
                ));
            }
            if upty_mgr.is_session_busy(&resolved_sid) {
                return Err(format!(
                    "Session '{}' already has a running interactive command. Use `write_session_stdin`, `get_terminal_state`, or `interrupt_session`.",
                    session_label
                ));
            }

            let (risk_level, risk_reason) = crate::ai::AiEngine::assess_risk(&command);
            let approval_mode = ws_snapshot
                .approval_mode
                .as_deref()
                .unwrap_or("manual")
                .to_string();
            let allowlisted = crate::ai::AiEngine::matches_global_command_allowlist(&command);
            let needs_approval = !allowlisted
                && should_require_mcp_approval(&approval_mode, &risk_level, mcp_skip_approval);

            let req_id = format!("mcp-int-{}", uuid::Uuid::new_v4());
            let approval_state = if needs_approval {
                match await_inbound_mcp_approval(
                    mgr,
                    app,
                    &req_id,
                    &resolved_sid,
                    &approval_label,
                    &command,
                    &explanation,
                    &risk_level,
                    risk_reason.as_deref(),
                    client_hint,
                    approval_timeout_ms,
                )
                .await
                {
                    McpApprovalOutcome::Approved => {
                        verify_session_still_open_after_approval(
                            mgr,
                            app,
                            &resolved_sid,
                            &approval_label,
                            was_open_tab,
                            true,
                        )?;
                        "manual_approved".to_string()
                    }
                    McpApprovalOutcome::Rejected => {
                        return Err(format!(
                            "Operator rejected Inbound MCP interactive command approval on '{}' for: {}",
                            approval_label, command
                        ));
                    }
                    McpApprovalOutcome::TimedOut => {
                        return Err(format!(
                            "Inbound MCP interactive command approval timed out after {}ms (fail-closed reject) on '{}' for: {}",
                            approval_timeout_ms, approval_label, command
                        ));
                    }
                }
            } else if mcp_skip_approval {
                "auto_approved_mcp_bypass".to_string()
            } else if approval_mode == "full" {
                "auto_approved_full".to_string()
            } else {
                "auto_approved_safe".to_string()
            };

            let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Result<crate::pty_shell::UnifiedCommandResult, String>>();
            let mgr_bg = upty_mgr.clone();
            let app_bg = app.clone();
            let sid_bg = resolved_sid.clone();
            let eid_bg = req_id.clone();
            let cmd_bg = command.clone();
            let exp_bg = explanation.clone();
            let client_bg = client_hint.to_string();
            let risk_bg = risk_level.clone();
            let appr_bg = approval_state.clone();
            std::thread::spawn(move || {
                let res = mgr_bg.run_command(app_bg.clone(), &sid_bg, &eid_bg, &cmd_bg, None, None);
                if let Ok(ref ures) = res {
                    let mut combined = ures.stdout.trim_end().to_string();
                    if !ures.stderr.trim().is_empty() {
                        if !combined.is_empty() {
                            combined.push('\n');
                        }
                        combined.push_str(ures.stderr.trim_end());
                    }
                    let clean_out = crate::strip_ansi_and_control_chars(&combined);
                    let _ = app_bg.emit(
                        "copilot-mirror-terminal-block",
                        crate::ai::CopilotMirrorBlockPayload {
                            step_id: eid_bg,
                            session_id: sid_bg,
                            command: cmd_bg,
                            explanation: format!("[MCP: {}] {}", client_bg, exp_bg),
                            risk_level: risk_bg,
                            approval_state: appr_bg,
                            exit_code: ures.exit_code,
                            duration_ms: ures.duration_ms,
                            output: clean_out,
                        },
                    );
                }
                let _ = done_tx.send(res);
            });

            match tokio::time::timeout(Duration::from_millis(wait_ms), done_rx).await {
                Ok(Ok(Ok(ures))) => {
                    let mut out_text = crate::strip_ansi_and_control_chars(&ures.stdout);
                    if ws_snapshot.privacy_masking {
                        out_text = mask_sensitive_text(&out_text);
                    }
                    let state_json = upty_mgr
                        .get_live_snapshot(&resolved_sid)
                        .map(|s| sanitize_live_snapshot_json(s, ws_snapshot.privacy_masking));
                    serde_json::to_string_pretty(&serde_json::json!({
                        "status": "completed",
                        "exit_code": ures.exit_code,
                        "duration_ms": ures.duration_ms,
                        "cwd": ures.cwd,
                        "hostname": ures.hostname,
                        "user": ures.user,
                        "os_name": ures.os_name,
                        "host_key": ures.host_key,
                        "nesting_depth": ures.nesting_depth,
                        "output": out_text,
                        "state": state_json,
                    }))
                    .map_err(|e| e.to_string())
                }
                Ok(Ok(Err(e))) => Err(e),
                Ok(Err(_)) => Err("Interactive command runner terminated unexpectedly".to_string()),
                Err(_) => {
                    // Still running interactively (prompt, REPL, Alt-Screen, NativeCanvas, or streaming)
                    let snap_json = upty_mgr
                        .get_live_snapshot(&resolved_sid)
                        .map(|s| sanitize_live_snapshot_json(s, ws_snapshot.privacy_masking))
                        .unwrap_or_else(|| serde_json::json!({ "unified_pty_active": false }));
                    serde_json::to_string_pretty(&serde_json::json!({
                        "status": "running",
                        "note": "Command is still running interactively. Use `write_session_stdin`, `get_terminal_state`, or `interrupt_session`.",
                        "state": snap_json,
                    }))
                    .map_err(|e| e.to_string())
                }
            }
        }
        "write_session_stdin" => {
            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let approval_label = format_mcp_approval_session_label(&resolved_sid, sess_cfg.as_ref());
            let was_open_tab = ws_snapshot.open_session_ids.iter().any(|id| id == &resolved_sid);
            let raw_data = args
                .get("data")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Parameter `data` is required".to_string())?;
            let append_nl = args
                .get("append_newline")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let wait_ms = args
                .get("wait_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(600)
                .min(10_000);
            let approval_timeout_ms = clamp_mcp_approval_timeout_ms(
                args.get("approval_timeout_ms").and_then(|v| v.as_u64()),
            );

            let upty_mgr = app
                .try_state::<crate::pty_shell::UnifiedPtyManager>()
                .ok_or_else(|| "Unified PTY manager unavailable".to_string())?
                .inner()
                .clone();
            if !upty_mgr.is_session_busy(&resolved_sid) {
                return Err(
                    "Session is currently idle; `write_session_stdin` is only allowed while an interactive command is running. Use `execute_session_command` or `start_interactive_command` instead."
                        .to_string(),
                );
            }

            let payload = if append_nl && !raw_data.ends_with('\r') && !raw_data.ends_with('\n') {
                format!("{}\r", raw_data)
            } else {
                raw_data.to_string()
            };

            if !mcp_skip_approval && (payload.contains('\r') || payload.contains('\n')) {
                let live_snap = upty_mgr.get_live_snapshot(&resolved_sid);
                let (risk_level, risk_reason) =
                    assess_stdin_payload_risk(&payload, live_snap.as_ref());
                if risk_level >= crate::ai::RiskLevel::Warning {
                    let stripped = payload.trim_end_matches(['\r', '\n']);
                    let req_id = format!("mcp-stdin-{}", uuid::Uuid::new_v4());
                    let explanation = args
                        .get("explanation")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("External MCP interactive stdin submission")
                        .to_string();
                    match await_inbound_mcp_approval(
                        mgr,
                        app,
                        &req_id,
                        &resolved_sid,
                        &approval_label,
                        stripped,
                        &explanation,
                        &risk_level,
                        risk_reason.as_deref(),
                        client_hint,
                        approval_timeout_ms,
                    )
                    .await
                    {
                        McpApprovalOutcome::Approved => {
                            verify_session_still_open_after_approval(
                                mgr,
                                app,
                                &resolved_sid,
                                &approval_label,
                                was_open_tab,
                                true,
                            )?;
                            if !upty_mgr.is_session_busy(&resolved_sid) {
                                return Err(format!(
                                    "Aborted after approval: interactive command on '{}' already exited while waiting for approval.",
                                    approval_label
                                ));
                            }
                        }
                        McpApprovalOutcome::Rejected => {
                            return Err(format!(
                                "Operator rejected Inbound MCP stdin approval on '{}' for: {}",
                                approval_label, stripped
                            ));
                        }
                        McpApprovalOutcome::TimedOut => {
                            return Err(format!(
                                "Inbound MCP stdin approval timed out after {}ms (fail-closed reject) on '{}' for: {}",
                                approval_timeout_ms, approval_label, stripped
                            ));
                        }
                    }
                }
            }

            upty_mgr.write_stdin(&resolved_sid, &payload)?;

            let mgr_w = upty_mgr.clone();
            let sid_w = resolved_sid.clone();
            let _ = tokio::task::spawn_blocking(move || {
                mgr_w.wait_until_idle_or_timeout(&sid_w, Duration::from_millis(wait_ms));
            })
            .await;

            let snap_json = upty_mgr
                .get_live_snapshot(&resolved_sid)
                .map(|s| sanitize_live_snapshot_json(s, ws_snapshot.privacy_masking))
                .unwrap_or_else(|| serde_json::json!({ "unified_pty_active": false }));
            serde_json::to_string_pretty(&snap_json).map_err(|e| e.to_string())
        }
        "interrupt_session" => {
            let (resolved_sid, _) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let wait_ms = args
                .get("wait_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(800)
                .min(5_000);
            let upty_mgr = app
                .try_state::<crate::pty_shell::UnifiedPtyManager>()
                .ok_or_else(|| "Unified PTY manager unavailable".to_string())?
                .inner()
                .clone();
            let mgr_w = upty_mgr.clone();
            let sid_w = resolved_sid.clone();
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                mgr_w.interrupt(&sid_w)?;
                mgr_w.wait_until_idle_or_timeout(&sid_w, Duration::from_millis(wait_ms));
                Ok(())
            })
            .await
            .map_err(|e| format!("Interrupt task failed: {}", e))??;

            let snap_json = upty_mgr
                .get_live_snapshot(&resolved_sid)
                .map(|s| sanitize_live_snapshot_json(s, ws_snapshot.privacy_masking))
                .unwrap_or_else(|| serde_json::json!({ "unified_pty_active": false }));
            serde_json::to_string_pretty(&snap_json).map_err(|e| e.to_string())
        }
        "execute_session_command" => {
            let command = args
                .get("command")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `command` is required".to_string())?
                .to_string();
            let explanation = args
                .get("explanation")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("External MCP operational command")
                .to_string();
            let approval_timeout_ms = clamp_mcp_approval_timeout_ms(
                args.get("approval_timeout_ms").and_then(|v| v.as_u64()),
            );
            let explicit_op_id = args.get("operation_id").and_then(|v| v.as_str());

            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host Shell".to_string());
            let approval_label = format_mcp_approval_session_label(&resolved_sid, sess_cfg.as_ref());
            let was_open_tab = ws_snapshot.open_session_ids.iter().any(|id| id == &resolved_sid);

            let (risk_level, risk_reason) = crate::ai::AiEngine::assess_risk(&command);
            let approval_mode = ws_snapshot
                .approval_mode
                .as_deref()
                .unwrap_or("manual")
                .to_string();
            let allowlisted = crate::ai::AiEngine::matches_global_command_allowlist(&command);
            let needs_approval = !allowlisted
                && should_require_mcp_approval(&approval_mode, &risk_level, mcp_skip_approval);

            let op_id = match begin_tracked_mcp_operation(
                mgr,
                explicit_op_id,
                "mcp-in",
                "execute_session_command",
                &resolved_sid,
                &approval_label,
                &command.chars().take(160).collect::<String>(),
                if needs_approval { "pending_approval" } else { "running" },
            ) {
                McpOperationStart::Replay(cached) => return Ok(cached),
                McpOperationStart::Proceed(id) => id,
            };

            let approval_state = if needs_approval {
                match await_inbound_mcp_approval(
                    mgr,
                    app,
                    &op_id,
                    &resolved_sid,
                    &approval_label,
                    &command,
                    &explanation,
                    &risk_level,
                    risk_reason.as_deref(),
                    client_hint,
                    approval_timeout_ms,
                )
                .await
                {
                    McpApprovalOutcome::Approved => {
                        if let Err(err) = verify_session_still_open_after_approval(
                            mgr,
                            app,
                            &resolved_sid,
                            &approval_label,
                            was_open_tab,
                            false,
                        ) {
                            update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                            return Err(err);
                        }
                        update_tracked_mcp_operation(mgr, &op_id, "running", None, None);
                        "manual_approved".to_string()
                    }
                    McpApprovalOutcome::Rejected => {
                        let err = format!(
                            "Operator rejected Inbound MCP command approval on '{}' for command: {}",
                            approval_label, command
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "rejected", None, Some(err.clone()));
                        return Err(err);
                    }
                    McpApprovalOutcome::TimedOut => {
                        let err = format!(
                            "Inbound MCP command approval timed out after {}ms (fail-closed reject) on '{}' for command: {}",
                            approval_timeout_ms, approval_label, command
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "timed_out", None, Some(err.clone()));
                        return Err(err);
                    }
                }
            } else if mcp_skip_approval {
                "auto_approved_mcp_bypass".to_string()
            } else if approval_mode == "full" {
                "auto_approved_full".to_string()
            } else {
                "auto_approved_safe".to_string()
            };

            let timeout_ms = clamp_mcp_exec_timeout_ms(
                args.get("timeout_ms").and_then(|v| v.as_u64()),
            );
            let exec_fut = crate::ai::AiEngine::execute_copilot_terminal_command_with_origin(
                Some(app),
                sess_cfg.as_ref(),
                &command,
                "auto",
                None,
                "mcp",
            );
            let (out, ran_in_fg_repl) = match tokio::time::timeout(
                Duration::from_millis(timeout_ms),
                exec_fut,
            )
            .await
            {
                Ok(Ok(res)) => res,
                Ok(Err(err)) => {
                    update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                    return Err(err);
                }
                Err(_) => {
                    let live_snap = app
                        .try_state::<crate::pty_shell::UnifiedPtyManager>()
                        .and_then(|m| m.get_live_snapshot(&resolved_sid))
                        .map(|s| sanitize_live_snapshot_json(s, ws_snapshot.privacy_masking));
                    let summary = serde_json::json!({
                        "status": "timed_out_still_running",
                        "operation_id": op_id,
                        "session_id": resolved_sid,
                        "session_name": session_label,
                        "timeout_ms": timeout_ms,
                        "privacy_masked": ws_snapshot.privacy_masking,
                        "note": "Command did not complete within timeout_ms (it may be waiting on an interactive prompt or running a long foreground task). Use `get_terminal_state`, `write_session_stdin`, or `interrupt_session`.",
                        "state": live_snap,
                    });
                    let txt = serde_json::to_string_pretty(&summary).map_err(|e| e.to_string())?;
                    update_tracked_mcp_operation(mgr, &op_id, "timed_out", Some(txt.clone()), None);
                    return Ok(txt);
                }
            };

            let mut combined = out.stdout.trim_end().to_string();
            if !out.stderr.trim().is_empty() {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(out.stderr.trim_end());
            }
            let clean_out = crate::strip_ansi_and_control_chars(&combined);

            // Mirror Inbound MCP command execution into the target terminal stream & audit log.
            // When executed inside an active Smart REPL, `repl_execute` already emitted
            // `unified-pty-repl-stmt` to create the REPL statement block; avoid creating a duplicate `$` block.
            if !ran_in_fg_repl {
                let _ = app.emit(
                    "copilot-mirror-terminal-block",
                    crate::ai::CopilotMirrorBlockPayload {
                        step_id: op_id.clone(),
                        session_id: resolved_sid.clone(),
                        command: command.clone(),
                        explanation: format!("[MCP: {}] {}", client_hint, explanation),
                        risk_level,
                        approval_state,
                        exit_code: out.exit_code,
                        duration_ms: out.duration_ms,
                        output: clean_out.clone(),
                    },
                );
            }

            let external_out = if ws_snapshot.privacy_masking {
                mask_sensitive_text(&clean_out)
            } else {
                clean_out
            };

            let result_text = format!(
                "[Session: {} ({}) | Exit Code: {} | Duration: {}ms{} | Privacy Masked: {} | Operation ID: {}]\n{}",
                session_label,
                resolved_sid,
                out.exit_code,
                out.duration_ms,
                out.hostname
                    .as_ref()
                    .map(|h| format!(" | Prompt: {}", h))
                    .unwrap_or_default(),
                if ws_snapshot.privacy_masking { "on" } else { "off" },
                op_id,
                if external_out.trim().is_empty() {
                    "(no stdout/stderr output)".to_string()
                } else {
                    external_out.chars().take(16_000).collect()
                }
            );
            update_tracked_mcp_operation(
                mgr,
                &op_id,
                "completed",
                Some(result_text.clone()),
                None,
            );
            Ok(result_text)
        }
        "list_remote_directory" => {
            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let raw_path = args
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("~")
                .to_string();
            let max_entries = args
                .get("max_entries")
                .and_then(|v| v.as_u64())
                .unwrap_or(200)
                .clamp(1, 1000) as usize;
            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host".to_string());
            let sess_type = sess_cfg
                .as_ref()
                .map(|s| s.session_type.as_str())
                .unwrap_or("local");

            match sess_type {
                "local" | "" => {
                    let p_clone = raw_path.clone();
                    let (current_path, items, total_items, truncated) =
                        tokio::task::spawn_blocking(move || {
                            list_local_dir_for_mcp(&p_clone, max_entries)
                        })
                        .await
                        .map_err(|e| format!("Local directory list task failed: {}", e))??;
                    serde_json::to_string_pretty(&serde_json::json!({
                        "session_id": resolved_sid,
                        "session_name": session_label,
                        "current_path": current_path,
                        "total_items": total_items,
                        "truncated": truncated,
                        "items": items,
                    }))
                    .map_err(|e| e.to_string())
                }
                "ssh" => {
                    let sess = sess_cfg.ok_or_else(|| "SSH session config missing".to_string())?;
                    let app_bg = app.clone();
                    let p_clone = raw_path.clone();
                    let mut dir_res = tokio::task::spawn_blocking(move || {
                        let resolved =
                            crate::file_manager::resolve_sftp_session_with_vault(&app_bg, &sess, true);
                        crate::file_manager::list_sftp_directory(&resolved, &p_clone, false)
                    })
                    .await
                    .map_err(|e| format!("SFTP directory list task failed: {}", e))??;
                    let total_items = dir_res.items.len();
                    let truncated = total_items > max_entries;
                    dir_res.items.truncate(max_entries);
                    serde_json::to_string_pretty(&serde_json::json!({
                        "session_id": resolved_sid,
                        "session_name": session_label,
                        "current_path": dir_res.current_path,
                        "total_items": total_items,
                        "truncated": truncated,
                        "items": dir_res.items,
                    }))
                    .map_err(|e| e.to_string())
                }
                other => Err(format!(
                    "File operations require an SSH or Local session; session '{}' has type '{}'.",
                    session_label, other
                )),
            }
        }
        "read_remote_file" => {
            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `path` is required".to_string())?
                .to_string();
            let max_bytes = args
                .get("max_bytes")
                .and_then(|v| v.as_u64())
                .unwrap_or(131_072)
                .clamp(1024, 1_048_576);
            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host".to_string());
            let sess_type = sess_cfg
                .as_ref()
                .map(|s| s.session_type.as_str())
                .unwrap_or("local");

            let file_res = match sess_type {
                "local" | "" => {
                    let p_clone = path.clone();
                    tokio::task::spawn_blocking(move || -> Result<crate::file_manager::FileContentResult, String> {
                        use std::io::Read;
                        let expanded = expand_local_path(&p_clone);
                        let meta = std::fs::metadata(&expanded)
                            .map_err(|e| format!("Failed to stat '{}': {}", expanded.display(), e))?;
                        if meta.is_dir() {
                            return Err(format!("Path '{}' is a directory, not a file", expanded.display()));
                        }
                        let total_size = meta.len();
                        let mut file = std::fs::File::open(&expanded)
                            .map_err(|e| format!("Failed to open '{}': {}", expanded.display(), e))?;
                        let to_read = total_size.min(max_bytes) as usize;
                        let mut buf = vec![0u8; to_read];
                        file.read_exact(&mut buf)
                            .map_err(|e| format!("Failed to read '{}': {}", expanded.display(), e))?;
                        Ok(crate::file_manager::FileContentResult {
                            content: String::from_utf8_lossy(&buf).to_string(),
                            size: total_size,
                            truncated: total_size > max_bytes,
                        })
                    })
                    .await
                    .map_err(|e| format!("Local file read task failed: {}", e))??
                }
                "ssh" => {
                    let sess = sess_cfg.ok_or_else(|| "SSH session config missing".to_string())?;
                    let app_bg = app.clone();
                    let p_clone = path.clone();
                    tokio::task::spawn_blocking(move || {
                        let resolved =
                            crate::file_manager::resolve_sftp_session_with_vault(&app_bg, &sess, true);
                        crate::file_manager::read_sftp_file(&resolved, &p_clone, Some(max_bytes))
                    })
                    .await
                    .map_err(|e| format!("SFTP read file task failed: {}", e))??
                }
                other => {
                    return Err(format!(
                        "File operations require an SSH or Local session; session '{}' has type '{}'.",
                        session_label, other
                    ));
                }
            };

            let content = if ws_snapshot.privacy_masking {
                mask_sensitive_text(&file_res.content)
            } else {
                file_res.content
            };
            serde_json::to_string_pretty(&serde_json::json!({
                "session_id": resolved_sid,
                "session_name": session_label,
                "path": path,
                "size": file_res.size,
                "truncated": file_res.truncated,
                "privacy_masked": ws_snapshot.privacy_masking,
                "content": content,
            }))
            .map_err(|e| e.to_string())
        }
        "write_remote_file" => {
            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `path` is required".to_string())?
                .to_string();
            let content = args
                .get("content")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Parameter `content` is required".to_string())?
                .to_string();
            if content.len() > 2 * 1024 * 1024 {
                return Err(
                    "Inline `write_remote_file` content exceeds 2MB limit; use `upload_file_to_session` for large or binary files."
                        .to_string(),
                );
            }
            let explanation = args
                .get("explanation")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("External MCP remote file write")
                .to_string();
            let approval_timeout_ms = clamp_mcp_approval_timeout_ms(
                args.get("approval_timeout_ms").and_then(|v| v.as_u64()),
            );
            let explicit_op_id = args.get("operation_id").and_then(|v| v.as_str());
            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host".to_string());
            let approval_label = format_mcp_approval_session_label(&resolved_sid, sess_cfg.as_ref());
            let was_open_tab = ws_snapshot.open_session_ids.iter().any(|id| id == &resolved_sid);
            let sess_type = sess_cfg
                .as_ref()
                .map(|s| s.session_type.as_str())
                .unwrap_or("local");
            if !matches!(sess_type, "ssh" | "local" | "") {
                return Err(format!(
                    "File operations require an SSH or Local session; session '{}' has type '{}'.",
                    session_label, sess_type
                ));
            }

            let (risk_level, risk_reason) = assess_remote_file_write_risk(&path);
            let approval_mode = ws_snapshot
                .approval_mode
                .as_deref()
                .unwrap_or("manual")
                .to_string();
            let needs_approval =
                should_require_mcp_approval(&approval_mode, &risk_level, mcp_skip_approval);
            let action_summary = format!("write_remote_file {} ({} bytes)", path, content.len());
            let op_id = match begin_tracked_mcp_operation(
                mgr,
                explicit_op_id,
                "mcp-write",
                "write_remote_file",
                &resolved_sid,
                &approval_label,
                &action_summary,
                if needs_approval { "pending_approval" } else { "running" },
            ) {
                McpOperationStart::Replay(cached) => return Ok(cached),
                McpOperationStart::Proceed(id) => id,
            };

            let approval_state = if needs_approval {
                match await_inbound_mcp_approval(
                    mgr,
                    app,
                    &op_id,
                    &resolved_sid,
                    &approval_label,
                    &action_summary,
                    &explanation,
                    &risk_level,
                    risk_reason.as_deref(),
                    client_hint,
                    approval_timeout_ms,
                )
                .await
                {
                    McpApprovalOutcome::Approved => {
                        if let Err(err) = verify_session_still_open_after_approval(
                            mgr,
                            app,
                            &resolved_sid,
                            &approval_label,
                            was_open_tab,
                            false,
                        ) {
                            update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                            return Err(err);
                        }
                        update_tracked_mcp_operation(mgr, &op_id, "running", None, None);
                        "manual_approved".to_string()
                    }
                    McpApprovalOutcome::Rejected => {
                        let err = format!(
                            "Operator rejected Inbound MCP file write approval on '{}' for: {}",
                            approval_label, path
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "rejected", None, Some(err.clone()));
                        return Err(err);
                    }
                    McpApprovalOutcome::TimedOut => {
                        let err = format!(
                            "Inbound MCP file write approval timed out after {}ms (fail-closed reject) on '{}' for: {}",
                            approval_timeout_ms, approval_label, path
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "timed_out", None, Some(err.clone()));
                        return Err(err);
                    }
                }
            } else if mcp_skip_approval {
                "auto_approved_mcp_bypass".to_string()
            } else if approval_mode == "full" {
                "auto_approved_full".to_string()
            } else {
                "auto_approved_safe".to_string()
            };

            let started = std::time::Instant::now();
            let bytes_written = content.len();
            let write_res: Result<(), String> = match sess_type {
                "local" | "" => {
                    let p_clone = path.clone();
                    let c_clone = content.clone();
                    tokio::task::spawn_blocking(move || -> Result<(), String> {
                        let expanded = expand_local_path(&p_clone);
                        if let Some(parent) = expanded.parent() {
                            if !parent.as_os_str().is_empty() {
                                std::fs::create_dir_all(parent).map_err(|e| {
                                    format!("Failed to create parent directory '{}': {}", parent.display(), e)
                                })?;
                            }
                        }
                        std::fs::write(&expanded, c_clone.as_bytes())
                            .map_err(|e| format!("Failed writing local file '{}': {}", expanded.display(), e))
                    })
                    .await
                    .map_err(|e| format!("Local write task failed: {}", e))
                    .and_then(|r| r)
                }
                "ssh" => {
                    let sess = sess_cfg.ok_or_else(|| "SSH session config missing".to_string())?;
                    let app_bg = app.clone();
                    let p_clone = path.clone();
                    let c_clone = content.clone();
                    tokio::task::spawn_blocking(move || {
                        let resolved =
                            crate::file_manager::resolve_sftp_session_with_vault(&app_bg, &sess, true);
                        crate::file_manager::write_sftp_file(&resolved, &p_clone, &c_clone)
                    })
                    .await
                    .map_err(|e| format!("SFTP write task failed: {}", e))
                    .and_then(|r| r)
                }
                _ => unreachable!(),
            };
            if let Err(err) = write_res {
                update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                return Err(err);
            }
            let duration_ms = started.elapsed().as_millis() as u64;

            let _ = app.emit(
                "copilot-mirror-terminal-block",
                crate::ai::CopilotMirrorBlockPayload {
                    step_id: op_id.clone(),
                    session_id: resolved_sid.clone(),
                    command: action_summary,
                    explanation: format!("[MCP: {}] {}", client_hint, explanation),
                    risk_level,
                    approval_state: approval_state.clone(),
                    exit_code: 0,
                    duration_ms,
                    output: format!("Wrote {} bytes to {}", bytes_written, path),
                },
            );

            let res_json = serde_json::to_string_pretty(&serde_json::json!({
                "status": "written",
                "operation_id": op_id,
                "session_id": resolved_sid,
                "session_name": session_label,
                "path": path,
                "bytes_written": bytes_written,
                "duration_ms": duration_ms,
                "approval_state": approval_state,
            }))
            .map_err(|e| e.to_string())?;
            update_tracked_mcp_operation(mgr, &op_id, "completed", Some(res_json.clone()), None);
            Ok(res_json)
        }
        "upload_file_to_session" => {
            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let raw_local = args
                .get("local_path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `local_path` is required".to_string())?;
            let raw_remote = args
                .get("remote_path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `remote_path` is required".to_string())?;
            let explanation = args
                .get("explanation")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("External MCP file upload")
                .to_string();
            let timeout_ms = args
                .get("timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(180_000)
                .clamp(5_000, 600_000);
            let approval_timeout_ms = clamp_mcp_approval_timeout_ms(
                args.get("approval_timeout_ms").and_then(|v| v.as_u64()),
            );
            let explicit_op_id = args.get("operation_id").and_then(|v| v.as_str());

            let local_buf = expand_local_path(raw_local);
            let local_meta = std::fs::metadata(&local_buf).map_err(|e| {
                format!("Local source file '{}' is not accessible: {}", local_buf.display(), e)
            })?;
            if !local_meta.is_file() {
                return Err(format!(
                    "Local path '{}' is not a regular file (directories are not supported by upload_file_to_session).",
                    local_buf.display()
                ));
            }
            let total_bytes = local_meta.len();
            let local_str = local_buf.to_string_lossy().to_string();
            let remote_dest = resolve_upload_remote_dest(raw_remote, &local_buf);

            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host".to_string());
            let approval_label = format_mcp_approval_session_label(&resolved_sid, sess_cfg.as_ref());
            let was_open_tab = ws_snapshot.open_session_ids.iter().any(|id| id == &resolved_sid);
            let sess_type = sess_cfg
                .as_ref()
                .map(|s| s.session_type.as_str())
                .unwrap_or("local");
            if !matches!(sess_type, "ssh" | "local" | "") {
                return Err(format!(
                    "File upload requires an SSH or Local session; session '{}' has type '{}'.",
                    session_label, sess_type
                ));
            }

            let (risk_level, risk_reason) = assess_remote_file_write_risk(&remote_dest);
            let approval_mode = ws_snapshot
                .approval_mode
                .as_deref()
                .unwrap_or("manual")
                .to_string();
            let needs_approval =
                should_require_mcp_approval(&approval_mode, &risk_level, mcp_skip_approval);
            let action_summary = format!(
                "upload {} -> {} ({} bytes)",
                local_str, remote_dest, total_bytes
            );
            let op_id = match begin_tracked_mcp_operation(
                mgr,
                explicit_op_id,
                "mcp-upload",
                "upload_file_to_session",
                &resolved_sid,
                &approval_label,
                &action_summary,
                if needs_approval { "pending_approval" } else { "running" },
            ) {
                McpOperationStart::Replay(cached) => return Ok(cached),
                McpOperationStart::Proceed(id) => id,
            };

            let approval_state = if needs_approval {
                match await_inbound_mcp_approval(
                    mgr,
                    app,
                    &op_id,
                    &resolved_sid,
                    &approval_label,
                    &action_summary,
                    &explanation,
                    &risk_level,
                    risk_reason.as_deref(),
                    client_hint,
                    approval_timeout_ms,
                )
                .await
                {
                    McpApprovalOutcome::Approved => {
                        if let Err(err) = verify_session_still_open_after_approval(
                            mgr,
                            app,
                            &resolved_sid,
                            &approval_label,
                            was_open_tab,
                            false,
                        ) {
                            update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                            return Err(err);
                        }
                        update_tracked_mcp_operation(mgr, &op_id, "running", None, None);
                        "manual_approved".to_string()
                    }
                    McpApprovalOutcome::Rejected => {
                        let err = format!(
                            "Operator rejected Inbound MCP upload approval on '{}' for: {} -> {}",
                            approval_label, local_str, remote_dest
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "rejected", None, Some(err.clone()));
                        return Err(err);
                    }
                    McpApprovalOutcome::TimedOut => {
                        let err = format!(
                            "Inbound MCP upload approval timed out after {}ms (fail-closed reject) on '{}' for: {} -> {}",
                            approval_timeout_ms, approval_label, local_str, remote_dest
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "timed_out", None, Some(err.clone()));
                        return Err(err);
                    }
                }
            } else if mcp_skip_approval {
                "auto_approved_mcp_bypass".to_string()
            } else if approval_mode == "full" {
                "auto_approved_full".to_string()
            } else {
                "auto_approved_safe".to_string()
            };

            let started = std::time::Instant::now();
            let transfer_res: Result<(), String> = match sess_type {
                "local" | "" => {
                    let src_c = local_buf.clone();
                    let dst_c = expand_local_path(&remote_dest);
                    tokio::task::spawn_blocking(move || -> Result<(), String> {
                        if let Some(parent) = dst_c.parent() {
                            if !parent.as_os_str().is_empty() {
                                std::fs::create_dir_all(parent).map_err(|e| {
                                    format!("Failed to create destination directory '{}': {}", parent.display(), e)
                                })?;
                            }
                        }
                        std::fs::copy(&src_c, &dst_c)
                            .map(|_| ())
                            .map_err(|e| format!("Failed copying local file: {}", e))
                    })
                    .await
                    .map_err(|e| format!("Local copy task failed: {}", e))
                    .and_then(|r| r)
                }
                "ssh" => {
                    let sess = sess_cfg.ok_or_else(|| "SSH session config missing".to_string())?;
                    let fm_state = app
                        .try_state::<crate::file_manager::FileManagerState>()
                        .ok_or_else(|| "FileManager state unavailable".to_string())?
                        .inner()
                        .clone();
                    let app_bg = app.clone();
                    let task_id = op_id.clone();
                    let local_c = local_str.clone();
                    let remote_c = remote_dest.clone();
                    let upload_fut = tokio::task::spawn_blocking(move || {
                        let resolved = crate::file_manager::resolve_sftp_session_with_vault(
                            &app_bg, &sess, true,
                        );
                        crate::file_manager::upload_sftp_file(
                            app_bg, fm_state, task_id, resolved, local_c, remote_c, false,
                        )
                    });
                    match tokio::time::timeout(Duration::from_millis(timeout_ms), upload_fut).await
                    {
                        Ok(Ok(res)) => res,
                        Ok(Err(e)) => Err(format!("SFTP upload task join error: {}", e)),
                        Err(_) => {
                            if let Some(fm) = app.try_state::<crate::file_manager::FileManagerState>() {
                                fm.cancel_task(&op_id);
                            }
                            let err = format!("SFTP upload timed out after {}ms", timeout_ms);
                            update_tracked_mcp_operation(mgr, &op_id, "timed_out", None, Some(err.clone()));
                            return Err(err);
                        }
                    }
                }
                _ => unreachable!(),
            };
            if let Err(err) = transfer_res {
                update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                return Err(err);
            }
            let duration_ms = started.elapsed().as_millis() as u64;

            let _ = app.emit(
                "copilot-mirror-terminal-block",
                crate::ai::CopilotMirrorBlockPayload {
                    step_id: op_id.clone(),
                    session_id: resolved_sid.clone(),
                    command: action_summary,
                    explanation: format!("[MCP: {}] {}", client_hint, explanation),
                    risk_level,
                    approval_state: approval_state.clone(),
                    exit_code: 0,
                    duration_ms,
                    output: format!(
                        "Uploaded {} -> {} ({} bytes in {}ms)",
                        local_str, remote_dest, total_bytes, duration_ms
                    ),
                },
            );

            let res_json = serde_json::to_string_pretty(&serde_json::json!({
                "status": "uploaded",
                "operation_id": op_id,
                "session_id": resolved_sid,
                "session_name": session_label,
                "local_path": local_str.replace('\\', "/"),
                "remote_path": remote_dest,
                "bytes_transferred": total_bytes,
                "duration_ms": duration_ms,
                "approval_state": approval_state,
            }))
            .map_err(|e| e.to_string())?;
            update_tracked_mcp_operation(mgr, &op_id, "completed", Some(res_json.clone()), None);
            Ok(res_json)
        }
        "download_file_from_session" => {
            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let remote_src = args
                .get("remote_path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `remote_path` is required".to_string())?
                .to_string();
            let raw_local = args
                .get("local_path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `local_path` is required".to_string())?;
            let explanation = args
                .get("explanation")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("External MCP file download")
                .to_string();
            let timeout_ms = args
                .get("timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(180_000)
                .clamp(5_000, 600_000);
            let approval_timeout_ms = clamp_mcp_approval_timeout_ms(
                args.get("approval_timeout_ms").and_then(|v| v.as_u64()),
            );
            let explicit_op_id = args.get("operation_id").and_then(|v| v.as_str());

            let local_dest_buf = resolve_download_local_dest(raw_local, &remote_src)?;
            let local_dest_str = local_dest_buf.to_string_lossy().to_string();
            let already_exists = local_dest_buf.exists();

            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host".to_string());
            let approval_label = format_mcp_approval_session_label(&resolved_sid, sess_cfg.as_ref());
            let was_open_tab = ws_snapshot.open_session_ids.iter().any(|id| id == &resolved_sid);
            let sess_type = sess_cfg
                .as_ref()
                .map(|s| s.session_type.as_str())
                .unwrap_or("local");
            if !matches!(sess_type, "ssh" | "local" | "") {
                return Err(format!(
                    "File download requires an SSH or Local session; session '{}' has type '{}'.",
                    session_label, sess_type
                ));
            }

            let (risk_level, risk_reason) =
                assess_local_file_write_risk(&local_dest_str, already_exists);
            let approval_mode = ws_snapshot
                .approval_mode
                .as_deref()
                .unwrap_or("manual")
                .to_string();
            let needs_approval =
                should_require_mcp_approval(&approval_mode, &risk_level, mcp_skip_approval);
            let action_summary = format!("download {} -> {}", remote_src, local_dest_str);
            let op_id = match begin_tracked_mcp_operation(
                mgr,
                explicit_op_id,
                "mcp-download",
                "download_file_from_session",
                &resolved_sid,
                &approval_label,
                &action_summary,
                if needs_approval { "pending_approval" } else { "running" },
            ) {
                McpOperationStart::Replay(cached) => return Ok(cached),
                McpOperationStart::Proceed(id) => id,
            };

            let approval_state = if needs_approval {
                match await_inbound_mcp_approval(
                    mgr,
                    app,
                    &op_id,
                    &resolved_sid,
                    &approval_label,
                    &action_summary,
                    &explanation,
                    &risk_level,
                    risk_reason.as_deref(),
                    client_hint,
                    approval_timeout_ms,
                )
                .await
                {
                    McpApprovalOutcome::Approved => {
                        if let Err(err) = verify_session_still_open_after_approval(
                            mgr,
                            app,
                            &resolved_sid,
                            &approval_label,
                            was_open_tab,
                            false,
                        ) {
                            update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                            return Err(err);
                        }
                        update_tracked_mcp_operation(mgr, &op_id, "running", None, None);
                        "manual_approved".to_string()
                    }
                    McpApprovalOutcome::Rejected => {
                        let err = format!(
                            "Operator rejected Inbound MCP download approval on '{}' for: {} -> {}",
                            approval_label, remote_src, local_dest_str
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "rejected", None, Some(err.clone()));
                        return Err(err);
                    }
                    McpApprovalOutcome::TimedOut => {
                        let err = format!(
                            "Inbound MCP download approval timed out after {}ms (fail-closed reject) on '{}' for: {} -> {}",
                            approval_timeout_ms, approval_label, remote_src, local_dest_str
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "timed_out", None, Some(err.clone()));
                        return Err(err);
                    }
                }
            } else if mcp_skip_approval {
                "auto_approved_mcp_bypass".to_string()
            } else if approval_mode == "full" {
                "auto_approved_full".to_string()
            } else {
                "auto_approved_safe".to_string()
            };

            if let Some(parent) = local_dest_buf.parent() {
                if !parent.as_os_str().is_empty() {
                    if let Err(e) = std::fs::create_dir_all(parent) {
                        let err = format!(
                            "Failed to create local destination directory '{}': {}",
                            parent.display(),
                            e
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                        return Err(err);
                    }
                }
            }

            let started = std::time::Instant::now();
            let transfer_res: Result<(), String> = match sess_type {
                "local" | "" => {
                    let src_c = expand_local_path(&remote_src);
                    let dst_c = local_dest_buf.clone();
                    tokio::task::spawn_blocking(move || -> Result<(), String> {
                        std::fs::copy(&src_c, &dst_c)
                            .map(|_| ())
                            .map_err(|e| format!("Failed copying local file: {}", e))
                    })
                    .await
                    .map_err(|e| format!("Local copy task failed: {}", e))
                    .and_then(|r| r)
                }
                "ssh" => {
                    let sess = sess_cfg.ok_or_else(|| "SSH session config missing".to_string())?;
                    let fm_state = app
                        .try_state::<crate::file_manager::FileManagerState>()
                        .ok_or_else(|| "FileManager state unavailable".to_string())?
                        .inner()
                        .clone();
                    let app_bg = app.clone();
                    let task_id = op_id.clone();
                    let remote_c = remote_src.clone();
                    let local_c = local_dest_str.clone();
                    let download_fut = tokio::task::spawn_blocking(move || {
                        let resolved = crate::file_manager::resolve_sftp_session_with_vault(
                            &app_bg, &sess, true,
                        );
                        crate::file_manager::download_sftp_file(
                            app_bg, fm_state, task_id, resolved, remote_c, local_c, false,
                        )
                    });
                    match tokio::time::timeout(Duration::from_millis(timeout_ms), download_fut)
                        .await
                    {
                        Ok(Ok(res)) => res,
                        Ok(Err(e)) => Err(format!("SFTP download task join error: {}", e)),
                        Err(_) => {
                            if let Some(fm) = app.try_state::<crate::file_manager::FileManagerState>() {
                                fm.cancel_task(&op_id);
                            }
                            let err = format!("SFTP download timed out after {}ms", timeout_ms);
                            update_tracked_mcp_operation(mgr, &op_id, "timed_out", None, Some(err.clone()));
                            return Err(err);
                        }
                    }
                }
                _ => unreachable!(),
            };
            if let Err(err) = transfer_res {
                update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                return Err(err);
            }
            let duration_ms = started.elapsed().as_millis() as u64;
            let bytes_transferred = std::fs::metadata(&local_dest_buf).map(|m| m.len()).unwrap_or(0);

            let _ = app.emit(
                "copilot-mirror-terminal-block",
                crate::ai::CopilotMirrorBlockPayload {
                    step_id: op_id.clone(),
                    session_id: resolved_sid.clone(),
                    command: action_summary,
                    explanation: format!("[MCP: {}] {}", client_hint, explanation),
                    risk_level,
                    approval_state: approval_state.clone(),
                    exit_code: 0,
                    duration_ms,
                    output: format!(
                        "Downloaded {} -> {} ({} bytes in {}ms)",
                        remote_src, local_dest_str, bytes_transferred, duration_ms
                    ),
                },
            );

            let res_json = serde_json::to_string_pretty(&serde_json::json!({
                "status": "downloaded",
                "operation_id": op_id,
                "session_id": resolved_sid,
                "session_name": session_label,
                "remote_path": remote_src,
                "local_path": local_dest_str.replace('\\', "/"),
                "bytes_transferred": bytes_transferred,
                "duration_ms": duration_ms,
                "approval_state": approval_state,
            }))
            .map_err(|e| e.to_string())?;
            update_tracked_mcp_operation(mgr, &op_id, "completed", Some(res_json.clone()), None);
            Ok(res_json)
        }
        "probe_switch_cli_help" => {
            let sid = args
                .get("session_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `session_id` is required".to_string())?;
            let prefix = args
                .get("prefix")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let matched_sess = find_best_mcp_session(&ws_snapshot, sid)?;
            let resolved_sid = matched_sess.map(|s| s.id.as_str()).unwrap_or(sid);
            let dm = crate::device::DeviceSessionManager::new();
            if !dm.has_session(resolved_sid) {
                if let Some(sess_cfg) = matched_sess {
                    if sess_cfg.session_type == "serial" {
                        let _ = dm.connect_serial(app.clone(), sess_cfg, None).await;
                    } else if sess_cfg.session_type == "telnet" {
                        let _ = dm.connect_telnet(app.clone(), sess_cfg, None).await;
                    }
                }
            }
            let help_text = if dm.has_session(resolved_sid) {
                dm.probe_help(None, resolved_sid, prefix, None, || false).await?
            } else if crate::remote::is_ssh_session_switch(resolved_sid) {
                let sid_owned = resolved_sid.to_string();
                let prefix_owned = prefix.to_string();
                tokio::task::spawn_blocking(move || {
                    crate::remote::probe_switch_help_streaming(
                        &sid_owned,
                        &prefix_owned,
                        true,
                        |_| {},
                        || false,
                    )
                })
                .await
                .map_err(|e| format!("SSH switch help probe task failed: {}", e))??
            } else {
                dm.probe_help(None, resolved_sid, prefix, None, || false).await?
            };
            Ok(if help_text.trim().is_empty() {
                "(No '?' CLI help returned by device)".to_string()
            } else {
                help_text
            })
        }
        "search_ops_knowledge_base" => {
            if !ws_snapshot.kb_enabled {
                return Ok("Local DevOps Knowledge Base is currently disabled in Atermio.".to_string());
            }
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let top_k = args
                .get("top_k")
                .and_then(|v| v.as_u64())
                .unwrap_or(4)
                .clamp(1, 8) as usize;
            let srcs = ws_snapshot.kb_sources.clone();
            let hits = tokio::task::spawn_blocking(move || {
                crate::kb::search_knowledge(&query, &srcs, top_k)
            })
            .await
            .map_err(|e| format!("KB search join error: {}", e))?;

            if hits.is_empty() {
                return Ok("No matching documents found in Atermio Knowledge Base.".to_string());
            }
            let formatted: Vec<String> = hits
                .into_iter()
                .map(|h| {
                    format!(
                        "[Doc: {} | Path: {} | Line {} | Score {:.2}]\n{}",
                        h.doc_title, h.path, h.start_line, h.score, h.snippet
                    )
                })
                .collect();
            Ok(formatted.join("\n\n---\n\n"))
        }
        "read_ops_knowledge_doc" => {
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let start_line = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            let max_lines = args.get("max_lines").and_then(|v| v.as_u64()).unwrap_or(120) as usize;
            let srcs = ws_snapshot.kb_sources.clone();
            tokio::task::spawn_blocking(move || {
                crate::kb::read_knowledge_document(&path, &srcs, start_line, max_lines)
            })
            .await
            .map_err(|e| format!("KB read join error: {}", e))?
        }
        "list_scheduled_tasks" => {
            let sched = app
                .try_state::<crate::scheduler::SchedulerManager>()
                .ok_or_else(|| "Scheduler manager unavailable".to_string())?;
            let tasks: Vec<serde_json::Value> = sched
                .list_tasks_snapshot()
                .into_iter()
                .map(|t| {
                    serde_json::json!({
                        "id": t.id,
                        "name": t.name,
                        "enabled": t.enabled,
                        "target_session_ids": t.target_session_ids,
                        "cron": crate::scheduler::effective_cron_expr(&t.schedule),
                        "risk_level": t.risk_level,
                        "mcp_triggerable": t.mcp_triggerable,
                        "run_count": t.run_count,
                        "last_run_at_ms": t.last_run_at_ms,
                        "last_status": t.last_status,
                    })
                })
                .collect();
            serde_json::to_string_pretty(&tasks).map_err(|e| e.to_string())
        }
        "trigger_scheduled_task" => {
            let target = args
                .get("task_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Parameter `task_id` is required".to_string())?;
            let sched = app
                .try_state::<crate::scheduler::SchedulerManager>()
                .ok_or_else(|| "Scheduler manager unavailable".to_string())?;
            let task = sched
                .list_tasks_snapshot()
                .into_iter()
                .find(|t| t.id == target || t.name.eq_ignore_ascii_case(target))
                .ok_or_else(|| format!("Scheduled task '{}' not found. Call list_scheduled_tasks first.", target))?;
            if !task.mcp_triggerable {
                return Err(format!(
                    "Scheduled task '{}' is not enabled for external MCP triggering (`mcp_triggerable: false`).",
                    task.name
                ));
            }
            let rec = sched.execute_task_by_id(app, &task.id, "mcp").await?;
            serde_json::to_string_pretty(&rec).map_err(|e| e.to_string())
        }
        _ => Err(format!("Unknown Atermio MCP tool '{}'", tool_name)),
    }
}

fn resolve_gui_coordinates(
    raw_x: f64,
    raw_y: f64,
    remote_w: u32,
    remote_h: u32,
    coord_space: &str,
) -> (i32, i32) {
    let max_x = remote_w.saturating_sub(1) as f64;
    let max_y = remote_h.saturating_sub(1) as f64;
    if coord_space.eq_ignore_ascii_case("normalized_1000") {
        let nx = (raw_x.clamp(0.0, 1000.0) / 1000.0 * max_x).round() as i32;
        let ny = (raw_y.clamp(0.0, 1000.0) / 1000.0 * max_y).round() as i32;
        (nx.clamp(0, max_x as i32), ny.clamp(0, max_y as i32))
    } else {
        (
            raw_x.round().clamp(0.0, max_x) as i32,
            raw_y.round().clamp(0.0, max_y) as i32,
        )
    }
}

async fn capture_graphical_screen_blocks(
    app: &AppHandle,
    resolved_sid: &str,
    sess_type: &str,
    session_label: &str,
    max_width: u32,
    region: Option<(u32, u32, u32, u32)>,
) -> Result<(Vec<serde_json::Value>, u32, u32), String> {
    let (remote_w, remote_h, rgba) = match sess_type {
        "rdp" => {
            let rdp_mgr = app
                .try_state::<crate::rdp_embed::EmbeddedRdpManager>()
                .ok_or_else(|| "Embedded RDP manager unavailable".to_string())?;
            rdp_mgr.capture_rgba_from_app(app, resolved_sid).await?
        }
        "vnc" => {
            let gfx_mgr = app
                .try_state::<crate::graphical::GraphicalSessionManager>()
                .ok_or_else(|| "Graphical session manager unavailable".to_string())?;
            gfx_mgr.capture_vnc_rgba(resolved_sid)?
        }
        other => {
            return Err(format!(
                "Session '{}' has type '{}', which does not support MCP screen capture (only RDP and VNC are supported).",
                session_label, other
            ));
        }
    };

    let (work_w, work_h, work_rgba, cropped_region) = if let Some((rx, ry, rw, rh)) = region {
        let (cw, ch, buf) = crate::graphical::crop_rgba_region(remote_w, remote_h, &rgba, rx, ry, rw, rh)?;
        (cw, ch, buf, Some(serde_json::json!({ "x": rx, "y": ry, "width": cw, "height": ch })))
    } else {
        (remote_w, remote_h, rgba, None)
    };

    let (img_w, img_h, final_rgba) =
        crate::graphical::downscale_rgba_if_needed(work_w, work_h, &work_rgba, max_width);
    let png_bytes = crate::graphical::encode_rgba_to_png_bytes(img_w, img_h, &final_rgba)?;
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);

    let meta = serde_json::json!({
        "session_id": resolved_sid,
        "session_name": session_label,
        "protocol": sess_type,
        "remote_width": remote_w,
        "remote_height": remote_h,
        "image_width": img_w,
        "image_height": img_h,
        "png_bytes": png_bytes.len(),
        "coordinate_space": "remote_pixels",
        "region": cropped_region,
    });
    let meta_text = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;

    Ok((
        vec![
            serde_json::json!({
                "type": "image",
                "data": b64,
                "mimeType": "image/png"
            }),
            serde_json::json!({
                "type": "text",
                "text": meta_text
            }),
        ],
        remote_w,
        remote_h,
    ))
}

async fn execute_single_gui_action(
    app: &AppHandle,
    resolved_sid: &str,
    sess_type: &str,
    remote_w: u32,
    remote_h: u32,
    coord_space: &str,
    action_obj: &serde_json::Value,
) -> Result<String, String> {
    let kind = action_obj
        .get("action")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Each GUI action object requires an `action` field".to_string())?;

    if kind == "wait" {
        let ms = action_obj
            .get("ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(500)
            .clamp(50, 5_000);
        tokio::time::sleep(Duration::from_millis(ms)).await;
        return Ok(format!("wait({}ms)", ms));
    }

    match sess_type {
        "rdp" => {
            let rdp_mgr = app
                .try_state::<crate::rdp_embed::EmbeddedRdpManager>()
                .ok_or_else(|| "Embedded RDP manager unavailable".to_string())?;
            match kind {
                "move" => {
                    let x = action_obj.get("x").and_then(|v| v.as_f64()).ok_or("`x` required for move")?;
                    let y = action_obj.get("y").and_then(|v| v.as_f64()).ok_or("`y` required for move")?;
                    let (px, py) = resolve_gui_coordinates(x, y, remote_w, remote_h, coord_space);
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "move", px, py, "left", 0).await?;
                    Ok(format!("move({},{})", px, py))
                }
                "click" | "right_click" | "middle_click" => {
                    let x = action_obj.get("x").and_then(|v| v.as_f64()).ok_or("`x` required for click")?;
                    let y = action_obj.get("y").and_then(|v| v.as_f64()).ok_or("`y` required for click")?;
                    let (px, py) = resolve_gui_coordinates(x, y, remote_w, remote_h, coord_space);
                    let btn = match kind {
                        "right_click" => "right",
                        "middle_click" => "middle",
                        _ => "left",
                    };
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "down", px, py, btn, 0).await?;
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "up", px, py, btn, 0).await?;
                    Ok(format!("{}({},{})", kind, px, py))
                }
                "double_click" => {
                    let x = action_obj.get("x").and_then(|v| v.as_f64()).ok_or("`x` required for double_click")?;
                    let y = action_obj.get("y").and_then(|v| v.as_f64()).ok_or("`y` required for double_click")?;
                    let (px, py) = resolve_gui_coordinates(x, y, remote_w, remote_h, coord_space);
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "down", px, py, "left", 0).await?;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "up", px, py, "left", 0).await?;
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "dblclick", px, py, "left", 0).await?;
                    Ok(format!("double_click({},{})", px, py))
                }
                "drag" => {
                    let sx = action_obj.get("x").or_else(|| action_obj.get("from_x")).and_then(|v| v.as_f64()).ok_or("`x` required for drag")?;
                    let sy = action_obj.get("y").or_else(|| action_obj.get("from_y")).and_then(|v| v.as_f64()).ok_or("`y` required for drag")?;
                    let ex = action_obj.get("to_x").and_then(|v| v.as_f64()).ok_or("`to_x` required for drag")?;
                    let ey = action_obj.get("to_y").and_then(|v| v.as_f64()).ok_or("`to_y` required for drag")?;
                    let (p0x, p0y) = resolve_gui_coordinates(sx, sy, remote_w, remote_h, coord_space);
                    let (p1x, p1y) = resolve_gui_coordinates(ex, ey, remote_w, remote_h, coord_space);
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "down", p0x, p0y, "left", 0).await?;
                    for step in 1..=6 {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let ix = p0x + (p1x - p0x) * step / 6;
                        let iy = p0y + (p1y - p0y) * step / 6;
                        rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "move_pressed", ix, iy, "left", 0).await?;
                    }
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "up", p1x, p1y, "left", 0).await?;
                    Ok(format!("drag({},{})->({},{})", p0x, p0y, p1x, p1y))
                }
                "scroll" => {
                    let x = action_obj.get("x").and_then(|v| v.as_f64()).unwrap_or((remote_w / 2) as f64);
                    let y = action_obj.get("y").and_then(|v| v.as_f64()).unwrap_or((remote_h / 2) as f64);
                    let delta_y = action_obj.get("delta_y").and_then(|v| v.as_i64()).unwrap_or(-3) as i32;
                    let (px, py) = resolve_gui_coordinates(x, y, remote_w, remote_h, coord_space);
                    rdp_mgr.send_mouse_event_from_app(app, resolved_sid, "wheel", px, py, "left", delta_y).await?;
                    Ok(format!("scroll({},{},delta={})", px, py, delta_y))
                }
                "key_combo" => {
                    let keys: Vec<String> = action_obj
                        .get("keys")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|k| k.as_str().map(str::to_string)).collect())
                        .unwrap_or_default();
                    if keys.is_empty() {
                        return Err("`keys` array is required for key_combo".to_string());
                    }
                    let mut encoded: Vec<i32> = Vec::with_capacity(keys.len());
                    for k in &keys {
                        let (sc, ext) = crate::rdp_embed::map_key_name_to_at_scancode(k)
                            .ok_or_else(|| format!("Unsupported RDP key name '{}'", k))?;
                        encoded.push(crate::rdp_embed::encode_at_scancode(sc, ext));
                    }
                    let mut steps: Vec<(bool, i32)> = Vec::with_capacity(encoded.len() * 2);
                    for &k in &encoded {
                        steps.push((false, k));
                    }
                    for &k in encoded.iter().rev() {
                        steps.push((true, k));
                    }
                    let atomic = encoded.len() >= 2;
                    rdp_mgr.send_scancode_steps_from_app(app, resolved_sid, steps, atomic).await?;
                    Ok(format!("key_combo({})", keys.join("+")))
                }
                "type_text" => {
                    let text = action_obj.get("text").and_then(|v| v.as_str()).ok_or("`text` required for type_text")?;
                    if text.is_empty() {
                        return Ok("type_text(empty)".to_string());
                    }
                    // Prefer clipboard paste (Ctrl+V) on RDP so active remote IMEs (e.g. Chinese),
                    // spaces, Shift/uppercase, and underscores are never mangled by scan-code timing.
                    if crate::native_clipboard::write_system_clipboard_text(text.to_string()).is_ok() {
                        tokio::time::sleep(Duration::from_millis(120)).await;
                        let lctrl = crate::rdp_embed::encode_at_scancode(0x1D, false);
                        let key_v = crate::rdp_embed::encode_at_scancode(0x2F, false);
                        let steps = vec![(false, lctrl), (false, key_v), (true, key_v), (true, lctrl)];
                        rdp_mgr.send_scancode_steps_from_app(app, resolved_sid, steps, true).await?;
                        return Ok(format!("type_text_paste({} chars)", text.chars().count()));
                    }
                    let mut steps: Vec<(bool, i32)> = Vec::new();
                    let lshift = crate::rdp_embed::encode_at_scancode(0x2A, false);
                    for ch in text.chars() {
                        if let Some((sc, ext, shift)) = crate::rdp_embed::ascii_char_to_at_scancode(ch) {
                            let code = crate::rdp_embed::encode_at_scancode(sc, ext);
                            if shift {
                                steps.push((false, lshift));
                            }
                            steps.push((false, code));
                            steps.push((true, code));
                            if shift {
                                steps.push((true, lshift));
                            }
                        }
                    }
                    rdp_mgr.send_scancode_steps_from_app(app, resolved_sid, steps, false).await?;
                    Ok(format!("type_text({} chars)", text.chars().count()))
                }
                other => Err(format!("Unsupported GUI action '{}'", other)),
            }
        }
        "vnc" => {
            let gfx_mgr = app
                .try_state::<crate::graphical::GraphicalSessionManager>()
                .ok_or_else(|| "Graphical session manager unavailable".to_string())?;
            match kind {
                "move" => {
                    let x = action_obj.get("x").and_then(|v| v.as_f64()).ok_or("`x` required for move")?;
                    let y = action_obj.get("y").and_then(|v| v.as_f64()).ok_or("`y` required for move")?;
                    let (px, py) = resolve_gui_coordinates(x, y, remote_w, remote_h, coord_space);
                    gfx_mgr.send_vnc_pointer(resolved_sid, 0, px as u16, py as u16)?;
                    Ok(format!("move({},{})", px, py))
                }
                "click" | "right_click" | "middle_click" => {
                    let x = action_obj.get("x").and_then(|v| v.as_f64()).ok_or("`x` required for click")?;
                    let y = action_obj.get("y").and_then(|v| v.as_f64()).ok_or("`y` required for click")?;
                    let (px, py) = resolve_gui_coordinates(x, y, remote_w, remote_h, coord_space);
                    let mask: u8 = match kind {
                        "middle_click" => 2,
                        "right_click" => 4,
                        _ => 1,
                    };
                    gfx_mgr.send_vnc_pointer(resolved_sid, 0, px as u16, py as u16)?;
                    gfx_mgr.send_vnc_pointer(resolved_sid, mask, px as u16, py as u16)?;
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    gfx_mgr.send_vnc_pointer(resolved_sid, 0, px as u16, py as u16)?;
                    Ok(format!("{}({},{})", kind, px, py))
                }
                "double_click" => {
                    let x = action_obj.get("x").and_then(|v| v.as_f64()).ok_or("`x` required for double_click")?;
                    let y = action_obj.get("y").and_then(|v| v.as_f64()).ok_or("`y` required for double_click")?;
                    let (px, py) = resolve_gui_coordinates(x, y, remote_w, remote_h, coord_space);
                    for _ in 0..2 {
                        gfx_mgr.send_vnc_pointer(resolved_sid, 1, px as u16, py as u16)?;
                        tokio::time::sleep(Duration::from_millis(25)).await;
                        gfx_mgr.send_vnc_pointer(resolved_sid, 0, px as u16, py as u16)?;
                        tokio::time::sleep(Duration::from_millis(40)).await;
                    }
                    Ok(format!("double_click({},{})", px, py))
                }
                "drag" => {
                    let sx = action_obj.get("x").or_else(|| action_obj.get("from_x")).and_then(|v| v.as_f64()).ok_or("`x` required for drag")?;
                    let sy = action_obj.get("y").or_else(|| action_obj.get("from_y")).and_then(|v| v.as_f64()).ok_or("`y` required for drag")?;
                    let ex = action_obj.get("to_x").and_then(|v| v.as_f64()).ok_or("`to_x` required for drag")?;
                    let ey = action_obj.get("to_y").and_then(|v| v.as_f64()).ok_or("`to_y` required for drag")?;
                    let (p0x, p0y) = resolve_gui_coordinates(sx, sy, remote_w, remote_h, coord_space);
                    let (p1x, p1y) = resolve_gui_coordinates(ex, ey, remote_w, remote_h, coord_space);
                    gfx_mgr.send_vnc_pointer(resolved_sid, 1, p0x as u16, p0y as u16)?;
                    for step in 1..=6 {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let ix = p0x + (p1x - p0x) * step / 6;
                        let iy = p0y + (p1y - p0y) * step / 6;
                        gfx_mgr.send_vnc_pointer(resolved_sid, 1, ix as u16, iy as u16)?;
                    }
                    gfx_mgr.send_vnc_pointer(resolved_sid, 0, p1x as u16, p1y as u16)?;
                    Ok(format!("drag({},{})->({},{})", p0x, p0y, p1x, p1y))
                }
                "scroll" => {
                    let x = action_obj.get("x").and_then(|v| v.as_f64()).unwrap_or((remote_w / 2) as f64);
                    let y = action_obj.get("y").and_then(|v| v.as_f64()).unwrap_or((remote_h / 2) as f64);
                    let delta_y = action_obj.get("delta_y").and_then(|v| v.as_i64()).unwrap_or(-3).clamp(-10, 10);
                    let (px, py) = resolve_gui_coordinates(x, y, remote_w, remote_h, coord_space);
                    let wheel_bit: u8 = if delta_y > 0 { 8 } else { 16 };
                    let ticks = delta_y.unsigned_abs().max(1);
                    for _ in 0..ticks {
                        gfx_mgr.send_vnc_pointer(resolved_sid, wheel_bit, px as u16, py as u16)?;
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        gfx_mgr.send_vnc_pointer(resolved_sid, 0, px as u16, py as u16)?;
                    }
                    Ok(format!("scroll({},{},delta={})", px, py, delta_y))
                }
                "key_combo" => {
                    let keys: Vec<String> = action_obj
                        .get("keys")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|k| k.as_str().map(str::to_string)).collect())
                        .unwrap_or_default();
                    if keys.is_empty() {
                        return Err("`keys` array is required for key_combo".to_string());
                    }
                    let mut syms: Vec<u32> = Vec::with_capacity(keys.len());
                    for k in &keys {
                        let sym = crate::graphical::map_key_name_to_x11_keysym(k)
                            .ok_or_else(|| format!("Unsupported VNC key name '{}'", k))?;
                        syms.push(sym);
                    }
                    for &sym in &syms {
                        gfx_mgr.send_vnc_key(resolved_sid, true, sym)?;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    for &sym in syms.iter().rev() {
                        gfx_mgr.send_vnc_key(resolved_sid, false, sym)?;
                    }
                    Ok(format!("key_combo({})", keys.join("+")))
                }
                "type_text" => {
                    let text = action_obj.get("text").and_then(|v| v.as_str()).ok_or("`text` required for type_text")?;
                    if text.is_empty() {
                        return Ok("type_text(empty)".to_string());
                    }
                    let is_ascii = text.chars().all(|c| (c as u32) >= 0x20 && (c as u32) <= 0x7E || c == '\n' || c == '\t');
                    if is_ascii {
                        for ch in text.chars() {
                            let sym = match ch {
                                '\n' => 0xFF0D,
                                '\t' => 0xFF09,
                                c => c as u32,
                            };
                            gfx_mgr.send_vnc_key(resolved_sid, true, sym)?;
                            gfx_mgr.send_vnc_key(resolved_sid, false, sym)?;
                        }
                    } else {
                        gfx_mgr.send_vnc_cut_text(resolved_sid, text.to_string())?;
                        tokio::time::sleep(Duration::from_millis(60)).await;
                        gfx_mgr.send_vnc_key(resolved_sid, true, 0xFFE3)?;
                        gfx_mgr.send_vnc_key(resolved_sid, true, 'v' as u32)?;
                        tokio::time::sleep(Duration::from_millis(25)).await;
                        gfx_mgr.send_vnc_key(resolved_sid, false, 'v' as u32)?;
                        gfx_mgr.send_vnc_key(resolved_sid, false, 0xFFE3)?;
                    }
                    Ok(format!("type_text({} chars)", text.chars().count()))
                }
                other => Err(format!("Unsupported GUI action '{}'", other)),
            }
        }
        other => Err(format!(
            "Session type '{}' does not support MCP GUI action injection (only RDP and VNC are supported).",
            other
        )),
    }
}

async fn execute_inbound_mcp_tool_content(
    mgr: &InboundMcpServerManager,
    app: &AppHandle,
    client_hint: &str,
    tool_name: &str,
    args: &serde_json::Value,
) -> Result<Vec<serde_json::Value>, String> {
    let ws_snapshot = mgr.workspace.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let (mcp_skip_approval, allow_gui_observe, allow_gui_control, gui_lease_minutes) = {
        let rt = mgr.runtime.lock().unwrap_or_else(|e| e.into_inner());
        (
            rt.config.skip_approval,
            rt.config.allow_gui_observe,
            rt.config.allow_gui_control,
            rt.config.gui_lease_minutes,
        )
    };

    match tool_name {
        "open_remote_desktop" => {
            if !allow_gui_observe && !allow_gui_control {
                return Err(
                    "Graphical desktop observation is disabled in Atermio Inbound MCP settings. Enable 'Allow MCP Graphical Observe (RDP/VNC)' in Settings -> AI & MCP first."
                        .to_string(),
                );
            }
            let target = args
                .get("session_id")
                .and_then(|v| v.as_str())
                .or_else(|| args.get("host").and_then(|v| v.as_str()))
                .or_else(|| args.get("name").and_then(|v| v.as_str()))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "One of `session_id`, `host`, or `name` is required.".to_string())?
                .to_string();
            let user = args.get("user").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            let port = args.get("port").and_then(|v| v.as_u64()).and_then(|p| u16::try_from(p).ok());
            let force_new_tab = args.get("force_new_tab").and_then(|v| v.as_bool()).unwrap_or(false);
            let focus = args.get("focus").and_then(|v| v.as_bool()).unwrap_or(true);

            let req = McpOpenSessionRequest {
                request_id: format!("mcp-open-gui-{}", uuid::Uuid::new_v4()),
                target,
                user,
                port,
                force_new_tab,
                focus,
                allow_graphical: true,
            };
            let opened = await_inbound_mcp_open_session(mgr, app, req).await?;
            if !matches!(opened.session_type.as_str(), "rdp" | "vnc") {
                return Err(format!(
                    "Opened session '{}' has type '{}', which is not an RDP or VNC graphical session.",
                    opened.name, opened.session_type
                ));
            }
            register_opened_session_in_workspace(mgr, &opened);

            let wait_ready_ms = args
                .get("wait_ready_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(20_000)
                .clamp(1_000, 45_000);
            let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ready_ms);
            let mut ready = false;
            let mut dims: Option<(u32, u32)> = None;
            let mut last_err: Option<String> = None;

            loop {
                match opened.session_type.as_str() {
                    "rdp" => {
                        if let Some(rdp_mgr) = app.try_state::<crate::rdp_embed::EmbeddedRdpManager>() {
                            let st = rdp_mgr.query_status_from_app(app, &opened.session_id).await;
                            if st.state == "connected" && st.active {
                                ready = true;
                                if let Ok((w, h, _)) = rdp_mgr.capture_rgba_from_app(app, &opened.session_id).await {
                                    dims = Some((w, h));
                                }
                                break;
                            }
                            if st.state == "unsupported" {
                                last_err = st.error_message;
                                break;
                            }
                            if let Some(e) = st.error_message {
                                last_err = Some(e);
                            }
                        }
                    }
                    "vnc" => {
                        if let Some(gfx_mgr) = app.try_state::<crate::graphical::GraphicalSessionManager>() {
                            if let Some((w, h)) = gfx_mgr.get_vnc_dimensions(&opened.session_id) {
                                ready = true;
                                dims = Some((w, h));
                                break;
                            }
                        }
                    }
                    _ => break,
                }
                if tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }

            let out_json = serde_json::to_string_pretty(&serde_json::json!({
                "status": if ready { "ready" } else if last_err.is_some() { "error_or_unsupported" } else { "connecting" },
                "session_id": opened.session_id,
                "saved_id": opened.saved_id,
                "name": opened.name,
                "protocol": opened.session_type,
                "host": opened.host,
                "port": opened.port,
                "already_open": opened.already_open,
                "focused": opened.focused,
                "remote_width": dims.map(|(w, _)| w),
                "remote_height": dims.map(|(_, h)| h),
                "gui_control_enabled": allow_gui_control,
                "error": last_err,
            }))
            .map_err(|e| e.to_string())?;
            Ok(vec![serde_json::json!({ "type": "text", "text": out_json })])
        }
        "capture_remote_screen" => {
            if !allow_gui_observe && !allow_gui_control {
                return Err(
                    "Graphical desktop observation is disabled in Atermio Inbound MCP settings. Enable 'Allow MCP Graphical Observe (RDP/VNC)' in Settings -> AI & MCP first."
                        .to_string(),
                );
            }
            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let sess = sess_cfg.ok_or_else(|| {
                format!("Session '{}' not found in workspace. Call open_remote_desktop first.", resolved_sid)
            })?;
            let max_width = args
                .get("max_width")
                .and_then(|v| v.as_u64())
                .unwrap_or(1280)
                .clamp(320, 3840) as u32;
            let region = args.get("region").and_then(|r| {
                Some((
                    r.get("x")?.as_u64()? as u32,
                    r.get("y")?.as_u64()? as u32,
                    r.get("width")?.as_u64()? as u32,
                    r.get("height")?.as_u64()? as u32,
                ))
            });
            let (blocks, _, _) = capture_graphical_screen_blocks(
                app,
                &resolved_sid,
                &sess.session_type,
                &sess.name,
                max_width,
                region,
            )
            .await?;
            Ok(blocks)
        }
        "send_remote_gui_action" => {
            if !allow_gui_control {
                return Err(
                    "Graphical desktop control is disabled in Atermio Inbound MCP settings. Enable 'Allow MCP Graphical Control (Mouse/Keyboard)' in Settings -> AI & MCP first."
                        .to_string(),
                );
            }
            let (resolved_sid, sess_cfg) = resolve_mcp_session_id(&ws_snapshot, args)?;
            let sess = sess_cfg.ok_or_else(|| {
                format!("Session '{}' not found in workspace. Call open_remote_desktop first.", resolved_sid)
            })?;
            if !matches!(sess.session_type.as_str(), "rdp" | "vnc") {
                return Err(format!(
                    "Session '{}' has type '{}', which is not an RDP or VNC session.",
                    sess.name, sess.session_type
                ));
            }
            let approval_label = format_mcp_approval_session_label(&resolved_sid, Some(&sess));
            let was_open_tab = ws_snapshot.open_session_ids.iter().any(|id| id == &resolved_sid);
            if !was_open_tab {
                return Err(format!(
                    "Remote desktop '{}' is not currently open in a tab. Call `open_remote_desktop` first.",
                    approval_label
                ));
            }

            let coord_space = args
                .get("coordinate_space")
                .and_then(|v| v.as_str())
                .unwrap_or("remote_pixels");
            let actions_list: Vec<serde_json::Value> = if let Some(arr) = args.get("actions").and_then(|v| v.as_array()) {
                if arr.is_empty() || arr.len() > 20 {
                    return Err("`actions` must contain between 1 and 20 action objects".to_string());
                }
                arr.clone()
            } else if args.get("action").and_then(|v| v.as_str()).is_some() {
                vec![args.clone()]
            } else {
                return Err("Either `action` or `actions` array is required".to_string());
            };

            let summary_actions = actions_list
                .iter()
                .map(|a| a.get("action").and_then(|v| v.as_str()).unwrap_or("unknown"))
                .collect::<Vec<_>>()
                .join(" -> ");
            let explanation = args
                .get("explanation")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("External MCP remote desktop GUI action")
                .to_string();
            let approval_timeout_ms = clamp_mcp_approval_timeout_ms(
                args.get("approval_timeout_ms").and_then(|v| v.as_u64()),
            );
            let explicit_op_id = args.get("operation_id").and_then(|v| v.as_str());

            let has_lease = mgr.has_active_gui_lease(&resolved_sid).is_some();
            let needs_approval = !mcp_skip_approval && !has_lease;
            let op_id = match begin_tracked_mcp_operation(
                mgr,
                explicit_op_id,
                "mcp-gui",
                "send_remote_gui_action",
                &resolved_sid,
                &approval_label,
                &format!("GUI [{}]: {}", sess.session_type, summary_actions),
                if needs_approval { "pending_approval" } else { "running" },
            ) {
                McpOperationStart::Replay(cached) => {
                    return Ok(vec![serde_json::json!({ "type": "text", "text": cached })]);
                }
                McpOperationStart::Proceed(id) => id,
            };

            let approval_state = if needs_approval {
                let lease_note = if gui_lease_minutes < 0 {
                    "Approving grants an unlimited GUI control lease on this tab until Emergency Stop or tab close.".to_string()
                } else if gui_lease_minutes > 0 {
                    format!(
                        "Approving grants a {}-minute GUI control lease on this tab (Emergency Stop available anytime).",
                        gui_lease_minutes
                    )
                } else {
                    "Per-action GUI approval mode (no persistent lease).".to_string()
                };
                match await_inbound_mcp_approval(
                    mgr,
                    app,
                    &op_id,
                    &resolved_sid,
                    &approval_label,
                    &format!("[GUI {}] {}", sess.session_type.to_uppercase(), summary_actions),
                    &format!("{} — {}", explanation, lease_note),
                    &crate::ai::RiskLevel::Warning,
                    Some("Remote desktop mouse/keyboard control by external MCP client"),
                    client_hint,
                    approval_timeout_ms,
                )
                .await
                {
                    McpApprovalOutcome::Approved => {
                        if let Err(err) = verify_session_still_open_after_approval(
                            mgr,
                            app,
                            &resolved_sid,
                            &approval_label,
                            true,
                            false,
                        ) {
                            update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                            return Err(err);
                        }
                        if gui_lease_minutes != 0 {
                            let exp = mgr.grant_gui_lease(&resolved_sid, gui_lease_minutes);
                            let _ = app.emit(
                                "mcp-gui-control-state",
                                McpGuiControlStateEvent {
                                    session_id: resolved_sid.clone(),
                                    active: true,
                                    expires_at_ms: exp,
                                    client_hint: client_hint.to_string(),
                                },
                            );
                        }
                        update_tracked_mcp_operation(mgr, &op_id, "running", None, None);
                        "manual_approved_gui".to_string()
                    }
                    McpApprovalOutcome::Rejected => {
                        let err = format!("Operator rejected MCP GUI control on '{}'", approval_label);
                        update_tracked_mcp_operation(mgr, &op_id, "rejected", None, Some(err.clone()));
                        return Err(err);
                    }
                    McpApprovalOutcome::TimedOut => {
                        let err = format!(
                            "MCP GUI control approval timed out after {}ms (fail-closed reject) on '{}'",
                            approval_timeout_ms, approval_label
                        );
                        update_tracked_mcp_operation(mgr, &op_id, "timed_out", None, Some(err.clone()));
                        return Err(err);
                    }
                }
            } else if mcp_skip_approval && !has_lease {
                if gui_lease_minutes != 0 {
                    let exp = mgr.grant_gui_lease(&resolved_sid, gui_lease_minutes);
                    let _ = app.emit(
                        "mcp-gui-control-state",
                        McpGuiControlStateEvent {
                            session_id: resolved_sid.clone(),
                            active: true,
                            expires_at_ms: exp,
                            client_hint: client_hint.to_string(),
                        },
                    );
                }
                "auto_approved_skip_policy".to_string()
            } else {
                "active_gui_lease".to_string()
            };

            // Determine live remote desktop resolution for coordinate normalization
            let (remote_w, remote_h) = match sess.session_type.as_str() {
                "rdp" => {
                    let rdp_mgr = app
                        .try_state::<crate::rdp_embed::EmbeddedRdpManager>()
                        .ok_or_else(|| "Embedded RDP manager unavailable".to_string())?;
                    let (w, h, _) = rdp_mgr.capture_rgba_from_app(app, &resolved_sid).await?;
                    (w, h)
                }
                "vnc" => {
                    let gfx_mgr = app
                        .try_state::<crate::graphical::GraphicalSessionManager>()
                        .ok_or_else(|| "Graphical session manager unavailable".to_string())?;
                    gfx_mgr
                        .get_vnc_dimensions(&resolved_sid)
                        .ok_or_else(|| "VNC session is not connected".to_string())?
                }
                _ => unreachable!(),
            };

            let mut executed_steps: Vec<String> = Vec::with_capacity(actions_list.len());
            for act in &actions_list {
                // If user triggered Emergency Stop mid-batch, abort immediately!
                if gui_lease_minutes != 0 && mgr.has_active_gui_lease(&resolved_sid).is_none() {
                    let err = format!(
                        "Aborted MCP GUI batch on '{}': operator triggered Emergency Stop.",
                        approval_label
                    );
                    update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                    return Err(err);
                }
                match execute_single_gui_action(
                    app,
                    &resolved_sid,
                    &sess.session_type,
                    remote_w,
                    remote_h,
                    coord_space,
                    act,
                )
                .await
                {
                    Ok(desc) => executed_steps.push(desc),
                    Err(err) => {
                        update_tracked_mcp_operation(mgr, &op_id, "failed", None, Some(err.clone()));
                        return Err(err);
                    }
                }
            }

            let summary_json = serde_json::to_string_pretty(&serde_json::json!({
                "status": "executed",
                "operation_id": op_id,
                "session_id": resolved_sid,
                "session_name": sess.name,
                "protocol": sess.session_type,
                "remote_width": remote_w,
                "remote_height": remote_h,
                "coordinate_space": coord_space,
                "executed_actions": executed_steps,
                "approval_state": approval_state,
                "lease_expires_at_ms": mgr.has_active_gui_lease(&resolved_sid),
            }))
            .map_err(|e| e.to_string())?;
            update_tracked_mcp_operation(mgr, &op_id, "completed", Some(summary_json.clone()), None);

            let mut blocks = vec![serde_json::json!({ "type": "text", "text": summary_json })];
            if let Some(after_ms) = args.get("capture_after_ms").and_then(|v| v.as_u64()) {
                let wait_clamped = after_ms.min(5_000);
                if wait_clamped > 0 {
                    tokio::time::sleep(Duration::from_millis(wait_clamped)).await;
                }
                let max_width = args.get("max_width").and_then(|v| v.as_u64()).unwrap_or(1280).clamp(320, 3840) as u32;
                if let Ok((img_blocks, _, _)) = capture_graphical_screen_blocks(
                    app,
                    &resolved_sid,
                    &sess.session_type,
                    &sess.name,
                    max_width,
                    None,
                )
                .await
                {
                    blocks.extend(img_blocks);
                }
            }
            Ok(blocks)
        }
        _ => {
            let text = execute_inbound_mcp_tool(mgr, app, client_hint, tool_name, args).await?;
            Ok(vec![serde_json::json!({ "type": "text", "text": text })])
        }
    }
}

async fn process_jsonrpc_message(
    msg: &serde_json::Value,
    mgr: &InboundMcpServerManager,
    app: &AppHandle,
    client_hint: &str,
) -> Option<serde_json::Value> {
    let req_id = msg.get("id").cloned();
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");

    // Notifications have no `id` and must not receive a JSON-RPC response object
    req_id.as_ref()?;
    let id_val = req_id.unwrap_or(serde_json::Value::Null);

    match method {
        "initialize" => {
            let requested_version = msg
                .pointer("/params/protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            Some(serde_json::json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {
                    "protocolVersion": requested_version,
                    "capabilities": {
                        "tools": {}
                    },
                    "serverInfo": {
                        "name": "atermio-ops-mcp",
                        "version": "0.1.0"
                    }
                }
            }))
        }
        "ping" => Some(serde_json::json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {}
        })),
        "tools/list" => Some(serde_json::json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {
                "tools": inbound_tools_catalog()
            }
        })),
        "tools/call" => {
            let tool_name = msg
                .pointer("/params/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let arguments = msg
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));

            match execute_inbound_mcp_tool_content(mgr, app, client_hint, tool_name, &arguments).await {
                Ok(content_blocks) => Some(serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "content": content_blocks,
                        "isError": false
                    }
                })),
                Err(err) => Some(serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "content": [
                            {
                                "type": "text",
                                "text": err
                            }
                        ],
                        "isError": true
                    }
                })),
            }
        }
        _ => Some(serde_json::json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "error": {
                "code": -32601,
                "message": format!("Method '{}' not found", method)
            }
        })),
    }
}

async fn write_http_response(
    stream: &mut tokio::net::TcpStream,
    status_line: &str,
    content_type: &str,
    body: &str,
) -> std::io::Result<()> {
    let bytes = body.as_bytes();
    let header = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: http://127.0.0.1\r\nAccess-Control-Allow-Headers: Content-Type, Authorization, X-Atermio-Token, Mcp-Session-Id\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: close\r\n\r\n",
        status_line,
        content_type,
        bytes.len()
    );
    stream.write_all(header.as_bytes()).await?;
    if !bytes.is_empty() {
        stream.write_all(bytes).await?;
    }
    stream.flush().await
}

async fn handle_inbound_http_connection(
    mut stream: tokio::net::TcpStream,
    mgr: InboundMcpServerManager,
    app: AppHandle,
    cfg: InboundMcpConfig,
    counter: Arc<std::sync::atomic::AtomicU64>,
) -> std::io::Result<()> {
    let mut reader = tokio::io::BufReader::new(&mut stream);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = req_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }
    let method = parts[0].to_uppercase();
    let path = parts[1];

    let mut content_length: usize = 0;
    let mut auth_header = String::new();
    let mut alt_token = String::new();
    let mut user_agent = String::from("External MCP Agent");

    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).await? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key_lower = k.trim().to_ascii_lowercase();
            let val = v.trim();
            match key_lower.as_str() {
                "content-length" => {
                    content_length = val.parse::<usize>().unwrap_or(0).min(2 * 1024 * 1024);
                }
                "authorization" => auth_header = val.to_string(),
                "x-atermio-token" => alt_token = val.to_string(),
                "user-agent" => user_agent = val.chars().take(48).collect(),
                _ => {}
            }
        }
    }

    if method == "OPTIONS" {
        return write_http_response(&mut stream, "204 No Content", "text/plain", "").await;
    }

    let expected_token = cfg.bearer_token.trim();
    if cfg.require_auth && !expected_token.is_empty() {
        let bearer_val = auth_header
            .strip_prefix("Bearer ")
            .or_else(|| auth_header.strip_prefix("bearer "))
            .map(str::trim)
            .unwrap_or("");
        if bearer_val != expected_token && alt_token.trim() != expected_token {
            let err_body = serde_json::json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": {
                    "code": -32001,
                    "message": "Unauthorized: valid Bearer token required for Atermio Inbound MCP Server"
                }
            })
            .to_string();
            return write_http_response(&mut stream, "401 Unauthorized", "application/json", &err_body).await;
        }
    }

    let mut body_buf = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body_buf).await?;
    }

    counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);

    if method == "GET" && (path == "/mcp" || path == "/health" || path == "/") {
        let info = serde_json::json!({
            "status": "ok",
            "server": "atermio-ops-mcp",
            "protocol": "MCP Streamable HTTP (JSON-RPC 2.0)",
            "endpoint": format!("http://127.0.0.1:{}/mcp", cfg.port)
        })
        .to_string();
        return write_http_response(&mut stream, "200 OK", "application/json", &info).await;
    }

    if method != "POST" || (!path.starts_with("/mcp") && path != "/") {
        return write_http_response(
            &mut stream,
            "404 Not Found",
            "application/json",
            r#"{"error":"Use POST /mcp"}"#,
        )
        .await;
    }

    let body_str = String::from_utf8_lossy(&body_buf);
    let parsed: serde_json::Value = match serde_json::from_str(body_str.trim()) {
        Ok(v) => v,
        Err(e) => {
            let err = serde_json::json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32700, "message": format!("Parse error: {}", e) }
            })
            .to_string();
            return write_http_response(&mut stream, "400 Bad Request", "application/json", &err).await;
        }
    };

    if let Some(batch) = parsed.as_array() {
        let mut responses = Vec::new();
        for item in batch {
            if let Some(resp) = process_jsonrpc_message(item, &mgr, &app, &user_agent).await {
                responses.push(resp);
            }
        }
        if responses.is_empty() {
            return write_http_response(&mut stream, "202 Accepted", "application/json", "").await;
        }
        let payload = serde_json::to_string(&responses).unwrap_or_else(|_| "[]".to_string());
        write_http_response(&mut stream, "200 OK", "application/json", &payload).await
    } else if let Some(resp) = process_jsonrpc_message(&parsed, &mgr, &app, &user_agent).await {
        let payload = serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
        write_http_response(&mut stream, "200 OK", "application/json", &payload).await
    } else {
        write_http_response(&mut stream, "202 Accepted", "application/json", "").await
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn test_mcp_server(server: McpServerConfig) -> Result<Vec<McpToolInfo>, String> {
    discover_server_tools(&server).await
}

#[tauri::command]
pub async fn call_mcp_tool(
    server: McpServerConfig,
    tool_name: String,
    arguments: serde_json::Value,
) -> Result<String, String> {
    invoke_server_tool(&server, &tool_name, arguments).await
}

#[tauri::command]
pub fn get_inbound_mcp_status(
    inbound_state: State<'_, InboundMcpServerManager>,
) -> Result<InboundMcpStatus, String> {
    Ok(inbound_state.status())
}

#[tauri::command]
pub async fn configure_inbound_mcp_server(
    app: AppHandle,
    inbound_state: State<'_, InboundMcpServerManager>,
    config: InboundMcpConfig,
) -> Result<InboundMcpStatus, String> {
    inbound_state.configure(app, config).await
}

#[tauri::command]
pub fn sync_mcp_workspace_state(
    inbound_state: State<'_, InboundMcpServerManager>,
    payload: McpWorkspaceSyncPayload,
) -> Result<(), String> {
    inbound_state.sync_workspace(payload);
    Ok(())
}

#[tauri::command]
pub fn resolve_mcp_inbound_approval(
    inbound_state: State<'_, InboundMcpServerManager>,
    request_id: String,
    approved: bool,
) -> Result<bool, String> {
    Ok(inbound_state.resolve_approval(&request_id, approved))
}

#[tauri::command]
pub fn resolve_mcp_open_session(
    inbound_state: State<'_, InboundMcpServerManager>,
    request_id: String,
    response: Option<McpOpenSessionResponse>,
    error: Option<String>,
) -> Result<bool, String> {
    let result = match (response, error) {
        (Some(resp), None) => Ok(resp),
        (_, Some(err)) => Err(err),
        (None, None) => Err("Empty open-session response from Atermio UI".to_string()),
    };
    Ok(inbound_state.resolve_open_session(&request_id, result))
}

#[tauri::command]
pub fn resolve_mcp_close_session(
    inbound_state: State<'_, InboundMcpServerManager>,
    request_id: String,
    response: Option<McpCloseSessionResponse>,
    error: Option<String>,
) -> Result<bool, String> {
    let result = match (response, error) {
        (Some(resp), None) => Ok(resp),
        (_, Some(err)) => Err(err),
        (None, None) => Err("Empty close-session response from Atermio UI".to_string()),
    };
    Ok(inbound_state.resolve_close_session(&request_id, result))
}

/// Immediately revokes MCP GUI control lease(s) and rejects pending GUI approvals (Emergency Stop).
#[tauri::command]
pub fn revoke_mcp_gui_control(
    app: AppHandle,
    inbound_state: State<'_, InboundMcpServerManager>,
    session_id: Option<String>,
) -> Result<bool, String> {
    let revoked_ids = if let Some(sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let had = inbound_state.revoke_gui_lease(sid);
        if had { vec![sid.to_string()] } else { vec![sid.to_string()] }
    } else {
        inbound_state.revoke_all_gui_leases()
    };

    // Also reject any pending GUI approval requests
    {
        let mut waiters = inbound_state
            .approval_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let gui_keys: Vec<String> = waiters
            .keys()
            .filter(|k| k.starts_with("mcp-gui-"))
            .cloned()
            .collect();
        for k in gui_keys {
            if let Some(tx) = waiters.remove(&k) {
                let _ = tx.send(false);
            }
        }
    }

    for sid in &revoked_ids {
        let _ = app.emit(
            "mcp-gui-control-state",
            McpGuiControlStateEvent {
                session_id: sid.clone(),
                active: false,
                expires_at_ms: 0,
                client_hint: "operator_emergency_stop".to_string(),
            },
        );
    }
    Ok(!revoked_ids.is_empty())
}

fn clamp_mcp_exec_timeout_ms(raw: Option<u64>) -> u64 {
    raw.unwrap_or(30_000).clamp(2_000, 180_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_mcp_slug() {
        assert_eq!(sanitize_mcp_slug("NetBox CMDB!"), "netbox_cmdb");
        assert_eq!(sanitize_mcp_slug("---"), "srv");
    }

    #[test]
    fn test_mask_sensitive_text() {
        let raw = "export API_KEY=secret12345\ncurl -H \"Authorization: Bearer my-super-token\" https://api.internal\nOPENAI=sk-proj1234567890abcdef\nPGPASSWORD=firstpass psql; PGPASSWORD=secondpass psql";
        let masked = mask_sensitive_text(raw);
        assert!(!masked.contains("secret12345"));
        assert!(!masked.contains("my-super-token"));
        assert!(!masked.contains("sk-proj1234567890abcdef"));
        assert!(!masked.contains("firstpass"));
        assert!(!masked.contains("secondpass"));
        assert!(masked.contains("***MASKED***"));
    }

    fn make_test_snapshot(
        active_command: &str,
        active_line: &str,
        in_alt_screen: bool,
        is_password_hint: bool,
    ) -> crate::pty_shell::UnifiedLiveSnapshot {
        crate::pty_shell::UnifiedLiveSnapshot {
            state: crate::pty_shell::UnifiedSessionStateEvent {
                session_id: "s1".to_string(),
                phase: "running".to_string(),
                stack: Vec::new(),
                active_depth: 0,
                session_chain: "root@db:~".to_string(),
                is_fullscreen_tui: false,
                canvas_epoch: 0,
            },
            is_busy: true,
            active_command: active_command.to_string(),
            is_password_hint,
            in_alt_screen,
            in_native_canvas: false,
            pending_native_canvas: false,
            active_line: active_line.to_string(),
            live_output: String::new(),
            recent_screen: String::new(),
            repl_active: false,
            repl_dialect: None,
            repl_prompt: None,
            repl_view_mode: None,
            repl_in_continuation: false,
        }
    }

    #[test]
    fn test_sanitize_live_snapshot_masks_active_command() {
        let mut snap = make_test_snapshot(
            "mysql -h 10.0.0.5 -u root -pMySecret99!",
            "mysql> ",
            false,
            false,
        );
        snap.live_output = "API_KEY=abcd12345".to_string();
        let val = sanitize_live_snapshot_json(snap, true);
        let cmd_str = val["active_command"].as_str().unwrap_or("");
        assert!(!cmd_str.contains("MySecret99!"));
        assert!(cmd_str.contains("***MASKED***"));
    }

    #[test]
    fn test_assess_stdin_payload_risk_for_repl_and_plain_answers() {
        use crate::ai::RiskLevel;

        let mysql_snap = make_test_snapshot("mysql -uroot", "mysql> ", false, false);
        let pwd_snap = make_test_snapshot("mysql -uroot -p", "Enter password: ", false, true);
        let vim_snap = make_test_snapshot("vim foo.txt", "~", true, false);
        let bash_snap = make_test_snapshot("sudo su -", "# ", false, false);

        // Plain answers stay Safe
        assert_eq!(assess_stdin_payload_risk("\r", Some(&mysql_snap)).0, RiskLevel::Safe);
        assert_eq!(assess_stdin_payload_risk("y\n", Some(&mysql_snap)).0, RiskLevel::Safe);
        assert_eq!(assess_stdin_payload_risk("no\r", Some(&mysql_snap)).0, RiskLevel::Safe);
        assert_eq!(assess_stdin_payload_risk("MyP@ss123\r", Some(&pwd_snap)).0, RiskLevel::Safe);
        // Without newline, typing is not submitted yet
        assert_eq!(assess_stdin_payload_risk("DROP TABLE users;", Some(&mysql_snap)).0, RiskLevel::Safe);

        // REPL SQL risk assessment
        assert_eq!(assess_stdin_payload_risk("SELECT 1;\r", Some(&mysql_snap)).0, RiskLevel::Safe);
        assert_eq!(
            assess_stdin_payload_risk("DELETE FROM orders WHERE id = 1;\n", Some(&mysql_snap)).0,
            RiskLevel::Warning
        );
        assert_eq!(
            assess_stdin_payload_risk("DROP TABLE users;\r", Some(&mysql_snap)).0,
            RiskLevel::Critical
        );

        // Alt-screen and shell fall back to AiEngine::assess_risk
        assert_eq!(assess_stdin_payload_risk(":q!\r", Some(&vim_snap)).0, RiskLevel::Safe);
        assert_eq!(assess_stdin_payload_risk("ls -la\n", Some(&bash_snap)).0, RiskLevel::Safe);
        assert_eq!(assess_stdin_payload_risk("rm -rf /\n", Some(&bash_snap)).0, RiskLevel::Critical);
    }

    #[test]
    fn test_clamp_mcp_exec_timeout_ms_bounds() {
        assert_eq!(clamp_mcp_exec_timeout_ms(None), 30_000);
        assert_eq!(clamp_mcp_exec_timeout_ms(Some(500)), 2_000);
        assert_eq!(clamp_mcp_exec_timeout_ms(Some(15_000)), 15_000);
        assert_eq!(clamp_mcp_exec_timeout_ms(Some(999_999)), 180_000);
    }

    #[test]
    fn test_inbound_tools_catalog_includes_session_open_and_file_transfer_tools() {
        let catalog = inbound_tools_catalog();
        let arr = catalog.as_array().expect("catalog must be array");
        let names: Vec<&str> = arr
            .iter()
            .filter_map(|t| t.get("name").and_then(|v| v.as_str()))
            .collect();
        for required in [
            "list_terminal_sessions",
            "open_terminal_session",
            "close_terminal_session",
            "get_mcp_server_policy",
            "get_mcp_operation_status",
            "read_terminal_context",
            "execute_session_command",
            "get_terminal_state",
            "start_interactive_command",
            "write_session_stdin",
            "interrupt_session",
            "list_remote_directory",
            "read_remote_file",
            "write_remote_file",
            "upload_file_to_session",
            "download_file_from_session",
            "probe_switch_cli_help",
            "search_ops_knowledge_base",
            "read_ops_knowledge_doc",
            "open_remote_desktop",
            "capture_remote_screen",
            "send_remote_gui_action",
            "list_scheduled_tasks",
            "trigger_scheduled_task",
        ] {
            assert!(
                names.contains(&required),
                "Missing Inbound MCP tool '{}' in catalog",
                required
            );
        }
        assert_eq!(names.len(), 24);
    }

    #[test]
    fn test_file_transfer_risk_and_approval_policies() {
        use crate::ai::RiskLevel;

        assert_eq!(assess_remote_file_write_risk("/tmp/app.tar.gz").0, RiskLevel::Warning);
        assert_eq!(assess_remote_file_write_risk("/etc/nginx/nginx.conf").0, RiskLevel::Critical);
        assert_eq!(
            assess_remote_file_write_risk("/home/ops/.ssh/authorized_keys").0,
            RiskLevel::Critical
        );

        assert_eq!(assess_local_file_write_risk("/tmp/new.log", false).0, RiskLevel::Safe);
        assert_eq!(assess_local_file_write_risk("/tmp/existing.log", true).0, RiskLevel::Warning);
        assert_eq!(
            assess_local_file_write_risk("C:\\Windows\\System32\\drivers\\etc\\hosts", false).0,
            RiskLevel::Critical
        );

        // 3-tier approval matrix
        assert!(should_require_mcp_approval("manual", &RiskLevel::Safe, false));
        assert!(!should_require_mcp_approval("safe", &RiskLevel::Safe, false));
        assert!(should_require_mcp_approval("safe", &RiskLevel::Warning, false));
        assert!(!should_require_mcp_approval("full", &RiskLevel::Warning, false));
        assert!(should_require_mcp_approval("full", &RiskLevel::Critical, false));
        assert!(!should_require_mcp_approval("manual", &RiskLevel::Critical, true));
    }

    #[test]
    fn test_upload_and_download_destination_resolution() {
        let local_src = std::path::Path::new("/tmp/release-v1.tar.gz");
        assert_eq!(
            resolve_upload_remote_dest("/opt/deploy/", local_src),
            "/opt/deploy/release-v1.tar.gz"
        );
        assert_eq!(
            resolve_upload_remote_dest("/opt/deploy/custom.tgz", local_src),
            "/opt/deploy/custom.tgz"
        );

        let dl_file = resolve_download_local_dest("/tmp/out.log", "/var/log/nginx/error.log")
            .expect("explicit file destination");
        assert_eq!(dl_file, std::path::PathBuf::from("/tmp/out.log"));

        let dl_dir = resolve_download_local_dest("/tmp/downloads/", "/var/log/nginx/error.log")
            .expect("directory destination appends remote filename");
        assert_eq!(dl_dir, std::path::PathBuf::from("/tmp/downloads/error.log"));
    }

    #[test]
    fn test_register_opened_session_in_workspace_avoids_sync_race() {
        let mgr = InboundMcpServerManager::new();
        mgr.sync_workspace(McpWorkspaceSyncPayload {
            sessions: vec![crate::remote::RemoteSessionConfig {
                id: "saved-prod-1".to_string(),
                name: "Prod Web".to_string(),
                session_type: "ssh".to_string(),
                host: Some("10.0.2.200".to_string()),
                port: Some(22),
                user: Some("root".to_string()),
                ..Default::default()
            }],
            open_session_ids: vec![],
            active_session_id: None,
            pane_snapshots: HashMap::new(),
            approval_mode: Some("safe".to_string()),
            privacy_masking: true,
            kb_sources: vec![],
            kb_enabled: true,
        });

        register_opened_session_in_workspace(
            &mgr,
            &McpOpenSessionResponse {
                session_id: "active-999".to_string(),
                saved_id: Some("saved-prod-1".to_string()),
                name: "Prod Web".to_string(),
                session_type: "ssh".to_string(),
                host: Some("10.0.2.200".to_string()),
                port: Some(22),
                already_open: false,
                focused: true,
            },
        );

        let ws = mgr.workspace.lock().unwrap();
        assert_eq!(ws.active_session_id.as_deref(), Some("active-999"));
        assert!(ws.open_session_ids.contains(&"active-999".to_string()));
        let resolved = resolve_mcp_session_id(&ws, &serde_json::json!({ "session_id": "active-999" }))
            .expect("newly opened session must resolve immediately");
        assert_eq!(resolved.0, "active-999");
        assert_eq!(resolved.1.unwrap().host.as_deref(), Some("10.0.2.200"));
    }

    #[test]
    fn test_resolve_mcp_session_id_prefers_credentials_and_open_tabs_for_duplicate_hosts() {
        let ws = McpWorkspaceSyncPayload {
            sessions: vec![
                crate::remote::RemoteSessionConfig {
                    id: "imported-no-auth".to_string(),
                    name: "10.0.2.200".to_string(),
                    session_type: "ssh".to_string(),
                    host: Some("10.0.2.200".to_string()),
                    port: Some(22),
                    ..Default::default()
                },
                crate::remote::RemoteSessionConfig {
                    id: "saved-with-auth".to_string(),
                    name: "SSH: 10.0.2.200".to_string(),
                    session_type: "ssh".to_string(),
                    host: Some("10.0.2.200".to_string()),
                    port: Some(22),
                    user: Some("root".to_string()),
                    password: Some("secret".to_string()),
                    ..Default::default()
                },
            ],
            open_session_ids: vec![],
            active_session_id: None,
            pane_snapshots: HashMap::new(),
            approval_mode: Some("safe".to_string()),
            privacy_masking: true,
            kb_sources: vec![],
            kb_enabled: true,
        };

        // Even though `imported-no-auth` appears first and has exact name == IP,
        // headless resolution picks `saved-with-auth` because it has saved user + credentials.
        let (sid, cfg) = resolve_mcp_session_id(&ws, &serde_json::json!({ "session_id": "10.0.2.200" }))
            .expect("must resolve host 10.0.2.200");
        assert_eq!(sid, "saved-with-auth");
        assert_eq!(cfg.unwrap().name, "SSH: 10.0.2.200");

        // Exact ID still wins unconditionally when explicitly passed
        let (exact_sid, _) =
            resolve_mcp_session_id(&ws, &serde_json::json!({ "session_id": "imported-no-auth" }))
                .expect("exact id must resolve");
        assert_eq!(exact_sid, "imported-no-auth");
    }

    #[test]
    fn test_duplicate_identical_name_hosts_require_disambiguation() {
        let ws = McpWorkspaceSyncPayload {
            sessions: vec![
                crate::remote::RemoteSessionConfig {
                    id: "prod-web-a".to_string(),
                    name: "Prod Web".to_string(),
                    session_type: "ssh".to_string(),
                    host: Some("10.0.2.200".to_string()),
                    port: Some(22),
                    user: Some("root".to_string()),
                    password: Some("pass-a".to_string()),
                    ..Default::default()
                },
                crate::remote::RemoteSessionConfig {
                    id: "prod-web-b".to_string(),
                    name: "Prod Web".to_string(),
                    session_type: "ssh".to_string(),
                    host: Some("10.0.2.201".to_string()),
                    port: Some(22),
                    user: Some("root".to_string()),
                    password: Some("pass-b".to_string()),
                    ..Default::default()
                },
            ],
            open_session_ids: vec!["prod-web-a".to_string(), "prod-web-b".to_string()],
            active_session_id: Some("prod-web-a".to_string()),
            pane_snapshots: HashMap::new(),
            approval_mode: Some("manual".to_string()),
            privacy_masking: true,
            kb_sources: vec![],
            kb_enabled: true,
        };

        // Resolving by ambiguous duplicate name MUST fail with both hosts listed
        let err = resolve_mcp_session_id(&ws, &serde_json::json!({ "session_id": "Prod Web" }))
            .expect_err("duplicate identical-name hosts must return ambiguity error");
        assert!(err.contains("Ambiguous"));
        assert!(err.contains("10.0.2.200"));
        assert!(err.contains("10.0.2.201"));
        assert!(err.contains("prod-web-a"));
        assert!(err.contains("prod-web-b"));

        // Exact session_id or unique host IP still resolves cleanly
        let (sid_b, cfg_b) =
            resolve_mcp_session_id(&ws, &serde_json::json!({ "session_id": "prod-web-b" }))
                .expect("exact session_id resolves unambiguously");
        assert_eq!(sid_b, "prod-web-b");
        assert_eq!(cfg_b.unwrap().host.as_deref(), Some("10.0.2.201"));
    }

    #[test]
    fn test_approval_label_and_post_approval_closed_tab_guard() {
        let host_a = crate::remote::RemoteSessionConfig {
            id: "active-a".to_string(),
            name: "Prod Web".to_string(),
            session_type: "ssh".to_string(),
            host: Some("10.0.2.200".to_string()),
            port: Some(22),
            user: Some("root".to_string()),
            ..Default::default()
        };
        let label = format_mcp_approval_session_label("active-a", Some(&host_a));
        assert_eq!(label, "Prod Web (root@10.0.2.200:22) [id:active-a]");

        // Switching active tab to another session keeps `active-a` open -> allowed
        let ws_switched = McpWorkspaceSyncPayload {
            open_session_ids: vec!["active-a".to_string(), "active-b".to_string()],
            active_session_id: Some("active-b".to_string()),
            ..Default::default()
        };
        assert!(check_open_tab_still_alive(&ws_switched, "active-a", &label, true).is_ok());

        // Closing `active-a` during approval wait -> MUST abort without fallback
        let ws_closed = McpWorkspaceSyncPayload {
            open_session_ids: vec!["active-b".to_string()],
            active_session_id: Some("active-b".to_string()),
            ..Default::default()
        };
        let err = check_open_tab_still_alive(&ws_closed, "active-a", &label, true)
            .expect_err("closing tab during approval must abort");
        assert!(err.contains("was closed while waiting"));
        assert!(err.contains("10.0.2.200"));

        // Headless (non-open) call does not require open tab liveness
        assert!(check_open_tab_still_alive(&ws_closed, "saved-a", &label, false).is_ok());
    }

    #[test]
    fn test_clamp_mcp_approval_timeout_ms_bounds() {
        assert_eq!(clamp_mcp_approval_timeout_ms(None), 180_000);
        assert_eq!(clamp_mcp_approval_timeout_ms(Some(100)), 1_000);
        assert_eq!(clamp_mcp_approval_timeout_ms(Some(15_000)), 15_000);
        assert_eq!(clamp_mcp_approval_timeout_ms(Some(600_000)), 180_000);
    }

    #[test]
    fn test_operation_id_idempotency_and_bounded_history() {
        let mgr = InboundMcpServerManager::new();

        // Start a tracked write operation
        let op_id = match begin_tracked_mcp_operation(
            &mgr,
            Some("deploy-op-001"),
            "mcp-write",
            "write_remote_file",
            "active-a",
            "Prod Web (root@10.0.2.200:22) [id:active-a]",
            "write_remote_file /etc/app.conf (42 bytes)",
            "running",
        ) {
            McpOperationStart::Proceed(id) => id,
            McpOperationStart::Replay(_) => panic!("first call should proceed"),
        };
        assert_eq!(op_id, "deploy-op-001");

        // Re-calling while still running returns in-progress replay instead of duplicating
        match begin_tracked_mcp_operation(
            &mgr,
            Some("deploy-op-001"),
            "mcp-write",
            "write_remote_file",
            "active-a",
            "Prod Web",
            "write_remote_file /etc/app.conf (42 bytes)",
            "running",
        ) {
            McpOperationStart::Replay(msg) => {
                assert!(msg.contains("replayed_from_operation_id"));
                assert!(msg.contains("\"running\""));
            }
            McpOperationStart::Proceed(_) => panic!("in-progress operation must not duplicate"),
        }

        // Complete the operation and verify replay returns cached JSON with replay flag
        let done_json = serde_json::json!({
            "status": "written",
            "operation_id": "deploy-op-001",
            "bytes_written": 42
        })
        .to_string();
        update_tracked_mcp_operation(&mgr, "deploy-op-001", "completed", Some(done_json), None);

        match begin_tracked_mcp_operation(
            &mgr,
            Some("deploy-op-001"),
            "mcp-write",
            "write_remote_file",
            "active-a",
            "Prod Web",
            "write_remote_file /etc/app.conf (42 bytes)",
            "running",
        ) {
            McpOperationStart::Replay(cached) => {
                let parsed: serde_json::Value = serde_json::from_str(&cached).unwrap();
                assert_eq!(parsed["status"], "written");
                assert_eq!(parsed["bytes_written"], 42);
                assert_eq!(parsed["replayed_from_operation_id"], true);
            }
            McpOperationStart::Proceed(_) => panic!("completed operation must replay cached result"),
        }

        // Verify bounded history cap (MAX_TRACKED_MCP_OPERATIONS = 200)
        for i in 0..210 {
            let _ = begin_tracked_mcp_operation(
                &mgr,
                Some(&format!("bulk-op-{}", i)),
                "mcp-in",
                "execute_session_command",
                "active-a",
                "Prod Web",
                "uptime",
                "completed",
            );
        }
        assert_eq!(mgr.operations_count(), MAX_TRACKED_MCP_OPERATIONS);
        assert!(mgr.get_operation("deploy-op-001").is_none());
        assert!(mgr.get_operation("bulk-op-209").is_some());
    }

    #[test]
    fn test_unregister_closed_session_in_workspace() {
        let mgr = InboundMcpServerManager::new();
        mgr.sync_workspace(McpWorkspaceSyncPayload {
            sessions: vec![
                crate::remote::RemoteSessionConfig {
                    id: "active-1".to_string(),
                    name: "Prod Web".to_string(),
                    session_type: "ssh".to_string(),
                    host: Some("10.0.2.200".to_string()),
                    ..Default::default()
                },
                crate::remote::RemoteSessionConfig {
                    id: "saved-1".to_string(),
                    name: "Prod Web".to_string(),
                    session_type: "ssh".to_string(),
                    host: Some("10.0.2.200".to_string()),
                    ..Default::default()
                },
            ],
            open_session_ids: vec!["active-1".to_string()],
            active_session_id: Some("active-1".to_string()),
            pane_snapshots: HashMap::from([("active-1".to_string(), "output".to_string())]),
            ..Default::default()
        });

        unregister_closed_session_in_workspace(
            &mgr,
            &McpCloseSessionResponse {
                session_id: "active-1".to_string(),
                saved_id: Some("saved-1".to_string()),
                name: "Prod Web".to_string(),
                session_type: "ssh".to_string(),
                host: Some("10.0.2.200".to_string()),
                port: Some(22),
                closed: true,
            },
        );

        let ws = mgr.workspace.lock().unwrap();
        assert!(ws.open_session_ids.is_empty());
        assert!(ws.active_session_id.is_none());
        assert!(!ws.pane_snapshots.contains_key("active-1"));
        assert_eq!(ws.sessions.len(), 1);
        assert_eq!(ws.sessions[0].id, "saved-1");
    }

    #[test]
    fn test_gui_coordinate_normalization_and_key_mapping() {
        assert_eq!(resolve_gui_coordinates(500.0, 500.0, 1920, 1080, "normalized_1000"), (960, 540));
        assert_eq!(resolve_gui_coordinates(1000.0, 1000.0, 1920, 1080, "normalized_1000"), (1919, 1079));
        assert_eq!(resolve_gui_coordinates(2500.0, -10.0, 1920, 1080, "remote_pixels"), (1919, 0));

        assert_eq!(crate::rdp_embed::map_key_name_to_at_scancode("Win"), Some((0x5B, true)));
        assert_eq!(crate::rdp_embed::map_key_name_to_at_scancode("Enter"), Some((0x1C, false)));
        assert_eq!(crate::rdp_embed::ascii_char_to_at_scancode('A'), Some((0x1E, false, true)));
        assert_eq!(crate::rdp_embed::ascii_char_to_at_scancode('a'), Some((0x1E, false, false)));

        assert_eq!(crate::graphical::map_key_name_to_x11_keysym("Ctrl"), Some(0xFFE3));
        assert_eq!(crate::graphical::map_key_name_to_x11_keysym("Enter"), Some(0xFF0D));
        assert_eq!(crate::graphical::map_key_name_to_x11_keysym("a"), Some(b'a' as u32));
    }

    #[test]
    fn test_gui_png_encode_crop_downscale_and_lease_lifecycle() {
        // 4x4 synthetic RGBA framebuffer
        let rgba = vec![0x42u8; 4 * 4 * 4];
        let (cw, ch, cropped) = crate::graphical::crop_rgba_region(4, 4, &rgba, 1, 1, 2, 2).unwrap();
        assert_eq!((cw, ch), (2, 2));
        let (dw, dh, scaled) = crate::graphical::downscale_rgba_if_needed(4, 4, &rgba, 2);
        assert_eq!((dw, dh), (2, 2));
        let png = crate::graphical::encode_rgba_to_png_bytes(dw, dh, &scaled).unwrap();
        assert_eq!(&png[0..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        assert_eq!(cropped.len(), 2 * 2 * 4);

        let mgr = InboundMcpServerManager::new();
        assert!(mgr.has_active_gui_lease("rdp-1").is_none());
        let exp = mgr.grant_gui_lease("rdp-1", 5);
        assert!(exp > now_epoch_ms());
        assert!(mgr.has_active_gui_lease("rdp-1").is_some());
        assert_eq!(mgr.active_gui_leases_count(), 1);
        assert!(mgr.revoke_gui_lease("rdp-1"));
        assert!(mgr.has_active_gui_lease("rdp-1").is_none());
    }
}
