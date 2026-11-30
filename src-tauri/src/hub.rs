//! AITerminal Hub backend: registry fetcher (official + custom private sources),
//! SHA-256 verification, local MCP runtime detector, and remote host pre-flight prober
//! for One-Click Deploy Recipes.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::process::Command;
use std::time::Duration;

use crate::remote::{run_ssh_command, RemoteSessionConfig};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubRegistrySource {
    pub id: String,
    pub name: String,
    pub url: String,
    pub trust: String, // "official" | "community" | "private"
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSourceFetchResult {
    pub source_id: String,
    pub ok: bool,
    pub error: Option<String>,
    pub raw_json: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeInfo {
    pub name: String,
    pub available: bool,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHostProbeResult {
    pub os_family: String,       // "linux" | "windows" | "macos" | "unknown"
    pub distro: String,          // "ubuntu" | "debian" | "centos" | "rocky" | "alpine" | "arch" | ...
    pub pretty_name: String,
    pub arch: String,            // "x86_64" | "aarch64" | ...
    pub pkg_manager: String,     // "apt" | "dnf" | "yum" | "apk" | "pacman" | "zypper" | "winget" | "none"
    pub is_root: bool,
    pub has_sudo: bool,
    pub has_docker: bool,
    pub has_curl: bool,
    pub has_wget: bool,
    pub has_systemd: bool,
    pub raw_summary: String,
}

fn check_binary_version(bin: &str, args: &[&str]) -> LocalRuntimeInfo {
    #[cfg(target_os = "windows")]
    let output = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut c = Command::new("cmd.exe");
        c.arg("/c").arg(bin);
        for a in args {
            c.arg(a);
        }
        c.creation_flags(CREATE_NO_WINDOW).output()
    };

    #[cfg(not(target_os = "windows"))]
    let output = Command::new(bin).args(args).output();

    match output {
        Ok(o) if o.status.success() => {
            let stdout = String::from_utf8_lossy(&o.stdout);
            let stderr = String::from_utf8_lossy(&o.stderr);
            let line = stdout
                .lines()
                .chain(stderr.lines())
                .map(str::trim)
                .find(|l| !l.is_empty())
                .map(|s| s.chars().take(64).collect());
            LocalRuntimeInfo {
                name: bin.to_string(),
                available: true,
                version: line,
            }
        }
        _ => LocalRuntimeInfo {
            name: bin.to_string(),
            available: false,
            version: None,
        },
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{:02x}", b)).collect()
}

#[tauri::command]
pub fn hub_check_local_runtimes() -> Vec<LocalRuntimeInfo> {
    vec![
        check_binary_version("node", &["--version"]),
        check_binary_version("npx", &["--version"]),
        check_binary_version("python", &["--version"]),
        check_binary_version("uvx", &["--version"]),
        check_binary_version("docker", &["--version"]),
    ]
}

#[tauri::command]
pub async fn hub_fetch_registry_sources(
    sources: Vec<HubRegistrySource>,
) -> Vec<HubSourceFetchResult> {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("AITerminal-Hub/0.1")
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return sources
                .into_iter()
                .map(|s| HubSourceFetchResult {
                    source_id: s.id,
                    ok: false,
                    error: Some(format!("HTTP client error: {}", e)),
                    raw_json: None,
                })
                .collect();
        }
    };

    let mut results = Vec::with_capacity(sources.len());
    for src in sources {
        if !src.enabled {
            continue;
        }
        let url = src.url.trim();
        if url.starts_with("http://") || url.starts_with("https://") {
            match client.get(url).send().await {
                Ok(resp) if resp.status().is_success() => match resp.text().await {
                    Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
                        Ok(val) => results.push(HubSourceFetchResult {
                            source_id: src.id,
                            ok: true,
                            error: None,
                            raw_json: Some(val),
                        }),
                        Err(e) => results.push(HubSourceFetchResult {
                            source_id: src.id,
                            ok: false,
                            error: Some(format!("Invalid registry JSON: {}", e)),
                            raw_json: None,
                        }),
                    },
                    Err(e) => results.push(HubSourceFetchResult {
                        source_id: src.id,
                        ok: false,
                        error: Some(format!("Read error: {}", e)),
                        raw_json: None,
                    }),
                },
                Ok(resp) => results.push(HubSourceFetchResult {
                    source_id: src.id,
                    ok: false,
                    error: Some(format!("HTTP {}", resp.status().as_u16())),
                    raw_json: None,
                }),
                Err(e) => results.push(HubSourceFetchResult {
                    source_id: src.id,
                    ok: false,
                    error: Some(format!("Network error: {}", e)),
                    raw_json: None,
                }),
            }
        } else {
            // Support local file path registry for air-gapped enterprise intranets
            match std::fs::read_to_string(url) {
                Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
                    Ok(val) => results.push(HubSourceFetchResult {
                        source_id: src.id,
                        ok: true,
                        error: None,
                        raw_json: Some(val),
                    }),
                    Err(e) => results.push(HubSourceFetchResult {
                        source_id: src.id,
                        ok: false,
                        error: Some(format!("Invalid local registry JSON: {}", e)),
                        raw_json: None,
                    }),
                },
                Err(e) => results.push(HubSourceFetchResult {
                    source_id: src.id,
                    ok: false,
                    error: Some(format!("Local file read error: {}", e)),
                    raw_json: None,
                }),
            }
        }
    }
    results
}

#[tauri::command]
pub fn hub_verify_sha256(content: String, expected_sha256: String) -> bool {
    let actual = sha256_hex(content.as_bytes());
    actual.eq_ignore_ascii_case(expected_sha256.trim())
}

#[tauri::command]
pub async fn hub_probe_remote_host(
    session: RemoteSessionConfig,
) -> Result<RemoteHostProbeResult, String> {
    if session.session_type == "local" {
        let os_family = std::env::consts::OS.to_string();
        let arch = std::env::consts::ARCH.to_string();
        let pkg_manager = if cfg!(target_os = "windows") {
            "winget".to_string()
        } else if cfg!(target_os = "macos") {
            "brew".to_string()
        } else {
            "apt".to_string()
        };
        let has_docker = check_binary_version("docker", &["--version"]).available;
        return Ok(RemoteHostProbeResult {
            os_family: os_family.clone(),
            distro: os_family.clone(),
            pretty_name: format!("Local {} ({})", os_family, arch),
            arch,
            pkg_manager,
            is_root: false,
            has_sudo: !cfg!(target_os = "windows"),
            has_docker,
            has_curl: check_binary_version("curl", &["--version"]).available,
            has_wget: check_binary_version("wget", &["--version"]).available,
            has_systemd: cfg!(target_os = "linux"),
            raw_summary: "Local host environment detected".to_string(),
        });
    }

    if session.session_type != "ssh" {
        return Err("Host pre-flight probe currently supports SSH and Local sessions".to_string());
    }

    let host = session
        .host
        .clone()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "SSH session missing host".to_string())?;
    let port = session.port.unwrap_or(22);
    let user = session.user.clone().unwrap_or_else(|| "root".to_string());
    let password = session.password.clone();
    let key_path = session.key_path.clone();
    let jump_host = session.jump_host.clone();

    // Read-only lightweight POSIX probe script
    let probe_cmd = concat!(
        "echo OS=$(uname -s 2>/dev/null || echo unknown); ",
        "echo ARCH=$(uname -m 2>/dev/null || echo unknown); ",
        "echo UID=$(id -u 2>/dev/null || echo 1000); ",
        "if [ -f /etc/os-release ]; then . /etc/os-release; echo DISTRO=${ID:-linux}; echo PRETTY=${PRETTY_NAME:-Linux}; else echo DISTRO=linux; echo PRETTY=Linux; fi; ",
        "PKG=none; for p in apt-get dnf yum apk pacman zypper; do if command -v $p >/dev/null 2>&1; then PKG=$p; break; fi; done; echo PKG=$PKG; ",
        "command -v sudo >/dev/null 2>&1 && echo SUDO=1 || echo SUDO=0; ",
        "command -v docker >/dev/null 2>&1 && echo DOCKER=1 || echo DOCKER=0; ",
        "command -v curl >/dev/null 2>&1 && echo CURL=1 || echo CURL=0; ",
        "command -v wget >/dev/null 2>&1 && echo WGET=1 || echo WGET=0; ",
        "command -v systemctl >/dev/null 2>&1 && echo SYSTEMD=1 || echo SYSTEMD=0"
    );

    let out = tokio::task::spawn_blocking(move || {
        run_ssh_command(
            &host,
            port,
            Some(user.as_str()),
            password.as_deref(),
            key_path.as_deref(),
            jump_host.as_deref(),
            probe_cmd,
            15_000,
        )
    })
    .await
    .map_err(|e| format!("Probe worker error: {}", e))??;

    Ok(parse_probe_output(&out.stdout))
}

pub fn parse_probe_output(stdout: &str) -> RemoteHostProbeResult {
    let mut kv = std::collections::HashMap::<String, String>::new();
    for line in stdout.lines() {
        if let Some((k, v)) = line.trim().split_once('=') {
            kv.insert(k.trim().to_uppercase(), v.trim().to_string());
        }
    }

    let raw_os = kv.get("OS").cloned().unwrap_or_else(|| "Linux".to_string());
    let os_family = if raw_os.to_lowercase().contains("darwin") {
        "macos".to_string()
    } else if raw_os.to_lowercase().contains("linux") {
        "linux".to_string()
    } else {
        raw_os.to_lowercase()
    };
    let distro = kv.get("DISTRO").cloned().unwrap_or_else(|| "linux".to_string()).to_lowercase();
    let pretty_name = kv.get("PRETTY").cloned().unwrap_or_else(|| distro.clone());
    let arch = kv.get("ARCH").cloned().unwrap_or_else(|| "x86_64".to_string());
    let raw_pkg = kv.get("PKG").cloned().unwrap_or_else(|| "none".to_string());
    let pkg_manager = if raw_pkg == "apt-get" {
        "apt".to_string()
    } else {
        raw_pkg
    };
    let is_root = kv.get("UID").map(|v| v == "0").unwrap_or(false);
    let has_sudo = kv.get("SUDO").map(|v| v == "1").unwrap_or(false);
    let has_docker = kv.get("DOCKER").map(|v| v == "1").unwrap_or(false);
    let has_curl = kv.get("CURL").map(|v| v == "1").unwrap_or(false);
    let has_wget = kv.get("WGET").map(|v| v == "1").unwrap_or(false);
    let has_systemd = kv.get("SYSTEMD").map(|v| v == "1").unwrap_or(false);

    let raw_summary = format!(
        "{} ({}) · pkg: {} · {}",
        pretty_name,
        arch,
        pkg_manager,
        if is_root { "root" } else if has_sudo { "sudo" } else { "user" }
    );

    RemoteHostProbeResult {
        os_family,
        distro,
        pretty_name,
        arch,
        pkg_manager,
        is_root,
        has_sudo,
        has_docker,
        has_curl,
        has_wget,
        has_systemd,
        raw_summary,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandPackUrlResult {
    pub url: String,
    pub ok: bool,
    pub text: Option<String>,
    pub error: Option<String>,
}

/// Fetches one or more remote text/markdown/cheat/JSON command template URLs concurrently
/// (up to 8 in-flight, 2 MB per file cap) so frontend online template sync avoids CORS
/// restrictions and completes quickly even for multi-page `tldr-pages` or `cheat/cheatsheets` packs.
#[tauri::command]
pub async fn hub_fetch_command_pack_urls(urls: Vec<String>) -> Vec<CommandPackUrlResult> {
    const MAX_URLS: usize = 100;
    const MAX_BYTES_PER_URL: usize = 2 * 1024 * 1024;
    const CONCURRENCY: usize = 8;

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("AITerminal-GhostPacks/0.1")
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return urls
                .into_iter()
                .take(MAX_URLS)
                .map(|url| CommandPackUrlResult {
                    url,
                    ok: false,
                    text: None,
                    error: Some(format!("HTTP client error: {}", e)),
                })
                .collect();
        }
    };

    let limited: Vec<String> = urls.into_iter().take(MAX_URLS).collect();
    let mut results: Vec<Option<CommandPackUrlResult>> = vec![None; limited.len()];

    for chunk_start in (0..limited.len()).step_by(CONCURRENCY) {
        let chunk_end = (chunk_start + CONCURRENCY).min(limited.len());
        let mut join_set = tokio::task::JoinSet::new();

        for idx in chunk_start..chunk_end {
            let url = limited[idx].trim().to_string();
            let cli = client.clone();
            join_set.spawn(async move {
                if !url.starts_with("https://") && !url.starts_with("http://") {
                    return (
                        idx,
                        CommandPackUrlResult {
                            url,
                            ok: false,
                            text: None,
                            error: Some("Only http:// and https:// URLs are supported".to_string()),
                        },
                    );
                }
                match cli.get(&url).send().await {
                    Ok(resp) => {
                        if !resp.status().is_success() {
                            return (
                                idx,
                                CommandPackUrlResult {
                                    url,
                                    ok: false,
                                    text: None,
                                    error: Some(format!("HTTP {}", resp.status().as_u16())),
                                },
                            );
                        }
                        match resp.bytes().await {
                            Ok(bytes) => {
                                if bytes.len() > MAX_BYTES_PER_URL {
                                    return (
                                        idx,
                                        CommandPackUrlResult {
                                            url,
                                            ok: false,
                                            text: None,
                                            error: Some("Response exceeded 2 MB limit".to_string()),
                                        },
                                    );
                                }
                                let text = String::from_utf8_lossy(&bytes).into_owned();
                                (
                                    idx,
                                    CommandPackUrlResult {
                                        url,
                                        ok: true,
                                        text: Some(text),
                                        error: None,
                                    },
                                )
                            }
                            Err(e) => (
                                idx,
                                CommandPackUrlResult {
                                    url,
                                    ok: false,
                                    text: None,
                                    error: Some(format!("Read error: {}", e)),
                                },
                            ),
                        }
                    }
                    Err(e) => (
                        idx,
                        CommandPackUrlResult {
                            url,
                            ok: false,
                            text: None,
                            error: Some(format!("Request error: {}", e)),
                        },
                    ),
                }
            });
        }

        while let Some(joined) = join_set.join_next().await {
            if let Ok((idx, res)) = joined {
                results[idx] = Some(res);
            }
        }
    }

    results
        .into_iter()
        .enumerate()
        .map(|(i, opt)| {
            opt.unwrap_or_else(|| CommandPackUrlResult {
                url: limited[i].clone(),
                ok: false,
                text: None,
                error: Some("Fetch task aborted".to_string()),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sha256_and_probe_parser() {
        let h = sha256_hex(b"aiterminal");
        assert_eq!(h.len(), 64);

        let sample = "OS=Linux\nARCH=x86_64\nUID=0\nDISTRO=ubuntu\nPRETTY=Ubuntu 24.04 LTS\nPKG=apt-get\nSUDO=1\nDOCKER=1\nCURL=1\nWGET=0\nSYSTEMD=1\n";
        let res = parse_probe_output(sample);
        assert_eq!(res.os_family, "linux");
        assert_eq!(res.distro, "ubuntu");
        assert_eq!(res.pkg_manager, "apt");
        assert!(res.is_root);
        assert!(res.has_docker);
        assert!(!res.has_wget);
    }
}
