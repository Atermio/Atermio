//! JumpServer REST API v1 connector (Asset tree discovery & Connection Token direct connect).

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use std::time::Duration;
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpServerAccountOption {
    pub id: String,
    pub name: String,
    pub username: String,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpServerTestResult {
    pub ok: bool,
    pub username: String,
    pub message: String,
}

fn build_client(cfg: &JumpServerConfig) -> Result<(reqwest::Client, String, HeaderMap), String> {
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
    if !cfg.org_id.trim().is_empty() {
        if let Ok(v) = HeaderValue::from_str(cfg.org_id.trim()) {
            headers.insert("X-JMS-ORG", v);
        }
    }
    Ok((client, base, headers))
}

pub async fn test_connection(cfg: &JumpServerConfig) -> Result<JumpServerTestResult, String> {
    let (client, base, headers) = build_client(cfg)?;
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
        return Err(format!("JumpServer authentication failed (HTTP {}): {}", status.as_u16(), body.chars().take(200).collect::<String>()));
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
    let (client, base, headers) = build_client(cfg)?;
    let mut url = format!("{}/api/v1/perms/users/self/assets/?limit=150", base);
    if let Some(q) = search.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str(&format!("&search={}", urlencoding_simple(q)));
    }

    let resp = client
        .get(&url)
        .headers(headers)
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
    for item in items {
        let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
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

        let protocols: Vec<String> = item
            .get("protocols")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|p| {
                        p.as_str()
                            .map(|s| s.split('/').next().unwrap_or(s).to_lowercase())
                            .or_else(|| p.get("name").and_then(|n| n.as_str()).map(str::to_lowercase))
                    })
                    .collect()
            })
            .filter(|v: &Vec<String>| !v.is_empty())
            .unwrap_or_else(|| vec!["ssh".to_string()]);

        let accounts: Vec<JumpServerAccountOption> = item
            .get("permed_accounts")
            .or_else(|| item.get("accounts"))
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| {
                        let username = a
                            .get("username")
                            .or_else(|| a.get("name"))
                            .and_then(|v| v.as_str())?
                            .to_string();
                        let aid = a
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or(&username)
                            .to_string();
                        let aname = a
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or(&username)
                            .to_string();
                        Some(JumpServerAccountOption {
                            id: aid,
                            name: aname,
                            username,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        out.push(JumpServerAsset {
            id,
            name,
            address,
            platform,
            protocols,
            accounts,
            comment,
        });
    }
    Ok(out)
}

pub async fn create_connection_token(
    cfg: &JumpServerConfig,
    asset_id: &str,
    asset_name: &str,
    account: &str,
    protocol: &str,
) -> Result<ExternalLaunchRequest, String> {
    let (client, base, headers) = build_client(cfg)?;
    let url = format!("{}/api/v1/authentication/connection-token/", base);
    let body = serde_json::json!({
        "asset": asset_id,
        "account": account,
        "protocol": protocol,
        "connect_method": "ssh_client"
    });

    let resp = client
        .post(&url)
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed creating JumpServer connection token: {}", e))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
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
        .and_then(|v| v.as_str())
        .ok_or_else(|| "JumpServer response missing connection token `value`".to_string())?;

    let gateway_host = if !cfg.ssh_gateway_host.trim().is_empty() {
        cfg.ssh_gateway_host.trim().to_string()
    } else {
        Url::parse(&base)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_default()
    };
    let gateway_port = if cfg.ssh_gateway_port > 0 {
        cfg.ssh_gateway_port
    } else {
        2222
    };

    Ok(ExternalLaunchRequest {
        source: "jumpserver_api".to_string(),
        protocol: protocol.to_lowercase(),
        name: format!("{} ({})", asset_name, account),
        host: gateway_host,
        port: gateway_port,
        user: Some(format!("JMS-{}", token_id)),
        password: Some(token_value.to_string()),
        key_path: None,
        jump_host: None,
        remote_command: None,
        raw_hint: format!("JumpServer Token · {}", asset_name),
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
