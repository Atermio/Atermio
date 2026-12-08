//! Copilot / Agent built-in tool schema definitions, MCP tool discovery, tool execution
//! dispatcher, Knowledge Base BM25 auto-retrieval, and Markdown command extraction for `AiEngine`.

use super::{AiEngine, ProposedFileEdit};

impl AiEngine {
    /// Discovers tools across all enabled MCP servers cleanly with fault isolation
    pub(super) async fn discover_enabled_mcp_tools(
        mcp_servers: &[crate::mcp::McpServerConfig],
    ) -> Vec<(crate::mcp::McpServerConfig, crate::mcp::McpToolInfo)> {
        let mut out = Vec::new();
        for srv in mcp_servers.iter().filter(|s| s.enabled) {
            if let Ok(tools) = crate::mcp::discover_server_tools(srv).await {
                for t in tools {
                    out.push((srv.clone(), t));
                }
            }
        }
        out
    }

    /// Returns JSON schema definitions of built-in read-only diagnostic tools, KB tools, Command Execution tool, and MCP tools
    pub(super) fn build_agent_tools_schema(
        is_network_device: bool,
        kb_enabled: bool,
        allow_file_proposal: bool,
        allow_command_exec: bool,
        mcp_tools: &[(crate::mcp::McpServerConfig, crate::mcp::McpToolInfo)],
    ) -> serde_json::Value {
        let mut arr: Vec<serde_json::Value> = Vec::new();

        if allow_command_exec {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "execute_terminal_command",
                    "description": "Execute a shell, database REPL (SQL), or network switch CLI command through the operator's Command Approval Policy (Manual / Safe Auto / Full Auto) and return its real stdout/stderr and exit code.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "command": {
                                "type": "string",
                                "description": "Single concise command matching the active execution target (e.g. 'SHOW DATABASES;' or 'SELECT instance_name, status FROM v$instance;' inside a database REPL; 'free -h && df -hT' on Linux host; 'display memory-usage' on a switch)."
                            },
                            "explanation": {
                                "type": "string",
                                "description": "Concise human-readable reason for executing this command."
                            },
                            "target": {
                                "type": "string",
                                "enum": ["auto", "foreground", "host_shell"],
                                "description": "Where to execute when the active terminal is currently inside an interactive foreground process (e.g. mysql>, SQL>, psql, python3, vim). Use 'foreground' to send SQL/REPL commands directly into the live database/REPL without exiting it; use 'host_shell' to run Linux/OS host commands out-of-band without disrupting the active database/TUI session; 'auto' selects intelligently."
                            }
                        },
                        "required": ["command", "explanation"]
                    }
                }
            }));
        }

        if !is_network_device {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "get_system_metrics",
                    "description": "Read live CPU, memory, disk usage, network throughput, OS info, and uptime of the active terminal host.",
                    "parameters": {
                        "type": "object",
                        "properties": {},
                        "required": []
                    }
                }
            }));
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "list_directory",
                    "description": "List files and directories at a given path on the active host (read-only).",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Directory path to inspect (e.g. '.', '/etc/nginx', 'C:\\logs')."
                            }
                        },
                        "required": []
                    }
                }
            }));
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "read_file_snippet",
                    "description": "Read up to 6KB snippet of a configuration, script, or log file on the active host (read-only).",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "File path to read."
                            }
                        },
                        "required": ["path"]
                    }
                }
            }));
        }

        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "probe_tcp_port",
                "description": "Test TCP reachability and RTT latency to a target host and port.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "host": { "type": "string", "description": "Target hostname or IPv4/IPv6 address." },
                        "port": { "type": "integer", "description": "Target TCP port (1-65535)." }
                    },
                    "required": ["host", "port"]
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "list_serial_ports",
                "description": "Enumerate available hardware RS-232 and USB-UART serial ports on the workstation.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": []
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "get_local_network_ips",
                "description": "List the local workstation's active LAN IPv4 addresses (excluding 127.0.0.1 loopback) so remote switches, routers, or servers can reach AITerminal's built-in TFTP/FTP/HTTP servers.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": []
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "manage_tftp_server",
                "description": "Control AITerminal's built-in TFTP server (live-synced with Toolbox UI) for exporting/backing up switch/router configurations or serving firmware images. Supports status, start, stop, and list_files.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["status", "start", "stop", "list_files"],
                            "description": "Action to perform on the built-in TFTP server."
                        },
                        "bind_ip": {
                            "type": "string",
                            "description": "Local bind IP address (default '0.0.0.0' to listen on all LAN interfaces)."
                        },
                        "port": {
                            "type": "integer",
                            "description": "UDP port to listen on (default 69)."
                        },
                        "root_dir": {
                            "type": "string",
                            "description": "Directory for receiving/serving TFTP files (defaults to Toolbox root directory)."
                        },
                        "allow_write": {
                            "type": "boolean",
                            "description": "Allow remote devices to upload/export files via TFTP WRQ (default true)."
                        },
                        "allow_overwrite": {
                            "type": "boolean",
                            "description": "Allow overwriting existing files with the same name (default true)."
                        }
                    },
                    "required": ["action"]
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "manage_ftp_server",
                "description": "Control AITerminal's built-in FTP server (live-synced with Toolbox UI) for backing up or transferring switch/router configs and OS images. Supports status, start, stop, and list_files.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["status", "start", "stop", "list_files"],
                            "description": "Action to perform on the built-in FTP server."
                        },
                        "bind_ip": { "type": "string", "description": "Bind IP (default '0.0.0.0')." },
                        "advertise_ip": { "type": "string", "description": "LAN IP advertised in PASV replies (defaults to primary LAN IP)." },
                        "port": { "type": "integer", "description": "TCP port (default 2121; use 21 if required by switch)." },
                        "root_dir": { "type": "string", "description": "Root transfer directory (defaults to Toolbox root directory)." },
                        "allow_write": { "type": "boolean", "description": "Allow uploads (default true)." },
                        "allow_anonymous": { "type": "boolean", "description": "Allow anonymous login (default true)." },
                        "username": { "type": "string", "description": "Optional FTP username (default 'admin')." },
                        "password": { "type": "string", "description": "Optional FTP password (default 'admin')." }
                    },
                    "required": ["action"]
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "manage_http_server",
                "description": "Control AITerminal's built-in HTTP file server (live-synced with Toolbox UI) for serving/receiving configs, scripts, or firmware via curl/wget/fetch. Supports status, start, stop, and list_files.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["status", "start", "stop", "list_files"],
                            "description": "Action to perform on the built-in HTTP server."
                        },
                        "bind_ip": { "type": "string", "description": "Bind IP (default '0.0.0.0')." },
                        "port": { "type": "integer", "description": "TCP port (default 8080)." },
                        "root_dir": { "type": "string", "description": "Root directory (defaults to Toolbox root directory)." },
                        "allow_upload": { "type": "boolean", "description": "Allow HTTP PUT/POST uploads (default true)." }
                    },
                    "required": ["action"]
                }
            }
        }));

        if kb_enabled {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "search_knowledge_base",
                    "description": "Search local DevOps manuals, vendor CHM network device command references (Huawei/H3C/Ruijie/Cisco), environment topology docs, switch/server runbooks, and SOP notes by keyword or phrase.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "query": {
                                "type": "string",
                                "description": "Keywords, IP/VLAN, error code, hostname, or operational topic to search."
                            },
                            "top_k": {
                                "type": "integer",
                                "description": "Max number of relevant chunks to return (default 4)."
                            }
                        },
                        "required": ["query"]
                    }
                }
            }));
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "read_knowledge_doc",
                    "description": "Read full lines from a local knowledge base manual or runbook returned by search_knowledge_base.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Document path or filename from the knowledge base."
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
            }));
        }

        if allow_file_proposal && !is_network_device {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "propose_file_edit",
                    "description": "Stage a safe Side-by-Side Diff approval card for creating or modifying a configuration/script file (with automatic backup upon user approval). Never modifies disk without user confirmation.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Full target file path on the active local or SSH host (e.g. '/etc/nginx/conf.d/app.conf')."
                            },
                            "content": {
                                "type": "string",
                                "description": "Complete updated file content to review in Side-by-Side Diff."
                            },
                            "description": {
                                "type": "string",
                                "description": "Concise summary of what changed and why."
                            }
                        },
                        "required": ["path", "content"]
                    }
                }
            }));
        }

        for (_, mcp_tool) in mcp_tools {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": mcp_tool.qualified_name,
                    "description": mcp_tool.description,
                    "parameters": mcp_tool.input_schema
                }
            }));
        }

        serde_json::Value::Array(arr)
    }

    /// Formats a concise, localized human-readable outcome summary for an executed AI agent tool
    pub(super) fn summarize_agent_tool_outcome(
        tool_name: &str,
        args: &serde_json::Value,
        raw_output: &str,
        is_en: bool,
    ) -> (String, String) {
        let parsed: Option<serde_json::Value> = serde_json::from_str(raw_output).ok();
        let action = args
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("status");

        match tool_name {
            "get_local_network_ips" => {
                if let Some(ref j) = parsed {
                    let ips: Vec<String> = j["interfaces"]
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|i| i["ip"].as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    if !ips.is_empty() {
                        let list_str = ips.join(", ");
                        return (
                            "ok".to_string(),
                            if is_en {
                                format!("LAN IPv4: {}", list_str)
                            } else {
                                format!("本机局域网 IP: {}", list_str)
                            },
                        );
                    }
                }
                (
                    "ok".to_string(),
                    if is_en {
                        "Checked workstation network interfaces".to_string()
                    } else {
                        "已查询本机网卡地址".to_string()
                    },
                )
            }
            "manage_tftp_server" | "manage_ftp_server" | "manage_http_server" => {
                let proto = match tool_name {
                    "manage_tftp_server" => "TFTP (UDP)",
                    "manage_ftp_server" => "FTP (TCP)",
                    _ => "HTTP (TCP)",
                };
                if let Some(ref j) = parsed {
                    if j.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                        let err = j
                            .get("error")
                            .and_then(|v| v.as_str())
                            .unwrap_or("failed");
                        return ("error".to_string(), err.chars().take(120).collect());
                    }
                    let st_obj = j.get("status").unwrap_or(j);
                    let running = st_obj
                        .get("running")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(action == "start");
                    let bind_ip = st_obj
                        .get("bind_ip")
                        .and_then(|v| v.as_str())
                        .unwrap_or("0.0.0.0");
                    let port = st_obj.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
                    let root_dir = st_obj
                        .get("root_dir")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if action == "list_files" {
                        let count = j["files"].as_array().map(|a| a.len()).unwrap_or(0);
                        return (
                            "ok".to_string(),
                            if is_en {
                                format!("{} files in {}", count, root_dir)
                            } else {
                                format!("目录共 {} 个文件 ({})", count, root_dir)
                            },
                        );
                    }
                    if action == "stop" || !running {
                        return (
                            "ok".to_string(),
                            if is_en {
                                format!("{} server stopped", proto)
                            } else {
                                format!("{} 服务已停止", proto)
                            },
                        );
                    }
                    return (
                        "ok".to_string(),
                        if is_en {
                            format!("{} listening on {}:{} ({})", proto, bind_ip, port, root_dir)
                        } else {
                            format!("已就绪 {} {}:{} · 目录 {}", proto, bind_ip, port, root_dir)
                        },
                    );
                }
                ("ok".to_string(), raw_output.chars().take(100).collect())
            }
            "probe_tcp_port" => {
                let is_err = raw_output.contains("UNREACHABLE") || raw_output.contains("error");
                (
                    if is_err { "error" } else { "ok" }.to_string(),
                    raw_output.lines().next().unwrap_or("").chars().take(100).collect(),
                )
            }
            _ => {
                let lower = raw_output.to_lowercase();
                let is_err = lower.starts_with("error") || lower.starts_with("failed to");
                let first_line = raw_output
                    .lines()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("")
                    .chars()
                    .take(96)
                    .collect::<String>();
                (if is_err { "error" } else { "ok" }.to_string(), first_line)
            }
        }
    }

    /// Executes a diagnostic, Toolbox, Knowledge Base, or external MCP tool requested by the LLM
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_agent_tool(
        app: Option<&tauri::AppHandle>,
        toolbox: Option<&crate::toolbox::ToolboxManager>,
        tool_name: &str,
        args_json: &str,
        session_context: Option<&crate::remote::RemoteSessionConfig>,
        kb_sources: &[String],
        mcp_tools: &[(crate::mcp::McpServerConfig, crate::mcp::McpToolInfo)],
        kb_hits_out: &mut Vec<String>,
        proposed_edits_out: &mut Vec<ProposedFileEdit>,
    ) -> String {
        let args: serde_json::Value =
            serde_json::from_str(args_json).unwrap_or_else(|_| serde_json::json!({}));

        if tool_name == "get_local_network_ips" {
            let ifaces = tokio::task::spawn_blocking(crate::toolbox::list_local_interfaces)
                .await
                .unwrap_or_default();
            let lan_ips: Vec<_> = ifaces
                .into_iter()
                .filter(|i| i.ip != "0.0.0.0" && !i.ip.starts_with("127."))
                .collect();
            return serde_json::json!({
                "note": "Use one of these workstation LAN IPv4 addresses (NEVER 127.0.0.1) as the target TFTP/FTP/HTTP server IP on remote switches/routers.",
                "interfaces": lan_ips,
                "default_toolbox_dir": crate::toolbox::default_toolbox_dir().to_string_lossy()
            })
            .to_string();
        }

        if tool_name == "manage_tftp_server" {
            let Some(tb) = toolbox else {
                return "Built-in ToolboxManager is unavailable in this runtime context.".to_string();
            };
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("status");
            let lan_ips: Vec<String> = crate::toolbox::list_local_interfaces()
                .into_iter()
                .filter(|i| i.ip != "0.0.0.0" && !i.ip.starts_with("127."))
                .map(|i| i.ip)
                .collect();
            return match action {
                "start" => {
                    let Some(app_handle) = app else {
                        return "Cannot start TFTP server: missing Tauri AppHandle.".to_string();
                    };
                    let cur = tb.tftp_status();
                    let cfg = crate::toolbox::TftpConfig {
                        bind_ip: args
                            .get("bind_ip")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("0.0.0.0")
                            .to_string(),
                        port: args
                            .get("port")
                            .and_then(|v| v.as_u64())
                            .map(|p| p.clamp(1, 65535) as u16)
                            .unwrap_or(if cur.port > 0 { cur.port } else { 69 }),
                        root_dir: args
                            .get("root_dir")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if cur.root_dir.is_empty() {
                                    crate::toolbox::default_toolbox_dir().to_string_lossy().to_string()
                                } else {
                                    cur.root_dir
                                }
                            }),
                        allow_write: args.get("allow_write").and_then(|v| v.as_bool()).unwrap_or(true),
                        allow_overwrite: args.get("allow_overwrite").and_then(|v| v.as_bool()).unwrap_or(true),
                    };
                    match tb.start_tftp(app_handle.clone(), cfg).await {
                        Ok(st) => serde_json::json!({
                            "ok": true,
                            "status": st,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                        Err(e) => serde_json::json!({
                            "ok": false,
                            "error": e,
                            "hint": "If UDP port 69 is occupied or requires permission, check if another TFTP server is running or retry with an alternate port.",
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                    }
                }
                "stop" => {
                    let st = tb.stop_tftp();
                    serde_json::json!({ "ok": true, "status": st }).to_string()
                }
                "list_files" => {
                    let st = tb.tftp_status();
                    let dir = args
                        .get("root_dir")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&st.root_dir)
                        .to_string();
                    let files = crate::toolbox::list_directory_files(&dir).unwrap_or_default();
                    serde_json::json!({
                        "running": st.running,
                        "root_dir": dir,
                        "files_received": st.files_received,
                        "files_sent": st.files_sent,
                        "files": files
                    })
                    .to_string()
                }
                _ => {
                    let st = tb.tftp_status();
                    serde_json::json!({
                        "status": st,
                        "reachable_lan_ips": lan_ips
                    })
                    .to_string()
                }
            };
        }

        if tool_name == "manage_ftp_server" {
            let Some(tb) = toolbox else {
                return "Built-in ToolboxManager is unavailable in this runtime context.".to_string();
            };
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("status");
            let lan_ips: Vec<String> = crate::toolbox::list_local_interfaces()
                .into_iter()
                .filter(|i| i.ip != "0.0.0.0" && !i.ip.starts_with("127."))
                .map(|i| i.ip)
                .collect();
            return match action {
                "start" => {
                    let Some(app_handle) = app else {
                        return "Cannot start FTP server: missing Tauri AppHandle.".to_string();
                    };
                    let cur = tb.ftp_status();
                    let cfg = crate::toolbox::FtpServerConfig {
                        bind_ip: args
                            .get("bind_ip")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("0.0.0.0")
                            .to_string(),
                        advertise_ip: args
                            .get("advertise_ip")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .or_else(|| lan_ips.first().cloned()),
                        port: args
                            .get("port")
                            .and_then(|v| v.as_u64())
                            .map(|p| p.clamp(1, 65535) as u16)
                            .unwrap_or(if cur.port > 0 { cur.port } else { 2121 }),
                        root_dir: args
                            .get("root_dir")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if cur.root_dir.is_empty() {
                                    crate::toolbox::default_toolbox_dir().to_string_lossy().to_string()
                                } else {
                                    cur.root_dir
                                }
                            }),
                        allow_write: args.get("allow_write").and_then(|v| v.as_bool()).unwrap_or(true),
                        allow_anonymous: args.get("allow_anonymous").and_then(|v| v.as_bool()).unwrap_or(true),
                        username: args
                            .get("username")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .or_else(|| Some("admin".to_string())),
                        password: args
                            .get("password")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .or_else(|| Some("admin".to_string())),
                    };
                    match tb.start_ftp(app_handle.clone(), cfg).await {
                        Ok(st) => serde_json::json!({
                            "ok": true,
                            "status": st,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                        Err(e) => serde_json::json!({
                            "ok": false,
                            "error": e,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                    }
                }
                "stop" => {
                    let st = tb.stop_ftp();
                    serde_json::json!({ "ok": true, "status": st }).to_string()
                }
                "list_files" => {
                    let st = tb.ftp_status();
                    let dir = args
                        .get("root_dir")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&st.root_dir)
                        .to_string();
                    let files = crate::toolbox::list_directory_files(&dir).unwrap_or_default();
                    serde_json::json!({
                        "running": st.running,
                        "root_dir": dir,
                        "files_received": st.files_received,
                        "files_sent": st.files_sent,
                        "files": files
                    })
                    .to_string()
                }
                _ => {
                    let st = tb.ftp_status();
                    serde_json::json!({
                        "status": st,
                        "reachable_lan_ips": lan_ips
                    })
                    .to_string()
                }
            };
        }

        if tool_name == "manage_http_server" {
            let Some(tb) = toolbox else {
                return "Built-in ToolboxManager is unavailable in this runtime context.".to_string();
            };
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("status");
            let lan_ips: Vec<String> = crate::toolbox::list_local_interfaces()
                .into_iter()
                .filter(|i| i.ip != "0.0.0.0" && !i.ip.starts_with("127."))
                .map(|i| i.ip)
                .collect();
            return match action {
                "start" => {
                    let Some(app_handle) = app else {
                        return "Cannot start HTTP server: missing Tauri AppHandle.".to_string();
                    };
                    let cur = tb.http_status();
                    let cfg = crate::toolbox::HttpServerConfig {
                        bind_ip: args
                            .get("bind_ip")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("0.0.0.0")
                            .to_string(),
                        port: args
                            .get("port")
                            .and_then(|v| v.as_u64())
                            .map(|p| p.clamp(1, 65535) as u16)
                            .unwrap_or(if cur.port > 0 { cur.port } else { 8080 }),
                        root_dir: args
                            .get("root_dir")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if cur.root_dir.is_empty() {
                                    crate::toolbox::default_toolbox_dir().to_string_lossy().to_string()
                                } else {
                                    cur.root_dir
                                }
                            }),
                        allow_upload: args.get("allow_upload").and_then(|v| v.as_bool()).unwrap_or(true),
                        username: None,
                        password: None,
                    };
                    match tb.start_http(app_handle.clone(), cfg).await {
                        Ok(st) => serde_json::json!({
                            "ok": true,
                            "status": st,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                        Err(e) => serde_json::json!({
                            "ok": false,
                            "error": e,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                    }
                }
                "stop" => {
                    let st = tb.stop_http();
                    serde_json::json!({ "ok": true, "status": st }).to_string()
                }
                "list_files" => {
                    let st = tb.http_status();
                    let dir = args
                        .get("root_dir")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&st.root_dir)
                        .to_string();
                    let files = crate::toolbox::list_directory_files(&dir).unwrap_or_default();
                    serde_json::json!({
                        "running": st.running,
                        "root_dir": dir,
                        "files": files
                    })
                    .to_string()
                }
                _ => {
                    let st = tb.http_status();
                    serde_json::json!({
                        "status": st,
                        "reachable_lan_ips": lan_ips
                    })
                    .to_string()
                }
            };
        }

        if tool_name == "propose_file_edit" {
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let content = args
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let description = args
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("Proposed configuration update")
                .to_string();
            if path.is_empty() {
                return "Error: `path` is required for propose_file_edit".to_string();
            }
            proposed_edits_out.push(ProposedFileEdit {
                path: path.clone(),
                content,
                description,
            });
            return format!(
                "Staged Side-by-Side Diff approval card for '{}'. Waiting for user review in UI.",
                path
            );
        }

        if tool_name.starts_with("mcp__") {
            if let Some((srv, info)) = mcp_tools.iter().find(|(_, t)| t.qualified_name == tool_name) {
                return match crate::mcp::invoke_server_tool(srv, &info.name, args).await {
                    Ok(out) => out.chars().take(12_000).collect(),
                    Err(e) => format!("MCP tool '{}' error: {}", tool_name, e),
                };
            }
            return format!("Unknown MCP tool '{}'", tool_name);
        }

        if tool_name == "search_knowledge_base" {
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let top_k = args.get("top_k").and_then(|v| v.as_u64()).unwrap_or(4) as usize;
            let srcs = kb_sources.to_vec();
            let hits = tokio::task::spawn_blocking(move || {
                crate::kb::search_knowledge(&query, &srcs, top_k)
            })
            .await
            .unwrap_or_default();
            if hits.is_empty() {
                return "No matching documents found in local knowledge base.".to_string();
            }
            let mut formatted = Vec::new();
            for h in hits {
                let badge = if h.section == h.doc_title {
                    h.doc_title.clone()
                } else {
                    format!("{} § {}", h.doc_title, h.section)
                };
                if !kb_hits_out.contains(&badge) {
                    kb_hits_out.push(badge);
                }
                formatted.push(format!(
                    "[Doc: {} | Path: {} | Line {} | Score {:.2}]\n{}",
                    h.doc_title, h.path, h.start_line, h.score, h.snippet
                ));
            }
            return formatted.join("\n\n---\n\n");
        }

        if tool_name == "read_knowledge_doc" {
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let start_line = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            let max_lines = args.get("max_lines").and_then(|v| v.as_u64()).unwrap_or(120) as usize;
            let srcs = kb_sources.to_vec();
            let path_label = std::path::Path::new(&path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&path)
                .to_string();
            let res = tokio::task::spawn_blocking(move || {
                crate::kb::read_knowledge_document(&path, &srcs, start_line, max_lines)
            })
            .await
            .unwrap_or_else(|e| Err(format!("KB read task error: {}", e)));
            return match res {
                Ok(text) => {
                    if !kb_hits_out.contains(&path_label) {
                        kb_hits_out.push(path_label);
                    }
                    text
                }
                Err(e) => e,
            };
        }

        let sess_owned = session_context.cloned();
        let name_owned = tool_name.to_string();

        tokio::task::spawn_blocking(move || match name_owned.as_str() {
            "get_system_metrics" => {
                if let Some(ref s) = sess_owned {
                    if s.session_type == "ssh" {
                        if let Ok(m) = crate::remote::get_or_create_session_metrics(s) {
                            return serde_json::to_string(&m).unwrap_or_default();
                        }
                    }
                }
                let m = crate::remote::get_local_system_metrics();
                serde_json::to_string(&m).unwrap_or_default()
            }
            "list_directory" => {
                let target_path = args
                    .get("path")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(".");
                if let Some(ref s) = sess_owned {
                    if s.session_type == "ssh" {
                        let cmd = format!(
                            "ls -la {} 2>&1 | head -n 60",
                            crate::sh_single_quote(target_path)
                        );
                        return crate::remote::run_ssh_quick_probe(s, &cmd, None)
                            .unwrap_or_else(|e| format!("SSH list_directory error: {}", e));
                    }
                }
                let mut entries = Vec::new();
                match std::fs::read_dir(target_path) {
                    Ok(rd) => {
                        for entry in rd.flatten().take(60) {
                            let fname = entry.file_name().to_string_lossy().to_string();
                            let kind = if entry.path().is_dir() { "DIR" } else { "FILE" };
                            let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                            entries.push(format!("[{}] {} ({} bytes)", kind, fname, sz));
                        }
                        if entries.is_empty() {
                            "Directory is empty".to_string()
                        } else {
                            entries.join("\n")
                        }
                    }
                    Err(e) => format!("Failed to read directory '{}': {}", target_path, e),
                }
            }
            "read_file_snippet" => {
                let target_path = match args.get("path").and_then(|v| v.as_str()).map(str::trim) {
                    Some(p) if !p.is_empty() => p,
                    _ => return "Missing `path` parameter".to_string(),
                };
                if let Some(ref s) = sess_owned {
                    if s.session_type == "ssh" {
                        let cmd = format!(
                            "head -c 6144 {} 2>&1",
                            crate::sh_single_quote(target_path)
                        );
                        return crate::remote::run_ssh_quick_probe(s, &cmd, None)
                            .unwrap_or_else(|e| format!("SSH read_file_snippet error: {}", e));
                    }
                }
                match std::fs::File::open(target_path) {
                    Ok(mut f) => {
                        use std::io::Read;
                        let mut buf = Vec::new();
                        let _ = (&mut f).take(6144).read_to_end(&mut buf);
                        String::from_utf8_lossy(&buf).to_string()
                    }
                    Err(e) => format!("Failed to read '{}': {}", target_path, e),
                }
            }
            "probe_tcp_port" => {
                let host = args.get("host").and_then(|v| v.as_str()).unwrap_or("127.0.0.1");
                let port = args.get("port").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
                let start = std::time::Instant::now();
                match crate::remote::check_host_port_reachable(
                    host,
                    port,
                    Some(2500),
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some("en-US"),
                ) {
                    Ok(true) => format!(
                        "TCP {}:{} is OPEN (RTT: {} ms)",
                        host,
                        port,
                        start.elapsed().as_millis()
                    ),
                    Ok(false) => format!("TCP {}:{} is UNREACHABLE", host, port),
                    Err(e) => format!("TCP probe error for {}:{}: {}", host, port, e),
                }
            }
            "list_serial_ports" => match crate::remote::get_available_serial_ports_detailed() {
                Ok(ports) => serde_json::to_string(&ports).unwrap_or_default(),
                Err(e) => format!("Serial port scan failed: {}", e),
            },
            _ => format!("Unknown tool '{}'", name_owned),
        })
        .await
        .unwrap_or_else(|e| format!("Tool execution join error: {}", e))
    }

    /// Runs fast local BM25 auto-retrieval against the Knowledge Base to enrich prompt context
    pub(super) async fn build_auto_kb_context(
        query: &str,
        kb_enabled: bool,
        kb_sources: &[String],
    ) -> (String, Vec<String>) {
        if !kb_enabled || query.trim().is_empty() {
            return (String::new(), Vec::new());
        }
        let q = query.trim().to_string();
        let srcs = kb_sources.to_vec();
        let hits = tokio::task::spawn_blocking(move || crate::kb::search_knowledge(&q, &srcs, 3))
            .await
            .unwrap_or_default();

        if hits.is_empty() {
            return (String::new(), Vec::new());
        }

        let mut block = String::from("\n\n<local_knowledge_base_excerpts>\n");
        let mut labels = Vec::new();
        for h in hits {
            if h.score < 0.8 {
                continue;
            }
            let badge = if h.section == h.doc_title {
                h.doc_title.clone()
            } else {
                format!("{} § {}", h.doc_title, h.section)
            };
            if !labels.contains(&badge) {
                labels.push(badge);
            }
            block.push_str(&format!(
                "[Document: {} | Path: {} | Line {}]\n{}\n\n",
                h.doc_title, h.path, h.start_line, h.snippet
            ));
        }
        block.push_str("</local_knowledge_base_excerpts>");
        if labels.is_empty() {
            (String::new(), Vec::new())
        } else {
            (block, labels)
        }
    }

    /// Extracts shell commands from Markdown fenced code blocks in Copilot replies
    pub(super) fn extract_suggested_commands_from_markdown(reply: &str) -> Vec<String> {
        let mut cmds = Vec::new();
        let mut rest = reply;
        while let Some(open_idx) = rest.find("```") {
            let after_open = &rest[open_idx + 3..];
            let Some(nl_idx) = after_open.find('\n') else {
                break;
            };
            let lang = after_open[..nl_idx].trim().to_lowercase();
            let body_and_tail = &after_open[nl_idx + 1..];
            let Some(close_idx) = body_and_tail.find("```") else {
                break;
            };
            let code = body_and_tail[..close_idx].trim();
            rest = &body_and_tail[close_idx + 3..];

            let is_cmd_lang = matches!(
                lang.as_str(),
                "bash" | "sh" | "shell" | "zsh" | "powershell" | "pwsh" | "cmd" | "cli" | ""
            );
            if is_cmd_lang && !code.is_empty() && code.lines().count() <= 8 {
                let cleaned = code.to_string();
                if !cmds.contains(&cleaned) {
                    cmds.push(cleaned);
                }
            }
        }
        cmds.truncate(6);
        cmds
    }
}
