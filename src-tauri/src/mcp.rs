use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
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
    next_id: u64,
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
        .stderr(Stdio::null());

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
    writeln!(stdin, "{}", init_line)
        .and_then(|_| stdin.flush())
        .map_err(|e| format!("Failed writing initialize to MCP server '{}': {}", server.name, e))?;

    let deadline = std::time::Instant::now() + Duration::from_millis(8000);
    let mut initialized = false;
    while std::time::Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(std::time::Instant::now());
        match rx.recv_timeout(rem.max(Duration::from_millis(50))) {
            Ok(msg) if msg.get("id").and_then(|v| v.as_u64()) == Some(1) => {
                initialized = true;
                break;
            }
            Ok(_) => continue,
            Err(_) => break,
        }
    }

    if !initialized {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!(
            "MCP server '{}' timed out waiting for initialize handshake",
            server.name
        ));
    }

    let notif_line = serde_json::to_string(&initialized_notif).unwrap_or_default();
    let _ = writeln!(stdin, "{}", notif_line).and_then(|_| stdin.flush());

    Ok(PersistentStdioClient {
        child,
        stdin,
        rx,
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
            if proc.child.try_wait().ok().flatten().is_some() {
                Err("MCP stdio child process exited".to_string())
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
                    Err(format!("Failed writing to MCP server '{}': {}", server.name, e))
                } else {
                    let deadline =
                        std::time::Instant::now() + Duration::from_millis(timeout_ms.max(2000));
                    let mut found: Option<serde_json::Value> = None;
                    while std::time::Instant::now() < deadline {
                        let rem = deadline.saturating_duration_since(std::time::Instant::now());
                        match proc.rx.recv_timeout(rem.max(Duration::from_millis(50))) {
                            Ok(msg) if msg.get("id").and_then(|v| v.as_u64()) == Some(req_id) => {
                                found = Some(msg);
                                break;
                            }
                            Ok(_) => continue,
                            Err(_) => break,
                        }
                    }
                    found.ok_or_else(|| {
                        format!("MCP server '{}' timed out ({} ms)", server.name, timeout_ms)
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

/// Executes a JSON-RPC 2.0 request against an HTTP Streamable MCP endpoint.
async fn run_http_mcp_request(
    server: &McpServerConfig,
    payload: serde_json::Value,
    timeout_ms: u64,
) -> Result<serde_json::Value, String> {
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
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading MCP HTTP response: {}", e))?;

    if !status.is_success() {
        return Err(format!("MCP HTTP {} returned {}: {}", url, status, body));
    }

    if status == reqwest::StatusCode::ACCEPTED || body.trim().is_empty() {
        return Ok(serde_json::json!({ "jsonrpc": "2.0", "result": {} }));
    }

    // Handle both application/json and SSE `data: {...}` responses per MCP Streamable HTTP spec
    let trimmed = body.trim();
    if trimmed.starts_with('{') {
        return serde_json::from_str(trimmed)
            .map_err(|e| format!("Invalid MCP JSON response: {}", e));
    }
    for line in trimmed.lines().rev() {
        if let Some(data) = line.trim().strip_prefix("data:") {
            let d = data.trim();
            if d.starts_with('{') {
                if let Ok(j) = serde_json::from_str::<serde_json::Value>(d) {
                    return Ok(j);
                }
            }
        }
    }
    Err(format!("Unrecognized MCP response payload from {}", url))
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
                "name": "AITerminal",
                "version": "0.1.0"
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
        let (init_req, _) = init_handshake_messages();
        let _ = run_http_mcp_request(server, init_req, 5000).await;
        let list_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        });
        run_http_mcp_request(server, list_req, 8000).await?
    } else {
        let srv_clone = server.clone();
        tokio::task::spawn_blocking(move || {
            call_pooled_stdio_mcp(&srv_clone, "tools/list", serde_json::json!({}), 10_000)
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
        let (init_req, _) = init_handshake_messages();
        let _ = run_http_mcp_request(server, init_req, 5000).await;
        let call_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": params
        });
        run_http_mcp_request(server, call_req, 15_000).await?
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
// Part 2: Security-Gated AITerminal Built-In Inbound MCP Server
// Exposes AITerminal sessions, switch CLI help, and Ops Knowledge Base over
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
}

fn default_true() -> bool {
    true
}

impl Default for InboundMcpConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: 17380,
            bearer_token: String::new(),
            require_auth: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboundMcpStatus {
    pub running: bool,
    pub endpoint_url: String,
    pub port: u16,
    pub require_auth: bool,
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
            let lower = masked_line.to_lowercase();
            if let Some(pos) = lower.find(key) {
                let val_start = pos + key.len();
                let tail = &masked_line[val_start..];
                let val_len = tail
                    .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ';' | ',' | '&'))
                    .unwrap_or(tail.len());
                if val_len > 0 {
                    masked_line.replace_range(val_start..val_start + val_len, "***MASKED***");
                }
            }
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

    pub fn status(&self) -> InboundMcpStatus {
        let rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        let port = rt.config.port.max(1024);
        InboundMcpStatus {
            running: rt.running,
            endpoint_url: format!("http://127.0.0.1:{}/mcp", port),
            port,
            require_auth: rt.config.require_auth && !rt.config.bearer_token.trim().is_empty(),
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
            "description": "List all configured and active SSH, Local Shell, Serial Console, and Telnet Switch sessions in AITerminal (zero credentials exposed).",
            "inputSchema": {
                "type": "object",
                "properties": {}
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
            "description": "Execute a shell command (Linux/Windows/Container/SQL REPL) or single/multi-line network switch CLI command (Cisco IOS, H3C Comware, Huawei VRP, Ruijie) on an AITerminal session. Governed by AITerminal's 3-Tier Manual/Safe/Full Command Approval Engine.",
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
                    }
                },
                "required": ["command"]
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
            "description": "Search AITerminal's local DevOps Knowledge Base (Markdown runbooks, network topologies, VLAN plans, SOPs) using BM25 keyword retrieval.",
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
            "description": "Read lines from a specific document inside AITerminal's local DevOps Knowledge Base.",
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
        }
    ])
}

async fn execute_inbound_mcp_tool(
    mgr: &InboundMcpServerManager,
    app: &AppHandle,
    client_hint: &str,
    tool_name: &str,
    args: &serde_json::Value,
) -> Result<String, String> {
    let ws_snapshot = mgr.workspace.lock().unwrap_or_else(|e| e.into_inner()).clone();

    match tool_name {
        "list_terminal_sessions" => {
            let active_id = ws_snapshot.active_session_id.as_deref().unwrap_or("");
            let sanitized: Vec<serde_json::Value> = ws_snapshot
                .sessions
                .iter()
                .map(|s| {
                    let is_open = ws_snapshot.open_session_ids.is_empty()
                        || ws_snapshot.open_session_ids.iter().any(|id| id == &s.id);
                    serde_json::json!({
                        "id": s.id,
                        "name": s.name,
                        "session_type": s.session_type,
                        "host": s.host,
                        "port": s.port,
                        "serial_port": s.serial_port,
                        "baud_rate": s.baud_rate,
                        "device_type": s.device_type,
                        "is_open_tab": is_open,
                        "is_active_tab": s.id == active_id,
                        "has_live_snapshot": ws_snapshot.pane_snapshots.contains_key(&s.id),
                    })
                })
                .collect();
            serde_json::to_string_pretty(&sanitized).map_err(|e| e.to_string())
        }
        "read_terminal_context" => {
            let target_id = args
                .get("session_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| ws_snapshot.active_session_id.clone())
                .ok_or_else(|| "No active session selected; pass `session_id` from list_terminal_sessions.".to_string())?;
            let max_chars = args
                .get("max_chars")
                .and_then(|v| v.as_u64())
                .unwrap_or(8000)
                .min(24_000) as usize;

            let raw_ctx = ws_snapshot
                .pane_snapshots
                .get(&target_id)
                .cloned()
                .unwrap_or_else(|| "(No terminal output captured yet on this session)".to_string());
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
            Ok(tail)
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

            let target_id = args
                .get("session_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| ws_snapshot.active_session_id.clone());

            let sess_cfg = if let Some(ref sid) = target_id {
                ws_snapshot
                    .sessions
                    .iter()
                    .find(|s| &s.id == sid)
                    .or_else(|| {
                        let sid_lower = sid.to_lowercase();
                        ws_snapshot.sessions.iter().find(|s| {
                            s.host
                                .as_deref()
                                .map(|h| h.trim().eq_ignore_ascii_case(&sid_lower))
                                .unwrap_or(false)
                                || s.name.trim().eq_ignore_ascii_case(&sid_lower)
                        })
                    })
                    .cloned()
            } else {
                None
            };
            if target_id.is_some() && sess_cfg.is_none() {
                return Err(format!(
                    "Session '{}' not found in AITerminal workspace. Call list_terminal_sessions first.",
                    target_id.unwrap_or_default()
                ));
            }

            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host Shell".to_string());
            let resolved_sid = sess_cfg
                .as_ref()
                .map(|s| s.id.clone())
                .unwrap_or_else(|| "local".to_string());

            let (risk_level, risk_reason) = crate::ai::AiEngine::assess_risk(&command);
            let approval_mode = ws_snapshot
                .approval_mode
                .as_deref()
                .unwrap_or("manual")
                .to_string();
            let needs_approval = approval_mode == "manual"
                || (approval_mode == "safe" && risk_level != crate::ai::RiskLevel::Safe)
                || risk_level == crate::ai::RiskLevel::Critical;

            let req_id = format!("mcp-in-{}", uuid::Uuid::new_v4());
            let approval_state = if needs_approval {
                let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
                {
                    let mut map = mgr.approval_waiters.lock().unwrap_or_else(|e| e.into_inner());
                    map.insert(req_id.clone(), tx);
                }
                let _ = app.emit(
                    "mcp-inbound-approval-req",
                    McpInboundApprovalRequest {
                        request_id: req_id.clone(),
                        session_id: resolved_sid.clone(),
                        session_name: session_label.clone(),
                        command: command.clone(),
                        explanation: explanation.clone(),
                        risk_level: risk_level.clone(),
                        risk_reason: risk_reason.clone(),
                        client_hint: client_hint.to_string(),
                    },
                );

                let approved = match tokio::time::timeout(Duration::from_secs(180), rx).await {
                    Ok(Ok(val)) => val,
                    _ => {
                        let mut map = mgr.approval_waiters.lock().unwrap_or_else(|e| e.into_inner());
                        map.remove(&req_id);
                        false
                    }
                };
                if !approved {
                    return Err(format!(
                        "Operator rejected or timed out Inbound MCP command approval on '{}' for command: {}",
                        session_label, command
                    ));
                }
                "manual_approved".to_string()
            } else if approval_mode == "full" {
                "auto_approved_full".to_string()
            } else {
                "auto_approved_safe".to_string()
            };

            let out = crate::ai::AiEngine::execute_copilot_terminal_command(
                Some(app),
                sess_cfg.as_ref(),
                &command,
            )
            .await?;

            let mut combined = out.stdout.trim_end().to_string();
            if !out.stderr.trim().is_empty() {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(out.stderr.trim_end());
            }
            let clean_out = crate::strip_ansi_and_control_chars(&combined);

            // Mirror Inbound MCP command execution into the target terminal stream & audit log
            let _ = app.emit(
                "copilot-mirror-terminal-block",
                crate::ai::CopilotMirrorBlockPayload {
                    step_id: req_id,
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

            let external_out = if ws_snapshot.privacy_masking {
                mask_sensitive_text(&clean_out)
            } else {
                clean_out
            };

            Ok(format!(
                "[Session: {} ({}) | Exit Code: {} | Duration: {}ms{}]\n{}",
                session_label,
                resolved_sid,
                out.exit_code,
                out.duration_ms,
                out.hostname
                    .as_ref()
                    .map(|h| format!(" | Prompt: {}", h))
                    .unwrap_or_default(),
                if external_out.trim().is_empty() {
                    "(no stdout/stderr output)".to_string()
                } else {
                    external_out.chars().take(16_000).collect()
                }
            ))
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
            let matched_sess = ws_snapshot
                .sessions
                .iter()
                .find(|s| s.id == sid)
                .or_else(|| {
                    let sid_lower = sid.to_lowercase();
                    ws_snapshot.sessions.iter().find(|s| {
                        s.host
                            .as_deref()
                            .map(|h| h.trim().eq_ignore_ascii_case(&sid_lower))
                            .unwrap_or(false)
                            || s.name.trim().eq_ignore_ascii_case(&sid_lower)
                    })
                });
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
            let help_text = dm.probe_help(None, resolved_sid, prefix, None, || false).await?;
            Ok(if help_text.trim().is_empty() {
                "(No '?' CLI help returned by device)".to_string()
            } else {
                help_text
            })
        }
        "search_ops_knowledge_base" => {
            if !ws_snapshot.kb_enabled {
                return Ok("Local DevOps Knowledge Base is currently disabled in AITerminal.".to_string());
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
                return Ok("No matching documents found in AITerminal Knowledge Base.".to_string());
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
        _ => Err(format!("Unknown AITerminal MCP tool '{}'", tool_name)),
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
                        "name": "aiterminal-ops-mcp",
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

            match execute_inbound_mcp_tool(mgr, app, client_hint, tool_name, &arguments).await {
                Ok(text) => Some(serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "content": [
                            {
                                "type": "text",
                                "text": text
                            }
                        ],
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
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: http://127.0.0.1\r\nAccess-Control-Allow-Headers: Content-Type, Authorization, X-AITerminal-Token, Mcp-Session-Id\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: close\r\n\r\n",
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
                "x-aiterminal-token" => alt_token = val.to_string(),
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
                    "message": "Unauthorized: valid Bearer token required for AITerminal Inbound MCP Server"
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
            "server": "aiterminal-ops-mcp",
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
        let raw = "export API_KEY=secret12345\ncurl -H \"Authorization: Bearer my-super-token\" https://api.internal\nOPENAI=sk-proj1234567890abcdef";
        let masked = mask_sensitive_text(raw);
        assert!(!masked.contains("secret12345"));
        assert!(!masked.contains("my-super-token"));
        assert!(!masked.contains("sk-proj1234567890abcdef"));
        assert!(masked.contains("***MASKED***"));
    }
}
