//! JumpServer REST API v1 connector (Asset tree discovery, v3/v4 detail enrichment & Connection Token direct connect).

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use url::Url;

use crate::bastion::cli_compat::ExternalLaunchRequest;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpServerConfig {
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// Private Token (`Token <value>` or `Bearer <value>`)
    pub token: String,
    #[serde(default)]
    pub org_id: String,
    /// Optional explicit SSH gateway host/port (defaults to base_url host and port 2222)
    #[serde(default)]
    pub ssh_gateway_host: String,
    #[serde(default = "default_jms_ssh_port")]
    pub ssh_gateway_port: u16,
    #[serde(default)]
    pub insecure_tls: bool,
}

fn default_jms_ssh_port() -> u16 {
    2222
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JumpServerAccountOption {
    pub id: String,
    pub name: String,
    pub username: String,
    /// Exact account identifier expected by JumpServer `/connection-token/` API (e.g. `root`, `@USER`, `@INPUT`, custom alias).
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub has_secret: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpServerAsset {
    pub id: String,
    pub name: String,
    pub address: String,
    pub platform: String,
    pub protocols: Vec<String>,
    pub accounts: Vec<JumpServerAccountOption>,
    pub comment: String,
    #[serde(default)]
    pub org_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpServerTestResult {
    pub ok: bool,
    pub username: String,
    pub message: String,
}

fn build_client(
    cfg: &JumpServerConfig,
    override_org_id: Option<&str>,
) -> Result<(reqwest::Client, String, HeaderMap), String> {
    let base = cfg.base_url.trim().trim_end_matches('/').to_string();
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err("JumpServer URL must start with http:// or https://".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .danger_accept_invalid_certs(cfg.insecure_tls)
        .build()
        .map_err(|e| format!("Failed building HTTP client: {}", e))?;

    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    let tok = cfg.token.trim();
    if tok.is_empty() {
        return Err("JumpServer Private Token / Bearer Token is required".to_string());
    }
    let auth_val = if tok.starts_with("Token ") || tok.starts_with("Bearer ") {
        tok.to_string()
    } else {
        format!("Token {}", tok)
    };
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&auth_val).map_err(|e| format!("Invalid token header: {}", e))?,
    );

    let effective_org = override_org_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| cfg.org_id.trim());
    if !effective_org.is_empty() {
        if let Ok(v) = HeaderValue::from_str(effective_org) {
            headers.insert("X-JMS-ORG", v);
        }
    }
    Ok((client, base, headers))
}

fn headers_with_org(base_headers: &HeaderMap, org_id: &str) -> HeaderMap {
    let mut h = base_headers.clone();
    let trimmed = org_id.trim();
    if !trimmed.is_empty() && !h.contains_key("X-JMS-ORG") {
        if let Ok(v) = HeaderValue::from_str(trimmed) {
            h.insert("X-JMS-ORG", v);
        }
    }
    h
}

pub(crate) fn extract_protocols_from_value(item: &serde_json::Value) -> Vec<String> {
    let raw_arr = item
        .get("permed_protocols")
        .and_then(|v| v.as_array())
        .filter(|arr| !arr.is_empty())
        .or_else(|| {
            item.get("protocols")
                .and_then(|v| v.as_array())
                .filter(|arr| !arr.is_empty())
        });

    let mut found: Vec<String> = Vec::new();
    if let Some(arr) = raw_arr {
        for p in arr {
            let proto = p
                .as_str()
                .map(|s| s.split('/').next().unwrap_or(s).trim().to_ascii_lowercase())
                .or_else(|| {
                    p.get("name")
                        .or_else(|| p.get("protocol"))
                        .and_then(|n| n.as_str())
                        .map(|s| s.split('/').next().unwrap_or(s).trim().to_ascii_lowercase())
                });
            if let Some(name) = proto.filter(|s| !s.is_empty()) {
                if !found.contains(&name) {
                    found.push(name);
                }
            }
        }
    }

    // Prioritize interactive terminal/desktop protocols ahead of auxiliary ones (e.g. sftp)
    let priority = |p: &str| -> u8 {
        match p {
            "ssh" => 0,
            "rdp" => 1,
            "telnet" => 2,
            "vnc" => 3,
            "sftp" => 4,
            _ => 5,
        }
    };
    found.sort_by_key(|p| priority(p));
    found
}

pub(crate) fn infer_fallback_protocol(item: &serde_json::Value, platform: &str) -> Vec<String> {
    let p_low = platform.to_ascii_lowercase();
    let cat = item
        .get("category")
        .and_then(|v| v.as_str().or_else(|| v.get("value").and_then(|x| x.as_str())))
        .unwrap_or("")
        .to_ascii_lowercase();
    let typ = item
        .get("type")
        .and_then(|v| v.as_str().or_else(|| v.get("value").and_then(|x| x.as_str())))
        .unwrap_or("")
        .to_ascii_lowercase();

    if p_low.contains("windows") || typ.contains("windows") {
        vec!["rdp".to_string()]
    } else if p_low.contains("telnet") || cat.contains("telnet") {
        vec!["telnet".to_string()]
    } else if p_low.contains("vnc") {
        vec!["vnc".to_string()]
    } else {
        vec!["ssh".to_string()]
    }
}

pub(crate) fn extract_accounts_from_value(item: &serde_json::Value) -> Vec<JumpServerAccountOption> {
    let raw_arr = item
        .get("permed_accounts")
        .and_then(|v| v.as_array())
        .filter(|arr| !arr.is_empty())
        .or_else(|| {
            item.get("accounts")
                .and_then(|v| v.as_array())
                .filter(|arr| !arr.is_empty())
        });

    let mut out = Vec::new();
    let mut seen_aliases = std::collections::HashSet::new();

    if let Some(arr) = raw_arr {
        for a in arr {
            let alias = a
                .get("alias")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let username = a
                .get("username")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let name = a
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let id = a
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let resolved_alias = match alias.or(username).or(name).or(id) {
                Some(v) => v.to_string(),
                None => continue,
            };
            if !seen_aliases.insert(resolved_alias.clone()) {
                continue;
            }
            let resolved_username = username
                .or(name)
                .or(alias)
                .unwrap_or(&resolved_alias)
                .to_string();
            let resolved_name = name
                .or(username)
                .or(alias)
                .unwrap_or(&resolved_alias)
                .to_string();
            let resolved_id = id.unwrap_or(&resolved_alias).to_string();
            let has_secret = a
                .get("has_secret")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            out.push(JumpServerAccountOption {
                id: resolved_id,
                name: resolved_name,
                username: resolved_username,
                alias: resolved_alias,
                has_secret,
            });
        }
    }

    // Prefer accounts with stored secrets over `@INPUT` / manual accounts so default selection works in 1 click
    out.sort_by_key(|acc| {
        let is_manual = acc.alias.eq_ignore_ascii_case("@INPUT")
            || acc.username.eq_ignore_ascii_case("@INPUT");
        let is_user_self = acc.alias.eq_ignore_ascii_case("@USER");
        match (acc.has_secret, is_manual, is_user_self) {
            (true, false, _) => 0u8,
            (false, false, false) => 1u8,
            (false, false, true) => 2u8,
            _ => 3u8,
        }
    });
    out
}

pub(crate) fn connect_method_for_protocol(protocol: &str) -> &'static str {
    match protocol.trim().to_ascii_lowercase().as_str() {
        "rdp" => "mstsc",
        "vnc" => "vnc_client",
        "sftp" => "sftp_client",
        // JumpServer KoKo serves both SSH and Telnet assets over its SSH gateway (`ssh_client`)
        _ => "ssh_client",
    }
}

async fn fetch_asset_detail(
    client: &reqwest::Client,
    base: &str,
    headers: &HeaderMap,
    asset_id: &str,
) -> Option<serde_json::Value> {
    let url = format!("{}/api/v1/perms/users/self/assets/{}/", base, asset_id);
    let resp = client
        .get(&url)
        .headers(headers.clone())
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    serde_json::from_str::<serde_json::Value>(&body).ok()
}

pub async fn test_connection(cfg: &JumpServerConfig) -> Result<JumpServerTestResult, String> {
    let (client, base, headers) = build_client(cfg, None)?;
    let url = format!("{}/api/v1/users/profile/", base);
    let resp = client
        .get(&url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("Failed connecting to JumpServer: {}", e))?;

    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "JumpServer authentication failed (HTTP {}): {}",
            status.as_u16(),
            body.chars().take(200).collect::<String>()
        ));
    }
    let val: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
    let username = val
        .get("username")
        .or_else(|| val.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("Authenticated User")
        .to_string();

    Ok(JumpServerTestResult {
        ok: true,
        username: username.clone(),
        message: format!("Connected as {}", username),
    })
}

pub async fn list_assets(
    cfg: &JumpServerConfig,
    search: Option<&str>,
) -> Result<Vec<JumpServerAsset>, String> {
    let (client, base, headers) = build_client(cfg, None)?;
    let mut url = format!("{}/api/v1/perms/users/self/assets/?limit=150", base);
    if let Some(q) = search.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str(&format!("&search={}", urlencoding_simple(q)));
    }

    let resp = client
        .get(&url)
        .headers(headers.clone())
        .send()
        .await
        .map_err(|e| format!("Failed listing JumpServer assets: {}", e))?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "JumpServer asset query failed (HTTP {}): {}",
            status.as_u16(),
            body.chars().take(200).collect::<String>()
        ));
    }

    let val: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("Invalid JumpServer JSON: {}", e))?;
    let items = val
        .as_array()
        .or_else(|| val.get("results").and_then(|r| r.as_array()))
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::with_capacity(items.len());
    let mut needs_detail_indices: Vec<usize> = Vec::new();
    let mut fallback_protocols: Vec<Vec<String>> = Vec::with_capacity(items.len());

    for item in items {
        let id = item
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if id.is_empty() {
            continue;
        }
        let name = item
            .get("name")
            .or_else(|| item.get("hostname"))
            .and_then(|v| v.as_str())
            .unwrap_or(&id)
            .to_string();
        let address = item
            .get("address")
            .or_else(|| item.get("ip"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let platform = item
            .get("platform")
            .and_then(|v| v.as_str().or_else(|| v.get("name").and_then(|n| n.as_str())))
            .unwrap_or("Linux")
            .to_string();
        let comment = item
            .get("comment")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let org_id = item
            .get("org_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        let explicit_protocols = extract_protocols_from_value(&item);
        let accounts = extract_accounts_from_value(&item);
        let inferred = infer_fallback_protocol(&item, &platform);

        let idx = out.len();
        if explicit_protocols.is_empty() || accounts.is_empty() {
            needs_detail_indices.push(idx);
        }

        fallback_protocols.push(inferred);
        out.push(JumpServerAsset {
            id,
            name,
            address,
            platform,
            protocols: explicit_protocols,
            accounts,
            comment,
            org_id,
        });
    }

    // JumpServer v3/v4 list endpoint omits `permed_protocols` and `permed_accounts`;
    // enrich via the per-asset detail endpoint concurrently (bounded concurrency = 8).
    if !needs_detail_indices.is_empty() {
        let sem = Arc::new(Semaphore::new(8));
        let mut join_set = JoinSet::new();
        for idx in needs_detail_indices.into_iter().take(80) {
            let asset_id = out[idx].id.clone();
            let asset_org = out[idx].org_id.clone();
            let client_c = client.clone();
            let base_c = base.clone();
            let req_headers = headers_with_org(&headers, &asset_org);
            let sem_c = Arc::clone(&sem);
            join_set.spawn(async move {
                let _permit = sem_c.acquire().await.ok();
                let detail = fetch_asset_detail(&client_c, &base_c, &req_headers, &asset_id).await;
                (idx, detail)
            });
        }
        while let Some(joined) = join_set.join_next().await {
            if let Ok((idx, Some(detail))) = joined {
                let detail_protos = extract_protocols_from_value(&detail);
                if !detail_protos.is_empty() {
                    out[idx].protocols = detail_protos;
                }
                let detail_accounts = extract_accounts_from_value(&detail);
                if !detail_accounts.is_empty() {
                    out[idx].accounts = detail_accounts;
                }
                if out[idx].org_id.is_empty() {
                    if let Some(oid) = detail.get("org_id").and_then(|v| v.as_str()) {
                        out[idx].org_id = oid.trim().to_string();
                    }
                }
            }
        }
    }

    // Apply platform-informed fallback only for assets that still had no protocols returned
    for (idx, asset) in out.iter_mut().enumerate() {
        if asset.protocols.is_empty() {
            asset.protocols = fallback_protocols[idx].clone();
        }
    }

    Ok(out)
}

async fn post_connection_token(
    client: &reqwest::Client,
    url: &str,
    headers: &HeaderMap,
    asset_id: &str,
    account: &str,
    protocol: &str,
    connect_method: Option<&str>,
) -> Result<(reqwest::StatusCode, String), String> {
    let mut body = serde_json::json!({
        "asset": asset_id,
        "account": account,
        "protocol": protocol,
    });
    if let Some(cm) = connect_method {
        body["connect_method"] = serde_json::Value::String(cm.to_string());
    }
    let resp = client
        .post(url)
        .headers(headers.clone())
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed creating JumpServer connection token: {}", e))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    Ok((status, text))
}

fn pick_authorized_account_alias(
    requested: &str,
    accounts: &[JumpServerAccountOption],
) -> Option<String> {
    let req_trim = requested.trim();
    if !req_trim.is_empty() {
        // Exact alias match first, then username match, then display name match
        if let Some(m) = accounts.iter().find(|a| a.alias == req_trim) {
            return Some(m.alias.clone());
        }
        if let Some(m) = accounts
            .iter()
            .find(|a| a.username.eq_ignore_ascii_case(req_trim) || a.name.eq_ignore_ascii_case(req_trim))
        {
            return Some(m.alias.clone());
        }
    }
    accounts.first().map(|a| a.alias.clone())
}

pub async fn create_connection_token(
    cfg: &JumpServerConfig,
    asset_id: &str,
    asset_name: &str,
    account: &str,
    protocol: &str,
    org_id: Option<&str>,
    account_label: Option<&str>,
) -> Result<ExternalLaunchRequest, String> {
    let (client, base, headers) = build_client(cfg, org_id)?;
    let url = format!("{}/api/v1/authentication/connection-token/", base);
    let mut resolved_proto = protocol.trim().to_ascii_lowercase();
    let mut resolved_account = account.trim().to_string();
    let mut resolved_label = account_label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    // If account or protocol wasn't resolved yet (e.g. list endpoint omitted them), query asset detail first
    if resolved_account.is_empty() || resolved_proto.is_empty() {
        if let Some(detail) = fetch_asset_detail(&client, &base, &headers, asset_id).await {
            if resolved_proto.is_empty() {
                if let Some(p) = extract_protocols_from_value(&detail).into_iter().next() {
                    resolved_proto = p;
                }
            }
            if resolved_account.is_empty() {
                let detail_accounts = extract_accounts_from_value(&detail);
                if let Some(alias) = pick_authorized_account_alias(&resolved_account, &detail_accounts) {
                    if resolved_label.is_none() {
                        resolved_label = detail_accounts
                            .iter()
                            .find(|a| a.alias == alias)
                            .map(|a| a.username.clone());
                    }
                    resolved_account = alias;
                }
            }
        }
    }

    if resolved_proto.is_empty() {
        resolved_proto = "ssh".to_string();
    }
    if resolved_account.is_empty() {
        return Err(
            "No authorized account found for this JumpServer asset. Verify your JumpServer asset permission rules."
                .to_string(),
        );
    }

    let cm = connect_method_for_protocol(&resolved_proto);
    let (mut status, mut text) = post_connection_token(
        &client,
        &url,
        &headers,
        asset_id,
        &resolved_account,
        &resolved_proto,
        Some(cm),
    )
    .await?;

    // If JumpServer reports `perm_account_invalid`, fetch asset detail to resolve the canonical `alias` and retry once
    if status.as_u16() == 400 && text.contains("perm_account_invalid") {
        if let Some(detail) = fetch_asset_detail(&client, &base, &headers, asset_id).await {
            let detail_accounts = extract_accounts_from_value(&detail);
            if let Some(candidate) = pick_authorized_account_alias(&resolved_account, &detail_accounts) {
                if candidate != resolved_account {
                    if resolved_label.is_none() {
                        resolved_label = detail_accounts
                            .iter()
                            .find(|a| a.alias == candidate)
                            .map(|a| a.username.clone());
                    }
                    resolved_account = candidate;
                    let retry = post_connection_token(
                        &client,
                        &url,
                        &headers,
                        asset_id,
                        &resolved_account,
                        &resolved_proto,
                        Some(cm),
                    )
                    .await?;
                    status = retry.0;
                    text = retry.1;
                }
            }
        }
    }

    // If JumpServer rejects the `connect_method` enum (varies across v2/v3/v4 builds), retry once without it
    if status.as_u16() == 400 && text.to_ascii_lowercase().contains("connect_method") {
        let retry = post_connection_token(
            &client,
            &url,
            &headers,
            asset_id,
            &resolved_account,
            &resolved_proto,
            None,
        )
        .await?;
        status = retry.0;
        text = retry.1;
    }

    if !status.is_success() {
        return Err(format!(
            "JumpServer token API failed (HTTP {}): {}",
            status.as_u16(),
            text.chars().take(240).collect::<String>()
        ));
    }

    let val: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid JumpServer token JSON: {}", e))?;
    let token_id = val
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "JumpServer response missing connection token `id`".to_string())?;
    let token_value = val
        .get("value")
        .or_else(|| val.get("secret"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let endpoint_obj = val.get("endpoint").filter(|v| v.is_object());
    let endpoint_host = endpoint_obj
        .and_then(|e| e.get("host"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "0.0.0.0")
        .map(str::to_string);

    let base_host = Url::parse(&base)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default();

    let mut gateway_host = if !cfg.ssh_gateway_host.trim().is_empty() {
        cfg.ssh_gateway_host.trim().to_string()
    } else if let Some(eh) = endpoint_host {
        // Guard against JumpServer misconfigured `endpoint.host = localhost` when connecting remotely
        if (eh == "localhost" || eh == "127.0.0.1")
            && !base_host.is_empty()
            && base_host != "localhost"
            && base_host != "127.0.0.1"
        {
            base_host.clone()
        } else {
            eh
        }
    } else {
        base_host.clone()
    };

    let endpoint_port = |key: &str| -> Option<u16> {
        endpoint_obj
            .and_then(|e| e.get(key))
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .filter(|&p| p > 0 && p <= 65535)
            .map(|p| p as u16)
    };

    let shown_account = resolved_label
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&resolved_account);

    // Determine the client transport protocol & gateway port:
    // - RDP assets connect directly via native RDP to Razor (`endpoint.rdp_port` / 3389).
    // - VNC assets connect via VNC (`endpoint.vnc_port` / 5900).
    // - SSH and Telnet assets connect through JumpServer KoKo's SSH gateway (`endpoint.ssh_port` / 2222)
    //   using `JMS-<token_id>` credentials so KoKo transparently bridges to the target SSH or Telnet asset!
    let (launch_protocol, mut gateway_port, display_name) = match resolved_proto.as_str() {
        "rdp" => (
            "rdp".to_string(),
            endpoint_port("rdp_port").unwrap_or(3389),
            format!("{} ({} · RDP)", asset_name, shown_account),
        ),
        "vnc" => (
            "vnc".to_string(),
            endpoint_port("vnc_port").unwrap_or(5900),
            format!("{} ({} · VNC)", asset_name, shown_account),
        ),
        "sftp" => (
            "sftp".to_string(),
            endpoint_port("sftp_port")
                .or_else(|| endpoint_port("ssh_port"))
                .unwrap_or_else(|| {
                    if cfg.ssh_gateway_port > 0 {
                        cfg.ssh_gateway_port
                    } else {
                        2222
                    }
                }),
            format!("{} ({} · SFTP)", asset_name, shown_account),
        ),
        "telnet" => (
            "ssh".to_string(),
            endpoint_port("ssh_port").unwrap_or_else(|| {
                if cfg.ssh_gateway_port > 0 {
                    cfg.ssh_gateway_port
                } else {
                    2222
                }
            }),
            format!("{} ({} · Telnet via KoKo)", asset_name, shown_account),
        ),
        _ => (
            "ssh".to_string(),
            endpoint_port("ssh_port").unwrap_or_else(|| {
                if cfg.ssh_gateway_port > 0 {
                    cfg.ssh_gateway_port
                } else {
                    2222
                }
            }),
            format!("{} ({})", asset_name, shown_account),
        ),
    };

    let mut launch_user = format!("JMS-{}", token_id);
    let mut launch_password = token_value.to_string();
    let mut used_client_url = false;

    // Query JumpServer v3/v4 canonical `client-url` endpoint (same payload as Luna Web Client)
    // so username, password, gateway host, and port match JumpServer's own native client 100%.
    let client_url_endpoint = format!(
        "{}/api/v1/authentication/connection-token/{}/client-url/",
        base, token_id
    );
    if let Ok(cu_resp) = client
        .get(&client_url_endpoint)
        .headers(headers.clone())
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        if cu_resp.status().is_success() {
            if let Ok(cu_text) = cu_resp.text().await {
                if let Ok(cu_json) = serde_json::from_str::<serde_json::Value>(&cu_text) {
                    if let Some(jms_uri) = cu_json
                        .get("url")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| {
                            s.to_ascii_lowercase().starts_with("jms://")
                                || s.to_ascii_lowercase().starts_with("jms2://")
                        })
                    {
                        if let Ok(parsed_cu) =
                            crate::bastion::cli_compat::parse_jumpserver_uri(jms_uri)
                        {
                            used_client_url = true;
                            if let Some(u) = parsed_cu.user.filter(|s| !s.trim().is_empty()) {
                                launch_user = u;
                            }
                            if let Some(p) = parsed_cu.password.filter(|s| !s.is_empty()) {
                                launch_password = p;
                            }
                            if cfg.ssh_gateway_host.trim().is_empty()
                                && !parsed_cu.host.trim().is_empty()
                                && parsed_cu.host != "0.0.0.0"
                                && !((parsed_cu.host == "localhost" || parsed_cu.host == "127.0.0.1")
                                    && !base_host.is_empty()
                                    && base_host != "localhost"
                                    && base_host != "127.0.0.1")
                            {
                                gateway_host = parsed_cu.host;
                            }
                            if parsed_cu.port > 0
                                && (resolved_proto == "rdp"
                                    || resolved_proto == "vnc"
                                    || cfg.ssh_gateway_port == 0
                                    || cfg.ssh_gateway_port == 2222)
                            {
                                gateway_port = parsed_cu.port;
                            }
                        }
                    }
                }
            }
        }
    }

    if launch_password.is_empty() {
        return Err("JumpServer response missing connection token secret value".to_string());
    }

    crate::log_debug(format!(
        "[JUMPSERVER TOKEN] Prepared {} launch -> {}@{}:{} (asset={}, proto={}, client_url={}, secret_len={})",
        launch_protocol,
        launch_user,
        gateway_host,
        gateway_port,
        asset_name,
        resolved_proto,
        used_client_url,
        launch_password.len()
    ));

    Ok(ExternalLaunchRequest {
        launch_id: uuid::Uuid::new_v4().to_string(),
        source: "jumpserver_api".to_string(),
        protocol: launch_protocol,
        name: display_name,
        host: gateway_host,
        port: gateway_port,
        user: Some(launch_user),
        password: Some(launch_password),
        key_path: None,
        jump_host: None,
        remote_command: None,
        initial_path: None,
        raw_hint: format!("JumpServer Token · {} ({})", asset_name, resolved_proto.to_uppercase()),
    })
}

fn urlencoding_simple(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' || b == b'~' {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_permed_protocols_for_rdp_telnet_and_ssh() {
        let rdp_item = serde_json::json!({
            "permed_protocols": [{"name": "rdp", "port": 3389}],
            "platform": {"name": "Windows"}
        });
        assert_eq!(extract_protocols_from_value(&rdp_item), vec!["rdp"]);

        let sw_item = serde_json::json!({
            "permed_protocols": [{"name": "telnet", "port": 23}, {"name": "sftp", "port": 22}],
            "platform": "Switch"
        });
        assert_eq!(
            extract_protocols_from_value(&sw_item),
            vec!["telnet", "sftp"]
        );

        let fallback_win = infer_fallback_protocol(&serde_json::json!({}), "Windows Server 2022");
        assert_eq!(fallback_win, vec!["rdp"]);
    }

    #[test]
    fn extracts_accounts_preserving_alias_and_prioritizing_secret_accounts() {
        let detail = serde_json::json!({
            "permed_accounts": [
                {"id": "1", "name": "Manual", "username": "@INPUT", "alias": "@INPUT", "has_secret": false},
                {"id": "2", "name": "WinAdmin", "username": "Administrator", "alias": "win-admin-alias", "has_secret": true}
            ]
        });
        let accounts = extract_accounts_from_value(&detail);
        assert_eq!(accounts.len(), 2);
        assert_eq!(accounts[0].alias, "win-admin-alias");
        assert!(accounts[0].has_secret);
        assert_eq!(
            pick_authorized_account_alias("Administrator", &accounts).as_deref(),
            Some("win-admin-alias")
        );
        assert_eq!(
            pick_authorized_account_alias("", &accounts).as_deref(),
            Some("win-admin-alias")
        );
    }

    #[test]
    fn selects_protocol_appropriate_connect_method() {
        assert_eq!(connect_method_for_protocol("rdp"), "mstsc");
        assert_eq!(connect_method_for_protocol("vnc"), "vnc_client");
        assert_eq!(connect_method_for_protocol("ssh"), "ssh_client");
        assert_eq!(connect_method_for_protocol("telnet"), "ssh_client");
    }
}
