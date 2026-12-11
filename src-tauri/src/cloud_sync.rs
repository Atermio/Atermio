use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use chrono::Utc;
use hmac::{Hmac, Mac};
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, ETAG, USER_AGENT,
};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::Duration;
use url::Url;

type HmacSha256 = Hmac<Sha256>;

const SNAPSHOT_CONTENT_TYPE: &str = "application/vnd.aiterminal.sync+json";
const DEFAULT_GITHUB_API: &str = "https://api.github.com";
const GITHUB_API_VERSION: &str = "2022-11-28";
const DROPBOX_API_BASE: &str = "https://api.dropboxapi.com/2";
const DROPBOX_CONTENT_BASE: &str = "https://content.dropboxapi.com/2";
const MICROSOFT_GRAPH_BASE: &str = "https://graph.microsoft.com/v1.0";
const GOOGLE_DRIVE_API_BASE: &str = "https://www.googleapis.com/drive/v3";
const GOOGLE_DRIVE_UPLOAD_BASE: &str = "https://www.googleapis.com/upload/drive/v3";
const GIST_BLOB_PREFIX: &str = "AITERMINAL-GIST-BLOB-V1\n";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CloudBackendType {
    Webdav,
    S3,
    Git,
    GithubGist,
    Dropbox,
    Onedrive,
    GoogleDrive,
    HttpJson,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncBackendConfig {
    pub backend_type: Option<CloudBackendType>,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default = "default_namespace")]
    pub namespace: String,
    // Auth mode for WebDAV / HTTP JSON: "none" | "basic" | "bearer"
    #[serde(default)]
    pub auth_type: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub token: String,
    // S3 / Alibaba Cloud OSS
    #[serde(default)]
    pub s3_bucket: String,
    #[serde(default)]
    pub s3_region: String,
    #[serde(default)]
    pub s3_access_key_id: String,
    #[serde(default)]
    pub s3_secret_access_key: String,
    #[serde(default)]
    pub s3_session_token: String,
    // Git Repository
    #[serde(default)]
    pub git_repository: String,
    #[serde(default)]
    pub git_branch: String,
    // GitHub Gist
    #[serde(default)]
    pub gist_id: String,
    // HTTP JSON custom headers
    #[serde(default)]
    pub custom_headers: HashMap<String, String>,
}

fn default_namespace() -> String {
    "default".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RemoteMetadata {
    pub exists: bool,
    pub revision: Option<String>,
    pub etag: Option<String>,
    pub uploaded_at: Option<String>,
    pub device_id: Option<String>,
    pub encrypted: bool,
    pub size_bytes: Option<u64>,
    pub blob_path: Option<String>,
    pub summary: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudUploadPayload {
    pub content: String,
    pub revision: String,
    pub device_id: String,
    pub encrypted: bool,
    pub previous_etag: Option<String>,
    pub force: Option<bool>,
    pub summary: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudWriteResult {
    pub revision: String,
    pub etag: Option<String>,
    pub uploaded_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudDownloadResult {
    pub content: String,
    pub metadata: RemoteMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncTestResult {
    pub ok: bool,
    pub message: String,
    pub metadata: RemoteMetadata,
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .user_agent("AITerminal-CloudSync/1.0")
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {}", e))
}

fn trim_trailing_slash(s: &str) -> String {
    s.trim().trim_end_matches('/').to_string()
}

fn trim_slashes(s: &str) -> String {
    s.trim().trim_matches('/').to_string()
}

fn join_url(base: &str, segment: &str) -> String {
    let b = trim_trailing_slash(base);
    let s = segment.trim_start_matches('/');
    if s.is_empty() {
        b
    } else {
        format!("{}/{}", b, s)
    }
}

fn encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn encode_path_segments(path: &str) -> String {
    trim_slashes(path)
        .split('/')
        .filter(|s| !s.is_empty())
        .map(encode_component)
        .collect::<Vec<_>>()
        .join("/")
}

fn validate_namespace(ns: &str) -> Result<String, String> {
    let cleaned = trim_slashes(ns);
    if cleaned.is_empty() {
        return Ok("default".to_string());
    }
    for seg in cleaned.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err("Invalid sync namespace path".to_string());
        }
    }
    Ok(cleaned)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{:02x}", b)).collect()
}

fn insert_header(headers: &mut HeaderMap, name: &str, value: &str) -> Result<(), String> {
    let hn = HeaderName::from_bytes(name.as_bytes())
        .map_err(|e| format!("Invalid header name '{}': {}", name, e))?;
    let hv = HeaderValue::from_str(value)
        .map_err(|e| format!("Invalid header value for '{}': {}", name, e))?;
    headers.insert(hn, hv);
    Ok(())
}

fn build_auth_headers(cfg: &CloudSyncBackendConfig) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    match cfg.auth_type.trim().to_ascii_lowercase().as_str() {
        "basic" => {
            let encoded = BASE64.encode(format!("{}:{}", cfg.username, cfg.password));
            insert_header(&mut headers, AUTHORIZATION.as_str(), &format!("Basic {}", encoded))?;
        }
        "bearer" => {
            if !cfg.token.trim().is_empty() {
                insert_header(
                    &mut headers,
                    AUTHORIZATION.as_str(),
                    &format!("Bearer {}", cfg.token.trim()),
                )?;
            }
        }
        "none" => {}
        _ => {
            if !cfg.username.trim().is_empty() || !cfg.password.is_empty() {
                let encoded = BASE64.encode(format!("{}:{}", cfg.username, cfg.password));
                insert_header(&mut headers, AUTHORIZATION.as_str(), &format!("Basic {}", encoded))?;
            } else if !cfg.token.trim().is_empty() {
                insert_header(
                    &mut headers,
                    AUTHORIZATION.as_str(),
                    &format!("Bearer {}", cfg.token.trim()),
                )?;
            }
        }
    }
    for (k, v) in &cfg.custom_headers {
        let k_trim = k.trim();
        if !k_trim.is_empty() {
            insert_header(&mut headers, k_trim, v.trim())?;
        }
    }
    Ok(headers)
}

fn build_metadata_json(
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
    uploaded_at: &str,
    blob_path: &str,
) -> Value {
    json!({
        "app": "AITerminal",
        "schemaVersion": 1,
        "namespace": validate_namespace(&cfg.namespace).unwrap_or_else(|_| "default".to_string()),
        "revision": payload.revision,
        "deviceId": payload.device_id,
        "encrypted": payload.encrypted,
        "uploadedAt": uploaded_at,
        "sizeBytes": payload.content.len() as u64,
        "blobPath": blob_path,
        "summary": payload.summary,
    })
}

fn parse_remote_metadata(val: Value, fallback_etag: Option<String>) -> RemoteMetadata {
    RemoteMetadata {
        exists: true,
        revision: val
            .get("revision")
            .and_then(Value::as_str)
            .map(str::to_string),
        etag: fallback_etag.or_else(|| {
            val.get("etag")
                .and_then(Value::as_str)
                .map(str::to_string)
        }),
        uploaded_at: val
            .get("uploadedAt")
            .and_then(Value::as_str)
            .map(str::to_string),
        device_id: val
            .get("deviceId")
            .and_then(Value::as_str)
            .map(str::to_string),
        encrypted: val
            .get("encrypted")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        size_bytes: val.get("sizeBytes").and_then(Value::as_u64),
        blob_path: val
            .get("blobPath")
            .or_else(|| val.get("blobKey"))
            .and_then(Value::as_str)
            .map(str::to_string),
        summary: val.get("summary").cloned(),
    }
}

fn require_backend_type(cfg: &CloudSyncBackendConfig) -> Result<CloudBackendType, String> {
    cfg.backend_type
        .ok_or_else(|| "Cloud sync backend type is not selected".to_string())
}

// ==================== 1. WebDAV ====================

fn webdav_namespace_url(cfg: &CloudSyncBackendConfig) -> Result<String, String> {
    let endpoint = trim_trailing_slash(&cfg.endpoint);
    if endpoint.is_empty() {
        return Err("WebDAV endpoint URL is required".to_string());
    }
    let ns = validate_namespace(&cfg.namespace)?;
    Ok(join_url(&endpoint, &encode_path_segments(&ns)))
}

async fn webdav_ensure_namespace(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<(), String> {
    let base = trim_trailing_slash(&cfg.endpoint);
    let ns = validate_namespace(&cfg.namespace)?;
    let headers = build_auth_headers(cfg)?;
    let mut current = base;
    let mkcol = Method::from_bytes(b"MKCOL")
        .map_err(|e| format!("Failed to construct MKCOL HTTP method: {}", e))?;
    let propfind = Method::from_bytes(b"PROPFIND")
        .map_err(|e| format!("Failed to construct PROPFIND HTTP method: {}", e))?;

    for seg in ns.split('/').filter(|s| !s.is_empty()) {
        current = join_url(&current, &encode_component(seg));
        let resp = client
            .request(mkcol.clone(), &current)
            .headers(headers.clone())
            .send()
            .await
            .map_err(|e| format!("WebDAV MKCOL failed: {}", e))?;
        if matches!(resp.status().as_u16(), 200 | 201 | 204 | 301 | 405) {
            continue;
        }
        if resp.status() == StatusCode::CONFLICT {
            let mut pf_headers = headers.clone();
            let _ = insert_header(&mut pf_headers, "Depth", "0");
            let check = client
                .request(propfind.clone(), &current)
                .headers(pf_headers)
                .send()
                .await;
            if let Ok(r) = check {
                if matches!(r.status().as_u16(), 200 | 207 | 301 | 405) {
                    continue;
                }
            }
        }
        return Err(format!(
            "Failed to prepare WebDAV folder '{}' (HTTP {})",
            current,
            resp.status().as_u16()
        ));
    }
    Ok(())
}

async fn webdav_fetch_metadata(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let ns_url = webdav_namespace_url(cfg)?;
    let url = join_url(&ns_url, "latest.json");
    let resp = client
        .get(&url)
        .headers(build_auth_headers(cfg)?)
        .send()
        .await
        .map_err(|e| format!("WebDAV connection error: {}", e))?;
    if matches!(resp.status(), StatusCode::NOT_FOUND | StatusCode::CONFLICT) {
        return Ok(RemoteMetadata::default());
    }
    if !resp.status().is_success() {
        return Err(format!(
            "WebDAV metadata request failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid WebDAV metadata JSON: {}", e))?;
    let mut meta = parse_remote_metadata(val, etag);
    meta.blob_path.get_or_insert_with(|| "latest.aiterm".to_string());
    Ok(meta)
}

async fn webdav_upload(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    webdav_ensure_namespace(client, cfg).await?;
    let ns_url = webdav_namespace_url(cfg)?;
    let blob_name = "latest.aiterm";
    let uploaded_at = Utc::now().to_rfc3339();

    let mut blob_headers = build_auth_headers(cfg)?;
    insert_header(&mut blob_headers, CONTENT_TYPE.as_str(), SNAPSHOT_CONTENT_TYPE)?;
    let blob_resp = client
        .put(join_url(&ns_url, blob_name))
        .headers(blob_headers)
        .body(payload.content.as_bytes().to_vec())
        .send()
        .await
        .map_err(|e| format!("WebDAV upload error: {}", e))?;
    if !blob_resp.status().is_success() {
        return Err(format!(
            "Failed to upload WebDAV snapshot (HTTP {})",
            blob_resp.status().as_u16()
        ));
    }

    let meta_json = build_metadata_json(cfg, payload, &uploaded_at, blob_name);
    let mut meta_headers = build_auth_headers(cfg)?;
    insert_header(&mut meta_headers, CONTENT_TYPE.as_str(), "application/json")?;
    if !payload.force.unwrap_or(false) {
        if let Some(prev) = payload.previous_etag.as_deref().filter(|s| !s.is_empty()) {
            insert_header(&mut meta_headers, "If-Match", prev)?;
        }
    }
    let meta_resp = client
        .put(join_url(&ns_url, "latest.json"))
        .headers(meta_headers)
        .body(serde_json::to_vec_pretty(&meta_json).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|e| format!("WebDAV metadata upload error: {}", e))?;
    if meta_resp.status() == StatusCode::PRECONDITION_FAILED {
        return Err("etag_conflict: Remote WebDAV snapshot changed before upload".to_string());
    }
    if !meta_resp.status().is_success() {
        return Err(format!(
            "Failed to upload WebDAV metadata (HTTP {})",
            meta_resp.status().as_u16()
        ));
    }
    let etag = meta_resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| Some(payload.revision.clone()));
    Ok(CloudWriteResult {
        revision: payload.revision.clone(),
        etag,
        uploaded_at,
    })
}

async fn webdav_download(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let meta = webdav_fetch_metadata(client, cfg).await?;
    if !meta.exists {
        return Err("remote_not_found: No WebDAV snapshot found".to_string());
    }
    let ns_url = webdav_namespace_url(cfg)?;
    let blob_path = meta.blob_path.as_deref().unwrap_or("latest.aiterm");
    let resp = client
        .get(join_url(&ns_url, blob_path))
        .headers(build_auth_headers(cfg)?)
        .send()
        .await
        .map_err(|e| format!("WebDAV download error: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Failed to download WebDAV snapshot (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let content = resp.text().await.map_err(|e| e.to_string())?;
    Ok(CloudDownloadResult {
        content,
        metadata: meta,
    })
}

// ==================== 2. S3-Compatible & Alibaba Cloud OSS ====================

fn oss_service_name(host: &str) -> Option<&str> {
    host.strip_prefix("s3.")
        .unwrap_or(host)
        .strip_suffix(".aliyuncs.com")
        .filter(|svc| svc.starts_with("oss-") && !svc.contains('.'))
}

pub fn join_s3_object_url(endpoint: &str, bucket: &str, key: &str) -> Result<Url, String> {
    let mut url = Url::parse(endpoint.trim())
        .map_err(|e| format!("Invalid S3 endpoint URL '{}': {}", endpoint, e))?;
    let host = url.host_str().unwrap_or_default().to_string();
    let bucket_prefix = format!("{}.", bucket);
    let oss_svc = oss_service_name(&host)
        .or_else(|| host.strip_prefix(&bucket_prefix).and_then(oss_service_name))
        .map(str::to_string);

    let bucket_path = if let Some(service) = oss_svc {
        // Alibaba Cloud OSS requires virtual-hosted style S3 endpoint: <bucket>.s3.<oss-service>.aliyuncs.com
        let normalized_host = format!("{}.s3.{}.aliyuncs.com", bucket, service);
        url.set_host(Some(&normalized_host))
            .map_err(|_| "Failed to normalize Alibaba Cloud OSS S3 host".to_string())?;
        String::new()
    } else {
        encode_component(bucket)
    };

    let base_path = trim_slashes(url.path());
    let encoded_key = encode_path_segments(key);
    let combined = [base_path.as_str(), bucket_path.as_str(), encoded_key.as_str()]
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    url.set_path(&format!("/{}", combined));
    Ok(url)
}

fn s3_host_header(url: &Url) -> String {
    match (url.host_str(), url.port()) {
        (Some(h), Some(p)) => format!("{}:{}", h, p),
        (Some(h), None) => h.to_string(),
        _ => String::new(),
    }
}

fn hmac_sha256_bytes(key: &[u8], msg: &[u8]) -> Result<Vec<u8>, String> {
    let mut mac = HmacSha256::new_from_slice(key).map_err(|e| e.to_string())?;
    mac.update(msg);
    Ok(mac.finalize().into_bytes().to_vec())
}

fn sign_s3_request(
    method: &str,
    url: &Url,
    region: &str,
    access_key: &str,
    secret_key: &str,
    session_token: &str,
    mut headers: HeaderMap,
    body: &[u8],
) -> Result<HeaderMap, String> {
    let payload_hash = sha256_hex(body);
    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();

    insert_header(&mut headers, "x-amz-content-sha256", &payload_hash)?;
    insert_header(&mut headers, "x-amz-date", &amz_date)?;
    if !session_token.trim().is_empty() {
        insert_header(&mut headers, "x-amz-security-token", session_token.trim())?;
    }

    let mut entries: Vec<(String, String)> = Vec::new();
    for (name, value) in &headers {
        let v = value
            .to_str()
            .map_err(|e| e.to_string())?
            .trim()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        entries.push((name.as_str().to_ascii_lowercase(), v));
    }
    entries.push(("host".to_string(), s3_host_header(url)));
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let canonical_headers = entries
        .iter()
        .map(|(k, v)| format!("{}:{}", k, v))
        .collect::<Vec<_>>()
        .join("\n");
    let signed_headers = entries
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(";");

    let canonical_uri = if url.path().is_empty() {
        "/".to_string()
    } else {
        url.path().to_string()
    };
    let mut q_pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    q_pairs.sort();
    let canonical_query = q_pairs
        .into_iter()
        .map(|(k, v)| format!("{}={}", encode_component(&k), encode_component(&v)))
        .collect::<Vec<_>>()
        .join("&");

    let canonical_request = [
        method.to_ascii_uppercase(),
        canonical_uri,
        canonical_query,
        format!("{}\n", canonical_headers),
        signed_headers.clone(),
        payload_hash,
    ]
    .join("\n");

    let credential_scope = format!("{}/{}/s3/aws4_request", date_stamp, region);
    let string_to_sign = [
        "AWS4-HMAC-SHA256".to_string(),
        amz_date,
        credential_scope.clone(),
        sha256_hex(canonical_request.as_bytes()),
    ]
    .join("\n");

    let k_date = hmac_sha256_bytes(format!("AWS4{}", secret_key).as_bytes(), date_stamp.as_bytes())?;
    let k_region = hmac_sha256_bytes(&k_date, region.as_bytes())?;
    let k_service = hmac_sha256_bytes(&k_region, b"s3")?;
    let k_signing = hmac_sha256_bytes(&k_service, b"aws4_request")?;
    let sig_bytes = hmac_sha256_bytes(&k_signing, string_to_sign.as_bytes())?;
    let signature: String = sig_bytes.iter().map(|b| format!("{:02x}", b)).collect();

    let auth = format!(
        "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
        access_key, credential_scope, signed_headers, signature
    );
    insert_header(&mut headers, AUTHORIZATION.as_str(), &auth)?;
    Ok(headers)
}

fn validate_s3_cfg(cfg: &CloudSyncBackendConfig) -> Result<String, String> {
    if cfg.endpoint.trim().is_empty() {
        return Err("S3 endpoint URL is required".to_string());
    }
    if cfg.s3_bucket.trim().is_empty() {
        return Err("S3 bucket name is required".to_string());
    }
    if cfg.s3_access_key_id.trim().is_empty() || cfg.s3_secret_access_key.trim().is_empty() {
        return Err("S3 Access Key ID and Secret Access Key are required".to_string());
    }
    let region = if cfg.s3_region.trim().is_empty() {
        "us-east-1".to_string()
    } else {
        cfg.s3_region.trim().to_string()
    };
    Ok(region)
}

fn s3_object_key(cfg: &CloudSyncBackendConfig, filename: &str) -> Result<String, String> {
    let ns = validate_namespace(&cfg.namespace)?;
    Ok(format!("{}/{}", ns, filename.trim_start_matches('/')))
}

async fn s3_send(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    method: Method,
    key: &str,
    headers: HeaderMap,
    body: Vec<u8>,
) -> Result<reqwest::Response, String> {
    let region = validate_s3_cfg(cfg)?;
    let url = join_s3_object_url(&cfg.endpoint, cfg.s3_bucket.trim(), key)?;
    let signed = sign_s3_request(
        method.as_str(),
        &url,
        &region,
        cfg.s3_access_key_id.trim(),
        cfg.s3_secret_access_key.trim(),
        cfg.s3_session_token.trim(),
        headers,
        &body,
    )?;
    let mut req = client.request(method, url).headers(signed);
    if !body.is_empty() {
        req = req.body(body);
    }
    req.send()
        .await
        .map_err(|e| format!("S3 request failed: {}", e))
}

async fn s3_fetch_metadata(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let key = s3_object_key(cfg, "latest.json")?;
    let resp = s3_send(client, cfg, Method::GET, &key, HeaderMap::new(), Vec::new()).await?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(RemoteMetadata::default());
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "S3 metadata fetch failed (HTTP {}): {}",
            status,
            text.chars().take(240).collect::<String>()
        ));
    }
    let etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid S3 metadata JSON: {}", e))?;
    let mut meta = parse_remote_metadata(val, etag);
    if meta.blob_path.is_none() {
        meta.blob_path = Some(s3_object_key(cfg, "latest.aiterm")?);
    }
    Ok(meta)
}

async fn s3_upload(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    let uploaded_at = Utc::now().to_rfc3339();
    let blob_key = s3_object_key(cfg, "latest.aiterm")?;
    let mut blob_headers = HeaderMap::new();
    insert_header(&mut blob_headers, CONTENT_TYPE.as_str(), SNAPSHOT_CONTENT_TYPE)?;
    let blob_resp = s3_send(
        client,
        cfg,
        Method::PUT,
        &blob_key,
        blob_headers,
        payload.content.as_bytes().to_vec(),
    )
    .await?;
    if !blob_resp.status().is_success() {
        let status = blob_resp.status().as_u16();
        let text = blob_resp.text().await.unwrap_or_default();
        return Err(format!(
            "S3 snapshot upload failed (HTTP {}): {}",
            status,
            text.chars().take(240).collect::<String>()
        ));
    }

    let meta_key = s3_object_key(cfg, "latest.json")?;
    let meta_json = build_metadata_json(cfg, payload, &uploaded_at, &blob_key);
    let mut meta_headers = HeaderMap::new();
    insert_header(&mut meta_headers, CONTENT_TYPE.as_str(), "application/json")?;
    if !payload.force.unwrap_or(false) {
        if let Some(prev) = payload.previous_etag.as_deref().filter(|s| !s.is_empty()) {
            insert_header(&mut meta_headers, "If-Match", prev)?;
        }
    }
    let meta_resp = s3_send(
        client,
        cfg,
        Method::PUT,
        &meta_key,
        meta_headers,
        serde_json::to_vec_pretty(&meta_json).map_err(|e| e.to_string())?,
    )
    .await?;
    if meta_resp.status() == StatusCode::PRECONDITION_FAILED {
        return Err("etag_conflict: Remote S3 snapshot changed before upload".to_string());
    }
    if !meta_resp.status().is_success() {
        return Err(format!(
            "S3 metadata upload failed (HTTP {})",
            meta_resp.status().as_u16()
        ));
    }
    let etag = meta_resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| Some(payload.revision.clone()));
    Ok(CloudWriteResult {
        revision: payload.revision.clone(),
        etag,
        uploaded_at,
    })
}

async fn s3_download(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let meta = s3_fetch_metadata(client, cfg).await?;
    if !meta.exists {
        return Err("remote_not_found: No S3 snapshot found".to_string());
    }
    let blob_key = meta
        .blob_path
        .clone()
        .unwrap_or_else(|| s3_object_key(cfg, "latest.aiterm").unwrap_or_default());
    let resp = s3_send(client, cfg, Method::GET, &blob_key, HeaderMap::new(), Vec::new()).await?;
    if !resp.status().is_success() {
        return Err(format!(
            "Failed to download S3 snapshot (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let content = resp.text().await.map_err(|e| e.to_string())?;
    Ok(CloudDownloadResult {
        content,
        metadata: meta,
    })
}

// ==================== 3. Git Repository (GitHub / Gitea / GHE Contents API) ====================

pub fn parse_git_repo_owner_name(raw: &str) -> Result<(String, String), String> {
    let input = raw.trim().trim_end_matches(".git");
    if input.is_empty() {
        return Err("Git repository (owner/repo) is required".to_string());
    }
    let normalized = input.strip_prefix("github:").unwrap_or(input);
    let path_str = if normalized.starts_with("http://") || normalized.starts_with("https://") {
        let u = Url::parse(normalized).map_err(|e| format!("Invalid Git repository URL: {}", e))?;
        trim_slashes(u.path())
    } else if normalized
        .split('/')
        .next()
        .is_some_and(|h| h.contains('.'))
    {
        let u = Url::parse(&format!("https://{}", normalized))
            .map_err(|e| format!("Invalid Git repository path: {}", e))?;
        trim_slashes(u.path())
    } else {
        trim_slashes(normalized)
    };
    let parts: Vec<&str> = path_str.split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() != 2 {
        return Err("Git repository must be in 'owner/repo' format".to_string());
    }
    Ok((parts[0].to_string(), parts[1].to_string()))
}

fn git_branch(cfg: &CloudSyncBackendConfig) -> String {
    if cfg.git_branch.trim().is_empty() {
        "main".to_string()
    } else {
        cfg.git_branch.trim().to_string()
    }
}

fn git_contents_url(
    cfg: &CloudSyncBackendConfig,
    path: &str,
    include_ref: bool,
) -> Result<String, String> {
    let (owner, repo) = parse_git_repo_owner_name(&cfg.git_repository)?;
    let api = if cfg.endpoint.trim().is_empty() {
        DEFAULT_GITHUB_API.to_string()
    } else {
        trim_trailing_slash(&cfg.endpoint)
    };
    let mut url = format!(
        "{}/repos/{}/{}/contents/{}",
        api,
        encode_component(&owner),
        encode_component(&repo),
        encode_path_segments(path)
    );
    if include_ref {
        url.push_str(&format!("?ref={}", encode_component(&git_branch(cfg))));
    }
    Ok(url)
}

fn git_headers(cfg: &CloudSyncBackendConfig, accept: &str) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    insert_header(&mut headers, ACCEPT.as_str(), accept)?;
    insert_header(&mut headers, "X-GitHub-Api-Version", GITHUB_API_VERSION)?;
    if !cfg.token.trim().is_empty() {
        insert_header(
            &mut headers,
            AUTHORIZATION.as_str(),
            &format!("Bearer {}", cfg.token.trim()),
        )?;
    }
    Ok(headers)
}

async fn git_get_file_sha(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    path: &str,
) -> Result<Option<(String, Vec<u8>)>, String> {
    let url = git_contents_url(cfg, path, true)?;
    let resp = client
        .get(&url)
        .headers(git_headers(cfg, "application/vnd.github.object+json")?)
        .send()
        .await
        .map_err(|e| format!("Git API request failed: {}", e))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!(
            "Git API fetch failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let val: Value = resp.json().await.map_err(|e| e.to_string())?;
    let sha = val
        .get("sha")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let content_raw = val.get("content").and_then(Value::as_str).unwrap_or_default();
    let encoding = val.get("encoding").and_then(Value::as_str);
    let bytes = if encoding == Some("base64") {
        BASE64
            .decode(content_raw.replace(['\n', '\r'], ""))
            .map_err(|e| format!("Failed to decode Git base64 content: {}", e))?
    } else {
        content_raw.as_bytes().to_vec()
    };
    Ok(Some((sha, bytes)))
}

async fn git_put_file(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    path: &str,
    bytes: &[u8],
    sha: Option<&str>,
    message: &str,
) -> Result<Option<String>, String> {
    if cfg.token.trim().is_empty() {
        return Err("Git access token is required to upload".to_string());
    }
    let mut body = json!({
        "message": message,
        "content": BASE64.encode(bytes),
        "branch": git_branch(cfg),
    });
    if let Some(s) = sha.filter(|s| !s.is_empty()) {
        body["sha"] = Value::String(s.to_string());
    }
    let url = git_contents_url(cfg, path, false)?;
    let resp = client
        .put(&url)
        .headers(git_headers(cfg, "application/vnd.github+json")?)
        .header(CONTENT_TYPE, "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Git API upload failed: {}", e))?;
    let status = resp.status();
    let val: Value = resp.json().await.unwrap_or(Value::Null);
    if matches!(status.as_u16(), 409 | 422) {
        let msg = val
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Remote Git file changed during upload");
        return Err(format!("etag_conflict: {}", msg));
    }
    if !status.is_success() {
        let msg = val
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Failed to write Git file");
        return Err(format!("Git upload failed (HTTP {}): {}", status.as_u16(), msg));
    }
    Ok(val
        .get("content")
        .and_then(|c| c.get("sha"))
        .and_then(Value::as_str)
        .map(str::to_string))
}

async fn git_fetch_metadata(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let ns = validate_namespace(&cfg.namespace)?;
    let meta_path = format!("{}/latest.json", ns);
    let Some((sha, bytes)) = git_get_file_sha(client, cfg, &meta_path).await? else {
        return Ok(RemoteMetadata::default());
    };
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Invalid Git metadata JSON: {}", e))?;
    let mut meta = parse_remote_metadata(val, Some(sha));
    meta.blob_path
        .get_or_insert_with(|| format!("{}/latest.aiterm", ns));
    Ok(meta)
}

async fn git_upload(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    let ns = validate_namespace(&cfg.namespace)?;
    let blob_path = format!("{}/latest.aiterm", ns);
    let meta_path = format!("{}/latest.json", ns);
    let uploaded_at = Utc::now().to_rfc3339();

    let existing_blob_sha = git_get_file_sha(client, cfg, &blob_path)
        .await?
        .map(|(s, _)| s);
    git_put_file(
        client,
        cfg,
        &blob_path,
        payload.content.as_bytes(),
        existing_blob_sha.as_deref(),
        &format!("[AITerminal Cloud Sync] snapshot {}", payload.revision),
    )
    .await?;

    let meta_sha = if payload.force.unwrap_or(false) {
        git_get_file_sha(client, cfg, &meta_path)
            .await?
            .map(|(s, _)| s)
    } else if payload.previous_etag.is_some() {
        payload.previous_etag.clone()
    } else {
        git_get_file_sha(client, cfg, &meta_path)
            .await?
            .map(|(s, _)| s)
    };

    let meta_json = build_metadata_json(cfg, payload, &uploaded_at, &blob_path);
    let new_sha = git_put_file(
        client,
        cfg,
        &meta_path,
        &serde_json::to_vec_pretty(&meta_json).map_err(|e| e.to_string())?,
        meta_sha.as_deref(),
        &format!("[AITerminal Cloud Sync] metadata {}", payload.revision),
    )
    .await?;

    Ok(CloudWriteResult {
        revision: payload.revision.clone(),
        etag: new_sha,
        uploaded_at,
    })
}

async fn git_download(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let meta = git_fetch_metadata(client, cfg).await?;
    if !meta.exists {
        return Err("remote_not_found: No Git snapshot found".to_string());
    }
    let ns = validate_namespace(&cfg.namespace)?;
    let blob_path = meta
        .blob_path
        .clone()
        .unwrap_or_else(|| format!("{}/latest.aiterm", ns));
    let url = git_contents_url(cfg, &blob_path, true)?;
    let resp = client
        .get(&url)
        .headers(git_headers(cfg, "application/vnd.github.raw+json")?)
        .send()
        .await
        .map_err(|e| format!("Git download failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Failed to download Git snapshot (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let content = resp.text().await.map_err(|e| e.to_string())?;
    Ok(CloudDownloadResult {
        content,
        metadata: meta,
    })
}

// ==================== 4. GitHub Gist ====================

fn gist_safe_component(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn gist_filenames(cfg: &CloudSyncBackendConfig) -> (String, String) {
    let ns = gist_safe_component(&validate_namespace(&cfg.namespace).unwrap_or_else(|_| "default".into()));
    (
        format!("aiterminal-{}-latest.json", ns),
        format!("aiterminal-{}-latest.aiterm.txt", ns),
    )
}

fn gist_headers(token: &str) -> Result<HeaderMap, String> {
    if token.trim().is_empty() {
        return Err("GitHub Personal Access Token (gist scope) is required".to_string());
    }
    let mut headers = HeaderMap::new();
    insert_header(&mut headers, ACCEPT.as_str(), "application/vnd.github+json")?;
    insert_header(&mut headers, "X-GitHub-Api-Version", GITHUB_API_VERSION)?;
    insert_header(
        &mut headers,
        AUTHORIZATION.as_str(),
        &format!("Bearer {}", token.trim()),
    )?;
    Ok(headers)
}

fn gist_revision_id(val: &Value) -> Option<String> {
    val.get("history")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|h| h.get("version"))
        .and_then(Value::as_str)
        .or_else(|| val.get("updated_at").and_then(Value::as_str))
        .map(str::to_string)
}

async fn gist_fetch_value(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<Option<Value>, String> {
    let gist_id = cfg.gist_id.trim();
    if gist_id.is_empty() {
        return Err("GitHub Gist ID is required (or click Create Private Gist)".to_string());
    }
    let url = format!("{}/gists/{}", DEFAULT_GITHUB_API, encode_component(gist_id));
    let resp = client
        .get(&url)
        .headers(gist_headers(&cfg.token)?)
        .send()
        .await
        .map_err(|e| format!("GitHub Gist fetch failed: {}", e))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!(
            "GitHub Gist request failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    resp.json::<Value>().await.map(Some).map_err(|e| e.to_string())
}

async fn gist_read_file_text(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    gist: &Value,
    filename: &str,
) -> Result<Option<String>, String> {
    let Some(file) = gist
        .get("files")
        .and_then(Value::as_object)
        .and_then(|m| m.get(filename))
    else {
        return Ok(None);
    };
    let truncated = file
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let raw = if !truncated {
        file.get("content")
            .and_then(Value::as_str)
            .map(str::to_string)
    } else {
        None
    };
    let text = match raw {
        Some(t) => t,
        None => {
            let raw_url = file
                .get("raw_url")
                .and_then(Value::as_str)
                .ok_or_else(|| "GitHub Gist file truncated without raw_url".to_string())?;
            let resp = client
                .get(raw_url)
                .headers(gist_headers(&cfg.token)?)
                .send()
                .await
                .map_err(|e| format!("Failed to fetch Gist raw file: {}", e))?;
            if !resp.status().is_success() {
                return Err(format!(
                    "Failed to fetch Gist raw file (HTTP {})",
                    resp.status().as_u16()
                ));
            }
            resp.text().await.map_err(|e| e.to_string())?
        }
    };
    if let Some(b64) = text.strip_prefix(GIST_BLOB_PREFIX) {
        let decoded = BASE64
            .decode(b64.trim())
            .map_err(|e| format!("Failed to decode Gist blob: {}", e))?;
        Ok(Some(String::from_utf8_lossy(&decoded).into_owned()))
    } else {
        Ok(Some(text))
    }
}

async fn gist_fetch_metadata(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let Some(gist) = gist_fetch_value(client, cfg).await? else {
        return Ok(RemoteMetadata::default());
    };
    let (meta_file, blob_file) = gist_filenames(cfg);
    let Some(meta_text) = gist_read_file_text(client, cfg, &gist, &meta_file).await? else {
        return Ok(RemoteMetadata::default());
    };
    let val: Value = serde_json::from_str(&meta_text)
        .map_err(|e| format!("Invalid Gist metadata JSON: {}", e))?;
    let mut meta = parse_remote_metadata(val, gist_revision_id(&gist));
    meta.blob_path.get_or_insert(blob_file);
    Ok(meta)
}

async fn gist_upload(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    let current = gist_fetch_value(client, cfg).await?;
    if !payload.force.unwrap_or(false) {
        if let (Some(expected), Some(gist)) = (payload.previous_etag.as_deref(), current.as_ref()) {
            if gist_revision_id(gist).as_deref() != Some(expected) {
                return Err("etag_conflict: GitHub Gist changed before upload".to_string());
            }
        }
    }
    let (meta_file, blob_file) = gist_filenames(cfg);
    let uploaded_at = Utc::now().to_rfc3339();
    let meta_json = build_metadata_json(cfg, payload, &uploaded_at, &blob_file);
    let encoded_blob = format!("{}{}", GIST_BLOB_PREFIX, BASE64.encode(payload.content.as_bytes()));

    let url = format!(
        "{}/gists/{}",
        DEFAULT_GITHUB_API,
        encode_component(cfg.gist_id.trim())
    );
    let resp = client
        .patch(&url)
        .headers(gist_headers(&cfg.token)?)
        .header(CONTENT_TYPE, "application/json")
        .json(&json!({
            "files": {
                blob_file: { "content": encoded_blob },
                meta_file: { "content": serde_json::to_string_pretty(&meta_json).map_err(|e| e.to_string())? }
            }
        }))
        .send()
        .await
        .map_err(|e| format!("GitHub Gist upload failed: {}", e))?;
    let status = resp.status();
    let val: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let msg = val
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Failed to update GitHub Gist");
        return Err(format!("GitHub Gist error (HTTP {}): {}", status.as_u16(), msg));
    }
    Ok(CloudWriteResult {
        revision: payload.revision.clone(),
        etag: gist_revision_id(&val),
        uploaded_at,
    })
}

async fn gist_download(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let Some(gist) = gist_fetch_value(client, cfg).await? else {
        return Err("remote_not_found: GitHub Gist not found".to_string());
    };
    let (meta_file, blob_file) = gist_filenames(cfg);
    let Some(meta_text) = gist_read_file_text(client, cfg, &gist, &meta_file).await? else {
        return Err("remote_not_found: No AITerminal snapshot found in this Gist".to_string());
    };
    let val: Value = serde_json::from_str(&meta_text).map_err(|e| e.to_string())?;
    let meta = parse_remote_metadata(val, gist_revision_id(&gist));
    let target_blob = meta.blob_path.as_deref().unwrap_or(&blob_file);
    let Some(content) = gist_read_file_text(client, cfg, &gist, target_blob).await? else {
        return Err("remote_not_found: Snapshot payload missing in Gist".to_string());
    };
    Ok(CloudDownloadResult {
        content,
        metadata: meta,
    })
}

// ==================== 5. Dropbox ====================

fn dropbox_headers(cfg: &CloudSyncBackendConfig) -> Result<HeaderMap, String> {
    if cfg.token.trim().is_empty() {
        return Err("Dropbox access token is required".to_string());
    }
    let mut headers = HeaderMap::new();
    insert_header(
        &mut headers,
        AUTHORIZATION.as_str(),
        &format!("Bearer {}", cfg.token.trim()),
    )?;
    Ok(headers)
}

fn dropbox_paths(cfg: &CloudSyncBackendConfig) -> Result<(String, String, String), String> {
    let ns = validate_namespace(&cfg.namespace)?;
    let root = format!("/aiterminal-sync/{}", ns);
    Ok((
        root.clone(),
        format!("{}/latest.json", root),
        format!("{}/latest.aiterm", root),
    ))
}

async fn dropbox_ensure_folders(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    folder_path: &str,
) -> Result<(), String> {
    let mut current = String::new();
    for seg in trim_slashes(folder_path).split('/').filter(|s| !s.is_empty()) {
        current.push('/');
        current.push_str(seg);
        let resp = client
            .post(format!("{}/files/create_folder_v2", DROPBOX_API_BASE))
            .headers(dropbox_headers(cfg)?)
            .header(CONTENT_TYPE, "application/json")
            .json(&json!({ "path": current, "autorename": false }))
            .send()
            .await
            .map_err(|e| format!("Dropbox folder create failed: {}", e))?;
        if resp.status().is_success() || resp.status() == StatusCode::CONFLICT {
            continue;
        }
        return Err(format!(
            "Failed to create Dropbox folder '{}' (HTTP {})",
            current,
            resp.status().as_u16()
        ));
    }
    Ok(())
}

async fn dropbox_download_file(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    path: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    let arg = serde_json::to_string(&json!({ "path": path })).map_err(|e| e.to_string())?;
    let resp = client
        .post(format!("{}/files/download", DROPBOX_CONTENT_BASE))
        .headers(dropbox_headers(cfg)?)
        .header("Dropbox-API-Arg", arg)
        .send()
        .await
        .map_err(|e| format!("Dropbox download failed: {}", e))?;
    if resp.status() == StatusCode::CONFLICT {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!(
            "Dropbox download failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let rev = resp
        .headers()
        .get("Dropbox-API-Result")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|v| v.get("rev").and_then(Value::as_str).map(str::to_string));
    let text = resp.text().await.map_err(|e| e.to_string())?;
    Ok(Some((text, rev)))
}

async fn dropbox_upload_file(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    path: &str,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    let arg = serde_json::to_string(&json!({
        "path": path,
        "mode": "overwrite",
        "autorename": false,
        "mute": true,
        "strict_conflict": false
    }))
    .map_err(|e| e.to_string())?;
    let resp = client
        .post(format!("{}/files/upload", DROPBOX_CONTENT_BASE))
        .headers(dropbox_headers(cfg)?)
        .header(CONTENT_TYPE, "application/octet-stream")
        .header("Dropbox-API-Arg", arg)
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("Dropbox upload failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Dropbox upload failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let val: Value = resp.json().await.unwrap_or(Value::Null);
    Ok(val.get("rev").and_then(Value::as_str).map(str::to_string))
}

async fn dropbox_fetch_metadata(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let (_, meta_path, blob_path) = dropbox_paths(cfg)?;
    let Some((text, rev)) = dropbox_download_file(client, cfg, &meta_path).await? else {
        return Ok(RemoteMetadata::default());
    };
    let val: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut meta = parse_remote_metadata(val, rev);
    meta.blob_path.get_or_insert(blob_path);
    Ok(meta)
}

async fn dropbox_upload(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    let (ns_path, meta_path, blob_path) = dropbox_paths(cfg)?;
    if !payload.force.unwrap_or(false) {
        if let Some(expected) = payload.previous_etag.as_deref() {
            if let Some((_, Some(current_rev))) =
                dropbox_download_file(client, cfg, &meta_path).await?
            {
                if current_rev != expected {
                    return Err("etag_conflict: Remote Dropbox snapshot changed before upload".to_string());
                }
            }
        }
    }
    dropbox_ensure_folders(client, cfg, &ns_path).await?;
    let uploaded_at = Utc::now().to_rfc3339();
    dropbox_upload_file(client, cfg, &blob_path, payload.content.as_bytes().to_vec()).await?;
    let meta_json = build_metadata_json(cfg, payload, &uploaded_at, &blob_path);
    let rev = dropbox_upload_file(
        client,
        cfg,
        &meta_path,
        serde_json::to_vec_pretty(&meta_json).map_err(|e| e.to_string())?,
    )
    .await?;
    Ok(CloudWriteResult {
        revision: payload.revision.clone(),
        etag: rev,
        uploaded_at,
    })
}

async fn dropbox_download(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let meta = dropbox_fetch_metadata(client, cfg).await?;
    if !meta.exists {
        return Err("remote_not_found: No Dropbox snapshot found".to_string());
    }
    let (_, _, default_blob) = dropbox_paths(cfg)?;
    let target = meta.blob_path.as_deref().unwrap_or(&default_blob);
    let Some((content, _)) = dropbox_download_file(client, cfg, target).await? else {
        return Err("remote_not_found: Dropbox snapshot file missing".to_string());
    };
    Ok(CloudDownloadResult {
        content,
        metadata: meta,
    })
}

// ==================== 6. OneDrive (Microsoft Graph AppRoot) ====================

fn onedrive_headers(cfg: &CloudSyncBackendConfig) -> Result<HeaderMap, String> {
    if cfg.token.trim().is_empty() {
        return Err("OneDrive OAuth access token is required".to_string());
    }
    let mut headers = HeaderMap::new();
    insert_header(
        &mut headers,
        AUTHORIZATION.as_str(),
        &format!("Bearer {}", cfg.token.trim()),
    )?;
    Ok(headers)
}

fn onedrive_item_url(rel_path: &str) -> String {
    format!(
        "{}/me/drive/special/approot:/{}:",
        MICROSOFT_GRAPH_BASE,
        encode_path_segments(rel_path)
    )
}

fn onedrive_content_url(rel_path: &str) -> String {
    format!(
        "{}/me/drive/special/approot:/{}:/content",
        MICROSOFT_GRAPH_BASE,
        encode_path_segments(rel_path)
    )
}

async fn onedrive_read_object(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    rel_path: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    let meta_resp = client
        .get(onedrive_item_url(rel_path))
        .headers(onedrive_headers(cfg)?)
        .send()
        .await
        .map_err(|e| format!("OneDrive metadata error: {}", e))?;
    if meta_resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !meta_resp.status().is_success() {
        return Err(format!(
            "OneDrive item fetch failed (HTTP {})",
            meta_resp.status().as_u16()
        ));
    }
    let item: Value = meta_resp.json().await.unwrap_or(Value::Null);
    let etag = item.get("eTag").and_then(Value::as_str).map(str::to_string);

    let content_resp = client
        .get(onedrive_content_url(rel_path))
        .headers(onedrive_headers(cfg)?)
        .send()
        .await
        .map_err(|e| format!("OneDrive download error: {}", e))?;
    if content_resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !content_resp.status().is_success() {
        return Err(format!(
            "OneDrive download failed (HTTP {})",
            content_resp.status().as_u16()
        ));
    }
    let text = content_resp.text().await.map_err(|e| e.to_string())?;
    Ok(Some((text, etag)))
}

async fn onedrive_write_object(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    rel_path: &str,
    bytes: Vec<u8>,
    content_type: &str,
    expected_etag: Option<&str>,
) -> Result<Option<String>, String> {
    // Initialize AppRoot first
    let root_resp = client
        .get(format!("{}/me/drive/special/approot", MICROSOFT_GRAPH_BASE))
        .headers(onedrive_headers(cfg)?)
        .send()
        .await
        .map_err(|e| format!("OneDrive approot init failed: {}", e))?;
    if !root_resp.status().is_success() {
        return Err(format!(
            "Failed to access OneDrive App Folder (HTTP {})",
            root_resp.status().as_u16()
        ));
    }

    let mut headers = onedrive_headers(cfg)?;
    insert_header(&mut headers, CONTENT_TYPE.as_str(), content_type)?;
    if let Some(etag) = expected_etag.filter(|s| !s.is_empty()) {
        insert_header(&mut headers, "If-Match", etag)?;
    }

    let resp = client
        .put(onedrive_content_url(rel_path))
        .headers(headers)
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("OneDrive upload failed: {}", e))?;
    if resp.status() == StatusCode::PRECONDITION_FAILED {
        return Err("etag_conflict: Remote OneDrive snapshot changed before upload".to_string());
    }
    if !resp.status().is_success() {
        return Err(format!(
            "OneDrive upload failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let val: Value = resp.json().await.unwrap_or(Value::Null);
    Ok(val.get("eTag").and_then(Value::as_str).map(str::to_string))
}

async fn onedrive_fetch_metadata(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let ns = validate_namespace(&cfg.namespace)?;
    let meta_path = format!("{}/latest.json", ns);
    let Some((text, etag)) = onedrive_read_object(client, cfg, &meta_path).await? else {
        return Ok(RemoteMetadata::default());
    };
    let val: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut meta = parse_remote_metadata(val, etag);
    meta.blob_path
        .get_or_insert_with(|| format!("{}/latest.aiterm", ns));
    Ok(meta)
}

async fn onedrive_upload(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    let ns = validate_namespace(&cfg.namespace)?;
    let blob_path = format!("{}/latest.aiterm", ns);
    let meta_path = format!("{}/latest.json", ns);
    let uploaded_at = Utc::now().to_rfc3339();

    onedrive_write_object(
        client,
        cfg,
        &blob_path,
        payload.content.as_bytes().to_vec(),
        SNAPSHOT_CONTENT_TYPE,
        None,
    )
    .await?;

    let meta_json = build_metadata_json(cfg, payload, &uploaded_at, &blob_path);
    let expected = if payload.force.unwrap_or(false) {
        None
    } else {
        payload.previous_etag.as_deref()
    };
    let etag = onedrive_write_object(
        client,
        cfg,
        &meta_path,
        serde_json::to_vec_pretty(&meta_json).map_err(|e| e.to_string())?,
        "application/json",
        expected,
    )
    .await?;
    Ok(CloudWriteResult {
        revision: payload.revision.clone(),
        etag,
        uploaded_at,
    })
}

async fn onedrive_download(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let meta = onedrive_fetch_metadata(client, cfg).await?;
    if !meta.exists {
        return Err("remote_not_found: No OneDrive snapshot found".to_string());
    }
    let ns = validate_namespace(&cfg.namespace)?;
    let target = meta
        .blob_path
        .clone()
        .unwrap_or_else(|| format!("{}/latest.aiterm", ns));
    let Some((content, _)) = onedrive_read_object(client, cfg, &target).await? else {
        return Err("remote_not_found: OneDrive snapshot payload missing".to_string());
    };
    Ok(CloudDownloadResult {
        content,
        metadata: meta,
    })
}

// ==================== 7. Google Drive (appDataFolder) ====================

fn google_drive_headers(cfg: &CloudSyncBackendConfig) -> Result<HeaderMap, String> {
    if cfg.token.trim().is_empty() {
        return Err("Google Drive OAuth access token (drive.appdata scope) is required".to_string());
    }
    let mut headers = HeaderMap::new();
    insert_header(
        &mut headers,
        AUTHORIZATION.as_str(),
        &format!("Bearer {}", cfg.token.trim()),
    )?;
    Ok(headers)
}

fn google_drive_object_names(cfg: &CloudSyncBackendConfig) -> (String, String) {
    let ns = gist_safe_component(&validate_namespace(&cfg.namespace).unwrap_or_else(|_| "default".into()));
    (
        format!("aiterminal__{}__latest.json", ns),
        format!("aiterminal__{}__latest.aiterm", ns),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GDriveFile {
    id: String,
    head_revision_id: Option<String>,
}

#[derive(Deserialize)]
struct GDriveList {
    #[serde(default)]
    files: Vec<GDriveFile>,
}

async fn gdrive_find_file(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    name: &str,
) -> Result<Option<GDriveFile>, String> {
    let safe_name = name.replace('\'', "\\'");
    let q = format!(
        "name = '{}' and 'appDataFolder' in parents and trashed = false",
        safe_name
    );
    let resp = client
        .get(format!("{}/files", GOOGLE_DRIVE_API_BASE))
        .headers(google_drive_headers(cfg)?)
        .query(&[
            ("spaces", "appDataFolder"),
            ("fields", "files(id,name,headRevisionId,modifiedTime)"),
            ("pageSize", "10"),
            ("q", &q),
        ])
        .send()
        .await
        .map_err(|e| format!("Google Drive list failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Google Drive API error (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let list: GDriveList = resp.json().await.map_err(|e| e.to_string())?;
    Ok(list.files.into_iter().next())
}

async fn gdrive_read_file(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    name: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    let Some(file) = gdrive_find_file(client, cfg, name).await? else {
        return Ok(None);
    };
    let resp = client
        .get(format!(
            "{}/files/{}?alt=media",
            GOOGLE_DRIVE_API_BASE,
            encode_component(&file.id)
        ))
        .headers(google_drive_headers(cfg)?)
        .send()
        .await
        .map_err(|e| format!("Google Drive download failed: {}", e))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!(
            "Google Drive download failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let text = resp.text().await.map_err(|e| e.to_string())?;
    Ok(Some((text, file.head_revision_id)))
}

async fn gdrive_write_file(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    name: &str,
    bytes: &[u8],
    content_type: &str,
    expected_etag: Option<&str>,
) -> Result<Option<String>, String> {
    let existing = gdrive_find_file(client, cfg, name).await?;
    if let Some(expected) = expected_etag.filter(|s| !s.is_empty()) {
        if existing
            .as_ref()
            .and_then(|f| f.head_revision_id.as_deref())
            != Some(expected)
        {
            return Err("etag_conflict: Remote Google Drive snapshot changed before upload".to_string());
        }
    }

    if let Some(file) = existing {
        let resp = client
            .patch(format!(
                "{}/files/{}?uploadType=media&fields=id,headRevisionId",
                GOOGLE_DRIVE_UPLOAD_BASE,
                encode_component(&file.id)
            ))
            .headers(google_drive_headers(cfg)?)
            .header(CONTENT_TYPE, content_type)
            .body(bytes.to_vec())
            .send()
            .await
            .map_err(|e| format!("Google Drive update failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Google Drive update failed (HTTP {})",
                resp.status().as_u16()
            ));
        }
        let updated: GDriveFile = resp.json().await.map_err(|e| e.to_string())?;
        Ok(updated.head_revision_id)
    } else {
        let boundary = format!("aiterminal-{}", &sha256_hex(name.as_bytes())[..16]);
        let meta = serde_json::to_vec(&json!({
            "name": name,
            "parents": ["appDataFolder"],
            "mimeType": content_type
        }))
        .map_err(|e| e.to_string())?;
        let mut body = Vec::with_capacity(meta.len() + bytes.len() + 256);
        body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
        body.extend_from_slice(b"Content-Type: application/json; charset=UTF-8\r\n\r\n");
        body.extend_from_slice(&meta);
        body.extend_from_slice(format!("\r\n--{}\r\n", boundary).as_bytes());
        body.extend_from_slice(format!("Content-Type: {}\r\n\r\n", content_type).as_bytes());
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{}--\r\n", boundary).as_bytes());

        let resp = client
            .post(format!(
                "{}/files?uploadType=multipart&fields=id,headRevisionId",
                GOOGLE_DRIVE_UPLOAD_BASE
            ))
            .headers(google_drive_headers(cfg)?)
            .header(
                CONTENT_TYPE,
                format!("multipart/related; boundary={}", boundary),
            )
            .body(body)
            .send()
            .await
            .map_err(|e| format!("Google Drive create failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Google Drive create failed (HTTP {})",
                resp.status().as_u16()
            ));
        }
        let created: GDriveFile = resp.json().await.map_err(|e| e.to_string())?;
        Ok(created.head_revision_id)
    }
}

async fn gdrive_fetch_metadata(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let (meta_name, blob_name) = google_drive_object_names(cfg);
    let Some((text, rev)) = gdrive_read_file(client, cfg, &meta_name).await? else {
        return Ok(RemoteMetadata::default());
    };
    let val: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut meta = parse_remote_metadata(val, rev);
    meta.blob_path.get_or_insert(blob_name);
    Ok(meta)
}

async fn gdrive_upload(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    let (meta_name, blob_name) = google_drive_object_names(cfg);
    let uploaded_at = Utc::now().to_rfc3339();

    gdrive_write_file(
        client,
        cfg,
        &blob_name,
        payload.content.as_bytes(),
        SNAPSHOT_CONTENT_TYPE,
        None,
    )
    .await?;

    let meta_json = build_metadata_json(cfg, payload, &uploaded_at, &blob_name);
    let expected = if payload.force.unwrap_or(false) {
        None
    } else {
        payload.previous_etag.as_deref()
    };
    let rev = gdrive_write_file(
        client,
        cfg,
        &meta_name,
        &serde_json::to_vec_pretty(&meta_json).map_err(|e| e.to_string())?,
        "application/json",
        expected,
    )
    .await?;
    Ok(CloudWriteResult {
        revision: payload.revision.clone(),
        etag: rev,
        uploaded_at,
    })
}

async fn gdrive_download(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let meta = gdrive_fetch_metadata(client, cfg).await?;
    if !meta.exists {
        return Err("remote_not_found: No Google Drive snapshot found".to_string());
    }
    let (_, default_blob) = google_drive_object_names(cfg);
    let target = meta.blob_path.as_deref().unwrap_or(&default_blob);
    let Some((content, _)) = gdrive_read_file(client, cfg, target).await? else {
        return Err("remote_not_found: Google Drive snapshot missing".to_string());
    };
    Ok(CloudDownloadResult {
        content,
        metadata: meta,
    })
}

// ==================== 8. HTTP JSON Endpoint ====================

fn http_json_url(cfg: &CloudSyncBackendConfig, suffix: &str) -> Result<String, String> {
    let base = trim_trailing_slash(&cfg.endpoint);
    if base.is_empty() {
        return Err("HTTP JSON endpoint URL is required".to_string());
    }
    let ns = validate_namespace(&cfg.namespace)?;
    Ok(join_url(
        &base,
        &format!("v1/namespaces/{}/{}", encode_component(&ns), suffix),
    ))
}

async fn http_json_fetch_metadata(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let url = http_json_url(cfg, "metadata")?;
    let resp = client
        .get(&url)
        .headers(build_auth_headers(cfg)?)
        .send()
        .await
        .map_err(|e| format!("HTTP JSON request failed: {}", e))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(RemoteMetadata::default());
    }
    if !resp.status().is_success() {
        return Err(format!(
            "HTTP JSON metadata failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid HTTP JSON metadata response: {}", e))?;
    Ok(parse_remote_metadata(val, etag))
}

async fn http_json_upload(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
    payload: &CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    let uploaded_at = Utc::now().to_rfc3339();
    let blob_url = http_json_url(cfg, "blob")?;
    let mut headers = build_auth_headers(cfg)?;
    insert_header(&mut headers, CONTENT_TYPE.as_str(), SNAPSHOT_CONTENT_TYPE)?;
    insert_header(&mut headers, "X-AITerminal-Revision", &payload.revision)?;
    insert_header(&mut headers, "X-AITerminal-Device-Id", &payload.device_id)?;
    if !payload.force.unwrap_or(false) {
        if let Some(prev) = payload.previous_etag.as_deref().filter(|s| !s.is_empty()) {
            insert_header(&mut headers, "If-Match", prev)?;
        }
    }

    let resp = client
        .put(&blob_url)
        .headers(headers)
        .body(payload.content.as_bytes().to_vec())
        .send()
        .await
        .map_err(|e| format!("HTTP JSON upload failed: {}", e))?;
    let status = resp.status();
    let resp_etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let val: Value = resp.json().await.unwrap_or(Value::Null);
    if status == StatusCode::PRECONDITION_FAILED {
        return Err("etag_conflict: Remote HTTP JSON snapshot changed before upload".to_string());
    }
    if !status.is_success() || val.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(format!("HTTP JSON upload failed (HTTP {})", status.as_u16()));
    }

    // Best-effort metadata update for servers that track metadata separately
    let meta_url = http_json_url(cfg, "metadata")?;
    let meta_json = build_metadata_json(cfg, payload, &uploaded_at, "blob");
    let mut meta_headers = build_auth_headers(cfg)?;
    insert_header(&mut meta_headers, CONTENT_TYPE.as_str(), "application/json")?;
    let _ = client
        .put(&meta_url)
        .headers(meta_headers)
        .json(&meta_json)
        .send()
        .await;

    let etag = val
        .get("etag")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or(resp_etag)
        .or_else(|| Some(payload.revision.clone()));
    Ok(CloudWriteResult {
        revision: payload.revision.clone(),
        etag,
        uploaded_at,
    })
}

async fn http_json_download(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let meta = http_json_fetch_metadata(client, cfg).await?;
    let blob_url = http_json_url(cfg, "blob")?;
    let resp = client
        .get(&blob_url)
        .headers(build_auth_headers(cfg)?)
        .send()
        .await
        .map_err(|e| format!("HTTP JSON download failed: {}", e))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Err("remote_not_found: No HTTP JSON snapshot found".to_string());
    }
    if !resp.status().is_success() {
        return Err(format!(
            "HTTP JSON download failed (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let content = resp.text().await.map_err(|e| e.to_string())?;
    Ok(CloudDownloadResult {
        content,
        metadata: meta,
    })
}

// ==================== Unified Dispatcher & Tauri Commands ====================

async fn fetch_metadata_dispatch(
    client: &reqwest::Client,
    cfg: &CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    match require_backend_type(cfg)? {
        CloudBackendType::Webdav => webdav_fetch_metadata(client, cfg).await,
        CloudBackendType::S3 => s3_fetch_metadata(client, cfg).await,
        CloudBackendType::Git => git_fetch_metadata(client, cfg).await,
        CloudBackendType::GithubGist => gist_fetch_metadata(client, cfg).await,
        CloudBackendType::Dropbox => dropbox_fetch_metadata(client, cfg).await,
        CloudBackendType::Onedrive => onedrive_fetch_metadata(client, cfg).await,
        CloudBackendType::GoogleDrive => gdrive_fetch_metadata(client, cfg).await,
        CloudBackendType::HttpJson => http_json_fetch_metadata(client, cfg).await,
    }
}

#[tauri::command]
pub async fn cloud_sync_test_connection(
    config: CloudSyncBackendConfig,
) -> Result<CloudSyncTestResult, String> {
    let client = build_http_client()?;
    let metadata = fetch_metadata_dispatch(&client, &config).await?;
    let msg = if metadata.exists {
        format!(
            "Connected successfully (remote revision: {})",
            metadata.revision.as_deref().unwrap_or("unknown")
        )
    } else {
        "Connected successfully (remote storage is ready, no snapshot yet)".to_string()
    };
    Ok(CloudSyncTestResult {
        ok: true,
        message: msg,
        metadata,
    })
}

#[tauri::command]
pub async fn cloud_sync_fetch_metadata(
    config: CloudSyncBackendConfig,
) -> Result<RemoteMetadata, String> {
    let client = build_http_client()?;
    fetch_metadata_dispatch(&client, &config).await
}

#[tauri::command]
pub async fn cloud_sync_upload_snapshot(
    config: CloudSyncBackendConfig,
    payload: CloudUploadPayload,
) -> Result<CloudWriteResult, String> {
    let client = build_http_client()?;
    match require_backend_type(&config)? {
        CloudBackendType::Webdav => webdav_upload(&client, &config, &payload).await,
        CloudBackendType::S3 => s3_upload(&client, &config, &payload).await,
        CloudBackendType::Git => git_upload(&client, &config, &payload).await,
        CloudBackendType::GithubGist => gist_upload(&client, &config, &payload).await,
        CloudBackendType::Dropbox => dropbox_upload(&client, &config, &payload).await,
        CloudBackendType::Onedrive => onedrive_upload(&client, &config, &payload).await,
        CloudBackendType::GoogleDrive => gdrive_upload(&client, &config, &payload).await,
        CloudBackendType::HttpJson => http_json_upload(&client, &config, &payload).await,
    }
}

#[tauri::command]
pub async fn cloud_sync_download_snapshot(
    config: CloudSyncBackendConfig,
) -> Result<CloudDownloadResult, String> {
    let client = build_http_client()?;
    match require_backend_type(&config)? {
        CloudBackendType::Webdav => webdav_download(&client, &config).await,
        CloudBackendType::S3 => s3_download(&client, &config).await,
        CloudBackendType::Git => git_download(&client, &config).await,
        CloudBackendType::GithubGist => gist_download(&client, &config).await,
        CloudBackendType::Dropbox => dropbox_download(&client, &config).await,
        CloudBackendType::Onedrive => onedrive_download(&client, &config).await,
        CloudBackendType::GoogleDrive => gdrive_download(&client, &config).await,
        CloudBackendType::HttpJson => http_json_download(&client, &config).await,
    }
}

#[tauri::command]
pub async fn cloud_sync_create_gist(
    token: String,
    namespace: Option<String>,
) -> Result<String, String> {
    let client = build_http_client()?;
    let ns = validate_namespace(namespace.as_deref().unwrap_or("default"))?;
    let readme = format!("aiterminal-{}-readme.txt", gist_safe_component(&ns));
    let mut headers = gist_headers(&token)?;
    insert_header(&mut headers, USER_AGENT.as_str(), "AITerminal-CloudSync/1.0")?;
    let resp = client
        .post(format!("{}/gists", DEFAULT_GITHUB_API))
        .headers(headers)
        .header(CONTENT_TYPE, "application/json")
        .json(&json!({
            "description": format!("AITerminal Cloud Sync ({})", ns),
            "public": false,
            "files": {
                readme: {
                    "content": "AITerminal Cloud Sync encrypted storage. Do not edit manually.\n"
                }
            }
        }))
        .send()
        .await
        .map_err(|e| format!("Failed to create GitHub Gist: {}", e))?;
    let status = resp.status();
    let val: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let msg = val
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Failed to create private GitHub Gist");
        return Err(format!("GitHub Gist error (HTTP {}): {}", status.as_u16(), msg));
    }
    val.get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "GitHub did not return a Gist ID".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_alibaba_cloud_oss_and_standard_s3_urls() {
        assert_eq!(
            join_s3_object_url(
                "https://oss-cn-hangzhou.aliyuncs.com",
                "my-bucket",
                "default/latest.json"
            )
            .unwrap()
            .as_str(),
            "https://my-bucket.s3.oss-cn-hangzhou.aliyuncs.com/default/latest.json"
        );
        assert_eq!(
            join_s3_object_url(
                "https://my-bucket.oss-cn-shanghai.aliyuncs.com",
                "my-bucket",
                "team/latest.aiterm"
            )
            .unwrap()
            .as_str(),
            "https://my-bucket.s3.oss-cn-shanghai.aliyuncs.com/team/latest.aiterm"
        );
        assert_eq!(
            join_s3_object_url(
                "https://s3.amazonaws.com",
                "my-bucket",
                "default/latest.json"
            )
            .unwrap()
            .as_str(),
            "https://s3.amazonaws.com/my-bucket/default/latest.json"
        );
        assert_eq!(
            join_s3_object_url(
                "http://127.0.0.1:9000/root",
                "my-bucket",
                "team/snapshot 1.aiterm"
            )
            .unwrap()
            .as_str(),
            "http://127.0.0.1:9000/root/my-bucket/team/snapshot%201.aiterm"
        );
    }

    #[test]
    fn parses_git_repository_formats() {
        for input in [
            "alice/sync-repo",
            "alice/sync-repo.git",
            "github:alice/sync-repo",
            "github.com/alice/sync-repo",
            "https://github.com/alice/sync-repo",
            "https://github.com/alice/sync-repo.git",
        ] {
            assert_eq!(
                parse_git_repo_owner_name(input).unwrap(),
                ("alice".to_string(), "sync-repo".to_string()),
                "failed for {}",
                input
            );
        }
    }

    #[test]
    fn build_auth_headers_omits_authorization_when_auth_type_is_none() {
        let cfg = CloudSyncBackendConfig {
            backend_type: Some(CloudBackendType::HttpJson),
            endpoint: "https://example.local/sync".to_string(),
            namespace: "default".to_string(),
            auth_type: "none".to_string(),
            username: "stale_user".to_string(),
            password: "stale_password".to_string(),
            token: "stale_token".to_string(),
            ..Default::default()
        };
        let headers = build_auth_headers(&cfg).unwrap();
        assert!(!headers.contains_key(AUTHORIZATION));
    }
}
