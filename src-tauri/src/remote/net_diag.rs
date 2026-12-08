//! Localized network error formatting and TCP endpoint reachability diagnostics.

use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;

pub fn format_network_error(err: &std::io::Error, lang: Option<&str>) -> String {
    let is_zh = lang.map(|l| l.starts_with("zh")).unwrap_or(false);
    let os_code = err.raw_os_error();

    match os_code {
        Some(10061) | Some(111) => {
            if is_zh {
                "连接被拒绝 (Connection refused)".to_string()
            } else {
                "Connection refused".to_string()
            }
        }
        Some(10060) | Some(110) => {
            if is_zh {
                "连接超时 (Connection timed out)".to_string()
            } else {
                "Connection timed out".to_string()
            }
        }
        Some(10051) | Some(101) => {
            if is_zh {
                "网络不可达 (Network is unreachable)".to_string()
            } else {
                "Network is unreachable".to_string()
            }
        }
        Some(10065) | Some(113) => {
            if is_zh {
                "无主机路由 (No route to host)".to_string()
            } else {
                "No route to host".to_string()
            }
        }
        Some(10054) | Some(104) => {
            if is_zh {
                "连接被重置 (Connection reset by peer)".to_string()
            } else {
                "Connection reset by peer".to_string()
            }
        }
        Some(10013) | Some(13) => {
            if is_zh {
                "权限被拒绝 (Permission denied)".to_string()
            } else {
                "Permission denied".to_string()
            }
        }
        _ => match err.kind() {
            std::io::ErrorKind::TimedOut => {
                if is_zh {
                    "连接超时 (Connection timed out)".to_string()
                } else {
                    "Connection timed out".to_string()
                }
            }
            std::io::ErrorKind::ConnectionRefused => {
                if is_zh {
                    "连接被拒绝 (Connection refused)".to_string()
                } else {
                    "Connection refused".to_string()
                }
            }
            std::io::ErrorKind::ConnectionReset => {
                if is_zh {
                    "连接被重置 (Connection reset by peer)".to_string()
                } else {
                    "Connection reset by peer".to_string()
                }
            }
            std::io::ErrorKind::PermissionDenied => {
                if is_zh {
                    "权限被拒绝 (Permission denied)".to_string()
                } else {
                    "Permission denied".to_string()
                }
            }
            _ => {
                if is_zh {
                    if let Some(code) = os_code {
                        format!("网络连接失败 (os error {})", code)
                    } else {
                        "网络连接失败".to_string()
                    }
                } else if let Some(code) = os_code {
                    format!("Connection failed (os error {})", code)
                } else {
                    "Connection failed".to_string()
                }
            }
        },
    }
}

pub fn check_host_port_reachable(
    host: &str,
    port: u16,
    timeout_ms: Option<u64>,
    jump_host: Option<&str>,
    proxy_type: Option<&str>,
    proxy_host: Option<&str>,
    proxy_port: Option<u16>,
    proxy_command: Option<&str>,
    language: Option<&str>,
) -> Result<bool, String> {
    let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);

    let normalized_proxy_type = proxy_type
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    let active_proxy_host = proxy_host.map(str::trim).filter(|s| !s.is_empty());

    let target_host = if matches!(
        normalized_proxy_type.as_str(),
        "socks5" | "socks5h" | "http" | "https" | "http-connect"
    ) {
        if let Some(ph) = active_proxy_host {
            let default_port = if normalized_proxy_type.starts_with("socks5") {
                1080
            } else {
                8080
            };
            (ph.to_string(), proxy_port.filter(|&p| p > 0).unwrap_or(default_port))
        } else {
            return Err(if is_zh {
                "已启用代理模式，但未填写代理服务器地址".to_string()
            } else {
                "Proxy is enabled, but no proxy host is configured".to_string()
            });
        }
    } else if proxy_command
        .map(str::trim)
        .filter(|pc| !pc.is_empty() && !pc.eq_ignore_ascii_case("none"))
        .is_some()
        && jump_host.map(str::trim).filter(|s| !s.is_empty()).is_none()
    {
        // Custom ProxyCommand handles transport externally; skip direct TCP probe to target host
        return Ok(true);
    } else if let Some(jh) = jump_host.filter(|s| !s.trim().is_empty()) {
        let (_, hop_host, hop_port, _) = crate::proxy_bridge::parse_jump_first_hop(jh);
        (hop_host, hop_port)
    } else {
        (host.to_string(), port)
    };

    let addr_str = format!("{}:{}", target_host.0, target_host.1);
    let socket_addrs: Vec<SocketAddr> = addr_str
        .to_socket_addrs()
        .map_err(|e| {
            if is_zh {
                format!("主机 '{}' 地址解析失败: {}", target_host.0, e)
            } else {
                format!("Failed to resolve host address '{}': {}", target_host.0, e)
            }
        })?
        .collect();

    if socket_addrs.is_empty() {
        let msg = if is_zh {
            format!("主机 '{}' 未解析到有效 IP 地址", target_host.0)
        } else {
            format!("Host '{}' has no resolved IP address", target_host.0)
        };
        return Err(msg);
    }

    let timeout = Duration::from_millis(timeout_ms.unwrap_or(2500).clamp(500, 8000));
    let mut last_err = String::new();
    for addr in socket_addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(_) => return Ok(true),
            Err(e) => {
                last_err = format_network_error(&e, language);
            }
        }
    }
    Err(format!("connect to host {} port {}: {}", target_host.0, target_host.1, last_err))
}
