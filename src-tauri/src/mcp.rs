use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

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

/// Executes a sequence of JSON-RPC 2.0 requests against a `stdio` MCP server process.
fn run_stdio_mcp_exchange(
    server: &McpServerConfig,
    requests: Vec<serde_json::Value>,
    expected_final_id: u64,
    timeout_ms: u64,
) -> Result<serde_json::Value, String> {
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
        // Support .cmd / .bat wrappers such as npx, pnpm, uvx seamlessly on Windows
        if bin.eq_ignore_ascii_case("npx")
            || bin.eq_ignore_ascii_case("npm")
            || bin.eq_ignore_ascii_case("pnpm")
            || bin.ends_with(".cmd")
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

    let (tx, rx) = mpsc::channel::<Result<serde_json::Value, String>>();

    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() || !trimmed.starts_with('{') {
                continue;
            }
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) {
                if json.get("id").and_then(|v| v.as_u64()) == Some(expected_final_id) {
                    let _ = tx.send(Ok(json));
                    return;
                }
            }
        }
        let _ = tx.send(Err("MCP server closed stdout before responding".to_string()));
    });

    for req in requests {
        let serialized = serde_json::to_string(&req).unwrap_or_default();
        if let Err(e) = writeln!(stdin, "{}", serialized).and_then(|_| stdin.flush()) {
            let _ = child.kill();
            return Err(format!("Failed writing JSON-RPC to MCP server '{}': {}", server.name, e));
        }
    }

    let res = rx
        .recv_timeout(Duration::from_millis(timeout_ms.max(2000)))
        .map_err(|_| format!("MCP server '{}' timed out ({} ms)", server.name, timeout_ms));

    let _ = child.kill();
    let _ = child.wait();
    res?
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
    let list_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {}
    });

    let resp_json = if server.transport == "http" {
        let (init_req, _) = init_handshake_messages();
        let _ = run_http_mcp_request(server, init_req, 5000).await;
        run_http_mcp_request(server, list_req, 8000).await?
    } else {
        let srv_clone = server.clone();
        let (init_req, initialized_notif) = init_handshake_messages();
        tokio::task::spawn_blocking(move || {
            run_stdio_mcp_exchange(&srv_clone, vec![init_req, initialized_notif, list_req], 2, 10_000)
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
    let call_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments
        }
    });

    let resp_json = if server.transport == "http" {
        let (init_req, _) = init_handshake_messages();
        let _ = run_http_mcp_request(server, init_req, 5000).await;
        run_http_mcp_request(server, call_req, 15_000).await?
    } else {
        let srv_clone = server.clone();
        let (init_req, initialized_notif) = init_handshake_messages();
        tokio::task::spawn_blocking(move || {
            run_stdio_mcp_exchange(&srv_clone, vec![init_req, initialized_notif, call_req], 3, 15_000)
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
