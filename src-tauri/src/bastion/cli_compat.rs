//! Multi-client CLI argument & URI scheme parser for external bastion launchers.
//!
//! Supported formats:
//! - SecureCRT CLI (used by DAS-Security/安恒明御堡垒机, Qizhi/齐治, NSFOCUS, XingYun):
//!   `/T /SSH2 /L <user> /PASSWORD <pass> /P <port> <host>`
//!   `/TELNET <host> [port]`
//! - Xshell CLI:
//!   `-url ssh://user:pass@host:port` / `-newtab ssh://...`
//! - PuTTY CLI:
//!   `-ssh user@host -P <port> -pw <pass> -i <key>`
//! - URI Schemes:
//!   `jms://<base64_json>` (JumpServer official web launcher)
//!   `aiterminal://connect?protocol=ssh&host=...&port=...&user=...&password=...`
//!   `ssh://user:pass@host:port`, `telnet://host:port`, `rdp://user:pass@host:port`

use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD},
    Engine,
};
use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalLaunchRequest {
    #[serde(default)]
    pub launch_id: String,
    pub source: String,   // "securecrt_cli" | "xshell_cli" | "putty_cli" | "jumpserver_uri" | "jumpserver_api" | "aiterminal_uri" | "standard_uri"
    pub protocol: String, // "ssh" | "sftp" | "telnet" | "rdp" | "vnc"
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: Option<String>,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub jump_host: Option<String>,
    pub remote_command: Option<String>,
    #[serde(default)]
    pub initial_path: Option<String>,
    pub raw_hint: String,
}

fn new_launch_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn default_port_for_protocol(protocol: &str) -> u16 {
    match protocol {
        "telnet" => 23,
        "rdp" => 3389,
        "vnc" => 5900,
        _ => 22,
    }
}

/// Strips optional `http://` / `https://` / `ssh://` scheme and trailing path/port from an endpoint host string.
fn extract_host_and_port_from_endpoint(raw: &str) -> (String, Option<u16>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (String::new(), None);
    }
    if trimmed.contains("://") {
        if let Ok(u) = Url::parse(trimmed) {
            let h = u.host_str().unwrap_or("").trim().to_string();
            return (h, u.port());
        }
    }
    // Strip path if any
    let host_port = trimmed.split('/').next().unwrap_or(trimmed).trim();
    split_host_and_optional_port(host_port)
}

fn split_host_and_optional_port(raw: &str) -> (String, Option<u16>) {
    let trimmed = raw.trim();
    // IPv6 bracketed `[::1]:2222`
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some((ip, after)) = rest.split_once(']') {
            let port = after.strip_prefix(':').and_then(|p| p.parse::<u16>().ok());
            return (ip.to_string(), port);
        }
    }
    // Only split host:port when there is a single colon (avoid splitting bare IPv6)
    if trimmed.matches(':').count() == 1 {
        if let Some((h, p)) = trimmed.rsplit_once(':') {
            if let Ok(port_num) = p.parse::<u16>() {
                if !h.is_empty() && port_num > 0 {
                    return (h.to_string(), Some(port_num));
                }
            }
        }
    }
    (trimmed.to_string(), None)
}

fn decode_flexible_base64(input: &str) -> Result<Vec<u8>, String> {
    let cleaned = input.trim().trim_matches('/');
    // Percent-decode if URL-encoded
    let unescaped = percent_decode_str(cleaned);
    let trimmed = unescaped.trim();
    for engine in [&STANDARD, &STANDARD_NO_PAD, &URL_SAFE, &URL_SAFE_NO_PAD] {
        if let Ok(bytes) = engine.decode(trimmed) {
            return Ok(bytes);
        }
    }
    Err("Failed to decode Base64 payload".to_string())
}

fn percent_decode_str(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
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

/// Parses a `jms://<base64_json>`, `jms2://<base64_json>`, or `jms://luna/link?p=<base64_json>` JumpServer launch URI.
pub fn parse_jumpserver_uri(raw: &str) -> Result<ExternalLaunchRequest, String> {
    let trimmed = raw.trim().trim_matches('"');
    let after_scheme = strip_prefix_ci(trimmed, "jms2://")
        .or_else(|| strip_prefix_ci(trimmed, "jms://"))
        .ok_or_else(|| "Not a jms:// or jms2:// URI".to_string())?;

    // Handle `jms://luna/link?p=<base64>` / `jms://connect?token=<base64>` query forms as well as raw `jms://<base64>`
    let payload_part = if let Some((_, query)) = after_scheme.split_once('?') {
        query
            .split('&')
            .find_map(|pair| {
                let (k, v) = pair.split_once('=')?;
                if matches!(
                    k.to_ascii_lowercase().as_str(),
                    "p" | "payload" | "data" | "token" | "config"
                ) && !v.trim().is_empty()
                {
                    Some(v)
                } else {
                    None
                }
            })
            .unwrap_or(after_scheme)
    } else {
        after_scheme
    };

    let decoded_bytes = decode_flexible_base64(payload_part)?;
    let json_text =
        String::from_utf8(decoded_bytes).map_err(|e| format!("Invalid UTF-8 in jms:// payload: {}", e))?;
    let val: serde_json::Value =
        serde_json::from_str(&json_text).map_err(|e| format!("Invalid JSON in jms:// payload: {}", e))?;

    // JumpServer Tinker / Client v2/v3/v4 payload may nest fields in `config`, `token`, `endpoint`, or `asset`
    let cfg = val.get("config").unwrap_or(&val);
    let token_obj = val.get("token").filter(|v| v.is_object());
    let endpoint_obj = val
        .get("endpoint")
        .or_else(|| cfg.get("endpoint"))
        .or_else(|| token_obj.and_then(|t| t.get("endpoint")))
        .filter(|v| v.is_object());
    let asset_obj = val
        .get("asset")
        .or_else(|| cfg.get("asset"))
        .filter(|v| v.is_object());

    let protocol = val
        .get("protocol")
        .or_else(|| cfg.get("protocol"))
        .or_else(|| token_obj.and_then(|t| t.get("protocol")))
        .or_else(|| asset_obj.and_then(|a| a.get("protocol")))
        .and_then(|v| v.as_str())
        .unwrap_or("ssh")
        .to_lowercase();
    let connect_method = val
        .get("connect_method")
        .or_else(|| cfg.get("connect_method"))
        .or_else(|| val.get("type"))
        .or_else(|| cfg.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let raw_cmd_hint = val
        .get("command")
        .or_else(|| cfg.get("command"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim_start()
        .to_lowercase();
    let is_sftp_method = protocol == "sftp"
        || connect_method.contains("sftp")
        || connect_method.contains("filezilla")
        || connect_method.contains("winscp")
        || connect_method.contains("xftp")
        || raw_cmd_hint.starts_with("sftp ");
    let norm_proto = if is_sftp_method {
        "sftp".to_string()
    } else {
        match protocol.as_str() {
            "telnet" => "telnet",
            "rdp" => "rdp",
            "vnc" => "vnc",
            _ => "ssh",
        }
        .to_string()
    };

    // Extract raw host candidate from multiple JumpServer schema shapes
    let raw_host_candidate = cfg
        .get("host")
        .or_else(|| cfg.get("ip"))
        .or_else(|| endpoint_obj.and_then(|e| e.get("host")))
        .or_else(|| cfg.get("endpoint").filter(|v| v.is_string()))
        .or_else(|| val.get("endpoint").filter(|v| v.is_string()))
        .or_else(|| val.get("host"))
        .or_else(|| val.get("ip"))
        .or_else(|| asset_obj.and_then(|a| a.get("address").or_else(|| a.get("ip"))))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (mut host, mut parsed_endpoint_port) = raw_host_candidate
        .map(extract_host_and_port_from_endpoint)
        .unwrap_or_else(|| (String::new(), None));

    // Also support `command: "ssh JMS-xxx@host -p 2222"` fallback when host/user is embedded there
    let mut cmd_user: Option<String> = None;
    let mut cmd_port: Option<u16> = None;
    if let Some(cmd_str) = val
        .get("command")
        .or_else(|| cfg.get("command"))
        .and_then(|v| v.as_str())
    {
        let tokens = split_shell_tokens(cmd_str);
        if tokens.len() >= 2 {
            let mut idx = 1;
            while idx < tokens.len() {
                if (tokens[idx] == "-p" || tokens[idx] == "-P") && idx + 1 < tokens.len() {
                    cmd_port = tokens[idx + 1].parse::<u16>().ok();
                    idx += 2;
                    continue;
                }
                if !tokens[idx].starts_with('-') {
                    if let Some((u, h)) = tokens[idx].rsplit_once('@') {
                        if !u.is_empty() {
                            cmd_user = Some(u.to_string());
                        }
                        if host.is_empty() && !h.is_empty() {
                            let (hh, hp) = split_host_and_optional_port(h);
                            host = hh;
                            if hp.is_some() {
                                parsed_endpoint_port = hp;
                            }
                        }
                    } else if host.is_empty() {
                        let (hh, hp) = split_host_and_optional_port(&tokens[idx]);
                        host = hh;
                        if hp.is_some() {
                            parsed_endpoint_port = hp;
                        }
                    }
                }
                idx += 1;
            }
        }
    }

    if host.trim().is_empty() {
        return Err("JumpServer jms:// payload missing host".to_string());
    }

    let default_port = match norm_proto.as_str() {
        "telnet" => 23,
        "rdp" => 3389,
        "vnc" => 5900,
        _ => 2222,
    };
    let endpoint_proto_port = endpoint_obj.and_then(|e| {
        let key = match norm_proto.as_str() {
            "rdp" => "rdp_port",
            "vnc" => "vnc_port",
            "telnet" => "telnet_port",
            "sftp" => "sftp_port",
            _ => "ssh_port",
        };
        e.get(key)
            .or_else(|| e.get("ssh_port"))
            .or_else(|| e.get("port"))
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .filter(|&p| p > 0 && p <= 65535)
            .map(|p| p as u16)
    });
    let port = cfg
        .get("port")
        .or_else(|| val.get("port"))
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
        .filter(|&p| p > 0 && p <= 65535)
        .map(|p| p as u16)
        .or(endpoint_proto_port)
        .or(cmd_port)
        .or(parsed_endpoint_port)
        .unwrap_or(default_port);

    let token_id = val
        .get("id")
        .or_else(|| token_obj.and_then(|t| t.get("id")))
        .or_else(|| cfg.get("token_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let user = cfg
        .get("username")
        .or_else(|| val.get("username"))
        .or_else(|| val.get("user"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(cmd_user)
        .or_else(|| token_id.map(|id| format!("JMS-{}", id)));

    let password = cfg
        .get("password")
        .or_else(|| cfg.get("value"))
        .or_else(|| cfg.get("secret"))
        .or_else(|| token_obj.and_then(|t| t.get("value").or_else(|| t.get("secret"))))
        .or_else(|| val.get("value"))
        .or_else(|| val.get("secret"))
        .or_else(|| val.get("token").filter(|v| v.is_string()))
        .or_else(|| val.get("password"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .filter(|s| !s.is_empty());

    // JumpServer client-url `name` is often percent-encoded (e.g. `uuid%4010_0_2_200%5B2026-12-10_18%3A22%3A23%5D`)
    let raw_name = val
        .get("name")
        .or_else(|| asset_obj.and_then(|a| a.get("name")))
        .or_else(|| val.get("asset").filter(|v| v.is_string()))
        .or_else(|| cfg.get("name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(percent_decode_str);

    let pretty_name = raw_name
        .as_deref()
        .map(clean_jumpserver_display_name)
        .filter(|s| !s.is_empty());

    let name = if norm_proto == "sftp" {
        pretty_name
            .map(|s| format!("JumpServer SFTP · {}", s))
            .unwrap_or_else(|| format!("JumpServer SFTP · {}", host))
    } else {
        pretty_name
            .map(|s| format!("JumpServer · {}", s))
            .unwrap_or_else(|| format!("JumpServer · {}", host))
    };

    Ok(ExternalLaunchRequest {
        launch_id: new_launch_id(),
        source: "jumpserver_uri".to_string(),
        protocol: norm_proto,
        name,
        host,
        port,
        user,
        password,
        key_path: None,
        jump_host: None,
        remote_command: None,
        initial_path: None,
        raw_hint: "jms://...".to_string(),
    })
}

/// Fallback parser for standard URIs whose userinfo contains unencoded `@` or `#` characters
/// (common with bastion usernames like `ops@root` or OTP passwords containing `#` / `@`).
fn parse_standard_uri_lenient(trimmed: &str) -> Result<ExternalLaunchRequest, String> {
    let (scheme_raw, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| "Invalid launch URI".to_string())?;
    let scheme = scheme_raw.to_ascii_lowercase();
    if !matches!(scheme.as_str(), "ssh" | "ssh2" | "sftp" | "telnet" | "rdp" | "vnc") {
        return Err(format!("Unsupported URI scheme: {}", scheme));
    }
    let protocol = if scheme == "ssh2" {
        "ssh".to_string()
    } else {
        scheme.clone()
    };

    // Strip any trailing path (note: do NOT split on '#' before rsplit_once('@') because passwords may contain '#')
    let (userinfo_opt, authority_and_path) = match rest.rsplit_once('@') {
        Some((uinfo, after_at)) => (Some(uinfo), after_at),
        None => (None, rest),
    };
    let (authority_raw, path_after_slash) = match authority_and_path.split_once('/') {
        Some((auth, p)) => (auth, Some(p)),
        None => (authority_and_path, None),
    };
    let authority = authority_raw
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim();
    let initial_path = if protocol == "sftp" {
        path_after_slash
            .map(|p| p.split(['?', '#']).next().unwrap_or("").trim())
            .filter(|p| !p.is_empty())
            .map(|p| format!("/{}", percent_decode_str(p).trim_start_matches('/')))
    } else {
        None
    };
    let (host, parsed_port) = split_host_and_optional_port(authority);
    if host.is_empty() {
        return Err("URI missing host".to_string());
    }
    let port = parsed_port.unwrap_or_else(|| default_port_for_protocol(&protocol));
    let (user, password) = match userinfo_opt {
        Some(uinfo) if !uinfo.is_empty() => match uinfo.split_once(':') {
            Some((u, p)) => (
                (!u.is_empty()).then(|| percent_decode_str(u)),
                (!p.is_empty()).then(|| percent_decode_str(p)),
            ),
            None => (Some(percent_decode_str(uinfo)), None),
        },
        _ => (None, None),
    };
    let name = format!("{} · {}", protocol.to_uppercase(), host);
    let raw_hint = format!("{}://{}", scheme, host);
    Ok(ExternalLaunchRequest {
        launch_id: new_launch_id(),
        source: "standard_uri".to_string(),
        protocol,
        name,
        host,
        port,
        user,
        password,
        key_path: None,
        jump_host: None,
        remote_command: None,
        initial_path,
        raw_hint,
    })
}

/// Parses `aiterminal://connect?...` or standard `ssh://`, `sftp://`, `telnet://`, `rdp://`, `vnc://` URIs.
pub fn parse_uri_launch(raw: &str) -> Result<ExternalLaunchRequest, String> {
    let trimmed = raw.trim().trim_matches('"');
    let lower = trimmed.to_lowercase();
    if lower.starts_with("jms://") || lower.starts_with("jms2://") {
        return parse_jumpserver_uri(trimmed);
    }

    let parsed = match Url::parse(trimmed) {
        Ok(u) => u,
        Err(e) => {
            if let Ok(req) = parse_standard_uri_lenient(trimmed) {
                return Ok(req);
            }
            return Err(format!("Invalid launch URI: {}", e));
        }
    };
    let scheme = parsed.scheme().to_lowercase();

    if scheme == "aiterminal" {
        let mut params = std::collections::HashMap::<String, String>::new();
        for (k, v) in parsed.query_pairs() {
            params.insert(k.to_lowercase(), v.to_string());
        }
        let protocol = params
            .get("protocol")
            .or_else(|| params.get("type"))
            .map(|s| s.to_lowercase())
            .unwrap_or_else(|| "ssh".to_string());
        let host = params
            .get("host")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "aiterminal:// URI missing `host` parameter".to_string())?;
        let default_port = default_port_for_protocol(&protocol);
        let port = params
            .get("port")
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(default_port);
        let user = params.get("user").or_else(|| params.get("username")).cloned().filter(|s| !s.is_empty());
        let password = params.get("password").or_else(|| params.get("pass")).cloned().filter(|s| !s.is_empty());
        let key_path = params.get("key").or_else(|| params.get("key_path")).cloned().filter(|s| !s.is_empty());
        let jump_host = params.get("jump_host").or_else(|| params.get("jump")).cloned().filter(|s| !s.is_empty());
        let remote_command = params.get("command").or_else(|| params.get("remote_command")).cloned().filter(|s| !s.is_empty());
        let initial_path = params.get("path").or_else(|| params.get("dir")).cloned().filter(|s| !s.trim().is_empty());
        let name = params
            .get("name")
            .cloned()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("Bastion · {}", host));

        return Ok(ExternalLaunchRequest {
            launch_id: new_launch_id(),
            source: "aiterminal_uri".to_string(),
            protocol,
            name,
            host,
            port,
            user,
            password,
            key_path,
            jump_host,
            remote_command,
            initial_path,
            raw_hint: "aiterminal://connect".to_string(),
        });
    }

    if matches!(scheme.as_str(), "ssh" | "ssh2" | "sftp" | "telnet" | "rdp" | "vnc") {
        // If unencoded `@` or `#` exists in authority/password, Url::parse may have mis-split it; check lenient parser if host is missing or `#` was inside userinfo
        if let Some((_, after_scheme)) = trimmed.split_once("://") {
            let at_count = after_scheme.matches('@').count();
            if at_count > 1 || (parsed.fragment().is_some() && after_scheme.rfind('@').is_some_and(|at_pos| after_scheme.find('#').is_some_and(|h_pos| h_pos < at_pos))) {
                return parse_standard_uri_lenient(trimmed);
            }
        }
        let protocol = if scheme == "ssh2" { "ssh".to_string() } else { scheme };
        let host = parsed
            .host_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "URI missing host".to_string())?
            .to_string();
        let default_port = default_port_for_protocol(&protocol);
        let port = parsed.port().unwrap_or(default_port);
        let user = if !parsed.username().is_empty() {
            Some(percent_decode_str(parsed.username()))
        } else {
            None
        };
        let password = parsed.password().map(percent_decode_str).filter(|s| !s.is_empty());
        let initial_path = if protocol == "sftp" {
            let p = percent_decode_str(parsed.path());
            let trimmed_p = p.trim();
            if !trimmed_p.is_empty() && trimmed_p != "/" {
                Some(trimmed_p.to_string())
            } else {
                None
            }
        } else {
            None
        };
        let name = format!("{} · {}", protocol.to_uppercase(), host);
        let raw_hint = format!("{}://{}", parsed.scheme(), host);
        return Ok(ExternalLaunchRequest {
            launch_id: new_launch_id(),
            source: "standard_uri".to_string(),
            protocol,
            name,
            host,
            port,
            user,
            password,
            key_path: None,
            jump_host: None,
            remote_command: None,
            initial_path,
            raw_hint,
        });
    }

    Err(format!("Unsupported URI scheme: {}", scheme))
}

fn split_shell_tokens(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in input.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Parses raw process argv (excluding argv[0] binary path) into an `ExternalLaunchRequest`, if any.
pub fn parse_cli_args(args: &[String]) -> Option<ExternalLaunchRequest> {
    if args.is_empty() {
        return None;
    }

    // Some Windows bastion launchers pass the entire CLI argument list inside a single quoted argv[1]
    if args.len() == 1 {
        let only = args[0].trim();
        let low = only.to_lowercase();
        let looks_like_uri = low.starts_with("jms://")
            || low.starts_with("jms2://")
            || low.starts_with("aiterminal://")
            || low.starts_with("ssh://")
            || low.starts_with("ssh2://")
            || low.starts_with("sftp://")
            || low.starts_with("telnet://")
            || low.starts_with("rdp://")
            || low.starts_with("vnc://");
        if !looks_like_uri && only.contains(char::is_whitespace) {
            let split = split_shell_tokens(only);
            if split.len() > 1 {
                return parse_cli_args(&split);
            }
        }
    }

    // 1. Direct URI argument or Xshell `-url <uri>` / `-newtab <uri>` / `--connect <uri>`
    for i in 0..args.len() {
        let a = args[i].trim().trim_matches('"');
        let lower = a.to_lowercase();
        if lower.starts_with("jms://")
            || lower.starts_with("jms2://")
            || lower.starts_with("aiterminal://")
            || lower.starts_with("ssh://")
            || lower.starts_with("ssh2://")
            || lower.starts_with("sftp://")
            || lower.starts_with("telnet://")
            || lower.starts_with("rdp://")
            || lower.starts_with("vnc://")
        {
            if let Ok(mut req) = parse_uri_launch(a) {
                if i > 0 {
                    let prev = args[i - 1].to_lowercase();
                    if prev == "-url" || prev == "-newtab" || prev == "--url" {
                        req.source = "xshell_cli".to_string();
                    }
                }
                return Some(req);
            }
        }
    }

    // 2. SecureCRT-compatible CLI flags (DAS-Security / 安恒明御堡垒机, Qizhi, NSFOCUS, etc.)
    let has_securecrt_flag = args.iter().any(|a| {
        let u = a.trim().to_uppercase();
        u == "/SSH2"
            || u == "/SSH1"
            || u == "/SSH"
            || u == "/SFTP"
            || u == "/TELNET"
            || u == "/RDP"
            || u == "/VNC"
            || u == "/L"
            || u.starts_with("/L=")
            || u.starts_with("/L:")
            || u == "/PASSWORD"
            || u.starts_with("/PASSWORD=")
            || u.starts_with("/PASSWORD:")
            || u == "/PW"
            || u.starts_with("/PW=")
            || u.starts_with("/PW:")
            || u == "/P"
            || u.starts_with("/P=")
            || u.starts_with("/P:")
            || u == "/T"
    });

    if has_securecrt_flag {
        return parse_securecrt_args(args);
    }

    // 3. PuTTY / OpenSSH-compatible CLI flags (`-ssh user@host -P 2222 -pw secret`)
    let has_putty_flag = args.iter().any(|a| {
        let l = a.trim().to_lowercase();
        l == "-ssh"
            || l == "-sftp"
            || l == "-telnet"
            || l == "-pw"
            || l == "-l"
            || a.trim() == "-P"
            || a.trim() == "-p"
    });

    if has_putty_flag {
        return parse_putty_args(args);
    }

    None
}

fn looks_like_securecrt_flag(token: &str) -> bool {
    let t = token.trim();
    if !t.starts_with('/') || t.len() < 2 {
        return false;
    }
    // Unix paths like `/home/user/key.pem` have another slash; SecureCRT flags do not
    let rest = &t[1..];
    !rest.contains('/')
        && rest
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic())
}

fn parse_securecrt_args(args: &[String]) -> Option<ExternalLaunchRequest> {
    let mut protocol = "ssh".to_string();
    let mut user: Option<String> = None;
    let mut password: Option<String> = None;
    let mut port: Option<u16> = None;
    let mut key_path: Option<String> = None;
    let mut name: Option<String> = None;
    let mut host: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].trim();
        let upper = arg.to_uppercase();

        if upper == "/SSH2" || upper == "/SSH1" || upper == "/SSH" {
            protocol = "ssh".to_string();
        } else if upper == "/SFTP" {
            protocol = "sftp".to_string();
        } else if upper == "/TELNET" {
            protocol = "telnet".to_string();
        } else if upper == "/RDP" {
            protocol = "rdp".to_string();
        } else if upper == "/VNC" {
            protocol = "vnc".to_string();
        } else if matches!(
            upper.as_str(),
            "/T" | "/NOMENU" | "/ACCEPTHOSTKEYS" | "/POS" | "/ICON" | "/NOSAVE"
        ) {
            // Standard SecureCRT boolean flags — acknowledged
        } else if upper == "/L" && i + 1 < args.len() {
            if !looks_like_securecrt_flag(&args[i + 1]) {
                i += 1;
                let v = args[i].trim();
                if !v.is_empty() {
                    user = Some(v.to_string());
                }
            }
        } else if let Some(val) = strip_prefix_ci(arg, "/L=").or_else(|| strip_prefix_ci(arg, "/L:")) {
            if !val.trim().is_empty() {
                user = Some(val.trim().to_string());
            }
        } else if (upper == "/PASSWORD" || upper == "/PW") && i + 1 < args.len() {
            // Guard against empty `%p` template substitution where next token is another flag like `/P`
            let next_upper = args[i + 1].trim().to_uppercase();
            let next_is_known_flag = matches!(
                next_upper.as_str(),
                "/P" | "/L" | "/T" | "/I" | "/N" | "/SSH2" | "/SSH" | "/TELNET" | "/AUTH" | "/C"
            ) || next_upper.starts_with("/P=")
                || next_upper.starts_with("/P:")
                || next_upper.starts_with("/L=")
                || next_upper.starts_with("/L:");
            if !next_is_known_flag {
                i += 1;
                if !args[i].is_empty() {
                    password = Some(args[i].clone());
                }
            }
        } else if let Some(val) = strip_prefix_ci(arg, "/PASSWORD=")
            .or_else(|| strip_prefix_ci(arg, "/PASSWORD:"))
            .or_else(|| strip_prefix_ci(arg, "/PW="))
            .or_else(|| strip_prefix_ci(arg, "/PW:"))
        {
            if !val.is_empty() {
                password = Some(val.to_string());
            }
        } else if upper == "/P" && i + 1 < args.len() {
            if let Ok(p) = args[i + 1].trim().parse::<u16>() {
                i += 1;
                port = Some(p);
            }
        } else if let Some(val) = strip_prefix_ci(arg, "/P=").or_else(|| strip_prefix_ci(arg, "/P:")) {
            port = val.trim().parse::<u16>().ok();
        } else if upper == "/I" && i + 1 < args.len() {
            if !looks_like_securecrt_flag(&args[i + 1]) {
                i += 1;
                key_path = Some(args[i].clone());
            }
        } else if let Some(val) = strip_prefix_ci(arg, "/I=").or_else(|| strip_prefix_ci(arg, "/I:")) {
            if !val.trim().is_empty() {
                key_path = Some(val.trim().to_string());
            }
        } else if (upper == "/N" || upper == "/TITLEBAR") && i + 1 < args.len() {
            if !looks_like_securecrt_flag(&args[i + 1]) {
                i += 1;
                name = Some(args[i].clone());
            }
        } else if let Some(val) = strip_prefix_ci(arg, "/N=")
            .or_else(|| strip_prefix_ci(arg, "/N:"))
            .or_else(|| strip_prefix_ci(arg, "/TITLEBAR="))
            .or_else(|| strip_prefix_ci(arg, "/TITLEBAR:"))
        {
            if !val.trim().is_empty() {
                name = Some(val.trim().to_string());
            }
        } else if matches!(
            upper.as_str(),
            "/AUTH"
                | "/C"
                | "/CIPHER"
                | "/M"
                | "/MAC"
                | "/FIREWALL"
                | "/S"
                | "/F"
                | "/SCRIPT"
                | "/LOG"
                | "/ARG"
                | "/COLOR_SCHEME"
                | "/KEYMAP"
                | "/BADGE"
        ) {
            // Skip known SecureCRT value-taking flag so its argument never hijacks `host`
            if i + 1 < args.len() && !looks_like_securecrt_flag(&args[i + 1]) {
                i += 1;
            }
        } else if !arg.starts_with('/') && !arg.starts_with('-') && !arg.is_empty() {
            if host.is_none() {
                if let Some((u_part, h_part)) = arg.rsplit_once('@') {
                    if user.is_none() && !u_part.is_empty() {
                        user = Some(u_part.to_string());
                    }
                    let (hh, hp) = split_host_and_optional_port(h_part);
                    host = Some(hh);
                    if port.is_none() && hp.is_some() {
                        port = hp;
                    }
                } else {
                    let (hh, hp) = split_host_and_optional_port(arg);
                    host = Some(hh);
                    if port.is_none() && hp.is_some() {
                        port = hp;
                    }
                }
            } else if port.is_none() {
                if let Ok(p) = arg.parse::<u16>() {
                    port = Some(p);
                }
            }
        }
        i += 1;
    }

    let resolved_host = host?.trim().to_string();
    if resolved_host.is_empty() {
        return None;
    }
    let resolved_port = port.unwrap_or_else(|| default_port_for_protocol(&protocol));
    let resolved_name = name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("Bastion · {}", resolved_host));

    Some(ExternalLaunchRequest {
        launch_id: new_launch_id(),
        source: "securecrt_cli".to_string(),
        protocol,
        name: resolved_name,
        host: resolved_host,
        port: resolved_port,
        user,
        password,
        key_path,
        jump_host: None,
        remote_command: None,
        initial_path: None,
        raw_hint: "SecureCRT CLI".to_string(),
    })
}

fn parse_putty_args(args: &[String]) -> Option<ExternalLaunchRequest> {
    let mut protocol = "ssh".to_string();
    let mut user: Option<String> = None;
    let mut password: Option<String> = None;
    let mut port: Option<u16> = None;
    let mut key_path: Option<String> = None;
    let mut host: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].trim();
        let lower = arg.to_lowercase();
        if lower == "-ssh" {
            protocol = "ssh".to_string();
        } else if lower == "-sftp" {
            protocol = "sftp".to_string();
        } else if lower == "-telnet" {
            protocol = "telnet".to_string();
        } else if lower == "-l" && i + 1 < args.len() {
            i += 1;
            if !args[i].trim().is_empty() {
                user = Some(args[i].clone());
            }
        } else if (arg == "-P" || arg == "-p" || lower == "-port") && i + 1 < args.len() {
            if let Ok(p) = args[i + 1].trim().parse::<u16>() {
                i += 1;
                port = Some(p);
            }
        } else if lower == "-pw" && i + 1 < args.len() {
            let next_low = args[i + 1].trim().to_lowercase();
            let next_is_flag = matches!(
                next_low.as_str(),
                "-p" | "-l" | "-i" | "-ssh" | "-telnet" | "-load" | "-m"
            );
            if !next_is_flag {
                i += 1;
                if !args[i].is_empty() {
                    password = Some(args[i].clone());
                }
            }
        } else if lower == "-i" && i + 1 < args.len() {
            i += 1;
            key_path = Some(args[i].clone());
        } else if matches!(
            lower.as_str(),
            "-load" | "-loghost" | "-m" | "-sessionlog" | "-sshlog" | "-sshrawlog" | "-proxycmd" | "-o"
        ) {
            if i + 1 < args.len() && !args[i + 1].starts_with('-') {
                i += 1;
            }
        } else if !arg.starts_with('-') && !arg.is_empty() && host.is_none() {
            if let Some((u_part, h_part)) = arg.rsplit_once('@') {
                if user.is_none() && !u_part.is_empty() {
                    user = Some(u_part.to_string());
                }
                let (hh, hp) = split_host_and_optional_port(h_part);
                host = Some(hh);
                if port.is_none() && hp.is_some() {
                    port = hp;
                }
            } else {
                let (hh, hp) = split_host_and_optional_port(arg);
                host = Some(hh);
                if port.is_none() && hp.is_some() {
                    port = hp;
                }
            }
        }
        i += 1;
    }

    let resolved_host = host?.trim().to_string();
    if resolved_host.is_empty() {
        return None;
    }
    let resolved_port = port.unwrap_or_else(|| default_port_for_protocol(&protocol));

    Some(ExternalLaunchRequest {
        launch_id: new_launch_id(),
        source: "putty_cli".to_string(),
        protocol,
        name: format!("Bastion · {}", resolved_host),
        host: resolved_host,
        port: resolved_port,
        user,
        password,
        key_path,
        jump_host: None,
        remote_command: None,
        initial_path: None,
        raw_hint: "PuTTY CLI".to_string(),
    })
}

fn clean_jumpserver_display_name(decoded: &str) -> String {
    let trimmed = decoded.trim();
    // Strip JumpServer Luna timestamp suffix `[2026-12-10_18:22:23]`
    let without_ts = match trimmed.rfind('[') {
        Some(idx) if trimmed.ends_with(']') && idx > 0 => trimmed[..idx].trim(),
        _ => trimmed,
    };
    // If prefix before `@` is a raw 36-char account UUID (JumpServer v4 alias), show the asset portion cleanly
    if let Some((prefix, rest)) = without_ts.split_once('@') {
        let is_uuid = prefix.len() == 36
            && prefix.chars().filter(|&c| c == '-').count() == 4
            && prefix.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
        if is_uuid && !rest.trim().is_empty() {
            return rest.trim().to_string();
        }
    }
    without_ts.to_string()
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() >= prefix.len() && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_securecrt_das_security_cli() {
        let args: Vec<String> = vec![
            "/T", "/SSH2", "/L", "das_token_99", "/PASSWORD", "otp#Pass123", "/P", "2222",
            "10.20.30.40",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let req = parse_cli_args(&args).expect("should parse SecureCRT args");
        assert_eq!(req.source, "securecrt_cli");
        assert_eq!(req.protocol, "ssh");
        assert_eq!(req.host, "10.20.30.40");
        assert_eq!(req.port, 2222);
        assert_eq!(req.user.as_deref(), Some("das_token_99"));
        assert_eq!(req.password.as_deref(), Some("otp#Pass123"));
    }

    #[test]
    fn test_securecrt_telnet_cli() {
        let args: Vec<String> = vec!["/TELNET", "192.168.1.1", "2323"]
            .into_iter()
            .map(String::from)
            .collect();
        let req = parse_cli_args(&args).unwrap();
        assert_eq!(req.protocol, "telnet");
        assert_eq!(req.host, "192.168.1.1");
        assert_eq!(req.port, 2323);
    }

    #[test]
    fn test_xshell_and_putty_cli() {
        let xshell: Vec<String> = vec!["-url".into(), "ssh://ops:p%40ss@10.0.0.8:2200".into()];
        let rx = parse_cli_args(&xshell).unwrap();
        assert_eq!(rx.source, "xshell_cli");
        assert_eq!(rx.user.as_deref(), Some("ops"));
        assert_eq!(rx.password.as_deref(), Some("p@ss"));
        assert_eq!(rx.port, 2200);

        let putty: Vec<String> = vec![
            "-ssh".into(),
            "admin@10.0.0.9".into(),
            "-P".into(),
            "2222".into(),
            "-pw".into(),
            "secret".into(),
        ];
        let rp = parse_cli_args(&putty).unwrap();
        assert_eq!(rp.source, "putty_cli");
        assert_eq!(rp.host, "10.0.0.9");
        assert_eq!(rp.user.as_deref(), Some("admin"));
        assert_eq!(rp.password.as_deref(), Some("secret"));
    }

    #[test]
    fn test_jumpserver_jms_uri() {
        let payload = serde_json::json!({
            "id": "tok-888",
            "protocol": "ssh",
            "name": "prod-web-01",
            "value": "one-time-secret",
            "config": {
                "host": "jms.corp.local",
                "port": 2222,
                "username": "JMS-tok-888"
            }
        });
        let b64 = STANDARD.encode(payload.to_string().as_bytes());
        let uri = format!("jms://{}", b64);
        let req = parse_uri_launch(&uri).unwrap();
        assert_eq!(req.source, "jumpserver_uri");
        assert_eq!(req.host, "jms.corp.local");
        assert_eq!(req.port, 2222);
        assert_eq!(req.user.as_deref(), Some("JMS-tok-888"));
        assert_eq!(req.password.as_deref(), Some("one-time-secret"));
        assert!(req.name.contains("prod-web-01"));
    }

    #[test]
    fn test_jumpserver_jms2_v4_endpoint_and_luna_query() {
        let payload = serde_json::json!({
            "protocol": "rdp",
            "asset": { "name": "win-dc-01", "address": "10.9.0.10" },
            "token": {
                "id": "tok-rdp-42",
                "value": "rdp-secret",
                "endpoint": {
                    "host": "https://jms.corp.local",
                    "ssh_port": 2222,
                    "rdp_port": 3389
                }
            }
        });
        let b64 = URL_SAFE_NO_PAD.encode(payload.to_string().as_bytes());
        let uri = format!("jms2://luna/link?p={}", b64);
        let req = parse_uri_launch(&uri).unwrap();
        assert_eq!(req.protocol, "rdp");
        assert_eq!(req.host, "jms.corp.local");
        assert_eq!(req.port, 3389);
        assert_eq!(req.user.as_deref(), Some("JMS-tok-rdp-42"));
        assert_eq!(req.password.as_deref(), Some("rdp-secret"));
    }

    #[test]
    fn test_securecrt_empty_password_unknown_flags_and_multi_at_user() {
        // Simulates empty %p expansion in `/T /SSH2 /L %u /PASSWORD %p /P %P %h` plus `/TITLEBAR` & `/CIPHER`
        let args: Vec<String> = vec![
            "/T",
            "/SSH2",
            "/TITLEBAR",
            "Prod Bastion",
            "/CIPHER",
            "AES-256-CTR",
            "/L:ops@root",
            "/PASSWORD",
            "/P",
            "2222",
            "10.20.30.50",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let req = parse_cli_args(&args).expect("should parse SecureCRT args with empty password");
        assert_eq!(req.host, "10.20.30.50");
        assert_eq!(req.port, 2222);
        assert_eq!(req.user.as_deref(), Some("ops@root"));
        assert_eq!(req.password, None);
        assert_eq!(req.name, "Prod Bastion");

        // Single quoted combined arg string + multi-@ host arg
        let combined = vec!["/SSH2 /P:2200 admin@root@10.1.2.3".to_string()];
        let rc = parse_cli_args(&combined).unwrap();
        assert_eq!(rc.user.as_deref(), Some("admin@root"));
        assert_eq!(rc.host, "10.1.2.3");
        assert_eq!(rc.port, 2200);
    }

    #[test]
    fn test_standard_uri_with_unencoded_at_and_hash_in_password() {
        let req = parse_uri_launch("ssh://ops@root:p@ss#99@10.5.6.7:2222").unwrap();
        assert_eq!(req.user.as_deref(), Some("ops@root"));
        assert_eq!(req.password.as_deref(), Some("p@ss#99"));
        assert_eq!(req.host, "10.5.6.7");
        assert_eq!(req.port, 2222);
    }

    #[test]
    fn test_clean_jumpserver_percent_encoded_name() {
        let payload = serde_json::json!({
            "id": "528162b7-908d-40a7-b9b2-24769487a221",
            "protocol": "ssh",
            "name": "0512d949-3dad-48ea-a1ee-49895e9ba2d8%4010_0_2_200%5B2026-12-10_18%3A22%3A23%5D",
            "value": "secret-val",
            "config": { "host": "10.0.1.43", "port": 2222 }
        });
        let b64 = STANDARD.encode(payload.to_string().as_bytes());
        let req = parse_uri_launch(&format!("jms://{}", b64)).unwrap();
        assert_eq!(req.name, "JumpServer · 10_0_2_200");
    }

    #[test]
    fn test_sftp_protocol_takeover_and_jumpserver_sftp_launch() {
        assert!(crate::bastion::protocol_reg::is_valid_scheme("sftp"));

        // 1. Direct sftp:// URI with port and starting path
        let sftp_req = parse_uri_launch("sftp://JMS-tok1:sec#99@10.0.1.43:2222/var/log").unwrap();
        assert_eq!(sftp_req.protocol, "sftp");
        assert_eq!(sftp_req.host, "10.0.1.43");
        assert_eq!(sftp_req.port, 2222);
        assert_eq!(sftp_req.user.as_deref(), Some("JMS-tok1"));
        assert_eq!(sftp_req.password.as_deref(), Some("sec#99"));
        assert_eq!(sftp_req.initial_path.as_deref(), Some("/var/log"));

        // 2. JumpServer jms:// payload requesting SFTP
        let payload = serde_json::json!({
            "id": "tok-sftp-99",
            "protocol": "sftp",
            "connect_method": "sftp_client",
            "name": "app-node-01",
            "value": "sftp-secret",
            "endpoint": { "host": "10.0.1.43", "ssh_port": 2222 }
        });
        let b64 = STANDARD.encode(payload.to_string().as_bytes());
        let jms_sftp = parse_uri_launch(&format!("jms://{}", b64)).unwrap();
        assert_eq!(jms_sftp.protocol, "sftp");
        assert_eq!(jms_sftp.host, "10.0.1.43");
        assert_eq!(jms_sftp.port, 2222);
        assert_eq!(jms_sftp.user.as_deref(), Some("JMS-tok-sftp-99"));
        assert_eq!(jms_sftp.password.as_deref(), Some("sftp-secret"));
        assert_eq!(jms_sftp.name, "JumpServer SFTP · app-node-01");

        // 3. CLI argv takeover (`-url sftp://...` and `/SFTP`)
        let xftp = parse_cli_args(&["-url".into(), "sftp://ops:pw@10.0.0.5:2222/data".into()]).unwrap();
        assert_eq!(xftp.protocol, "sftp");
        assert_eq!(xftp.initial_path.as_deref(), Some("/data"));

        let sfx = parse_cli_args(&["/SFTP".into(), "/L".into(), "ops".into(), "/P".into(), "22".into(), "10.0.0.5".into()]).unwrap();
        assert_eq!(sfx.protocol, "sftp");
        assert_eq!(sfx.user.as_deref(), Some("ops"));
        assert_eq!(sfx.host, "10.0.0.5");

        // 4. aiterminal://connect?protocol=sftp&...&path=/tmp
        let custom = parse_uri_launch("aiterminal://connect?protocol=sftp&host=10.0.1.43&port=2222&user=JMS-1&password=pw&path=/tmp").unwrap();
        assert_eq!(custom.protocol, "sftp");
        assert_eq!(custom.initial_path.as_deref(), Some("/tmp"));
    }
}
