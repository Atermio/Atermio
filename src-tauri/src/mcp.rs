use serde::{Deserialize, Serialize};
use std::collections::HashMap;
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
    #[serde(default)]
    pub skip_approval: bool,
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
            skip_approval: false,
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
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "description": "Maximum milliseconds to wait before returning live terminal state if the command blocks on an interactive prompt (default 30000, range 2000-180000)."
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

    let sess_cfg = if let Some(ref sid) = target_id {
        ws.sessions
            .iter()
            .find(|s| &s.id == sid)
            .or_else(|| {
                let sid_lower = sid.to_lowercase();
                ws.sessions.iter().find(|s| {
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
) -> bool {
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
    match tokio::time::timeout(Duration::from_secs(180), rx).await {
        Ok(Ok(val)) => val,
        _ => {
            let mut map = mgr.approval_waiters.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(req_id);
            false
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
            Ok(tail)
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

            let upty_mgr = app
                .try_state::<crate::pty_shell::UnifiedPtyManager>()
                .ok_or_else(|| "Unified PTY manager unavailable".to_string())?
                .inner()
                .clone();
            if !upty_mgr.has_session(&resolved_sid) {
                return Err(format!(
                    "Session '{}' does not have an open Unified Real PTY. Open the tab in AITerminal first.",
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
            let needs_approval = !mcp_skip_approval
                && (approval_mode == "manual"
                    || (approval_mode == "safe" && risk_level != crate::ai::RiskLevel::Safe)
                    || risk_level == crate::ai::RiskLevel::Critical);

            let req_id = format!("mcp-int-{}", uuid::Uuid::new_v4());
            let approval_state = if needs_approval {
                let approved = await_inbound_mcp_approval(
                    mgr,
                    app,
                    &req_id,
                    &resolved_sid,
                    &session_label,
                    &command,
                    &explanation,
                    &risk_level,
                    risk_reason.as_deref(),
                    client_hint,
                )
                .await;
                if !approved {
                    return Err(format!(
                        "Operator rejected or timed out Inbound MCP interactive command approval on '{}' for: {}",
                        session_label, command
                    ));
                }
                "manual_approved".to_string()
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
            let session_label = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host Shell".to_string());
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
                    let approved = await_inbound_mcp_approval(
                        mgr,
                        app,
                        &req_id,
                        &resolved_sid,
                        &session_label,
                        stripped,
                        &explanation,
                        &risk_level,
                        risk_reason.as_deref(),
                        client_hint,
                    )
                    .await;
                    if !approved {
                        return Err(format!(
                            "Operator rejected or timed out Inbound MCP stdin approval on '{}' for: {}",
                            session_label, stripped
                        ));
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
            let needs_approval = !mcp_skip_approval
                && (approval_mode == "manual"
                    || (approval_mode == "safe" && risk_level != crate::ai::RiskLevel::Safe)
                    || risk_level == crate::ai::RiskLevel::Critical);

            let req_id = format!("mcp-in-{}", uuid::Uuid::new_v4());
            let approval_state = if needs_approval {
                let approved = await_inbound_mcp_approval(
                    mgr,
                    app,
                    &req_id,
                    &resolved_sid,
                    &session_label,
                    &command,
                    &explanation,
                    &risk_level,
                    risk_reason.as_deref(),
                    client_hint,
                )
                .await;
                if !approved {
                    return Err(format!(
                        "Operator rejected or timed out Inbound MCP command approval on '{}' for command: {}",
                        session_label, command
                    ));
                }
                "manual_approved".to_string()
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
                Ok(res) => res?,
                Err(_) => {
                    let live_snap = app
                        .try_state::<crate::pty_shell::UnifiedPtyManager>()
                        .and_then(|m| m.get_live_snapshot(&resolved_sid))
                        .map(|s| sanitize_live_snapshot_json(s, ws_snapshot.privacy_masking));
                    let summary = serde_json::json!({
                        "status": "timed_out_still_running",
                        "session_id": resolved_sid,
                        "session_name": session_label,
                        "timeout_ms": timeout_ms,
                        "note": "Command did not complete within timeout_ms (it may be waiting on an interactive prompt or running a long foreground task). Use `get_terminal_state`, `write_session_stdin`, or `interrupt_session`.",
                        "state": live_snap,
                    });
                    return serde_json::to_string_pretty(&summary).map_err(|e| e.to_string());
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
            }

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
}
