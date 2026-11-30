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
    pub source: String,   // "securecrt_cli" | "xshell_cli" | "putty_cli" | "jumpserver_uri" | "aiterminal_uri" | "standard_uri"
    pub protocol: String, // "ssh" | "telnet" | "rdp" | "vnc"
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: Option<String>,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub jump_host: Option<String>,
    pub remote_command: Option<String>,
    pub raw_hint: String,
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

/// Parses a `jms://<base64_json>` JumpServer client launch URI.
pub fn parse_jumpserver_uri(raw: &str) -> Result<ExternalLaunchRequest, String> {
    let payload_part = raw
        .trim()
        .strip_prefix("jms://")
        .or_else(|| raw.trim().strip_prefix("JMS://"))
        .ok_or_else(|| "Not a jms:// URI".to_string())?;

    let decoded_bytes = decode_flexible_base64(payload_part)?;
    let json_text =
        String::from_utf8(decoded_bytes).map_err(|e| format!("Invalid UTF-8 in jms:// payload: {}", e))?;
    let val: serde_json::Value =
        serde_json::from_str(&json_text).map_err(|e| format!("Invalid JSON in jms:// payload: {}", e))?;

    // JumpServer Tinker payload may have top-level fields or nested `config` / `token` fields
    let cfg = val.get("config").unwrap_or(&val);

    let protocol = val
        .get("protocol")
        .or_else(|| cfg.get("protocol"))
        .and_then(|v| v.as_str())
        .unwrap_or("ssh")
        .to_lowercase();
    let norm_proto = match protocol.as_str() {
        "telnet" => "telnet",
        "rdp" => "rdp",
        "vnc" => "vnc",
        _ => "ssh",
    }
    .to_string();

    let host = cfg
        .get("host")
        .or_else(|| cfg.get("ip"))
        .or_else(|| cfg.get("endpoint"))
        .or_else(|| val.get("host"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "JumpServer jms:// payload missing host".to_string())?
        .to_string();

    let default_port = match norm_proto.as_str() {
        "telnet" => 23,
        "rdp" => 3389,
        "vnc" => 5900,
        _ => 2222,
    };
    let port = cfg
        .get("port")
        .or_else(|| val.get("port"))
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
        .unwrap_or(default_port) as u16;

    let token_id = val
        .get("id")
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
        .or_else(|| token_id.map(|id| format!("JMS-{}", id)));

    let password = cfg
        .get("password")
        .or_else(|| cfg.get("value"))
        .or_else(|| val.get("value"))
        .or_else(|| val.get("token"))
        .or_else(|| val.get("password"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .filter(|s| !s.is_empty());

    let name = val
        .get("name")
        .or_else(|| val.get("asset"))
        .or_else(|| cfg.get("name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("JumpServer · {}", s))
        .unwrap_or_else(|| format!("JumpServer · {}", host));

    Ok(ExternalLaunchRequest {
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
        raw_hint: "jms://...".to_string(),
    })
}

/// Parses `aiterminal://connect?...` or standard `ssh://`, `telnet://`, `rdp://`, `vnc://` URIs.
pub fn parse_uri_launch(raw: &str) -> Result<ExternalLaunchRequest, String> {
    let trimmed = raw.trim().trim_matches('"');
    let lower = trimmed.to_lowercase();
    if lower.starts_with("jms://") {
        return parse_jumpserver_uri(trimmed);
    }

    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid launch URI: {}", e))?;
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
        let default_port = match protocol.as_str() {
            "telnet" => 23,
            "rdp" => 3389,
            "vnc" => 5900,
            _ => 22,
        };
        let port = params
            .get("port")
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(default_port);
        let user = params.get("user").or_else(|| params.get("username")).cloned().filter(|s| !s.is_empty());
        let password = params.get("password").or_else(|| params.get("pass")).cloned().filter(|s| !s.is_empty());
        let key_path = params.get("key").or_else(|| params.get("key_path")).cloned().filter(|s| !s.is_empty());
        let jump_host = params.get("jump_host").or_else(|| params.get("jump")).cloned().filter(|s| !s.is_empty());
        let remote_command = params.get("command").or_else(|| params.get("remote_command")).cloned().filter(|s| !s.is_empty());
        let name = params
            .get("name")
            .cloned()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("Bastion · {}", host));

        return Ok(ExternalLaunchRequest {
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
            raw_hint: "aiterminal://connect".to_string(),
        });
    }

    if matches!(scheme.as_str(), "ssh" | "ssh2" | "telnet" | "rdp" | "vnc") {
        let protocol = if scheme == "ssh2" { "ssh".to_string() } else { scheme };
        let host = parsed
            .host_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "URI missing host".to_string())?
            .to_string();
        let default_port = match protocol.as_str() {
            "telnet" => 23,
            "rdp" => 3389,
            "vnc" => 5900,
            _ => 22,
        };
        let port = parsed.port().unwrap_or(default_port);
        let user = if !parsed.username().is_empty() {
            Some(percent_decode_str(parsed.username()))
        } else {
            None
        };
        let password = parsed.password().map(percent_decode_str).filter(|s| !s.is_empty());
        let name = format!("{} · {}", protocol.to_uppercase(), host);
        let raw_hint = format!("{}://{}", parsed.scheme(), host);
        return Ok(ExternalLaunchRequest {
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
            raw_hint,
        });
    }

    Err(format!("Unsupported URI scheme: {}", scheme))
}

/// Parses raw process argv (excluding argv[0] binary path) into an `ExternalLaunchRequest`, if any.
pub fn parse_cli_args(args: &[String]) -> Option<ExternalLaunchRequest> {
    if args.is_empty() {
        return None;
    }

    // 1. Direct URI argument or Xshell `-url <uri>` / `-newtab <uri>` / `--connect <uri>`
    for i in 0..args.len() {
        let a = args[i].trim();
        let lower = a.to_lowercase();
        if lower.starts_with("jms://")
            || lower.starts_with("aiterminal://")
            || lower.starts_with("ssh://")
            || lower.starts_with("ssh2://")
            || lower.starts_with("telnet://")
            || lower.starts_with("rdp://")
            || lower.starts_with("vnc://")
        {
            if let Ok(mut req) = parse_uri_launch(a) {
                if i > 0 {
                    let prev = args[i - 1].to_lowercase();
                    if prev == "-url" || prev == "-newtab" {
                        req.source = "xshell_cli".to_string();
                    }
                }
                return Some(req);
            }
        }
    }

    // 2. SecureCRT-compatible CLI flags (DAS-Security / 安恒明御堡垒机, Qizhi, NSFOCUS, etc.)
    let has_securecrt_flag = args.iter().any(|a| {
        let u = a.to_uppercase();
        u == "/SSH2"
            || u == "/SSH1"
            || u == "/SSH"
            || u == "/TELNET"
            || u == "/L"
            || u.starts_with("/L=")
            || u == "/PASSWORD"
            || u.starts_with("/PASSWORD=")
            || u == "/P"
            || u.starts_with("/P=")
            || u == "/T"
    });

    if has_securecrt_flag {
        return parse_securecrt_args(args);
    }

    // 3. PuTTY-compatible CLI flags (`-ssh user@host -P 2222 -pw secret`)
    let has_putty_flag = args.iter().any(|a| {
        let l = a.to_lowercase();
        l == "-ssh" || l == "-telnet" || l == "-pw" || l == "-l" || a == "-P"
    });

    if has_putty_flag {
        return parse_putty_args(args);
    }

    None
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
        } else if upper == "/TELNET" {
            protocol = "telnet".to_string();
        } else if upper == "/T" || upper == "/NOMENU" || upper == "/ACCEPTHOSTKEYS" {
            // Standard SecureCRT tab/hostkey flags — acknowledged
        } else if upper == "/L" && i + 1 < args.len() {
            i += 1;
            user = Some(args[i].clone());
        } else if let Some(val) = strip_prefix_ci(arg, "/L=") {
            user = Some(val.to_string());
        } else if (upper == "/PASSWORD" || upper == "/PW") && i + 1 < args.len() {
            i += 1;
            password = Some(args[i].clone());
        } else if let Some(val) = strip_prefix_ci(arg, "/PASSWORD=") {
            password = Some(val.to_string());
        } else if upper == "/P" && i + 1 < args.len() {
            i += 1;
            port = args[i].trim().parse::<u16>().ok();
        } else if let Some(val) = strip_prefix_ci(arg, "/P=") {
            port = val.trim().parse::<u16>().ok();
        } else if upper == "/I" && i + 1 < args.len() {
            i += 1;
            key_path = Some(args[i].clone());
        } else if upper == "/N" && i + 1 < args.len() {
            i += 1;
            name = Some(args[i].clone());
        } else if upper == "/AUTH" || upper == "/C" || upper == "/M" || upper == "/FIREWALL" {
            // Skip known SecureCRT flag value pair
            if i + 1 < args.len() && !args[i + 1].starts_with('/') {
                i += 1;
            }
        } else if !arg.starts_with('/') && !arg.starts_with('-') && !arg.is_empty() {
            if host.is_none() {
                if let Some((u_part, h_part)) = arg.split_once('@') {
                    if user.is_none() && !u_part.is_empty() {
                        user = Some(u_part.to_string());
                    }
                    host = Some(h_part.to_string());
                } else {
                    host = Some(arg.to_string());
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
    let resolved_port = port.unwrap_or(if protocol == "telnet" { 23 } else { 22 });
    let resolved_name = name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("Bastion · {}", resolved_host));

    Some(ExternalLaunchRequest {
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
        } else if lower == "-telnet" {
            protocol = "telnet".to_string();
        } else if lower == "-l" && i + 1 < args.len() {
            i += 1;
            user = Some(args[i].clone());
        } else if (arg == "-P" || lower == "-port") && i + 1 < args.len() {
            i += 1;
            port = args[i].trim().parse::<u16>().ok();
        } else if lower == "-pw" && i + 1 < args.len() {
            i += 1;
            password = Some(args[i].clone());
        } else if lower == "-i" && i + 1 < args.len() {
            i += 1;
            key_path = Some(args[i].clone());
        } else if !arg.starts_with('-') && !arg.is_empty() && host.is_none() {
            if let Some((u_part, h_part)) = arg.split_once('@') {
                if user.is_none() && !u_part.is_empty() {
                    user = Some(u_part.to_string());
                }
                host = Some(h_part.to_string());
            } else {
                host = Some(arg.to_string());
            }
        }
        i += 1;
    }

    let resolved_host = host?.trim().to_string();
    if resolved_host.is_empty() {
        return None;
    }
    let resolved_port = port.unwrap_or(if protocol == "telnet" { 23 } else { 22 });

    Some(ExternalLaunchRequest {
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
        raw_hint: "PuTTY CLI".to_string(),
    })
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
}
